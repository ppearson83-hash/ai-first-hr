// Hiring lane: offers. An offer is made, the candidate's answer is recorded, an acceptance gives an HR admin a hire
// task filled in from the offer, and the hire opens onboarding.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadSession } from '../src/core/runner.ts';
import { livingWageOn } from '../src/modules/hiring/offer.ts';
import { world, type World } from './helpers.ts';

let w: World;
let recruiter: string;
after(() => w?.db.close());
before(async () => {
  w = await world();
  const [r] = await w.db.query<{ id: string }>(
    `insert into person (tenant_id, display_name, work_email, roles) values ($1, 'Riley Recruiter', 'riley@alpha.example', '{employee,recruiter}') returning id`,
    [w.a.tenant_id]);
  recruiter = r.id;
  await w.db.query(`insert into employment (tenant_id, person_id, org_unit_id, title, start_date) values ($1, $2, $3, 'Talent Partner', '2024-01-08')`,
    [w.a.tenant_id, recruiter, w.a.units.company]);
});

const recruiterSession = () => loadSession(w.db, { tenant_id: w.a.tenant_id, person_id: recruiter, agent_id: null });

const day = (n: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const offer = (over: Record<string, unknown> = {}) => ({
  candidate_name: 'Casey Candidate', candidate_email: 'casey@candidate.example', org_unit_id: w.a.units.team,
  title: 'Engineer', start_date: day(90), annual_salary: 52000, ...over,
});

describe('job offers', () => {
  it('knows the UK National Living Wage by date', () => {
    assert.equal(livingWageOn('2026-03-31'), 12.21);
    assert.equal(livingWageOn('2026-04-01'), 12.71);
    assert.equal(livingWageOn('2020-01-01'), null);
  });

  it('only HR admins and recruiters see and make offers; low pay gets a warning', async () => {
    const emp = await w.as(w.a, 'employee');
    assert.equal((await w.run(emp, { command: 'offer.list' })).error?.code, 'FORBIDDEN');
    assert.equal((await w.run(emp, { command: 'offer.make', input: offer() })).error?.code, 'FORBIDDEN');
    const admin = await w.as(w.a, 'admin');
    const low = await w.run(admin, { command: 'offer.make', input: offer({ annual_salary: 20000 }) });
    assert.equal(low.mode, 'dry_run');
    assert.match(low.warnings!.join(' '), /below the National Living Wage of £12\.71/);
    const past = await w.run(admin, { command: 'offer.make', input: offer({ start_date: '2020-01-06' }) });
    assert.equal(past.error?.code, 'INVALID_INPUT');
    const fine = await w.run(admin, { command: 'offer.make', input: offer() });
    assert.equal(fine.warnings!.length, 0, JSON.stringify(fine));
    assert.match(fine.summary!, /£52,000 a year/);
  });

  it('an accepted offer gives the HR admin who made it a hire task, and the hire opens onboarding', async () => {
    const admin = await w.as(w.a, 'admin');
    assert.equal((await w.run(admin, { command: 'journey.create', dry_run: false, input: {} })).ok, true);
    const made = await w.run(admin, { command: 'offer.make', dry_run: false, input: offer() });
    assert.equal(made.ok, true, JSON.stringify(made));
    const dupe = await w.run(admin, { command: 'offer.make', input: offer() });
    assert.equal(dupe.error?.code, 'CONFLICT');
    const [{ id }] = await w.db.query<{ id: string }>(`select subject_id as id from event_log where id = $1`, [made.event_id]);

    // The recruiter records the answer; the hire task goes to Avery, who made the offer.
    const yes = await w.run(await recruiterSession(), { command: 'offer.record_answer', dry_run: false, input: { offer_id: id, answer: 'accepted' } });
    assert.equal(yes.ok, true, JSON.stringify(yes));
    assert.deepEqual(yes.reactions, ['hiring.hire_on_accept']);
    const tasks = ((await w.run(admin, { command: 'task.mine' })).data as { tasks: { kind: string; title: string; action: { command: string; input: Record<string, unknown> } }[] }).tasks;
    const hireTask = tasks.find((t) => t.kind === 'offer.hire')!;
    assert.equal(hireTask.title, 'Hire Casey Candidate as Engineer in Engineering');
    assert.equal(hireTask.action.command, 'employment.hire');

    const hired = await w.run(admin, {
      command: 'employment.hire', dry_run: false, input: { ...hireTask.action.input, work_email: 'casey@alpha.example' },
    });
    assert.equal(hired.ok, true, JSON.stringify(hired));
    assert.deepEqual(hired.reactions, ['hiring.onboard_on_hire']);
    const [{ n }] = await w.db.query<{ n: number }>(
      `select count(*)::int as n from task t join person p on p.id = t.about_person_id where p.work_email = 'casey@alpha.example'`);
    assert.ok(n > 10);
  });

  it('undoing an acceptance reopens the offer and cancels the hire task; a decline opens nothing', async () => {
    const admin = await w.as(w.a, 'admin');
    const made = await w.run(admin, { command: 'offer.make', dry_run: false, input: offer({ candidate_email: 'dana@candidate.example', candidate_name: 'Dana Doubt' }) });
    const [{ id }] = await w.db.query<{ id: string }>(`select subject_id as id from event_log where id = $1`, [made.event_id]);
    const yes = await w.run(admin, { command: 'offer.record_answer', dry_run: false, input: { offer_id: id, answer: 'accepted' } });
    assert.equal(yes.ok, true, JSON.stringify(yes));
    const undo = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: yes.event_id } });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    assert.equal(await w.count('task', `title like 'Hire Dana Doubt%' and status = 'cancelled'`), 1);
    const no = await w.run(admin, { command: 'offer.record_answer', dry_run: false, input: { offer_id: id, answer: 'declined', note: 'took another job' } });
    assert.equal(no.ok, true, JSON.stringify(no));
    assert.equal(no.reactions, undefined);
    const list = (await w.run(admin, { command: 'offer.list', input: { status: 'declined' } })).data as { offers: { candidate_name: string; response_note: string }[] };
    assert.deepEqual(list.offers.map((o) => [o.candidate_name, o.response_note]), [['Dana Doubt', 'took another job']]);
  });

  it('an unanswered offer can be withdrawn with a reason, and the withdrawal undone', async () => {
    const admin = await w.as(w.a, 'admin');
    const made = await w.run(admin, { command: 'offer.make', dry_run: false, input: offer({ candidate_email: 'eli@candidate.example', candidate_name: 'Eli Early' }) });
    const [{ id }] = await w.db.query<{ id: string }>(`select subject_id as id from event_log where id = $1`, [made.event_id]);
    const wd = await w.run(admin, { command: 'offer.withdraw', dry_run: false, input: { offer_id: id, reason: 'role paused' } });
    assert.equal(wd.ok, true, JSON.stringify(wd));
    assert.equal((await w.run(admin, { command: 'offer.record_answer', input: { offer_id: id, answer: 'accepted' } })).error?.code, 'NOT_OPEN');
    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: wd.event_id } })).ok, true);
    // Undo of the offer itself withdraws it again.
    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: made.event_id } })).ok, true);
    const [{ status }] = await w.db.query<{ status: string }>('select status from offer where id = $1', [id]);
    assert.equal(status, 'withdrawn');
    // Another organisation sees no offers.
    assert.equal(((await w.run(await w.as(w.b, 'admin'), { command: 'offer.list', input: { status: 'all' } })).data as { offers: unknown[] }).offers.length, 0);
  });

  it('a short-notice offer defaults its answer date to the day before the start', async () => {
    const admin = await w.as(w.a, 'admin');
    const r = await w.run(admin, { command: 'offer.make', input: offer({ candidate_email: 'fay@candidate.example', start_date: day(3) }) });
    assert.equal(r.mode, 'dry_run', JSON.stringify(r));
    assert.match(r.summary!, new RegExp(`answer by ${day(2)}`));
  });

  it('reopening an offer is refused while the candidate has another open offer, and once HR acted on the acceptance', async () => {
    const admin = await w.as(w.a, 'admin');
    const first = await w.run(admin, { command: 'offer.make', dry_run: false, input: offer({ candidate_email: 'gil@candidate.example', candidate_name: 'Gil Gap' }) });
    const [{ id: a }] = await w.db.query<{ id: string }>(`select subject_id as id from event_log where id = $1`, [first.event_id]);
    const wd = await w.run(admin, { command: 'offer.withdraw', dry_run: false, input: { offer_id: a, reason: 'pay band changed' } });
    const second = await w.run(admin, { command: 'offer.make', dry_run: false, input: offer({ candidate_email: 'GIL@candidate.example', candidate_name: 'Gil Gap', annual_salary: 56000 }) });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: wd.event_id } })).error?.code, 'CONFLICT');

    const [{ id: b }] = await w.db.query<{ id: string }>(`select subject_id as id from event_log where id = $1`, [second.event_id]);
    const yes = await w.run(admin, { command: 'offer.record_answer', dry_run: false, input: { offer_id: b, answer: 'accepted' } });
    const [task] = await w.db.query<{ id: string }>(`select id from task where source_event_id = $1`, [yes.event_id]);
    assert.equal((await w.run(admin, { command: 'task.close', dry_run: false, input: { task_id: task.id } })).ok, true);
    assert.equal((await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: yes.event_id } })).error?.code, 'HIRE_STARTED');
  });
});
