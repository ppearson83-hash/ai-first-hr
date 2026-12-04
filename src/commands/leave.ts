import { z } from 'zod';
import type { Ctx } from '../core/command.ts';
import { CommandError, check, defineCommand, found } from '../core/command.ts';
import { evaluate, loadRule, ruleExplanation } from '../core/rules.ts';
import { id, isoDate, workingDays } from '../schema/types.ts';

interface Employment { id: string; org_unit_id: string }

/** The signed-in person's current employment (or the one they name, if it is theirs). */
async function myEmployment(ctx: Ctx, employmentId?: string): Promise<Employment> {
  const rows = await ctx.q.query<Employment>(
    `select id, org_unit_id from employment
      where person_id = $1 and rescinded_at is null and (end_date is null or end_date >= $2::date)
        and ($3::uuid is null or id = $3::uuid)
      order by start_date`,
    [ctx.session.person_id, ctx.today, employmentId ?? null],
  );
  if (rows.length === 0) throw new CommandError('NOT_FOUND', 'no current employment found for you');
  if (rows.length > 1 && !employmentId) throw new CommandError('AMBIGUOUS', 'you have more than one job; say which employment_id');
  return rows[0];
}

/** The manager of the person's team, walking up the tree past the person themself. */
export async function resolveApprover(ctx: Ctx, orgUnitId: string, personId: string) {
  const [row] = await ctx.q.query<{ id: string; display_name: string }>(
    `with recursive up as (
       select id, parent_id, manager_person_id, 0 as depth from org_unit where id = $1
       union all
       select u.id, u.parent_id, u.manager_person_id, up.depth + 1 from org_unit u join up on u.id = up.parent_id where up.depth < 50
     )
     select p.id, p.display_name from up join person p on p.id = up.manager_person_id
      where up.manager_person_id <> $2 order by up.depth limit 1`,
    [orgUnitId, personId],
  );
  return row ?? null;
}

async function balance(ctx: Ctx, employmentId: string, planId: string): Promise<number> {
  const [b] = await ctx.q.query<{ days: string }>(
    `select coalesce(sum(days), 0) as days from leave_ledger where employment_id = $1 and plan_id = $2`, [employmentId, planId],
  );
  return Number(b.days);
}

interface RequestData {
  employment_id: string;
  plan_id: string;
  days: number;
  approved: boolean;
  approver_id: string | null;
  rule: string;
}

