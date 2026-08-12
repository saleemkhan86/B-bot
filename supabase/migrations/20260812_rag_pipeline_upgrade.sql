-- Database Migration for B.bot RAG Pipeline Upgrade
-- Date: 2026-08-12

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "vector";

-- 1. Ingestion Jobs Table
CREATE TABLE IF NOT EXISTS public.ingestion_jobs (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    bot_id UUID REFERENCES public.bots(id) ON DELETE CASCADE NOT NULL,
    tenant_id UUID REFERENCES public.users(id) ON DELETE CASCADE,
    starting_url TEXT NOT NULL,
    status TEXT DEFAULT 'PENDING' NOT NULL CHECK (status IN ('PENDING', 'CRAWLING', 'PROCESSING', 'EMBEDDING', 'INDEXING', 'COMPLETED', 'FAILED')),
    pages_discovered INT DEFAULT 0 NOT NULL,
    pages_crawled INT DEFAULT 0 NOT NULL,
    pages_failed INT DEFAULT 0 NOT NULL,
    total_chunks INT DEFAULT 0 NOT NULL,
    total_chars INT DEFAULT 0 NOT NULL,
    error_message TEXT,
    details JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- RLS for ingestion_jobs
ALTER TABLE public.ingestion_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can view ingestion jobs for their bots"
ON public.ingestion_jobs FOR ALL
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = ingestion_jobs.bot_id
        AND bots.user_id = auth.uid()
    )
);

-- 2. Enhance website_data metadata columns
DO $$ 
BEGIN 
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='tenant_id') THEN
        ALTER TABLE public.website_data ADD COLUMN tenant_id UUID REFERENCES public.users(id) ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='source_id') THEN
        ALTER TABLE public.website_data ADD COLUMN source_id TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='source_type') THEN
        ALTER TABLE public.website_data ADD COLUMN source_type TEXT DEFAULT 'website_crawl';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='source_url') THEN
        ALTER TABLE public.website_data ADD COLUMN source_url TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='canonical_url') THEN
        ALTER TABLE public.website_data ADD COLUMN canonical_url TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='page_title') THEN
        ALTER TABLE public.website_data ADD COLUMN page_title TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='heading') THEN
        ALTER TABLE public.website_data ADD COLUMN heading TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='content_type') THEN
        ALTER TABLE public.website_data ADD COLUMN content_type TEXT DEFAULT 'general';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='crawl_timestamp') THEN
        ALTER TABLE public.website_data ADD COLUMN crawl_timestamp TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now());
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='document_version') THEN
        ALTER TABLE public.website_data ADD COLUMN document_version INT DEFAULT 1;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='chunk_index') THEN
        ALTER TABLE public.website_data ADD COLUMN chunk_index INT DEFAULT 0;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='content_hash') THEN
        ALTER TABLE public.website_data ADD COLUMN content_hash TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='chunk_hash') THEN
        ALTER TABLE public.website_data ADD COLUMN chunk_hash TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='website_data' AND column_name='fts') THEN
        ALTER TABLE public.website_data ADD COLUMN fts tsvector GENERATED ALWAYS AS (
            to_tsvector('english', coalesce(page_title, '') || ' ' || coalesce(heading, '') || ' ' || content)
        ) STORED;
    END IF;
END $$;

-- Indexes
CREATE INDEX IF NOT EXISTS website_data_bot_id_idx ON public.website_data(bot_id);
CREATE INDEX IF NOT EXISTS website_data_source_url_idx ON public.website_data(source_url);
CREATE INDEX IF NOT EXISTS website_data_content_hash_idx ON public.website_data(content_hash);
CREATE INDEX IF NOT EXISTS website_data_fts_idx ON public.website_data USING gin(fts);

-- 3. Match Documents RPC (Vector Similarity)
CREATE OR REPLACE FUNCTION match_documents(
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
    page_title text,
    heading text,
    similarity float
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT
        w.id,
        w.bot_id,
        w.content,
        w.source_url,
        w.page_title,
        w.heading,
        1 - (w.embedding <=> query_embedding) AS similarity
    FROM public.website_data w
    WHERE (filter_bot_id IS NULL OR w.bot_id = filter_bot_id)
      AND (w.embedding IS NOT NULL)
      AND (1 - (w.embedding <=> query_embedding)) > match_threshold
    ORDER BY w.embedding <=> query_embedding
    LIMIT match_count;
END;
$$;

-- 4. Match Documents Hybrid RPC (Vector + Keyword Full-Text Search)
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
    page_title text,
    heading text,
    content_type text,
    score float
)
LANGUAGE plpgsql
AS $$
DECLARE
    parsed_query tsquery;
BEGIN
    -- Safe text query parsing
    parsed_query := websearch_to_tsquery('english', query_text);

    RETURN QUERY
    SELECT
        w.id,
        w.bot_id,
        w.content,
        w.source_url,
        w.page_title,
        w.heading,
        w.content_type,
        (
            COALESCE(ts_rank(w.fts, parsed_query), 0.0) * 2.0 +
            CASE 
                WHEN query_embedding IS NOT NULL AND w.embedding IS NOT NULL 
                THEN (1 - (w.embedding <=> query_embedding)) * 3.0
                ELSE 0.0 
            END +
            CASE 
                WHEN LOWER(w.page_title) LIKE '%' || LOWER(query_text) || '%' THEN 1.5 
                WHEN LOWER(w.heading) LIKE '%' || LOWER(query_text) || '%' THEN 1.0 
                ELSE 0.0 
            END
        )::float AS score
    FROM public.website_data w
    WHERE (filter_bot_id IS NULL OR w.bot_id = filter_bot_id)
      AND (
          (parsed_query IS NOT NULL AND w.fts @@ parsed_query)
          OR (query_embedding IS NOT NULL AND w.embedding IS NOT NULL AND (1 - (w.embedding <=> query_embedding)) > 0.2)
          OR (LOWER(w.content) LIKE '%' || LOWER(query_text) || '%')
      )
    ORDER BY score DESC
    LIMIT match_count;
END;
$$;
