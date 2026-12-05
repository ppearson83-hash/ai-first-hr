// Time and absence (UK first): leave counted on the days people work, bank holidays, and the statutory minimum.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ukStatutoryDays } from '../src/modules/time/calendar.ts';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

// Easter 2027 in England and Wales: Good Friday 26 March, Easter Monday 29 March.
const EASTER = { plan_code: 'PTO', start_date: '2027-03-22', end_date: '2027-03-29' };

describe('holiday calendars', () => {
  it('only an HR admin may add a calendar; the preview lists what it adds', async () => {
    const no = await w.run(await w.as(w.a, 'employee'), { command: 'holiday.use_calendar', input: { region: 'england_and_wales' } });
    assert.equal(no.error?.code, 'FORBIDDEN');
    const r = await w.run(await w.as(w.a, 'admin'), { command: 'holiday.use_calendar', input: { region: 'england_and_wales' } });
    assert.equal(r.mode, 'dry_run', JSON.stringify(r));
    assert.match(r.summary!, /16 holidays, as the default calendar/);
    assert.equal(await w.count('holiday'), 0);
  });

  it('without a calendar a request counts Monday to Friday; with one, bank holidays are not counted', async () => {
    const emp = await w.as(w.a, 'employee');
    const plain = await w.run(emp, { command: 'leave.request', input: EASTER });
    assert.match(plain.summary!, /\(6 working days\)/, plain.summary);
    const load = await w.run(await w.as(w.a, 'admin'), { command: 'holiday.use_calendar', dry_run: false, input: { region: 'england_and_wales' } });
    assert.equal(load.mode, 'applied', JSON.stringify(load));
    const r = await w.run(emp, { command: 'leave.request', input: EASTER });
    assert.match(r.summary!, /\(4 working days, 2 holidays not counted\): approved now by rule/, r.summary);
    assert.match(r.warnings!.join(' '), /2027-03-26 Good Friday; 2027-03-29 Easter Monday/);
    const counted = r.explanation!.checks.find((c) => c.name.startsWith('Only your working days'));
    assert.match(counted!.detail, /Bank holidays, England and Wales/);
    assert.equal(await w.count('holiday', 'tenant_id = $1', [w.b.tenant_id]), 0, 'the other organisation is untouched');
  });

  it('a request made only of holidays is refused with the reason', async () => {
    const r = await w.run(await w.as(w.a, 'employee'), { command: 'leave.request', input: { plan_code: 'PTO', start_date: '2027-12-27', end_date: '2027-12-28' } });
    assert.equal(r.error?.code, 'NO_WORKING_DAYS');
    assert.match(r.error!.message, /Christmas Day \(substitute day\)/);
  });

  it('running it again adds nothing; holiday.add adds a company day and undo removes it', async () => {
    const admin = await w.as(w.a, 'admin');
    assert.equal((await w.run(admin, { command: 'holiday.use_calendar', input: { region: 'england_and_wales' } })).error?.code, 'NOTHING_TO_DO');
    const add = await w.run(admin, { command: 'holiday.add', dry_run: false, input: { date: '2027-03-25', name: 'Company day' } });
    assert.equal(add.mode, 'applied', JSON.stringify(add));
    const r = await w.run(await w.as(w.a, 'employee'), { command: 'leave.request', input: EASTER });
    assert.match(r.summary!, /\(3 working days, 3 holidays not counted\)/, r.summary);
    const dupe = await w.run(admin, { command: 'holiday.add', input: { date: '2027-03-25', name: 'Again' } });
    assert.equal(dupe.error?.code, 'CONFLICT');
    const u = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: add.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal(await w.count('holiday', "tenant_id = $1 and name = 'Company day'", [w.a.tenant_id]), 0);
  });

  it('anyone can list the year\'s holidays on their calendar', async () => {
    const r = await w.run(await w.as(w.a, 'employee'), { command: 'holiday.list', input: { year: 2027 } });
    assert.equal(r.ok, true, JSON.stringify(r));
    const data = r.data as { holidays: { date: string; weekday: string; name: string }[] };
    assert.equal(data.holidays.length, 8);
    assert.deepEqual(data.holidays[1], { date: '2027-03-26', weekday: 'fri', name: 'Good Friday' });
    const none = await w.run(await w.as(w.b, 'employee'), { command: 'holiday.list', input: {} });
    assert.equal(none.error?.code, 'NOT_FOUND');
  });

  it('undo of loading a calendar removes it, unless something uses it', async () => {
    const admin = await w.as(w.b, 'admin');
    const load = await w.run(admin, { command: 'holiday.use_calendar', dry_run: false, input: { region: 'england_and_wales' } });
    assert.equal(load.mode, 'applied');
    assert.equal(await w.count('holiday', 'tenant_id = $1', [w.b.tenant_id]), 16);
    const u = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: load.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal(await w.count('holiday', 'tenant_id = $1', [w.b.tenant_id]), 0);
    assert.equal(await w.count('holiday_calendar', 'tenant_id = $1', [w.b.tenant_id]), 0);
  });
});

