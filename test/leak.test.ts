// Tenant isolation, from day one. If this file fails, nothing merges.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withClaims } from '../src/core/db.ts';
import { createApp } from '../src/app.ts';
import { world, MON, type World } from './helpers.ts';

/** Tables the application role cannot touch at all. Adding one here needs a reason in review. */
const NO_APP_ACCESS = new Set(['api_token', 'schema_migration']);

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

async function appTables(): Promise<string[]> {
  const rows = await w.db.query<{ t: string }>(
    `select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
        and (has_table_privilege('app_user', c.oid, 'select') or has_table_privilege('app_user', c.oid, 'insert')
          or has_table_privilege('app_user', c.oid, 'update') or has_table_privilege('app_user', c.oid, 'delete'))
      order by 1`,
  );
  return rows.map((r) => r.t);
}

describe('catalogue: every table is isolated by tenant', () => {
  it('every table is either reachable by the app (and isolated) or explicitly listed as unreachable', async () => {
    const all = await w.db.query<{ t: string }>(`select tablename as t from pg_tables where schemaname = 'public'`);
    const reachable = new Set(await appTables());
    const unknown = all.map((r) => r.t).filter((t) => !reachable.has(t) && !NO_APP_ACCESS.has(t));
    assert.deepEqual(unknown, [], 'a table with no app access must be listed in NO_APP_ACCESS');
    for (const t of NO_APP_ACCESS) assert.ok(!reachable.has(t), `${t} must not be granted to app_user`);
  });

  it('app tables have tenant_id not null, forced RLS and the restrictive tenant policy', async () => {
    const tables = await appTables();
    assert.ok(tables.length >= 13, `expected the core and leave tables, got ${tables.join(', ')}`);
    for (const t of tables) {
      const [c] = await w.db.query<{ rls: boolean; forced: boolean }>(
        `select relrowsecurity as rls, relforcerowsecurity as forced from pg_class where oid = $1::regclass`, [t],
      );
      assert.ok(c.rls && c.forced, `${t}: row-level security must be enabled and forced`);
      const [col] = await w.db.query<{ is_nullable: string }>(
        `select is_nullable from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = 'tenant_id'`, [t],
      );
      assert.equal(col?.is_nullable, 'NO', `${t}: tenant_id must exist and be not null`);
      const [p] = await w.db.query<{ permissive: string; cmd: string; qual: string; with_check: string }>(
        `select permissive, cmd, qual, with_check from pg_policies where schemaname = 'public' and tablename = $1 and policyname = 'tenant_isolation'`, [t],
      );
      assert.ok(p, `${t}: missing policy tenant_isolation`);
      assert.equal(p.permissive, 'RESTRICTIVE', `${t}: tenant_isolation must be restrictive`);
      assert.equal(p.cmd, 'ALL', `${t}: tenant_isolation must cover every command`);
      assert.match(p.qual, /tenant_id = app_tenant_id\(\)/, `${t}: USING must compare tenant_id`);
      assert.match(p.with_check, /tenant_id = app_tenant_id\(\)/, `${t}: WITH CHECK must compare tenant_id`);
    }
  });

  it('the app role cannot bypass RLS and owns nothing', async () => {
    const [r] = await w.db.query<{ rolbypassrls: boolean; rolsuper: boolean }>(`select rolbypassrls, rolsuper from pg_roles where rolname = 'app_user'`);
    assert.equal(r.rolbypassrls, false);
    assert.equal(r.rolsuper, false);
    const [o] = await w.db.query<{ n: number }>(`select count(*)::int as n from pg_class where relowner = (select oid from pg_roles where rolname = 'app_user')`);
    assert.equal(o.n, 0);
  });
});

