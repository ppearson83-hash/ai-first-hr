// People lane: personal details and emergency contacts. Who may see and change them, UK checks, undo, and agents.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ageOn, normalisePostcode } from '../src/modules/people/profile.ts';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

const view = async (who: 'admin' | 'manager' | 'employee' | 'agent', person_id?: string) =>
  w.run(await w.as(w.a, who), { command: 'profile.view', input: person_id ? { person_id } : {} });

describe('UK helpers', () => {
  it('normalises UK postcodes and refuses ones that are not', () => {
    assert.equal(normalisePostcode(' zz99  1aa ', 'GB'), 'ZZ99 1AA');
    assert.equal(normalisePostcode('ec1a1bb', 'GB'), 'EC1A 1BB');
    assert.throws(() => normalisePostcode('12345', 'GB'), /not a UK postcode/);
    assert.equal(normalisePostcode('10115', 'DE'), '10115');
  });
  it('counts age in whole years', () => {
    assert.equal(ageOn('2000-12-06', '2026-12-05'), 25);
    assert.equal(ageOn('2000-12-05', '2026-12-05'), 26);
  });
});

describe('profile.update and profile.view', () => {
  it('a new person has nothing yet, and view lists what a UK employee still needs', async () => {
    const r = await view('employee');
    assert.equal(r.ok, true, JSON.stringify(r));
    const d = r.data as { details: unknown; missing: string[]; complete: boolean };
    assert.equal(d.details, null);
    assert.equal(d.complete, false);
    assert.deepEqual(d.missing, ['legal name', 'date of birth', 'personal phone', 'address line 1', 'town or city', 'postcode', 'an emergency contact']);
  });

  it('previews by default, then applies only the fields given, normalising the postcode', async () => {
    const emp = await w.as(w.a, 'employee');
    const input = { legal_name: 'Emery Example', date_of_birth: '1994-04-18', personal_phone: '07700 900101', address_line1: '1 Example Row', town: 'Sampleton', postcode: 'zz991aa' };
    const preview = await w.run(emp, { command: 'profile.update', input });
    assert.equal(preview.mode, 'dry_run', JSON.stringify(preview));
    assert.equal(await w.count('personal_details'), 0);
    const r = await w.run(emp, { command: 'profile.update', dry_run: false, input });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const [row] = await w.db.query<{ postcode: string; country: string; tenant_id: string }>('select postcode, country, tenant_id from personal_details where person_id = $1', [w.a.people.employee]);
    assert.equal(row.postcode, 'ZZ99 1AA');
    assert.equal(row.country, 'GB');
    assert.equal(row.tenant_id, w.a.tenant_id);
    const again = await w.run(emp, { command: 'profile.update', dry_run: false, input: { town: 'Sampleton' } });
    assert.equal(again.error?.code, 'NO_CHANGE');
  });

  it('refuses a bad postcode, a bad phone and an implausible date of birth', async () => {
    const emp = await w.as(w.a, 'employee');
    assert.equal((await w.run(emp, { command: 'profile.update', input: { postcode: 'NOPE' } })).error?.code, 'INVALID');
    assert.equal((await w.run(emp, { command: 'profile.update', input: { personal_phone: 'call me' } })).error?.code, 'INVALID_INPUT');
    assert.equal((await w.run(emp, { command: 'profile.update', input: { date_of_birth: '2024-01-01' } })).error?.code, 'INVALID');
    assert.equal((await w.run(emp, { command: 'profile.update', input: { personal_phone: '(-------)' } })).error?.code, 'INVALID_INPUT');
    assert.equal((await w.run(emp, { command: 'profile.update', input: { country: 'IE', postcode: 'D' } })).error?.code, 'INVALID_INPUT');
  });

  it('keeps personal values out of the event payload', async () => {
    const r = await w.run(await w.as(w.a, 'employee'), { command: 'profile.update', dry_run: false, input: { address_line2: 'Flat 9' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const [ev] = await w.db.query<{ payload: Record<string, unknown> }>('select payload from event_log where id = $1', [r.event_id]);
    assert.deepEqual(Object.keys(ev.payload).sort(), ['change_id', 'fields']);
    assert.ok(!JSON.stringify(ev.payload).includes('Flat 9'));
  });

  it('only the person or an HR admin may see or change details; a manager may not', async () => {
    const mgrView = await view('manager', w.a.people.employee);
    assert.equal(mgrView.ok, true, JSON.stringify(mgrView));
    assert.equal((mgrView.data as { details?: unknown }).details, undefined, 'a manager does not see personal details');
    const mgrUpdate = await w.run(await w.as(w.a, 'manager'), { command: 'profile.update', input: { person_id: w.a.people.employee, pronouns: 'they/them' } });
    assert.equal(mgrUpdate.error?.code, 'FORBIDDEN');
    // The employee does not manage the manager, so sees nothing of theirs.
    assert.equal((await view('employee', w.a.people.manager)).error?.code, 'FORBIDDEN');
    const hr = await w.run(await w.as(w.a, 'admin'), { command: 'profile.update', dry_run: false, input: { person_id: w.a.people.employee, pronouns: 'they/them' } });
    assert.equal(hr.mode, 'applied', JSON.stringify(hr));
    const hrView = await view('admin', w.a.people.employee);
    assert.equal((hrView.data as { details: { pronouns: string } }).details.pronouns, 'they/them');
    // Row security agrees even without the command's own check.
    const [{ n }] = await w.db.transaction(async (q) => {
      await q.query('set local role app_user');
      await q.query(`select set_config('app.claims', $1, true)`, [JSON.stringify({ tenant_id: w.a.tenant_id, person_id: w.a.people.manager, roles: ['employee'] })]);
      return q.query<{ n: number }>('select count(*)::int as n from personal_details');
    });
    assert.equal(n, 0);
  });

  it('another organisation cannot reach the details by id', async () => {
    const r = await w.run(await w.as(w.b, 'admin'), { command: 'profile.view', input: { person_id: w.a.people.employee } });
    assert.equal(r.error?.code, 'NOT_FOUND');
  });

  it('undo puts back the old values, and refuses once someone changed them since', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'profile.update', dry_run: false, input: { preferred_name: 'Em', town: 'Mocksford' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const u = await w.run(emp, { command: 'core.undo', dry_run: false, input: { event_id: r.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    const [row] = await w.db.query<{ preferred_name: string | null; town: string }>('select preferred_name, town from personal_details where person_id = $1', [w.a.people.employee]);
    assert.equal(row.preferred_name, null);
    assert.equal(row.town, 'Sampleton');

    const r2 = await w.run(emp, { command: 'profile.update', dry_run: false, input: { preferred_name: 'Em' } });
    await w.run(emp, { command: 'profile.update', dry_run: false, input: { preferred_name: 'Emmy' } });
    const blocked = await w.run(emp, { command: 'core.undo', dry_run: false, input: { event_id: r2.event_id } });
    assert.equal(blocked.error?.code, 'CHANGED_SINCE');
  });

  it("an agent may update its person's own details, and the event names the agent", async () => {
    const r = await w.run(await w.as(w.a, 'agent'), { command: 'profile.update', dry_run: false, input: { personal_email: 'Emery.Home@Example.org' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const [ev] = await w.db.query<{ via_agent_id: string; event_type: string }>('select via_agent_id, event_type from event_log where id = $1', [r.event_id]);
    assert.equal(ev.via_agent_id, w.a.agent_id);
    assert.equal(ev.event_type, 'profile.updated');
    const [row] = await w.db.query<{ personal_email: string }>('select personal_email from personal_details where person_id = $1', [w.a.people.employee]);
    assert.equal(row.personal_email, 'Emery.Home@example.org');
  });
});

describe('emergency contacts', () => {
  let contactId = '';

  it('the person adds one; it completes their UK details', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'emergency_contact.add', dry_run: false, input: { name: 'Elliot Example', relationship: 'sibling', phone: '07700 900102' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    contactId = (await w.db.query<{ id: string }>('select subject_id as id from event_log where id = $1', [r.event_id]))[0].id;
    const v = await view('employee');
    assert.equal((v.data as { complete: boolean; missing: string[] }).complete, true, JSON.stringify(v.data));
  });

  it("the person's manager sees the contacts but cannot remove them", async () => {
    const v = await view('manager', w.a.people.employee);
    const d = v.data as { emergency_contacts: { name: string }[] };
    assert.deepEqual(d.emergency_contacts.map((c) => c.name), ['Elliot Example']);
    const rm = await w.run(await w.as(w.a, 'manager'), { command: 'emergency_contact.remove', input: { contact_id: contactId } });
    assert.equal(rm.error?.code, 'FORBIDDEN');
  });

  it('a new contact goes after the others unless a priority is given', async () => {
    const emp = await w.as(w.a, 'employee');
    const r = await w.run(emp, { command: 'emergency_contact.add', input: { name: 'Pat Example', relationship: 'friend', phone: '+44 7700 900103' } });
    assert.match(r.summary!, /priority 2/);
  });

  it('remove and its undo, and undo of an add', async () => {
    const emp = await w.as(w.a, 'employee');
    const rm = await w.run(emp, { command: 'emergency_contact.remove', dry_run: false, input: { contact_id: contactId } });
    assert.equal(rm.mode, 'applied', JSON.stringify(rm));
    assert.equal((await view('employee')).data && ((await view('employee')).data as { complete: boolean }).complete, false);
    const again = await w.run(emp, { command: 'emergency_contact.remove', input: { contact_id: contactId } });
    assert.equal(again.error?.code, 'ALREADY_REMOVED');
    const u = await w.run(emp, { command: 'core.undo', dry_run: false, input: { event_id: rm.event_id } });
    assert.equal(u.mode, 'applied', JSON.stringify(u));
    assert.equal(await w.count('emergency_contact', 'id = $1 and removed_at is null', [contactId]), 1);

    const add = await w.run(emp, { command: 'emergency_contact.add', dry_run: false, input: { name: 'Temp Example', relationship: 'friend', phone: '07700 900104' } });
    const ua = await w.run(emp, { command: 'core.undo', dry_run: false, input: { event_id: add.event_id } });
    assert.equal(ua.mode, 'applied', JSON.stringify(ua));
    const [ev] = await w.db.query<{ event_type: string }>('select event_type from event_log where id = $1', [ua.event_id]);
    assert.equal(ev.event_type, 'emergency_contact.added.undone');
    assert.equal(await w.count('emergency_contact', "name = 'Temp Example' and removed_at is null"), 0);
  });

  it('the manager of an archived team no longer sees the contacts', async () => {
    const before = await view('manager', w.a.people.employee);
    assert.equal(before.ok, true);
    await w.db.query('update org_unit set archived_at = now() where id = $1', [w.a.units.team]);
    try {
      assert.equal((await view('manager', w.a.people.employee)).error?.code, 'FORBIDDEN');
    } finally {
      await w.db.query('update org_unit set archived_at = null where id = $1', [w.a.units.team]);
    }
  });

  it('an employee cannot add a contact for someone else', async () => {
    const r = await w.run(await w.as(w.a, 'employee'), { command: 'emergency_contact.add', input: { person_id: w.a.people.manager, name: 'X', relationship: 'friend', phone: '07700 900105' } });
    assert.equal(r.error?.code, 'FORBIDDEN');
  });
});