describe('working patterns', () => {
  it('a three-day week counts only those days; undo puts back Monday to Friday', async () => {
    const admin = await w.as(w.a, 'admin');
    const emp = await w.as(w.a, 'employee');
    const week = { plan_code: 'PTO', start_date: '2027-04-05', end_date: '2027-04-09' };
    assert.match((await w.run(emp, { command: 'leave.request', input: week })).summary!, /\(5 working days\)/);
    const no = await w.run(emp, { command: 'work_pattern.set', input: { person_id: w.a.people.employee, weekdays: ['mon'] } });
    assert.equal(no.error?.code, 'FORBIDDEN');
    const set = await w.run(admin, { command: 'work_pattern.set', dry_run: false, input: { person_id: w.a.people.employee, weekdays: ['wed', 'mon', 'tue'] } });
    assert.equal(set.mode, 'applied', JSON.stringify(set));
    assert.match(set.summary!, /works mon, tue, wed \(3 days a week\)/);
    assert.match((await w.run(emp, { command: 'leave.request', input: week })).summary!, /\(3 working days\)/);
    const thu = await w.run(emp, { command: 'leave.request', input: { plan_code: 'PTO', start_date: '2027-04-08', end_date: '2027-04-08' } });
    assert.equal(thu.error?.code, 'NO_WORKING_DAYS');
    assert.match(thu.error!.message, /mon, tue, wed/);
    const u = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: set.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.match((await w.run(emp, { command: 'leave.request', input: week })).summary!, /\(5 working days\)/);
  });
});

describe('UK statutory holiday', () => {
  it('5.6 weeks of the days worked, at most 28, pro rata rounded up to a half day', () => {
    assert.deepEqual(ukStatutoryDays(5), { full: 28, due: 28 });
    assert.deepEqual(ukStatutoryDays(6), { full: 28, due: 28 });
    assert.deepEqual(ukStatutoryDays(3), { full: 16.8, due: 16.8 });
    assert.deepEqual(ukStatutoryDays(5, 0.5), { full: 28, due: 14 });
    assert.deepEqual(ukStatutoryDays(3, 0.25), { full: 16.8, due: 4.5 });
  });

  it('checks granted days plus bank holidays against the minimum, and shows the working', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'leave.entitlement', input: { year: 2026 } });
    assert.equal(r.ok, true, JSON.stringify(r));
    const d = r.data as { statutory_due: number; granted: number; holidays_on_working_days: number; meets_minimum: boolean };
    assert.equal(d.statutory_due, 28);
    assert.equal(d.granted, 25);
    assert.equal(d.holidays_on_working_days, 7, 'New Year\'s Day 2026 was before the job started');
    assert.equal(d.meets_minimum, true);
    assert.equal(r.explanation!.decision, 'Meets the statutory minimum');
  });

  it('flags a year with nothing granted, and only HR admins see other people', async () => {
    const r = await w.run(await w.as(w.b, 'employee'), { command: 'leave.entitlement', input: { year: 2027 } });
    assert.equal((r.data as { meets_minimum: boolean }).meets_minimum, false);
    assert.match(r.warnings!.join(' '), /Below the UK statutory minimum by 28 days/);
    const other = await w.run(await w.as(w.b, 'employee'), { command: 'leave.entitlement', input: { person_id: w.b.people.manager } });
    assert.equal(other.error?.code, 'FORBIDDEN');
    const hr = await w.run(await w.as(w.b, 'admin'), { command: 'leave.entitlement', input: { person_id: w.b.people.manager, year: 2026 } });
    assert.equal(hr.ok, true, JSON.stringify(hr));
  });
});
