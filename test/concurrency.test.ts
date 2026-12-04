// Concurrent submits. Meaningful on real Postgres (TEST_DATABASE_URL); on PGlite the same calls run one at a time.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

const balance = async (person: string) =>
  Number((await w.db.query<{ d: string }>('select coalesce(sum(days),0) as d from leave_ledger where person_id = $1', [person]))[0].d);

describe('concurrent calls', () => {
  it('an agent cannot overshoot its daily limit', async () => {
    await w.db.query('update agent set daily_limit = 2 where id = $1', [w.a.agent_id]);
    const agent = await w.as(w.a, 'agent');
    const rs = await Promise.all(Array.from({ length: 12 }, () => w.run(agent, { command: 'leave.balance' })));
    assert.equal(rs.filter((r) => r.ok).length, 2);
    await w.db.query('update agent set daily_limit = 1000 where id = $1', [w.a.agent_id]);
  });

  it('rule approvals cannot overdraw the balance', async () => {
    const emp = await w.as(w.a, 'employee');
    const mondays = ['2027-03-01', '2027-03-08', '2027-03-15', '2027-03-22', '2027-03-29', '2027-04-05', '2027-04-12', '2027-04-19'];
    const fri = (m: string) => { const d = new Date(`${m}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 4); return d.toISOString().slice(0, 10); };
    await Promise.all(mondays.map((m) => w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: m, end_date: fri(m) } })));
    assert.ok((await balance(w.a.people.employee)) >= 0, 'balance went negative');
  });

  it('the same dates requested at once are accepted once', async () => {
    const emp = await w.as(w.b, 'employee');
    const rs = await Promise.all([1, 2, 3].map(() => w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-06-01', end_date: '2027-06-01' } })));
    assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs.map((r) => r.error?.code)));
  });

  it('a request approved three times at once is deducted once', async () => {
    const emp = await w.as(w.b, 'employee');
    const r = await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-09-06', end_date: '2027-09-17' } });
    const id = (await w.db.query<{ subject_id: string }>('select subject_id from event_log where id = $1', [r.event_id]))[0].subject_id;
    const before = await balance(w.b.people.employee);
    const mgr = await w.as(w.b, 'manager');
    await Promise.all([1, 2, 3].map(() => w.run(mgr, { command: 'leave.decide', dry_run: false, input: { request_id: id, decision: 'approve' } })));
    assert.equal(await balance(w.b.people.employee), before - 10);
  });

  it('cancelling while the manager approves never loses days', async () => {
    const emp = await w.as(w.b, 'employee');
    const r = await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-10-04', end_date: '2027-10-15' } });
    const id = (await w.db.query<{ subject_id: string }>('select subject_id from event_log where id = $1', [r.event_id]))[0].subject_id;
    const before = await balance(w.b.people.employee);
    const mgr = await w.as(w.b, 'manager');
    await Promise.all([
      w.run(mgr, { command: 'leave.decide', dry_run: false, input: { request_id: id, decision: 'approve' } }),
      w.run(emp, { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } }),
    ]);
    const [{ status }] = await w.db.query<{ status: string }>('select status from leave_request where id = $1', [id]);
    assert.equal(await balance(w.b.people.employee), status === 'approved' ? before - 10 : before, `status ${status}`);
  });
});
