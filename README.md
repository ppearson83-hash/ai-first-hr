# ai-first-hr

A multi-tenant, AI-first HR system. Many organisations share one deployment, each isolated by Postgres row-level
security. People and AI agents use the same typed commands: every change previews first, explains itself, writes one
event and can be undone.

- [Architecture](docs/ARCHITECTURE.md): principles, tenant isolation, components, data model.
- [MVP scope](docs/MVP.md): what the first release does, and the thin slice built first.
- [Decisions](docs/DECISIONS.md): what we chose, and what we rejected (such as a database per tenant).

## Try it

```
npm ci
npm run dev        # in-memory Postgres, two demo organisations, prints demo tokens
```

Then call the MCP endpoint at `http://localhost:8787/mcp` (or `POST /api/commands/<id>`) with
`Authorization: Bearer <token>`. Start with the `core_describe` tool.

```
curl -s localhost:8787/mcp -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"leave_request","arguments":{"plan_code":"PTO","start_date":"2027-03-01","end_date":"2027-03-03"}}}'
```

## Test

```
npm run check      # type check + every test, including the tenant leak test
```

Deploying (Cloudflare Workers Builds + Neon through Hyperdrive, no secrets in the repo): see docs/DEPLOY.md.

Tests run on PGlite (real Postgres in WebAssembly), so there is nothing to install. Set `TEST_DATABASE_URL` to a
URL of a real Postgres (a role with CREATEDB, CREATEROLE and BYPASSRLS, like Neon's owner) to run the same tests there (CI does both).

## Layout

| Path | What |
|---|---|
| `db/migrations/` | Numbered SQL migrations. Never edit an applied one. |
| `src/core/` | Command contract, runner (dry run, agents, events, idempotency), rules evaluator. |
| `src/commands/` | One file per module: `core`, `org`, `employment`, `leave`. |
| `src/schema/` | The typed, described schema (Zod). `describe`, MCP tools and JSON Schema come from it. |
| `src/mcp.ts`, `src/app.ts` | MCP server and HTTP API (Hono). `src/worker.ts` is the Cloudflare entry, `src/local.ts` the local one. |
| `test/` | The spec. `leak.test.ts` is the tenant isolation suite. |

## Licence

Apache 2.0 (LICENSE). No Workday-derived material is in this repository.
