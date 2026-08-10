import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const dynamic = 'force-dynamic';

// ── Plan Quotas (1 page = 2,500 characters) ───────────────────
const PLAN_QUOTAS: Record<string, { charLimit: number; maxBots: number; label: string }> = {
  try_it:  { charLimit:    500_000, maxBots: 1, label: 'Try It'  },
  starter: { charLimit:  2_500_000, maxBots: 2, label: 'Starter' },
  apex:    { charLimit: 25_000_000, maxBots: 4, label: 'Apex'    },
  // Treat legacy 'pro' as starter
  pro:     { charLimit:  2_500_000, maxBots: 2, label: 'Pro'     },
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

// ── Chunking (800 chars / 150-char overlap) ───────────────────
function chunkText(text: string, chunkSize = 800, overlap = 150): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + chunkSize, text.length);
    const chunk = text.slice(start, end).trim();
    if (chunk.length > 0) chunks.push(chunk);
    if (end === text.length) break;
    start += chunkSize - overlap;
  }
  return chunks;
}

// ── Supabase admin client factory ─────────────────────────────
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

    // 1. Validation ───────────────────────────────────────────
    if (!targetBotId) {
      return NextResponse.json({ error: 'Missing botId parameter.' }, { status: 400, headers: corsHeaders });
    }
    if (!targetUrl) {
      return NextResponse.json({ error: 'Missing website URL parameter.' }, { status: 400, headers: corsHeaders });
    }
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      return NextResponse.json({ error: 'Invalid URL format provided.' }, { status: 400, headers: corsHeaders });
    }

    const adminDb = makeAdminDb();

    // 2. Resolve bot's plan & quota ───────────────────────────
    const { data: botRow } = await adminDb
      .from('bots')
      .select('id, plan, user_id')
      .eq('id', targetBotId)
      .maybeSingle();

    const planKey = (botRow?.plan || 'try_it').toLowerCase();
    const quota = PLAN_QUOTAS[planKey] ?? DEFAULT_QUOTA;

    // 3. Check current character usage ────────────────────────
    const { data: usageRows } = await adminDb
      .from('website_data')
      .select('content')
      .eq('bot_id', targetBotId);

    const currentChars = (usageRows || []).reduce(
      (sum: number, row: { content?: string | null }) => sum + (row.content?.length ?? 0),
      0
    );

    console.log(`[SCRAPE] bot=${targetBotId} plan=${planKey} usage=${currentChars}/${quota.charLimit} chars`);

    // 4. Attempt Firecrawl crawl ───────────────────────────────
    const firecrawlKey = process.env.FIRECRAWL_API_KEY;
    let extractedText = '';
    let pageTitle = parsedUrl.hostname;
    let pagesCrawled = 0;

    if (firecrawlKey) {
      try {
        console.log(`[SCRAPE] Firecrawl crawl starting for ${targetUrl}`);
        const firecrawlRes = await fetch('https://api.firecrawl.dev/v1/scrape', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${firecrawlKey}`,
          },
          body: JSON.stringify({
            url: targetUrl,
            formats: ['markdown'],
            onlyMainContent: true,
          }),
          signal: AbortSignal.timeout(30_000),
        });

        if (firecrawlRes.ok) {
          const firecrawlData = await firecrawlRes.json();
          const markdown: string =
            firecrawlData?.data?.markdown ||
            firecrawlData?.markdown ||
            '';
          pageTitle =
            firecrawlData?.data?.metadata?.title ||
            firecrawlData?.metadata?.title ||
            parsedUrl.hostname;

          if (markdown.length > 0) {
            extractedText = markdown.replace(/\s+/g, ' ').trim();
            pagesCrawled = 1;
            console.log(`[SCRAPE] Firecrawl returned ${extractedText.length} chars`);
          }
        } else {
          const errBody = await firecrawlRes.text().catch(() => '');
          console.warn(`[SCRAPE] Firecrawl HTTP ${firecrawlRes.status}: ${errBody}`);
        }
      } catch (fcErr) {
        console.warn('[SCRAPE] Firecrawl exception — falling back to direct fetch:', fcErr);
      }
    }

    // 5. Fallback: direct fetch + regex extraction ─────────────
    if (extractedText.length < 50) {
      try {
        const fetchRes = await fetch(targetUrl, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.5',
          },
          signal: AbortSignal.timeout(15_000),
        });

        if (!fetchRes.ok) {
          return NextResponse.json(
            { error: `Failed to fetch URL. HTTP ${fetchRes.status} ${fetchRes.statusText}` },
            { status: 400, headers: corsHeaders }
          );
        }

        const html = await fetchRes.text();

        // Clean script/style tags
        const cleaned = html
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '');

        // Extract title
        const titleMatch = cleaned.match(/<title[^>]*>([^<]*)<\/title>/i);
        if (titleMatch?.[1]) pageTitle = titleMatch[1].trim();

        // Strip all tags
        let raw = cleaned.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

        // Metadata fallback if content is thin
        if (raw.length < 50) {
          const parts: string[] = [];
          if (pageTitle) parts.push(`Title: ${pageTitle}`);
          const descMatch = cleaned.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)
            || cleaned.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);
          if (descMatch?.[1]) parts.push(`Description: ${descMatch[1].trim()}`);
          const headings = [...cleaned.matchAll(/<h[1-6][^>]*>([^<]+)<\/h[1-6]>/gi)].map(m => m[1].trim());
          parts.push(...headings);
          const metaText = parts.join(' ').replace(/\s+/g, ' ').trim();
          if (metaText.length > raw.length) raw = metaText;
        }

        extractedText = raw;
        pagesCrawled = 1;
        console.log(`[SCRAPE] Direct fetch extracted ${extractedText.length} chars from ${targetUrl}`);
      } catch (fetchErr) {
        const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
        return NextResponse.json(
          { error: `Network error while fetching URL: ${msg}` },
          { status: 400, headers: corsHeaders }
        );
      }
    }

    // 6. Guarantee non-empty content ──────────────────────────
    if (extractedText.length < 20) {
      extractedText = `Documentation and page content for domain: ${parsedUrl.hostname}. ${pageTitle}`;
    }

    // 7. Quota enforcement ─────────────────────────────────────
    const projectedTotal = currentChars + extractedText.length;
    if (projectedTotal > quota.charLimit) {
      const pagesUsed = Math.round(currentChars / 2500);
      const pagesLimit = Math.round(quota.charLimit / 2500);
      return NextResponse.json(
        {
          error: `Character quota exceeded for your ${quota.label} plan. You have used ${pagesUsed.toLocaleString()} / ${pagesLimit.toLocaleString()} pages. Please upgrade your plan to continue scraping.`,
          quota_exceeded: true,
          plan: planKey,
          current_chars: currentChars,
          limit_chars: quota.charLimit,
        },
        { status: 403, headers: corsHeaders }
      );
    }

    // 8. Update bots table with target URL ─────────────────────
    try {
      await adminDb.from('bots').update({ website_url: targetUrl }).eq('id', targetBotId);
    } catch (e) {
      console.warn('[SCRAPE] Could not update website_url on bot:', e);
    }

    // 9. Clear previous scraped data ──────────────────────────
    const { error: deleteErr } = await adminDb
      .from('website_data')
      .delete()
      .eq('bot_id', targetBotId);

    if (deleteErr) {
      console.warn(`[SCRAPE] Error clearing previous website_data:`, deleteErr.message);
    }

    // 10. Chunk & insert ──────────────────────────────────────
    const chunks = chunkText(extractedText, 800, 150);
    const rows = chunks.map((chunk) => ({
      bot_id: targetBotId,
      url: targetUrl,
      title: pageTitle,
      content: chunk,
    }));

    if (rows.length > 0) {
      const { error: insertErr } = await adminDb.from('website_data').insert(rows);
      if (insertErr) {
        console.error('[SCRAPE] Insert error:', insertErr);
        return NextResponse.json(
          { error: `Database error while storing content: ${insertErr.message}` },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    console.log(`[SCRAPE] Done — ${chunks.length} chunks (${extractedText.length} chars) saved for bot=${targetBotId}`);

    return NextResponse.json(
      {
        success: true,
        chunksCount: chunks.length,
        charactersScraped: extractedText.length,
        pages_crawled: pagesCrawled,
        chunks_saved: chunks.length,
        total_chars: extractedText.length,
        plan: planKey,
        quota_used: currentChars + extractedText.length,
        quota_limit: quota.charLimit,
      },
      { status: 200, headers: corsHeaders }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[SCRAPE] Internal error:', msg);
    return NextResponse.json({ error: `Scraper error: ${msg}` }, { status: 500, headers: corsHeaders });
  }
}
