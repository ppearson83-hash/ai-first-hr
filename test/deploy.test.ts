// What the Worker does on its own: bundled migrations, the demo organisation, demo sign-in, CORS.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createApp } from '../src/app.ts';
import { applyMigrations } from '../src/db/apply.ts';
import { MIGRATIONS_DIR, readMigrations } from '../src/db/migrate.ts';
import { DEMO_SLUG, ensureDemoTenant, ensureReady } from '../src/boot.ts';
import { world, type World } from './helpers.ts';
import type { Db } from '../src/core/db.ts';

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
    const mods = (await readdir(new URL('../src/modules/', import.meta.url), { withFileTypes: true })).filter((d) => d.isDirectory());
    const srcs = [await readFile(new URL('../src/db/bundled.ts', import.meta.url), 'utf8')];
    for (const d of mods) srcs.push(await readFile(new URL(`../src/modules/${d.name}/migrations.ts`, import.meta.url), 'utf8'));
    const src = srcs.join('\n');
    const imported = [...src.matchAll(/from '(?:\.\.\/)+db\/migrations\/([^']+)'/g)].map((m) => m[1]).sort();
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

  it('a booted database costs a new isolate two round trips, and the demo is set up once per version and day', async () => {
    const files = await readMigrations();
    let trips = 0;
    const counted: Db = {
      ...w.db,
      query: (sql, params) => { trips++; return w.db.query(sql, params); },
      exec: (sql) => { trips++; return w.db.exec(sql); },
      transaction: (fn) => { trips++; return w.db.transaction(fn); },
    };
    await ensureReady('version-a', counted, files, { demo: true, version: 'a' });
    assert.ok(trips > 3, 'the first boot of a version sets up the demo');
    trips = 0;
    await ensureReady('version-a, another isolate', counted, files, { demo: true, version: 'a' });
    assert.equal(trips, 2, 'one read of the applied migrations, one of the demo mark');
    trips = 0;
    await ensureReady('version-b', counted, files, { demo: true, version: 'b' });
    assert.ok(trips > 3, 'a new version sets up the demo again');
    // With a background runner, a refresh of an existing demo does not hold the request: it is handed over instead.
    const handed: Array<(db: Db) => Promise<void>> = [];
    trips = 0;
    await ensureReady('version-c', counted, files, { demo: true, version: 'c', background: (work) => handed.push(work) });
    assert.equal(trips, 2);
    assert.equal(handed.length, 1);
    await handed[0](counted);
    trips = 0;
    await ensureReady('version-c, another isolate', counted, files, { demo: true, version: 'c', background: (work) => handed.push(work) });
    assert.equal(trips, 2);
    assert.equal(handed.length, 1, 'the refresh marked version c as set up');
    trips = 0;
    assert.deepEqual(await applyMigrations(counted, files), []);
    assert.equal(trips, 1);
    // A file the database has not seen misses the fast path and is applied.
    const extra = { name: '9999_boot_probe.sql', sql: 'create table boot_probe (id int);' };
    assert.deepEqual(await applyMigrations(w.db, [...files, extra]), [extra.name]);
    await w.db.exec('drop table boot_probe');
    await w.db.query('delete from schema_migration where name = $1', [extra.name]);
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

describe('Demo Co is rich enough to show every module', () => {
  it('adds departments and invented people once, keeps the three sign-in people, and gives everyone an assistant', async () => {
    const { DEMO_TEAMS } = await import('../src/db/demo.ts');
    await Promise.all([ensureDemoTenant(w.db), ensureDemoTenant(w.db)]);
    await ensureDemoTenant(w.db);
    const [t] = await w.db.query<{ id: string }>('select id from tenant where slug = $1', [DEMO_SLUG]);
    const expected = 3 + DEMO_TEAMS.reduce((n, team) => n + team.people.length, 0);
    assert.ok(expected >= 30);
    assert.equal(await w.count('person', 'tenant_id = $1', [t.id]), expected);
    assert.equal(await w.count('employment', 'tenant_id = $1', [t.id]), expected);
    assert.equal(await w.count('org_unit', 'tenant_id = $1', [t.id]), 1 + DEMO_TEAMS.length);
    assert.equal(await w.count('agent', 'tenant_id = $1', [t.id]), expected);
    assert.equal(await w.count('leave_ledger', "tenant_id = $1 and entry_type = 'grant'", [t.id]), expected);
    for (const e of ['avery', 'morgan', 'emery']) assert.equal(await w.count('person', 'work_email = $1', [`${e}@${DEMO_SLUG}.example`]), 1);
    // Every team but the top one has a manager, and Apps and Platform sit under Engineering.
    assert.equal(await w.count('org_unit', 'tenant_id = $1 and parent_id is not null and manager_person_id is null', [t.id]), 0);
    assert.equal(await w.count('org_unit', `tenant_id = $1 and name in ('Apps', 'Platform') and parent_id = (select id from org_unit where tenant_id = $1 and name = 'Engineering')`, [t.id]), 2);
  });
});

describe('architecture page', () => {
  it('is public, lists every module surface, and is linked from the home page', async () => {
    const { modules } = await import('../src/modules/index.ts');
    const res = await app.request('/architecture');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const html = await res.text();
    for (const m of modules) assert.ok(html.includes(`/mcp/${m.id}`), `${m.id} missing`);
    assert.ok(!/<script/i.test(html));
    assert.ok((await (await app.request('/')).text()).includes('href="/architecture"'));
  });
});
