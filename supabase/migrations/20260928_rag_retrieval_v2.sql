-- B.bot RAG Retrieval v2
-- Date: 2026-09-28
-- Fixes:
--   1. FTS recall: websearch_to_tsquery AND-semantics required EVERY query term to
--      appear in a chunk, so conversational questions ("How much does X cost?")
--      could never match content chunks (price/pricing) while FAQ chunks that
--      contain the question phrasing matched perfectly. Now uses OR-recall with
--      coverage-based ranking + a strict-match bonus for precision.
--   2. Field weighting: fts column was unweighted (title == body). New generated
--      column fts_weighted applies setweight A=page_title, B=heading, C=content
--      and ts_rank_cd so title/heading hits outrank passing mentions.
--   3. Multi-tenant hardening: RPCs now REQUIRE filter_bot_id instead of
--      silently searching across all tenants when NULL.
--   4. Metadata boosting: optional boost_content_type rewards chunks whose
--      content_type matches the inferred query intent (taxonomy shared with
--      ingestion's classifyContentType). Generic across all customer sites.

-- ── 1. Weighted FTS generated column ─────────────────────────────────────────

ALTER TABLE public.website_data DROP COLUMN IF EXISTS fts_weighted;
ALTER TABLE public.website_data ADD COLUMN fts_weighted tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(page_title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(heading, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(content, '')), 'C')
) STORED;

DROP INDEX IF EXISTS website_data_fts_weighted_idx;
CREATE INDEX website_data_fts_weighted_idx ON public.website_data USING gin(fts_weighted);

-- ── 2. FTS retrieval with OR-recall + coverage ranking ────────────────────────

DROP FUNCTION IF EXISTS match_documents_fts(text, int, uuid);
DROP FUNCTION IF EXISTS match_documents_fts(text, text, int, uuid, text);
CREATE FUNCTION match_documents_fts(
    query_text text,
    strict_text text DEFAULT NULL,
    match_count int DEFAULT 10,
    filter_bot_id uuid DEFAULT NULL,
    boost_content_type text DEFAULT NULL
)
RETURNS TABLE (
    id uuid,
    bot_id uuid,
    content text,
    source_url text,
    canonical_url text,
    page_title text,
    heading text,
    content_type text,
    fts_rank float,
    exact_match_score float
)
LANGUAGE plpgsql
AS $$
DECLARE
    query_lexemes text[];
    lexeme_queries tsquery[];
    or_query tsquery;
    strict_query tsquery;
    or_text text;
    term_count int;
