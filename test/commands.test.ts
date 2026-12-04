// The spec for commands: dry run, events with explanations, rules as data, idempotency and undo.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../src/registry.ts';
import { world, MON, FRI, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

const balanceOf = async (person: string) =>
  Number((await w.db.query<{ d: string }>('select coalesce(sum(days),0) as d from leave_ledger where person_id = $1', [person]))[0].d);

describe('every command that changes data', () => {
  it('has a description, described fields, an apply and an undo', () => {
    for (const c of registry.values()) {
      assert.ok(c.description.length > 40, `${c.id}: describe it in a sentence or two`);
      if (c.tier !== 'query') assert.ok(c.apply && c.undo, `${c.id}: needs apply and undo`);
    }
  });
});

describe('dry run is the default and writes nothing', () => {
  it('previews a hire with an explanation and leaves the database unchanged', async () => {
    const admin = await w.as(w.a, 'admin');
    const before = await w.count('event_log');
    const people = await w.count('person');
    const r = await w.run(admin, { command: 'employment.hire', input: { display_name: 'Riley New', work_email: 'riley@alpha.example', org_unit_id: w.a.units.team, title: 'Engineer', start_date: MON } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'dry_run');
    assert.match(r.summary!, /Hire Riley New as Engineer/);
    assert.ok(r.explanation!.checks.length >= 3);
    assert.equal(await w.count('event_log'), before);
    assert.equal(await w.count('person'), people);
  });
});

describe('employment.hire', () => {
  it('applies: one event with its explanation, an outbox row, the person, the job and the leave grant', async () => {
    const admin = await w.as(w.a, 'admin');
    const r = await w.run(admin, { command: 'employment.hire', dry_run: false, input: { display_name: 'Jordan Hire', work_email: 'jordan@alpha.example', org_unit_id: w.a.units.team, title: 'Engineer', start_date: MON } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const [ev] = await w.db.query<{ event_type: string; explanation: { decision: string }; actor_person_id: string; tenant_id: string; subject_person_id: string }>('select * from event_log where id = $1', [r.event_id]);
    assert.equal(ev.event_type, 'employment.hired');
    assert.equal(ev.explanation.decision, 'Allowed');
    assert.equal(ev.actor_person_id, w.a.people.admin);
    assert.equal(ev.tenant_id, w.a.tenant_id);
    assert.equal(await w.count('outbox', 'event_id = $1', [r.event_id]), 1);
    assert.equal(await balanceOf(ev.subject_person_id), 25);
  });

  it('needs an HR admin', async () => {
    const r = await w.run(await w.as(w.a, 'manager'), { command: 'employment.hire', input: { display_name: 'X', work_email: 'x@alpha.example', org_unit_id: w.a.units.team, title: 'X', start_date: MON } });
    assert.equal(r.error?.code, 'FORBIDDEN');
  });

  it('refuses bad input with the reasons', async () => {
    const r = await w.run(await w.as(w.a, 'admin'), { command: 'employment.hire', input: { display_name: '', work_email: 'not-an-email', org_unit_id: 'nope', title: 'X', start_date: '2027-02-30' } });
    assert.equal(r.error?.code, 'INVALID_INPUT');
    assert.ok(r.error?.issues);
  });

  it('undo rescinds the hire and reverses the grant', async () => {
    const admin = await w.as(w.a, 'admin');
    const r = await w.run(admin, { command: 'employment.hire', dry_run: false, input: { display_name: 'Casey Undo', work_email: 'casey@alpha.example', org_unit_id: w.a.units.team, title: 'Engineer', start_date: MON } });
    const [{ subject_person_id: p }] = await w.db.query<{ subject_person_id: string }>('select subject_person_id from event_log where id = $1', [r.event_id]);
    const preview = await w.run(admin, { command: 'core.undo', input: { event_id: r.event_id } });
    assert.equal(preview.mode, 'dry_run');
    assert.match(preview.summary!, /Rescind the hire of Casey Undo/);
    const u = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal(await balanceOf(p), 0);
    const [ev] = await w.db.query<{ reverses_event_id: string; event_type: string }>('select reverses_event_id, event_type from event_log where id = $1', [u.event_id]);
    assert.equal(ev.reverses_event_id, r.event_id);
    assert.equal(ev.event_type, 'employment.hired.undone');
    const again = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } });
    assert.equal(again.error?.code, 'ALREADY_UNDONE');
    const undoUndo = await w.run(admin, { command: 'core.undo', input: { event_id: u.event_id } });
    assert.equal(undoUndo.error?.code, 'UNDO_OF_UNDO');
  });
});

describe('leave.request and rule LEAVE-AUTO (rules as data)', () => {
  it('approves a short request inside the balance, and says why', async () => {
    const emp = await w.as(w.a, 'employee');
    const before = await balanceOf(w.a.people.employee);
    const r = await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'pto', start_date: MON, end_date: '2027-03-03' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    assert.equal(r.explanation!.rule!.id, 'LEAVE-AUTO');
    assert.match(r.explanation!.decision, /Approved by rule LEAVE-AUTO v1/);
    assert.ok(r.explanation!.checks.every((c) => c.passed));
    assert.equal(await balanceOf(w.a.people.employee), before - 3);
  });

  it('routes a long request to the manager with the failed check', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-04-05', end_date: '2027-04-14' } });
    assert.equal(r.mode, 'applied');
    assert.match(r.explanation!.decision, /Goes to Morgan Manager/);
    const failed = r.explanation!.checks.filter((c) => !c.passed).map((c) => c.name);
    assert.deepEqual(failed, ['At most 5 working days']);
    const [req] = await w.db.query<{ status: string; approver_person_id: string }>('select status, approver_person_id from leave_request where id = (select subject_id from event_log where id = $1)', [r.event_id]);
    assert.equal(req.status, 'pending');
    assert.equal(req.approver_person_id, w.a.people.manager);
  });

  it('a new rule version changes the outcome without a code change', async () => {
    const [{ definition }] = await w.db.query<{ definition: { checks: { value: number }[] } }>(`select definition from rule where tenant_id = $1 and id = 'LEAVE-AUTO'`, [w.b.tenant_id]);
    definition.checks[0].value = 1;
    await w.db.query(`insert into rule (tenant_id, id, version, title, definition) values ($1, 'LEAVE-AUTO', 2, 'Approve one day only', $2::text::jsonb)`, [w.b.tenant_id, JSON.stringify(definition)]);
    const r = await w.run(await w.as(w.b, 'employee'), { command: 'leave.request', input: { plan_code: 'PTO', start_date: '2027-05-03', end_date: '2027-05-04' } });
    assert.equal(r.explanation!.rule!.version, 2);
    assert.match(r.explanation!.decision, /Goes to/);
    const ra = await w.run(await w.as(w.a, 'employee'), { command: 'leave.request', input: { plan_code: 'PTO', start_date: '2027-05-03', end_date: '2027-05-04' } });
    assert.equal(ra.explanation!.rule!.version, 1, 'tenant A keeps its own rule');
  });

  it('the manager decides; nobody decides their own; undo reopens and gives days back', async () => {
    const mgr = await w.as(w.a, 'manager');
    const [pending] = await w.db.query<{ id: string; days: string }>(`select id, days from leave_request where tenant_id = $1 and status = 'pending'`, [w.a.tenant_id]);
    const before = await balanceOf(w.a.people.employee);
    const d = await w.run(mgr, { command: 'leave.decide', dry_run: false, input: { request_id: pending.id, decision: 'approve' } });
    assert.equal(d.mode, 'applied', JSON.stringify(d));
    assert.equal(await balanceOf(w.a.people.employee), before - Number(pending.days));
    const u = await w.run(mgr, { command: 'core.undo', dry_run: false, input: { event_id: d.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal(await balanceOf(w.a.people.employee), before);
    const [r] = await w.db.query<{ status: string }>('select status from leave_request where id = $1', [pending.id]);
    assert.equal(r.status, 'pending');

    // The manager's own request goes to the admin (the next manager up), and the manager cannot decide it.
    const own = await w.run(mgr, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-06-07', end_date: '2027-06-18' } });
    assert.match(own.explanation!.decision, /Goes to Avery Admin/);
    const ownId = (await w.db.query<{ subject_id: string }>('select subject_id from event_log where id = $1', [own.event_id]))[0].subject_id;
    const self = await w.run(mgr, { command: 'leave.decide', input: { request_id: ownId, decision: 'approve' } });
    assert.equal(self.error?.code, 'OWN_REQUEST');
  });

  it('cancelling an approved request (undo) gives the days back', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'leave.request', dry_run: false, input: { plan_code: 'PTO', start_date: '2027-07-05', end_date: '2027-07-06' } });
    const mid = await balanceOf(w.a.people.employee);
    const u = await w.run(emp, { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal(await balanceOf(w.a.people.employee), mid + 2);
  });

  it('balance is the sum of ledger lines and only HR admins see others', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'leave.balance', input: {} });
    assert.equal(r.mode, 'query');
    const data = r.data as { totals: Record<string, number> };
    assert.equal(data.totals.PTO, await balanceOf(w.a.people.employee));
    const other = await w.run(emp, { command: 'leave.balance', input: { person_id: w.a.people.manager } });
    assert.equal(other.error?.code, 'FORBIDDEN');
    const asAdmin = await w.run(await w.as(w.a, 'admin'), { command: 'leave.balance', input: { person_id: w.a.people.manager } });
    assert.equal(asAdmin.ok, true);
  });

  it('refuses overlapping time off with a clear reason', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'leave.request', input: { plan_code: 'PTO', start_date: MON, end_date: FRI } });
    assert.equal(r.error?.code, 'OVERLAPS');
  });
});

