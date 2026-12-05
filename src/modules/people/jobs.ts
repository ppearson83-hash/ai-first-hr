import { z } from 'zod';
import { CommandError, check, defineCommand, found, type Check, type Ctx } from '../../core/command.ts';
import { id, isoDate } from '../../schema/types.ts';

/**
 * Job changes: a promotion, a move to another team, a new title or a demotion. The core employment row keeps its id
 * and takes the new title and team, so leave balances and everything else tied to the employment carry on; the
 * job_change table keeps the history. A manager proposes a change for someone in their team, which puts a task with
 * the change ready to submit in front of HR; an HR admin makes it. Pay is the Reward lane's: it can react to
 * employment.changed. Changes are recorded on or after the day they take effect (scheduled changes come later).
 */

export const KINDS = ['promotion', 'transfer', 'title_change', 'demotion'] as const;

interface EmpRow { id: string; person_id: string; display_name: string; org_unit_id: string; team: string; title: string; start_date: string }

/** The person's current employment, locked. */
async function currentJob(ctx: Ctx, person_id: string, lock: boolean): Promise<EmpRow> {
  const rows = await ctx.q.query<EmpRow>(
    `select e.id, e.person_id, p.display_name, e.org_unit_id, u.name as team, e.title, e.start_date::text
       from employment e join person p on p.id = e.person_id join org_unit u on u.id = e.org_unit_id
      where e.person_id = $1 and e.rescinded_at is null and e.start_date <= $2::date and (e.end_date is null or e.end_date >= $2::date)
      order by e.start_date desc ${lock ? 'for update of e' : ''}`, [person_id, ctx.today]);
  if (rows.length > 1) throw new CommandError('AMBIGUOUS', `${rows[0].display_name} has ${rows.length} current jobs; change them one at a time through HR`);
  return found(rows[0], 'current employment');
}

const changeInput = z.object({
  person_id: id('person whose job changes'),
  kind: z.enum(KINDS).describe('promotion, transfer (another team), title_change or demotion.'),
  title: z.string().trim().min(1).max(200).optional().describe('New job title; leave out to keep the current one.'),
  org_unit_id: id('team they move to; leave out to stay in their team').optional(),
  effective_date: isoDate('Day the change takes effect; defaults to today, and cannot be in the future').optional(),
  reason: z.string().trim().max(1000).optional().describe('Why, for the record. The person and their manager can see it.'),
});
type ChangeInput = z.infer<typeof changeInput>;

interface ChangePlan { emp: EmpRow; to_unit: string; to_team: string; to_title: string; effective: string; checks: Check[]; warnings: string[] }

/** Works out and checks a change; shared by the proposal and the change itself, so a proposal can't be one HR will refuse. */
async function planChange(ctx: Ctx, input: ChangeInput, lock: boolean): Promise<ChangePlan> {
  const emp = await currentJob(ctx, input.person_id, lock);
  const effective = input.effective_date ?? ctx.today;
  if (effective > ctx.today) throw new CommandError('INVALID', 'record a change on or after the day it takes effect; scheduled changes are not supported yet');
  if (effective < emp.start_date) throw new CommandError('INVALID', `${emp.display_name} started on ${emp.start_date}, after ${effective}`);
  const [last] = await ctx.q.query<{ d: string }>(
    'select max(effective_date)::text as d from job_change where employment_id = $1 and undone_at is null', [emp.id]);
  if (last?.d && effective < last.d) throw new CommandError('INVALID', `a later change already took effect on ${last.d}; changes are recorded in order`);
  const to_title = input.title ?? emp.title;
  let to_unit = emp.org_unit_id;
  let to_team = emp.team;
  const warnings: string[] = [];
  if (input.org_unit_id && input.org_unit_id !== emp.org_unit_id) {
    const u = found((await ctx.q.query<{ name: string; archived_at: string | null; manager_person_id: string | null }>(
      'select name, archived_at, manager_person_id from org_unit where id = $1', [input.org_unit_id]))[0], 'team');
    if (u.archived_at) throw new CommandError('ARCHIVED', `team ${u.name} is archived`);
    to_unit = input.org_unit_id;
    to_team = u.name;
    if (!u.manager_person_id) warnings.push(`${u.name} has no manager, so their requests will need an HR admin`);
  }
  const moved = to_unit !== emp.org_unit_id;
  const retitled = to_title !== emp.title;
  if (!moved && !retitled) throw new CommandError('NO_CHANGE', `${emp.display_name} is already ${emp.title} in ${emp.team}`);
  if (input.kind === 'transfer' && !moved) throw new CommandError('INVALID', 'a transfer needs a different team (org_unit_id)');
  if (input.kind !== 'transfer' && !retitled) throw new CommandError('INVALID', `a ${input.kind.replace('_', ' ')} needs a new title`);
  if (input.kind === 'demotion') warnings.push('A demotion usually needs the person\'s agreement or a fair process: record why');
  if (effective < ctx.today) warnings.push(`This records a change that took effect on ${effective}`);
  const checks = [
    check('Employment is current', true, `${emp.title} in ${emp.team}`),
    check('Something changes', true, [retitled && `title to ${to_title}`, moved && `team to ${to_team}`].filter(Boolean).join(', ')),
    check('In date order', true, last?.d ? `after ${last.d}` : 'first change'),
  ];
  return { emp, to_unit, to_team, to_title, effective, checks, warnings };
}

