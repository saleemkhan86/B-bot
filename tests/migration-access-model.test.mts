import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Static guards for the 2026-10-19 RLS / grants / billing hardening.
 *
 * Two halves:
 *  A. the traced data-access model in application code (who may hold which
 *     table privilege), and
 *  B. the two migrations that encode that model as Postgres metadata.
 *
 * Nothing here touches a database: production grants can only be verified with
 * read-only SQL in the Supabase dashboard. These tests exist so a later change
 * that reopens one of the closed paths fails loudly.
 */

const ROOT = join(import.meta.dirname, '..');
const MIG = (f: string) => join(ROOT, 'supabase', 'migrations', f);
const read = (p: string) => readFileSync(p, 'utf8');

const M001 = read(MIG('20261019_rls_grants_hardening.sql'));
const M002 = read(MIG('20261019_billing_entitlements_hardening.sql'));

// `-- no DELETE, TRUNCATE, DROP TABLE ...` is a promise in a comment, not a
// statement. Strip comments before scanning for destructive SQL.
function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js)$/.test(entry.name)) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// A. The access model the migrations are built on
// ---------------------------------------------------------------------------

test('A1: the only Supabase browser client is used for auth, never for tables', () => {
  const browserFiles = walk(join(ROOT, 'src')).filter((f) =>
    read(f).includes('createBrowserClient')
  );
  assert.deepEqual(browserFiles, [join(ROOT, 'src', 'utils', 'supabase', 'client.ts')]);

  // Both quote styles — page-client.tsx imports it with double quotes.
  const importRe = /from\s+["']@\/utils\/supabase\/client["']/;
  const importers = walk(join(ROOT, 'src')).filter(
    (f) => !f.endsWith(['client', 'ts'].join('.')) && importRe.test(read(f))
  );
  assert.deepEqual(
    importers.map((f) => f.slice(ROOT.length + 1).replace(/\\/g, '/')).sort(),
    ['src/app/login/LoginClient.tsx', 'src/app/page-client.tsx']
  );
  // They may only call supabase.auth.* — never a table.
  for (const f of importers) {
    const src = read(f);
    assert.doesNotMatch(src, /\.from\(/, `${f} queries a table through the browser client`);
    assert.match(src, /\.auth\./);
  }
});

test('A2: no client component queries a table', () => {
  const offenders = walk(join(ROOT, 'src'))
    .filter((f) => f.endsWith('.tsx'))
    .filter((f) => {
      const src = read(f);
      return /['"]use client['"]/.test(src) && /\.from\(['"]/.test(src);
    })
    .map((f) => f.slice(ROOT.length + 1).replace(/\\/g, '/'));
  assert.deepEqual(offenders, []);

  // Browser-bundled assets must not talk to PostgREST at all.
  for (const f of readdirSync(join(ROOT, 'public')).filter((n) => n.endsWith('.js'))) {
    const src = read(join(ROOT, 'public', f));
    assert.doesNotMatch(src, /\.from\(['"]/, `public/${f} queries a table from the browser`);
    assert.doesNotMatch(src, /supabase-js|createClient\(/, `public/${f} builds a Supabase client`);
  }
});

test('A3: the public widget and embed page only call /api/chat and /api/bots', () => {
  const sources: [string, string][] = [
    ['public/widget.js', read(join(ROOT, 'public', 'widget.js'))],
    ['src/app/embed/EmbedPageClient.tsx', read(join(ROOT, 'src', 'app', 'embed', 'EmbedPageClient.tsx'))],
  ];
  for (const [name, src] of sources) {
    const endpoints = [...src.matchAll(/['"`]\/?api\/[a-zA-Z0-9_/-]*/g)].map((m) => m[0].replace(/['"`]/, ''));
    assert.ok(endpoints.length > 0, `${name}: no API call found — the check is stale`);
    for (const ep of endpoints) {
      assert.match(ep, /^\/?api\/(chat|bots)/, `${name} unexpectedly calls /${ep}`);
    }
    // A browser-embedded widget must never carry a service-role key.
    assert.doesNotMatch(src, /SERVICE_ROLE|serviceRole/);
  }
});

test('A4: chat, handoff, leads, logs and analytics run only through supabaseAdmin', () => {
  const routes = [
    'src/app/api/chat/lead/route.ts',
    'src/app/api/chat/messages/route.ts',
    'src/app/api/bots/[botId]/config/route.ts',
    'src/app/api/bots/[botId]/knowledge/route.ts',
    'src/app/api/bots/[botId]/leads/route.ts',
    'src/app/api/bots/[botId]/logs/route.ts',
    'src/app/api/bots/[botId]/analytics/route.ts',
    'src/app/api/bots/[botId]/sessions/[sessionId]/takeover/route.ts',
    'src/app/api/bots/[botId]/sessions/[sessionId]/agent-reply/route.ts',
  ];
  for (const rel of routes) {
    const src = read(join(ROOT, rel));
    const lines = src.split('\n');
    // A locally built client is acceptable only when it provably holds the
    // service-role key with no anon fallback, because these tables are locked.
    const buildsServiceClient = /const key = process\.env\.SUPABASE_SERVICE_ROLE_KEY;/.test(src);
    lines.forEach((line, i) => {
      if (!/\.from\(['"]/.test(line)) return;
      const before = lines.slice(Math.max(0, i - 3), i).join('\n').trim();
      const onAdmin = /supabaseAdmin/.test(before);
      const onLocalDb = /\bdb$/.test(before) && buildsServiceClient;
      assert.ok(
        onAdmin || onLocalDb,
        `${rel}:${i + 1} queries a table without supabaseAdmin or a service-role client; ` +
          `locking these tables against anon/authenticated would break it`
      );
    });
  }
});

test('A4b: no server path quietly downgrades the service-role key to the anon key', () => {
  // After migration 001/002 anon holds zero table privileges, so a fallback does
  // not degrade gracefully — it returns empty results or 42501 with no signal.
  const offenders = walk(join(ROOT, 'src'))
    .filter((f) =>
      /SUPABASE_SERVICE_ROLE_KEY\s*\|\|[^;\n]*?(NEXT_PUBLIC_SUPABASE_ANON_KEY|PUBLISHABLE_KEY)/.test(
        read(f)
      )
    )
    .map((f) => f.slice(ROOT.length + 1).replace(/\\/g, '/'));
  assert.deepEqual(offenders, []);
});

test('A5: the SSR user-scoped client only touches bots and users', () => {
  // These two are the whole reason `authenticated` keeps any write privilege.
  const botsRoute = read(join(ROOT, 'src/app/api/bots/route.ts'));
  assert.match(botsRoute, /const supabase = await createClient\(\)/);
  assert.match(botsRoute, /supabase\s*\n?\s*\.from\('bots'\)/);
  assert.match(botsRoute, /\.insert\(\{/);

  const profile = read(join(ROOT, 'src/app/api/user/profile/route.ts'));
  assert.match(profile, /\.from\('users'\)/);
  assert.match(profile, /\.update\(/);

  // Writes that used to live on this client were moved to supabaseAdmin.
  const botDetail = read(join(ROOT, 'src/app/api/bots/[botId]/route.ts'));
  assert.match(botDetail, /supabaseAdmin\s*\n?\s*\.from\('bots'\)\s*\n?\s*\.update/);
  assert.match(botDetail, /supabaseAdmin\s*\n?\s*\.from\('bots'\)\s*\n?\s*\.delete/);
});

test('A6: entitlement reads run on the caller-supplied client, so authenticated needs SELECT on subscriptions', () => {
  const ent = read(join(ROOT, 'src/utils/billing/entitlements.ts'));
  assert.match(ent, /\.from\('subscriptions'\)/);
  // Fail closed: a missing table degrades to free, anything else throws.
  assert.match(ent, /error\.code === 'PGRST205' \|\| error\.code === '42P01'/);
  assert.doesNotMatch(ent, /catch\s*\{[^}]*\n\s*return 'free'/);
});

test('A7: the Dodo webhook no longer falls back to the anon key', () => {
  const hook = read(join(ROOT, 'src/app/api/webhooks/dodo/route.ts'));
  assert.doesNotMatch(
    hook,
    /SUPABASE_SERVICE_ROLE_KEY\s*\|\|\s*process\.env\.NEXT_PUBLIC_SUPABASE_ANON_KEY/,
    'with zero anon grants an anon fallback silently drops entitlement writes'
  );
  assert.match(hook, /SUPABASE_SERVICE_ROLE_KEY/);
});

test('A7b: /api/scrape/status authenticates and checks bot ownership', () => {
  const src = read(join(ROOT, 'src/app/api/scrape/status/route.ts'));
  assert.match(src, /auth\.getUser\(\)/);
  assert.match(src, /status: 401/);
  // Both query paths must be scoped, not just the botId one.
  const occurrences = [...src.matchAll(/resolveBotAccess\(/g)].length;
  assert.equal(occurrences, 2, `expected a check on the jobId and botId paths, found ${occurrences}`);
});

// ---------------------------------------------------------------------------
// B. Migration safety
// ---------------------------------------------------------------------------

const DESTRUCTIVE: [string, RegExp][] = [
  ['DELETE FROM', /\bDELETE\s+FROM\b/i],
  ['TRUNCATE', /\bTRUNCATE\b/i],
  ['DROP TABLE', /\bDROP\s+TABLE\b/i],
  ['DROP COLUMN', /\bDROP\s+(COLUMN\s+)?[IF EXISTS\s]*\w+\s+DROP\s+COLUMN\b|\bDROP\s+COLUMN\b/i],
  ['data UPDATE', /\bUPDATE\s+(?:public\.)?\w+\s+SET\b/i],
  ['DROP FUNCTION', /\bDROP\s+FUNCTION\b/i],
  ['DROP TRIGGER', /\bDROP\s+TRIGGER\b/i],
];

test('B1: neither hardening migration contains destructive statements', () => {
  for (const [label, src] of [['20261019_rls_grants_hardening', M001],
                              ['20261019_billing_entitlements_hardening', M002]] as const) {
    const body = stripComments(src);
    for (const [name, re] of DESTRUCTIVE) {
      assert.equal(re.test(body), false, `${label} contains ${name}`);
    }
  }
});

test('B2: anon receives no grant in either migration', () => {
  for (const [label, src] of [['001', M001], ['002', M002]] as const) {
    const grants = [...stripComments(src).matchAll(/GRANT[^;]*?TO\s+[^;]*\banon\b/gi)];
    assert.deepEqual(grants, [], `${label} grants something to anon`);
  }
  // and it must be revoked everywhere
  assert.ok((M001.match(/REVOKE ALL ON public\.%I FROM anon/g) || []).length >= 1);
  assert.match(M002, /REVOKE ALL ON public\.%I FROM anon/);
});

test('B3: every policy the migrations create is authenticated-only and auth.uid()-scoped', () => {
  const created = [...stripComments(M001).matchAll(/CREATE POLICY[\s\S]*?;/g)].map((m) => m[0]);
  assert.ok(created.length >= 5, `expected the bots/users policy set, found ${created.length}`);
  for (const p of created) {
    assert.match(p, /TO authenticated/, 'policy without an explicit role target reaches PUBLIC');
    assert.match(p, /auth\.uid\(\)/);
    assert.doesNotMatch(p, /USING\s*\(\s*true\s*\)/i);
    assert.doesNotMatch(p, /WITH CHECK\s*\(\s*true\s*\)/i);
  }
});

test('B4: re-runnability comes from dropping every policy before recreating them', () => {
  // Postgres has no CREATE POLICY IF NOT EXISTS, so section 2's catalog-driven
  // drop loop is what makes a partial re-run work. It must cover each table
  // that later receives a CREATE POLICY.
  const droppedList = M001.slice(0, M001.indexOf('-- 2a.'));
  const tables = [...droppedList.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  const policyTargets = [...stripComments(M001).matchAll(/CREATE POLICY[^;]*?ON public\.(\w+)/g)]
    .map((m) => m[1]);
  assert.ok(policyTargets.length > 0);
  for (const t of new Set(policyTargets)) {
    assert.ok(tables.includes(t), `${t} gets a CREATE POLICY but is not pre-dropped`);
  }
});

test('B5: the authenticated privilege sets match the traced model exactly', () => {
  const arms = [...M001.matchAll(/WHEN '([a-z_]+)'\s+THEN '([A-Z, ]+)'/g)]
    .map((m) => [m[1], m[2].replace(/\s+/g, ' ').trim().replace(/\s*,\s*/g, ',')]);
  assert.deepEqual(Object.fromEntries(arms), {
    bots: 'SELECT,INSERT',
    users: 'SELECT,UPDATE',
    team_members: 'SELECT',
  });
  assert.match(M001, /ELSE\s+NULL/, 'anything not listed must fall through to no privilege');
});

test('B6: service_role is re-granted, because it inherits the revoked anon/authenticated roles', () => {
  assert.ok(
    /GRANT ALL ON public\.%I TO service_role/.test(M001),
    'per-table re-grant missing'
  );
  // The blanket sweep must be catalog-driven (no hardcoded table list) so tables
  // created later are covered too.
  const sweeps = [...M001.matchAll(/GRANT ALL ON public\.%I TO service_role/g)];
  assert.equal(sweeps.length, 2, 'expected the per-table grant plus a blanket sweep');
  const blanket = M001.slice(M001.lastIndexOf('SELECT c.relname AS tbl'));
  assert.match(blanket, /n\.nspname = 'public' AND c\.relkind = 'r'/);
  assert.doesNotMatch(blanket, /relname IN \(/, 'the blanket sweep must not filter by name');
  assert.match(M002, /GRANT ALL ON public\.%I TO service_role/);
  assert.match(M002, /GRANT ALL ON public\.checkout_attempts TO service_role/);
});

test('B7: billing tables are read-only for the owner and invisible on the checkout path', () => {
  assert.match(M002, /FOR SELECT TO authenticated\s+USING \(user_id = auth\.uid\(\)\)/);
  // authenticated gets SELECT and nothing else on subscriptions / billing_history
  const grantLines = [...M002.matchAll(/GRANT\s+([A-Z, ]+)\s+ON public\.%I TO authenticated/g)]
    .map((m) => m[1]);
  assert.deepEqual(grantLines, ['SELECT'], 'billing write path must not be granted to the browser role');
  // checkout_attempts: RLS on, zero policies, zero grants for either browser role
  assert.match(M002, /Deliberately NO policy/);
  const caIdx = M002.indexOf("to_regclass('public.checkout_attempts')");
  const caBlock = M002.slice(caIdx, M002.indexOf('END $$;', caIdx));
  assert.doesNotMatch(caBlock, /CREATE POLICY/);
  assert.doesNotMatch(caBlock, /TO authenticated/);
});

test('B8: the legacy USING (true) service-role policies are removed, not left behind', () => {
  const legacy = read(MIG('20261010_subscriptions_billing_leads.sql'));
  assert.match(legacy, /CREATE POLICY "Service role can manage subscriptions"[\s\S]*?USING \(true\)/);
  // M002 drops all policies on those tables from the live catalog, so the exact
  // name never has to be hardcoded — but the locked table list must include both.
  assert.match(M002, /c\.relname IN \('subscriptions','billing_history'\)/);
  for (const t of ['subscriptions', 'billing_history', 'checkout_attempts']) {
    assert.ok(M002.includes(t), `M002 never mentions ${t}`);
  }
});

test('B9: default privileges are locked for every plausible migration role', () => {
  assert.match(M001, /ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public\s+REVOKE ALL ON TABLES FROM anon/);
  const roles = ['postgres', 'supabase_admin', 'supabase_migrations', 'service_role'];
  const idx = M002.indexOf("r.rolname IN (");
  const list = M002.slice(idx, M002.indexOf(')', idx));
  for (const r of roles) assert.ok(list.includes(`'${r}'`), `M002 does not cover role ${r}`);
  assert.match(M002, /REVOKE ALL ON TABLES FROM anon/);
  assert.match(M002, /REVOKE ALL ON ROUTINES FROM authenticated/);
});

test('B10: handle_new_user() is pinned with ALTER FUNCTION, never dropped or redefined', () => {
  assert.match(M002, /ALTER FUNCTION public\.handle_new_user\(\) SET search_path = public/);
  const body = stripComments(M002);
  assert.doesNotMatch(body, /CREATE OR REPLACE FUNCTION public\.handle_new_user/i);
  assert.doesNotMatch(body, /DROP FUNCTION/i);
  // It refuses to alter a function nothing calls.
  assert.match(M002, /Refusing to alter a function nothing calls/);
  assert.match(M002, /p\.oid = t\.tgfoid/);
  assert.match(M002, /NOT t\.tgisinternal/);

  // The function it hardens is the one 20261010 creates WITHOUT a search_path.
  const legacy = stripComments(read(MIG('20261010_subscriptions_billing_leads.sql')));
  const fn = legacy.slice(legacy.indexOf('CREATE OR REPLACE FUNCTION public.handle_new_user'));
  assert.match(fn.slice(0, 400), /SECURITY DEFINER/i);
  assert.doesNotMatch(fn.slice(0, 400), /SET search_path/i);
});

test('B11: the signup-trigger migration stays additive and never overwrites a working object', () => {
  const p = MIG('20261019_signup_trigger.sql');
  assert.ok(existsSync(p));
  const src = read(p);
  assert.match(src, /Not replacing/);
  assert.match(src, /Manual review required/);
  // Anything it does create pins search_path.
  assert.match(src, /SET search_path = public/);
  assert.doesNotMatch(stripComments(src), /DROP TABLE|TRUNCATE|DELETE FROM/i);
});

test('B12: objects that may not exist yet are guarded, so ordering cannot abort the migration', () => {
  // leads is created by 20261010, which runs AFTER 001.
  const leadsIdx = M001.indexOf('-- 2a.');
  assert.match(M001.slice(leadsIdx, M001.indexOf('-- 2b.')), /to_regclass\('public\.leads'\)/);
  // chat tables / optional tables
  assert.match(M001, /IF EXISTS \(SELECT 1 FROM pg_class WHERE oid = 'public\.chat_messages'::regclass\)/);
  assert.match(M001, /IF to_regclass\('public\.' \|\| v_rec\.tbl\) IS NULL THEN\s+CONTINUE/);
  assert.match(M002, /RAISE NOTICE 'public\.checkout_attempts absent/);
});

test('B13: 001 verification excludes the billing tables it cannot see yet', () => {
  const verify = M001.slice(M001.indexOf('-- 7. Verification'));
  assert.match(verify, /table_name NOT IN \('subscriptions','billing_history','checkout_attempts'\)/);
  assert.match(verify, /grantee = 'anon'/);
  assert.match(verify, /g\.table_name = 'bots'\s+AND g\.privs = 'INSERT,SELECT'/);
  assert.match(verify, /g\.table_name = 'team_members' AND g\.privs = 'SELECT'/);
  // service_role must end up able to read every public table again.
  assert.match(verify, /g\.grantee = 'service_role'/);
});

test('B14: 002 self-verifies the end state it promises', () => {
  const verify = M002.slice(M002.indexOf('-- 5. Verification'));
  assert.match(verify, /privilege_type <> 'SELECT'/);
  assert.match(verify, /table_name = 'checkout_attempts'\s+AND grantee = 'authenticated'/);
  assert.match(verify, /roles::text = '\{public\}' OR roles::text LIKE '%anon%'/);
  assert.match(verify, /c = 'search_path=public'/);
});

test('B15: team_members keeps a scoped SELECT policy because the bots policy subquery needs it', () => {
  // PostgreSQL evaluates policy expressions with the calling user's privileges,
  // and RLS-on + no-policy is default-deny. Zero policies here would silently
  // return an empty bot list for every team agent.
  assert.match(
    M001,
    /CREATE POLICY "Owners and members can view their own team rows" ON public\.team_members\s+FOR SELECT TO authenticated\s+USING \(user_id = auth\.uid\(\) OR owner_id = auth\.uid\(\)\)/
  );
  assert.match(M001, /WHEN 'team_members' THEN 'SELECT'/);
});

test('B16: checkout_session_id nullability matches the real checkout lifecycle', () => {
  const sql = read(MIG('20261019_checkout_session_nullable.sql'));
  assert.match(sql, /ALTER COLUMN checkout_session_id DROP NOT NULL/);
  // The UNIQUE guard must survive — it is the idempotency key for the claim flow.
  assert.doesNotMatch(stripComments(sql), /DROP\s+CONSTRAINT|DROP\s+INDEX/i);

  // And the code really does insert before it has a session id, then backfill it.
  const checkout = read(join(ROOT, 'src', 'app', 'api', 'payments', 'checkout', 'route.ts'));
  const insert = checkout.slice(checkout.indexOf('.insert({'));
  const insertBody = insert.slice(0, insert.indexOf('})'));
  assert.doesNotMatch(insertBody, /checkout_session_id/, 'insert supplies a session id — NOT NULL would be fine');
  assert.match(checkout, /\.update\(\{ checkout_session_id: session\.session_id \}/);
});

test('B17: the abandoned 20261018 security migration is not part of the plan', () => {
  const p = MIG('20261018_security_rls_hardening.sql');
  if (!existsSync(p)) return;
  const src = read(p);
  // It drops the team predicate from the bots policy and never touches the
  // billing tables — 001/002 replace it.
  assert.doesNotMatch(src, /subscriptions|billing_history|checkout_attempts/);
  assert.match(src, /user_id = auth\.uid\(\)/);
});
