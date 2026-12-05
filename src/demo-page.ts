// The public "what's in Demo Co" page: who the invented people are, what each can do through Claude, and what to try.
// Written from the seed constants and the same suggestions org.overview gives, so it cannot describe a different demo.
import { suggestedPrompts } from './commands/org.ts';
import { DEMO_NAME, SEED_PEOPLE, SEED_PLAN, SEED_RULE, SEED_TEAM, LEAVE_AUTO_RULE } from './db/seed.ts';
import { CONNECTOR_PATH } from './connector.ts';

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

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
    return `<section class="card"><h3>${esc(p.name)}</h3><p class="t">${esc(p.title)}${(p.roles as readonly string[]).includes('hr_admin') ? ' · HR admin' : ''}</p>
<p>${esc(c.does)}</p><p><b>Through Claude:</b> ${esc(c.through_claude)}</p>
<details><summary>Things to try as ${esc(p.name.split(' ')[0])}</summary><ul>${tries.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></details></section>`;
  }).join('');
  const checks = LEAVE_AUTO_RULE.checks.map((c) => `<li>${esc(c.label)}</li>`).join('');
  const url = `${origin}${CONNECTOR_PATH}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(DEMO_NAME)}</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#fff,#0d0e18);--ink:light-dark(#14110f,#ece9e4);--mute:light-dark(#5b5753,#a29d97);--line:light-dark(#d9d6d2,#2c2d3a);--accent:light-dark(#1d2bd8,#8a93ff);--card:light-dark(#faf9f7,#151624)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif}
main{max-width:46rem;margin:0 auto;padding:40px 16px 64px}h1{font-size:32px;line-height:1.1;margin:0 0 8px}h2{font-size:20px;margin:36px 0 10px}h3{margin:0;font-size:18px}
p{margin:0 0 12px}.lede{color:var(--mute);font-size:18px}.t{color:var(--mute);margin-bottom:8px}
.grid{display:grid;gap:12px}.card{border:1px solid var(--line);border-radius:10px;padding:16px;background:var(--card)}
details summary{cursor:pointer;color:var(--accent);font-weight:600}ul{margin:8px 0 0;padding-left:20px}li{margin:4px 0}
.org{font-family:ui-monospace,monospace;font-size:14px;white-space:pre;overflow-x:auto;border:1px solid var(--line);border-radius:10px;padding:14px;background:var(--card)}
code{font-family:ui-monospace,monospace;font-size:14px;word-break:break-all}
</style></head><body><main>
<h1>${esc(DEMO_NAME)}</h1>
<p class="lede">An invented company for trying the HR system through Claude. Nobody here is real. <a href="/architecture">How it is built</a>.</p>

<h2>Who is in it</h2>
<div class="org">${tree()}</div>

<h2>Time off</h2>
<p>Everyone has one plan, <b>${esc(SEED_PLAN.name)}</b> (${esc(SEED_PLAN.code)}), with ${SEED_PLAN.annual_days} days a year. Days are counted Monday to Friday.</p>
<p>Rule <b>${esc(SEED_RULE.id)}</b> approves a request straight away when all of these hold:</p><ul>${checks}</ul>
<p>Anything else goes to the person’s manager with the reasons. A rule can only say yes; a no is always a person’s.</p>

<h2>Pick who Claude acts for</h2>
<p>When you connect, you choose one of these people. Claude then works as that person’s assistant, with the same limits as anyone’s assistant.</p>
<div class="grid">${people}</div>

<h2>Connect it</h2>
<p>In Claude, add a custom connector with this address, then sign in with the demo passcode and pick a person:</p>
<p><code>${esc(url)}</code></p>
<p>Once connected, ask Claude <b>“What’s in Demo Co?”</b>. It shows what the person you picked can see, including their balance and any requests waiting for them. To switch person, disconnect and connect again.</p>
</main></body></html>`;
}
