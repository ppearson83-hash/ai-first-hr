# Deploying

One Cloudflare Worker (free plan) in front of one Neon Postgres database (free plan), joined by Hyperdrive.
Workers Builds deploys `main` from GitHub; there is no deploy token in GitHub and no secret in this repository.

## What the Worker does by itself

- **Migrations.** `db/migrations/*.sql` are bundled into the Worker as text (`src/db/bundled.ts`; a test fails if the
  list and the folder differ). The first request in each isolate applies any new ones, one file per transaction under
  an advisory lock, and refuses a file that changed after it was applied. A merged migration is live on the next request
  after the deploy.
- **Demo organisation.** With `DEMO=1` (in `wrangler.jsonc`) it creates "Demo Co" once, with invented people.
- **Demo sign-in.** `POST /demo/session {"passcode", "persona"}`, persona one of `admin`, `manager`, `employee`,
  `agent`, returns an 8-hour token for that demo person in Demo Co only. It is off unless the secret `DEMO_PASSCODE`
  (12 characters or more) is set. The token then goes through the same RLS and command checks as any other.
- **CORS.** Any origin may call with a bearer token (no cookies), so a Claude app can drive `/mcp` and `/api`.

## One-time setup (owner, in the browser)

1. Neon database `ai-first-hr-db` (London, free) was created through the Vercel Neon integration (Vercel → Storage).
2. Cloudflare → Hyperdrive → Create: name `ai-first-hr`, paste Neon's direct connection string
   (`DATABASE_URL_UNPOOLED`; Hyperdrive does its own pooling), and **turn caching off**: every read depends on
   per-transaction role and claims the cache cannot see, so a cached result could cross tenants or outlive a revoked
   token. Put the config id in `wrangler.jsonc` (an id, not a secret).
3. Cloudflare → Workers → Create → Import a repository: `ppearson83-hash/ai-first-hr`, branch `main`, deploy command
   `npx wrangler deploy`.
4. On the Worker → Settings → Variables and secrets: add secret `DEMO_PASSCODE`.

The connection string and passcode are typed by the owner straight into Cloudflare; they never pass through chat,
this repository or CI logs.

## Known limits

- The Worker connects as Neon's owner role, which bypasses RLS. Every request still runs as `app_user` with claims
  (`withClaims`), which the leak test proves; a least-privilege login role for Hyperdrive is a later step.
- Demo sign-in has no rate limit yet and expired tokens are not cleaned up; use a long passcode. Both come before
  real tenants.
- Postgres 16 or later (migration 0003 uses `pg_auth_members.set_option`); Neon runs 17/18.
- Local Worker run: set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` to a local Postgres URL (it must
  include a password) and run `npx wrangler dev`. The `ai` binding needs a Cloudflare login, so remove it from a local
  copy of the config.
