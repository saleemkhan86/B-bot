import { createClient } from '@supabase/supabase-js';
import { generateEmbedding } from './embeddings';

// Interface for retrieval method tracking
export interface RetrievalMethod {
  method: 'VECTOR+FTS' | 'FTS_ONLY' | 'NONE';
  chunks: number;
  confidence: number;
  topTitles: string[];
}

export interface RetrievedChunk {
  id: string;
  content: string;
  sourceUrl: string;
  canonicalUrl?: string;
  pageTitle: string;
  heading: string;
  contentType: string;
  score: number;
  vectorScore?: number | null;
  ftsScore?: number | null;
  exactMatchScore?: number | null;
  titleMatch?: boolean;
  headingMatch?: boolean;
  vectorRank?: number | null;
  keywordRank?: number | null;
}

export type RetrievalConfidenceLevel = 'strong' | 'adequate' | 'weak' | 'none';

export interface RetrievalConfidence {
  level: RetrievalConfidenceLevel;
  reasons: string[];
  topScore?: number;
  candidateCount: number;
}

export interface HybridRetrievalResult {
  chunks: RetrievedChunk[];
  confidence: RetrievalConfidence;
}

export interface HybridRetrievalOptions {
  queryEmbedding?: number[] | null;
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

function queryTerms(query: string): string[] {
  return Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/\W+/)
        .map((w) => w.trim())
        .filter((w) => w.length > 2)
    )
  );
}

function countTermMatches(text: string, terms: string[]): number {
  const lower = text.toLowerCase();
  return terms.reduce((count, term) => count + (lower.includes(term) ? 1 : 0), 0);
}

function computeRetrievalConfidence(chunks: RetrievedChunk[], query: string): RetrievalConfidence {
  if (chunks.length === 0) {
    return {
      level: 'none',
      reasons: ['no retrieved chunks'],
      candidateCount: 0,
    };
  }

  const reasons: string[] = [];
  const top = chunks[0];
  const terms = queryTerms(query);
  const distinctSources = new Set(chunks.map((c) => c.sourceUrl || c.canonicalUrl).filter(Boolean)).size;
  const overlapHits = chunks.filter((c) => c.vectorRank && c.keywordRank).length;
  const topTermMatches = countTermMatches(
    `${top.pageTitle} ${top.heading} ${top.content}`,
    terms
  );

  if (top.vectorRank === 1) reasons.push('top vector candidate');
  if (top.keywordRank === 1) reasons.push('top FTS candidate');
  if (overlapHits > 0) reasons.push('vector and FTS agree');
  if (distinctSources >= 2) reasons.push('multiple source URLs retrieved');
  if (top.titleMatch || top.headingMatch) reasons.push('query matches title or heading');
  if (terms.length > 0 && topTermMatches >= Math.min(terms.length, 3)) {
    reasons.push('top chunk contains query terms');
  }
  if ((top.vectorScore || 0) >= 0.72) reasons.push('high vector similarity');
  if ((top.ftsScore || 0) > 0) reasons.push('PostgreSQL FTS match');
  if ((top.exactMatchScore || 0) > 0) reasons.push('exact keyword/entity match');

  let level: RetrievalConfidenceLevel = 'weak';
  const hasStrongAgreement = Boolean(top.vectorRank && top.keywordRank) || overlapHits >= 2;
  const hasStrongLexicalEvidence =
    Boolean(top.keywordRank) &&
    ((top.ftsScore || 0) > 0 || (top.exactMatchScore || 0) > 0 || top.titleMatch || top.headingMatch);
  const hasUsefulVector = (top.vectorScore || 0) >= 0.62 || top.vectorRank === 1;

  if (
    chunks.length >= 2 &&
    (hasStrongAgreement || (hasUsefulVector && hasStrongLexicalEvidence)) &&
    reasons.length >= 3
  ) {
    level = 'strong';
  } else if (
    chunks.length >= 1 &&
    (hasUsefulVector || hasStrongLexicalEvidence || overlapHits > 0) &&
    reasons.length >= 1
  ) {
    level = 'adequate';
  }

  if (level === 'weak' && reasons.length === 0) {
    reasons.push('limited retrieval evidence');
  }

  return {
    level,
    reasons,
    topScore: top.score,
    candidateCount: chunks.length,
  };
}

/**
 * Check if any documents have embeddings stored for hybrid search viability.
 */
async function checkEmbeddingsExist(db: ReturnType<typeof getAdminDb>, botId: string): Promise<boolean> {
  try {
    const { data, error } = await db
      .from('website_data')
      .select('id')
      .eq('bot_id', botId)
      .not('embedding', 'is', null)
      .limit(1)
      .maybeSingle();
    return !error && !!data;
  } catch {
    return false;
  }
}

