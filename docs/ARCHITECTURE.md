# Architecture

A multi-tenant, AI-first HR system. Many customer organisations ("tenants") share one deployment, and each one is
isolated from the others in the database itself. People and AI agents use the same typed commands, through the same
rules, with the same audit trail.

Status: version 1, 2026-12-03. Decisions and the options we rejected are in [DECISIONS.md](DECISIONS.md). The first
release is scoped in [MVP.md](MVP.md).

## Principles

| Principle | What it means here | Where it lives |
|---|---|---|
| Self-describing schema | One typed definition (Zod) per entity and command. Database comments, JSON Schema, MCP tools and forms are generated from it at runtime, so nothing generated is committed. `describe` tells a person or an agent every command, field and rule. | `src/schema/`, `src/core/describe.ts` |
| Every change is a named command | Nothing writes a table except a command. Each command has a typed input, a dry run (the default), an explanation and an undo. | `src/commands/`, `src/core/registry.ts` |
| Event feed | Every applied command writes one event in the same transaction. Events are append-only, ordered per tenant, and readable as a feed (`events.feed`). An outbox row is written beside each event for integrations. | `event_log`, `outbox` |
| Rules as data | Approval and validation rules are rows (`rule`), versioned per tenant, evaluated by one small evaluator. A rule may only say yes; a "no" routes to a person with the rule's reasons. | `rule`, `src/core/rules.ts` |
| Agent identity | Each agent is a row with an owner, an allowed command list, a daily call limit and a kill switch. It acts for the signed-in person and every call is traced. | `agent`, `agent_call` |
| An explanation for every decision | Every command result, applied or dry run, carries `explanation`: the rule and version, each check and its outcome, in plain words. It is stored on the event. | `event_log.explanation` |
| One core, few modules | The core is tenancy, people, organisation, events, commands, rules and agents. Modules (leave first) add tables and commands on top and never redefine core objects. | `db/migrations/`, `src/commands/<module>/` |
| Tests are the spec | Each command's behaviour, every tenant boundary and every principle above has a test. A change that breaks a principle fails CI. | `test/` |
| Small PRs that merge cheaply | One module or one concern per PR, CI under five minutes, generated files built in CI, never committed. | `.github/` |

## Modules and lanes

How modules plug in, share one inbox, react to each other's events and get their own MCP surface (`/mcp/<module>`)
behind the same runner is in [MODULES.md](MODULES.md), with the HR process map split into lanes that are built in
parallel. The live page `/architecture` shows it with diagrams.

## Tenant isolation

Isolation is enforced by Postgres, not by the application remembering a `WHERE` clause.

- Every business table has `tenant_id uuid not null` and row-level security **forced** (the table owner is held to it
  too). The policy is the same everywhere: `tenant_id = app_tenant_id()`.
- `app_tenant_id()` and `app_actor_id()` read the request's claims, which the server sets with
  `set_config('app.claims', ..., true)` inside the transaction from a verified token. A claim not set means no tenant,
  so no rows.
- The application connects as `app_user`, a role with no `BYPASSRLS`, which owns nothing. Migrations run as the owner.
- Composite foreign keys `(tenant_id, id)` stop a row in one tenant pointing at a row in another, even through a bug
  in a security-definer function.
- The **leak test** (from day one): two tenants are seeded with overlapping shapes; for every table, signed in to tenant
  A, the test checks it reads none of B's rows, cannot insert, update or delete them, and cannot reach them through any
  command or MCP tool by guessing ids. A catalogue check fails CI when any table lacks `tenant_id`, lacks forced RLS or
  lacks the standard policy, so a new table that forgets isolation cannot merge.

Rejected alternative: a database per tenant (D1 or Neon project per tenant). See DECISIONS.md D-002.

## Components

```
Claude app (artifact)  ─┐                      ┌─ Workers AI (free) via model adapter
React web app (later) ──┼─ HTTPS ─ Worker (Hono) ─┤
Other MCP clients  ─────┘      │   /mcp  /api   └─ KV: tenant config cache
                               │
                         Hyperdrive (pooling, caching)
                               │
                       Neon Postgres (free): RLS per tenant, pgvector
                               │
                 Cron trigger + Cloudflare Workflows: scheduled jobs, long processes, outbox relay
```

- **Worker (TypeScript, Hono).** One deployment. Routes: `/mcp` (MCP over streamable HTTP), `/connector/mcp` (the
  same MCP server for Claude connectors, behind OAuth, D-011), `/api/commands/:id` (the same commands as JSON),
  `/api/describe`, `/health`, and `/` (the public Demo Co page, written from the seed: who is in it and what to try).
  Stateless; each request opens a transaction, sets the claims and
  runs one command.
