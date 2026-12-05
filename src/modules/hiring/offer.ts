import { z } from 'zod';
import type { Ctx } from '../../core/command.ts';
import { CommandError, check, defineCommand, found } from '../../core/command.ts';
import type { Reaction } from '../../core/reactions.ts';
import { id, isoDate } from '../../schema/types.ts';

/**
 * The UK National Living Wage for workers aged 21 and over, per hour, by the date it took effect (gov.uk). An offer
 * below it gets a warning, not a refusal: younger workers and apprentices have lower legal rates.
 */
export const UK_LIVING_WAGE: [from: string, perHour: number][] = [
  ['2025-04-01', 12.21],
  ['2026-04-01', 12.71],
];

export function livingWageOn(date: string): number | null {
  let rate: number | null = null;
  for (const [from, perHour] of UK_LIVING_WAGE) if (from <= date) rate = perHour;
  return rate;
}

const OFFER_ROLES = ['hr_admin', 'recruiter'];

interface OfferRow {
  id: string;
  candidate_name: string;
  title: string;
  status: string;
  start_date: string;
  respond_by: string;
  team: string;
}

/** Refuses when the candidate of this offer has another offer still open. */
async function noOtherOpenOffer(ctx: Ctx, offerId: string) {
  const [other] = await ctx.q.query(
    `select 1 from offer o join offer me on lower(me.candidate_email) = lower(o.candidate_email)
      where me.id = $1 and o.id <> me.id and o.status = 'made'`, [offerId],
  );
  if (other) throw new CommandError('CONFLICT', 'the candidate has another open offer; withdraw it first');
}

