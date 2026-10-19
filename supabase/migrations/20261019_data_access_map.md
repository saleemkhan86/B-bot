# B.bot data-access map (traced, not assumed)

Companion evidence for `20261019_rls_grants_hardening.sql` and
`20261019_billing_entitlements_hardening.sql`. Traced by reading every
`src/app/api/**/route.ts`, `src/utils/**`, `src/app/*.tsx`, `public/widget.js`
and the three client factories.

| Class | Factory | RLS applies? |
|---|---|---|
| **S** service-role | `src/utils/supabase/admin.ts:4` (`SUPABASE_SERVICE_ROLE_KEY`) | no — `rolbypassrls` |
| **U** user-scoped server | `src/utils/supabase/server.ts:4` (`createServerClient` + anon key + cookies) | yes |
| **B** browser | `src/utils/supabase/client.ts:3` (`createBrowserClient`, anon key) | yes |

## 1. No browser client touches any table

- `createBrowserClient` occurs in exactly one file (`src/utils/supabase/client.ts`), imported by two:
  - `src/app/login/LoginClient.tsx:5` — `auth.signInWithOAuth` (line 32), `auth.signInWithPassword` (53).
  - `src/app/page-client.tsx:5` — `auth.getUser()` (line 354) and `auth.signOut()` (950); its 24 data
     calls are all `fetch("/api/...")` (e.g. 368, 386, 403, 597, 734, 966, 996).
  Neither contains a `.from(` call.
- `public/widget.js:148` — its only network call is `/api/bots/<id>/config`. It never contacts Supabase
  and carries no key.
- `src/app/embed/EmbedPageClient.tsx` (the browser chat surface) calls `/api/chat/messages` (216),
  `/api/chat` (290), `/api/chat/lead` (366) and `/api/chat/feedback` (413) — all server routes.

**Consequence: `anon` needs zero table privileges**, which is what migration 001 §4 enforces.

## 2. Anonymous flows reach the DB through service-role clients

| Route | Client | Evidence |
|---|---|---|
| `/api/chat` | S, throws if the key is missing | `route.ts:50-52` |
| `/api/chat/feedback` | S, throws | `route.ts:18` |
| `/api/chat/lead` | S | `supabaseAdmin`, writes `chat_sessions` + `leads` (lines 65-120) |
| `/api/chat/messages` | S | `supabaseAdmin` (lines 53, 68) |
| `/api/webhooks/dodo` | S | `route.ts:23-30` `makeAdminDb()` — anon fallback removed |

## 3. The complete set of operations that run under RLS

| Table | Op | Where | Why it must survive |
|---|---|---|---|
| `subscriptions` | SELECT (own) | `src/app/page.tsx:23` and `api/bots/route.ts:24,90` → `utils/billing/entitlements.ts:97`, U client | dashboard + bot-limit plan resolution |
| `users` | SELECT (own) | `utils/billing/entitlements.ts:122` (plan fallback), `api/user/profile/route.ts:16` | plan column fallback |
| `users` | UPDATE (own) | `api/user/profile/route.ts:57` | profile save |
| `bots` | SELECT (own) | `api/bots/route.ts:27`, `:103` | workspace list, bot count vs plan limit |
| `bots` | INSERT (own) | `api/bots/route.ts:123-137` | bot creation |
| `team_members` | SELECT (own rows) | not queried on the U path — see §3.1 | required by the `bots` policy subquery |

Everything else — `chat_sessions`, `chat_messages`, `website_data`, `leads`, `message_feedback`,
`ingestion_jobs`, `bot_analytics`, `bot_blocked_question_examples`, `checkout_attempts`,
`billing_history` — is read and written exclusively through S clients
(`bots/[botId]/{leads,logs,analytics,knowledge}`, `bots/[botId]/route.ts:92,132-150`,
`sessions/[sessionId]/{takeover,agent-reply}`, `payments/*`, `upload/route.ts`,
`user/subscription/route.ts:38-112`, `team/*`, `scrape*`, `auth/callback/route.ts:75`,
`utils/access.ts:42,61,74`, `utils/rag/*`).

### 3.1 Why `team_members` keeps a scoped SELECT policy

