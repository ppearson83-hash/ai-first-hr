# Handover

Start here if you are picking up this product in a new place, such as a new Claude project. This page says what is
live, how the work is run, what was learned the hard way and what is open. The repository's other docs hold the
details: [ARCHITECTURE.md](ARCHITECTURE.md), [DECISIONS.md](DECISIONS.md), [DEPLOY.md](DEPLOY.md) and [MVP.md](MVP.md).
State as of 2026-12-05.

## What this is

A multi-tenant HR system built AI first. A person, or Claude acting as that person's assistant, works through one set
of typed commands. Each command previews by default, explains its decisions and can be undone. Rules are data and can
only approve; a "no" always goes to a named person. The demo organisation is **Demo Co**, and every person in it is
invented.

## What is live

| Piece | Where | Notes |
|---|---|---|
| Demo Co page | https://ai-first-hr.wdmap.workers.dev/ | Lists the people, the time off rule, what each person can do through Claude, and things to try |
| Claude connector | https://ai-first-hr.wdmap.workers.dev/connector/mcp | OAuth sign-in with the demo passcode and a choice of person; Claude acts as that person's assistant agent (D-011) |
| MCP and API with hr_ tokens | `/mcp`, `/api/*`, `POST /demo/session` | Demo tokens last 8 hours |
| Worker | Cloudflare Workers free plan, worker `ai-first-hr` | Deploys from `main` through Workers Builds (build `npm ci`, deploy `npx wrangler deploy`, preview builds off) |
| Database | Neon free plan, `ai-first-hr-db` in London | Created through Vercel's Neon integration; the Vercel store page has a Query tab for SQL. The owner role is not a superuser (D-009) |
| Hyperdrive | config `ai-first-hr` | Caching is off, because reads depend on claims set per transaction |
| OAuth store | KV namespace `ai-first-hr-oauth`, binding `OAUTH_KV` | |
| Secret | `DEMO_PASSCODE` on the Worker | The owner set it. Without it, sign-in is switched off |

The Worker applies migrations itself on the first request to each isolate (D-010), then creates Demo Co if it is
missing, when the `DEMO=1` variable is set (it is, in wrangler.jsonc). Through the connector, any demo person, for
example Emery Employee, can really submit time off requests. Approving or declining, hiring,
creating a team and undo are human only, so Claude can only preview them. Avery Admin has nobody above them, so a
request from Avery that the rule does not approve is refused.

## Stack and decisions

Neon Postgres with forced row-level security per tenant, reached through Hyperdrive. TypeScript on Cloudflare
Workers with Hono. MCP first, with Claude as the first front end. Workers AI sits behind a model adapter, and paid
model spend is zero. Better Auth is planned. A Claude artifact cannot fetch other hosts, so a Claude app page must
reach the server through the connector (the artifact's `mcp` capability). The reasons for each choice are in
[DECISIONS.md](DECISIONS.md), D-001 to D-011.

## How work is run here

The owner's standing rules:

- **Full autonomy.** Claude takes each decision itself, choosing the option it would recommend, and says what it
  chose. A choice that changes the owner's goal goes to them once, with a recommendation.
- **Merging.** A PR merges after a fresh review and a green `ci` workflow. Keep PRs small, one concern each.
- **What only the owner does.** Paste secrets (Claude never reads or types a secret), approve a merge when auto
  mode blocks it, and approve any write to a real tenant. A secret pasted into a chat must be rotated.
- **No paid services**, including no paid model API key.
- **Public repository**, because GitHub refused Actions on a private one. Never commit secrets, credentials or
  tenant data. CI logs are public too. `scripts/check-secrets.sh` runs in CI.
- **Browser setup.** When the owner has to do something in a browser, walk them through it in plain language, one
  step at a time, in Chrome.
- **Licence.** Apache 2.0. No Workday-derived material: no catalogue text, schemas, docs or tenant data. Patterns
  learned in Tenant Atlas (the workday-data-map repo) are fine, rewritten here.
- **Repository rules** are in [CLAUDE.md](../CLAUDE.md). In short: `app_isolate()` on every table, an entity for every
  table, writes only through commands, exact pinned dependencies at least two weeks old, and never editing an applied
  migration.

**Migration numbers.** Today, CLAUDE.md's rule applies: the next number. Agreed for the platform PR (not merged yet):
core and platform keep 0001 to 0099, with 0005 planned for the shared task inbox, and module lanes get 0100 to 0799, a
range for each lane. That PR updates CLAUDE.md when it lands.

**Demo people.** Keep Avery Admin, Morgan Manager and Emery Employee, at avery@demo.example, morgan@demo.example and
emery@demo.example.
Connector sign-in finds them by email. Every demo person gets an assistant agent.

## Lessons learned

- On Neon, the owner role gets ADMIN on roles it creates but not SET (Postgres 16 and later), so migration 0003
  grants `app_user` membership explicitly. CI runs the tests a second time as a Neon-shaped role (`neon_like`) to
  catch this.
- postgres.js refuses `begin;` scripts on a pooled connection. Migrations run in `db.transaction`, under an advisory
  lock, and re-check each file's hash inside the lock.
- JSON parameters must be cast as `$n::text::jsonb`, or postgres.js encodes them twice.
- PGlite cannot load btree_gist, so overlapping leave is prevented with a row lock rather than an exclusion
  constraint.
- Test files run in parallel on one Postgres server. Each file gets its own database, but roles are shared across the
  server, so shared roles must tolerate being created at the same time. `after()`
  must close pools even when `before()` failed, or CI hangs until the job timeout.
- GitHub Actions sometimes does not start on `pull_request`. Run `ci.yml` on the branch by hand.
- The cloud sandbox cannot reach `*.workers.dev`, so check the live site from Chrome.
- The OAuth consent cookie is `__Host-` and Secure, so scripts must send it by hand.
- `wrangler dev` needs a password in the local Hyperdrive string, and the `ai` binding needs a login. Use a
  temporary config without AI for local end-to-end runs.
- Every Worker isolate boots on its first request, and every database round trip goes through Hyperdrive from the
  colo that took the request. Claude's connector calls arrive from far away, where 140 round trips (4 per migration
  plus the demo set-up) outlasted the 25 s boot timeout, so the connector failed while the site worked from the UK.
  Keep boot cheap: up-to-date migrations cost one read, and the demo set-up runs once per deployed version and day.
  The Worker's logs (dashboard, Observability) show `at worker.js:<line>` for the boot timeout.

