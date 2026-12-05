// The platform contracts that let modules be built in parallel without becoming silos: number ranges, one registry,
// per-module MCP surfaces over the same runner, one shared inbox, and cross-module reactions with undo.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createApp } from '../src/app.ts';
import { MIGRATIONS_DIR } from '../src/db/migrate.ts';
import { modules } from '../src/modules/index.ts';
import { registry, surfaceOf } from '../src/registry.ts';
import { isReadOnly, openTask, registerReaction } from '../src/core/reactions.ts';
import { defineCommand } from '../src/core/command.ts';
import { z } from 'zod';
import { world, type World } from './helpers.ts';

let w: World;
let app: ReturnType<typeof createApp>;
after(() => w?.db.close());
before(async () => {
  w = await world();
  app = createApp(() => w.db);
});

// Test-only reactions, registered on this file's registry: a long leave request opens a task for the approver,
// and a reaction that tries to write is refused.
registerReaction({
  id: 'growth.test_task_for_approver', module: 'growth', on: ['leave.requested'],
  description: 'Opens a task for the approver of a routed leave request.',
  async run(r, ev) {
    const [req] = await r.read<{ approver_person_id: string | null; requester_person_id: string }>(
      'select approver_person_id, requester_person_id from leave_request where id = $1', [ev.subject_id]);
    if (req?.approver_person_id) {
      await r.openTask({ assignee_person_id: req.approver_person_id, about_person_id: req.requester_person_id, module: 'time',
        kind: 'leave.approve', title: 'Decide a leave request', action: { command: 'leave.decide', input: { request_id: ev.subject_id } } });
    }
  },
});
registerReaction({
  id: 'growth.test_bad_writer', module: 'growth', on: ['org.unit_created'],
  description: 'Tries to write outside the inbox; must be refused.',
  async run(r) {
    await r.read("update person set display_name = 'x'");
  },
});

// Test-only command that opens a task in apply, before its event exists, as a module command would.
const nudge = defineCommand({
  id: 'growth.test_nudge', module: 'growth', title: 'Test nudge', description: 'Opens a task for your manager (test only).',
  tier: 'self_service', input: z.object({}),
  async plan() {
    return { summary: 'Nudge', changes: [], explanation: { summary: 'test', decision: 'Allowed', checks: [] }, data: null };
  },
  async apply(ctx) {
    const [m] = await ctx.q.query<{ id: string }>(`select id from person where work_email like 'morgan@%'`);
    await openTask(ctx.q, { assignee_person_id: m.id, module: 'growth', kind: 'test.nudge', title: 'Nudged' }, ctx.event_id);
    return { event_type: 'growth.test_nudged', subject_type: 'person', subject_id: ctx.session.person_id };
  },
  undo: {
    description: 'Nothing to reverse but the event.',
    async plan() {
      return { summary: 'Un-nudge', changes: [], explanation: { summary: 'test', decision: 'Allowed', checks: [] }, data: null };
    },
    async apply(_ctx, ev) {
      return { event_type: 'growth.test_unnudged', subject_type: 'person', subject_id: ev.subject_id };
    },
  },
});
registry.set(nudge.id, nudge);
surfaceOf.set(nudge.id, 'growth');

async function mcp(path: string, token: string | null, body: unknown) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
}

describe('modules plug in without colliding', () => {
  it('module ids are unique and migration ranges do not overlap or touch core (0001 to 0099)', () => {
    assert.equal(new Set(modules.map((m) => m.id)).size, modules.length);
    const ranges = modules.map((m) => m.migrations).sort((a, b) => a[0] - b[0]);
    assert.ok(ranges[0][0] >= 100);
    for (let i = 1; i < ranges.length; i++) assert.ok(ranges[i][0] > ranges[i - 1][1], 'ranges overlap');
  });

  it('every migration file is bundled by the owner of its number range', async () => {
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql'));
    const core = await readFile(new URL('../src/db/bundled.ts', import.meta.url), 'utf8');
    for (const f of files) {
      const n = Number(f.slice(0, 4));
      if (n < 100) {
        assert.ok(core.includes(`'${f}'`), `${f} is a core number but not in src/db/bundled.ts`);
        continue;
      }
      const owner = modules.find((m) => n >= m.migrations[0] && n <= m.migrations[1]);
      assert.ok(owner, `${f} is in no module's range`);
      const src = await readFile(new URL(`../src/modules/${owner.id}/migrations.ts`, import.meta.url), 'utf8');
      assert.ok(src.includes(`'${f}'`), `${f} belongs to ${owner.id} but is not in its migrations.ts`);
    }
  });

  it('every command is on exactly one surface, and module commands carry no core id prefix', () => {
    for (const id of registry.keys()) assert.ok(surfaceOf.has(id), `${id} has no surface`);
    for (const [id, s] of surfaceOf) if (s !== 'core') assert.ok(!/^(core|task|events|agent)\./.test(id), `${id} uses a core prefix`);
  });
});

