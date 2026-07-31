import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/utils/supabase/admin';

export const dynamic = 'force-dynamic';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

/**
 * GET /api/admin-health
 *
 * Returns a JSON report checking:
 *  1. SUPABASE_SERVICE_ROLE_KEY format (must start with eyJ for JWT)
 *  2. supabaseAdmin can query the `bots` table
 *  3. supabaseAdmin can query the `chat_sessions` table
 *  4. supabaseAdmin can query the `chat_messages` table
 *
 * ⚠️  Remove or restrict this route before going to production.
 */
export async function GET() {
  const report: Record<string, unknown> = {};

  // ── 1. Service role key format check ─────────────────────────────────────
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  report.service_role_key = {
    present:    svcKey.length > 0,
    looks_like_jwt: svcKey.startsWith('eyJ'),
    prefix:     svcKey.slice(0, 12) + '...',
    warning:    !svcKey.startsWith('eyJ')
      ? '⚠️  Key does not start with eyJ. Go to Supabase → Project Settings → API → service_role (secret). ' +
        'The sb_secret_... key is the new publishable key, NOT the service role JWT.'
      : null,
  };

  // ── 2. Probe bots table ───────────────────────────────────────────────────
  try {
    const { data, error, status } = await supabaseAdmin
      .from('bots')
      .select('id, name')
      .limit(1);

    report.bots_table = {
      ok:     !error,
      status,
      count:  data?.length ?? 0,
      error:  error ? { message: error.message, code: (error as any).code } : null,
    };
  } catch (e: any) {
    report.bots_table = { ok: false, error: e?.message };
  }

  // ── 3. Probe chat_sessions table ─────────────────────────────────────────
  try {
    const { data, error, status, count } = await supabaseAdmin
      .from('chat_sessions')
      .select('id', { count: 'exact', head: false })
      .limit(1);

    report.chat_sessions_table = {
      ok:     !error,
      status,
      total_rows: count ?? data?.length ?? 0,
      error:  error ? { message: error.message, code: (error as any).code } : null,
    };
  } catch (e: any) {
    report.chat_sessions_table = { ok: false, error: e?.message };
  }

  // ── 4. Probe chat_messages table ─────────────────────────────────────────
  try {
    const { data, error, status, count } = await supabaseAdmin
      .from('chat_messages')
      .select('id', { count: 'exact', head: false })
      .limit(1);

    report.chat_messages_table = {
      ok:     !error,
      status,
      total_rows: count ?? data?.length ?? 0,
      error:  error ? { message: error.message, code: (error as any).code } : null,
    };
  } catch (e: any) {
    report.chat_messages_table = { ok: false, error: e?.message };
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  const allOk =
    (report.service_role_key as any).looks_like_jwt &&
    (report.bots_table as any).ok &&
    (report.chat_sessions_table as any).ok &&
    (report.chat_messages_table as any).ok;

  return NextResponse.json(
    {
      status:  allOk ? '✅ Admin client is healthy' : '❌ Issues detected — see report below',
      report,
    },
    { headers: corsHeaders }
  );
}
