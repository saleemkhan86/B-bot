import { NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { createClient } from '@supabase/supabase-js';
import * as cheerio from 'cheerio';

export const dynamic = 'force-dynamic';

// ── CORS ──────────────────────────────────────────────────────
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

// ── Semantic Text Chunker ─────────────────────────────────────
// Splits cleaned text into overlapping chunks (~800 chars, 150-char overlap).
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

// ── HTML → clean text ─────────────────────────────────────────
function extractText(html: string, url: string): { title: string; text: string } {
  const $ = cheerio.load(html);
  const title = $('title').first().text().trim() || $('h1').first().text().trim() || '';
  // Strip noise elements
  $('script, style, nav, footer, header, noscript, iframe, form').remove();
  const bodyText = $('body').text() || $.text();
  let text = bodyText.replace(/\s+/g, ' ').trim();

  if (text.length < 200) {
    const fallbackTextArray: string[] = [];
    $('p, h1, h2, h3, li, span').each((_, el) => {
      const elText = $(el).text().trim();
      if (elText) fallbackTextArray.push(elText);
    });
    const fallbackText = fallbackTextArray.join(' ').replace(/\s+/g, ' ').trim();
    if (fallbackText.length > text.length) {
      text = fallbackText;
    }
  }

  console.log(`[SCRAPE] Extracted ${text.length} characters from ${url}`);
  return { title, text };
}

// ── Internal link extractor ───────────────────────────────────
function extractInternalLinks(html: string, baseUrl: URL): string[] {
  const $ = cheerio.load(html);
  const seen = new Set<string>();
  const links: string[] = [];

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    try {
      const resolved = new URL(href, baseUrl.href);
      if (
        resolved.hostname === baseUrl.hostname &&
        resolved.protocol.startsWith('http') &&
        !resolved.pathname.match(/\.(pdf|jpg|jpeg|png|gif|svg|css|js|zip|xml)$/i)
      ) {
        const clean = resolved.origin + resolved.pathname;
        if (!seen.has(clean)) {
          seen.add(clean);
          links.push(clean);
        }
      }
    } catch {
      // Ignore unparseable hrefs
    }
  });

  return links;
}

