# MVP scope

The first release a small organisation could run its people basics on: who works here, in which team, for whom, how
much leave they have, and an assistant that can answer and act within the rules. Everything is per tenant.

## In scope

| Area | A person can | An agent can | Commands |
|---|---|---|---|
| Tenancy | Create a tenant with its first admin; invite people | Nothing (human only) | `tenant.create` (operator), `person.invite` |
| Core HR record | Add a person, hire them into a team with a title and start date, change job, end employment | Dry-run all; submit hire and job change only for an HR admin who confirmed | `person.add`, `employment.hire`, `employment.change_job`, `employment.end` |
| Organisation | Create, rename and move teams; set a team's manager | Dry-run | `org.create_unit`, `org.rename_unit`, `org.move_unit`, `org.set_manager` |
| Leave | See balance line by line; request, cancel; manager approves or declines | Request for the person after they say go ahead; never approve | `leave.request`, `leave.cancel`, `leave.decide`, `leave.balance` |
| Self-service | See and change own contact details; see own job, team, manager and leave | The same, for the signed-in person | `me.profile`, `me.update_contact` |
| AI assistant | Ask questions about policy and their own data; have the assistant draft and submit commands | Uses the same commands through MCP; every call traced | MCP tools, `describe`, `explain`, `events.feed` |
| Platform | Undo any change within its rules; see why any decision was made | Preview undo | `core.undo`, `core.explain` |

## Out of scope for the MVP

Payroll, benefits, recruiting, performance, learning, finance, multi-currency pay, document storage, SSO/SAML,
integrations beyond the outbox. Each would be a module on the same core later.

## Thin vertical slice (first build)

The smallest end-to-end path that proves every principle:

1. Two tenants seeded in Postgres with forced RLS, and the leak test passing.
2. Commands `org.create_unit`, `employment.hire`, `leave.request`, `leave.decide`, `leave.balance`, `core.undo`, each
   with dry run, explanation and event.
3. Rule `LEAVE-AUTO` as data: approve a request inside the balance of at most N working days; otherwise route to the
   manager with reasons.
4. Agent identity with allowed commands, daily limit, kill switch, and a trace row per call.
5. MCP endpoint listing the commands as tools generated from the schema, and calling them.
6. A local server (Node + PGlite) to try it end to end; the Worker entry for Cloudflare with Hyperdrive.

Next slices, in order: Claude app front end over the MCP server; Neon + Hyperdrive deployment and Workers Builds
previews; Better Auth sign-in; self-service profile; assistant memory with pgvector; React web app.

## Done means

- Every command has tests for: dry run writes nothing, submit writes one event with an explanation, undo reverses it,
  an agent outside its limits is refused, and another tenant's ids are not found.
- The leak test and the catalogue check pass.
- `describe` lists every command with its fields and rule, generated from the schema.