interface ApplyData { employment_id: string; person_id: string; from_unit: string; to_unit: string; from_title: string; to_title: string; effective: string }

export const changeJob = defineCommand({
  id: 'employment.change',
  module: 'people',
  title: 'Change a job',
  description:
    "Promotes, moves to another team, retitles or demotes someone, from today or a past date. The employment keeps its id, so leave and other records carry on; the change goes in their job history. HR admins only; an agent may preview. Managers propose with job_change.propose. Undo puts the previous title and team back if nothing changed since.",
  tier: 'human_only',
  roles: ['hr_admin'],
  input: changeInput,
  async plan(ctx, input) {
    if (input.person_id === ctx.session.person_id) throw new CommandError('FORBIDDEN', 'you cannot change your own job; another HR admin does that');
    const c = await planChange(ctx, input, true);
    return {
      summary: `${c.emp.display_name}: ${input.kind.replace('_', ' ')} to ${c.to_title} in ${c.to_team}, from ${c.effective}`,
      changes: [
        ...(c.to_title !== c.emp.title ? [{ entity: 'employment', id: c.emp.id, field: 'title', before: c.emp.title, after: c.to_title }] : []),
        ...(c.to_unit !== c.emp.org_unit_id ? [{ entity: 'employment', id: c.emp.id, field: 'org_unit_id', before: c.emp.team, after: c.to_team }] : []),
        { entity: 'job_change', note: 'job history', after: { kind: input.kind, effective_date: c.effective } },
      ],
      explanation: { summary: 'An HR admin may change a current job.', decision: 'Allowed', checks: [check('You are an HR admin', true, 'role hr_admin'), ...c.checks] },
      warnings: c.warnings,
      data: { employment_id: c.emp.id, person_id: c.emp.person_id, from_unit: c.emp.org_unit_id, to_unit: c.to_unit, from_title: c.emp.title, to_title: c.to_title, effective: c.effective } satisfies ApplyData,
    };
  },
  async apply(ctx, input, plan) {
    const d = plan.data as ApplyData;
    const done = await ctx.q.query(
      'update employment set title = $2, org_unit_id = $3 where id = $1 and title = $4 and org_unit_id = $5 returning id',
      [d.employment_id, d.to_title, d.to_unit, d.from_title, d.from_unit]);
    if (!done.length) throw new CommandError('CONFLICT', 'the job changed while this was being recorded');
    const [row] = await ctx.q.query<{ id: string }>(
      `insert into job_change (employment_id, person_id, kind, effective_date, from_org_unit_id, to_org_unit_id, from_title, to_title, reason)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [d.employment_id, d.person_id, input.kind, d.effective, d.from_unit, d.to_unit, d.from_title, d.to_title, input.reason ?? null]);
    return {
      event_type: 'employment.changed', subject_type: 'employment', subject_id: d.employment_id, subject_person_id: d.person_id,
      payload: { job_change_id: row.id, kind: input.kind, effective_date: d.effective, org_unit_id: d.to_unit, title: d.to_title, from_org_unit_id: d.from_unit },
    };
  },
  undo: {
    description: 'Puts the previous title and team back and marks the change undone, if the job has not changed since.',
    async plan(ctx, event) {
      if (!ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only an HR admin can undo a job change');
      const jc = found((await ctx.q.query<{ id: string; employment_id: string; from_title: string; to_title: string; from_org_unit_id: string; to_org_unit_id: string; undone_at: string | null }>(
        'select id, employment_id, from_title, to_title, from_org_unit_id, to_org_unit_id, undone_at from job_change where id = $1 for update',
        [event.payload.job_change_id]))[0], 'job change');
      if (jc.undone_at) throw new CommandError('ALREADY_UNDONE', 'the change is already undone');
      if (event.subject_person_id === ctx.session.person_id) throw new CommandError('FORBIDDEN', 'you cannot undo a change to your own job; another HR admin does that');
      // Undo only the latest standing change, so the history always matches the job.
      const [later] = await ctx.q.query(
        `select 1 from job_change l, job_change j where j.id = $1 and l.employment_id = j.employment_id and l.id <> j.id
            and l.undone_at is null and (l.effective_date, l.created_at) > (j.effective_date, j.created_at)`, [jc.id]);
      if (later) throw new CommandError('CHANGED_SINCE', 'a later change stands; undo that first, or make a new change');
      const [e] = await ctx.q.query<{ title: string; org_unit_id: string; archived: boolean }>(
        `select e.title, e.org_unit_id, u.archived_at is not null as archived from employment e join org_unit u on u.id = $2
          where e.id = $1 and e.rescinded_at is null for update of e`,
        [jc.employment_id, jc.from_org_unit_id]);
      if (!e || e.title !== jc.to_title || e.org_unit_id !== jc.to_org_unit_id) throw new CommandError('CHANGED_SINCE', 'the job has changed since; make a new change instead');
      if (e.archived) throw new CommandError('ARCHIVED', 'their previous team is archived; make a new change instead');
      return {
        summary: `Put back ${jc.from_title}${jc.from_org_unit_id !== jc.to_org_unit_id ? ' and the previous team' : ''}`,
        changes: [{ entity: 'employment', id: jc.employment_id, field: 'title, org_unit_id', before: jc.to_title, after: jc.from_title }],
        explanation: { summary: 'Undoing a job change restores the previous job.', decision: 'Allowed', checks: [check('Unchanged since', true, jc.to_title)] },
        data: jc,
      };
    },
    async apply(ctx, event, plan) {
      const jc = plan.data as { id: string; employment_id: string; from_title: string; to_title: string; from_org_unit_id: string; to_org_unit_id: string };
      const done = await ctx.q.query(
        'update employment set title = $2, org_unit_id = $3 where id = $1 and title = $4 and org_unit_id = $5 returning id',
        [jc.employment_id, jc.from_title, jc.from_org_unit_id, jc.to_title, jc.to_org_unit_id]);
      if (!done.length) throw new CommandError('CONFLICT', 'the job changed while this was being undone');
      await ctx.q.query('update job_change set undone_at = now() where id = $1', [jc.id]);
      return {
        event_type: 'employment.changed.undone', subject_type: 'employment', subject_id: jc.employment_id, subject_person_id: event.subject_person_id,
        payload: { job_change_id: jc.id, org_unit_id: jc.from_org_unit_id, title: jc.from_title },
      };
    },
  },
});

export const proposeJobChange = defineCommand({
  id: 'job_change.propose',
  module: 'people',
  title: 'Propose a job change',
  description:
    "A manager proposes a promotion, move, new title or demotion for someone in their team. It is checked as HR would check it, then an HR admin gets a task with the change ready to preview and submit (employment.change), and closes the task once done. Nothing changes until HR does it. Undo withdraws the proposal and cancels the task.",
  tier: 'self_service',
  input: changeInput,
  async plan(ctx, input) {
    const [{ manages }] = await ctx.q.query<{ manages: boolean }>('select people_is_manager_of($1) as manages', [input.person_id]);
    const hr = ctx.session.roles.includes('hr_admin');
    if (!manages && !hr) throw new CommandError('FORBIDDEN', 'only their manager (or HR) can propose a change to someone\'s job');
    if (input.person_id === ctx.session.person_id) throw new CommandError('FORBIDDEN', 'you cannot propose a change to your own job; ask your manager');
    const c = await planChange(ctx, input, false);
    const [admin] = await ctx.q.query<{ id: string; display_name: string }>(
      `select p.id, p.display_name from person p
        where 'hr_admin' = any(p.roles) and p.id <> $1 and p.id <> $3
          and exists (select 1 from employment x where x.person_id = p.id and x.rescinded_at is null and x.start_date <= $2::date
                        and (x.end_date is null or x.end_date >= $2::date))
        order by p.display_name, p.id limit 1`, [input.person_id, ctx.today, ctx.session.person_id]);
    if (!admin) throw new CommandError('NO_APPROVER', 'there is no current HR admin to send this to');
    return {
      summary: `Propose to ${admin.display_name}: ${c.emp.display_name}, ${input.kind.replace('_', ' ')} to ${c.to_title} in ${c.to_team}`,
      changes: [{ entity: 'task', note: `for ${admin.display_name} (HR) to make the change`, after: { command: 'employment.change' } }],
      explanation: {
        summary: 'A manager proposes; an HR admin decides and makes the change.',
        decision: `Goes to ${admin.display_name}`,
        checks: [check(manages ? 'You manage their team' : 'You are an HR admin', true, manages ? 'manager' : 'role hr_admin'), ...c.checks],
      },
      warnings: c.warnings,
      data: { admin_id: admin.id, employment_id: c.emp.id, person_id: c.emp.person_id, name: c.emp.display_name, effective: c.effective },
    };
  },
  async apply(ctx, input, plan) {
    const d = plan.data as { admin_id: string; employment_id: string; person_id: string; name: string; effective: string };
    // Without a date from the proposer, HR's change takes effect on the day HR makes it, not the day it was proposed.
    const suggested: Record<string, unknown> = { person_id: input.person_id, kind: input.kind };
    if (input.effective_date) suggested.effective_date = input.effective_date;
    if (input.title) suggested.title = input.title;
    if (input.org_unit_id) suggested.org_unit_id = input.org_unit_id;
    if (input.reason) suggested.reason = input.reason;
    return {
      // Not about the person in the event log's sense: they should not see a proposal before HR decides it.
      event_type: 'job_change.proposed', subject_type: 'employment', subject_id: d.employment_id, subject_person_id: null,
      payload: { kind: input.kind },
      tasks: [{
        assignee_person_id: d.admin_id, about_person_id: d.person_id, module: 'people', kind: 'job_change.decide',
        title: `Decide a proposed ${input.kind.replace('_', ' ')} for ${d.name}`,
        detail: input.reason ? `Reason given: ${input.reason}` : null,
        action: { command: 'employment.change', input: suggested },
        due_date: addDays(ctx.today, 5),
      }],
    };
  },
  undo: {
    description: 'Withdraws the proposal; the platform cancels the task it opened.',
    async plan(ctx, event) {
      // The person the proposal is about can see its event, but only whoever proposed it (or HR) may withdraw it.
      if (event.actor_person_id !== ctx.session.person_id && !ctx.session.roles.includes('hr_admin')) {
        throw new CommandError('FORBIDDEN', 'only whoever proposed the change, or HR, can withdraw it');
      }
      const [acted] = await ctx.q.query(
        `select 1 from job_change j join event_log e on e.id = $2
          where j.employment_id = $1 and j.undone_at is null and j.created_at >= e.recorded_at`, [event.subject_id, event.id]);
      if (acted) throw new CommandError('HR_ACTED', 'HR has changed the job since this was proposed; undo that change instead');
      return {
        summary: 'Withdraw the proposed job change',
        changes: [{ entity: 'task', note: 'the HR task is cancelled' }],
        explanation: { summary: 'Undoing a proposal withdraws it.', decision: 'Allowed', checks: [check('Proposal was made', true, String(event.payload.kind))] },
        data: null,
      };
    },
    async apply(_ctx, event) {
      return { event_type: 'job_change.proposed.undone', subject_type: 'employment', subject_id: event.subject_id, subject_person_id: null };
    },
  },
});

export const jobHistory = defineCommand({
  id: 'job_change.history',
  module: 'people',
  title: 'Job history',
  description: "Lists a person's job changes, newest first: promotions, moves, new titles. You see your own; a manager sees their team's; HR sees everyone's.",
  tier: 'query',
  input: z.object({ person_id: id('person; leave out for yourself').optional() }),
  async plan(ctx, input) {
    const pid = input.person_id ?? ctx.session.person_id;
    const p = found((await ctx.q.query<{ display_name: string }>('select display_name from person where id = $1', [pid]))[0], 'person');
    const [{ manages }] = await ctx.q.query<{ manages: boolean }>('select people_is_manager_of($1) as manages', [pid]);
    if (pid !== ctx.session.person_id && !manages && !ctx.session.roles.includes('hr_admin')) {
      throw new CommandError('FORBIDDEN', `only ${p.display_name}, their manager or HR can see their job history`);
    }
    const changes = await ctx.q.query(
      `select j.id, j.kind, j.effective_date::text, j.from_title, j.to_title, fu.name as from_team, tu.name as to_team, j.reason
         from job_change j join org_unit fu on fu.id = j.from_org_unit_id join org_unit tu on tu.id = j.to_org_unit_id
        join employment e on e.id = j.employment_id
        where j.person_id = $1 and j.undone_at is null and e.rescinded_at is null order by j.effective_date desc, j.created_at desc`, [pid]);
    return {
      summary: `${changes.length} job change${changes.length === 1 ? '' : 's'} for ${p.display_name}`,
      changes: [],
      explanation: { summary: 'The person, their manager and HR see job history.', decision: 'Shown', checks: [] },
      data: { person: p.display_name, changes },
    };
  },
});

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const jobCommands = [changeJob, proposeJobChange, jobHistory];
