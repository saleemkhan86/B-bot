import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const API_DIR = join(import.meta.dirname, '..', 'src', 'app', 'api');

function listRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listRouteFiles(p));
    else if (/\.(ts|tsx|js)$/.test(entry.name)) out.push(p);
  }
  return out;
}

// Assignments of a secret env var to a local name, e.g. `const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY`
const SECRET_ENV_ASSIGN_RE =
  /(?:const|let)\s+(\w+)\s*=\s*process\.env\.\w*(?:KEY|TOKEN|SECRET|PASSWORD)\w*/g;

// Outbound credential use is legitimate: headers/SDK options sent TO an external
// service. Matched on the property/keyword position, not on secret env var names
// (which contain substrings like API_KEY and would over-whitelist real leaks).
const OUTBOUND_CONTEXT_RE =
  /(?:authorization|bearertoken|webhookkey|apikey|api_key)\s*[:=]|new\s+DodoPayments|createClient\(|headers\[/i;

test('diagnostic endpoint /api/admin-health is removed from the app source', () => {
  // Next.js returns 404 for /api/admin-health once no route folder matches,
  // so unauthenticated (and authenticated) access yields no response body.
  assert.equal(existsSync(join(API_DIR, 'admin-health')), false);
});

test('no source file references the removed admin-health route', () => {
  const hits = listRouteFiles(API_DIR).filter((f) =>
    readFileSync(f, 'utf8').includes('admin-health')
  );
  assert.deepEqual(hits, []);
});

test('no API route derives response-visible fragments from secret env values', () => {
  const offenders: string[] = [];
  for (const file of listRouteFiles(API_DIR)) {
    const src = readFileSync(file, 'utf8');
    const names = [...src.matchAll(SECRET_ENV_ASSIGN_RE)].map((m) => m[1]);
    for (const name of names) {
      const fragmentRe = new RegExp(
        String.raw`${name}\s*\.\s*(?:slice|substring|substr|padEnd|padStart)\(|\$\{\s*${name}\s*\}`
      );
      src.split('\n').forEach((line, i) => {
        if (!fragmentRe.test(line)) return;
        // Only flag when the interpolation is NOT an outbound header/SDK usage.
        if (!OUTBOUND_CONTEXT_RE.test(line)) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      });
    }
  }
  assert.deepEqual(offenders, []);
});

test('secret env values are never assigned into object literals returned as responses', () => {
  const offenders: string[] = [];
  for (const file of listRouteFiles(API_DIR)) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (
          /:\s*process\.env\.\w*(?:KEY|SECRET|TOKEN|PASSWORD)\w*/.test(line) &&
          !OUTBOUND_CONTEXT_RE.test(line)
        ) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      });
  }
  assert.deepEqual(offenders, []);
});

test('guard: detectors reject a known-bad diagnostic route sample', () => {
  const bad = [
    "const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';",
    'report.service_role_key = { prefix: svcKey.slice(0, 12) + "..." };',
    'return NextResponse.json({ key: process.env.DODO_PAYMENTS_API_KEY });',
  ].join('\n');
  const names = [...bad.matchAll(SECRET_ENV_ASSIGN_RE)].map((m) => m[1]);
  assert.deepEqual(names, ['svcKey']);
  assert.ok(!OUTBOUND_CONTEXT_RE.test(bad.split('\n')[1]));
  assert.ok(!OUTBOUND_CONTEXT_RE.test(bad.split('\n')[2]));
});

test('guard: detectors accept legitimate outbound Authorization header usage', () => {
  const good = 'Authorization: `Bearer ${apiKey}`,  // outbound to CoreWeave';
  assert.ok(OUTBOUND_CONTEXT_RE.test(good));
});
