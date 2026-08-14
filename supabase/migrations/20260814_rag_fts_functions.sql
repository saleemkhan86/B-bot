-- B.bot RAG Retrieval Functions Migration
-- Date: 2026-08-14
-- Purpose: Add missing FTS and hybrid RPC functions for RAG retrieval

-- 1. Full-Text Search RPC Function
-- Used by HybridRetriever for keyword-based document search
CREATE OR REPLACE FUNCTION match_documents_fts(
    query_text text,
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
    fts_rank float,
    exact_match_score float
)
LANGUAGE plpgsql
AS $$
DECLARE
    parsed_query tsquery;
    search_term text;
BEGIN
    -- Handle empty query
    IF query_text IS NULL OR length(trim(query_text)) = 0 THEN
        RETURN;
    END IF;

    -- Extract first significant term for LIKE matching
    search_term := trim(split_part(query_text, ' ', 1));
    
    -- Try websearch_to_tsquery first (handles phrases better), fall back to plain
    BEGIN
        parsed_query := websearch_to_tsquery('english', query_text);
    EXCEPTION WHEN OTHERS THEN
        parsed_query := plainto_tsquery('english', query_text);
    END;

    -- If parsing failed, return empty
    IF parsed_query IS NULL THEN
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
        COALESCE(ts_rank(w.fts, parsed_query), 0)::float AS fts_rank,
        -- Exact match score: bonus for title/heading matches + content matches
        (
            CASE WHEN LOWER(w.page_title) LIKE '%' || LOWER(search_term) || '%' THEN 2.0 ELSE 0.0 END +
            CASE WHEN LOWER(w.heading) LIKE '%' || LOWER(search_term) || '%' THEN 1.5 ELSE 0.0 END +
            CASE WHEN LOWER(w.content) LIKE '%' || LOWER(search_term) || '%' THEN 1.0 ELSE 0.0 END
        )::float AS exact_match_score
    FROM public.website_data w
    WHERE (filter_bot_id IS NULL OR w.bot_id = filter_bot_id)
      AND w.fts IS NOT NULL
      AND w.fts @@ parsed_query
    ORDER BY ts_rank(w.fts, parsed_query) DESC, exact_match_score DESC
    LIMIT match_count;
END;
$$;

-- 2. Hybrid Search RPC Function  
-- Combines vector similarity + FTS ranking
-- This ensures the function exists even if previous migration failed
CREATE OR REPLACE FUNCTION match_documents_hybrid(
    query_text text,
    query_embedding vector(1536) DEFAULT NULL,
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
    score float,
    fts_rank float,
    vector_score float
)
LANGUAGE plpgsql
AS $$
DECLARE
    parsed_query tsquery;
    search_term text;
BEGIN
    -- Handle empty query
    IF query_text IS NULL OR length(trim(query_text)) = 0 THEN
        RETURN;
    END IF;

    -- Extract first significant term for LIKE matching
    search_term := trim(split_part(query_text, ' ', 1));
    
    -- Parse query for FTS
    BEGIN
        parsed_query := websearch_to_tsquery('english', query_text);
    EXCEPTION WHEN OTHERS THEN
        parsed_query := plainto_tsquery('english', query_text);
    END;

    -- Return empty if no valid query
    IF parsed_query IS NULL THEN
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
        (
            -- FTS rank (0-1 normalized by dividing by max possible rank)
            COALESCE(ts_rank(w.fts, parsed_query), 0.0) * 2.0 +
            -- Vector similarity (0-1 scale)
            CASE 
                WHEN query_embedding IS NOT NULL AND w.embedding IS NOT NULL 
                THEN (1 - (w.embedding <=> query_embedding)) * 3.0
                ELSE 0.0 
            END +
            -- Title/heading match bonus
            CASE 
                WHEN LOWER(w.page_title) LIKE '%' || LOWER(search_term) || '%' THEN 1.5 
                WHEN LOWER(w.heading) LIKE '%' || LOWER(search_term) || '%' THEN 1.0 
                ELSE 0.0 
            END +
            -- Exact content match bonus
            CASE WHEN LOWER(w.content) LIKE '%' || LOWER(search_term) || '%' THEN 0.5 ELSE 0.0 END
        )::float AS score,
        COALESCE(ts_rank(w.fts, parsed_query), 0)::float AS fts_rank,
        CASE 
            WHEN query_embedding IS NOT NULL AND w.embedding IS NOT NULL 
            THEN (1 - (w.embedding <=> query_embedding))::float 
            ELSE 0.0 
        END AS vector_score
    FROM public.website_data w
    WHERE (filter_bot_id IS NULL OR w.bot_id = filter_bot_id)
      AND (
          -- Has FTS match
          (parsed_query IS NOT NULL AND w.fts IS NOT NULL AND w.fts @@ parsed_query)
          OR
          -- Has vector match (if embedding provided)
          (query_embedding IS NOT NULL AND w.embedding IS NOT NULL AND (1 - (w.embedding <=> query_embedding)) > 0.2)
          OR
          -- Has keyword match in content
          (LOWER(w.content) LIKE '%' || LOWER(search_term) || '%')
      )
    ORDER BY score DESC
    LIMIT match_count;
END;
$$;

-- 3. Ensure website_data has required columns and FTS vector
-- (Add if missing for safety)
DO $$ 
BEGIN 
    -- Ensure fts column exists
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='fts') THEN
        ALTER TABLE public.website_data ADD COLUMN fts tsvector GENERATED ALWAYS AS (
            to_tsvector('english', coalesce(page_title, '') || ' ' || coalesce(heading, '') || ' ' || content)
        ) STORED;
    END IF;

    -- Ensure embedding column exists with vector type
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='embedding') THEN
        ALTER TABLE public.website_data ADD COLUMN embedding vector(1536);
    END IF;
END $$;

-- 4. Create/recreate indexes for FTS and vector search
DROP INDEX IF EXISTS website_data_fts_idx;
CREATE INDEX website_data_fts_idx ON public.website_data USING gin(fts);

DROP INDEX IF EXISTS website_data_embedding_idx;
CREATE INDEX website_data_embedding_idx ON public.website_data USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

DROP INDEX IF EXISTS website_data_bot_id_idx;
CREATE INDEX website_data_bot_id_idx ON public.website_data(bot_id);

-- Grant execute permissions to service role (for RPC calls)
GRANT EXECUTE ON FUNCTION match_documents_fts TO service_role;
GRANT EXECUTE ON FUNCTION match_documents_hybrid TO service_role;
GRANT EXECUTE ON FUNCTION match_documents TO service_role;