describe('idempotency and server-set fields', () => {
  it('the same key returns the first result and writes once', async () => {
    const emp = await w.as(w.b, 'employee');
    const req = { command: 'leave.request', dry_run: false, idempotency_key: 'retry-test-0001', input: { plan_code: 'PTO', start_date: '2027-08-02', end_date: '2027-08-02' } };
    const first = await w.run(emp, req);
    const second = await w.run(emp, req);
    assert.equal(second.event_id, first.event_id);
    assert.ok(second.warnings?.includes('IDEMPOTENT_REPLAY'));
    assert.equal(await w.count('event_log', 'idempotency_key = $1', ['retry-test-0001']), 1);
  });

  it('refuses a key reused with different input', async () => {
    const emp = await w.as(w.b, 'employee');
    const r = await w.run(emp, { command: 'leave.request', dry_run: false, idempotency_key: 'retry-test-0001', input: { plan_code: 'PTO', start_date: '2027-08-03', end_date: '2027-08-03' } });
    assert.equal(r.error?.code, 'IDEMPOTENCY_KEY_REUSED');
  });

  it('stores JSON as objects, not strings', async () => {
    const rows = await w.db.query<{ a: string; b: string; c: string; d: string }>(
      `select jsonb_typeof(e.explanation) a, jsonb_typeof(e.payload) b, jsonb_typeof(o.payload) c, jsonb_typeof(r.definition) d
         from event_log e join outbox o on o.event_id = e.id join rule r on r.tenant_id = e.tenant_id limit 5`);
    assert.ok(rows.length > 0);
    for (const r of rows) assert.deepEqual(r, { a: 'object', b: 'object', c: 'object', d: 'object' });
  });

  it('drops server-set fields from input and says so', async () => {
    const r = await w.run(await w.as(w.a, 'employee'), { command: 'leave.balance', input: { tenant_id: w.b.tenant_id, actor_person_id: w.a.people.admin } });
    assert.ok(r.warnings?.some((x) => x.includes('tenant_id')));
  });
});

