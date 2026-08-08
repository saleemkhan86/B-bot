import { NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { createClient } from '@supabase/supabase-js';
import * as cheerio from 'cheerio';

export const dynamic = 'force-dynamic';

function getCorsHeaders(req: Request) {
  const origin = req.headers.get('origin');
  const allowedOrigins = [
    'https://estateflow11.netlify.app',
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000'
  ];

  let allowedOrigin = 'https://estateflow11.netlify.app'; // fallback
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

async function generateEmbedding(text: string): Promise<number[] | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.error('Embedding generation failed: OPENAI_API_KEY is not defined.');
    return null;
  }

  try {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        input: text,
        model: 'text-embedding-3-small',
      }),
    });

    if (!res.ok) {
      const errorText = await res.text();
      console.error(`OpenAI Embedding API returned status ${res.status}:`, errorText);
      return null;
    }

    const data = await res.json();
    return data.data?.[0]?.embedding || null;
  } catch (err) {
    console.error('Error calling OpenAI embedding API:', err);
    return null;
  }
}

export async function POST(req: Request) {
  const corsHeaders = getCorsHeaders(req);

  try {
    const body = await req.json();
    const { website_url, bot_id } = body;

    if (!website_url || !bot_id) {
      return NextResponse.json(
        { error: 'Missing website_url or bot_id' },
        { status: 400, headers: corsHeaders }
      );
    }

    // Initialize Supabase server client using service role key if available to bypass RLS
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || 
                        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 
                        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
    
    const cookieStore = await cookies();
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      supabaseKey,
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
              // Ignore cookie setting errors
            }
          },
        },
      }
    );

    // Authenticate the user session using getUser()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { error: 'Unauthorized. Please log in.' },
        { status: 401, headers: corsHeaders }
      );
    }

    // 2. Crawler & Parser Implementation
    let htmlText = '';
    try {
      // Use standard fetch to retrieve raw HTML
      const response = await fetch(website_url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36',
        },
      });

      if (!response.ok) {
        if (response.status === 403 || response.status === 404) {
          throw new Error(`Website blocked the request or page not found (Status: ${response.status}).`);
        }
        throw new Error(`Failed to fetch website: ${response.status} ${response.statusText}`);
      }

      htmlText = await response.text();
    } catch (fetchError) {
      const err = fetchError as Error;
      console.error('Scraping error:', err);
      return NextResponse.json(
        { error: `Sync failed: ${err.message || 'Could not access the website.'}` },
        { status: 422, headers: corsHeaders }
      );
    }

    // Load the HTML into Cheerio
    const $ = cheerio.load(htmlText);

    // Strip out all functional code or structural junk
    $('script, style, nav, header, footer, form, noscript, iframe').remove();

    // Extract the remaining text from the <body> tag
    const bodyText = $('body').text() || $.text();

    // Clean up extra white spaces
    let cleanedText = bodyText.replace(/\s+/g, ' ').trim();

    // Limit the total string length to a maximum of 300,000 characters
    const MAX_LENGTH = 300000;
    if (cleanedText.length > MAX_LENGTH) {
      cleanedText = cleanedText.substring(0, MAX_LENGTH);
    }

    // Generate the embedding for the cleaned text
    let embedding: number[] | null = null;
    if (process.env.OPENAI_API_KEY) {
      embedding = await generateEmbedding(cleanedText);
      if (!embedding) {
        return NextResponse.json(
          { error: 'Failed to generate embeddings for website content.' },
          { status: 500, headers: corsHeaders }
        );
      }
    } else {
      console.warn('OPENAI_API_KEY is not defined. Skipping embedding generation.');
    }

    // Initialize Supabase admin client using service role key to bypass RLS
    const dbClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
    );

    // Ensure the user exists in public.users to prevent foreign key errors
    const { error: userUpsertError } = await dbClient
      .from('users')
      .upsert({
        id: user.id,
        email: user.email,
      }, { onConflict: 'id' });

    if (userUpsertError) {
      console.error('Failed to sync user into public.users:', userUpsertError);
      return NextResponse.json(
        { error: `Failed to create user record: ${userUpsertError.message}` },
        { status: 500, headers: corsHeaders }
      );
    }

    // Upsert the 'bots' table with the provided bot_id, associating it with the user and the scraped data
    const { error: dbError } = await dbClient
      .from('bots')
      .upsert({ 
        id: bot_id, 
        user_id: user.id, 
        website_url: website_url, 
        website_data: cleanedText 
      }, { onConflict: 'id' });

    if (dbError) {
      console.error('Database bots update error:', dbError);
      return NextResponse.json(
        { error: `Failed to save bot config: ${dbError.message}` },
        { status: 500, headers: corsHeaders }
      );
    }

    // Insert or upsert into the 'website_data' table
    try {
      const insertPayload: any = {
        bot_id: bot_id,
        content: cleanedText,
      };
      if (embedding) {
        insertPayload.embedding = embedding;
      }

      // Clear any old records for this bot in website_data first, then insert new one
      await dbClient.from('website_data').delete().eq('bot_id', bot_id);
      const { error: insertError } = await dbClient
        .from('website_data')
        .insert(insertPayload);

      if (insertError) {
        console.error('Supabase website_data insert failed:', insertError);
        return NextResponse.json(
          { error: `Database save failed: ${insertError.message}` },
          { status: 500, headers: corsHeaders }
        );
      }
    } catch (dbErr: any) {
      console.error('Exception during database insert into website_data:', dbErr);
      return NextResponse.json(
        { error: `Database operation threw an exception: ${dbErr.message || dbErr}` },
        { status: 500, headers: corsHeaders }
      );
    }

    return NextResponse.json(
      { 
        success: true, 
        website_data: cleanedText 
      },
      { status: 200, headers: corsHeaders }
    );

  } catch (err: any) {
    console.error('Unexpected error in /api/scrape:', err);
    return NextResponse.json(
      { error: `An unexpected error occurred: ${err.message || err}` },
      { status: 500, headers: corsHeaders }
    );
  }
}
