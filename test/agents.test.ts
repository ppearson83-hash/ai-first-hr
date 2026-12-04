// Agent identity: allowed commands, daily limit, kill switch, preview-only tiers, and a trace of every call.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

const calls = (agent: string) =>
  w.db.query<{ command: string; mode: string; outcome: string; error_code: string | null; event_id: string | null; rationale: string | null; person_id: string }>(
    'select command, mode, outcome, error_code, event_id, rationale, person_id from agent_call where agent_id = $1 order by called_at, id', [agent]);

describe('an agent acting for a person', () => {
  it('submits self-service work for the person, recorded as the person via the agent, with its rationale', async () => {
    const agent = await w.as(w.a, 'agent');
    const r = await w.run(agent, { command: 'leave.request', dry_run: false, rationale: 'Emery asked for Monday off', input: { plan_code: 'PTO', start_date: '2027-03-01', end_date: '2027-03-01' } });
    assert.equal(r.mode, 'applied', JSON.stringify(r));
    const [ev] = await w.db.query<{ actor_person_id: string; via_agent_id: string; rationale: string }>('select actor_person_id, via_agent_id, rationale from event_log where id = $1', [r.event_id]);
    assert.equal(ev.actor_person_id, w.a.people.employee);
    assert.equal(ev.via_agent_id, w.a.agent_id);
    assert.equal(ev.rationale, 'Emery asked for Monday off');
    const trace = await calls(w.a.agent_id);
    assert.deepEqual(trace.at(-1), { command: 'leave.request', mode: 'submit', outcome: 'applied', error_code: null, event_id: r.event_id, rationale: 'Emery asked for Monday off', person_id: w.a.people.employee });
  });

  it('may only preview a human-only command', async () => {
    const agent = await w.as(w.a, 'agent');
    const preview = await w.run(agent, { command: 'core.undo', input: { event_id: (await w.db.query<{ id: string }>(`select id from event_log where tenant_id = $1 and via_agent_id is not null`, [w.a.tenant_id]))[0].id } });
    assert.equal(preview.mode, 'dry_run', JSON.stringify(preview));
    const submit = await w.run(agent, { command: 'core.undo', dry_run: false, input: { event_id: '00000000-0000-4000-8000-000000000000' } });
    assert.equal(submit.error?.code, 'AGENT_MAY_ONLY_PREVIEW');
    assert.equal((await calls(w.a.agent_id)).at(-1)!.outcome, 'refused');
  });

  it('is refused commands outside its allowed list', async () => {
    await w.db.query(`update agent set allowed_commands = '{leave.balance}' where id = $1`, [w.b.agent_id]);
    const agent = await w.as(w.b, 'agent');
    assert.equal((await w.run(agent, { command: 'leave.balance' })).ok, true);
    const r = await w.run(agent, { command: 'leave.request', input: { plan_code: 'PTO', start_date: '2027-03-01', end_date: '2027-03-01' } });
    assert.equal(r.error?.code, 'AGENT_COMMAND_NOT_ALLOWED');
  });

  it('stops at its daily limit', async () => {
    await w.db.query(`update agent set allowed_commands = '{*}', daily_limit = 2, calls_today = 0, calls_day = null where id = $1`, [w.b.agent_id]);
    const agent = await w.as(w.b, 'agent');
    assert.equal((await w.run(agent, { command: 'leave.balance' })).ok, true);
    assert.equal((await w.run(agent, { command: 'leave.balance' })).ok, true);
    assert.equal((await w.run(agent, { command: 'leave.balance' })).error?.code, 'AGENT_LIMIT_REACHED');
  });

  it('the owner\'s kill switch stops everything, even previews, and undo turns it back on', async () => {
    const owner = await w.as(w.a, 'employee');
    const off = await w.run(owner, { command: 'agent.set_kill_switch', dry_run: false, input: { agent_id: w.a.agent_id, off: true, reason: 'acting oddly' } });
    assert.equal(off.mode, 'applied', JSON.stringify(off));
    const agent = await w.as(w.a, 'agent');
    const r = await w.run(agent, { command: 'leave.balance' });
    assert.equal(r.error?.code, 'AGENT_DISABLED');
    assert.match(r.error!.message, /acting oddly/);
    const back = await w.run(owner, { command: 'core.undo', dry_run: false, input: { event_id: off.event_id } });
    assert.equal(back.mode, 'applied', JSON.stringify(back));
    assert.equal((await w.run(agent, { command: 'leave.balance' })).ok, true);
  });

  it('an agent cannot switch off another person\'s agent unless HR admin', async () => {
    const mgr = await w.as(w.a, 'manager');
    const r = await w.run(mgr, { command: 'agent.set_kill_switch', input: { agent_id: w.a.agent_id, off: true, reason: 'x' } });
    assert.equal(r.error?.code, 'FORBIDDEN');
    const admin = await w.as(w.a, 'admin');
    assert.equal((await w.run(admin, { command: 'agent.set_kill_switch', input: { agent_id: w.a.agent_id, off: true, reason: 'x' } })).ok, true);
  });

  it('once an HR admin switches an agent off, its owner cannot switch it back on', async () => {
    const admin = await w.as(w.b, 'admin');
    const off = await w.run(admin, { command: 'agent.set_kill_switch', dry_run: false, input: { agent_id: w.b.agent_id, off: true, reason: 'review' } });
    assert.equal(off.mode, 'applied', JSON.stringify(off));
    const owner = await w.as(w.b, 'employee');
    const on = await w.run(owner, { command: 'agent.set_kill_switch', input: { agent_id: w.b.agent_id, off: false, reason: 'mine' } });
    assert.equal(on.error?.code, 'FORBIDDEN');
    // The admin's event is not visible to the owner, and even if it were, the undo would be refused.
    const undo = await w.run(owner, { command: 'core.undo', input: { event_id: off.event_id } });
    assert.ok(['NOT_FOUND', 'FORBIDDEN'].includes(undo.error!.code), undo.error!.code);
    const byAdmin = await w.run(admin, { command: 'core.undo', dry_run: false, input: { event_id: off.event_id } });
    assert.equal(byAdmin.mode, 'applied', JSON.stringify(byAdmin));
  });

  it('an agent token always acts for the agent\'s owner', async () => {
    await assert.rejects(
      w.db.query(`insert into api_token (token_hash, tenant_id, person_id, agent_id) values ('x', $1, $2, $3)`, [w.a.tenant_id, w.a.people.manager, w.a.agent_id]),
      /foreign key/,
    );
  });

  it('people without an agent leave no trace rows', async () => {
    const n = await w.count('agent_call');
    await w.run(await w.as(w.a, 'employee'), { command: 'leave.balance' });
    assert.equal(await w.count('agent_call'), n);
  });
});
