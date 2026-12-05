import { z } from 'zod';
import type { Ctx } from '../../core/command.ts';
import { CommandError, check, defineCommand, found } from '../../core/command.ts';
import { evaluate, loadRule, ruleExplanation } from '../../core/rules.ts';
import { id, isoDate } from '../../schema/types.ts';
import { resolveApprover } from '../../commands/leave.ts';
import { countLeaveDays, dayNames } from './calendar.ts';

/**
 * leave.request, counted in the days a job is actually worked. It replaces the foundation slice's version (which
 * counted Monday to Friday) on the registry; leave.decide and leave.balance are unchanged and still come from
 * src/commands/leave.ts, as do the table shapes in 0002_leave.sql.
 */

interface Employment { id: string; org_unit_id: string }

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

async function balance(ctx: Ctx, employmentId: string, planId: string): Promise<number> {
  const [b] = await ctx.q.query<{ days: string }>(
    'select coalesce(sum(days), 0) as days from leave_ledger where employment_id = $1 and plan_id = $2', [employmentId, planId],
  );
  return Number(b.days);
}

interface RequestData { employment_id: string; plan_id: string; days: number; approved: boolean; approver_id: string | null; rule: string }

interface RequestRow { id: string; employment_id: string; requester_person_id: string; plan_id: string; start_date: string; end_date: string; days: number; status: string }

export const requestLeave = defineCommand({
  id: 'leave.request',
  module: 'time',
  title: 'Request time off',
  description:
    'Asks for time off for the signed-in person from one of their leave plans. Days are counted on the days their job is worked (Monday to Friday unless HR set a working pattern), and a bank or company holiday on their calendar is never counted. Rule LEAVE-AUTO approves a request inside the balance, short enough and not overlapping other leave; anything else goes to the manager with the reasons. An agent may submit after the person says go ahead. Undo cancels the request and gives back any days taken.',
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
    const count = await countLeaveDays(ctx, emp.id, input.start_date, input.end_date);
    const days = count.days;
    const holidays = count.skipped.map((s) => `${s.date} ${s.reason}`).join('; ');
    if (days === 0) {
      throw new CommandError('NO_WORKING_DAYS',
        `those dates contain none of your working days (${dayNames(count.pattern.weekdays)})${holidays ? `; holidays: ${holidays}` : ''}`);
    }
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
    const counted = check('Only your working days are counted, never a holiday', true,
      `works ${dayNames(count.pattern.weekdays)}; ${count.pattern.calendar ?? 'no holiday calendar'}${holidays ? `; not counted: ${holidays}` : ''}`);
    if (!approved && !approver) {
      throw new CommandError('NO_OTHER_APPROVER', 'the rule does not approve this and there is no manager to decide it',
        ruleExplanation(rule, false, [...checks, counted], 'Nobody is available to decide.', 'Refused: no approver'));
    }
    const otherwise = `Goes to ${approver?.display_name} to decide`;
    const n = count.skipped.length;
    return {
      summary: `${plan.name}, ${input.start_date} to ${input.end_date} (${days} working day${days === 1 ? '' : 's'}${n ? `, ${n} holiday${n === 1 ? '' : 's'} not counted` : ''}): ${approved ? 'approved now by rule' : otherwise.toLowerCase()}`,
      changes: [
        { entity: 'leave_request', note: approved ? 'approved' : 'pending', after: { start_date: input.start_date, end_date: input.end_date, days } },
        { entity: 'balance', field: plan.name, before, after: approved ? before - days : before, note: approved ? undefined : 'days come off when approved' },
      ],
      explanation: ruleExplanation(rule, approved, [...checks, counted], `Rule ${rule.id}: ${rule.title}`, otherwise),
      ...(holidays ? { warnings: [`Holidays in these dates are not counted: ${holidays}`] } : {}),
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
      const r = found(
        (await ctx.q.query<RequestRow>(
          `select id, employment_id, requester_person_id, plan_id, start_date::text, end_date::text, days, status
             from leave_request where id = $1 for update`, [event.subject_id]))[0],
        'leave request',
      );
      r.days = Number(r.days);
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
      const r = plan.data as RequestRow;
      const rows = await ctx.q.query(`update leave_request set status = 'cancelled' where id = $1 and status = $2 returning id`, [r.id, r.status]);
      if (rows.length === 0) throw new CommandError('CONFLICT', 'the request changed while you were acting on it; look again');
      if (r.status === 'approved') {
        await ctx.q.query(
          `insert into leave_ledger (employment_id, person_id, plan_id, entry_type, days, effective_date, request_id, note)
           values ($1, $2, $3, 'reversal', $4, $5, $6, 'request cancelled')`,
          [r.employment_id, r.requester_person_id, r.plan_id, r.days, r.start_date, r.id],
        );
      }
      return { event_type: 'leave.cancelled', subject_type: 'leave_request', subject_id: r.id, subject_person_id: r.requester_person_id, payload: { reverses_event_id: event.id } };
    },
  },
});
