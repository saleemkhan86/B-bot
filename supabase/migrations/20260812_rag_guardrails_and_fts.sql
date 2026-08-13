-- B.bot RAG guardrails and DB-side FTS retrieval support
-- Date: 2026-08-12

CREATE EXTENSION IF NOT EXISTS "vector";
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Bot-scoped semantic blocked-question examples.
CREATE TABLE IF NOT EXISTS public.bot_blocked_question_examples (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    bot_id UUID REFERENCES public.bots(id) ON DELETE CASCADE NOT NULL,
    category TEXT NOT NULL,
    example_question TEXT NOT NULL,
    fallback_response TEXT,
    threshold FLOAT DEFAULT 0.82 NOT NULL CHECK (threshold >= 0.0 AND threshold <= 1.0),
    embedding vector(1536),
    enabled BOOLEAN DEFAULT true NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

ALTER TABLE public.bot_blocked_question_examples ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can manage blocked questions for their bots"
ON public.bot_blocked_question_examples FOR ALL
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = bot_blocked_question_examples.bot_id
        AND bots.user_id = auth.uid()
    )
);

CREATE INDEX IF NOT EXISTS bot_blocked_question_examples_bot_enabled_idx
ON public.bot_blocked_question_examples(bot_id, enabled);

-- FTS-only candidate RPC used by the app to preserve app-side RRF between
-- vector and keyword/FTS ranks without loading broad row scans into Node.js.
CREATE OR REPLACE FUNCTION match_documents_fts(
    query_text text,
    match_count int DEFAULT 30,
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
    normalized_query text;
BEGIN
    normalized_query := lower(trim(coalesce(query_text, '')));

    IF normalized_query = '' THEN
        RETURN;
    END IF;

    parsed_query := websearch_to_tsquery('english', normalized_query);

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
        COALESCE(ts_rank(w.fts, parsed_query), 0.0)::float AS fts_rank,
        (
            CASE WHEN lower(coalesce(w.page_title, '')) LIKE '%' || normalized_query || '%' THEN 1.5 ELSE 0.0 END +
            CASE WHEN lower(coalesce(w.heading, '')) LIKE '%' || normalized_query || '%' THEN 1.2 ELSE 0.0 END +
            CASE WHEN lower(coalesce(w.content, '')) LIKE '%' || normalized_query || '%' THEN 1.0 ELSE 0.0 END
        )::float AS exact_match_score
    FROM public.website_data w
    WHERE (filter_bot_id IS NULL OR w.bot_id = filter_bot_id)
      AND (
          (parsed_query IS NOT NULL AND w.fts @@ parsed_query)
          OR lower(coalesce(w.page_title, '')) LIKE '%' || normalized_query || '%'
          OR lower(coalesce(w.heading, '')) LIKE '%' || normalized_query || '%'
          OR lower(coalesce(w.content, '')) LIKE '%' || normalized_query || '%'
      )
    ORDER BY
        COALESCE(ts_rank(w.fts, parsed_query), 0.0) DESC,
        (
            CASE WHEN lower(coalesce(w.page_title, '')) LIKE '%' || normalized_query || '%' THEN 1.5 ELSE 0.0 END +
            CASE WHEN lower(coalesce(w.heading, '')) LIKE '%' || normalized_query || '%' THEN 1.2 ELSE 0.0 END +
            CASE WHEN lower(coalesce(w.content, '')) LIKE '%' || normalized_query || '%' THEN 1.0 ELSE 0.0 END
        ) DESC
    LIMIT match_count;
END;
$$;