- **MCP first.** The MCP server lists one tool per command, generated from the registry, plus `describe`,
  `events_feed` and `explain`. The first front end is Claude itself: the server is added as a connector (OAuth sign-in, acting as
  the person's assistant agent), and a Claude app (an artifact) drives it through that connector, so users
  get Claude's reasoning over their own data while the server stays the system of record. A plain React app for
  people without Claude comes later and calls the same `/api/commands`.
- **Postgres (Neon free tier) through Hyperdrive.** Neon gives branching per PR and does not pause a project the way
  Supabase's free tier does; Hyperdrive pools connections (its query cache stays off: reads depend on per-transaction claims). `pgvector` holds per-tenant
  policy documents and case memory for the assistant, under the same RLS.
- **Auth.** Better Auth in the Worker (free, no external service) for people; agents get their own tokens tied to an
  `agent` row and a person. In the first slice, tokens are opaque bearer tokens stored as SHA-256 hashes.
- **AI.** A model adapter (`src/ai/model.ts`) with one interface; the first implementation is Workers AI (free). A
  stronger model can be added later without changing callers. Paid model spend is zero by default.
- **Scheduled and long work.** Cron triggers for daily jobs (leave accrual), Cloudflare Workflows for multi-step
  processes, an outbox relay for integrations. A keep-alive is not needed on Neon; if Supabase were used it would be.

## Commands

A command is a definition, not a function sprinkled with checks:

```ts
defineCommand({
  id: 'leave.request',
  title: 'Request time off',
  description: 'Ask for time off from one of your plans. Rule LEAVE-AUTO approves short requests inside the balance.',
  input: z.object({ plan_code: z.string(), start_date: isoDate, end_date: isoDate, comment: z.string().optional() }),
  tier: 'rule_completed',          // human_only | draft_only | rule_completed | self_service
  plan: async (ctx, input) => ...,  // reads only; returns changes + explanation
  apply: async (ctx, plan) => ...,  // writes; returns the event payload
  undo: (event) => ({ command: 'leave.cancel', input: { request_id: event.subject_id } }),
});
```

The runner does the same steps for every command:

1. Verify the token, resolve tenant, person and agent, set the claims.
2. Check the agent: not killed, command allowed, under its daily limit. Log an `agent_call` row either way.
3. Validate the input with the command's schema (server-set fields such as `actor` are ignored).
4. `plan` the change. A dry run returns the plan and explanation and writes nothing.
5. On submit, check the idempotency key, `apply`, write the event (with explanation) and the outbox row in the same
   transaction.
6. `undo(event_id)` is itself a command: it previews and applies the inverse, writing a new event that points at the
   one it reverses. Events are never edited.

Autonomy tiers come from the earlier blueprint: an agent may dry-run anything it is allowed, but a `human_only` step
needs a person to submit, and a rule may only approve.

## Data model (core, version 1)

| Table | Purpose |
|---|---|
| `tenant` | One row per customer organisation. Readable only by itself. |
| `person` | A person in a tenant: name, work email, sign-in subject. |
| `org_unit` | Teams in a tree (`parent_id`), each with an optional manager. |
| `employment` | A person's job in a team: title, start and end dates, manager resolved through the team. |
| `rule` | Versioned rules as JSON per tenant. |
| `agent`, `agent_call` | Agent identities with limits and kill switch; one row per call (trace). |
| `api_token` | Hashed tokens for people and agents. |
| `event_log`, `outbox` | Append-only events with explanation; integration outbox. |
| `command_receipt` | Idempotency keys and their results. |
| `leave_plan`, `leave_ledger`, `leave_request` | Leave module: balance is the sum of ledger lines, never a stored figure. |
| `knowledge_chunk` (next slice) | pgvector embeddings of tenant policy documents and case memory for the assistant, under the same RLS. |

## What we reuse, and what we do not

Reused as patterns, rewritten from scratch for multi-tenancy: the shared core's event log and correction model,
deny-by-default RLS with a leak suite, the act write contract (dry run, idempotency key, server-set actor, rules only
approve), agent identity, kill switch and traces, and the leave ledger. These are our own work under Apache 2.0.

Not reused: anything derived from Workday's catalogue, schemas, documentation or tenant data. This repository contains
no Workday-derived material, so all of it is Apache 2.0. Reviewers should refuse a PR that copies from
`workday-data-map`'s `data/`, `kb/`, `api_fields/` or `mcp/data/`.

## Free-tier limits we design for

| Service | Free limit that matters | How we stay inside it |
|---|---|---|
| Cloudflare Workers | 100k requests a day, 10 ms CPU a request | One query round trip per command where possible; heavy work in Workflows. |
| Hyperdrive | Included on free plan | Pools connections so each request avoids a new TLS handshake to Neon. |
| Neon | 0.5 GB storage per project, compute scales to zero | Scale-to-zero cold start (~0.5 s) is acceptable for the MVP. |
| Workers AI | 10k neurons a day | Small models for routing and summaries; Claude app does the heavy reasoning on the user's own plan. |
| GitHub Actions (public repo) | Free for public repositories | One job, a couple of minutes: PGlite and Postgres 16 runs; no matrix. |
