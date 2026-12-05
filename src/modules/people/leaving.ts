import { z } from 'zod';
import { CommandError, check, defineCommand, found, type Check } from '../../core/command.ts';
import { id, isoDate } from '../../schema/types.ts';

/**
 * Ending employment, UK rules first. The leaving date goes on the core employment row (employment.end_date), which
 * every module reads: the Time lane pro-rates holiday to it, and the employment.ended event is there for the Hiring
 * lane's offboarding to react to. Why the person left, and the notice, stay in this lane's employment_end table, seen only by
 * the person and HR admins.
 *
 * UK statutory minimum notice (Employment Rights Act 1996, s.86), after a month's continuous employment:
 * - from the employer: one week, or one week for each complete year once employed two years or more, up to 12 weeks;
 * - from the employee: one week.
 * A contract may give more; this checks only the legal minimum. Short notice is not refused: it is shown, with what
 * usually follows (pay in lieu of notice, or the employer agreeing to waive it).
 */

export const REASONS = ['resignation', 'retirement', 'dismissal', 'gross_misconduct', 'redundancy', 'end_of_contract', 'mutual_agreement'] as const;
type Reason = (typeof REASONS)[number];

/** Who gives notice for each reason, or nobody when no statutory notice applies. */
const GIVER: Record<Reason, 'employee' | 'employer' | null> = {
  resignation: 'employee', retirement: 'employee', dismissal: 'employer', redundancy: 'employer',
  gross_misconduct: null, end_of_contract: null, mutual_agreement: null,
};

const days = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** Complete years and whether a full month has passed, from the start date to the date notice is given. */
export function service(start: string, on: string): { years: number; month: boolean } {
  const [y, m, d] = start.split('-').map(Number);
  const [oy, om, od] = on.split('-').map(Number);
  const years = oy - y - (om < m || (om === m && od < d) ? 1 : 0);
  const months = (oy - y) * 12 + (om - m) - (od < d ? 1 : 0);
  return { years: Math.max(0, years), month: months >= 1 };
}

/** UK statutory minimum notice in weeks, for who gives it, after the given service. */
export function statutoryNoticeWeeks(giver: 'employee' | 'employer' | null, s: { years: number; month: boolean }): number {
  if (!giver || !s.month) return 0;
  if (giver === 'employee') return 1;
  return s.years < 2 ? 1 : Math.min(12, s.years);
}

interface EmpRow { id: string; person_id: string; display_name: string; start_date: string; end_date: string | null; title: string }
interface EndData { employment_id: string; person_id: string; statutory_days: number; short_days: number }