/**
 * Executes hybrid retrieval with graceful fallback to FTS-only.
 * 
 * Strategy:
 * - IF query embedding exists AND stored document embeddings exist: use hybrid (vector + FTS + RRF)
 * - ELSE: use FTS-only retrieval
 * 
 * Enforces strict multi-tenant isolation via filter_bot_id.
 */
export async function retrieveHybridResult(
  botId: string,
  query: string,
  candidateLimit = 10,
  mode: 'hybrid' | 'vector' | 'fts' = 'fts',
  options: HybridRetrievalOptions = {}
): Promise<HybridRetrievalResult> {
  const db = getAdminDb();
  const cleanQuery = query.trim();
  
  console.log('[RETRIEVER INIT]', {
    botId,
    query: cleanQuery,
    candidateLimit,
    mode,
  });
  
  if (!cleanQuery) {
    console.log('[RETRIEVER EMPTY QUERY]', { botId });
    return {
      chunks: [],
      confidence: { level: 'none', reasons: ['empty query'], candidateCount: 0 },
    };
  }

  const startTime = Date.now();
  let retrievalMethod: 'VECTOR+FTS' | 'FTS_ONLY' | 'NONE' = 'NONE';
  
  // Determine if we can use hybrid search
  // Check if we have embeddings: either passed in options or check DB
  const queryEmbedding = options.queryEmbedding ?? null;
  const hasQueryEmbedding = queryEmbedding && queryEmbedding.length > 0;
  const hasDocumentEmbeddings = await checkEmbeddingsExist(db, botId);
  const useHybrid = hasQueryEmbedding && hasDocumentEmbeddings;

  // ─────────────────────────────────────────────────────────────
  // VECTOR SEARCH (only if hybrid mode is viable)
  // ─────────────────────────────────────────────────────────────
  let vectorRanked: RetrievedChunk[] = [];
  
  console.log('[RETRIEVER HYBRID CHECK]', {
    hasQueryEmbedding,
    hasDocumentEmbeddings,
    useHybrid,
  });
  
  if (useHybrid && mode !== 'fts') {
    try {
      console.log('[VECTOR SEARCH START]', { botId });
      const { data: vecDocs } = await db.rpc('match_documents', {
        query_embedding: queryEmbedding,
        match_threshold: 0.2,
        match_count: 30,
        filter_bot_id: botId,
      });

      console.log('[VECTOR SEARCH RESULT]', {
        docsFound: vecDocs?.length ?? 0,
      });

      if (vecDocs && vecDocs.length > 0) {
        vectorRanked = (vecDocs as {
          id: string;
          content: string;
          source_url?: string;
          page_title?: string;
          heading?: string;
          content_type?: string;
          similarity?: number;
        }[]).map((doc, idx) => ({
          id: doc.id,
          content: doc.content,
          sourceUrl: doc.source_url || '',
          pageTitle: doc.page_title || '',
          heading: doc.heading || '',
          contentType: doc.content_type || 'general',
          score: doc.similarity || 0.5,
          vectorScore: doc.similarity || 0,
          vectorRank: idx + 1,
        }));
      }
    } catch (e) {
      console.warn('[HybridRetriever] Vector RPC exception:', e);
      console.log('[VECTOR EXCEPTION]', {
        botId,
        error: (e as any)?.message,
      });
    }
  }

  // ─────────────────────────────────────────────────────────────
  // FTS SEARCH (always available)
  // ─────────────────────────────────────────────────────────────
  let keywordRanked: RetrievedChunk[] = [];
  
  try {
    console.log('[RETRIEVER DEBUG FTS]', {
      botId,
      query: cleanQuery,
      mode,
    });

    const { data: ftsRows, error: ftsError } = await db.rpc('match_documents_fts', {
      query_text: cleanQuery,
      match_count: 30,
      filter_bot_id: botId,
    });

    console.log('[FTS RESPONSE]', {
      rowsFound: ftsRows?.length ?? 0,
      error: ftsError?.message ?? null,
    });

    if (ftsError) {
      console.warn('[HybridRetriever] FTS RPC error:', ftsError.message);
      console.log('[FTS ERROR DETAILS]', {
        botId,
        query: cleanQuery,
        errorCode: (ftsError as any)?.code,
        errorDetails: (ftsError as any)?.details,
      });
    } else if (ftsRows && ftsRows.length > 0) {
      keywordRanked = (ftsRows as {
        id: string;
        content: string;
        source_url?: string;
        canonical_url?: string;
        page_title?: string;
        heading?: string;
        content_type?: string;
        fts_rank?: number;
        exact_match_score?: number;
      }[]).map((row, idx) => ({
        id: row.id,
        content: row.content,
        sourceUrl: row.source_url || '',
        canonicalUrl: row.canonical_url || undefined,
        pageTitle: row.page_title || '',
        heading: row.heading || '',
        contentType: row.content_type || 'general',
        score: (row.fts_rank || 0) + (row.exact_match_score || 0),
        ftsScore: row.fts_rank || 0,
        exactMatchScore: row.exact_match_score || 0,
        keywordRank: idx + 1,
      }));
      console.log('[FTS MAPPED]', {
        mappedChunks: keywordRanked.length,
        firstChunk: keywordRanked[0] ? {
          pageTitle: keywordRanked[0].pageTitle,
          heading: keywordRanked[0].heading,
          contentLength: keywordRanked[0].content.length,
        } : null,
      });
    } else if (!ftsError) {
      console.log('[FTS EMPTY]', {
        query: cleanQuery,
        botId,
      });
    }
  } catch (e) {
    console.warn('[HybridRetriever] FTS RPC exception:', e);
    console.log('[FTS EXCEPTION]', {
      botId,
      query: cleanQuery,
      error: (e as any)?.message,
    });
  }

  // ─────────────────────────────────────────────────────────────
  // COMBINE RESULTS (Hybrid RRF or FTS-only)
  // ─────────────────────────────────────────────────────────────
  let fusedChunks: RetrievedChunk[] = [];

  if (useHybrid && vectorRanked.length > 0 && keywordRanked.length > 0) {
    // Hybrid mode: combine vector + FTS with Reciprocal Rank Fusion
    retrievalMethod = 'VECTOR+FTS';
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

    fusedChunks = Array.from(map.values()).map((chunk) => {
      const rrfScore = computeRrfScore(chunk.vectorRank, chunk.keywordRank);
      const titleMatch = chunk.pageTitle.toLowerCase().includes(cleanQuery.toLowerCase());
      const headingMatch = chunk.heading.toLowerCase().includes(cleanQuery.toLowerCase());
      const exactMatchBonus = Math.min(chunk.exactMatchScore || 0, 3) * 0.001;
      const matchBonus = (titleMatch ? 0.005 : 0) + (headingMatch ? 0.003 : 0) + exactMatchBonus;

      return {
        ...chunk,
        score: rrfScore + matchBonus,
        titleMatch,
        headingMatch,
      };
    });
  } else {
    // FTS-only mode
    retrievalMethod = keywordRanked.length > 0 ? 'FTS_ONLY' : 'NONE';
    fusedChunks = keywordRanked.map((chunk) => {
      const titleMatch = chunk.pageTitle.toLowerCase().includes(cleanQuery.toLowerCase());
      const headingMatch = chunk.heading.toLowerCase().includes(cleanQuery.toLowerCase());
      const exactMatchBonus = Math.min(chunk.exactMatchScore || 0, 3) * 0.001;
      const matchBonus = (titleMatch ? 0.005 : 0) + (headingMatch ? 0.003 : 0) + exactMatchBonus;

      return {
        ...chunk,
        score: chunk.score + matchBonus,
        titleMatch,
        headingMatch,
      };
    });
  }

  fusedChunks.sort((a, b) => b.score - a.score);
  const chunks = fusedChunks.slice(0, candidateLimit);
  const confidence = computeRetrievalConfidence(chunks, cleanQuery);

  // ─────────────────────────────────────────────────────────────
  // FINAL DEBUG LOGGING
  // ─────────────────────────────────────────────────────────────
  if (chunks.length === 0) {
    console.log('[RETRIEVER DEBUG EMPTY]', {
      botId,
      query: cleanQuery,
      method: retrievalMethod,
      vectorRankedLength: vectorRanked.length,
      keywordRankedLength: keywordRanked.length,
      fusedChunksLength: fusedChunks.length,
      hasQueryEmbedding,
      hasDocumentEmbeddings,
      useHybrid,
    });
  }

  // ─────────────────────────────────────────────────────────────
  // CLEAR RETRIEVAL LOGGING
  // ─────────────────────────────────────────────────────────────
  const topTitles = chunks.slice(0, 3).map(c => c.pageTitle).filter(Boolean);
  const duration = Date.now() - startTime;
  
  console.log(
    `[Retriever] method=${retrievalMethod} chunks=${chunks.length} confidence=${confidence.level} ` +
    `topTitles=${topTitles.join(', ') || '(none)'} duration=${duration}ms`
  );

  return { chunks, confidence };
}

export async function retrieveHybridContext(
  botId: string,
  query: string,
  candidateLimit = 10,
  mode: 'hybrid' | 'vector' | 'fts' = 'hybrid',
  options: HybridRetrievalOptions = {}
): Promise<RetrievedChunk[]> {
  const result = await retrieveHybridResult(botId, query, candidateLimit, mode, options);
  return result.chunks;
}
