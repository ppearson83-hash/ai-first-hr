// The public "what's in Demo Co" page: who the invented people are, what each can do through Claude, and what to try.
// Written from the seed constants and the same suggestions org.overview gives, so it cannot describe a different demo.
import { suggestedPrompts } from './commands/org.ts';
import { DEMO_NAME, SEED_PEOPLE, SEED_PLAN, SEED_RULE, SEED_TEAM, LEAVE_AUTO_RULE } from './db/seed.ts';
import { CONNECTOR_PATH } from './connector.ts';
import { esc, sitePage } from './site.ts';

const CAN: Record<keyof typeof SEED_PEOPLE, { does: string; through_claude: string; manages: boolean; has_approver: boolean }> = {
  employee: {
    does: `Works in the ${SEED_TEAM} team. Morgan Manager approves their time off.`,
    through_claude: 'Check the balance, book time off (short requests inside the balance are approved straight away by the rule; longer ones go to Morgan), ask why.',
    manages: false,
    has_approver: true,
  },
  manager: {
    does: `Manages the ${SEED_TEAM} team, so time off requests from Emery that the rule does not approve wait for Morgan.`,
    through_claude: 'See requests waiting for a decision and preview approving or declining. The decision itself stays with Morgan, so Claude only previews it.',
    manages: true,
    has_approver: true,
  },
  admin: {
    does: 'People lead and HR admin. Manages the top of the organisation and can see everyone’s leave.',
    through_claude: 'See the whole organisation and anyone’s balance; preview hiring someone or creating a team. Those changes stay with a person, so Claude only previews them. Nobody is above Avery, so a request from Avery that the rule does not approve has nobody to decide it and is refused.',
    manages: true,
    has_approver: false,
  },
};

/** Headers for the page: never framed, short cache, nothing loaded from elsewhere. */
export function demoPageHeaders(): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
}

function tree(): string {
  const { admin: a, manager: m, employee: e } = SEED_PEOPLE;
  const pad = (n: string) => n.padEnd(16);
  return esc([
    `${DEMO_NAME} (managed by ${a.name})`,
    `\u251c ${pad(a.name)} ${a.title}, HR admin`,
    `\u251c ${pad(m.name)} ${m.title}`,
    `\u2514 ${SEED_TEAM} (managed by ${m.name})`,
    `   \u2514 ${pad(e.name)} ${e.title}`,
  ].join('\n'));
}

export function demoPage(origin: string): string {
  const order = ['employee', 'manager', 'admin'] as const;
  const people = order.map((k) => {
    const p = SEED_PEOPLE[k];
    const c = CAN[k];
    const tries = suggestedPrompts({ hr_admin: (p.roles as readonly string[]).includes('hr_admin'), manages: c.manages, via_agent: true, has_approver: c.has_approver });
    return `<article class="card"><h3>${esc(p.name)}</h3><p class="t">${esc(p.title)}${(p.roles as readonly string[]).includes('hr_admin') ? ' · HR admin' : ''}</p>
<p>${esc(c.does)}</p><p><b>Through Claude:</b> ${esc(c.through_claude)}</p>
<details><summary>Things to try as ${esc(p.name.split(' ')[0])}</summary><ul>${tries.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></details></article>`;
  }).join('');
  const checks = LEAVE_AUTO_RULE.checks.map((c) => `<li>${esc(c.label)}</li>`).join('');
  const url = `${origin}${CONNECTOR_PATH}`;
  return sitePage({
    title: DEMO_NAME,
    current: '/',
    sections: [
      { id: 'connect', label: 'Connect in three steps' },
      { id: 'people', label: 'Who Claude acts for' },
      { id: 'org', label: 'Who is in it' },
      { id: 'time-off', label: 'Time off rules' },
    ],
    body: `<div class="hero">
<h1>${esc(DEMO_NAME)}</h1>
<p class="lede">An invented company for trying the HR system through Claude. Nobody here is real. Connect Claude, pick a person to act for, and ask it to book time off or explain a decision.</p>
<div class="actions"><a class="cta" href="#connect">Connect in three steps</a><a class="cta ghost" href="/architecture">How it is built</a></div>
</div>

<section id="connect"><h2>Connect in three steps</h2>
<ol class="steps">
<li><b>Add the connector.</b> In Claude, go to Settings, Connectors, Add custom connector, and paste this address:<div class="copy"><code>${esc(url)}</code></div></li>
<li><b>Sign in and pick a person.</b> Use the demo passcode, then choose one of <a href="#people">the three people below</a>. Claude works as that person’s assistant, with the same limits as anyone’s assistant.</li>
<li><b>Ask “What’s in Demo Co?”</b> Claude shows what that person can see, including their balance and any requests waiting for them. To switch person, disconnect and connect again.</li>
</ol></section>

<section id="people"><h2>Who Claude acts for</h2>
<p>When you connect, you choose one of these people. Each sees and can do different things.</p>
<div class="grid">${people}</div></section>

<section id="org"><h2>Who is in it</h2>
<p>The three people you can sign in as, and where they sit. The full demo has more teams and invented people; <a href="/architecture#modules">the modules</a> use them.</p>
<div class="org">${tree()}</div></section>

<section id="time-off"><h2>Time off rules</h2>
<p>Everyone has one plan, <b>${esc(SEED_PLAN.name)}</b> (${esc(SEED_PLAN.code)}), with ${SEED_PLAN.annual_days} days a year. Days are counted Monday to Friday.</p>
<p>Rule <b>${esc(SEED_RULE.id)}</b> approves a request straight away when all of these hold:</p><ul>${checks}</ul>
<p>Anything else goes to the person’s manager with the reasons. A rule can only say yes; a no is always a person’s. <a href="/architecture#runner">How rules are applied</a>.</p></section>`,
    css: `.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}.card{border:1px solid var(--line);border-radius:10px;padding:16px;background:var(--card)}
.card h3{font-size:18px;margin:0}details summary{cursor:pointer;color:var(--accent);font-weight:600}main ul{margin:8px 0 12px;padding-left:20px}main li{margin:4px 0}
.org{font-family:ui-monospace,monospace;font-size:14px;white-space:pre;overflow-x:auto;border:1px solid var(--line);border-radius:10px;padding:14px;background:var(--card)}
.steps{counter-reset:s;list-style:none;padding:0;margin:0;display:grid;gap:10px;max-width:46rem}
.steps>li{counter-increment:s;position:relative;border:1px solid var(--line);border-radius:10px;padding:14px 14px 14px 56px;background:var(--card);margin:0}
.steps>li::before{content:counter(s);position:absolute;left:14px;top:12px;width:28px;height:28px;border-radius:50%;background:var(--accent);color:var(--on-accent);display:grid;place-items:center;font-weight:700}
.steps b{display:block}.copy{margin-top:8px;padding:8px 10px;border:1px dashed var(--line);border-radius:8px;background:var(--bg);user-select:all}`,
  });
}
