# Decisions

Each decision records the option taken, why, and what we rejected. A new decision gets the next number; a changed
decision is a new entry that supersedes the old one.

## D-001 Shared database, row-level security per tenant (2026-12-03)

**Taken:** one Postgres database; every business table carries `tenant_id` with forced row-level security; a leak test
and a catalogue check run on every PR.

**Why:** one schema to migrate, cross-tenant operations (support, upgrades) stay simple, and Postgres enforces the
boundary even when application code is wrong. It fits the free tier: one Neon project serves every tenant.

## D-002 Rejected: a database per tenant (Cloudflare D1 or a Neon project per tenant)

Stronger physical isolation and easy per-tenant export, but: N databases to migrate on every change, no row-level
security in D1 (SQLite), no pgvector, Neon's free tier caps projects, and cross-tenant tooling becomes a fan-out.
Revisit for a tenant that contractually needs its own database; the `tenant_id` column makes that a copy, not a
redesign.

## D-003 Neon Postgres through Hyperdrive, not Supabase (2026-12-03)

Both are free Postgres with RLS and pgvector. Neon scales to zero without pausing the project after a week idle,
gives a database branch per PR, and Hyperdrive pools and caches connections from the Worker. Supabase's bundled auth and
REST are not needed: the Worker is the only API, and auth runs in the Worker (D-005).

## D-004 TypeScript on Cloudflare Workers with Hono; MCP first, Claude app as the first front end (2026-12-03)

One language for schema, server and tests. Hono runs on Workers and on Node (local dev and tests). The MCP server is
generated from the command registry, so the Claude app, other MCP clients and the later React app share one set of
commands. Owner chose the Claude-app route for speed (project chat, 2026-12-03 01:29 UTC).

## D-005 Better Auth in the Worker; separate identities for people and agents

Free and self-hosted, no external identity service. Agents never share a person's token: each agent has its own token
tied to an `agent` row (owner, allowed commands, daily limit, kill switch) and acts for a named person. The first slice
uses hashed opaque tokens; Better Auth replaces the person sign-in in the next slice without changing the claims.

## D-006 Workers AI behind a model adapter; paid model spend zero

Free Workers AI models first. The adapter keeps one interface so a stronger model (Claude) can be added later by
configuration, with a per-tenant budget that defaults to zero.

## D-007 Public repository, lean CI, merge on green (2026-12-03)

The repo started private, but GitHub would not run Actions on it (an account billing block), so the owner chose to
make it public (2026-12-03): Actions are free on public repos, as for workday-data-map. It holds only our own Apache
2.0 code: never commit secrets, tenant data or Workday-derived material, and treat CI logs as public.

CI is one job: secret check, type check, then every test on PGlite and again on Postgres 16, a couple of minutes.
Generated files (JSON Schema, MCP tool lists, types) are built at runtime or in CI and never committed, so PRs do not
conflict on them. The merge gate is green CI on the PR head plus a fresh review, checked by whoever merges; a branch
ruleset requiring the `ci` check can be added (free on public repos).

## D-008 Tests run on PGlite and on real Postgres

PGlite is real Postgres compiled to WebAssembly: roles and RLS behave as on the server, and it starts in milliseconds.
But it runs one transaction at a time and handles parameters differently from the production driver, so CI runs the
same suite a second time on Postgres 16 (`TEST_DATABASE_URL`, each test file in its own new database). That run is
what proves the concurrency tests and the postgres.js driver path. A release check will run it against a Neon branch.

## D-009 The real-Postgres run connects as a role shaped like Neon's owner (2026-12-04)

Neon's owner role (`neondb_owner`) is not a superuser: it has CREATEROLE, CREATEDB and BYPASSRLS. On Postgres 16+ a
non-superuser that creates a role gets ADMIN on it but not SET, so the first run against Neon failed with "permission
denied to set role app_user". CI used the `postgres` superuser and could not see it. Migration 0003 grants the
migrating role SET on `app_user`, and CI's second run now connects as `neon_like`, a role with Neon's attributes, so
role and grant mistakes fail in CI first. The grant needs ADMIN on `app_user`, which the role that first created it
holds; run migrations as that same role. The owner bypasses RLS, so only seeds and migrations run as it; every
request runs as `app_user` inside `withClaims`, and the leak test proves that path.

## D-010 The Worker migrates itself and opens a client per request (2026-12-04)

Running migrations from GitHub Actions would need the database URL as a repository secret; deploying from Actions
would need a Cloudflare token. Instead Workers Builds deploys, and the Worker applies new bundled migrations on its
first request per isolate (advisory lock, checksums, one transaction per file). The only credential is the
connection string inside Hyperdrive, which the owner pastes into Cloudflare. Workers may not reuse a connection across
requests, so each request opens a postgres.js client to Hyperdrive and closes it after the response; Hyperdrive keeps
the real connections to Neon warm.

## D-011 Claude reaches the server as a connector, through OAuth, always as an agent (2026-12-04)

A Claude artifact page cannot call other hosts, and claude.ai custom connectors sign in with OAuth, not a static
token. So the Worker carries an OAuth 2.1 provider (Cloudflare's `workers-oauth-provider`, free, state in Workers KV)
in front of a separate endpoint, `/connector/mcp`. Our sign-in page checks the demo passcode and asks who Claude acts
for; the grant stores that person's assistant agent, so every connector call goes through the agent gate (allowed
commands, daily limit, kill switch, human-only steps preview-only) and is traced. Real sign-in (Better Auth, D-005)
will replace the passcode on the same page; the connector and grants stay as they are. A Claude app page then uses the
connector through the artifact `mcp` capability, with no server credentials in the page.
