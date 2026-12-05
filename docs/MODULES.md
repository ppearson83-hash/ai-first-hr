# Modules and lanes

How the HR system grows from leave and teams to everything an HR system does, built by several agents at once, without
turning into separate products that happen to share a login. Status: version 1, 2026-12-05. The page
`/architecture` on the live site shows the same design with diagrams.

## The idea in one paragraph

There is one platform and many modules. The platform owns the things every feature shares: people and teams, the
command pattern (preview, submit, explain, undo), rules, the event log, one inbox of tasks, and the agents that act
for people. A module (hiring, reward, growth and so on) adds its own tables and commands on top and never makes its
own copy of a shared thing. Modules talk to each other through events, tasks and flows, not by reaching into each
other's tables. Each module has its own MCP address so an agent can work in one area, but every call goes through the
same runner, so identity, approvals and audit are the same everywhere.

## Platform contracts (what every lane builds on)

| Contract | What it is | Where |
|---|---|---|
| One person, one organisation | `person`, `org_unit`, `employment` are the only people and team records. Modules point at them; they never copy names, managers or teams. | core migrations, `src/commands/` |
| One command pattern | Every change is a command: typed input, dry run by default, explanation, apply, undo, one event. Agents act for a named person, and a `human_only` command is preview-only for them. | `src/core/command.ts`, `src/core/runner.ts` |
| One registry, many surfaces | A module lists its commands in `src/modules/<id>/index.ts`. They become tools on `/mcp` (everything) and `/mcp/<id>` (that module plus the core tools), API routes and part of `describe`. Same runner behind all of them. | `src/registry.ts`, `src/mcp.ts` |
| One inbox | `task`: work any module puts in front of a named person (approve this, give feedback, finish an onboarding step), with the command that does it. A command opens tasks by returning `tasks` on its EventSpec; `task.mine` shows everything that needs you; `task.close` closes one. Undoing the event that opened a task cancels it, and it cannot be reopened. | `db/migrations/0005_task.sql`, `src/commands/task.ts` |
| Reactions across modules | A module reacts to another module's event (a hire opens onboarding tasks; feedback given opens a review task). It runs in the same transaction as the person who acted, may read and open tasks, and may not write anything else (the read-only check is a guard for reviewed code, not a security boundary). A failing reaction rolls back the command, so keep reactions small. Undoing the event cancels the tasks it opened. | `src/core/reactions.ts` |
| Rules as data | `rule` rows; a rule may only approve, a no goes to a named person with reasons. | `rule`, `src/core/rules.ts` |
| One event log | Every applied command writes one event with its explanation; the outbox carries it out. | `event_log`, `outbox` |
| Roles | `employee`, `hr_admin`, `recruiter`, `reward_admin`, `payroll_admin`, `learning_admin`, `people_analyst`. A manager is whoever a team names, never a role. | `src/schema/entities.ts` |
| Demo data | `src/db/demo.ts` grows Demo Co (about 34 invented people in 10 teams); each module adds its own invented data with an idempotent `demoSeed`. | `src/db/demo.ts`, `ModuleDef.demoSeed` |

Composing longer processes across modules (offer accepted, then hire, then onboarding, then a 90-day check-in) is
the job of flows in the Assist lane: a flow is data, each step is an existing command run as a named person, and a
step a person must decide becomes a task. A flow never gets powers its steps don't have.

## How lanes avoid colliding

- Each lane owns one folder, `src/modules/<id>/`, and one migration number range. The platform PR already lists every
  lane in `src/modules/index.ts`, `src/modules/entities.ts` and `src/modules/migrations.ts`, so a lane never edits
  those, `src/registry.ts`, `src/schema/entities.ts` or `src/db/bundled.ts`.
- Core (0001 to 0099, `src/core/`, `src/commands/`, auth, connector, deploy) belongs to the foundation thread. A lane
  that needs a core change asks for it there; it does not make it in its own PR.
