// The public architecture page (/architecture): how the platform, the modules and their MCP surfaces fit together,
// in plain words with diagrams. The module cards are written from src/modules at runtime, so the page always lists
// the modules, surfaces and command counts the deployment really has. The long-form text is docs/MODULES.md.
import { modules } from './modules/index.ts';
import { DEMO_TEAMS } from './db/demo.ts';
import { demoPageHeaders } from './demo-page.ts';
import { esc, sitePage } from './site.ts';

const pad = (n: number) => String(n).padStart(4, '0');

export const architecturePageHeaders = demoPageHeaders;

const BUILDS: Record<string, string[]> = {
  people: ['Personal data and pronouns', 'Job changes and positions', 'Ending employment', 'Team changes and reorganisations'],
  hiring: ['Requisitions and candidates', 'Interviews and offers', 'Offer to hire', 'Onboarding and offboarding journeys'],
  reward: ['Grades and pay changes', 'Merit and bonus cycles', 'Benefits enrolment', 'Payroll export with control totals'],
  time: ['Leave plans and balances', 'Accrual and holidays', 'Leave of absence', 'Timesheets'],
  growth: ['Goals and check-ins', 'Reviews', '360 feedback and recognition', 'Skills, learning, succession'],
  insight: ['Talent models each organisation picks', 'Big Five (open items), four-style', 'Pulse surveys', 'Analytics that never single anyone out'],
  assist: ['Flows across modules', 'Nudges in the flow of work', 'HR cases and policy answers', 'The Claude app'],
  connect: ['Map of how records relate', 'Question paths that become plain code', 'Proposed links, reviewed', 'Model only for new questions'],
};

