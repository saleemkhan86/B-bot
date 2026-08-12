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
  vectorRank?: number | null;
  keywordRank?: number | null;
}

function getAdminDb() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error('[HybridRetriever] Supabase credentials missing');
  return createClient(url, key, { auth: { persistSession: false } });
}

/**
 * Reciprocal Rank Fusion (RRF) helper.
 * Score = 1 / (k + rank_vector) + 1 / (k + rank_keyword)
 */
export function computeRrfScore(vectorRank: number | null | undefined, keywordRank: number | null | undefined, k = 60): number {
  let score = 0;
  if (vectorRank && vectorRank > 0) {
    score += 1 / (k + vectorRank);
  }
  if (keywordRank && keywordRank > 0) {
    score += 1 / (k + keywordRank);
  }
  return score;
}

/**
 * Executes hybrid retrieval using Reciprocal Rank Fusion (RRF) + exact keyword reranking.
 * Enforces strict multi-tenant isolation via filter_bot_id.
 */
export async function retrieveHybridContext(
  botId: string,
  query: string,
  candidateLimit = 10,
  mode: 'hybrid' | 'vector' | 'fts' = 'hybrid'
): Promise<RetrievedChunk[]> {
  const db = getAdminDb();
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];

  // 1. Generate Query Embedding
  const queryEmbedding = mode !== 'fts' ? await generateEmbedding(cleanQuery) : null;

  // 2. Vector Search Candidates
  let vectorRanked: RetrievedChunk[] = [];
  if (mode !== 'fts' && queryEmbedding) {
    try {
      const { data: vecDocs } = await db.rpc('match_documents', {
        query_embedding: queryEmbedding,
        match_threshold: 0.2,
        match_count: 30,
        filter_bot_id: botId,
      });

      if (vecDocs && vecDocs.length > 0) {
        vectorRanked = (vecDocs as {
          id: string;
          content: string;
          source_url?: string;
          page_title?: string;
          heading?: string;
          similarity?: number;
        }[]).map((doc, idx) => ({
          id: doc.id,
          content: doc.content,
          sourceUrl: doc.source_url || '',
          pageTitle: doc.page_title || '',
          heading: doc.heading || '',
          contentType: 'general',
          score: doc.similarity || 0.5,
          vectorRank: idx + 1,
        }));
      }
    } catch (e) {
      console.warn('[HybridRetriever] Vector RPC exception:', e);
    }
  }

  if (mode === 'vector') {
    return vectorRanked.slice(0, candidateLimit);
  }

  // 3. Keyword / Full-Text Search Candidates
  let keywordRanked: RetrievedChunk[] = [];
  try {

      const { data: textRows } = await db
        .from('website_data')
        .select('id, content, source_url, page_title, heading, content_type')
        .eq('bot_id', botId)
        .limit(100);

      const queryWords = cleanQuery
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 2);

      if (textRows && textRows.length > 0) {
        const scored = (textRows as {
          id: string;
          content: string;
          source_url?: string;
          page_title?: string;
          heading?: string;
          content_type?: string;
        }[])
          .map((row) => {
            const lowerContent = (row.content || '').toLowerCase();
            const lowerTitle = (row.page_title || '').toLowerCase();
            const lowerHeading = (row.heading || '').toLowerCase();

            let matches = 0;
            for (const w of queryWords) {
              if (lowerContent.includes(w)) matches += 1.0;
              if (lowerTitle.includes(w)) matches += 1.5;
              if (lowerHeading.includes(w)) matches += 1.2;
            }

            // Exact term match bonus for product names, pricing, URLs, policy terms
            if (cleanQuery.length > 2 && lowerContent.includes(cleanQuery.toLowerCase())) {
              matches += 3.0;
            }

            return {
              id: row.id,
              content: row.content,
              sourceUrl: row.source_url || '',
              pageTitle: row.page_title || '',
              heading: row.heading || '',
              contentType: row.content_type || 'general',
              rawScore: matches,
            };
          })
          .filter((r) => r.rawScore > 0)
          .sort((a, b) => b.rawScore - a.rawScore);

        keywordRanked = scored.map((r, idx) => ({
          id: r.id,
          content: r.content,
          sourceUrl: r.sourceUrl,
          pageTitle: r.pageTitle,
          heading: r.heading,
          contentType: r.contentType,
          score: r.rawScore,
          keywordRank: idx + 1,
        }));
      }
    } catch (e) {
      console.warn('[HybridRetriever] Keyword search exception:', e);
    }

  if (mode === 'fts') {

    return keywordRanked.slice(0, candidateLimit);
  }

  // 4. Reciprocal Rank Fusion (RRF) & Reranking
  const map = new Map<string, RetrievedChunk>();

  for (const vChunk of vectorRanked) {
    map.set(vChunk.id, {
      ...vChunk,
      vectorRank: vChunk.vectorRank,
      keywordRank: null,
    });
  }

  for (const kChunk of keywordRanked) {
    const existing = map.get(kChunk.id);
    if (existing) {
      existing.keywordRank = kChunk.keywordRank;
    } else {
      map.set(kChunk.id, {
        ...kChunk,
        vectorRank: null,
        keywordRank: kChunk.keywordRank,
      });
    }
  }

  const fusedChunks: RetrievedChunk[] = Array.from(map.values()).map((chunk) => {
    const rrfScore = computeRrfScore(chunk.vectorRank, chunk.keywordRank);

    // Exact title/heading match bonus
    const titleMatch = chunk.pageTitle.toLowerCase().includes(cleanQuery.toLowerCase());
    const headingMatch = chunk.heading.toLowerCase().includes(cleanQuery.toLowerCase());
    const matchBonus = (titleMatch ? 0.005 : 0) + (headingMatch ? 0.003 : 0);

    return {
      ...chunk,
      score: rrfScore + matchBonus,
    };
  });

  fusedChunks.sort((a, b) => b.score - a.score);

  console.log(`[HybridRetriever] RRF hybrid search evaluated ${map.size} total candidates -> returning top ${candidateLimit}`);
  return fusedChunks.slice(0, candidateLimit);
}
