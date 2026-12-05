// Hiring lane: the onboarding journey. A hire opens the journey's steps as dated tasks for HR, the manager and the new
// joiner; undoing the hire cancels them; HR admins shape the journey with commands that can be undone.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { UK_OFFBOARDING, UK_ONBOARDING } from '../src/modules/hiring/uk.ts';
import { ensureDemoOrg } from '../src/db/demo.ts';
import { seedTenant } from '../src/db/seed.ts';
import { registry } from '../src/registry.ts';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

type Task = { id: string; title: string; due_date: string; kind: string; status?: string };
const tasksOf = async (who: 'admin' | 'manager' | 'employee') =>
  ((await w.run(await w.as(w.a, who), { command: 'task.mine' })).data as { tasks: Task[] }).tasks.filter((t) => t.kind === 'onboarding.step');

let n = 0;
async function hire(start: string) {
  n += 1;
  const admin = await w.as(w.a, 'admin');
  const r = await w.run(admin, {
    command: 'employment.hire', dry_run: false,
    input: { display_name: `Newt Joiner ${n}`, work_email: `newt${n}@alpha.example`, org_unit_id: w.a.units.team, title: 'Engineer', start_date: start },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const [p] = await w.db.query<{ id: string }>('select person_id as id from employment where id = (select subject_id from event_log where id = $1)', [r.event_id]);
  return { event_id: r.event_id!, person_id: p.id };
}

describe('onboarding journey', () => {
  it('starts empty, and only an HR admin may set it up', async () => {
    const show = await w.run(await w.as(w.a, 'employee'), { command: 'journey.show' });
    assert.equal((show.data as { journey: unknown }).journey, null);
    const no = await w.run(await w.as(w.a, 'employee'), { command: 'journey.create', dry_run: false, input: {} });
    assert.equal(no.error?.code, 'FORBIDDEN');
    const preview = await w.run(await w.as(w.a, 'admin'), { command: 'journey.create', input: {} });
    assert.equal(preview.mode, 'dry_run');
    assert.match(preview.summary!, /12 steps; HR steps go to Avery Admin/);
    const r = await w.run(await w.as(w.a, 'admin'), { command: 'journey.create', dry_run: false, input: {} });
    assert.equal(r.ok, true, JSON.stringify(r));
    const again = await w.run(await w.as(w.a, 'admin'), { command: 'journey.create', dry_run: false, input: {} });
    assert.equal(again.error?.code, 'CONFLICT');
    const steps = ((await w.run(await w.as(w.a, 'employee'), { command: 'journey.show' })).data as { steps: unknown[] }).steps;
    assert.equal(steps.length, UK_ONBOARDING.length);
    // Another organisation sees none of it.
    assert.equal(((await w.run(await w.as(w.b, 'admin'), { command: 'journey.show' })).data as { journey: unknown }).journey, null);
  });

  it('a hire opens each step as a dated task for HR, the manager and the new joiner', async () => {
    const { person_id } = await hire('2027-03-01');
    const hr = await tasksOf('admin');
    const mgr = await tasksOf('manager');
    assert.equal(hr.length, UK_ONBOARDING.filter((s) => s.assignee === 'hr').length);
    assert.equal(mgr.length, UK_ONBOARDING.filter((s) => s.assignee === 'manager').length);
    const rtw = hr.find((t) => t.title.startsWith('Check their right to work'));
    assert.equal(rtw?.due_date, '2027-02-22', 'right to work is checked a week before the start');
    assert.match(rtw!.title, /for Newt Joiner 1$/);
    assert.equal(mgr.find((t) => t.title.startsWith('Hold the end-of-probation review'))?.due_date, '2027-05-30');
    const [{ joiner }] = await w.db.query<{ joiner: number }>(
      `select count(*)::int as joiner from task where assignee_person_id = $1 and kind = 'onboarding.step'`, [person_id]);
    assert.equal(joiner, UK_ONBOARDING.filter((s) => s.assignee === 'new_joiner').length);
    const [booking] = await w.db.query<{ action: { command: string } }>(
      `select action from task where assignee_person_id = $1 and title like 'Book any time off%'`, [person_id]);
    assert.equal(booking.action.command, 'leave.request');
    // Every step's action names a real command, so an assistant can preview it in one step.
    for (const st of UK_ONBOARDING) if (st.action) assert.ok(registry.has(st.action.command), st.action.command);
    // Emery, on the same team, sees none of it.
    assert.equal((await tasksOf('employee')).length, 0);
  });

  it('progress shows HR every step and the manager only theirs', async () => {
    const [{ id }] = await w.db.query<{ id: string }>(`select id from person where display_name = 'Newt Joiner 1'`);
    const all = await w.run(await w.as(w.a, 'admin'), { command: 'journey.progress', input: { person_id: id } });
    assert.match(all.summary!, /0 of 12 onboarding steps done/);
    const mgr = await w.run(await w.as(w.a, 'manager'), { command: 'journey.progress', input: { person_id: id } });
    assert.equal((mgr.data as { tasks: unknown[] }).tasks.length, 4);
    const task = (await tasksOf('manager'))[0];
    const done = await w.run(await w.as(w.a, 'manager'), { command: 'task.close', dry_run: false, input: { task_id: task.id } });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.match((await w.run(await w.as(w.a, 'admin'), { command: 'journey.progress', input: { person_id: id } })).summary!, /1 of 12/);
  });

  it('undoing the hire cancels every onboarding task it opened', async () => {
    const before = await w.count('task', `status = 'open' and kind = 'onboarding.step'`);
    const { event_id, person_id } = await hire('2027-04-05');
    assert.equal(await w.count('task', `status = 'open' and kind = 'onboarding.step'`), before + UK_ONBOARDING.length);
    const undo = await w.run(await w.as(w.a, 'admin'), { command: 'core.undo', dry_run: false, input: { event_id } });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    assert.equal(await w.count('task', `status = 'open' and kind = 'onboarding.step'`), before);
    assert.equal(await w.count('task', `about_person_id = $1 and status = 'cancelled'`, [person_id]), UK_ONBOARDING.length);
  });

  it('HR admins add and remove steps; hires from then on follow the new journey; each change can be undone', async () => {
    const admin = await w.as(w.a, 'admin');
    const add = await w.run(admin, {
      command: 'journey.add_step', dry_run: false,
      input: { title: 'Order their laptop', assignee: 'manager', due_offset_days: -10, position: 1 },
    });
    assert.equal(add.ok, true, JSON.stringify(add));
    const steps = ((await w.run(admin, { command: 'journey.show' })).data as { steps: { id: string; title: string; position: number }[] }).steps;
    assert.equal(steps[0].title, 'Order their laptop');
    assert.deepEqual(steps.map((s) => s.position), steps.map((_, i) => i + 1));
    const pension = steps.find((s) => s.title.startsWith('Assess them for workplace pension'))!;
    const rm = await w.run(admin, { command: 'journey.remove_step', dry_run: false, input: { step_id: pension.id } });
    assert.equal(rm.ok, true, JSON.stringify(rm));

    const { person_id } = await hire('2027-05-03');
    const titles = (await w.db.query<{ title: string }>(`select title from task where about_person_id = $1`, [person_id])).map((t) => t.title);
    assert.ok(titles.some((t) => t.startsWith('Order their laptop')));
    assert.ok(!titles.some((t) => t.startsWith('Assess them for workplace pension')));

    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: rm.event_id } })).ok, true);
    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: add.event_id } })).ok, true);
    assert.equal(((await w.run(admin, { command: 'journey.show' })).data as { steps: unknown[] }).steps.length, UK_ONBOARDING.length);
    // A manager may not change the journey.
    const no = await w.run(await w.as(w.a, 'manager'), { command: 'journey.add_step', dry_run: false, input: { title: 'x', assignee: 'hr', due_offset_days: 0 } });
    assert.equal(no.error?.code, 'FORBIDDEN');
  });

  it('a step put back returns to its place, even after steps were added in front of it', async () => {
    const admin = await w.as(w.a, 'admin');
    type Step = { id: string; title: string; position: number };
    const show = async () => ((await w.run(admin, { command: 'journey.show' })).data as { steps: Step[] }).steps;
    const before = await show();
    const rm = await w.run(admin, { command: 'journey.remove_step', dry_run: false, input: { step_id: before[9].id } });
    assert.equal(rm.ok, true, JSON.stringify(rm));
    const add = await w.run(admin, { command: 'journey.add_step', dry_run: false, input: { title: 'Order their laptop', assignee: 'manager', due_offset_days: -10, position: 1 } });
    assert.equal(add.ok, true, JSON.stringify(add));
    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: rm.event_id } })).ok, true);
    const after = await show();
    assert.deepEqual(after.map((x) => x.title), ['Order their laptop', ...before.map((x) => x.title)]);
    assert.deepEqual(after.map((x) => x.position), after.map((_, i) => i + 1));
    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: add.event_id } })).ok, true);
  });

  it('HR steps go to the HR contact, and to another HR admin if the contact is no longer HR', async () => {
    const admin = await w.as(w.a, 'admin');
    const no = await w.run(admin, { command: 'journey.set_hr_contact', dry_run: false, input: { person_id: w.a.people.manager } });
    assert.equal(no.error?.code, 'NOT_HR');
    const [harper] = await w.db.query<{ id: string }>(
      `insert into person (tenant_id, display_name, work_email, roles) values ($1, 'Harper Hr', 'harper@alpha.example', '{employee,hr_admin}') returning id`,
      [w.a.tenant_id]);
    await w.db.query(`insert into employment (tenant_id, person_id, org_unit_id, title, start_date) values ($1, $2, $3, 'HR Partner', '2025-01-06')`,
      [w.a.tenant_id, harper.id, w.a.units.company]);
    const set = await w.run(admin, { command: 'journey.set_hr_contact', dry_run: false, input: { person_id: harper.id } });
    assert.equal(set.ok, true, JSON.stringify(set));
    const first = await hire('2027-07-05');
    assert.equal(await w.count('task', `about_person_id = $1 and assignee_person_id = $2`, [first.person_id, harper.id]), UK_ONBOARDING.filter((s) => s.assignee === 'hr').length);
    await w.db.query(`update person set roles = '{employee}' where id = $1`, [harper.id]);
    const second = await hire('2027-07-12');
    const [rtw] = await w.db.query<{ assignee_person_id: string; detail: string }>(
      `select assignee_person_id, detail from task where about_person_id = $1 and title like 'Check their right to work%'`, [second.person_id]);
    assert.equal(rtw.assignee_person_id, w.a.people.admin);
    assert.match(rtw.detail, /not a current HR admin/);
    // Undo hands the HR steps back to Avery.
    const undo = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: set.event_id } });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    assert.match((await w.run(admin, { command: 'journey.show' })).summary!, /HR steps go to Avery Admin/);
  });

  it('a hire entered a few days late opens nothing overdue; someone who started long ago gets no journey', async () => {
    const day = (n: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const late = await hire(day(-3));
    assert.equal(await w.count('task', 'about_person_id = $1', [late.person_id]), UK_ONBOARDING.length);
    assert.equal(await w.count('task', `about_person_id = $1 and due_date < $2::date`, [late.person_id, day(0)]), 0);
    const long = await hire('2019-01-07');
    assert.equal(await w.count('task', 'about_person_id = $1', [long.person_id]), 0);
  });

  it('undoing the set-up retires the journey, and hires after that get no onboarding tasks', async () => {
    const admin = await w.as(w.a, 'admin');
    const [ev] = await w.db.query<{ id: string }>(`select id from event_log where event_type = 'journey.created'`);
    const undo = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: ev.id } });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    const { person_id } = await hire('2027-06-07');
    assert.equal(await w.count('task', 'about_person_id = $1', [person_id]), 0);
  });

  it('Demo Co gets the UK journey with Avery as HR contact, once', async () => {
    const d = await seedTenant(w.db, 'Gamma Demo', 'gamma');
    await ensureDemoOrg(w.db, 'gamma', '2026-12-05');
    await ensureDemoOrg(w.db, 'gamma', '2026-12-05');
    const show = await w.run(await w.as(d, 'employee'), { command: 'journey.show' });
    assert.match(show.summary!, /12 steps; HR steps go to Avery Admin/);
    assert.equal(await w.count('journey_template', 'tenant_id = $1', [d.tenant_id]), 2);
    assert.match((await w.run(await w.as(d, 'employee'), { command: 'journey.show', input: { kind: 'offboarding' } })).summary!, /UK offboarding/);
  });
});

