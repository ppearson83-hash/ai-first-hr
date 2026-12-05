# Working in this repository

- New here (or in a new Claude project)? Read docs/HANDOVER.md: what is live, the owner's standing rules, lessons
  and open work.
- Read docs/ARCHITECTURE.md first. The principles there are enforced by tests; do not weaken a test to get green.
- Every table the app can reach has `tenant_id`, forced RLS and the restrictive `tenant_isolation` policy: call
  `select app_isolate('<table>')` in the migration. `test/leak.test.ts` fails otherwise.
- Every new table also needs an entity in `src/schema/entities.ts` (with descriptions) and a table comment;
  `test/schema.test.ts` checks the columns match.
- Nothing writes a table except a command (`src/commands/`). A command that changes data needs `apply` and `undo`,
  previews by default, and returns an explanation. Core commands are registered in `src/registry.ts`; a module's commands go in its own
  `src/modules/<id>/index.ts`. MCP tools (`/mcp` and `/mcp/<module>`) come from the registry.
- Rules are rows in `rule`; a rule may only approve. A "no" goes to a named person with the reasons.
- Agents act for a person, never as themselves; human_only commands are preview-only for agents.
- Modules (lanes) are built in parallel: read docs/MODULES.md. A lane changes only `src/modules/<id>/` and migrations in
  its number range (core 0001-0099; people 0100s, hiring 0200s, reward 0300s, time 0400s, growth 0500s, insight 0600s,
  assist 0700s, connect 0800s), each bundled in that lane's `migrations.ts`. Never copy person, team or manager data,
  never join or reference another module's tables: use events, reactions, tasks and commands. Cross-module work for a
  person goes to the shared inbox (`task`).
- New migrations get the next number in their range; never edit an applied migration.
- No paid services. Never commit credentials (scripts/check-secrets.sh runs in CI). Use dates and names that are
  obviously invented in seeds and tests.
- No Workday-derived material (catalogue text, schemas, docs, tenant data). Patterns from workday-data-map are fine,
  rewritten here.
- Small PRs, one concern each. Merge after a fresh review and green CI (`ci` workflow).
- Pin dependency versions exactly, at least two weeks old.
