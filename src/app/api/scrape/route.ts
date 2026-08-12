import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createIngestionJob, runIngestionPipeline } from '@/utils/rag/ingestion';

export const dynamic = 'force-dynamic';

// ── Plan Quotas (1 page = 2,500 characters) ───────────────────
const PLAN_QUOTAS: Record<string, { charLimit: number; maxBots: number; maxPages: number; label: string }> = {
  try_it:  { charLimit:    500_000, maxBots: 1, maxPages: 200, label: 'Try It'  },
  starter: { charLimit:  2_500_000, maxBots: 2, maxPages: 1000, label: 'Starter' },
  apex:    { charLimit: 25_000_000, maxBots: 4, maxPages: 10000, label: 'Apex'    },
  pro:     { charLimit:  2_500_000, maxBots: 2, maxPages: 1000, label: 'Pro'     },
};
const DEFAULT_QUOTA = PLAN_QUOTAS.try_it;

// ── CORS Helper ───────────────────────────────────────────────
function getCorsHeaders(req: Request) {
  const origin = req.headers.get('origin');
  const allowedOrigins = [
    'https://estateflow11.netlify.app',
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
  ];

  let allowedOrigin = 'https://estateflow11.netlify.app';
  if (origin) {
    const isAllowed =
      allowedOrigins.includes(origin) ||
      origin.startsWith('http://localhost:') ||
      origin.startsWith('http://127.0.0.1:');
    if (isAllowed) allowedOrigin = origin;
  }

  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Credentials': 'true',
  };
}

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 200, headers: getCorsHeaders(req) });
}

function makeAdminDb() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { persistSession: false } }
  );
}

// ── POST /api/scrape ──────────────────────────────────────────
export async function POST(req: Request) {
  const corsHeaders = getCorsHeaders(req);

  try {
    const body = await req.json();
    let { url, website_url, botId, bot_id } = body;

    let targetUrl: string = (url || website_url || '').trim();
    const targetBotId: string = (botId || bot_id || '').trim();

    // 1. Validation
    if (!targetBotId) {
      return NextResponse.json({ error: 'Missing botId parameter.' }, { status: 400, headers: corsHeaders });
    }
    if (!targetUrl) {
      return NextResponse.json({ error: 'Missing website URL parameter.' }, { status: 400, headers: corsHeaders });
    }
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }

    try {
      new URL(targetUrl);
    } catch {
      return NextResponse.json({ error: 'Invalid URL format provided.' }, { status: 400, headers: corsHeaders });
    }

    const adminDb = makeAdminDb();

    // 2. Resolve bot & quota
    const { data: botRow } = await adminDb
      .from('bots')
      .select('id, plan, user_id')
      .eq('id', targetBotId)
      .maybeSingle();

    const tenantId = botRow?.user_id;
    const planKey = (botRow?.plan || 'try_it').toLowerCase();
    const quota = PLAN_QUOTAS[planKey] ?? DEFAULT_QUOTA;

    // 3. Create Async Crawl Job
    const jobId = await createIngestionJob(targetBotId, targetUrl, tenantId);

    console.log(`[SCRAPE] Initiated job ${jobId} for bot=${targetBotId} (${targetUrl})`);

    // 4. Run Ingestion Pipeline (Multi-page crawling, normalization, semantic chunking, embeddings, indexing)
    const pipelineResult = await runIngestionPipeline(jobId, targetBotId, targetUrl, tenantId, Math.min(quota.maxPages, 15));

    if (!pipelineResult.success) {
      return NextResponse.json(
        { error: 'Inaccessible website or zero extractable text content.', jobId, success: false },
        { status: 400, headers: corsHeaders }
      );
    }

    return NextResponse.json(
      {
        success: true,
        jobId,
        pages_crawled: pipelineResult.pagesCrawled,
        chunks_saved: pipelineResult.totalChunks,
        total_chars: pipelineResult.totalChars,
        plan: planKey,
        quota_limit: quota.charLimit,
      },
      { status: 200, headers: corsHeaders }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[SCRAPE] Pipeline error:', msg);
    return NextResponse.json({ error: `Knowledge ingestion error: ${msg}` }, { status: 500, headers: corsHeaders });
  }
}