- A lane's migrations may reference core tables and its own tables only. Another module's data is reached through
  its commands, its events or a task, never a foreign key or a join. (Lanes merge in any order, so a migration can
  apply before another lane's tables exist.)
- Every new table: `tenant_id`, `select app_isolate('<table>')`, a table comment, an entity in the lane's
  `entities.ts`. The leak test and schema test cover it with no extra code.
- Command ids start with the lane's own nouns (`offer.make`, `feedback.request`), never `core.`, `task.`, `events.`
  or `agent.`.
- `test/modules.test.ts` fails if a migration sits outside its owner's range or is not bundled by its owner.
- Small PRs: one capability each. Fresh review, green `ci`, then the `automerge` label.

## The HR process map, mapped to lanes

The capability list follows the HR areas of the Tenant Atlas process map (hire to retire and reward) plus what people
expect beyond it. The text here is our own; nothing is copied from Workday material.

| Atlas area | Capabilities | Lane |
|---|---|---|
| Personal data | Contact and address, legal and preferred name, pronouns, emergency contacts, documents | People |
| Staffing and job changes | Change job (promotion, transfer), additional jobs, positions and headcount, contingent workers, end employment | People |
| Organizations | Rename, move and archive teams, set manager, dated reorganisations | People |
| Recruiting | Requisitions, candidates, stages, interviews and scorecards, offers, offer to hire | Hiring |
| Onboarding (and offboarding) | Journeys of tasks for the new joiner, manager, IT and HR, from offer to day 90; leaver checklists | Hiring |
| Compensation | Grades and ranges, pay changes, one-time payments, merit and bonus cycles | Reward |
| Benefits | Plans, eligibility, enrolment, life events, open enrolment window | Reward |
| Payroll | Pay groups, period payroll export with control totals, results back in | Reward |
| Time off and leave | More plans, accrual job, holiday calendars, leave of absence and return, timesheets | Time |
| Talent and performance | Goals, check-ins, reviews and calibration | Growth |
| Beyond the map | 360 feedback, recognition, skills, learning, succession and talent review | Growth |
| Beyond the map | Talent and personality models chosen per organisation, pulse surveys, people analytics | Insight |
| Beyond the map | Flows across modules, nudges, HR cases, policy answers, the Claude app front end | Assist |
| Beyond the map | How records relate, question paths that become plain automation, reviewed new links | Connect |

## Lanes

| Lane | Folder | Migrations | Builds | Depends on |
|---|---|---|---|---|
| People and organisation | `src/modules/people/` | 0100 to 0199 | personal data, job changes, positions, end employment, org changes | core only |
| Hiring and journeys | `src/modules/hiring/` | 0200 to 0299 | recruiting through offer, offer to hire, onboarding and offboarding journeys | People's `employment.hired` and `employment.ended` (payload `last_day`) events |
| Reward | `src/modules/reward/` | 0300 to 0399 | compensation, benefits, payroll export | core only |
| Time and absence | `src/modules/time/` | 0400 to 0499 | leave plans, accrual, holidays, leave of absence, timesheets | core only; owns `leave.*` |
| Growth | `src/modules/growth/` | 0500 to 0599 | goals, check-ins, reviews, 360 feedback, recognition, skills, learning, succession | core only |
| Insight | `src/modules/insight/` | 0600 to 0699 | pluggable talent models, surveys, analytics with small-number suppression | Growth events for 360 themes (optional) |
| Assist | `src/modules/assist/` | 0700 to 0799 | flows across modules, nudges, HR cases, policy answers, Claude app | tasks and reactions (exist) |
| Connect | `src/modules/connect/` | 0800 to 0899 | relationship map, cached question paths, proposed links | describe and entities (exist); spike first |

## Talent and personality models

Each organisation picks which models it offers (none by default). A model is data: its scales, its items, how items
score into scales, how results are described, and its licence. People take an assessment themselves, see their own
result first, and choose who else sees it. Results never feed pay, hiring or performance decisions, and team views
show only groups large enough that nobody can be singled out.

| Model | Licence position | Ship it? |
|---|---|---|
| Big Five from the IPIP item pool (for example the 50 or 120 item IPIP versions) | Items are in the public domain (ipip.ori.org) | Yes, the default model |
| Four-style behaviour model in the DISC tradition (Dominance, Influence, Steadiness, Conscientiousness) | Marston's 1928 theory is not owned by anyone, but "DiSC" and Everything DiSC are trademarks of John Wiley & Sons and their items are copyrighted. We may write our own items and call it a four-style or DISC-style model; we never use the DiSC mark, Wiley's items or reports | Yes, with our own items, labelled as our own |
| HEXACO-PI-R, BFI-2 | Free for non-commercial research only | No, unless a tenant brings its own licence |
| MBTI, CliftonStrengths, Everything DiSC, Hogan | Proprietary | Only as "bring your own result": a person may record a result they already hold, with the vendor's name as plain text |

## Connective tissue (the Connect lane)

The ask: the data should connect itself to answer what a person asks, and learn new connections over time, cheaply.

Recommended design, cheapest first:

1. **A map, not a guess.** The system already describes every record type and command. Connect adds the relations
   between them (from foreign keys and from which commands read which records), as data.
2. **Answer from commands.** A question is answered by chaining existing query commands, which already enforce who
   may see what. No free-form SQL, so permissions can't be bypassed.
3. **Remember paths that worked.** When the model works out a new chain that answers a question well, Connect stores
   the path (question pattern, commands, how results join). The next time, the stored path runs as plain code with
   no model call, so repeat questions cost nothing.
4. **Propose, then review.** A path used often becomes a proposed link or saved view. It is a row with status
   proposed; a rule may approve it (for example: only reads, only aggregates, no personal data), otherwise a named
   person decides. Approved links appear in `describe` for everyone.
5. **Model only at the edges.** The model is used to read a new question and to suggest a path; everything that
   repeats is rules, stored paths, views and scheduled jobs.

Options considered: a free-form text-to-SQL assistant (rejected: hard to keep inside row security and every answer
costs a model call); a separate graph database (rejected: paid or extra service, and a second copy of the data).
The lane starts with a spike: the relation map and one stored path end to end.