export const requestLeave = defineCommand({
  id: 'leave.request',
  module: 'leave',
  title: 'Request time off',
  description:
    'Asks for time off for the signed-in person from one of their leave plans, counted in working days (Monday to Friday). Rule LEAVE-AUTO approves a request inside the balance, short enough and not overlapping other leave; anything else goes to the manager with the reasons. An agent may submit after the person says go ahead. Undo cancels the request and gives back any days taken.',
  tier: 'rule_completed',
  input: z.object({
    plan_code: z.string().trim().toUpperCase().describe('Leave plan code, such as PTO.'),
    start_date: isoDate('First day off'),
    end_date: isoDate('Last day off, on or after the start date'),
    comment: z.string().max(500).optional().describe('A note for the approver.'),
    employment_id: id('your employment, if you have more than one job').optional(),
  }).refine((v) => v.end_date >= v.start_date, { message: 'end_date is before start_date', path: ['end_date'] }),
  async plan(ctx, input) {
    const emp = await myEmployment(ctx, input.employment_id);
    const plan = found(
      (await ctx.q.query<{ id: string; name: string }>('select id, name from leave_plan where code = $1', [input.plan_code]))[0],
      `leave plan ${input.plan_code}`,
    );
    const days = workingDays(input.start_date, input.end_date);
    if (days === 0) throw new CommandError('NO_WORKING_DAYS', 'those dates contain no working days');
    // Serialises requests of one employment, so two at once cannot both spend the same balance.
    await ctx.q.query('select id from employment where id = $1 for no key update', [emp.id]);
    const before = await balance(ctx, emp.id, plan.id);
    const [{ n: overlaps }] = await ctx.q.query<{ n: number }>(
      `select count(*)::int as n from leave_request where employment_id = $1 and status in ('pending', 'approved')
          and daterange(start_date, end_date, '[]') && daterange($2::date, $3::date, '[]')`,
      [emp.id, input.start_date, input.end_date],
    );
    if (Number(overlaps) > 0) throw new CommandError('OVERLAPS', 'you already have time off on some of those dates; cancel or change it first');
    const rule = await loadRule(ctx, 'LEAVE-AUTO');
    const { approved, checks } = evaluate(rule, { days, balance_after: before - days, overlaps: Number(overlaps) });
    const approver = await resolveApprover(ctx, emp.org_unit_id, ctx.session.person_id);
    if (!approved && !approver) {
      throw new CommandError('NO_OTHER_APPROVER', 'the rule does not approve this and there is no manager to decide it',
        ruleExplanation(rule, false, checks, 'Nobody is available to decide.', 'Refused: no approver'));
    }
    const otherwise = `Goes to ${approver?.display_name} to decide`;
    return {
      summary: `${plan.name}, ${input.start_date} to ${input.end_date} (${days} working day${days === 1 ? '' : 's'}): ${approved ? 'approved now by rule' : otherwise.toLowerCase()}`,
      changes: [
        { entity: 'leave_request', note: approved ? 'approved' : 'pending', after: { start_date: input.start_date, end_date: input.end_date, days } },
        { entity: 'balance', field: plan.name, before, after: approved ? before - days : before, note: approved ? undefined : 'days come off when approved' },
      ],
      explanation: ruleExplanation(rule, approved, checks, `Rule ${rule.id}: ${rule.title}`, otherwise),
      data: { employment_id: emp.id, plan_id: plan.id, days, approved, approver_id: approver?.id ?? null, rule: `${rule.id}@${rule.version}` } satisfies RequestData,
    };
  },
  async apply(ctx, input, plan) {
    const d = plan.data as RequestData;
    const [r] = await ctx.q.query<{ id: string }>(
      `insert into leave_request (employment_id, requester_person_id, plan_id, start_date, end_date, days, status,
         approver_person_id, decided_rule, comment, decided_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $7 = 'approved' then now() end) returning id`,
      [d.employment_id, ctx.session.person_id, d.plan_id, input.start_date, input.end_date, d.days,
        d.approved ? 'approved' : 'pending', d.approver_id, d.approved ? d.rule : null, input.comment ?? null],
    );
    if (d.approved) {
      await ctx.q.query(
        `insert into leave_ledger (employment_id, person_id, plan_id, entry_type, days, effective_date, request_id, note)
         values ($1, $2, $3, 'taken', $4, $5, $6, 'approved by rule')`,
        [d.employment_id, ctx.session.person_id, d.plan_id, -d.days, input.start_date, r.id],
      );
    }
    return {
      event_type: d.approved ? 'leave.approved' : 'leave.requested',
      subject_type: 'leave_request', subject_id: r.id, subject_person_id: ctx.session.person_id,
      payload: { days: d.days, status: d.approved ? 'approved' : 'pending', approver_person_id: d.approver_id },
    };
  },
  undo: {
    description: 'Cancels the request. If days were taken, a reversal line gives them back.',
    async plan(ctx, event) {
      const r = await loadRequest(ctx, event.subject_id);
      if (r.requester_person_id !== ctx.session.person_id && !ctx.session.roles.includes('hr_admin')) {
        throw new CommandError('FORBIDDEN', 'only the requester or an HR admin can cancel this request');
      }
      if (r.status === 'cancelled') throw new CommandError('ALREADY_UNDONE', 'request is already cancelled');
      return {
        summary: `Cancel time off ${r.start_date} to ${r.end_date}`,
        changes: [
          { entity: 'leave_request', id: r.id, field: 'status', before: r.status, after: 'cancelled' },
          ...(r.status === 'approved' ? [{ entity: 'leave_ledger', note: `give back ${r.days} days` }] : []),
        ],
        explanation: { summary: 'Undoing a request cancels it.', decision: 'Allowed', checks: [check('You asked for it, or you are an HR admin', true, 'ok')] },
        data: r,
      };
    },
    async apply(ctx, event, plan) {
      const r = plan.data as LeaveRequestRow;
      await guardedStatus(ctx, r, 'cancelled');
      if (r.status === 'approved') await giveBack(ctx, r, 'request cancelled');
      return { event_type: 'leave.cancelled', subject_type: 'leave_request', subject_id: r.id, subject_person_id: r.requester_person_id, payload: { reverses_event_id: event.id } };
    },
  },
});

