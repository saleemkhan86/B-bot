import { createClient } from '@supabase/supabase-js';
import { crawlWebsite } from './crawler';
import { normalizeDocument } from './normalizer';
import { chunkDocument, SemanticChunk } from './chunker';
import { generateBatchEmbeddings, isEmbeddingProviderConfigured } from './embeddings';

function getAdminDb() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error('[Ingestion] Supabase credentials missing');
  return createClient(url, key, { auth: { persistSession: false } });
}

export type JobStatus = 'PENDING' | 'CRAWLING' | 'PROCESSING' | 'EMBEDDING' | 'INDEXING' | 'COMPLETED' | 'FAILED';

export interface IngestionJobRecord {
  id: string;
  bot_id: string;
  tenant_id?: string | null;
  starting_url: string;
  status: JobStatus;
  pages_discovered: number;
  pages_crawled: number;
  pages_failed: number;
  total_chunks: number;
  total_chars: number;
  error_message?: string | null;
  created_at: string;
}

export async function createIngestionJob(botId: string, startingUrl: string, tenantId?: string): Promise<string> {
  const db = getAdminDb();
  const { data, error } = await db
    .from('ingestion_jobs')
    .insert({
      bot_id: botId,
      tenant_id: tenantId || null,
      starting_url: startingUrl,
      status: 'PENDING',
    })
    .select('id')
    .single();

  if (error || !data) {
    console.error('[Ingestion] Failed to create job record:', error);
    // Fall back to a generated UUID string if DB insert fails
    return crypto.randomUUID();
  }

  return data.id;
}

export async function updateJobStatus(
  jobId: string,
  status: JobStatus,
  details: Partial<IngestionJobRecord> = {}
) {
  try {
    const db = getAdminDb();
    await db
      .from('ingestion_jobs')
      .update({
        status,
        ...details,
        updated_at: new Date().toISOString(),
      })
      .eq('id', jobId);
  } catch (err) {
    console.warn(`[Ingestion] Could not update job ${jobId} status:`, err);
  }
}

/**
 * Backfills embeddings for an unchanged page whose chunks were stored before
 * an embedding provider was configured (differential sync would otherwise
 * skip them forever, leaving vector search permanently disabled for them).
 */
async function backfillEmbeddingsForPage(
  db: ReturnType<typeof getAdminDb>,
  botId: string,
  sourceUrl: string
): Promise<void> {
  const { data: rows, error } = await db
    .from('website_data')
    .select('id, content')
    .eq('bot_id', botId)
    .eq('source_url', sourceUrl)
    .is('embedding', null);

  if (error || !rows || rows.length === 0) return;

  const embeddings = await generateBatchEmbeddings(rows.map((r) => r.content));

  let updated = 0;
  for (let i = 0; i < rows.length; i++) {
    if (embeddings[i]) {
      const { error: updateErr } = await db
        .from('website_data')
        .update({ embedding: embeddings[i] })
        .eq('id', rows[i].id);
      if (!updateErr) updated++;
    }
  }

  console.log(`[Pipeline] Embedding backfill for ${sourceUrl}: ${updated}/${rows.length} chunks`);
}

/**
 * Runs the full end-to-end ingestion pipeline asynchronously.
 */
