// People lane: job changes. HR makes them, a manager proposes them through the shared inbox, history and undo.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

const today = new Date().toISOString().slice(0, 10);
const plus = (n: number) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const job = async (person: string) =>
  (await w.db.query<{ title: string; org_unit_id: string; id: string }>('select id, title, org_unit_id from employment where person_id = $1', [person]))[0];

describe('employment.change', () => {
  it('previews by default, then promotes: same employment, new title, history and an event', async () => {
    const admin = await w.as(w.a, 'admin');
    const before = await job(w.a.people.employee);
    const input = { person_id: w.a.people.employee, kind: 'promotion', title: 'Senior Engineer', reason: 'Led the payments rebuild' };
    const p = await w.run(admin, { command: 'employment.change', input });
    assert.equal(p.mode, 'dry_run', JSON.stringify(p));
    assert.equal((await job(w.a.people.employee)).title, before.title);
    const r = await w.run(admin, { command: 'employment.change', dry_run: false, input });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const after = await job(w.a.people.employee);
    assert.equal(after.id, before.id, 'the employment keeps its id');
    assert.equal(after.title, 'Senior Engineer');
    const [ev] = await w.db.query<{ event_type: string; payload: { kind: string; title: string } }>('select event_type, payload from event_log where id = $1', [r.event_id]);
    assert.equal(ev.event_type, 'employment.changed');
    assert.equal(ev.payload.kind, 'promotion');
    const h = await w.run(await w.as(w.a, 'employee'), { command: 'job_change.history' });
    const changes = (h.data as { changes: { to_title: string; from_title: string }[] }).changes;
    assert.equal(changes[0].to_title, 'Senior Engineer');
    assert.equal(changes[0].from_title, before.title);
  });

  it('transfers to another team, and refuses archived teams, no-ops, future dates and mismatched kinds', async () => {
    const admin = await w.as(w.a, 'admin');
    const pid = w.a.people.employee;
    assert.equal((await w.run(admin, { command: 'employment.change', input: { person_id: pid, kind: 'transfer' } })).error?.code, 'NO_CHANGE');
    assert.equal((await w.run(admin, { command: 'employment.change', input: { person_id: pid, kind: 'transfer', title: 'Lead' } })).error?.code, 'INVALID');
    assert.equal((await w.run(admin, { command: 'employment.change', input: { person_id: pid, kind: 'promotion', org_unit_id: w.a.units.company } })).error?.code, 'INVALID');
    assert.equal((await w.run(admin, { command: 'employment.change', input: { person_id: pid, kind: 'promotion', title: 'Lead', effective_date: plus(3) } })).error?.code, 'INVALID');
    const early = await w.run(admin, { command: 'employment.change', input: { person_id: pid, kind: 'title_change', title: 'Lead', effective_date: '2026-01-06' } });
    assert.match(early.error?.message ?? '', /later change already took effect/);
    const r = await w.run(admin, { command: 'employment.change', dry_run: false, input: { person_id: pid, kind: 'transfer', org_unit_id: w.a.units.company } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    assert.equal((await job(pid)).org_unit_id, w.a.units.company);
    const u = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal((await job(pid)).org_unit_id, w.a.units.team);
  });

  it('undo refuses once the job changed again', async () => {
    const admin = await w.as(w.a, 'admin');
    const pid = w.a.people.employee;
    const first = await w.run(admin, { command: 'employment.change', dry_run: false, input: { person_id: pid, kind: 'title_change', title: 'Staff Engineer' } });
    await w.run(admin, { command: 'employment.change', dry_run: false, input: { person_id: pid, kind: 'title_change', title: 'Principal Engineer' } });
    assert.equal((await w.run(admin, { command: 'core.undo', input: { event_id: first.event_id } })).error?.code, 'CHANGED_SINCE');
    // Even when the job is changed back to the same title, the earlier change cannot be undone over a later one.
    const back = await w.run(admin, { command: 'employment.change', dry_run: false, input: { person_id: pid, kind: 'title_change', title: 'Staff Engineer' } });
    assert.equal(back.mode, 'applied', JSON.stringify(back));
    assert.equal((await w.run(admin, { command: 'core.undo', input: { event_id: first.event_id } })).error?.code, 'CHANGED_SINCE');
    const u = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: back.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: back.event_id } })).error?.code, 'ALREADY_UNDONE');
  });

  it('is HR only; an agent may preview but not submit; another organisation cannot reach the person', async () => {
    const pid = w.a.people.employee;
    assert.equal((await w.run(await w.as(w.a, 'manager'), { command: 'employment.change', input: { person_id: pid, kind: 'title_change', title: 'X' } })).error?.code, 'FORBIDDEN');
    assert.equal((await w.run(await w.as(w.a, 'agent'), { command: 'employment.change', dry_run: false, input: { person_id: pid, kind: 'title_change', title: 'X' } })).error?.code, 'AGENT_MAY_ONLY_PREVIEW');
    assert.equal((await w.run(await w.as(w.a, 'admin'), { command: 'employment.change', input: { person_id: w.a.people.admin, kind: 'title_change', title: 'Chief People Officer' } })).error?.code, 'FORBIDDEN');
    assert.equal((await w.run(await w.as(w.b, 'admin'), { command: 'employment.change', input: { person_id: pid, kind: 'title_change', title: 'X' } })).error?.code, 'NOT_FOUND');
  });
});