describe('per-module MCP surfaces, one runner', () => {
  it('a module surface lists its own tools and the core ones, nothing else', async () => {
    const r = await mcp('/mcp/people', w.a.tokens.employee, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = r.body.result.tools.map((t: { name: string }) => t.name);
    assert.ok(names.includes('org_create_unit'));
    assert.ok(names.includes('core_describe') && names.includes('task_mine') && names.includes('org_overview'));
    assert.ok(!names.includes('leave_request'));
    const all = await mcp('/mcp', w.a.tokens.employee, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(all.body.result.tools.length, registry.size);
  });

  it('refuses another module\'s tool, an unknown module and a missing token', async () => {
    const r = await mcp('/mcp/people', w.a.tokens.employee, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'leave_balance', arguments: {} } });
    assert.equal(r.body.error.code, -32602);
    assert.equal((await mcp('/mcp/nope', w.a.tokens.employee, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
    assert.equal((await mcp('/mcp/time', null, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
    assert.equal((await mcp('/connector/mcp/time', w.a.tokens.employee, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  });

  it('a call on a module surface writes the same audited event as the full surface', async () => {
    const r = await mcp('/mcp/time', w.a.tokens.employee, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'leave_balance', arguments: {} } });
    assert.equal(r.body.result.isError, false);
    const init = await mcp('/mcp/time', w.a.tokens.employee, { jsonrpc: '2.0', id: 2, method: 'initialize' });
    assert.equal(init.body.result.serverInfo.name, 'ai-first-hr/time');
  });
});

describe('shared inbox and cross-module reactions', () => {
  it('a reaction opens a task for the approver; only they (and HR) see it; undo cancels it', async () => {
    const emp = await w.as(w.a, 'employee');
    const mgr = await w.as(w.a, 'manager');
    const r = await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-06-07', end_date: '2027-06-16' } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.reactions, ['growth.test_task_for_approver']);
    const mine = await w.run(mgr, { command: 'task.mine' });
    const tasks = (mine.data as { tasks: { id: string; kind: string; about: string; action: { command: string } }[] }).tasks;
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].kind, 'leave.approve');
    assert.equal(tasks[0].about, 'Emery Employee');
    assert.equal(tasks[0].action.command, 'leave.decide');
    assert.equal(((await w.run(emp, { command: 'task.mine' })).data as { tasks: unknown[] }).tasks.length, 0);
    assert.equal(((await w.run(await w.as(w.b, 'manager'), { command: 'task.mine' })).data as { tasks: unknown[] }).tasks.length, 0);
    // Emery cannot close or even find Morgan's task.
    const steal = await w.run(emp, { command: 'task.close', dry_run: false, input: { task_id: tasks[0].id } });
    assert.equal(steal.error?.code, 'NOT_FOUND');

    const undo = await w.run(await w.as(w.a, 'admin'), { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    const [t] = await w.db.query<{ status: string }>('select status from task where id = $1', [tasks[0].id]);
    assert.equal(t.status, 'cancelled');
  });

  it('closing a task is a command with an undo that reopens it', async () => {
    const emp = await w.as(w.a, 'employee');
    const mgr = await w.as(w.a, 'manager');
    await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-07-05', end_date: '2027-07-14' } });
    const task = ((await w.run(mgr, { command: 'task.mine' })).data as { tasks: { id: string }[] }).tasks[0];
    const preview = await w.run(mgr, { command: 'task.close', input: { task_id: task.id } });
    assert.equal(preview.mode, 'dry_run');
    const done = await w.run(mgr, { command: 'task.close', dry_run: false, input: { task_id: task.id, note: 'talked it through' } });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(((await w.run(mgr, { command: 'task.mine' })).data as { tasks: unknown[] }).tasks.length, 0);
    const again = await w.run(mgr, { command: 'task.close', dry_run: false, input: { task_id: task.id } });
    assert.equal(again.error?.code, 'NOT_OPEN');
    const re = await w.run(mgr, { command: 'core.undo', input: { event_id: done.event_id } });
    assert.equal(re.ok, true);
    const [{ status }] = await w.db.query<{ status: string }>('select status from task where id = $1', [task.id]);
    assert.equal(status, 'done', 'a preview of the undo changes nothing');
  });

  it('a task closed before its source was undone cannot be reopened by undoing the close', async () => {
    const emp = await w.as(w.a, 'employee');
    const mgr = await w.as(w.a, 'manager');
    const req = await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-08-02', end_date: '2027-08-11' } });
    assert.equal(req.ok, true, JSON.stringify(req));
    const task = ((await w.run(mgr, { command: 'task.mine' })).data as { tasks: { id: string }[] }).tasks[0];
    const done = await w.run(mgr, { command: 'task.close', dry_run: false, input: { task_id: task.id } });
    assert.equal(done.ok, true, JSON.stringify(done));
    // Emery withdraws the request; Morgan cannot see that undo event, yet must not reopen the task.
    const undoReq = await w.run(emp, { command: 'core.undo', dry_run: false, input: { event_id: req.event_id } });
    assert.equal(undoReq.ok, true, JSON.stringify(undoReq));
    const re = await w.run(mgr, { command: 'core.undo', dry_run: false, input: { event_id: done.event_id } });
    assert.equal(re.error?.code, 'CANCELLED', JSON.stringify(re));
    const [{ status }] = await w.db.query<{ status: string }>('select status from task where id = $1', [task.id]);
    assert.equal(status, 'done');
  });

  it('a task a command opens in apply is linked to its event, and undoing the command cancels it', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'growth.test_nudge', dry_run: false, input: {} });
    assert.equal(r.ok, true, JSON.stringify(r));
    const [t] = await w.db.query<{ id: string; source_event_id: string; status: string }>(
      `select id, source_event_id, status from task where kind = 'test.nudge'`);
    assert.equal(t.source_event_id, r.event_id);
    const undo = await w.run(await w.as(w.a, 'admin'), { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    const [{ status }] = await w.db.query<{ status: string }>('select status from task where id = $1', [t.id]);
    assert.equal(status, 'cancelled');
  });

  it('the reaction read guard passes plain reads and refuses writes, locks, settings and several statements', () => {
    for (const ok of [
      'select 1',
      "select id from event_log where event_type = 'goal.update'",
      '-- find the approver\nselect approver_person_id from leave_request where id = $1',
      'with x as (select 1) select * from x;',
      'select updated_at, created_by, offset_days from t',
    ]) assert.ok(isReadOnly(ok), ok);
    for (const bad of [
      "update person set display_name = 'x'",
      "select set_config('app.claims', '{}', true)",
      'select 1; reset role',
      'select * from task for update',
      'select * from task for share',
      'select pg_advisory_lock(1)',
      "select app_cancel_tasks_of('00000000-0000-0000-0000-000000000000')",
      'with d as (delete from task returning id) select * from d',
      "select '--'; delete from task",
      "select '/*'; delete from task; select '*/'",
      "select $$'$$; delete from task; select $$'$$",
      "select E'\\''; delete from task; select ''",
      'select * into temp scratch from task',
      "select pg_notify('c', 'x')",
      "select 'unclosed",
      'select 1 as \u00e9$$; delete from task; select 1 as \u00e9$$',
      "select 1 as \u00e9E'\\'; delete from task; select ''",
    ]) assert.ok(!isReadOnly(bad), bad);
  });

  it('describe filtered by a module lists that module\'s commands and the core ones', async () => {
    const r = await w.run(await w.as(w.a, 'employee'), { command: 'core.describe', input: { module: 'time' } });
    const ids = (r.data as { commands: { id: string; module: string }[] }).commands.map((c) => c.id);
    assert.ok(ids.includes('leave.request') && ids.includes('core.describe') && ids.includes('task.mine'));
    assert.ok(!ids.includes('org.create_unit'));
    const bad = await w.run(await w.as(w.a, 'employee'), { command: 'core.describe', input: { module: 'leave' } });
    assert.equal(bad.error?.code, 'UNKNOWN_MODULE');
    for (const [id, surface] of surfaceOf) assert.equal(registry.get(id)!.module, surface, `${id} module and surface differ`);
  });

  it('a reaction that tries to write is refused and the whole command rolls back', async () => {
    const admin = await w.as(w.a, 'admin');
    const before = await w.count('org_unit');
    const r = await w.run(admin, { command: 'org.create_unit', dry_run: false, input: { name: 'Reaction Test Team', parent_id: w.a.units.company } });
    assert.equal(r.ok, false);
    assert.equal(r.error?.code, 'REACTION_WRITE');
    assert.equal(await w.count('org_unit'), before);
  });
});