PostgreSQL evaluates policy expressions *"as part of the query and with the privileges of the user
running the query"* (`docs/current/ddl-rowsecurity.html`), and a table with RLS enabled and no policy
is default-deny for a non-bypassing role. The `bots` SELECT policy therefore runs its
`EXISTS (SELECT 1 FROM public.team_members …)` as the calling user. Leaving `team_members` with zero
policies would make that subquery match nothing, and every team agent would see an empty bot list —
a silent functional break, not a security win. Migration 001 §2d adds
`USING (user_id = auth.uid() OR owner_id = auth.uid())`: a user sees only rows about themselves.

## 4. Cross-tenant authorization is server-side, not RLS-side

`src/utils/access.ts:56-90` `resolveBotAccess(botId, userId)` derives the owner from the **database**
(`bots.user_id`), then checks `team_members` for `status IN ('pending','accepted')`
(`ACTIVE_MEMBER_STATUSES`, line 30). Callers authenticate first with `supabase.auth.getUser()`
(`takeover/route.ts:27`, `agent-reply/route.ts:33`, `knowledge/route.ts:37`, `leads/route.ts:18`).
Agent permissions do not depend on RLS policies — they are enforced in code, on the service-role path.

## 5. Owner-or-team RLS predicate preserved where policies exist

`schema.sql:143-154` — `bots.user_id = auth.uid() OR EXISTS (SELECT 1 FROM public.team_members tm
WHERE tm.owner_id = bots.user_id AND tm.user_id = auth.uid() AND tm.status IN ('pending','accepted'))`.
Reproduced verbatim in migration 001 §2c. This is also why
`20261018_security_rls_hardening.sql` must **not** be applied: it replaces that predicate with
owner-only and would break agent read access.

## 6. Findings that contradict earlier assumptions

- `bot_blocked_question_examples` **is** created (`20260812_rag_guardrails_and_fts.sql:8`); it is only
  absent from PostgREST's current schema cache. Read via `utils/rag/blockedQuestions.ts:88` (S client).
- `bot_analytics` — zero `from('bot_analytics')` in `src/`. RLS was disabled; 001 §3 enables it.
- `user_subscriptions` (legacy; `user_id,tier,message_limit,messages_sent,current_period_end`) — zero
  code references, left in place, locked against browser roles.
- `/api/scrape/status` (`route.ts`) previously had no auth and no ownership check: an unauthenticated
  read of any `ingestion_jobs` row by id. It has no caller in `src/`, `public/` or the commercial-site
  repo. It now requires a session and runs `resolveBotAccess(job.bot_id, user.id)` before returning a
  row (a second reason: migration 001 §4 also removes the anon grant it relied on).
- Service-role→anon key fallbacks were removed from `api/webhooks/dodo`, `api/scrape`,
  `api/scrape/status`, `api/bots/[botId]/knowledge`, `api/upload`, `utils/rag/hybridRetriever`,
  `utils/rag/ingestion`, `utils/rag/blockedQuestions`. They only mattered when
  `SUPABASE_SERVICE_ROLE_KEY` was unset — in which case the hardened tables now deny the write with a
  clear configuration error instead of silently reading through the anon key. The remaining
  anon/publishable usage in `api/upload/route.ts:101` is the *session* client, which is correct.

## 7. Execution order

| # | File | Why here |
|---|---|---|
| 1 | `20261019_rls_grants_hardening.sql` | Locks existing tables and sets default privileges **before** any billing table is created, so those tables are born without broad anon/authenticated grants. |
| 2 | `20261010_subscriptions_billing_leads.sql` | Creates `subscriptions`, `billing_history`, `leads`. |
| 3 | `20261013_checkout_attempts.sql` | Sole creator of `checkout_attempts`. |
| 4 | `20261014_claim_token_hash.sql` | Hashes the claim token, adds `claim_checkout_attempt`. |
| 5 | `20261015_recover_checkout.sql` | Adds `recover_checkout_attempt` + its own grants. |
| 6 | `20261019_checkout_session_nullable.sql` | The checkout insert at `api/payments/checkout/route.ts:90` has no session id yet; it is backfilled at line 134. |
| 7 | `20261019_signup_trigger.sql` | Creates `handle_new_user()` / `on_auth_user_created` only if missing. |
| 8 | `20261019_billing_entitlements_hardening.sql` | Last: it needs all three billing tables to exist, and it pins `search_path` on the function step 7 left in place. |

Do **not** run `20261018_users_plan_column.sql` (already applied to production) and do **not** run
`20261018_security_rls_hardening.sql` (owner-only bots policy would break agent access, and it does not
touch the billing tables at all — see §5).
