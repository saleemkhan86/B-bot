import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createClient as createServerClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { resolveBotAccess } from '@/utils/access';

export const dynamic = 'force-dynamic';

function getCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: getCorsHeaders() });
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ botId: string }> }
) {
  const corsHeaders = getCorsHeaders();

  try {
    const resolvedParams = await params;
    const botId = resolvedParams.botId;

    if (!botId) {
      return NextResponse.json({ error: 'Missing botId parameter' }, { status: 400, headers: corsHeaders });
    }

    // Authenticate user and verify ownership (knowledge management is owner-only)
    const supabase = await createServerClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders });
    }

    // Verify bot access and owner role
    const access = await resolveBotAccess(botId, user.id);
    if (!access) {
      return NextResponse.json({ error: 'Bot not found' }, { status: 404, headers: corsHeaders });
    }
    if (access.role !== 'owner') {
      return NextResponse.json({ error: 'Only the workspace owner can view bot knowledge.' }, { status: 403, headers: corsHeaders });
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      return NextResponse.json({ error: 'Database configuration missing' }, { status: 500, headers: corsHeaders });
    }

    const db = createClient(url, key, { auth: { persistSession: false } });

    // 1. Fetch Ingestion Jobs History
    const { data: jobs } = await db
      .from('ingestion_jobs')
      .select('*')
      .eq('bot_id', botId)
      .order('created_at', { ascending: false })
      .limit(10);

    // 2. Fetch Indexed Chunks & Metadata
    const { data: chunks } = await db
      .from('website_data')
      .select('id, source_url, page_title, heading, content_type, content, embedding, created_at')
      .eq('bot_id', botId)
      .order('created_at', { ascending: false })
      .limit(200);

    const chunkList = chunks || [];

    // Group pages discovered & chunk count per URL
    const urlMap = new Map<string, { title: string; contentType: string; chunkCount: number; sampleText: string; hasEmbedding: boolean }>();

    for (const chunk of chunkList as {
      source_url?: string;
      page_title?: string;
      content_type?: string;
      content: string;
      embedding?: number[] | null;
    }[]) {
      const pageUrl = chunk.source_url || 'Unknown';
      const existing = urlMap.get(pageUrl);
      if (existing) {
        existing.chunkCount += 1;
      } else {
        urlMap.set(pageUrl, {
          title: chunk.page_title || pageUrl,
          contentType: chunk.content_type || 'general',
          chunkCount: 1,
          sampleText: chunk.content.slice(0, 180),
          hasEmbedding: Array.isArray(chunk.embedding) && chunk.embedding.length > 0,
        });
      }
    }

    const pages = Array.from(urlMap.entries()).map(([sourceUrl, meta]) => ({
      sourceUrl,
      title: meta.title,
      contentType: meta.contentType,
      chunkCount: meta.chunkCount,
      sampleText: meta.sampleText,
      hasEmbedding: meta.hasEmbedding,
    }));

    return NextResponse.json(
      {
        botId,
        totalPagesDiscovered: pages.length,
        totalChunksIndexed: chunkList.length,
        pages,
        recentJobs: jobs || [],
        chunksPreview: chunkList.slice(0, 20).map((c: { id: string; source_url?: string; page_title?: string; heading?: string; content: string }) => ({
          id: c.id,
          url: c.source_url,
          title: c.page_title,
          heading: c.heading,
          snippet: c.content.slice(0, 150),
        })),
      },
      { status: 200, headers: corsHeaders }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500, headers: getCorsHeaders() });
  }
}