export const endEmployment = defineCommand({
  id: 'employment.end',
  module: 'people',
  title: 'End employment',
  description:
    "Records that someone is leaving: their last day, the reason and when notice was given. Checks the UK statutory minimum notice (one week from the employee; from the employer one week, or a week per full year after two years, up to 12) and says if notice is short. Sets the leaving date colleagues and other modules see; the reason stays with the person and HR. HR admins only; an agent may preview. Undo reinstates the employment.",
  tier: 'human_only',
  roles: ['hr_admin'],
  input: z.object({
    person_id: id('person who is leaving'),
    reason: z.enum(REASONS).describe('Why they are leaving: resignation, retirement, dismissal, gross_misconduct (no notice), redundancy, end_of_contract or mutual_agreement.'),
    last_day: isoDate('Last day of employment'),
    notice_given_on: isoDate('Day notice was given; defaults to today').optional(),
    note: z.string().trim().max(1000).optional().describe('Anything HR should know, kept with the record. The leaver can see it; colleagues cannot.'),
  }),
  async plan(ctx, input) {
    const e = found((await ctx.q.query<EmpRow>(
      `select e.id, e.person_id, p.display_name, e.start_date::text, e.end_date::text, e.title
         from employment e join person p on p.id = e.person_id
        where e.person_id = $1 and e.rescinded_at is null and (e.end_date is null or e.end_date >= $2::date)
        order by (e.start_date <= $2::date) desc, e.start_date desc limit 1 for update of e`, [input.person_id, ctx.today]))[0], 'current employment');
    if (e.end_date) throw new CommandError('ALREADY_ENDING', `${e.display_name} already has a last day of ${e.end_date}; undo that first to change it`);
    const given = input.notice_given_on ?? ctx.today;
    if (given > ctx.today) throw new CommandError('INVALID', 'notice cannot be given in the future; record it on the day it is given');
    if (given < e.start_date) throw new CommandError('INVALID', `notice was given before they started on ${e.start_date}`);
    if (input.last_day < given) throw new CommandError('INVALID', `the last day ${input.last_day} is before notice was given on ${given}`);
    const giver = GIVER[input.reason];
    const s = service(e.start_date, given);
    const weeks = statutoryNoticeWeeks(giver, s);
    const statutory = weeks * 7;
    const actual = days(given, input.last_day);
    const short = Math.max(0, statutory - actual);
    const checks: Check[] = [
      check('You are an HR admin', true, 'role hr_admin'),
      check('Employment is current', true, `${e.title}, since ${e.start_date}`),
      check('Service when notice was given', true, s.month ? `${s.years} complete year${s.years === 1 ? '' : 's'}` : 'under a month, so no statutory notice'),
      check(`UK statutory minimum notice${giver ? ` from the ${giver}` : ''}`, short === 0,
        giver ? `${weeks} week${weeks === 1 ? '' : 's'}; ${actual} day${actual === 1 ? '' : 's'} given${short ? `, ${short} short` : ''}` : `none for ${input.reason.replace(/_/g, ' ')}`),
    ];
    const warnings: string[] = [];
    if (short && giver === 'employer') warnings.push(`Notice is ${short} days short of the statutory minimum: pay in lieu of notice for the shortfall, or move the last day to ${addDays(given, statutory)}`);
    if (short && giver === 'employee') warnings.push(`Notice is ${short} days short of the statutory week: the company may agree to waive it`);
    // Redundancy pay and unfair dismissal look at service on the effective date of termination: the last day, pushed
    // out to the end of statutory notice when the employer gave less (ERA 1996 s.97(2), s.145(5)).
    const edt = giver === 'employer' && short ? addDays(given, statutory) : input.last_day;
    // A period "ending with" that date counts the day itself (ERA s.211), so measure to the day after.
    const atEnd = service(e.start_date, addDays(edt, 1));
    if (input.reason === 'redundancy') {
      const qualifies = atEnd.years >= 2;
      checks.push(check('Qualifies for statutory redundancy pay (information, not a refusal)', qualifies, qualifies ? `${atEnd.years} years' service at the end` : 'under two years\' service at the end'));
      if (qualifies) warnings.push('They qualify for statutory redundancy pay (two or more years\' service); Reward works out the amount');
    }
    if (input.reason === 'dismissal' || input.reason === 'gross_misconduct') {
      warnings.push(atEnd.years >= 2 ? 'After two years they can claim unfair dismissal: make sure a fair process was followed and recorded' : 'Make sure the reason and process are recorded');
    }
    if (input.last_day < ctx.today) warnings.push(`The last day ${input.last_day} is in the past: this records a leaver after the fact`);
    return {
      summary: `${e.display_name} leaves on ${input.last_day} (${input.reason.replace(/_/g, ' ')})`,
      changes: [
        { entity: 'employment', id: e.id, field: 'end_date', before: null, after: input.last_day },
        { entity: 'employment_end', note: 'why and how they left (person and HR only)', after: { reason: input.reason, notice_given_on: given, statutory_notice_days: statutory } },
      ],
      explanation: {
        summary: 'An HR admin may end a current employment. UK statutory minimum notice is checked; short notice is shown, not refused.',
        decision: short ? 'Allowed, notice short' : 'Allowed',
        checks,
      },
      warnings,
      data: { employment_id: e.id, person_id: e.person_id, statutory_days: statutory, short_days: short } satisfies EndData,
    };
  },
  async apply(ctx, input, plan) {
    const d = plan.data as EndData;
    const done = await ctx.q.query('update employment set end_date = $2 where id = $1 and end_date is null and rescinded_at is null returning id', [d.employment_id, input.last_day]);
    if (!done.length) throw new CommandError('CONFLICT', 'the employment changed while this was being recorded');
    await ctx.q.query(
      `insert into employment_end (employment_id, person_id, reason, notice_given_on, last_day, statutory_notice_days, notice_short_days, note)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [d.employment_id, d.person_id, input.reason, input.notice_given_on ?? ctx.today, input.last_day, d.statutory_days, d.short_days, input.note ?? null]);
    // The reason is not in the payload: other modules need to know someone is leaving and when, not why. (The runner
    // still records the command's input, reason included, on the event; reactions should use the payload only.)
    return { event_type: 'employment.ended', subject_type: 'employment', subject_id: d.employment_id, subject_person_id: d.person_id, payload: { last_day: input.last_day } };
  },
  undo: {
    description: 'Reinstates the employment: clears the leaving date and marks the leaving record undone.',
    async plan(ctx, event) {
      if (!ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only an HR admin can reinstate an employment');
      const e = found((await ctx.q.query<{ end_date: string | null; display_name: string; rescinded_at: string | null; person_id: string; start_date: string }>(
        `select e.end_date::text, p.display_name, e.rescinded_at, e.person_id, e.start_date::text
           from employment e join person p on p.id = e.person_id where e.id = $1 for update of e`,
        [event.subject_id]))[0], 'employment');
      if (e.rescinded_at) throw new CommandError('RESCINDED', `${e.display_name}'s hire was undone, so there is nothing to reinstate`);
      if (!e.end_date) throw new CommandError('ALREADY_UNDONE', `${e.display_name} has no leaving date`);
      const [later] = await ctx.q.query(
        'select 1 from employment where person_id = $1 and id <> $2 and rescinded_at is null and start_date > $3::date', [e.person_id, event.subject_id, e.start_date]);
      if (later) throw new CommandError('IN_USE', `${e.display_name} has a later job; reinstating this one would overlap it`);
      return {
        summary: `Reinstate ${e.display_name}: clear the last day ${e.end_date}`,
        changes: [{ entity: 'employment', id: event.subject_id, field: 'end_date', before: e.end_date, after: null }],
        explanation: { summary: 'Undoing a leaver reinstates the employment.', decision: 'Allowed', checks: [check('You are an HR admin', true, 'role hr_admin')] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const done = await ctx.q.query('update employment set end_date = null where id = $1 and rescinded_at is null returning id', [event.subject_id]);
      if (!done.length) throw new CommandError('CONFLICT', 'the employment changed while this was being undone');
      await ctx.q.query('update employment_end set undone_at = now() where employment_id = $1 and undone_at is null', [event.subject_id]);
      return { event_type: 'employment.ended.undone', subject_type: 'employment', subject_id: event.subject_id, subject_person_id: event.subject_person_id };
    },
  },
});

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const leavingCommands = [endEmployment];
