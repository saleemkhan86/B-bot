import { createClient } from '@supabase/supabase-js';
import { generateEmbedding } from './embeddings';

export interface RetrievedChunk {
  id: string;
  content: string;
  sourceUrl: string;
  pageTitle: string;
  heading: string;
  contentType: string;
  score: number;
}

function getAdminDb() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error('[HybridRetriever] Supabase credentials missing');
  return createClient(url, key, { auth: { persistSession: false } });
}

/**
 * Executes hybrid search combining vector cosine similarity with full-text keyword matching.
 * Enforces strict bot_id multi-tenant isolation.
 */
export async function retrieveHybridContext(
  botId: string,
  query: string,
  candidateLimit = 12
): Promise<RetrievedChunk[]> {
  const db = getAdminDb();
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];

  // Generate Query Vector Embedding
  const queryEmbedding = await generateEmbedding(cleanQuery);

  // ── Strategy A: RPC match_documents_hybrid ───────────────────
  try {
    const { data: rpcRows, error: rpcErr } = await db.rpc('match_documents_hybrid', {
      query_text: cleanQuery,
      query_embedding: queryEmbedding,
      match_count: candidateLimit,
      filter_bot_id: botId,
    });

    if (!rpcErr && rpcRows && rpcRows.length > 0) {
      console.log(`[HybridRetriever] RPC match_documents_hybrid returned ${rpcRows.length} chunks`);
      return (rpcRows as {
        id: string;
        content: string;
        source_url?: string;
        page_title?: string;
        heading?: string;
        content_type?: string;
        score?: number;
      }[]).map((r) => ({
        id: r.id,
        content: r.content,
        sourceUrl: r.source_url || '',
        pageTitle: r.page_title || '',
        heading: r.heading || '',
        contentType: r.content_type || 'general',
        score: r.score ?? 1.0,
      }));
    }
  } catch (rpcEx) {
    console.warn('[HybridRetriever] Hybrid RPC unavailable, falling through to app-level hybrid search:', rpcEx);
  }

  // ── Strategy B: App-level Fallback Hybrid Search ─────────────
  try {
    // 1. Vector Search
    let vectorChunks: RetrievedChunk[] = [];
    if (queryEmbedding) {
      const { data: vecDocs } = await db.rpc('match_documents', {
        query_embedding: queryEmbedding,
        match_threshold: 0.25,
        match_count: candidateLimit,
        filter_bot_id: botId,
      });

      if (vecDocs && vecDocs.length > 0) {
        vectorChunks = (vecDocs as {
          id: string;
          content: string;
          source_url?: string;
          page_title?: string;
          heading?: string;
          similarity?: number;
        }[]).map((doc) => ({
          id: doc.id,
          content: doc.content,
          sourceUrl: doc.source_url || '',
          pageTitle: doc.page_title || '',
          heading: doc.heading || '',
          contentType: 'general',
          score: (doc.similarity ?? 0.5) * 2.0,
        }));
      }
    }

    // 2. Keyword Search (Table Scan with strict bot_id)
    const { data: textRows } = await db
      .from('website_data')
      .select('id, content, source_url, page_title, heading, content_type')
      .eq('bot_id', botId)
      .limit(60);

    const queryWords = cleanQuery
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 2);

    const keywordChunks: RetrievedChunk[] = [];
    if (textRows && textRows.length > 0) {
      for (const row of textRows as {
        id: string;
        content: string;
        source_url?: string;
        page_title?: string;
        heading?: string;
        content_type?: string;
      }[]) {
        const lowerContent = (row.content || '').toLowerCase();
        const lowerTitle = (row.page_title || '').toLowerCase();
        const lowerHeading = (row.heading || '').toLowerCase();

        let wordMatches = 0;
        for (const w of queryWords) {
          if (lowerContent.includes(w)) wordMatches += 1;
          if (lowerTitle.includes(w)) wordMatches += 1.5;
          if (lowerHeading.includes(w)) wordMatches += 1.2;
        }

        // Exact term match bonus for pricing / numbers / emails / URLs / mumbai / refund
        if (cleanQuery.length > 2 && lowerContent.includes(cleanQuery.toLowerCase())) {
          wordMatches += 3.0;
        }

        if (wordMatches > 0) {
          keywordChunks.push({
            id: row.id,
            content: row.content,
            sourceUrl: row.source_url || '',
            pageTitle: row.page_title || '',
            heading: row.heading || '',
            contentType: row.content_type || 'general',
            score: wordMatches,
          });
        }
      }
    }

    // 3. Score Fusion & Reranking
    const chunkMap = new Map<string, RetrievedChunk>();

    for (const chunk of [...vectorChunks, ...keywordChunks]) {
      const existing = chunkMap.get(chunk.id);
      if (existing) {
        existing.score += chunk.score;
      } else {
        chunkMap.set(chunk.id, { ...chunk });
      }
    }

    const reranked = Array.from(chunkMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, candidateLimit);

    console.log(`[HybridRetriever] App hybrid search found ${reranked.length} relevant chunks`);
    return reranked;
  } catch (err) {
    console.error('[HybridRetriever] Retrieval error:', err);
    return [];
  }
}
