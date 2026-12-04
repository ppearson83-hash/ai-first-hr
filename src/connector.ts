// Claude connector: an OAuth front door so Claude (chat, mobile, a Claude app) can use the MCP server.
// The OAuth provider library handles discovery, registration and tokens; this file owns the sign-in page and decides
// who a grant acts for. A grant always acts as a person's assistant agent, never as the person and never as itself,
// so the agent rules (allowed commands, daily limit, kill switch, preview-only for human_only) apply to Claude.
import type { Db } from './core/db.ts';
import type { Identity } from './core/runner.ts';
import { DEMO_PERSONAS, MIN_PASSCODE, demoIdentity, sameSecret, type DemoPersona } from './boot.ts';

export const CONNECTOR_SCOPE = 'hr';
export const CONNECTOR_PATH = '/connector/mcp';
/** Personas a connector grant may act for. The bare agent persona is not offered: every grant is already an agent. */
export const CONNECTOR_PERSONAS = DEMO_PERSONAS.filter((p) => p !== 'agent') as Exclude<DemoPersona, 'agent'>[];

export interface ConnectorProps {
  tenant_id: string;
  person_id: string;
  agent_id: string;
  persona: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The identity a verified grant carries, or null. The agent id is required: connector calls are always an agent's. */
export function connectorIdentity(props: unknown): Identity | null {
  const p = props as Partial<ConnectorProps> | null | undefined;
  if (!p || typeof p !== 'object') return null;
  if (![p.tenant_id, p.person_id, p.agent_id].every((v) => typeof v === 'string' && UUID.test(v))) return null;
  return { tenant_id: p.tenant_id!, person_id: p.person_id!, agent_id: p.agent_id! };
}

export type SignInDecision =
  | { ok: true; props: ConnectorProps; userId: string; display_name: string }
  | { ok: false; message: string };

/** Checks the sign-in form: the deployment's passcode and a demo persona. */
export async function decideSignIn(db: Db, configured: string | undefined, passcode: unknown, persona: unknown): Promise<SignInDecision> {
  if (!configured || configured.length < MIN_PASSCODE) return { ok: false, message: 'Sign-in is not switched on for this server yet.' };
  if (typeof passcode !== 'string' || !(await sameSecret(passcode, configured))) return { ok: false, message: 'That passcode is not right.' };
  if (!CONNECTOR_PERSONAS.includes(persona as Exclude<DemoPersona, 'agent'>)) return { ok: false, message: 'Choose who Claude should act for.' };
  const who = await demoIdentity(db, persona as DemoPersona);
  if (!who) return { ok: false, message: 'The demo organisation is not set up yet. Try again in a minute.' };
  return {
    ok: true,
    userId: `demo-${persona}`,
    display_name: who.display_name,
    props: { tenant_id: who.tenant_id, person_id: who.person_id, agent_id: who.agent_id, persona: persona as string },
  };
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const LABELS: Record<string, [string, string]> = {
  employee: ['Emery Employee', 'Engineer. Asks for time off, checks the balance.'],
  manager: ['Morgan Manager', 'Engineering manager. Sees requests to decide.'],
  admin: ['Avery Admin', 'People lead and HR admin. Hires, sets up teams.'],
};

export interface ConsentView {
  clientName: string;
  clientDomain?: string;
  redirectHost: string;
  redirectIsLoopback: boolean;
}

/** The sign-in and consent page. Everything from the client is escaped; the form carries only the one-time handle. */
export function signInPage(d: ConsentView, handle: string, error?: string, persona = 'employee'): string {
  const who = CONNECTOR_PERSONAS.map((p) => {
    const [name, note] = LABELS[p];
    return `<label class="who"><input type="radio" name="persona" value="${p}"${p === persona ? ' checked' : ''}><span><b>${esc(name)}</b><small>${esc(note)}</small></span></label>`;
  }).join('');
  const origin = d.clientDomain ? `Published by <b>${esc(d.clientDomain)}</b>.` : 'This app registered itself; its name is not verified.';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${esc(d.clientName)} to Demo Co HR</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#fff,#0d0e18);--ink:light-dark(#14110f,#ece9e4);--mute:light-dark(#5b5753,#a29d97);--line:light-dark(#d9d6d2,#2c2d3a);--accent:light-dark(#1d2bd8,#8a93ff);--bad:light-dark(#b3261e,#ff8a80)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:30rem;margin:0 auto;padding:40px max(5vw,16px)}h1{font-size:28px;line-height:1.15;margin:0 0 8px}
p{margin:0 0 16px;color:var(--mute)}.who{display:flex;gap:12px;padding:12px;border:1px solid var(--line);border-radius:8px;margin-bottom:8px;cursor:pointer}
.who small{display:block;color:var(--mute)}.who:has(input:checked){border-color:var(--accent)}
label.pc{display:block;font-weight:600;margin:20px 0 6px}input[type=password]{width:100%;font:inherit;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}
.err{color:var(--bad);font-weight:600}.row{display:flex;gap:12px;margin-top:20px}button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}
button.go{background:var(--accent);border-color:var(--accent);color:#fff}
</style></head><body><main>
<h1>Connect ${esc(d.clientName)} to Demo Co HR</h1>
${d.redirectHost ? `<p>${origin} Access goes to <b>${esc(d.redirectHost)}</b>.${d.redirectIsLoopback ? ' <b>That is an app on your computer:</b> continue only if you just started connecting from it.' : ''}</p>` : ''}
<p>Claude will act as the chosen person's assistant. It can look things up and prepare changes; requests it may submit are checked by the same rules as everyone's, and decisions that need a person stay with that person.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<form method="post">
<input type="hidden" name="handle" value="${esc(handle)}">
<fieldset style="border:0;padding:0;margin:0"><legend style="font-weight:600;margin-bottom:8px">Act for</legend>${who}</fieldset>
<label class="pc" for="passcode">Demo passcode</label>
<input id="passcode" name="passcode" type="password" autocomplete="current-password" required minlength="${MIN_PASSCODE}">
<div class="row"><button class="go" name="decision" value="approve">Connect</button><button name="decision" value="deny" formnovalidate>Cancel</button></div>
</form>
<p style="margin-top:24px;font-size:14px">Demo Co and its people are invented. Nothing here is real HR data.</p>
</main></body></html>`;
}