interface LeaveRequestRow {
  id: string; employment_id: string; requester_person_id: string; plan_id: string; start_date: string; end_date: string;
  days: number; status: string; approver_person_id: string | null; decided_by: string | null; requester: string;
}

/** Moves a request from the status it was read in to a new one; refuses if someone changed it in between. */
async function guardedStatus(ctx: Ctx, r: LeaveRequestRow, status: string, decidedBy?: string | null) {
  const set = status === 'pending' ? `status = 'pending', decided_by = null, decided_at = null`
    : decidedBy ? `status = $3, decided_by = $4, decided_at = now()` : `status = $3`;
  const params: unknown[] = [r.id, r.status];
  if (status !== 'pending') params.push(status);
  if (decidedBy) params.push(decidedBy);
  const rows = await ctx.q.query(`update leave_request set ${set} where id = $1 and status = $2 returning id`, params);
  if (rows.length === 0) throw new CommandError('CONFLICT', 'the request changed while you were acting on it; look again');
}

async function loadRequest(ctx: Ctx, requestId: string): Promise<LeaveRequestRow> {
  const row = found(
    (await ctx.q.query<LeaveRequestRow>(
      `select r.id, r.employment_id, r.requester_person_id, r.plan_id, r.start_date::text, r.end_date::text, r.days,
              r.status, r.approver_person_id, r.decided_by, p.display_name as requester
         from leave_request r join person p on p.id = r.requester_person_id where r.id = $1 for update of r`,
      [requestId],
    ))[0],
    'leave request',
  );
  return { ...row, days: Number(row.days) };
}

async function giveBack(ctx: Ctx, r: LeaveRequestRow, note: string) {
  await ctx.q.query(
    `insert into leave_ledger (employment_id, person_id, plan_id, entry_type, days, effective_date, request_id, note)
     values ($1, $2, $3, 'reversal', $4, $5, $6, $7)`,
    [r.employment_id, r.requester_person_id, r.plan_id, r.days, r.start_date, r.id, note],
  );
}

