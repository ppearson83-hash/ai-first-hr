import { z } from 'zod';
import { CommandError, check, defineCommand, found } from '../core/command.ts';
import { id } from '../schema/types.ts';
import { resolveApprover } from './leave.ts';

export const createUnit = defineCommand({
  id: 'org.create_unit',
  module: 'people',
  title: 'Create a team',
  description:
    'Creates a team under a parent team, with an optional manager who will approve leave for its members. HR admins only. Undo archives the team while it has nobody in it.',
  tier: 'human_only',
  roles: ['hr_admin'],
  input: z.object({
    name: z.string().trim().min(1).max(200).describe('Team name, unique under its parent.'),
    parent_id: id('parent team; leave out for a top-level team').optional(),
    manager_person_id: id('person who manages the team').optional(),
  }),
  async plan(ctx, input) {
    const checks = [check('You are an HR admin', true, 'role hr_admin')];
    if (input.parent_id) {
      const parent = found(
        (await ctx.q.query<{ name: string; archived_at: string | null }>(
          'select name, archived_at from org_unit where id = $1', [input.parent_id],
        ))[0],
        'parent team',
      );
      if (parent.archived_at) throw new CommandError('ARCHIVED', `parent team ${parent.name} is archived`);
      checks.push(check('Parent team exists', true, parent.name));
    }
    const [dupe] = await ctx.q.query(
      'select 1 from org_unit where lower(name) = lower($1) and parent_id is not distinct from $2 and archived_at is null',
      [input.name, input.parent_id ?? null],
    );
    if (dupe) throw new CommandError('CONFLICT', `a team called ${input.name} already exists there`);
    checks.push(check('Name is unique under the parent', true, input.name));
    let managerName: string | null = null;
    if (input.manager_person_id) {
      managerName = found(
        (await ctx.q.query<{ display_name: string }>('select display_name from person where id = $1', [input.manager_person_id]))[0],
        'manager',
      ).display_name;
      checks.push(check('Manager is in this organisation', true, managerName));
    }
    return {
      summary: `Create team ${input.name}${managerName ? ` managed by ${managerName}` : ''}`,
      changes: [{ entity: 'org_unit', note: 'new team', after: { name: input.name, parent_id: input.parent_id ?? null, manager_person_id: input.manager_person_id ?? null } }],
      explanation: { summary: 'An HR admin may create teams.', decision: 'Allowed', checks },
      data: null,
    };
  },
  async apply(ctx, input) {
    const [u] = await ctx.q.query<{ id: string }>(
      'insert into org_unit (name, parent_id, manager_person_id) values ($1, $2, $3) returning id',
      [input.name, input.parent_id ?? null, input.manager_person_id ?? null],
    );
    return { event_type: 'org.unit_created', subject_type: 'org_unit', subject_id: u.id, payload: { name: input.name } };
  },
  undo: {
    description: 'Archives the team. Refused while anyone works in it or it has active child teams.',
    async plan(ctx, event) {
      if (!ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only an HR admin can undo this');
      const unit = found(
        (await ctx.q.query<{ name: string; archived_at: string | null }>('select name, archived_at from org_unit where id = $1', [event.subject_id]))[0],
        'team',
      );
      if (unit.archived_at) throw new CommandError('ALREADY_UNDONE', 'team is already archived');
      const [busy] = await ctx.q.query<{ n: number }>(
        `select (select count(*) from employment where org_unit_id = $1 and rescinded_at is null and end_date is null)
              + (select count(*) from org_unit where parent_id = $1 and archived_at is null) as n`,
        [event.subject_id],
      );
      const empty = Number(busy.n) === 0;
      if (!empty) throw new CommandError('NOT_EMPTY', `${unit.name} still has people or teams in it`);
      return {
        summary: `Archive team ${unit.name}`,
        changes: [{ entity: 'org_unit', id: event.subject_id, field: 'archived_at', before: null, after: 'now' }],
        explanation: { summary: 'Undoing a team creation archives it.', decision: 'Allowed', checks: [check('Team is empty', true, 'no people or child teams')] },
        data: null,
      };
    },
    async apply(ctx, event) {
      await ctx.q.query('update org_unit set archived_at = now() where id = $1', [event.subject_id]);
      return { event_type: 'org.unit_created.undone', subject_type: 'org_unit', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

/** Things to try, by what the signed-in person can do. Plain sentences a person can paste into Claude. */
export function suggestedPrompts(p: { hr_admin: boolean; manages: boolean; via_agent: boolean; has_approver: boolean }): string[] {
  const out = [
    'How much time off do I have left?',
    'Book next Thursday and Friday off.',
    'Show me the org chart with everyone\'s job title.',
  ];
  if (p.has_approver) out.push('Ask for two weeks off in August and tell me who has to approve it.', 'Why was my last request approved or sent to my manager?');
  else out.push('What happens if I ask for more than five days off? (Nobody is above me to approve it.)');
  if (p.manages) out.push('Which time off requests are waiting for me?', 'Show me what approving the oldest one would do.');
  if (p.hr_admin) out.push('Show me Emery Employee\'s leave balance line by line.', 'Prepare hiring Jordan Example as a Designer in Engineering from the first Monday of next month.', 'Prepare a new Design team managed by Morgan Manager.');
  if (p.via_agent) out.push('What can you do for me, and what has to stay with a person?');
  return out;
}

export const overview = defineCommand({
  id: 'org.overview',
  module: 'core',
  title: "See what's in this organisation",
  description:
    "A tour for the signed-in person: who they are, the teams with their managers and people, the leave plans and rules, their own balance and requests, the requests waiting for them to decide, and things to try. Call it first when someone is new. Shows only what this person may see.",
  tier: 'query',
  input: z.object({}),
  async plan(ctx) {
    const me = ctx.session.person_id;
    const [org] = await ctx.q.query<{ name: string }>('select name from tenant');
    const people = await ctx.q.query<{ id: string; display_name: string; roles: string[]; title: string | null; team_id: string | null }>(
      `select p.id, p.display_name, p.roles, e.title, e.org_unit_id as team_id from person p
         left join lateral (select title, org_unit_id from employment
                             where person_id = p.id and rescinded_at is null and start_date <= $1::date and (end_date is null or end_date >= $1::date)
                             order by start_date limit 1) e on true
        order by p.display_name`,
      [ctx.today],
    );
    const units = await ctx.q.query<{ id: string; name: string; parent_id: string | null; manager_person_id: string | null }>(
      'select id, name, parent_id, manager_person_id from org_unit where archived_at is null order by created_at',
    );
    const name = new Map(people.map((p) => [p.id, p.display_name]));
    const teams = units.map((u) => ({
      name: u.name,
      parent: units.find((x) => x.id === u.parent_id)?.name ?? null,
      manager: u.manager_person_id ? name.get(u.manager_person_id) ?? null : null,
      people: people.filter((p) => p.team_id === u.id).map((p) => ({ name: p.display_name, title: p.title, hr_admin: p.roles.includes('hr_admin') })),
    }));
    const plans = await ctx.q.query<{ code: string; name: string; annual_days: string }>('select code, name, annual_days from leave_plan order by code');
    const rules = await ctx.q.query<{ id: string; version: number; title: string; definition: { checks?: { label: string }[] } }>(
      `select distinct on (id) id, version, title, definition from rule where active order by id, version desc`,
    );
    const balances = await ctx.q.query<{ plan: string; days: string }>(
      `select p.code as plan, sum(l.days) as days from leave_ledger l join leave_plan p on p.id = l.plan_id
        where l.person_id = $1 group by p.code order by p.code`,
      [me],
    );
    const requestCols = `r.id, r.start_date::text, r.end_date::text, r.days, r.status, pl.code as plan,
      rq.display_name as requester, ap.display_name as approver, r.decided_rule`;
    const requestFrom = `from leave_request r join leave_plan pl on pl.id = r.plan_id join person rq on rq.id = r.requester_person_id
      left join person ap on ap.id = r.approver_person_id`;
    type Req = { id: string; start_date: string; end_date: string; days: string | number; status: string; plan: string; requester: string; approver: string | null; decided_rule: string | null };
    const mine = await ctx.q.query<Req>(`select ${requestCols} ${requestFrom} where r.requester_person_id = $1 order by r.created_at desc limit 10`, [me]);
    const waiting = await ctx.q.query<Req>(
      `select ${requestCols} ${requestFrom} where r.status = 'pending' and r.approver_person_id = $1 order by r.created_at limit 20`, [me],
    );
    const self = people.find((p) => p.id === me);
    const hr_admin = ctx.session.roles.includes('hr_admin');
    const manages = units.some((u) => u.manager_person_id === me);
    const via_agent = Boolean(ctx.session.agent_id);
    const approver = self?.team_id ? await resolveApprover(ctx, self.team_id, me) : null;
    const has_approver = Boolean(approver);
    const days = (r: Req) => ({ ...r, days: Number(r.days) });
    return {
      summary: `${org?.name ?? 'This organisation'}: ${people.length} people in ${units.length} teams. You are ${self?.display_name ?? 'unknown'}${self?.title ? `, ${self.title}` : ''}.`,
      changes: [],
      explanation: {
        summary: 'Everyone sees the directory and teams; balances and requests here are only your own, plus requests waiting for you. An HR admin can see anyone\'s balance with leave_balance.',
        decision: 'Shown',
        checks: [],
      },
      data: {
        organisation: org?.name ?? null,
        you: {
          name: self?.display_name ?? null,
          title: self?.title ?? null,
          team: units.find((u) => u.id === self?.team_id)?.name ?? null,
          roles: ctx.session.roles,
          manages_teams: units.filter((u) => u.manager_person_id === me).map((u) => u.name),
          acting_through: via_agent ? 'your assistant agent: it can look things up and submit time off requests you agree to; hiring, new teams, decisions and undo are preview only' : 'yourself',
        },
        teams,
        leave_plans: plans.map((p) => ({ ...p, annual_days: Number(p.annual_days) })),
        rules: rules.map((r) => ({ id: r.id, version: r.version, title: r.title, approves_when: (r.definition.checks ?? []).map((c) => c.label), otherwise: 'goes to a named person with the reasons' })),
        your_balance: Object.fromEntries(balances.map((b) => [b.plan, Number(b.days)])),
        your_requests: mine.map(days),
        waiting_for_you: waiting.map(days),
        approver: approver?.display_name ?? null,
        try_asking: suggestedPrompts({ hr_admin, manages, via_agent, has_approver }),
      },
    };
  },
});