describe('offboarding journey', () => {
  const day = (n: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

  it('refuses steps for a new joiner, and sets up the UK default', async () => {
    const admin = await w.as(w.b, 'admin');
    const bad = await w.run(admin, { command: 'journey.create', input: { kind: 'offboarding', steps: [{ title: 'Welcome them', assignee: 'new_joiner', due_offset_days: 0 }] } });
    assert.equal(bad.error?.code, 'INVALID_INPUT');
    const r = await w.run(admin, { command: 'journey.create', dry_run: false, input: { kind: 'offboarding' } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match((await w.run(admin, { command: 'journey.show', input: { kind: 'offboarding' } })).summary!, new RegExp(`"UK offboarding": ${UK_OFFBOARDING.length} steps`));
    const wrong = await w.run(admin, { command: 'journey.add_step', input: { kind: 'onboarding', title: 'x', assignee: 'leaver', due_offset_days: 0 } });
    assert.equal(wrong.error?.code, 'INVALID_INPUT');
  });

  it('an ended employment opens dated tasks for HR, the manager and the leaver; undo cancels them', async () => {
    const admin = await w.as(w.b, 'admin');
    const last = day(40);
    const end = await w.run(admin, {
      command: 'employment.end', dry_run: false,
      input: { person_id: w.b.people.employee, reason: 'resignation', last_day: last },
    });
    assert.equal(end.ok, true, JSON.stringify(end));
    assert.ok(end.reactions?.includes('hiring.offboard_on_end'), JSON.stringify(end.reactions));
    const tasks = await w.db.query<{ assignee_person_id: string; title: string; due_date: string }>(
      `select assignee_person_id, title, due_date::text from task where source_event_id = $1`, [end.event_id]);
    assert.equal(tasks.length, UK_OFFBOARDING.length);
    const count = (who: string) => tasks.filter((t) => t.assignee_person_id === who).length;
    assert.equal(count(w.b.people.admin), UK_OFFBOARDING.filter((s) => s.assignee === 'hr').length);
    assert.equal(count(w.b.people.manager), UK_OFFBOARDING.filter((s) => s.assignee === 'manager').length);
    assert.equal(count(w.b.people.employee), UK_OFFBOARDING.filter((s) => s.assignee === 'leaver').length);
    const p45 = tasks.find((t) => t.title.startsWith('Give them their P45'))!;
    assert.match(p45.title, /for Emery Employee$/);
    const after = new Date(`${last}T00:00:00Z`); after.setUTCDate(after.getUTCDate() + 7);
    assert.equal(p45.due_date, after.toISOString().slice(0, 10));
    const prog = await w.run(admin, { command: 'journey.progress', input: { kind: 'offboarding', person_id: w.b.people.employee } });
    assert.match(prog.summary!, new RegExp(`0 of ${UK_OFFBOARDING.length} offboarding steps done`));

    const undo = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: end.event_id } });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    assert.equal(await w.count('task', `source_event_id = $1 and status = 'cancelled'`, [end.event_id]), UK_OFFBOARDING.length);
  });

  it('a leaver recorded late gets only the HR steps; their own steps are skipped once they have gone', async () => {
    const admin = await w.as(w.b, 'admin');
    const end = await w.run(admin, {
      command: 'employment.end', dry_run: false,
      input: { person_id: w.b.people.employee, reason: 'resignation', last_day: day(-45), notice_given_on: day(-60) },
    });
    assert.equal(end.ok, true, JSON.stringify(end));
    const tasks = await w.db.query<{ assignee_person_id: string }>(`select assignee_person_id from task where source_event_id = $1`, [end.event_id]);
    assert.equal(tasks.length, UK_OFFBOARDING.filter((s) => s.assignee === 'hr').length);
    assert.ok(tasks.every((t) => t.assignee_person_id === w.b.people.admin));
  });
});