describe('data: signed in to one tenant, the other is invisible and untouchable', () => {
  it('every table shows no rows from another tenant, for every person and the agent', async () => {
    for (const [mine, theirs] of [[w.a, w.b], [w.b, w.a]] as const) {
      for (const who of ['admin', 'manager', 'employee', 'agent'] as const) {
        const s = await w.as(mine, who);
        const tables = await appTables();
        await withClaims(w.db, s, async (q) => {
          for (const t of tables) {
            const [r] = await q.query<{ n: number }>(`select count(*)::int as n from ${t} where tenant_id <> $1`, [mine.tenant_id]);
            assert.equal(r.n, 0, `${t}: ${who} sees another tenant's rows`);
            const [x] = await q.query<{ n: number }>(`select count(*)::int as n from ${t} where tenant_id = $1`, [theirs.tenant_id]);
            assert.equal(x.n, 0, `${t}: ${who} sees the other tenant by id`);
          }
        });
      }
    }
  });

  it('with no claims, every table is empty', async () => {
    const tables = await appTables();
    await w.db.transaction(async (q) => {
      await q.query('set local role app_user');
      for (const t of tables) {
        const [r] = await q.query<{ n: number }>(`select count(*)::int as n from ${t}`);
        assert.equal(r.n, 0, `${t} leaks rows without claims`);
      }
    });
  });

  it('cannot update or delete another tenant\'s rows, even by id', async () => {
    const s = await w.as(w.a, 'admin');
    for (const t of ['person', 'org_unit', 'employment', 'leave_request', 'agent']) {
      const updatable = (await w.db.query<{ ok: boolean }>(`select has_table_privilege('app_user', $1, 'update') as ok`, [t]))[0].ok;
      if (!updatable) continue;
      const col = t === 'agent' ? 'disabled_reason' : t === 'leave_request' ? 'comment' : t === 'person' ? 'display_name' : t === 'org_unit' ? 'name' : 'title';
      const n = await withClaims(w.db, s, async (q) =>
        (await q.query<{ id: string }>(`update ${t} set ${col} = ${col} where tenant_id = $1 returning id`, [w.b.tenant_id])).length,
      );
      assert.equal(n, 0, `${t}: updated another tenant's rows`);
    }
    const before = await w.count('person', 'tenant_id = $1', [w.b.tenant_id]);
    await assert.rejects(withClaims(w.db, s, (q) => q.query('delete from person where tenant_id = $1', [w.b.tenant_id])), /permission denied/);
    assert.equal(await w.count('person', 'tenant_id = $1', [w.b.tenant_id]), before);
  });

  it('cannot insert into another tenant, or point at its rows', async () => {
    const s = await w.as(w.a, 'admin');
    await assert.rejects(
      withClaims(w.db, s, (q) => q.query(`insert into person (tenant_id, display_name, work_email) values ($1, 'X', 'x@x.example')`, [w.b.tenant_id])),
      /row-level security/,
    );
    await assert.rejects(
      withClaims(w.db, s, (q) => q.query(`insert into employment (person_id, org_unit_id, title, start_date) values ($1, $2, 'X', '2027-01-01')`, [w.a.people.employee, w.b.units.team])),
      /foreign key|violates/,
    );
    // event_log: the server overwrites tenant_id from the claims, so the row lands in the caller's own tenant.
    const eventsB = await w.count('event_log', 'tenant_id = $1', [w.b.tenant_id]);
    const [ev] = await withClaims(w.db, s, (q) => q.query<{ tenant_id: string }>(
      `insert into event_log (tenant_id, event_type, subject_type, subject_id, command, explanation) values ($1, 'test.probe', 'x', $2, 'x', '{}') returning tenant_id`,
      [w.b.tenant_id, w.b.units.team]));
    assert.equal(ev.tenant_id, w.a.tenant_id);
    assert.equal(await w.count('event_log', 'tenant_id = $1', [w.b.tenant_id]), eventsB);
  });

  it('the server sets tenant and actor on events, whatever the caller sends', async () => {
    const s = await w.as(w.a, 'admin');
    const ev = await withClaims(w.db, s, async (q) =>
      (await q.query<{ tenant_id: string; actor_person_id: string }>(
        `insert into event_log (event_type, subject_type, subject_id, command, explanation, actor_person_id)
         values ('test.probe', 'person', $1, 'test', '{}', $2) returning tenant_id, actor_person_id`,
        [w.a.people.admin, w.a.people.employee],
      ))[0],
    );
    assert.equal(ev.tenant_id, w.a.tenant_id);
    assert.equal(ev.actor_person_id, w.a.people.admin);
  });
});