## Open work

Open PR at handover: #2 (a label bot that merges reviewed PRs with the `automerge` label), from another thread.
Review it fresh before it merges.

- **Platform for parallel lanes** (PR #7, merged 2026-12-05): module plug-ins (`src/modules/<lane>/`, eight
  lanes pre-registered), MCP for each module at `/mcp/<module>` behind the same runner, a shared inbox (`task`,
  `task.mine`, `task.close`), cross-module reactions, wider roles, Demo Co grown to 34 invented people in 10 teams, and
  the page `/architecture`. **Next: start one thread per lane** using the briefs in [MODULES.md](MODULES.md) (Lanes
  table and the capability map). Each lane changes only its folder and migration range. Start Connect with a spike.
  Not done yet: the Demo Co page at `/` still draws only the first three people; flows (Assist lane) and the talent
  model framework (Insight lane) are designed in MODULES.md but not built.
- **Later, from DEPLOY.md:** rate limiting, token clean-up, a least-privilege login role, and Better Auth.
- **A Claude app page** over the connector, using the artifact `mcp` capability.

## The vision being built

The owner wants Demo Co to cover every HR process in the Tenant Atlas process map, plus things Workday lacks. The
map in Tenant Atlas (workday-data-map) is the reference for which processes exist. Use it to see which processes an HR
system needs. Name the processes in plain HR terms of our own, and never copy Workday's process names, descriptions
or step lists.

- **Shared platform contracts first.** One model for people, organisation and events. One inbox for tasks and
  approvals. One conversation surface, so a single assistant works across every feature. Shared rules and permissions,
  and events that cross features, such as 360 feedback feeding performance and talent. Lanes plug into these and do
  not build their own UIs or tables for core concepts.
- **MCP for each module behind one gateway.** Each module exposes its own tools so other modules and agents can
  compose processes across them. Identity (acting as a person), the command pattern (preview, apply, undo,
  explanation), approval routing and the audit log stay central. Processes across modules are composed from rules and
  workflows held as data.
- **A self-learning knowledge layer.** A catalogue and entity graph of the data: tables, joins and what they mean.
  The assistant queries it, records which paths answered questions well, and proposes new links or views. A person or
  a rule reviews each one before it joins the shared model. Permissions and audit always apply. Prefer cheap,
  deterministic automation: rules, SQL views, cached paths and scheduled jobs. Use the model only when needed, then
  turn what it learned into plain automation so a repeated question costs nothing.
- **Beyond Workday.** 360 feedback, and talent models the organisation chooses, such as DISC or the Big Five. Check
  the licence of any proprietary instrument first; open models are preferred.
- **Ambient use.** People use it in the flow of work, through Claude, rather than by visiting an HR system.
- **Parallel lanes.** About eight lanes build modules at the same time on the shared platform, each with its own
  migration range and demo seed.
