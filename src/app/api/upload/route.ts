import { NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { getPlanConfig } from '@/config/plans';

export const dynamic = 'force-dynamic';

function getCorsHeaders(req: Request) {
  const origin = req.headers.get('origin');
  const allowedOrigins = [
    'https://app.bbot.fawzxenon.com',   // ← production B.bot frontend
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
    'null'
  ];

  let allowedOrigin = 'https://app.bbot.fawzxenon.com';
  if (origin) {
    const isAllowed = allowedOrigins.includes(origin) ||
      origin.startsWith('http://localhost:') ||
      origin.startsWith('http://127.0.0.1:');
    if (isAllowed) {
      allowedOrigin = origin;
    }
  }

  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Credentials': 'true',
  };
}

export async function OPTIONS(req: Request) {
  return new NextResponse(null, {
    status: 200,
    headers: getCorsHeaders(req),
  });
}

// ── Chunk text into ~500 token / ~1500 char blocks ─────────────────────────
function chunkText(text: string, chunkSize: number = 1500, overlap: number = 200): string[] {
  if (!text || text.trim().length === 0) return [];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + chunkSize, text.length);
    chunks.push(text.slice(start, end));
    if (end === text.length) break;
    start += (chunkSize - overlap);
  }
  return chunks;
}

// ── Generate Embeddings (temporarily disabled) ────────────────────────────
// Embeddings disabled - using PostgreSQL FTS only

export async function POST(req: Request) {
  const corsHeaders = getCorsHeaders(req);

  try {
    // Support both JSON and FormData
    let botId: string;
    let title: string;
    let content: string;

    const contentType = req.headers.get('content-type') || '';
    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      botId = (formData.get('botId') || formData.get('bot_id')) as string;
      const file = formData.get('file') as File;
      
      if (!file) {
        return NextResponse.json({ error: 'No file uploaded.' }, { status: 400, headers: corsHeaders });
      }
      title = file.name;
      content = await file.text(); // Simple text extraction for txt/csv
    } else {
      const body = await req.json();
      botId = body.botId || body.bot_id;
      title = body.title || 'Uploaded Document';
      content = body.content;
    }

    if (!botId || !content || typeof content !== 'string') {
      return NextResponse.json(
        { error: 'Missing required parameters: botId and content' },
        { status: 400, headers: corsHeaders }
      );
    }

    // ── 1. Authenticate user ────────────────────────────────────────────────
    const cookieStore = await cookies();
    const authSupabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      {
        cookies: {
          getAll() {
            return cookieStore.getAll();
          },
          setAll(cookiesToSet) {
            try {
              cookiesToSet.forEach(({ name, value, options }) => {
                cookieStore.set(name, value, options);
              });
            } catch {
              // Ignore cookie errors
            }
          },
        },
      }
    );

    const {
      data: { user },
      error: authError,
    } = await authSupabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { error: 'Unauthorized. Please log in.' },
        { status: 401, headers: corsHeaders }
      );
    }

    // Verify bot ownership
    const { data: bot, error: botErr } = await authSupabase
      .from('bots')
      .select('id')
      .eq('id', botId)
      .eq('user_id', user.id)
      .single();

    if (botErr || !bot) {
      return NextResponse.json(
        { error: 'Bot not found or you do not have permission to upload to this bot.' },
        { status: 404, headers: corsHeaders }
      );
    }

    // ── 2. Create Service Role client to bypass RLS ─────────────────────────
    const supabaseAdminKey = process.env.SUPABASE_SERVICE_ROLE_KEY || 
                              process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 
                              process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;

    const adminSupabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      supabaseAdminKey,
      {
        cookies: {
          getAll() { return []; },
          setAll() {},
        },
      }
    );

    // ── 2b. Enforce plan page limits ─────────────────────────────────────────
    let planTier = 'try_it';
    const { data: subData } = await adminSupabase
      .from('subscriptions')
      .select('plan, status')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .maybeSingle();

    if (subData && (subData.status === 'active' || subData.status === 'trialing')) {
      planTier = subData.plan || 'try_it';
    } else {
      const { data: userData } = await adminSupabase
        .from('users')
        .select('plan')
        .eq('id', user.id)
        .maybeSingle();
      planTier = userData?.plan || 'try_it';
    }

    const planConfig = getPlanConfig(planTier);

    const { count: existingPageCount } = await adminSupabase
      .from('website_data')
      .select('*', { count: 'exact', head: true })
      .eq('bot_id', botId);

    if ((existingPageCount || 0) >= planConfig.maxPages) {
      return NextResponse.json(
        { error: `Page limit reached for your plan (${planConfig.maxPages} pages). Upgrade to add more.` },
        { status: 429, headers: corsHeaders }
      );
    }

    // ── 3. Chunk text & generate embeddings ─────────────────────────────────
    const chunks = chunkText(content);
    const recordsToInsert = [];

    // Embeddings disabled - using PostgreSQL FTS only
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];

      recordsToInsert.push({
        bot_id: botId,
        title: `${title} (Part ${i + 1}/${chunks.length})`,
        content: chunk,
      });
    }

    // ── 4. Insert into website_data table ───────────────────────────────────
    const { error: insertError } = await adminSupabase
      .from('website_data')
      .insert(recordsToInsert);

    if (insertError) {
      console.error('Upload API: Database insert failed:', insertError);
      return NextResponse.json(
        { error: `Failed to save knowledge chunks: ${insertError.message}` },
        { status: 500, headers: corsHeaders }
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: `Successfully processed and stored ${chunks.length} knowledge chunk(s).`,
        chunksCount: chunks.length,
      },
      { status: 200, headers: corsHeaders }
    );

  } catch (err: any) {
    console.error('Upload API: Unexpected error:', err);
    return NextResponse.json(
      { error: `An unexpected error occurred: ${err.message || err}` },
      { status: 500, headers: corsHeaders }
    );
  }
}