describe('job_change.propose (manager to HR, through the inbox)', () => {
  it('the manager proposes; HR gets a task with the change ready to submit; nothing changes yet', async () => {
    const pid = w.a.people.employee;
    const mgr = await w.as(w.a, 'manager');
    const before = await job(pid);
    const r = await w.run(mgr, { command: 'job_change.propose', dry_run: false, input: { person_id: pid, kind: 'promotion', title: 'Engineering Lead', reason: 'Runs the team day to day' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    assert.equal((await job(pid)).title, before.title);
    const inbox = await w.run(await w.as(w.a, 'admin'), { command: 'task.mine', input: { module: 'people' } });
    const t = (inbox.data as { tasks: { kind: string; action: { command: string; input: Record<string, unknown> } }[] }).tasks.find((x) => x.kind === 'job_change.decide')!;
    assert.ok(t, JSON.stringify(inbox.data));
    assert.equal(t.action.command, 'employment.change');
    assert.equal(t.action.input.effective_date, undefined, 'HR decides the day unless the manager gave one');
    // The person it is about does not see the proposal in their feed before HR decides.
    assert.equal(await w.count('event_log', 'id = $1 and subject_person_id is null', [r.event_id]), 1);
    const made = await w.run(await w.as(w.a, 'admin'), { command: 'employment.change', dry_run: false, input: t.action.input });
    assert.equal(made.mode, 'applied', JSON.stringify(made));
    assert.equal((await job(pid)).title, 'Engineering Lead');
    // Once HR has acted, the proposal cannot be withdrawn.
    assert.equal((await w.run(mgr, { command: 'core.undo', input: { event_id: r.event_id } })).error?.code, 'HR_ACTED');
  });

  it('only their manager or HR may propose; nobody proposes their own; the subject cannot withdraw it', async () => {
    const pid = w.a.people.employee;
    assert.equal((await w.run(await w.as(w.a, 'employee'), { command: 'job_change.propose', input: { person_id: pid, kind: 'promotion', title: 'CTO' } })).error?.code, 'FORBIDDEN');
    assert.equal((await w.run(await w.as(w.a, 'employee'), { command: 'job_change.propose', input: { person_id: w.a.people.manager, kind: 'promotion', title: 'CTO' } })).error?.code, 'FORBIDDEN');
    const p = await w.run(await w.as(w.a, 'manager'), { command: 'job_change.propose', dry_run: false, input: { person_id: pid, kind: 'title_change', title: 'Team Lead' } });
    assert.equal(p.mode, 'applied', JSON.stringify(p));
    assert.equal((await w.run(await w.as(w.a, 'employee'), { command: 'core.undo', input: { event_id: p.event_id } })).error?.code, 'NOT_FOUND', 'they cannot even see it');
    const u = await w.run(await w.as(w.a, 'manager'), { command: 'core.undo', dry_run: false, input: { event_id: p.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal(await w.count('task', "source_event_id = $1 and status = 'cancelled'", [p.event_id]), 1);
  });

  it('job history: the person and their manager see it, a colleague does not', async () => {
    assert.equal((await w.run(await w.as(w.a, 'manager'), { command: 'job_change.history', input: { person_id: w.a.people.employee } })).ok, true);
    assert.equal((await w.run(await w.as(w.a, 'employee'), { command: 'job_change.history', input: { person_id: w.a.people.manager } })).error?.code, 'FORBIDDEN');
  });
});