// ── Sitemap parser ────────────────────────────────────────────
async function fetchSitemapUrls(baseUrl: URL): Promise<string[]> {
  try {
    const sitemapUrl = `${baseUrl.origin}/sitemap.xml`;
    const res = await fetch(sitemapUrl, {
      headers: { 'User-Agent': 'BBot-Crawler/1.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const matches = [...xml.matchAll(/<loc>(.*?)<\/loc>/gi)].map((m) => m[1].trim());
    return matches
      .filter((u) => {
        try { return new URL(u).hostname === baseUrl.hostname; }
        catch { return false; }
      })
      .slice(0, 50);
  } catch {
    return [];
  }
}

// ── Fetch a single page ───────────────────────────────────────
async function fetchPage(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

// ── Embedding (optional) ──────────────────────────────────────
async function generateEmbedding(text: string): Promise<number[] | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;
  try {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ input: text, model: 'text-embedding-3-small' }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.data?.[0]?.embedding ?? null;
  } catch {
    return null;
  }
}

// ── POST /api/scrape ──────────────────────────────────────────
export async function POST(req: Request) {
  const corsHeaders = getCorsHeaders(req);

  try {
    const body = await req.json();
    const { website_url, bot_id } = body;

    // Validate — bot_id is required; reject missing
    if (!bot_id) {
      return NextResponse.json(
        { error: 'Missing required field: bot_id' },
        { status: 400, headers: corsHeaders }
      );
    }
    if (!website_url) {
      return NextResponse.json(
        { error: 'Missing required field: website_url' },
        { status: 400, headers: corsHeaders }
      );
    }

    // ── Auth ────────────────────────────────────────────────
    const supabaseKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;

    const cookieStore = await cookies();
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      supabaseKey,
      {
        cookies: {
          getAll() { return cookieStore.getAll(); },
          setAll(cookiesToSet) {
            try {
              cookiesToSet.forEach(({ name, value, options }) =>
                cookieStore.set(name, value, options)
              );
            } catch { /* ignore */ }
          },
        },
      }
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json(
        { error: 'Unauthorized. Please log in.' },
        { status: 401, headers: corsHeaders }
      );
    }

    // ── Admin DB client ────────────────────────────────────
    const dbClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
    );

    // Sync user record to prevent foreign-key errors
    await dbClient
      .from('users')
      .upsert({ id: user.id, email: user.email }, { onConflict: 'id' });

    // ── Parse and validate URL ─────────────────────────────
    let baseUrl: URL;
    try {
      baseUrl = new URL(website_url);
    } catch {
      return NextResponse.json(
        { error: 'Invalid website_url provided.' },
        { status: 400, headers: corsHeaders }
      );
    }

    // ── Fetch root page ────────────────────────────────────
    const rootHtml = await fetchPage(baseUrl.href);
    if (!rootHtml) {
      return NextResponse.json(
        { error: `Could not fetch the website. Check the URL and try again.` },
        { status: 422, headers: corsHeaders }
      );
    }

    // ── Discover subpages: sitemap → internal links ────────
    let candidateUrls: string[] = await fetchSitemapUrls(baseUrl);
    if (candidateUrls.length === 0) {
      candidateUrls = extractInternalLinks(rootHtml, baseUrl);
    }

    // Root + up to 9 subpages = 10 pages max
    const MAX_PAGES = 10;
    const rootHref = baseUrl.origin + baseUrl.pathname;
    const subPages = candidateUrls
      .filter((u) => u !== rootHref)
      .slice(0, MAX_PAGES - 1);

    const pagesToScrape: string[] = [baseUrl.href, ...subPages];
    console.log(`[scrape] bot=${bot_id} pages to crawl: ${pagesToScrape.length}`);

    // ── Clear previous scraped data for this bot ───────────
    try {
      await dbClient.from('website_data').delete().eq('bot_id', bot_id);
    } catch (delErr) {
      console.warn('[scrape] Could not clear old website_data rows:', delErr);
    }

    // ── Crawl, extract, chunk ──────────────────────────────
    interface ChunkRow {
      bot_id: string;
      url: string;
      title: string;
      content: string;
      embedding?: number[];
    }

    const allChunks: ChunkRow[] = [];

    for (const pageUrl of pagesToScrape) {
      let html: string | null;
      if (pageUrl === baseUrl.href) {
        html = rootHtml; // already fetched
      } else {
        html = await fetchPage(pageUrl);
      }

      if (!html) {
        console.warn(`[scrape] Skipping unreachable page: ${pageUrl}`);
        continue;
      }

      const { title, text } = extractText(html, pageUrl);
      if (!text || text.length < 50) {
        console.warn(`[scrape] Skipping thin content page: ${pageUrl}`);
        continue;
      }

      const chunks = chunkText(text, 800, 150);
      console.log(`[scrape] ${pageUrl} → ${chunks.length} chunks`);

      for (const chunk of chunks) {
        const row: ChunkRow = { bot_id, url: pageUrl, title, content: chunk };

        if (process.env.OPENAI_API_KEY) {
          const emb = await generateEmbedding(chunk);
          if (emb) row.embedding = emb;
        }

        allChunks.push(row);
      }
    }

    if (allChunks.length === 0) {
      return NextResponse.json(
        { error: 'No readable content found on the provided website.' },
        { status: 422, headers: corsHeaders }
      );
    }

    // ── Batch insert chunks (50 per batch) ─────────────────
    const BATCH_SIZE = 50;
    for (let i = 0; i < allChunks.length; i += BATCH_SIZE) {
      const batch = allChunks.slice(i, i + BATCH_SIZE);
      const { error: insertErr } = await dbClient.from('website_data').insert(batch);
      if (insertErr) {
        console.error(`[scrape] Chunk insert error (batch ${Math.floor(i / BATCH_SIZE)}):`, insertErr);
        return NextResponse.json(
          { error: `Database save failed: ${insertErr.message}` },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // ── Update bots table ──────────────────────────────────
    const { error: botErr } = await dbClient
      .from('bots')
      .upsert({ id: bot_id, user_id: user.id, website_url }, { onConflict: 'id' });
    if (botErr) console.error('[scrape] bots upsert error:', botErr);

    const totalChars = allChunks.reduce((s, c) => s + c.content.length, 0);
    console.log(
      `[scrape] Done — bot=${bot_id} pages=${pagesToScrape.length} chunks=${allChunks.length} chars=${totalChars}`
    );

    return NextResponse.json(
      {
        success: true,
        pages_crawled: pagesToScrape.length,
        chunks_saved: allChunks.length,
        total_chars: totalChars,
      },
      { status: 200, headers: corsHeaders }
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[scrape] Unexpected error:', message);
    return NextResponse.json(
      { error: `An unexpected error occurred: ${message}` },
      { status: 500, headers: corsHeaders }
    );
  }
}

