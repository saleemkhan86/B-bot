import * as fs from 'fs';
import * as path from 'path';
import https from 'https';

const envPath = path.resolve(__dirname, '../.env.local');
console.log('Loading env from:', envPath);
console.log('Exists:', fs.existsSync(envPath));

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

console.log('COREWEAVE_API_KEY loaded:', !!process.env.COREWEAVE_API_KEY);
console.log('SUPABASE_URL:', process.env.NEXT_PUBLIC_SUPABASE_URL);

// Test API call
const API_KEY = process.env.COREWEAVE_API_KEY || '';
const body = JSON.stringify({
  model: 'openai/gpt-oss-20b',
  messages: [{ role: 'user', content: 'Say hello' }],
  max_completion_tokens: 50,
});

console.log('\nTesting API call to openai/gpt-oss-20b...');
const startTime = Date.now();
const req = https.request({
  hostname: 'api.inference.wandb.ai',
  port: 443,
  path: '/v1/chat/completions',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${API_KEY}`,
    'Content-Length': Buffer.byteLength(body),
  },
}, (res) => {
  let data = '';
  res.on('data', (chunk) => data += chunk);
  res.on('end', () => {
    const latency = Date.now() - startTime;
    console.log(`Status: ${res.statusCode}`);
    console.log(`Latency: ${latency}ms`);
    if (res.statusCode === 200) {
      const json = JSON.parse(data);
      console.log('Response:', json.choices?.[0]?.message?.content?.substring(0, 100));
      console.log('Tokens:', json.usage?.total_tokens);
    } else {
      console.log('Error:', data.substring(0, 300));
    }
    console.log('\nTest complete!');
  });
});
req.on('error', (e) => console.error('Request error:', e.message));
req.write(body);
req.end();
