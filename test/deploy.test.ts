// What the Worker does on its own: bundled migrations, the demo organisation, demo sign-in, CORS.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createApp } from '../src/app.ts';
import { applyMigrations } from '../src/db/apply.ts';
import { MIGRATIONS_DIR, readMigrations } from '../src/db/migrate.ts';
import { DEMO_SLUG, ensureDemoTenant, ensureReady } from '../src/boot.ts';
import { world, type World } from './helpers.ts';

const PASSCODE = 'correct horse battery';
let w: World;
let app: ReturnType<typeof createApp>;
after(() => w?.db.close());
before(async () => {
  w = await world();
  app = createApp(() => w.db, { demoPasscode: () => PASSCODE });
});

async function signIn(body: unknown, a = app) {
  const res = await a.request('/demo/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}

async function ping(token: string) {
  const res = await app.request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  return res.status;
}

describe('Worker boot', () => {
  it('bundles exactly the migrations in db/migrations', async () => {
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    const src = await readFile(new URL('../src/db/bundled.ts', import.meta.url), 'utf8');
    const imported = [...src.matchAll(/from '\.\.\/\.\.\/db\/migrations\/([^']+)'/g)].map((m) => m[1]).sort();
    const named = [...src.matchAll(/name: '([^']+)'/g)].map((m) => m[1]).sort();
    assert.deepEqual(imported, files);
    assert.deepEqual(named, files);
  });

  it('re-applying migrations does nothing, and a changed applied file is refused', async () => {
    const files = await readMigrations();
    assert.deepEqual(await applyMigrations(w.db, files), []);
    const changed = files.map((f, i) => (i === 0 ? { ...f, sql: f.sql + '\n-- edited' } : f));
    await assert.rejects(applyMigrations(w.db, changed), /changed after it was applied/);
  });

  it('creates the demo organisation once, however often it is asked', async () => {
    await ensureReady('test', w.db, await readMigrations(), { demo: true });
    await Promise.all([ensureDemoTenant(w.db), ensureDemoTenant(w.db)]);
    assert.equal(await w.count('tenant', 'slug = $1', [DEMO_SLUG]), 1);
  });
});

describe('demo sign-in', () => {
  it('is off without a long enough passcode', async () => {
    assert.equal((await signIn({ passcode: 'x', persona: 'employee' }, createApp(() => w.db))).status, 404);
    assert.equal((await signIn({ passcode: 'short', persona: 'employee' }, createApp(() => w.db, { demoPasscode: () => 'short' }))).status, 404);
  });

  it('refuses a wrong passcode and an unknown persona', async () => {
    assert.equal((await signIn({ passcode: 'wrong horse battery', persona: 'employee' })).status, 401);
    assert.equal((await signIn({ persona: 'employee' })).status, 401);
    assert.equal((await signIn({ passcode: PASSCODE, persona: 'root' })).status, 422);
  });

  it('issues a working token for a demo person, in the demo organisation only', async () => {
    const r = await signIn({ passcode: PASSCODE, persona: 'employee' });
    assert.equal(r.status, 200);
    assert.equal(r.body.display_name, 'Emery Employee');
    assert.equal(await ping(r.body.token), 200);
    const [row] = await w.db.query<{ slug: string; agent_id: string | null; expires_at: string }>(
      `select t.slug, k.agent_id, k.expires_at from api_token k join tenant t on t.id = k.tenant_id where k.label = 'demo sign-in (employee)'`);
    assert.equal(row.slug, DEMO_SLUG);
    assert.equal(row.agent_id, null);
    assert.ok(row.expires_at);
  });

  it('issues an agent token that acts for the employee', async () => {
    const r = await signIn({ passcode: PASSCODE, persona: 'agent' });
    assert.equal(r.status, 200);
    const [row] = await w.db.query<{ agent_id: string | null }>(`select agent_id from api_token where label = 'demo sign-in (agent)'`);
    assert.ok(row.agent_id);
  });

  it('an expired token stops working', async () => {
    const r = await signIn({ passcode: PASSCODE, persona: 'manager' });
    assert.equal(await ping(r.body.token), 200);
    await w.db.query(`update api_token set expires_at = now() - interval '1 minute' where label = 'demo sign-in (manager)'`);
    assert.equal(await ping(r.body.token), 401);
  });
});

describe('CORS', () => {
  it('answers a browser preflight for the MCP endpoint', async () => {
    const res = await app.request('/mcp', { method: 'OPTIONS', headers: { origin: 'https://example.org', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' } });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-headers') ?? '', /authorization/);
  });
});