describe('commands and MCP: another tenant\'s ids are not found', () => {
  it('every command given the other tenant\'s ids refuses and changes nothing there', async () => {
    // Give tenant B some history to aim at.
    const bEmp = await w.as(w.b, 'employee');
    const req = await w.run(bEmp, { command: 'leave.request', input: { plan_code: 'PTO', start_date: MON, end_date: '2027-03-10' }, dry_run: false });
    assert.ok(req.ok, JSON.stringify(req));
    const bRequestId = (await w.db.query<{ id: string }>('select id from leave_request where tenant_id = $1', [w.b.tenant_id]))[0].id;
    const eventsB = await w.count('event_log', 'tenant_id = $1', [w.b.tenant_id]);
    const rowsB = await w.count('leave_request', 'tenant_id = $1', [w.b.tenant_id]);

    const attempts: [string, 'admin' | 'manager' | 'employee' | 'agent', Record<string, unknown>][] = [
      ['org.create_unit', 'admin', { name: 'Intruders', parent_id: w.b.units.company }],
      ['org.create_unit', 'admin', { name: 'Intruders', manager_person_id: w.b.people.manager }],
      ['employment.hire', 'admin', { display_name: 'X', work_email: 'x@alpha.example', org_unit_id: w.b.units.team, title: 'X', start_date: MON }],
      ['leave.decide', 'manager', { request_id: bRequestId, decision: 'approve' }],
      ['leave.decide', 'admin', { request_id: bRequestId, decision: 'decline' }],
      ['leave.balance', 'admin', { person_id: w.b.people.employee }],
      ['core.undo', 'admin', { event_id: req.event_id }],
      ['core.explain', 'admin', { event_id: req.event_id }],
      ['agent.set_kill_switch', 'admin', { agent_id: w.b.agent_id, off: true, reason: 'probe' }],
      ['leave.request', 'employee', { plan_code: 'PTO', start_date: MON, end_date: MON, employment_id: w.b.employments.employee }],
    ];
    for (const [command, who, input] of attempts) {
      for (const dry_run of [true, false]) {
        const r = await w.run(await w.as(w.a, who), { command, input, dry_run });
        assert.equal(r.ok, false, `${command} as ${who} reached tenant B: ${JSON.stringify(r)}`);
        assert.ok(['NOT_FOUND', 'FORBIDDEN'].includes(r.error!.code), `${command}: ${r.error!.code}`);
      }
    }
    assert.equal(await w.count('event_log', 'tenant_id = $1', [w.b.tenant_id]), eventsB);
    assert.equal(await w.count('leave_request', 'tenant_id = $1', [w.b.tenant_id]), rowsB);
    const [agentB] = await w.db.query<{ disabled_at: string | null }>('select disabled_at from agent where id = $1', [w.b.agent_id]);
    assert.equal(agentB.disabled_at, null);
  });

  it('the event feed over MCP shows only the caller\'s tenant', async () => {
    const app = createApp(() => w.db);
    const call = async (token: string, body: unknown) =>
      (await app.request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<{ result: { structuredContent: { data: { events: { id: string }[] } } } }>;
    const feed = await call(w.a.tokens.admin, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'events_feed', arguments: { limit: 200 } } });
    const ids = feed.result.structuredContent.data.events.map((e) => e.id);
    const foreign = await w.db.query('select 1 from event_log where id = any($1) and tenant_id <> $2', [ids, w.a.tenant_id]);
    assert.equal(foreign.length, 0);
  });

  it('a token from one tenant cannot be stretched to another', async () => {
    const app = createApp(() => w.db);
    const res = await app.request('/api/commands/leave.balance', {
      method: 'POST', headers: { authorization: `Bearer ${w.a.tokens.employee}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { person_id: w.b.people.employee, tenant_id: w.b.tenant_id } }),
    });
    const body = (await res.json()) as { ok: boolean; error: { code: string } };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'FORBIDDEN');
  });
});
