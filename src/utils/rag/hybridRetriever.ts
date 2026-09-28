import { createClient } from '@supabase/supabase-js';
import { generateEmbedding, isEmbeddingProviderConfigured } from './embeddings';
import { preprocessQuery, ProcessedQuery } from './queryExpansion';

// Interface for retrieval method tracking
export interface RetrievalMethod {
  method: 'VECTOR+FTS' | 'FTS_ONLY' | 'KEYWORD_SCAN' | 'NONE';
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

function countTermMatches(text: string, terms: string[]): number {
  const lower = text.toLowerCase();
  return terms.reduce((count, term) => count + (lower.includes(term) ? 1 : 0), 0);
}

/**
 * Fraction of meaningful query terms present in a title/heading.
 * Token-overlap based: "how much does it cost" no longer requires the
 * literal question string to appear in a heading to count as a match.
 */
function termOverlapRatio(text: string, terms: string[]): number {
  if (!text || terms.length === 0) return 0;
  return countTermMatches(text, terms) / terms.length;
}

function computeRetrievalConfidence(chunks: RetrievedChunk[], processed: ProcessedQuery): RetrievalConfidence {
  if (chunks.length === 0) {
    return {
      level: 'none',
      reasons: ['no retrieved chunks'],
      candidateCount: 0,
    };
  }

  const reasons: string[] = [];
  const top = chunks[0];
  const terms = processed.terms;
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

interface DbChunkRow {
  id: string;
  content: string;
  source_url?: string | null;
  canonical_url?: string | null;
  page_title?: string | null;
  heading?: string | null;
  content_type?: string | null;
}

function mapRowToChunk(row: DbChunkRow): RetrievedChunk {
  return {
    id: row.id,
    content: row.content,
    sourceUrl: row.source_url || '',
    canonicalUrl: row.canonical_url || undefined,
    pageTitle: row.page_title || '',
    heading: row.heading || '',
    contentType: row.content_type || 'general',
    score: 0,
  };
}

/**
 * Last-resort keyword fallback when the FTS RPC surfaces nothing (e.g. every
 * term is outside the tsvector lexicon). Table scan scoped STRICTLY to the
 * bot, scored in JS by term coverage — original terms weighted 2x synonyms.
 */
async function keywordFallbackScan(
  db: ReturnType<typeof getAdminDb>,
  botId: string,
  processed: ProcessedQuery
): Promise<RetrievedChunk[]> {
  const { data: rows, error } = await db
    .from('website_data')
    .select('id, content, source_url, canonical_url, page_title, heading, content_type')
    .eq('bot_id', botId)
    .limit(200);

  if (error || !rows || rows.length === 0) {
    if (error) console.warn('[HybridRetriever] Keyword fallback scan error:', error.message);
    return [];
  }

  const originalSet = new Set(processed.terms);
  const synonyms = processed.expandedTerms.filter((t) => !originalSet.has(t));

  const scored = rows
    .map((row) => {
      const haystack = `${row.page_title || ''} ${row.heading || ''} ${row.content || ''}`.toLowerCase();
      const originalHits = countTermMatches(haystack, processed.terms);
      const synonymHits = countTermMatches(haystack, synonyms);
      return { row, originalHits, synonymHits, score: 2 * originalHits + synonymHits };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 30);

  return scored.map((s, idx) => ({
    ...mapRowToChunk(s.row),
    score: s.score,
    ftsScore: 0,
    exactMatchScore: s.originalHits,
    keywordRank: idx + 1,
  }));
}

/**
 * Executes hybrid retrieval with graceful fallback chain:
 *   vector+FTS (RRF) → FTS-only → keyword scan.
 *
 * Query preprocessing (stopword stripping, synonym expansion, content-type
 * intent) feeds the FTS RPC; the user's ORIGINAL phrasing is embedded for
 * vector search and used as the strict-match text.
 *
 * Enforces strict multi-tenant isolation: every code path filters by bot_id
 * and the RPCs themselves reject a missing filter_bot_id.
 */
export async function retrieveHybridResult(
  botId: string,
  query: string,
  candidateLimit = 10,
  mode: 'hybrid' | 'vector' | 'fts' = 'hybrid',
  options: HybridRetrievalOptions = {}
): Promise<HybridRetrievalResult> {
  const db = getAdminDb();
  const processed = preprocessQuery(query);
  const cleanQuery = processed.original;

  if (!cleanQuery) {
    return {
      chunks: [],
      confidence: { level: 'none', reasons: ['empty query'], candidateCount: 0 },
    };
  }

  const startTime = Date.now();
  let retrievalMethod: RetrievalMethod['method'] = 'NONE';

  // ── Query embedding: caller-provided or generated when a provider is on ──
  let queryEmbedding = options.queryEmbedding ?? null;
  if (!queryEmbedding && mode !== 'fts' && isEmbeddingProviderConfigured()) {
    queryEmbedding = await generateEmbedding(cleanQuery);
  }
  const hasQueryEmbedding = Boolean(queryEmbedding && queryEmbedding.length > 0);
  const hasDocumentEmbeddings = hasQueryEmbedding ? await checkEmbeddingsExist(db, botId) : false;
  const useHybrid = hasQueryEmbedding && hasDocumentEmbeddings;

  // ─────────────────────────────────────────────────────────────
  // VECTOR SEARCH (only when hybrid is viable)
  // ─────────────────────────────────────────────────────────────
  let vectorRanked: RetrievedChunk[] = [];

  if (useHybrid && mode !== 'fts') {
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
          source_url?: string | null;
          canonical_url?: string | null;
          page_title?: string | null;
          heading?: string | null;
          content_type?: string | null;
          similarity?: number;
        }[]).map((doc, idx) => ({
          ...mapRowToChunk(doc as DbChunkRow),
          score: doc.similarity || 0.5,
          vectorScore: doc.similarity || 0,
          vectorRank: idx + 1,
        }));
      }
    } catch (e) {
      console.warn('[HybridRetriever] Vector RPC exception:', e);
    }
  }

  // ─────────────────────────────────────────────────────────────
  // FTS SEARCH (always attempted) + keyword scan fallback
  // ─────────────────────────────────────────────────────────────
  let keywordRanked: RetrievedChunk[] = [];
  let usedKeywordFallback = false;

  try {
    const ftsParams: Record<string, unknown> = {
      query_text: processed.searchQuery,
      strict_text: cleanQuery,
      match_count: 30,
      filter_bot_id: botId,
    };
    if (processed.contentTypeBoost) {
      ftsParams.boost_content_type = processed.contentTypeBoost;
    }

    const { data: ftsRows, error: ftsError } = await db.rpc('match_documents_fts', ftsParams);

    if (ftsError) {
      console.warn('[HybridRetriever] FTS RPC error:', ftsError.message);
    } else if (ftsRows && ftsRows.length > 0) {
      keywordRanked = (ftsRows as {
        id: string;
        content: string;
        source_url?: string | null;
        canonical_url?: string | null;
        page_title?: string | null;
        heading?: string | null;
        content_type?: string | null;
        fts_rank?: number;
        exact_match_score?: number;
      }[]).map((row, idx) => ({
        ...mapRowToChunk(row),
        // exact_match_score is the RPC's combined relevance (coverage +
        // strict bonus + content-type boost + weighted density).
        score: row.exact_match_score || 0,
        ftsScore: row.fts_rank || 0,
        exactMatchScore: row.exact_match_score || 0,
        keywordRank: idx + 1,
      }));
    }
  } catch (e) {
    console.warn('[HybridRetriever] FTS RPC exception:', e);
  }

  if (keywordRanked.length === 0) {
    keywordRanked = await keywordFallbackScan(db, botId, processed);
    usedKeywordFallback = keywordRanked.length > 0;
    if (usedKeywordFallback) {
      console.log('[HybridRetriever] FTS empty — keyword scan fallback used', {
        botId,
        chunks: keywordRanked.length,
      });
    }
  }

  // ─────────────────────────────────────────────────────────────
  // COMBINE RESULTS (Hybrid RRF or lexical-only)
  // ─────────────────────────────────────────────────────────────
  const terms = processed.terms;
  const applyLexicalSignals = (chunk: RetrievedChunk, baseScore: number, bonusScale: number): RetrievedChunk => {
    const titleMatch = termOverlapRatio(chunk.pageTitle, terms) >= 0.5;
    const headingMatch = termOverlapRatio(chunk.heading, terms) >= 0.5;
    const matchBonus = (titleMatch ? 1.0 : 0) + (headingMatch ? 0.6 : 0);
    return {
      ...chunk,
      score: baseScore + matchBonus * bonusScale,
      titleMatch,
      headingMatch,
    };
  };

  let fusedChunks: RetrievedChunk[] = [];

  if (useHybrid && vectorRanked.length > 0 && keywordRanked.length > 0) {
    // Hybrid mode: combine vector + FTS with Reciprocal Rank Fusion
    retrievalMethod = 'VECTOR+FTS';
    const map = new Map<string, RetrievedChunk>();

    for (const vChunk of vectorRanked) {
      map.set(vChunk.id, { ...vChunk, keywordRank: null });
    }

    for (const kChunk of keywordRanked) {
      const existing = map.get(kChunk.id);
      if (existing) {
        existing.keywordRank = kChunk.keywordRank;
      } else {
        map.set(kChunk.id, { ...kChunk, vectorRank: null });
      }
    }

    // RRF scores live around ~0.017, so bonusScale shrinks the lexical
    // signals to a tie-breaking nudge in hybrid mode.
    fusedChunks = Array.from(map.values()).map((chunk) =>
      applyLexicalSignals(chunk, computeRrfScore(chunk.vectorRank, chunk.keywordRank), 0.005)
    );
  } else if (keywordRanked.length > 0) {
    // Lexical-only mode (FTS or keyword scan) — RPC/scan score dominates,
    // lexical signals act as meaningful boosts.
    retrievalMethod = usedKeywordFallback ? 'KEYWORD_SCAN' : 'FTS_ONLY';
    fusedChunks = keywordRanked.map((chunk) => applyLexicalSignals(chunk, chunk.score, 1.0));
  }

  fusedChunks.sort((a, b) => b.score - a.score);
  const chunks = fusedChunks.slice(0, candidateLimit);
  const confidence = computeRetrievalConfidence(chunks, processed);

  const topTitles = chunks.slice(0, 3).map((c) => c.pageTitle).filter(Boolean);
  const duration = Date.now() - startTime;

  console.log(
    `[Retriever] method=${retrievalMethod} chunks=${chunks.length} confidence=${confidence.level} ` +
    `topTitles=${topTitles.join(', ') || '(none)'} duration=${duration}ms`
  );

  if (chunks.length === 0) {
    console.log('[RETRIEVER DEBUG EMPTY]', {
      botId,
      query: cleanQuery,
      searchQuery: processed.searchQuery,
      method: retrievalMethod,
      vectorRankedLength: vectorRanked.length,
      keywordRankedLength: keywordRanked.length,
      useHybrid,
    });
  }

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
