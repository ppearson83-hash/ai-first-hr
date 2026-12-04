// The Claude connector: sign-in decides who a grant acts for, and the connector endpoint only trusts verified props.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { ensureDemoTenant } from '../src/boot.ts';
import { connectorIdentity, decideSignIn, openFacts, sealFacts, signInPage, type ConnectorProps } from '../src/connector.ts';
import { world, type World } from './helpers.ts';

const PASSCODE = 'correct horse battery';
let w: World;
let app: ReturnType<typeof createApp>;
after(() => w?.db.close());
before(async () => {
  w = await world();
  await ensureDemoTenant(w.db);
  app = createApp(() => w.db);
});

async function call(props: unknown, body: unknown, headers: Record<string, string> = {}, scope: string[] = ['hr']) {
  const ctx = { props, auth: { scope }, waitUntil() {}, passThroughOnException() {} };
  const res = await app.request('/connector/mcp', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, {}, ctx as never);
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
}

describe('connector sign-in', () => {
  it('needs the passcode and a known persona', async () => {
    assert.equal((await decideSignIn(w.db, undefined, PASSCODE, 'employee')).ok, false);
    assert.equal((await decideSignIn(w.db, PASSCODE, 'wrong horse battery', 'employee')).ok, false);
    assert.equal((await decideSignIn(w.db, PASSCODE, PASSCODE, 'agent')).ok, false);
    assert.equal((await decideSignIn(w.db, PASSCODE, PASSCODE, 'root')).ok, false);
  });

  it('every persona acts through that person\'s own assistant agent in Demo Co', async () => {
    for (const persona of ['employee', 'manager', 'admin']) {
      const d = await decideSignIn(w.db, PASSCODE, PASSCODE, persona);
      assert.ok(d.ok, persona);
      if (!d.ok) continue;
      const [row] = await w.db.query<{ owner: string; slug: string }>(
        `select a.owner_person_id as owner, t.slug from agent a join tenant t on t.id = a.tenant_id where a.id = $1`, [d.props.agent_id]);
      assert.equal(row.owner, d.props.person_id);
      assert.equal(row.slug, 'demo');
    }
  });

  it('a re-shown page states the same consent facts, and a forged seal does not', async () => {
    const view = { clientName: 'Claude', redirectHost: 'claude.ai', redirectIsLoopback: false };
    const sealed = await sealFacts(view, PASSCODE);
    assert.deepEqual(await openFacts(sealed.facts, sealed.sig, PASSCODE), view);
    const forged = JSON.stringify({ ...view, redirectHost: 'claude.ai.example' });
    assert.equal(await openFacts(forged, sealed.sig, PASSCODE), null);
    assert.match(signInPage(null, 'h', 'wrong'), /could not confirm which app asked/);
  });

  it('escapes what the client registered', () => {
    const page = signInPage({ clientName: '<script>x</script>', redirectHost: 'claude.ai', redirectIsLoopback: false }, 'h"1');
    assert.ok(!page.includes('<script>x'));
    assert.ok(page.includes('&#60;script&#62;'));
    assert.ok(page.includes('value="h&#34;1"'));
  });
});

describe('connector endpoint', () => {
  let props: ConnectorProps;
  before(async () => {
    const d = await decideSignIn(w.db, PASSCODE, PASSCODE, 'manager');
    assert.ok(d.ok);
    if (d.ok) props = d.props;
  });

  it('refuses a request without verified props, and ignores bearer tokens', async () => {
    assert.equal((await call(undefined, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
    assert.equal((await call(undefined, { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: `Bearer ${w.a.tokens.admin}` })).status, 401);
    assert.equal((await call(props, { jsonrpc: '2.0', id: 1, method: 'ping' }, {}, [])).status, 401, 'a token without the hr scope');
    assert.equal(connectorIdentity({ ...props, agent_id: null }), null);
    assert.equal(connectorIdentity({ ...props, tenant_id: "x' or 1=1" }), null);
  });

  it('runs tools as the persona\'s agent: reads work, human-only steps stay previews', async () => {
    const bal = await call(props, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'leave_balance', arguments: {} } });
    assert.equal(bal.body.result.isError, false);
    const decide = await call(props, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'leave_decide', arguments: { request_id: '00000000-0000-4000-8000-000000000000', decision: 'approve', dry_run: false } } });
    assert.equal(decide.body.result.structuredContent.error.code, 'AGENT_MAY_ONLY_PREVIEW');
    const [trace] = await w.db.query<{ n: number }>('select count(*)::int as n from agent_call where agent_id = $1', [props.agent_id]);
    assert.ok(trace.n >= 1, 'agent calls are traced');
  });
});
