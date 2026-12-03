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

## D-007 Private repository, lean CI, merge on green

Private repo (owner, 2026-12-03). GitHub Actions on a private repo gets 2,000 free minutes a month, so CI is one job:
install, type check, unit tests and the leak test on PGlite (in-process Postgres), about a minute. Generated files
(JSON Schema, MCP tool lists, types) are built at runtime or in CI and never committed, so PRs do not conflict on them.

Branch protection and rulesets on a private repo need a paid GitHub plan, which the no-paid-services rule rules out. So
the gate is: CI must be green on the PR head and a fresh review must pass before merge; the merging agent checks both.
If the account moves to a plan that includes them, turn on a ruleset with the `ci` check required.

## D-008 Tests run on PGlite and on real Postgres

PGlite is real Postgres compiled to WebAssembly: roles and RLS behave as on the server, and it starts in milliseconds.
But it runs one transaction at a time and handles parameters differently from the production driver, so CI runs the
same suite a second time on Postgres 16 (`TEST_DATABASE_URL`, each test file in its own new database). That run is
what proves the concurrency tests and the postgres.js driver path. A release check will run it against a Neon branch.
