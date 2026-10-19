import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createClient as createUserClient } from '@/utils/supabase/server';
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

export async function GET(req: Request) {
  const corsHeaders = getCorsHeaders();

  try {
    const { searchParams } = new URL(req.url);
    const jobId = searchParams.get('jobId') || searchParams.get('job_id');
    const botId = searchParams.get('botId') || searchParams.get('bot_id');

    // Ingestion job rows carry a tenant's URLs and crawl progress, so this route
    // cannot stay open: an unauthenticated caller could enumerate any job by id.
    const auth = await createUserClient();
    const { data: { user }, error: userError } = await auth.auth.getUser();
    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders });
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      return NextResponse.json({ error: 'Database configuration missing' }, { status: 500, headers: corsHeaders });
    }

    const db = createClient(url, key, { auth: { persistSession: false } });

    if (jobId) {
      const { data: job, error } = await db.from('ingestion_jobs').select('*').eq('id', jobId).single();
      if (error || !job) {
        return NextResponse.json({ error: 'Ingestion job not found' }, { status: 404, headers: corsHeaders });
      }
      const access = await resolveBotAccess(job.bot_id, user.id);
      if (!access) {
        return NextResponse.json({ error: 'Ingestion job not found' }, { status: 404, headers: corsHeaders });
      }
      return NextResponse.json({ job }, { status: 200, headers: corsHeaders });
    }

    if (botId) {
      const access = await resolveBotAccess(botId, user.id);
      if (!access) {
        return NextResponse.json({ error: 'Bot not found' }, { status: 404, headers: corsHeaders });
      }
      const { data: jobs } = await db
        .from('ingestion_jobs')
        .select('*')
        .eq('bot_id', botId)
        .order('created_at', { ascending: false })
        .limit(5);

      return NextResponse.json({ jobs: jobs || [] }, { status: 200, headers: corsHeaders });
    }

    return NextResponse.json({ error: 'Missing jobId or botId query parameter' }, { status: 400, headers: corsHeaders });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500, headers: corsHeaders });
  }
}