BEGIN
    -- Multi-tenant isolation: never search without a bot scope.
    IF filter_bot_id IS NULL THEN
        RAISE EXCEPTION 'match_documents_fts: filter_bot_id is required';
    END IF;

    IF query_text IS NULL OR length(trim(query_text)) = 0 THEN
        RETURN;
    END IF;

    -- Stemmed, stopword-filtered lexemes of the query.
    SELECT array_agg(DISTINCT t.lexeme) INTO query_lexemes
    FROM unnest(to_tsvector('english', query_text)) AS t;

    -- Query was entirely stopwords ("how are you") — keep raw word tokens.
    IF coalesce(array_length(query_lexemes, 1), 0) = 0 THEN
        SELECT array_agg(DISTINCT w) INTO query_lexemes
        FROM regexp_split_to_table(lower(query_text), '[^a-z0-9]+') AS w
        WHERE length(w) > 1;
    END IF;

    IF coalesce(array_length(query_lexemes, 1), 0) = 0 THEN
        RETURN;
    END IF;

    term_count := array_length(query_lexemes, 1);

    -- Per-lexeme tsqueries (quoted literals are safe: lexemes never contain
    -- spaces).
    SELECT array_agg(to_tsquery('english', quote_literal(lex))) INTO lexeme_queries
    FROM unnest(query_lexemes) AS lex;

    -- OR query drives candidate recall: any single term is enough to surface
    -- a chunk; ranking decides relevance.
    SELECT string_agg(quote_literal(lex), ' | ') INTO or_text
    FROM unnest(query_lexemes) AS lex;

    BEGIN
        or_query := to_tsquery('english', or_text);
    EXCEPTION WHEN OTHERS THEN
        or_query := plainto_tsquery('english', query_text);
    END;

    IF or_query IS NULL THEN
        RETURN;
    END IF;

    -- Strict AND query (websearch syntax) earns a precision bonus. Matched
    -- against the user's original phrasing when provided, falling back to the
    -- (expanded) query text.
    BEGIN
        strict_query := websearch_to_tsquery('english', coalesce(strict_text, query_text));
    EXCEPTION WHEN OTHERS THEN
        strict_query := NULL;
    END;

    RETURN QUERY
    WITH candidates AS (
        SELECT
            w.id,
            w.bot_id,
            w.content,
            w.source_url,
            w.canonical_url,
            w.page_title,
            w.heading,
            w.content_type,
            w.fts_weighted,
            ts_rank_cd(w.fts_weighted, or_query) AS rank_cd,
            (SELECT count(*)::int
               FROM unnest(lexeme_queries) AS q
              WHERE w.fts_weighted @@ q) AS matched_terms
        FROM public.website_data w
        WHERE w.bot_id = filter_bot_id
          AND w.fts_weighted @@ or_query
    )
    SELECT
        c.id,
        c.bot_id,
        c.content,
        c.source_url,
        c.canonical_url,
        c.page_title,
        c.heading,
        c.content_type,
        c.rank_cd::float AS fts_rank,
        (
            -- Coverage: fraction of query terms present (dominant signal).
            2.0 * (c.matched_terms::float / term_count::float) +
            -- Precision: chunk satisfies the full AND query.
            CASE WHEN strict_query IS NOT NULL AND c.fts_weighted @@ strict_query
                 THEN 1.0 ELSE 0.0 END +
            -- Metadata: chunk's classified section type matches query intent.
            CASE WHEN boost_content_type IS NOT NULL
                  AND c.content_type = boost_content_type
                 THEN 0.75 ELSE 0.0 END +
            -- Weighted density: title (A) / heading (B) hits outweigh body (C).
            4.0 * c.rank_cd
        )::float AS exact_match_score
    FROM candidates c
    ORDER BY
        (2.0 * (c.matched_terms::float / term_count::float) +
         CASE WHEN strict_query IS NOT NULL AND c.fts_weighted @@ strict_query
              THEN 1.0 ELSE 0.0 END +
         CASE WHEN boost_content_type IS NOT NULL
              AND c.content_type = boost_content_type
              THEN 0.75 ELSE 0.0 END +
         4.0 * c.rank_cd) DESC,
        c.rank_cd DESC
    LIMIT match_count;
END;
$$;

-- ── 3. Vector search: require bot scope, return canonical_url/content_type ──

DROP FUNCTION IF EXISTS match_documents(vector(1536), float, int, uuid);
CREATE FUNCTION match_documents(
    query_embedding vector(1536),
    match_threshold float DEFAULT 0.3,
    match_count int DEFAULT 10,
    filter_bot_id uuid DEFAULT NULL
)
RETURNS TABLE (
    id uuid,
    bot_id uuid,
    content text,
    source_url text,
    canonical_url text,
    page_title text,
    heading text,
    content_type text,
    similarity float
)
LANGUAGE plpgsql
AS $$
BEGIN
    IF filter_bot_id IS NULL THEN
        RAISE EXCEPTION 'match_documents: filter_bot_id is required';
    END IF;

    IF query_embedding IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT
        w.id,
        w.bot_id,
        w.content,
        w.source_url,
        w.canonical_url,
        w.page_title,
        w.heading,
        w.content_type,
        (1 - (w.embedding <=> query_embedding))::float AS similarity
    FROM public.website_data w
    WHERE w.bot_id = filter_bot_id
      AND w.embedding IS NOT NULL
      AND (1 - (w.embedding <=> query_embedding)) > match_threshold
    ORDER BY w.embedding <=> query_embedding
    LIMIT match_count;
END;
$$;

GRANT EXECUTE ON FUNCTION match_documents_fts(text, text, int, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION match_documents(vector(1536), float, int, uuid) TO service_role;
