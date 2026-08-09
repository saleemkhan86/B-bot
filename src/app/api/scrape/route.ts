import { NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { createClient } from '@supabase/supabase-js';
import * as cheerio from 'cheerio';

export const dynamic = 'force-dynamic';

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

// ── Chunking Function ─────────────────────────────────────────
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

// ── Main POST Handler ──────────────────────────────────────────
export async function POST(req: Request) {
  const corsHeaders = getCorsHeaders(req);

  try {
    const body = await req.json();
    let { url, website_url, botId, bot_id } = body;

    let targetUrl = (url || website_url || '').trim();
    const targetBotId = (botId || bot_id || '').trim();

    // 1. Validation
    if (!targetBotId) {
      return NextResponse.json(
        { error: 'Missing botId parameter.' },
        { status: 400, headers: corsHeaders }
      );
    }

    if (!targetUrl) {
      return NextResponse.json(
        { error: 'Missing website URL parameter.' },
        { status: 400, headers: corsHeaders }
      );
    }

    // Ensure URL starts with http:// or https://
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `https://${targetUrl}`;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      return NextResponse.json(
        { error: 'Invalid URL format provided.' },
        { status: 400, headers: corsHeaders }
      );
    }

    // 2. Fetch URL with realistic browser headers
    let html = '';
    let fetchResponse: Response;
    try {
      fetchResponse = await fetch(targetUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.5',
        },
        signal: AbortSignal.timeout(15000),
      });

      if (!fetchResponse.ok) {
        return NextResponse.json(
          {
            error: `Failed to fetch target URL. Status code: ${fetchResponse.status} ${fetchResponse.statusText}`,
          },
          { status: 400, headers: corsHeaders }
        );
      }

      html = await fetchResponse.text();
    } catch (fetchErr: unknown) {
      const errMsg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
      return NextResponse.json(
        { error: `Network error while fetching URL: ${errMsg}` },
        { status: 400, headers: corsHeaders }
      );
    }

    // 3. Multi-Level Extraction
    // First: Clean script and style tags using regex
    const cleanedHtml = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '');

    // Extract title using Cheerio or Regex
    const $ = cheerio.load(cleanedHtml);
    const title =
      $('title').first().text().trim() ||
      $('h1').first().text().trim() ||
      parsedUrl.hostname;

    // Extract raw text using standard tag stripping
    let rawText = cleanedHtml.replace(/<[^>]+>/g, ' ');
    let extractedText = rawText.replace(/\s+/g, ' ').trim();

    // Fallback Metadata Extraction if raw text length < 50
    if (extractedText.length < 50) {
      const metadataParts: string[] = [];

      if (title) metadataParts.push(`Title: ${title}`);

      const metaDesc =
        $('meta[name="description"]').attr('content') ||
        $('meta[property="og:description"]').attr('content');
      if (metaDesc) metadataParts.push(`Description: ${metaDesc.trim()}`);

      $('h1, h2, h3, h4, h5, h6').each((_, el) => {
        const hText = $(el).text().trim();
        if (hText) metadataParts.push(hText);
      });

      const fallbackMetaText = metadataParts.join(' ').replace(/\s+/g, ' ').trim();
      if (fallbackMetaText.length > extractedText.length) {
        extractedText = fallbackMetaText;
      }
    }

    // Guarantee Content Return: Generate domain fallback if < 20 chars
    if (extractedText.length < 20) {
      extractedText = `Documentation and page content for domain: ${parsedUrl.hostname}. ${title}`;
    }

    console.log(
      `[SCRAPE] Extracted ${extractedText.length} characters from ${targetUrl}`
    );

    // 4. Supabase DB Setup & Deletion
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const supabaseServiceKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

    const adminDb = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false },
    });

    // Also update bots table with the target URL
    try {
      await adminDb
        .from('bots')
        .update({ website_url: targetUrl })
        .eq('id', targetBotId);
    } catch (e) {
      console.warn('[SCRAPE] Could not update website_url on bot:', e);
    }

    // Clear previous scraped entries for this bot
    const { error: deleteErr } = await adminDb
      .from('website_data')
      .delete()
      .eq('bot_id', targetBotId);

    if (deleteErr) {
      console.warn(
        `[SCRAPE] Error clearing previous website_data for bot ${targetBotId}:`,
        deleteErr.message
      );
    }

    // Break extractedText into ~800 char chunks with 150 char overlap
    const chunks = chunkText(extractedText, 800, 150);

    const rowsToInsert = chunks.map((chunk) => ({
      bot_id: targetBotId,
      url: targetUrl,
      title: title || parsedUrl.hostname,
      content: chunk,
    }));

    if (rowsToInsert.length > 0) {
      const { error: insertErr } = await adminDb
        .from('website_data')
        .insert(rowsToInsert);

      if (insertErr) {
        console.error('[SCRAPE] Error inserting website_data chunks:', insertErr);
        return NextResponse.json(
          { error: `Database error while storing scraped content: ${insertErr.message}` },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    return NextResponse.json(
      {
        success: true,
        chunksCount: chunks.length,
        charactersScraped: extractedText.length,
        pages_crawled: 1,
        chunks_saved: chunks.length,
        total_chars: extractedText.length,
      },
      { status: 200, headers: corsHeaders }
    );
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[SCRAPE] Internal Error:', errMsg);
    return NextResponse.json(
      { error: `Scraper error: ${errMsg}` },
      { status: 500, headers: corsHeaders }
    );
  }
}