export async function runIngestionPipeline(
  jobId: string,
  botId: string,
  startingUrl: string,
  tenantId?: string,
  maxPages = 15
): Promise<{ success: boolean; pagesCrawled: number; totalChunks: number; totalChars: number }> {
  const db = getAdminDb();

  try {
    // 1. CRAWLING
    await updateJobStatus(jobId, 'CRAWLING');
    console.log(`[Pipeline] Job ${jobId} crawling ${startingUrl}`);

    const crawlResult = await crawlWebsite({ startingUrl, maxPages });
    await updateJobStatus(jobId, 'CRAWLING', {
      pages_discovered: crawlResult.pagesDiscovered,
      pages_crawled: crawlResult.pagesCrawled,
      pages_failed: crawlResult.pagesFailed,
    });

    console.log(`[Pipeline Stage: Crawl Result] Discovered: ${crawlResult.pagesDiscovered}, Crawled: ${crawlResult.pagesCrawled}, Pages extracted: ${crawlResult.pages.length}`);

    if (crawlResult.pages.length === 0) {
      const firstErr = crawlResult.errors[0];
      const errCode = firstErr?.code || 'EXTRACTION_EMPTY';
      const errDetail = firstErr?.error || 'Unreachable website or zero extractable text content.';
      const fullErrMsg = `[${errCode}] ${errDetail}`;

      console.warn(`[Pipeline Fail] ${fullErrMsg}`);
      await updateJobStatus(jobId, 'FAILED', {
        error_message: fullErrMsg,
      });
      return { success: false, pagesCrawled: 0, totalChunks: 0, totalChars: 0 };
    }


    // 2. PROCESSING & CHUNKING (+ per-page embed and swap)
    await updateJobStatus(jobId, 'PROCESSING');
    console.log(`[Pipeline] Job ${jobId} processing ${crawlResult.pages.length} pages`);

    interface ChunkRecord {
      bot_id: string;
      tenant_id: string | null;
      source_id: string;
      source_type: string;
      source_url: string;
      canonical_url: string;
      page_title: string;
      heading: string;
      content_type: string;
      content: string;
      document_version: number;
      chunk_index: number;
      content_hash: string;
      chunk_hash: string;
      embedding?: number[] | null;
    }

    let totalChunks = 0;
    let totalChars = 0;

    for (const page of crawlResult.pages) {
      // Differential Sync Check: See if content_hash already exists for this bot & source_url
      const { data: existingRows } = await db
        .from('website_data')
        .select('content_hash')
        .eq('bot_id', botId)
        .eq('source_url', page.url)
        .limit(1);

      if (existingRows && existingRows.length > 0 && existingRows[0].content_hash === page.contentHash) {
        console.log(`[Pipeline] Differential sync: skipping unchanged page ${page.url}`);
        if (isEmbeddingProviderConfigured()) {
          await backfillEmbeddingsForPage(db, botId, page.url);
        }
        continue;
      }

      const normalized = normalizeDocument(page);
      const chunks: SemanticChunk[] = chunkDocument(normalized);
      if (chunks.length === 0) {
        console.warn(`[Pipeline] No chunks produced for ${page.url} — keeping existing rows`);
        continue;
      }

      const records: ChunkRecord[] = chunks.map((chunk) => ({
        bot_id: botId,
        tenant_id: tenantId || null,
        source_id: jobId,
        source_type: 'website_crawl',
        source_url: page.url,
        canonical_url: page.canonicalUrl,
        page_title: page.title,
        heading: chunk.heading,
        content_type: page.contentType,
        content: chunk.content,
        document_version: 1,
        chunk_index: chunk.chunkIndex,
        content_hash: page.contentHash,
        chunk_hash: chunk.chunkHash,
      }));
      totalChars += records.reduce((sum, r) => sum + r.content.length, 0);

      const embeddings = await generateBatchEmbeddings(records.map((r) => r.content));
      for (let i = 0; i < records.length; i++) {
        if (embeddings[i]) records[i].embedding = embeddings[i];
      }

      // ADD-THEN-DROP per page: the old chunks stay queryable until the new
      // ones are durably stored, so a crash or platform timeout mid-run can
      // never leave the bot with an emptied knowledge base.
      const { data: inserted, error: insertErr } = await db
        .from('website_data')
        .insert(records)
        .select('id');

      if (insertErr) {
        console.error(`[Pipeline] Insert failed for ${page.url}:`, insertErr);
        throw new Error(`Database storage failure on ${page.url}: ${insertErr.message}`);
      }

      const newIds: string[] = (inserted ?? []).map((r: { id: string }) => r.id);
      if (newIds.length > 0) {
        const { error: delErr } = await db
          .from('website_data')
          .delete()
          .eq('bot_id', botId)
          .eq('source_url', page.url)
          .not('id', 'in', `(${newIds.join(',')})`);
        if (delErr) console.warn(`[Pipeline] Could not drop superseded rows for ${page.url}:`, delErr.message);
      }

      totalChunks += records.length;
    }

    if (totalChunks === 0) {
      // Every page was unchanged (or unchunkable) — existing index is intact.
      console.log(`[Pipeline] Job ${jobId} completed — all pages up-to-date.`);
      await updateJobStatus(jobId, 'COMPLETED', {
        pages_crawled: crawlResult.pagesCrawled,
        total_chunks: 0,
        total_chars: 0,
      });
      return { success: true, pagesCrawled: crawlResult.pagesCrawled, totalChunks: 0, totalChars: 0 };
    }

    // 3+4. Embedding and indexing already happened per page above.
    await updateJobStatus(jobId, 'INDEXING', { total_chunks: totalChunks, total_chars: totalChars });

    // Update Bot's website_url
    await db.from('bots').update({ website_url: startingUrl }).eq('id', botId);

    // 5. COMPLETED
    await updateJobStatus(jobId, 'COMPLETED', {
      pages_crawled: crawlResult.pagesCrawled,
      pages_failed: crawlResult.pagesFailed,
      total_chunks: totalChunks,
      total_chars: totalChars,
    });

    console.log(`[Pipeline] Job ${jobId} finished successfully! Saved ${totalChunks} chunks.`);
    return {
      success: true,
      pagesCrawled: crawlResult.pagesCrawled,
      totalChunks,
      totalChars,
    };
  } catch (pipelineErr: unknown) {
    const msg = pipelineErr instanceof Error ? pipelineErr.message : String(pipelineErr);
    console.error(`[Pipeline] Job ${jobId} failed:`, msg);
    await updateJobStatus(jobId, 'FAILED', { error_message: msg });
    return { success: false, pagesCrawled: 0, totalChunks: 0, totalChars: 0 };
  }
}