export function architecturePage(_origin: string): string {
  const people = 3 + DEMO_TEAMS.reduce((n, t) => n + t.people.length, 0);
  const cards = modules.map((m) => `<article class="mod" id="mod-${esc(m.id)}"><h3>${esc(m.title)}</h3><p class="t">${esc(m.summary)}</p>
<ul>${(BUILDS[m.id] ?? []).map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
<p class="meta"><code>/mcp/${esc(m.id)}</code> · ${m.commands.length} command${m.commands.length === 1 ? '' : 's'} live · tables ${pad(m.migrations[0])}–${pad(m.migrations[1])}</p></article>`).join('');
  const mods = modules.map((m) => `<a class="chip" href="#mod-${esc(m.id)}">${esc(m.title)}</a>`).join('');
  return sitePage({
    title: 'How it is built · AI-first HR',
    current: '/architecture',
    sections: [
      { id: 'picture', label: 'The picture' },
      { id: 'lanes', label: 'Built in parallel' },
      { id: 'processes', label: 'Processes across modules' },
      { id: 'modules', label: 'The modules' },
      { id: 'paths', label: 'Questions that get cheaper' },
      { id: 'talent', label: 'Talent models' },
    ],
    body: `<div class="hero">
<h1>How AI-first HR is built</h1>
<p class="lede">One platform, many modules built side by side, one place where every change is checked, approved and recorded. <a href="/">Demo Co</a>, the invented company to try it on, has ${people} people in ${DEMO_TEAMS.length + 1} teams.</p>
<div class="actions"><a class="cta" href="#picture">See the picture</a><a class="cta ghost" href="/#connect">Try it in Claude</a></div>
</div>

<section id="picture"><h2>The picture</h2>
<div class="stack" role="group" aria-label="Layers: front doors, gateway, runner, modules, platform contracts, database">
<div class="layer"><b>Front doors</b><p class="t">Claude (the connector and a Claude app), other MCP clients, a web app later. Each signs in as a person; an assistant agent always acts for a named person, never as itself.</p></div>
<div class="down">▼</div>
<div class="layer gate"><b>One gateway, many surfaces</b><p class="t"><code>/mcp</code> has every tool. <code>/mcp/&lt;module&gt;</code> has one module's tools plus the shared ones, so an agent can work in one area with a short tool list. <code>/api/commands/&lt;id&gt;</code> runs the same commands as JSON.</p></div>
<div class="down">▼</div>
<div class="layer gate" id="runner"><b>One runner for every command</b><p class="t">Checks who you are and what your agent may do, previews by default, applies rules (a rule can only say yes; a no goes to a named person with reasons), writes one event with its explanation, runs reactions, and can undo. Whichever surface you came in by, this is the same.</p></div>
<div class="down">▼</div>
<div class="layer"><b>Modules</b><p class="t">Each adds its own records and commands, and reacts to other modules' events. None owns a copy of a person or a team.</p><div class="row">${mods}</div></div>
<div class="down">▼</div>
<div class="layer plat"><b>Platform contracts</b><p class="t">The things every module shares.</p><div class="row"><span class="chip">People and teams</span><span class="chip">Commands: preview, explain, undo</span><span class="chip">Rules as data</span><span class="chip">One inbox of tasks</span><span class="chip">Event log and outbox</span><span class="chip">Agents with limits and a kill switch</span></div></div>
<div class="down">▼</div>
<div class="layer db"><b>Postgres, one database, row security per organisation</b><p class="t">Every table carries its organisation and the database itself refuses rows from another one. A test fails the build if any table forgets.</p></div>
</div>

</section>

<section id="lanes"><h2>Built in parallel, not in silos</h2>
<p>Each module is a lane that one agent builds on its own: its own folder, its own range of table numbers, its own MCP surface. Lanes never edit the shared files, so they don't collide. They also can't drift apart, because the shared things are only in the platform (see <a href="#picture">the picture</a>):</p>
<table><tr><th>Instead of each module having…</th><th>…every module uses</th></tr>
<tr><td>its own list of people, teams or managers</td><td><code>person</code>, <code>org_unit</code>, <code>employment</code></td></tr>
<tr><td>its own inbox or approvals screen</td><td>one inbox: <code>task.mine</code> shows everything that needs you, from every module, with the command that does it</td></tr>
<tr><td>its own audit log</td><td>one event log, with an explanation on every event</td></tr>
<tr><td>its own assistant</td><td>one assistant through the same tools; a module surface is just a shorter list</td></tr>
<tr><td>calls into another module's tables</td><td>events, reactions and tasks, so modules can merge in any order</td></tr></table>

</section>

<section id="processes"><h2>Processes across modules</h2>
<p>A reaction lets one module respond to another's event in the same step: it may read and open tasks, nothing else, and undoing the event cancels those tasks. Longer processes are flows: data that lists existing commands in order. Each step runs as a named person, a step that needs a decision becomes a task, and a flow never gets powers its steps don't have.</p>
<div class="flow" role="img" aria-label="Example flow from offer to 90-day check-in">
<div class="step"><b>Hiring</b>Candidate accepts the offer</div><div class="arrow">→</div>
<div class="step"><b>People</b>Hire: HR previews and submits</div><div class="arrow">→</div>
<div class="step"><b>Hiring</b>Reaction opens onboarding tasks for manager, IT and the joiner</div><div class="arrow">→</div>
<div class="step"><b>Time</b>Leave grant for the first year</div><div class="arrow">→</div>
<div class="step"><b>Growth</b>90-day check-in and first 360 request land in the inbox</div>
</div>

</section>

<section id="modules"><h2>The modules</h2>
<p>What each lane builds, its own MCP surface and how many commands it has live today.</p>
<div class="grid">${cards}</div>

</section>

<section id="paths"><h2>Connective tissue that gets cheaper</h2>
<p>Questions that cross areas (“who joined this year, hasn't had a check-in and is over their leave?”) are answered by chaining the read commands that already decide who may see what. No free-form database access, so permissions can't be bypassed.</p>
<div class="flow" role="img" aria-label="Question paths loop">
<div class="step"><b>1. Question</b>A person asks through Claude</div><div class="arrow">→</div>
<div class="step"><b>2. Known path?</b>If yes, run it as plain code: no model, no cost</div><div class="arrow">→</div>
<div class="step"><b>3. New path</b>The model works out a chain of read commands</div><div class="arrow">→</div>
<div class="step"><b>4. Remember</b>The path is stored and reused next time</div><div class="arrow">→</div>
<div class="step"><b>5. Propose</b>A path used often becomes a proposed link; a rule or a person approves it</div>
</div>
<p>The model works at the edges, on new questions. Everything that repeats becomes rules, stored paths, views and scheduled jobs.</p>

</section>

<section id="talent"><h2>Talent models people choose</h2>
<p>Each organisation picks which models it offers. A model is data (scales, items, scoring, licence), so adding one is a row, not a release. People see their own result first and choose who else sees it; results never feed pay, hiring or performance decisions.</p>
<table><tr><th>Model</th><th>Why it is safe to ship</th></tr>
<tr><td>Big Five from the open IPIP items</td><td>The items are in the public domain. The default.</td></tr>
<tr><td>Four-style behaviour model (DISC tradition)</td><td>The 1928 theory is free to use; our items are our own. “DiSC” is another company's trademark and is not used.</td></tr>
<tr><td>MBTI, CliftonStrengths, Everything DiSC and similar</td><td>Proprietary: a person may record a result they already have, as plain text.</td></tr></table>

</section>

<p class="t" style="margin-top:40px">Source: <code>docs/MODULES.md</code> and <code>docs/ARCHITECTURE.md</code> in the repository. Everything here is our own work under Apache 2.0.</p>`,
    css: `.stack{display:grid;gap:8px;margin:16px 0}.layer{border:1px solid var(--line);border-radius:10px;padding:12px 14px;background:var(--card)}
.layer b{display:block;margin-bottom:4px}.layer .t{margin:0}.gate{background:var(--soft)}.plat{background:var(--warm)}.db{background:var(--ok)}
.row{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}.chip{border:1px solid var(--line);border-radius:999px;padding:2px 10px;font-size:13px;background:var(--bg)}
a.chip{color:var(--ink);text-decoration:none}a.chip:hover{border-color:var(--accent);color:var(--accent)}.mod:target{border-color:var(--accent);box-shadow:0 0 0 2px var(--soft)}
.down{text-align:center;color:var(--mute);font-size:13px;line-height:1}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px}.mod{border:1px solid var(--line);border-radius:10px;padding:14px;background:var(--card)}
.mod ul{margin:4px 0 8px;padding-left:18px;font-size:15px}.mod li{margin:2px 0}.meta{color:var(--mute);font-size:13px;margin:0}
.flow{display:flex;flex-wrap:wrap;align-items:stretch;gap:6px;margin:12px 0}.step{flex:1 1 150px;border:1px solid var(--line);border-radius:10px;padding:10px;background:var(--card);font-size:14px}
.step b{display:block;font-size:14px}.arrow{align-self:center;color:var(--mute)}
table{border-collapse:collapse;width:100%;font-size:15px;margin:8px 0}th,td{border-bottom:1px solid var(--line);padding:8px 6px;text-align:left;vertical-align:top}th{color:var(--mute);font-weight:600}`,
  });
}
