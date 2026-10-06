-- B.bot Multi-Tenant Hardening: match_documents_hybrid
-- Date: 2026-10-03
-- Purpose:
--   The v2 migration (20260928) hardened match_documents and match_documents_fts
--   to REQUIRE filter_bot_id, but missed match_documents_hybrid. This function
--   still allows NULL filter_bot_id which would search across ALL tenants.
--   Although no application code currently calls this function, hardening it
--   prevents accidental cross-tenant data leakage if it is ever used.

DROP FUNCTION IF EXISTS match_documents_hybrid(text, vector(1536), int, uuid);
CREATE FUNCTION match_documents_hybrid(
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
    -- Multi-tenant isolation: never search without a bot scope.
    IF filter_bot_id IS NULL THEN
        RAISE EXCEPTION 'match_documents_hybrid: filter_bot_id is required';
    END IF;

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
    WHERE w.bot_id = filter_bot_id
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

GRANT EXECUTE ON FUNCTION match_documents_hybrid(text, vector(1536), int, uuid) TO service_role;