export const decideLeave = defineCommand({
  id: 'leave.decide',
  module: 'leave',
  title: 'Approve or decline time off',
  description:
    'The approver named on a pending request approves or declines it. Nobody decides their own request, and an agent may only preview a decision. Undo puts the request back to pending and gives back any days.',
  tier: 'human_only',
  input: z.object({
    request_id: id('leave request'),
    decision: z.enum(['approve', 'decline']).describe('approve or decline.'),
    comment: z.string().max(500).optional().describe('A note to the requester.'),
  }),
  async plan(ctx, input) {
    const r = await loadRequest(ctx, input.request_id);
    if (r.status !== 'pending') throw new CommandError('NOT_PENDING', `request is ${r.status}, not pending`);
    const isApprover = r.approver_person_id === ctx.session.person_id;
    const own = r.requester_person_id === ctx.session.person_id;
    if (own) throw new CommandError('OWN_REQUEST', 'nobody decides their own request');
    if (!isApprover) throw new CommandError('FORBIDDEN', 'only the named approver decides this request');
    const status = input.decision === 'approve' ? 'approved' : 'declined';
    return {
      summary: `${input.decision === 'approve' ? 'Approve' : 'Decline'} ${r.requester}'s time off ${r.start_date} to ${r.end_date} (${r.days} days)`,
      changes: [
        { entity: 'leave_request', id: r.id, field: 'status', before: 'pending', after: status },
        ...(status === 'approved' ? [{ entity: 'leave_ledger', note: `take ${r.days} days` }] : []),
      ],
      explanation: {
        summary: `${ctx.session.person_id === r.approver_person_id ? 'You are' : 'Someone is'} the approver named on the request.`,
        decision: `${status} by a person`,
        checks: [check('You are the named approver', true, 'approver_person_id matches'), check('It is not your own request', true, r.requester)],
      },
      data: r,
    };
  },
  async apply(ctx, input, plan) {
    const r = plan.data as LeaveRequestRow;
    const status = input.decision === 'approve' ? 'approved' : 'declined';
    await guardedStatus(ctx, r, status, ctx.session.person_id);
    if (status === 'approved') {
      await ctx.q.query(
        `insert into leave_ledger (employment_id, person_id, plan_id, entry_type, days, effective_date, request_id, note)
         values ($1, $2, $3, 'taken', $4, $5, $6, 'approved by manager')`,
        [r.employment_id, r.requester_person_id, r.plan_id, -r.days, r.start_date, r.id],
      );
    }
    return { event_type: `leave.${status}`, subject_type: 'leave_request', subject_id: r.id, subject_person_id: r.requester_person_id, payload: { decision: input.decision } };
  },
  undo: {
    description: 'Puts the request back to pending; if it was approved, the days go back.',
    async plan(ctx, event) {
      const r = await loadRequest(ctx, event.subject_id);
      if (r.decided_by !== ctx.session.person_id && !ctx.session.roles.includes('hr_admin')) {
        throw new CommandError('FORBIDDEN', 'only the person who decided, or an HR admin, can undo a decision');
      }
      if (r.requester_person_id === ctx.session.person_id) throw new CommandError('OWN_REQUEST', 'nobody reopens a decision on their own request');
      if (r.status !== 'approved' && r.status !== 'declined') throw new CommandError('ALREADY_UNDONE', `request is ${r.status}`);
      return {
        summary: `Reopen ${r.requester}'s request ${r.start_date} to ${r.end_date}`,
        changes: [{ entity: 'leave_request', id: r.id, field: 'status', before: r.status, after: 'pending' }],
        explanation: { summary: 'Undoing a decision reopens the request.', decision: 'Allowed', checks: [check('You decided it, or you are an HR admin', true, 'ok')] },
        data: r,
      };
    },
    async apply(ctx, event, plan) {
      const r = plan.data as LeaveRequestRow;
      await guardedStatus(ctx, r, 'pending');
      if (r.status === 'approved') await giveBack(ctx, r, 'decision undone');
      return { event_type: 'leave.decision_undone', subject_type: 'leave_request', subject_id: r.id, subject_person_id: r.requester_person_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const leaveBalance = defineCommand({
  id: 'leave.balance',
  module: 'leave',
  title: 'See a leave balance',
  description: 'Shows the balance of each leave plan line by line for the signed-in person, or for anyone if you are an HR admin.',
  tier: 'query',
  input: z.object({ person_id: id('person; leave out for yourself').optional() }),
  async plan(ctx, input) {
    const who = input.person_id ?? ctx.session.person_id;
    if (who !== ctx.session.person_id && !ctx.session.roles.includes('hr_admin')) {
      throw new CommandError('FORBIDDEN', 'you can see only your own balance');
    }
    const lines = await ctx.q.query<{ plan: string; entry_type: string; days: string; effective_date: string; note: string | null }>(
      `select p.code as plan, l.entry_type, l.days, l.effective_date::text, l.note from leave_ledger l
         join leave_plan p on p.id = l.plan_id where l.person_id = $1 order by p.code, l.effective_date, l.created_at`,
      [who],
    );
    if (lines.length === 0 && who !== ctx.session.person_id) {
      const [p] = await ctx.q.query('select 1 from person where id = $1', [who]);
      if (!p) throw new CommandError('NOT_FOUND', 'person not found');
    }
    const totals: Record<string, number> = {};
    for (const l of lines) totals[l.plan] = (totals[l.plan] ?? 0) + Number(l.days);
    return {
      summary: Object.entries(totals).map(([k, v]) => `${k}: ${v} days`).join(', ') || 'No leave lines',
      changes: [],
      explanation: {
        summary: 'A balance is the sum of the ledger lines, so every figure can be traced.',
        decision: 'Shown',
        checks: [check('You may see these lines', true, who === ctx.session.person_id ? 'your own' : 'HR admin')],
      },
      data: { totals, lines: lines.map((l) => ({ ...l, days: Number(l.days) })) },
    };
  },
});