describe('events and explanations', () => {
  it('the feed is ordered and resumable, and explain returns the stored reasons', async () => {
    const admin = await w.as(w.a, 'admin');
    const page1 = await w.run(admin, { command: 'events.feed', input: { limit: 2 } });
    const d1 = page1.data as { events: { seq: number; id: string }[]; next_after_seq: number };
    assert.equal(d1.events.length, 2);
    assert.ok(d1.events[0].seq < d1.events[1].seq);
    const page2 = await w.run(admin, { command: 'events.feed', input: { after_seq: d1.next_after_seq, limit: 2 } });
    const d2 = page2.data as { events: { seq: number }[] };
    assert.ok(d2.events.every((e) => e.seq > d1.next_after_seq));
    const ex = await w.run(admin, { command: 'core.explain', input: { event_id: d1.events[0].id } });
    assert.equal(ex.ok, true);
    assert.ok((ex.data as { explanation: unknown }).explanation);
  });

  it('events cannot be edited or deleted, even by the owner', async () => {
    await assert.rejects(w.db.query(`update event_log set event_type = 'x'`), /append-only/);
    await assert.rejects(w.db.query(`delete from event_log`), /append-only/);
    await assert.rejects(w.db.query(`update leave_ledger set days = 0`), /append-only/);
  });
});
