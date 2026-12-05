// People lane: ending employment, with UK statutory minimum notice, who sees the reason, the event and undo.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { service, statutoryNoticeWeeks } from '../src/modules/people/leaving.ts';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

const today = new Date().toISOString().slice(0, 10);
const plus = (n: number) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const minusYears = (n: number) => `${Number(today.slice(0, 4)) - n}${today.slice(4)}`;

/** Hires someone who started the given number of years ago, and returns their person id. */
async function veteran(name: string, years: number): Promise<string> {
  const admin = await w.as(w.a, 'admin');
  const r = await w.run(admin, { command: 'employment.hire', dry_run: false, input: { display_name: name, work_email: `${name.split(' ')[0].toLowerCase()}@alpha.example`, org_unit_id: w.a.units.team, title: 'Engineer', start_date: minusYears(years) } });
  assert.equal(r.mode, 'applied', JSON.stringify(r));
  return (await w.db.query<{ subject_person_id: string }>('select subject_person_id from event_log where id = $1', [r.event_id]))[0].subject_person_id;
}

describe('UK statutory minimum notice', () => {
  it('counts complete years and the first month', () => {
    assert.deepEqual(service('2020-03-10', '2026-03-09'), { years: 5, month: true });
    assert.deepEqual(service('2020-03-10', '2026-03-10'), { years: 6, month: true });
    assert.deepEqual(service('2026-11-20', '2026-12-05'), { years: 0, month: false });
  });
  it('one week from the employee; from the employer one week, then a week a year from two years, up to 12', () => {
    const s = (years: number) => ({ years, month: true });
    assert.equal(statutoryNoticeWeeks('employee', s(10)), 1);
    assert.equal(statutoryNoticeWeeks('employer', s(0)), 1);
    assert.equal(statutoryNoticeWeeks('employer', s(1)), 1);
    assert.equal(statutoryNoticeWeeks('employer', s(2)), 2);
    assert.equal(statutoryNoticeWeeks('employer', s(7)), 7);
    assert.equal(statutoryNoticeWeeks('employer', s(20)), 12);
    assert.equal(statutoryNoticeWeeks('employer', { years: 0, month: false }), 0);
    assert.equal(statutoryNoticeWeeks(null, s(5)), 0);
  });
});

describe('employment.end', () => {
  it('previews by default; short employer notice is shown with a warning, not refused', async () => {
    const pid = await veteran('Vic Veteran', 6);
    const r = await w.run(await w.as(w.a, 'admin'), { command: 'employment.end', input: { person_id: pid, reason: 'redundancy', last_day: plus(14) } });
    assert.equal(r.mode, 'dry_run', JSON.stringify(r));
    assert.equal(r.explanation!.decision, 'Allowed, notice short');
    assert.ok(r.warnings!.some((x) => /28 days short/.test(x)), JSON.stringify(r.warnings));
    assert.ok(r.warnings!.some((x) => /statutory redundancy pay/.test(x)));
    assert.equal(await w.count('employment_end'), 0);
  });

  it('applies: sets the leaving date, keeps the reason out of the event, and Time sees the end date', async () => {
    const pid = await veteran('Rae Resigner', 3);
    const admin = await w.as(w.a, 'admin');
    const r = await w.run(admin, { command: 'employment.end', dry_run: false, input: { person_id: pid, reason: 'resignation', last_day: plus(28), note: 'Moving abroad' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    assert.equal(r.explanation!.decision, 'Allowed');
    const [e] = await w.db.query<{ end_date: string }>('select end_date::text from employment where person_id = $1', [pid]);
    assert.equal(e.end_date, plus(28));
    const [ev] = await w.db.query<{ event_type: string; payload: Record<string, unknown> }>('select event_type, payload from event_log where id = $1', [r.event_id]);
    assert.equal(ev.event_type, 'employment.ended');
    assert.deepEqual(ev.payload, { last_day: plus(28) });
    const again = await w.run(admin, { command: 'employment.end', input: { person_id: pid, reason: 'resignation', last_day: plus(30) } });
    assert.equal(again.error?.code, 'ALREADY_ENDING');
  });

  it('refuses a last day before notice, notice in the future, and someone with no current job', async () => {
    const admin = await w.as(w.a, 'admin');
    const pid = await veteran('Fay Future', 1);
    assert.equal((await w.run(admin, { command: 'employment.end', input: { person_id: pid, reason: 'resignation', last_day: plus(-3) } })).error?.code, 'INVALID');
    assert.equal((await w.run(admin, { command: 'employment.end', input: { person_id: pid, reason: 'resignation', notice_given_on: plus(2), last_day: plus(30) } })).error?.code, 'INVALID');
    assert.equal((await w.run(admin, { command: 'employment.end', input: { person_id: w.b.people.employee, reason: 'resignation', last_day: plus(30) } })).error?.code, 'NOT_FOUND');
  });

  it('is HR only; an agent may preview but not submit', async () => {
    const pid = await veteran('Gus Guarded', 2);
    const mgr = await w.run(await w.as(w.a, 'manager'), { command: 'employment.end', input: { person_id: pid, reason: 'dismissal', last_day: plus(30) } });
    assert.equal(mgr.error?.code, 'FORBIDDEN');
    const agent = await w.run(await w.as(w.a, 'agent'), { command: 'employment.end', dry_run: false, input: { person_id: w.a.people.employee, reason: 'resignation', last_day: plus(30) } });
    assert.equal(agent.ok, false);
  });

  it('the leaver sees their own reason; their manager sees the date but not the reason', async () => {
    const admin = await w.as(w.a, 'admin');
    const r = await w.run(admin, { command: 'employment.end', dry_run: false, input: { person_id: w.a.people.employee, reason: 'resignation', last_day: plus(10) } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const asWho = (person_id: string) => w.db.transaction(async (q) => {
      await q.query('set local role app_user');
      await q.query(`select set_config('app.claims', $1, true)`, [JSON.stringify({ tenant_id: w.a.tenant_id, person_id, roles: ['employee'] })]);
      return {
        reasons: (await q.query<{ reason: string }>('select reason from employment_end where person_id = $1', [w.a.people.employee])).map((x) => x.reason),
        end: (await q.query<{ end_date: string }>('select end_date::text from employment where person_id = $1', [w.a.people.employee]))[0].end_date,
      };
    });
    assert.deepEqual(await asWho(w.a.people.employee), { reasons: ['resignation'], end: plus(10) });
    assert.deepEqual(await asWho(w.a.people.manager), { reasons: [], end: plus(10) });

    const u = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    const [e] = await w.db.query<{ end_date: string | null }>('select end_date from employment where person_id = $1', [w.a.people.employee]);
    assert.equal(e.end_date, null);
    assert.equal(await w.count('employment_end', 'person_id = $1 and undone_at is null', [w.a.people.employee]), 0);
    // After undo, they can leave again on a new date.
    const again = await w.run(admin, { command: 'employment.end', input: { person_id: w.a.people.employee, reason: 'resignation', last_day: plus(20) } });
    assert.equal(again.mode, 'dry_run', JSON.stringify(again));
  });

  it('gross misconduct needs no notice; under a month of service needs none either', async () => {
    const admin = await w.as(w.a, 'admin');
    const pid = await veteran('Mo Misconduct', 4);
    const r = await w.run(admin, { command: 'employment.end', input: { person_id: pid, reason: 'gross_misconduct', last_day: today } });
    assert.equal(r.explanation!.decision, 'Allowed', JSON.stringify(r));
    assert.ok(r.warnings!.some((x) => /unfair dismissal/.test(x)));
  });
});
