import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createClient as createAuthClient } from '@/utils/supabase/server';
import { resolveBotAccess } from '@/utils/access';
import { fetchUserPlanTier } from '@/utils/billing/entitlements';
import { createIngestionJob, runIngestionPipeline } from '@/utils/rag/ingestion';
import { getPlanConfig } from '@/config/plans';

export const dynamic = 'force-dynamic';

// ── CORS Helper ───────────────────────────────────────────────
// Include both the production origin (app.bbot.fawzxenon.com) and localhost for dev.
// NOTE: estateflow11.netlify.app was a stale leftover from a different project.
function getCorsHeaders(req: Request) {
  const origin = req.headers.get('origin') || '';

  const allowedOrigins = [
    'https://app.bbot.fawzxenon.com',   // ← production B.bot frontend
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
  ];

  // Always start with a safe fallback; override if origin is in the allow-list.
  let allowedOrigin = 'https://app.bbot.fawzxenon.com';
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
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('[scrape] NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not configured');
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

// ── POST /api/scrape ──────────────────────────────────────────
export async function POST(req: Request) {
  const corsHeaders = getCorsHeaders(req);

  // ── Structured diagnostics (safe — never logs secrets or tokens) ──
  const diag: Record<string, unknown> = {
    botIdPresent: false,
    urlPresent: false,
    urlValid: false,
    botFound: false,
    pipelineStarted: false,
  };

  try {
    // 1. Parse body
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      console.error('[SCRAPE] Invalid JSON body');
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400, headers: corsHeaders });
    }

    const { url, website_url, botId, bot_id } = body as Record<string, string | undefined>;

    let targetUrl: string = (url || website_url || '').trim();
    const targetBotId: string = (botId || bot_id || '').trim();

    diag.botIdPresent = Boolean(targetBotId);
    diag.urlPresent   = Boolean(targetUrl);

    // 2. Input validation — return 400 ONLY for bad client input
    if (!targetBotId) {
      console.warn('[SCRAPE] Missing botId', diag);
      return NextResponse.json({ error: 'Missing botId parameter.' }, { status: 400, headers: corsHeaders });
    }
    if (!targetUrl) {
      console.warn('[SCRAPE] Missing URL', diag);
      return NextResponse.json({ error: 'Missing website URL parameter.' }, { status: 400, headers: corsHeaders });
    }

    // Normalize — prepend https:// if protocol is missing
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }

    try {
      new URL(targetUrl);
      diag.urlValid = true;
    } catch {
      console.warn('[SCRAPE] Invalid URL format:', targetUrl, diag);
      return NextResponse.json({ error: 'Invalid URL format provided.' }, { status: 400, headers: corsHeaders });
    }

    // ── Authorization: scraping feeds bot knowledge, owner-only ──
    const authSupabase = await createAuthClient();
    const { data: { user: authUser } } = await authSupabase.auth.getUser();

    if (!authUser) {
      console.warn('[SCRAPE] Unauthenticated request rejected', diag);
      return NextResponse.json({ error: 'Unauthorized. Please log in.' }, { status: 401, headers: corsHeaders });
    }

    const botAccess = await resolveBotAccess(targetBotId, authUser.id);
    if (!botAccess) {
      console.warn('[SCRAPE] Bot access denied:', targetBotId, diag);
      return NextResponse.json({ error: 'Bot not found. Verify the bot ID and try again.' }, { status: 404, headers: corsHeaders });
    }
    if (botAccess.role !== 'owner') {
      console.warn('[SCRAPE] Non-owner blocked from ingestion:', targetBotId, diag);
      return NextResponse.json({ error: 'Only the workspace owner can update bot knowledge.' }, { status: 403, headers: corsHeaders });
    }

    const adminDb = makeAdminDb();

    // 3. Resolve bot — select only columns that actually exist (no `plan` column in bots table)
    const { data: botRow, error: botFetchErr } = await adminDb
      .from('bots')
      .select('id, user_id')
      .eq('id', targetBotId)
      .maybeSingle();

    if (botFetchErr) {
      console.error('[SCRAPE] Bot fetch DB error:', botFetchErr.message, diag);
      return NextResponse.json(
        { error: 'Database error resolving bot. Please try again.' },
        { status: 500, headers: corsHeaders }
      );
    }

    diag.botFound = Boolean(botRow);

    if (!botRow) {
      console.warn('[SCRAPE] Bot not found:', targetBotId, diag);
      return NextResponse.json(
        { error: 'Bot not found. Verify the bot ID and try again.' },
        { status: 404, headers: corsHeaders }
      );
    }

    const tenantId = botRow.user_id as string | undefined;

    // Resolve the owner's plan tier via shared entitlement logic
    // (src/utils/billing/entitlements.ts). Fail closed on lookup errors.
    let planTier = 'free';
    if (tenantId) {
      try {
        planTier = await fetchUserPlanTier(adminDb, tenantId, 'free');
      } catch (planErr) {
        console.error('[SCRAPE] plan resolution failed:', planErr);
        return NextResponse.json(
          { error: 'Unable to verify your plan. Please try again shortly.' },
          { status: 503, headers: corsHeaders }
        );
      }
    }

    const planConfig = getPlanConfig(planTier);

    // Count existing pages for this bot to enforce the total page limit.
    const { count: existingPageCount } = await adminDb
      .from('website_data')
      .select('*', { count: 'exact', head: true })
      .eq('bot_id', targetBotId);

    const remainingPages = Math.max(0, planConfig.maxPages - (existingPageCount || 0));
    if (remainingPages <= 0) {
      return NextResponse.json(
        { error: `Page limit reached for your plan (${planConfig.maxPages} pages). Upgrade to add more.` },
        { status: 429, headers: corsHeaders }
      );
    }

    const scrapeLimit = Math.min(planConfig.maxPages, remainingPages, 15);

    // 4. Create ingestion job record
    const jobId = await createIngestionJob(targetBotId, targetUrl, tenantId);

    console.log(`[SCRAPE] Job ${jobId} initiated — bot=${targetBotId} url=${targetUrl}`);
    diag.pipelineStarted = true;

    // 5. Run ingestion pipeline synchronously.
    //    On Netlify, ensure the function timeout is >= 26s (set in netlify.toml).
    //    The pipeline itself limits Firecrawl to 25s + adds ~5s for DB writes.
    const pipelineResult = await runIngestionPipeline(
      jobId,
      targetBotId,
      targetUrl,
      tenantId,
      scrapeLimit
    );

    if (!pipelineResult.success) {
      // This is an INFRA / content failure — NOT a bad client request.
      // Return 422 (Unprocessable) so the frontend can distinguish it from 400 (bad input).
      console.warn(`[SCRAPE] Pipeline failed for job ${jobId}`, diag);
      return NextResponse.json(
        {
          error: 'Could not extract usable content from the website. The site may be inaccessible, behind authentication, or contain no readable text.',
          jobId,
          success: false,
          diag,
        },
        { status: 422, headers: corsHeaders }
      );
    }

    console.log(`[SCRAPE] Job ${jobId} success — pages=${pipelineResult.pagesCrawled} chunks=${pipelineResult.totalChunks}`);

    return NextResponse.json(
      {
        success: true,
        jobId,
        pages_crawled: pipelineResult.pagesCrawled,
        chunks_saved: pipelineResult.totalChunks,
        total_chars: pipelineResult.totalChars,
        quota_limit: planConfig.maxPages,
      },
      { status: 200, headers: corsHeaders }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[SCRAPE] Unhandled pipeline error:', msg, diag);
    return NextResponse.json(
      { error: `Knowledge ingestion error: ${msg}`, diag },
      { status: 500, headers: corsHeaders }
    );
  }
}
