import { z } from 'zod';
import { CommandError, check, defineCommand, found } from '../core/command.ts';
import { id, isoDate } from '../schema/types.ts';

interface HireData {
  plans: { id: string; code: string; annual_days: number }[];
}

export const hire = defineCommand({
  id: 'employment.hire',
  module: 'employment',
  title: 'Hire a person',
  description:
    'Adds a person and their employment in a team with a job title and start date, and grants each leave plan\'s yearly days. HR admins only; an agent may preview. Undo rescinds the hire while no leave has been taken.',
  tier: 'human_only',
  roles: ['hr_admin'],
  input: z.object({
    display_name: z.string().trim().min(1).max(200).describe('Name shown to colleagues.'),
    work_email: z.email().max(200).describe('Work email address, unique in the organisation.'),
    org_unit_id: id('team they join'),
    title: z.string().trim().min(1).max(200).describe('Job title.'),
    start_date: isoDate('First day of employment'),
  }),
  async plan(ctx, input) {
    const unit = found(
      (await ctx.q.query<{ name: string; archived_at: string | null; manager: string | null }>(
        `select u.name, u.archived_at, m.display_name as manager from org_unit u
           left join person m on m.id = u.manager_person_id where u.id = $1`,
        [input.org_unit_id],
      ))[0],
      'team',
    );
    if (unit.archived_at) throw new CommandError('ARCHIVED', `team ${unit.name} is archived`);
    const [dupe] = await ctx.q.query('select 1 from person where lower(work_email) = lower($1)', [input.work_email]);
    if (dupe) throw new CommandError('CONFLICT', `${input.work_email} is already in use in this organisation`);
    const plans = (await ctx.q.query<{ id: string; code: string; annual_days: string }>('select id, code, annual_days from leave_plan order by code')).map(
      (p) => ({ ...p, annual_days: Number(p.annual_days) }),
    );
    const warnings = unit.manager ? [] : [`${unit.name} has no manager, so leave requests from this person will need an HR admin`];
    return {
      summary: `Hire ${input.display_name} as ${input.title} in ${unit.name} from ${input.start_date}`,
      changes: [
        { entity: 'person', note: 'new person', after: { display_name: input.display_name, work_email: input.work_email } },
        { entity: 'employment', note: 'new employment', after: { team: unit.name, title: input.title, start_date: input.start_date } },
        ...plans.map((p) => ({ entity: 'leave_ledger', note: `grant ${p.annual_days} days of ${p.code}`, after: p.annual_days })),
      ],
      explanation: {
        summary: 'An HR admin may hire into an active team.',
        decision: 'Allowed',
        checks: [
          check('You are an HR admin', true, 'role hr_admin'),
          check('Team is active', true, unit.name),
          check('Work email is unused', true, input.work_email),
          check('Team has a manager to approve leave', Boolean(unit.manager), unit.manager ?? 'none'),
        ],
      },
      warnings,
      data: { plans } satisfies HireData,
    };
  },
  async apply(ctx, input, plan) {
    const [p] = await ctx.q.query<{ id: string }>(
      `insert into person (display_name, work_email) values ($1, $2) returning id`, [input.display_name, input.work_email],
    );
    const [e] = await ctx.q.query<{ id: string }>(
      `insert into employment (person_id, org_unit_id, title, start_date) values ($1, $2, $3, $4) returning id`,
      [p.id, input.org_unit_id, input.title, input.start_date],
    );
    for (const pl of (plan.data as HireData).plans) {
      await ctx.q.query(
        `insert into leave_ledger (employment_id, person_id, plan_id, entry_type, days, effective_date, note)
         values ($1, $2, $3, 'grant', $4, $5, 'yearly grant at hire')`,
        [e.id, p.id, pl.id, pl.annual_days, input.start_date],
      );
    }
    return { event_type: 'employment.hired', subject_type: 'employment', subject_id: e.id, subject_person_id: p.id, payload: { person_id: p.id } };
  },
  undo: {
    description: 'Rescinds the hire: the employment is marked rescinded and its leave grants are reversed. Refused once leave has been requested.',
    async plan(ctx, event) {
      if (!ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only an HR admin can undo a hire');
      const e = found(
        (await ctx.q.query<{ rescinded_at: string | null; display_name: string }>(
          `select e.rescinded_at, p.display_name from employment e join person p on p.id = e.person_id where e.id = $1`, [event.subject_id],
        ))[0],
        'employment',
      );
      if (e.rescinded_at) throw new CommandError('ALREADY_UNDONE', 'hire is already rescinded');
      const [req] = await ctx.q.query(`select 1 from leave_request where employment_id = $1 and status <> 'cancelled'`, [event.subject_id]);
      if (req) throw new CommandError('IN_USE', `${e.display_name} has leave requests; cancel them first`);
      return {
        summary: `Rescind the hire of ${e.display_name}`,
        changes: [{ entity: 'employment', id: event.subject_id, field: 'rescinded_at', before: null, after: 'now' }],
        explanation: {
          summary: 'Undoing a hire rescinds it and reverses its leave grants.',
          decision: 'Allowed',
          checks: [check('No leave requested yet', true, 'none open')],
        },
        data: null,
      };
    },
    async apply(ctx, event) {
      await ctx.q.query('update employment set rescinded_at = now() where id = $1', [event.subject_id]);
      await ctx.q.query(
        `insert into leave_ledger (employment_id, person_id, plan_id, entry_type, days, effective_date, reverses_line_id, note)
         select employment_id, person_id, plan_id, 'reversal', -days, effective_date, id, 'hire rescinded'
           from leave_ledger l where employment_id = $1 and entry_type = 'grant'
            and not exists (select 1 from leave_ledger r where r.reverses_line_id = l.id)`,
        [event.subject_id],
      );
      return { event_type: 'employment.hired.undone', subject_type: 'employment', subject_id: event.subject_id, subject_person_id: event.subject_person_id, payload: { reverses_event_id: event.id } };
    },
  },
});
