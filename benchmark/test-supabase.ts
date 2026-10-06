import * as fs from 'fs';
import * as path from 'path';
import { createClient } from '@supabase/supabase-js';

const envPath = path.resolve(__dirname, '../.env.local');
if (fs.existsSync(envPath)) {
  const content = fs.readFileSync(envPath, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BOT_ID = '646372b1-4e3c-4ef3-979c-10e8b3a45e04';

console.log('Testing Supabase FTS retrieval...');
const db = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

async function test() {
  const { data, error } = await db.rpc('match_documents_fts', {
    query_text: 'pricing starter plan',
    strict_text: 'How much does the Starter plan cost?',
    match_count: 5,
    filter_bot_id: BOT_ID,
  });

  if (error) {
    console.error('FTS error:', error.message);
    return;
  }

  console.log(`Retrieved ${data?.length || 0} chunks`);
  if (data && data.length > 0) {
    console.log('Top chunk:', {
      title: data[0].page_title,
      heading: data[0].heading,
      score: data[0].exact_match_score,
      content: data[0].content?.substring(0, 200),
    });
  }
  console.log('\nSupabase test complete!');
}

test().catch((e) => console.error('Test failed:', e));
