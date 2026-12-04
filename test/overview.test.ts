// org.overview (the tour Claude calls first) and the public Demo Co page.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { SEED_PEOPLE } from '../src/db/seed.ts';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

const tour = async (who: 'admin' | 'manager' | 'employee' | 'agent') => {
  const r = await w.run(await w.as(w.a, who), { command: 'org.overview' });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.data as any;
};

describe('org.overview', () => {
  it('shows the employee their place, plans, rule, balance and things to try, and nothing from another organisation', async () => {
    const d = await tour('employee');
    assert.equal(d.organisation, 'Alpha Demo');
    assert.equal(d.you.name, SEED_PEOPLE.employee.name);
    assert.equal(d.you.team, 'Engineering');
    assert.equal(d.you.acting_through, 'yourself');
    assert.deepEqual(d.your_balance, { PTO: 25 });
    assert.equal(d.leave_plans[0].code, 'PTO');
    assert.equal(d.rules[0].id, 'LEAVE-AUTO');
    assert.ok(d.rules[0].approves_when.length > 0);
    const everyone = d.teams.flatMap((t: any) => t.people.map((p: any) => p.name)).sort();
    assert.deepEqual(everyone, Object.values(SEED_PEOPLE).map((p) => p.name).sort());
    assert.equal(d.teams.find((t: any) => t.name === 'Engineering').manager, SEED_PEOPLE.manager.name);
    assert.deepEqual(d.waiting_for_you, []);
    assert.ok(!d.try_asking.some((t: string) => /hiring/i.test(t)), 'no admin suggestions for an employee');
  });

  it("puts a request the rule did not approve in the employee's list and the manager's queue, not in someone else's", async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-06-07', end_date: '2027-06-16' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const e = await tour('employee');
    assert.equal(e.your_requests[0].status, 'pending');
    assert.equal(e.your_requests[0].approver, SEED_PEOPLE.manager.name);
    assert.equal(e.your_requests[0].days, 8);
    const m = await tour('manager');
    assert.equal(m.waiting_for_you.length, 1);
    assert.equal(m.waiting_for_you[0].requester, SEED_PEOPLE.employee.name);
    assert.deepEqual(m.you.manages_teams, ['Engineering']);
    assert.ok(m.try_asking.some((t: string) => /waiting for me/.test(t)));
    const a = await tour('admin');
    assert.deepEqual(a.waiting_for_you, [], 'the admin is not the approver');
    assert.deepEqual(a.your_requests, [], "an HR admin's tour shows only their own requests");
    assert.deepEqual(a.your_balance, { PTO: 25 }, "an HR admin's tour shows only their own balance");
    assert.ok(a.try_asking.some((t: string) => /hiring/i.test(t)));
    const other = (await w.run(await w.as(w.b, 'manager'), { command: 'org.overview' })).data as any;
    assert.deepEqual(other.waiting_for_you, []);
    assert.equal(other.organisation, 'Beta Demo');
  });

  it('does not promise a manager to someone with nobody above them', async () => {
    const a = await tour('admin');
    assert.equal(a.approver, null);
    assert.ok(!a.try_asking.some((t: string) => /who has to approve|my manager/.test(t)));
    assert.ok(a.try_asking.some((t: string) => /Nobody is above me/.test(t)));
    const r = await w.run(await w.as(w.a, 'admin'), { command: 'leave.request', input: { plan_code: 'PTO', start_date: '2027-07-05', end_date: '2027-07-16' } });
    assert.equal(r.ok, false);
    assert.equal(r.error!.code, 'NO_OTHER_APPROVER');
    assert.equal((await tour('employee')).approver, SEED_PEOPLE.manager.name);
  });

  it('tells an assistant agent what it may and may not do', async () => {
    const d = await tour('agent');
    assert.match(d.you.acting_through, /assistant agent/);
    assert.ok(d.try_asking.some((t: string) => /stay with a person/.test(t)));
  });
});

describe('Demo Co page', () => {
  it('is served at the root with every seeded person, the connector address and a strict policy', async () => {
    const app = createApp(() => w.db);
    const res = await app.request('https://hr.example/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const html = await res.text();
    for (const p of Object.values(SEED_PEOPLE)) assert.ok(html.includes(p.name) && html.includes(p.title), p.name);
    assert.ok(html.includes('https://hr.example/connector/mcp'));
    assert.ok(!/<script/i.test(html));
  });
});