async function offerRow(ctx: Ctx, offerId: string): Promise<OfferRow> {
  return found(
    (await ctx.q.query<OfferRow>(
      `select o.id, o.candidate_name, o.title, o.status, o.start_date::text, o.respond_by::text, u.name as team
         from offer o join org_unit u on u.id = o.org_unit_id where o.id = $1`,
      [offerId],
    ))[0],
    'offer',
  );
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const money = (amount: number, currency: string) =>
  new Intl.NumberFormat('en-GB', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount);

export const makeOffer = defineCommand({
  id: 'offer.make',
  module: 'hiring',
  title: 'Make a job offer',
  description:
    "Records a job offer to a candidate: the team, job title, start date, yearly pay, weekly hours and the date they should answer by. Warns when pay is below the UK National Living Wage for the hours. HR admins and recruiters only; an agent may preview. When the candidate accepts, an HR admin gets a task to make the hire. Undo withdraws the offer while it is unanswered.",
  tier: 'human_only',
  roles: OFFER_ROLES,
  input: z.object({
    candidate_name: z.string().trim().min(1).max(200).describe("Candidate's full name."),
    candidate_email: z.email().max(200).describe("Candidate's own email address, for the offer letter."),
    org_unit_id: id('team the job is in'),
    title: z.string().trim().min(1).max(200).describe('Job title.'),
    start_date: isoDate('Proposed first day'),
    annual_salary: z.number().positive().max(10_000_000).describe('Yearly pay before tax, in the currency.'),
    currency: z.string().regex(/^[A-Z]{3}$/).default('GBP').describe('Currency code, such as GBP.'),
    hours_per_week: z.number().positive().max(48).multipleOf(0.1).default(37.5).describe('Contracted hours a week (UK working time limit 48).'),
    respond_by: isoDate('Date the candidate should answer by; leave out for a week from today').optional(),
  }),
  async plan(ctx, input) {
    const unit = found(
      (await ctx.q.query<{ name: string; archived_at: string | null }>('select name, archived_at from org_unit where id = $1', [input.org_unit_id]))[0],
      'team',
    );
    if (unit.archived_at) throw new CommandError('ARCHIVED', `team ${unit.name} is archived`);
    if (input.start_date <= ctx.today) throw new CommandError('INVALID_INPUT', 'the start date must be after today');
    const week = addDays(ctx.today, 7);
    const dayBefore = addDays(input.start_date, -1);
    const respondBy = input.respond_by ?? (week < dayBefore ? week : dayBefore);
    if (respondBy < ctx.today || respondBy >= input.start_date) {
      throw new CommandError('INVALID_INPUT', 'the answer date must be from today and before the start date');
    }
    const [open] = await ctx.q.query(
      `select 1 from offer where lower(candidate_email) = lower($1) and status = 'made'`, [input.candidate_email],
    );
    if (open) throw new CommandError('CONFLICT', `${input.candidate_name} already has an open offer; withdraw it first`);
    const hourly = input.annual_salary / (input.hours_per_week * 52);
    const floor = input.currency === 'GBP' ? livingWageOn(input.start_date) : null;
    const warnings: string[] = [];
    const checks = [
      check('You may make offers', true, 'hr_admin or recruiter'),
      check('Team is active', true, unit.name),
      check('Start date is in the future', true, input.start_date),
    ];
    if (floor !== null) {
      const ok = hourly >= floor;
      checks.push(check('Pay is at least the UK National Living Wage', ok, `£${hourly.toFixed(2)} an hour; the rate for 21 and over is £${floor.toFixed(2)}`));
      if (!ok) warnings.push(`Pay works out at £${hourly.toFixed(2)} an hour, below the National Living Wage of £${floor.toFixed(2)} for workers aged 21 and over. Check the candidate's age band or raise the offer.`);
    }
    const pay = money(input.annual_salary, input.currency);
    return {
      summary: `Offer ${input.candidate_name} ${input.title} in ${unit.name} from ${input.start_date} at ${pay} a year, ${input.hours_per_week} hours a week; answer by ${respondBy}`,
      changes: [{ entity: 'offer', note: 'new offer', after: { candidate: input.candidate_name, team: unit.name, title: input.title, start_date: input.start_date, annual_salary: input.annual_salary, currency: input.currency, respond_by: respondBy } }],
      explanation: { summary: 'An HR admin or recruiter may make an offer into an active team.', decision: 'Allowed', checks },
      warnings,
      data: { respondBy },
    };
  },
  async apply(ctx, input, plan) {
    const { respondBy } = plan.data as { respondBy: string };
    const [o] = await ctx.q.query<{ id: string }>(
      `insert into offer (candidate_name, candidate_email, org_unit_id, title, start_date, annual_salary, currency, hours_per_week, respond_by, made_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [input.candidate_name, input.candidate_email, input.org_unit_id, input.title, input.start_date, input.annual_salary, input.currency,
        input.hours_per_week, respondBy, ctx.session.person_id],
    );
    return { event_type: 'offer.made', subject_type: 'offer', subject_id: o.id };
  },
  undo: {
    description: 'Withdraws the offer, if the candidate has not answered.',
    async plan(ctx, event) {
      const o = await offerRow(ctx, event.subject_id);
      if (o.status !== 'made') throw new CommandError('ANSWERED', `the offer is ${o.status}; it can no longer be undone`);
      return {
        summary: `Withdraw the offer to ${o.candidate_name}`,
        changes: [{ entity: 'offer', id: o.id, field: 'status', before: 'made', after: 'withdrawn' }],
        explanation: { summary: 'Undoing an unanswered offer withdraws it.', decision: 'Allowed', checks: [check('Offer is unanswered', true, o.candidate_name)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const rows = await ctx.q.query(`update offer set status = 'withdrawn' where id = $1 and status = 'made' returning id`, [event.subject_id]);
      if (!rows.length) throw new CommandError('ANSWERED', 'the offer changed since the preview');
      return { event_type: 'offer.withdrawn', subject_type: 'offer', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const respondToOffer = defineCommand({
  id: 'offer.record_answer',
  module: 'hiring',
  title: "Record a candidate's answer",
  description:
    "Records that the candidate accepted or declined an offer, with an optional note (such as their reason for declining). An acceptance gives an HR admin a task to make the hire, filled in from the offer except the work email. HR admins and recruiters; an assistant may record it for them. Undo puts the offer back to unanswered and cancels the hire task if it is still open.",
  tier: 'self_service',
  roles: OFFER_ROLES,
  input: z.object({
    offer_id: id('offer'),
    answer: z.enum(['accepted', 'declined']).describe("The candidate's answer."),
    note: z.string().trim().max(1000).optional().describe('Anything they said, such as why they declined.'),
  }),
  async plan(ctx, input) {
    const o = await offerRow(ctx, input.offer_id);
    if (o.status !== 'made') throw new CommandError('NOT_OPEN', `the offer is already ${o.status}`);
    const late = ctx.today > o.respond_by;
    return {
      summary: `${o.candidate_name} ${input.answer} the offer of ${o.title} in ${o.team}`,
      changes: [{ entity: 'offer', id: o.id, field: 'status', before: 'made', after: input.answer }],
      explanation: {
        summary: input.answer === 'accepted' ? 'An acceptance goes to an HR admin to make the hire.' : 'A declined offer is closed.',
        decision: 'Allowed',
        checks: [check('Offer is open', true, o.candidate_name), check('Answered by the date asked', !late, o.respond_by)],
      },
      warnings: late ? [`The answer came after ${o.respond_by}, the date asked for.`] : [],
      data: null,
    };
  },
  async apply(ctx, input) {
    const rows = await ctx.q.query(
      `update offer set status = $2, response_note = $3, responded_at = now() where id = $1 and status = 'made' returning id`,
      [input.offer_id, input.answer, input.note ?? null],
    );
    if (!rows.length) throw new CommandError('NOT_OPEN', 'the offer changed since the preview');
    return { event_type: `offer.${input.answer}`, subject_type: 'offer', subject_id: input.offer_id, payload: { answer: input.answer } };
  },
  undo: {
    description: 'Puts the offer back to unanswered; an open hire task from the acceptance is cancelled.',
    async plan(ctx, event) {
      const o = await offerRow(ctx, event.subject_id);
      if (o.status !== event.payload.answer) throw new CommandError('CHANGED', `the offer is now ${o.status}`);
      await noOtherOpenOffer(ctx, o.id);
      // Once HR has acted on the acceptance, the hire is the record to undo, not the answer.
      const [acted] = await ctx.q.query(
        `select 1 from task where source_event_id = $1 and kind = 'offer.hire' and status in ('done', 'dismissed')`, [event.id],
      );
      if (acted) throw new CommandError('HIRE_STARTED', 'HR has already closed the hire task for this acceptance; undo the hire instead');
      return {
        summary: `Put the offer to ${o.candidate_name} back to unanswered`,
        changes: [{ entity: 'offer', id: o.id, field: 'status', before: o.status, after: 'made' }],
        explanation: { summary: 'Undoing an answer reopens the offer.', decision: 'Allowed', checks: [check('Offer still has that answer', true, o.status)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const rows = await ctx.q.query(
        `update offer set status = 'made', response_note = null, responded_at = null where id = $1 and status = $2 returning id`,
        [event.subject_id, event.payload.answer],
      );
      if (!rows.length) throw new CommandError('CHANGED', 'the offer changed since the preview');
      return { event_type: 'offer.reopened', subject_type: 'offer', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const withdrawOffer = defineCommand({
  id: 'offer.withdraw',
  module: 'hiring',
  title: 'Withdraw an offer',
  description: 'Withdraws an offer the candidate has not answered, with the reason. HR admins and recruiters only; an agent may preview. Undo reopens it.',
  tier: 'human_only',
  roles: OFFER_ROLES,
  input: z.object({ offer_id: id('offer'), reason: z.string().trim().min(1).max(1000).describe('Why it is withdrawn, for the record.') }),
  async plan(ctx, input) {
    const o = await offerRow(ctx, input.offer_id);
    if (o.status !== 'made') throw new CommandError('NOT_OPEN', `the offer is already ${o.status}`);
    return {
      summary: `Withdraw the offer to ${o.candidate_name} (${o.title})`,
      changes: [{ entity: 'offer', id: o.id, field: 'status', before: 'made', after: 'withdrawn' }],
      explanation: { summary: 'An unanswered offer may be withdrawn.', decision: 'Allowed', checks: [check('Offer is unanswered', true, o.candidate_name)] },
      data: null,
    };
  },
  async apply(ctx, input) {
    const rows = await ctx.q.query(
      `update offer set status = 'withdrawn', response_note = $2 where id = $1 and status = 'made' returning id`, [input.offer_id, input.reason],
    );
    if (!rows.length) throw new CommandError('NOT_OPEN', 'the offer changed since the preview');
    return { event_type: 'offer.withdrawn', subject_type: 'offer', subject_id: input.offer_id };
  },
  undo: {
    description: 'Reopens the offer.',
    async plan(ctx, event) {
      const o = await offerRow(ctx, event.subject_id);
      if (o.status !== 'withdrawn') throw new CommandError('CHANGED', `the offer is now ${o.status}`);
      await noOtherOpenOffer(ctx, o.id);
      return {
        summary: `Reopen the offer to ${o.candidate_name}`,
        changes: [{ entity: 'offer', id: o.id, field: 'status', before: 'withdrawn', after: 'made' }],
        explanation: { summary: 'Undoing a withdrawal reopens the offer.', decision: 'Allowed', checks: [check('Offer is withdrawn', true, o.candidate_name)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const rows = await ctx.q.query(
        `update offer set status = 'made', response_note = null where id = $1 and status = 'withdrawn' returning id`, [event.subject_id],
      );
      if (!rows.length) throw new CommandError('CHANGED', 'the offer changed since the preview');
      return { event_type: 'offer.reopened', subject_type: 'offer', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const listOffers = defineCommand({
  id: 'offer.list',
  module: 'hiring',
  title: 'See job offers',
  description: 'Lists job offers, open ones by default, with the team, pay, start date and answer date. HR admins and recruiters only.',
  tier: 'query',
  roles: OFFER_ROLES,
  input: z.object({
    status: z.enum(['made', 'accepted', 'declined', 'withdrawn', 'all']).default('made').describe('Which offers: made (waiting for an answer) by default.'),
  }),
  async plan(ctx, input) {
    const offers = await ctx.q.query<{ respond_by: string; status: string }>(
      `select o.id, o.candidate_name, o.title, u.name as team, o.start_date::text, o.annual_salary::float8 as annual_salary, o.currency,
              o.hours_per_week::float8 as hours_per_week, o.respond_by::text, o.status, o.response_note, m.display_name as made_by
         from offer o join org_unit u on u.id = o.org_unit_id join person m on m.id = o.made_by
        where ($1 = 'all' or o.status = $1)
        order by o.created_at desc limit 200`,
      [input.status],
    );
    const overdue = offers.filter((o) => o.status === 'made' && o.respond_by < ctx.today).length;
    return {
      summary: `${offers.length} offer${offers.length === 1 ? '' : 's'}${overdue ? `, ${overdue} past the answer date` : ''}`,
      changes: [],
      explanation: { summary: 'Offers are visible to HR admins and recruiters.', decision: 'Shown', checks: [] },
      data: { offers },
    };
  },
});

/** On an accepted offer, an HR admin gets a task to make the hire, with the hire already filled in. */
export const hireOnAccept: Reaction = {
  id: 'hiring.hire_on_accept',
  module: 'hiring',
  on: ['offer.accepted'],
  description: 'Gives an HR admin a task to make the hire when a candidate accepts an offer.',
  async run(r, event) {
    const [o] = await r.read<{ candidate_name: string; org_unit_id: string; title: string; start_date: string; made_by: string; team: string }>(
      `select o.candidate_name, o.org_unit_id, o.title, o.start_date::text, o.made_by, u.name as team
         from offer o join org_unit u on u.id = o.org_unit_id where o.id = $1`,
      [event.subject_id],
    );
    if (!o) return;
    // The person who made the offer if they are a current HR admin, else the onboarding journey's HR contact, else
    // the first current HR admin by name.
    const [hr] = await r.read<{ id: string }>(
      `select p.id from person p
        where 'hr_admin' = any(p.roles)
          and exists (select 1 from employment x where x.person_id = p.id and x.rescinded_at is null and (x.end_date is null or x.end_date >= $2::date))
        order by (p.id = $1) desc,
                 (p.id = (select hr_contact_person_id from journey_template where kind = 'onboarding' and retired_at is null limit 1)) desc,
                 p.display_name, p.id
        limit 1`,
      [o.made_by, r.today],
    );
    // Nobody current in HR: the person who made the offer still gets it, rather than the acceptance going nowhere.
    const assignee = hr?.id ?? o.made_by;
    const due = addDays(o.start_date, -10);
    await r.openTask({
      assignee_person_id: assignee,
      module: 'hiring',
      kind: 'offer.hire',
      title: `Hire ${o.candidate_name} as ${o.title} in ${o.team}`.slice(0, 200),
      detail: `${o.candidate_name} accepted the offer. Make the hire before ${o.start_date} so onboarding (right to work first) can start; add their work email to the hire.`,
      action: { command: 'employment.hire', input: { display_name: o.candidate_name, org_unit_id: o.org_unit_id, title: o.title, start_date: o.start_date } },
      due_date: due > r.today ? due : r.today,
    });
  },
};

export const offerCommands = [makeOffer, respondToOffer, withdrawOffer, listOffers];
