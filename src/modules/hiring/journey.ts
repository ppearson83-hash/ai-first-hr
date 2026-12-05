import { z } from 'zod';
import type { Ctx } from '../../core/command.ts';
import { CommandError, check, defineCommand, found } from '../../core/command.ts';
import type { Reaction, ReactionCtx } from '../../core/reactions.ts';
import { id } from '../../schema/types.ts';
import { UK_ONBOARDING } from './uk.ts';

const ASSIGNEES = ['hr', 'manager', 'new_joiner'] as const;
const WHO: Record<(typeof ASSIGNEES)[number], string> = { hr: 'HR', manager: 'the manager', new_joiner: 'the new joiner' };

const stepInput = z.object({
  title: z.string().trim().min(1).max(200).describe('What to do, in a few words.'),
  detail: z.string().trim().max(2000).optional().describe('Why and how, for the person doing it.'),
  assignee: z.enum(ASSIGNEES).describe("Who does it: hr (the journey's HR contact), manager (the new joiner's manager) or new_joiner."),
  due_offset_days: z.number().int().min(-365).max(365).describe('Days from the start date it is due; negative is before the start date.'),
  action: z.object({
    command: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z0-9_.]+$/).describe('The command that does the step, such as leave.request.'),
    input: z.record(z.string(), z.unknown()).optional().describe('Suggested input for that command.'),
  }).optional().describe('The command that does the step, if there is one.'),
});
export type StepInput = z.infer<typeof stepInput>;

interface Template { id: string; name: string; hr_contact_person_id: string; hr_contact: string }

async function liveTemplate(ctx: Ctx): Promise<Template | undefined> {
  const [t] = await ctx.q.query<Template>(
    `select t.id, t.name, t.hr_contact_person_id, p.display_name as hr_contact
       from journey_template t join person p on p.id = t.hr_contact_person_id
      where t.kind = 'onboarding' and t.retired_at is null`,
  );
  return t;
}

function mustBeHr(ctx: Ctx) {
  if (!ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only an HR admin can change the onboarding journey');
}

/** The step and whether its journey is retired. */
async function stepRow(ctx: Ctx, stepId: string) {
  return found(
    (await ctx.q.query<{ title: string; removed_at: string | null; retired_at: string | null }>(
      `select s.title, s.removed_at, t.retired_at from journey_step s join journey_template t on t.id = s.template_id where s.id = $1`, [stepId],
    ))[0],
    'step',
  );
}

function describeStep(s: StepInput): string {
  const when = s.due_offset_days === 0 ? 'on the start date'
    : `${Math.abs(s.due_offset_days)} day${Math.abs(s.due_offset_days) === 1 ? '' : 's'} ${s.due_offset_days < 0 ? 'before' : 'after'} the start date`;
  return `${WHO[s.assignee]}: ${s.title}, due ${when}`;
}

async function insertStep(ctx: Ctx, templateId: string, position: number, s: StepInput): Promise<string> {
  const [row] = await ctx.q.query<{ id: string }>(
    `insert into journey_step (template_id, position, title, detail, assignee, due_offset_days, action)
     values ($1, $2, $3, $4, $5, $6, $7::text::jsonb) returning id`,
    [templateId, position, s.title, s.detail ?? null, s.assignee, s.due_offset_days, s.action ? JSON.stringify(s.action) : null],
  );
  return row.id;
}

export const createJourney = defineCommand({
  id: 'journey.create',
  module: 'hiring',
  title: 'Set up the onboarding journey',
  description:
    "Sets up the organisation's onboarding journey: the steps HR, the manager and the new joiner do around a start date. Leave out steps to use the UK default (right to work, written statement, payroll, first week, check-ins, pension, probation). From then on every hire opens these steps as tasks in each person's inbox. HR admins only. Undo retires the journey; tasks already opened stay.",
  tier: 'self_service',
  roles: ['hr_admin'],
  input: z.object({
    name: z.string().trim().min(1).max(120).optional().describe('Name of the journey; UK onboarding for the default steps, otherwise Onboarding.'),
    hr_contact_person_id: id('HR person who gets the HR steps; leave out to use yourself').optional(),
    steps: z.array(stepInput).min(1).max(100).optional().describe('The steps, in order. Leave out for the UK default.'),
  }),
  async plan(ctx, input) {
    const live = await liveTemplate(ctx);
    if (live) throw new CommandError('CONFLICT', `the organisation already has an onboarding journey (${live.name}); add or remove its steps instead`);
    const contactId = input.hr_contact_person_id ?? ctx.session.person_id;
    const contact = found(
      (await ctx.q.query<{ display_name: string; roles: string[] }>('select display_name, roles from person where id = $1', [contactId]))[0],
      'HR contact',
    );
    if (!contact.roles.includes('hr_admin')) throw new CommandError('NOT_HR', `${contact.display_name} is not an HR admin, so cannot be the HR contact`);
    const steps = input.steps ?? UK_ONBOARDING;
    const name = input.name ?? (input.steps ? 'Onboarding' : 'UK onboarding');
    return {
      summary: `Set up "${name}" with ${steps.length} steps; HR steps go to ${contact.display_name}`,
      changes: [
        { entity: 'journey_template', note: 'new journey', after: { name, hr_contact: contact.display_name } },
        ...steps.map((s) => ({ entity: 'journey_step', note: describeStep(s), after: s.title })),
      ],
      explanation: {
        summary: 'An HR admin may set up the onboarding journey when the organisation has none.',
        decision: 'Allowed',
        checks: [
          check('You are an HR admin', true, 'role hr_admin'),
          check('No onboarding journey yet', true, 'none live'),
          check('HR contact is an HR admin', true, contact.display_name),
        ],
      },
      warnings: input.steps ? [] : ['Using the UK default steps.'],
      data: { contactId, steps, name },
    };
  },
  async apply(ctx, input, plan) {
    const { contactId, steps, name } = plan.data as { contactId: string; steps: StepInput[]; name: string };
    const [t] = await ctx.q.query<{ id: string }>(
      `insert into journey_template (kind, name, hr_contact_person_id) values ('onboarding', $1, $2) returning id`, [name, contactId],
    );
    for (const [i, s] of steps.entries()) await insertStep(ctx, t.id, i + 1, s);
    return { event_type: 'journey.created', subject_type: 'journey_template', subject_id: t.id, payload: { steps: steps.length } };
  },
  undo: {
    description: 'Retires the journey, so new hires get no onboarding tasks from it. Tasks already opened stay.',
    async plan(ctx, event) {
      mustBeHr(ctx);
      const t = found(
        (await ctx.q.query<{ name: string; retired_at: string | null }>('select name, retired_at from journey_template where id = $1', [event.subject_id]))[0],
        'journey',
      );
      if (t.retired_at) throw new CommandError('ALREADY_UNDONE', 'the journey is already retired');
      return {
        summary: `Retire "${t.name}"`,
        changes: [{ entity: 'journey_template', id: event.subject_id, field: 'retired_at', before: null, after: 'now' }],
        explanation: { summary: 'Undoing the set-up retires the journey.', decision: 'Allowed', checks: [check('Journey is live', true, t.name)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const rows = await ctx.q.query('update journey_template set retired_at = now() where id = $1 and retired_at is null returning id', [event.subject_id]);
      if (!rows.length) throw new CommandError('ALREADY_UNDONE', 'the journey is already retired');
      return { event_type: 'journey.retired', subject_type: 'journey_template', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const addStep = defineCommand({
  id: 'journey.add_step',
  module: 'hiring',
  title: 'Add an onboarding step',
  description:
    'Adds a step to the onboarding journey, at the end or at a position. Hires from now on get it; people already onboarding do not. HR admins only. Undo takes the step out again.',
  tier: 'self_service',
  roles: ['hr_admin'],
  input: stepInput.extend({
    position: z.number().int().min(1).max(1000).optional().describe('Where it goes, counting from 1; leave out to add it at the end.'),
  }),
  async plan(ctx, input) {
    const t = await liveTemplate(ctx);
    if (!t) throw new CommandError('NO_JOURNEY', 'there is no onboarding journey yet; set one up with journey.create');
    // One change to a journey at a time, so two additions cannot take the same place.
    await ctx.q.query('select 1 from journey_template where id = $1 for update', [t.id]);
    const live = await ctx.q.query<{ position: number }>(
      'select position from journey_step where template_id = $1 and removed_at is null order by position, created_at', [t.id],
    );
    const [{ last }] = await ctx.q.query<{ last: number }>(
      'select coalesce(max(position), 0)::int as last from journey_step where template_id = $1', [t.id],
    );
    const shown = Math.min(input.position ?? live.length + 1, live.length + 1);
    // Stored positions also hold removed steps, so a step put back returns to its place; take the slot of the step now shown there.
    const slot = shown <= live.length ? live[shown - 1].position : last + 1;
    if (slot > 1000 || (slot <= last && last + 1 > 1000)) throw new CommandError('TOO_MANY', 'the journey has too many steps');
    return {
      summary: `Add step ${shown} to "${t.name}": ${describeStep(input)}`,
      changes: [{ entity: 'journey_step', note: 'new step', after: { position: shown, title: input.title, assignee: input.assignee, due_offset_days: input.due_offset_days } }],
      explanation: { summary: 'An HR admin may change the onboarding journey.', decision: 'Allowed', checks: [check('You are an HR admin', true, 'role hr_admin')] },
      data: { templateId: t.id, position: slot },
    };
  },
  async apply(ctx, input, plan) {
    const { templateId, position } = plan.data as { templateId: string; position: number };
    // Make room: later steps, removed ones included, move down one.
    await ctx.q.query(`update journey_step set position = position + 1 where template_id = $1 and position >= $2`, [templateId, position]);
    const stepId = await insertStep(ctx, templateId, position, input);
    return { event_type: 'journey.step_added', subject_type: 'journey_step', subject_id: stepId, payload: { template_id: templateId } };
  },
  undo: {
    description: 'Takes the step out of the journey.',
    async plan(ctx, event) {
      mustBeHr(ctx);
      const s = await stepRow(ctx, event.subject_id);
      if (s.retired_at) throw new CommandError('RETIRED', 'the step belongs to a retired journey');
      if (s.removed_at) throw new CommandError('ALREADY_UNDONE', 'the step is already out of the journey');
      return {
        summary: `Take "${s.title}" out of the journey`,
        changes: [{ entity: 'journey_step', id: event.subject_id, field: 'removed_at', before: null, after: 'now' }],
        explanation: { summary: 'Undoing an added step takes it out.', decision: 'Allowed', checks: [check('Step is in the journey', true, s.title)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const rows = await ctx.q.query('update journey_step set removed_at = now() where id = $1 and removed_at is null returning id', [event.subject_id]);
      if (!rows.length) throw new CommandError('ALREADY_UNDONE', 'the step is already out of the journey');
      return { event_type: 'journey.step_removed', subject_type: 'journey_step', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const removeStep = defineCommand({
  id: 'journey.remove_step',
  module: 'hiring',
  title: 'Remove an onboarding step',
  description:
    'Takes a step out of the onboarding journey. Hires from now on do not get it; tasks already opened stay. HR admins only. Undo puts it back.',
  tier: 'self_service',
  roles: ['hr_admin'],
  input: z.object({ step_id: id('step to remove (from journey.show)') }),
  async plan(ctx, input) {
    const s = await stepRow(ctx, input.step_id);
    if (s.removed_at) throw new CommandError('NOT_IN_JOURNEY', 'the step is already out of the journey');
    if (s.retired_at) throw new CommandError('RETIRED', 'the step belongs to a retired journey');
    return {
      summary: `Remove "${s.title}" from the onboarding journey`,
      changes: [{ entity: 'journey_step', id: input.step_id, field: 'removed_at', before: null, after: 'now' }],
      explanation: { summary: 'An HR admin may change the onboarding journey.', decision: 'Allowed', checks: [check('You are an HR admin', true, 'role hr_admin'), check('Step is in the journey', true, s.title)] },
      data: null,
    };
  },
  async apply(ctx, input) {
    const rows = await ctx.q.query('update journey_step set removed_at = now() where id = $1 and removed_at is null returning id', [input.step_id]);
    if (!rows.length) throw new CommandError('NOT_IN_JOURNEY', 'the step changed since the preview');
    return { event_type: 'journey.step_removed', subject_type: 'journey_step', subject_id: input.step_id };
  },
  undo: {
    description: 'Puts the step back in the journey, in its old place.',
    async plan(ctx, event) {
      mustBeHr(ctx);
      const s = await stepRow(ctx, event.subject_id);
      if (s.retired_at) throw new CommandError('RETIRED', 'the step belongs to a retired journey');
      if (!s.removed_at) throw new CommandError('ALREADY_UNDONE', 'the step is already in the journey');
      return {
        summary: `Put "${s.title}" back in the journey`,
        changes: [{ entity: 'journey_step', id: event.subject_id, field: 'removed_at', before: s.removed_at, after: null }],
        explanation: { summary: 'Undoing a removal puts the step back.', decision: 'Allowed', checks: [check('Step is out of the journey', true, s.title)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const rows = await ctx.q.query('update journey_step set removed_at = null where id = $1 and removed_at is not null returning id', [event.subject_id]);
      if (!rows.length) throw new CommandError('ALREADY_UNDONE', 'the step is already in the journey');
      return { event_type: 'journey.step_restored', subject_type: 'journey_step', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
    },
  },
});

export const setHrContact = defineCommand({
  id: 'journey.set_hr_contact',
  module: 'hiring',
  title: 'Change the HR contact for onboarding',
  description: 'Names the HR admin who gets the HR steps of every new hire from now on. Tasks already opened keep their assignee. HR admins only. Undo restores the previous contact.',
  tier: 'self_service',
  roles: ['hr_admin'],
  input: z.object({ person_id: id('HR admin who gets the HR steps') }),
  async plan(ctx, input) {
    const t = await liveTemplate(ctx);
    if (!t) throw new CommandError('NO_JOURNEY', 'there is no onboarding journey yet; set one up with journey.create');
    const p = found(
      (await ctx.q.query<{ display_name: string; roles: string[] }>('select display_name, roles from person where id = $1', [input.person_id]))[0],
      'person',
    );
    if (!p.roles.includes('hr_admin')) throw new CommandError('NOT_HR', `${p.display_name} is not an HR admin`);
    if (input.person_id === t.hr_contact_person_id) throw new CommandError('NO_CHANGE', `${p.display_name} is already the HR contact`);
    return {
      summary: `HR steps for new hires go to ${p.display_name} instead of ${t.hr_contact}`,
      changes: [{ entity: 'journey_template', id: t.id, field: 'hr_contact_person_id', before: t.hr_contact_person_id, after: input.person_id }],
      explanation: { summary: 'An HR admin may change the HR contact.', decision: 'Allowed', checks: [check('You are an HR admin', true, 'role hr_admin'), check('New contact is an HR admin', true, p.display_name)] },
      data: { templateId: t.id, before: t.hr_contact_person_id },
    };
  },
  async apply(ctx, input, plan) {
    const { templateId, before } = plan.data as { templateId: string; before: string };
    const rows = await ctx.q.query(
      'update journey_template set hr_contact_person_id = $2 where id = $1 and hr_contact_person_id = $3 and retired_at is null returning id',
      [templateId, input.person_id, before],
    );
    if (!rows.length) throw new CommandError('CONFLICT', 'the journey changed since the preview');
    return { event_type: 'journey.hr_contact_set', subject_type: 'journey_template', subject_id: templateId, payload: { before, after: input.person_id } };
  },
  undo: {
    description: 'Gives the HR steps back to the previous contact, if they are still an HR admin.',
    async plan(ctx, event) {
      mustBeHr(ctx);
      const { before, after } = event.payload as { before: string; after: string };
      const [t] = await ctx.q.query<{ hr_contact_person_id: string; retired_at: string | null }>(
        'select hr_contact_person_id, retired_at from journey_template where id = $1', [event.subject_id]);
      if (!t || t.retired_at) throw new CommandError('RETIRED', 'the journey is retired');
      if (t.hr_contact_person_id !== after) throw new CommandError('CHANGED', 'the HR contact has changed again since; set it directly');
      const p = found((await ctx.q.query<{ display_name: string; roles: string[] }>('select display_name, roles from person where id = $1', [before]))[0], 'person');
      if (!p.roles.includes('hr_admin')) throw new CommandError('NOT_HR', `${p.display_name} is no longer an HR admin`);
      return {
        summary: `HR steps go back to ${p.display_name}`,
        changes: [{ entity: 'journey_template', id: event.subject_id, field: 'hr_contact_person_id', before: after, after: before }],
        explanation: { summary: 'Undoing restores the previous HR contact.', decision: 'Allowed', checks: [check('Previous contact is an HR admin', true, p.display_name)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const { before, after } = event.payload as { before: string; after: string };
      const rows = await ctx.q.query(
        'update journey_template set hr_contact_person_id = $2 where id = $1 and hr_contact_person_id = $3 and retired_at is null returning id',
        [event.subject_id, before, after]);
      if (!rows.length) throw new CommandError('CHANGED', 'the HR contact changed since the preview');
      return { event_type: 'journey.hr_contact_set', subject_type: 'journey_template', subject_id: event.subject_id, payload: { before: after, after: before, reverses_event_id: event.id } };
    },
  },
});

export const showJourney = defineCommand({
  id: 'journey.show',
  module: 'hiring',
  title: 'See the onboarding journey',
  description: 'Shows the onboarding journey every new hire gets: each step, who does it and when it is due relative to the start date.',
  tier: 'query',
  input: z.object({}),
  async plan(ctx) {
    const t = await liveTemplate(ctx);
    if (!t) {
      return {
        summary: 'No onboarding journey yet',
        changes: [],
        explanation: { summary: 'An HR admin can set one up with journey.create (the UK default needs no input).', decision: 'Shown', checks: [] },
        data: { journey: null as { id: string; name: string; hr_contact: string } | null, steps: [] as Record<string, unknown>[] },
      };
    }
    const steps = await ctx.q.query(
      `select id, (row_number() over (order by position, created_at))::int as position, title, detail, assignee, due_offset_days, action
         from journey_step where template_id = $1 and removed_at is null order by position, created_at`, [t.id],
    );
    return {
      summary: `"${t.name}": ${steps.length} steps; HR steps go to ${t.hr_contact}`,
      changes: [],
      explanation: { summary: 'The live onboarding journey.', decision: 'Shown', checks: [] },
      data: { journey: { id: t.id, name: t.name, hr_contact: t.hr_contact }, steps },
    };
  },
});

export const onboardingProgress = defineCommand({
  id: 'journey.progress',
  module: 'hiring',
  title: 'See onboarding progress',
  description:
    "Shows the onboarding tasks for a new joiner: what is done, what is open and what is overdue. HR admins see every step; anyone else sees only the steps that are theirs. Leave out person_id for your own onboarding.",
  tier: 'query',
  input: z.object({ person_id: id('new joiner; leave out for yourself').optional() }),
  async plan(ctx, input) {
    const who = input.person_id ?? ctx.session.person_id;
    const person = found((await ctx.q.query<{ display_name: string }>('select display_name from person where id = $1', [who]))[0], 'person');
    const tasks = await ctx.q.query<{ status: string; overdue: boolean }>(
      `select t.id, t.title, t.status, t.due_date::text, a.display_name as assignee,
              (t.status = 'open' and t.due_date < $2::date) as overdue
         from task t join person a on a.id = t.assignee_person_id
        where t.about_person_id = $1 and t.kind = 'onboarding.step' and t.status <> 'cancelled'
        order by t.due_date, t.created_at`,
      [who, ctx.today],
    );
    const done = tasks.filter((t) => t.status === 'done').length;
    const dismissed = tasks.filter((t) => t.status === 'dismissed').length;
    const overdue = tasks.filter((t) => t.overdue).length;
    const seesAll = ctx.session.roles.includes('hr_admin');
    return {
      summary: `${person.display_name}: ${done} of ${seesAll ? '' : 'your '}${tasks.length} onboarding steps done${dismissed ? `, ${dismissed} dismissed` : ''}${overdue ? `, ${overdue} overdue` : ''}`,
      changes: [],
      explanation: {
        summary: seesAll ? 'As an HR admin you see every step.' : 'You see only the steps assigned to you.',
        decision: 'Shown',
        checks: [],
      },
      data: { person: person.display_name, tasks },
    };
  },
});

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function maxDate(a: string, b: string): string {
  return a > b ? a : b;
}

/** On a hire, opens one task per step of the live onboarding journey, dated from the start date. */
export const onboardOnHire: Reaction = {
  id: 'hiring.onboard_on_hire',
  module: 'hiring',
  on: ['employment.hired'],
  description: 'Opens the onboarding journey as tasks for HR, the manager and the new joiner when someone is hired.',
  async run(r: ReactionCtx, event) {
    const [t] = await r.read<{ id: string; hr_contact_person_id: string }>(
      `select id, hr_contact_person_id from journey_template where kind = 'onboarding' and retired_at is null`,
    );
    if (!t) return;
    // The HR contact must still be an HR admin; otherwise the first HR admin by name covers, and the task says so.
    const [hr] = await r.read<{ id: string; is_contact: boolean }>(
      `select p.id, p.id = $1 as is_contact from person p
        where 'hr_admin' = any(p.roles)
          and exists (select 1 from employment x where x.person_id = p.id and x.rescinded_at is null and (x.end_date is null or x.end_date >= $2::date))
        order by (p.id = $1) desc, p.display_name, p.id limit 1`,
      [t.hr_contact_person_id, r.today],
    );
    const hrId = hr?.id ?? t.hr_contact_person_id;
    const hrCover = hr && !hr.is_contact ? ' (the HR contact for onboarding is no longer a current HR admin; please set a new one with journey.set_hr_contact)' : '';
    const [e] = await r.read<{ person_id: string; org_unit_id: string; start_date: string; display_name: string }>(
      `select e.person_id, e.org_unit_id, e.start_date::text, p.display_name
         from employment e join person p on p.id = e.person_id where e.id = $1`,
      [event.subject_id],
    );
    // Someone who started more than a month ago is being recorded, not joining: no onboarding journey.
    if (!e || addDays(e.start_date, 30) < r.today) return;
    // The nearest manager above the new joiner, as for leave; HR covers a team with nobody above it.
    const [m] = await r.read<{ id: string }>(
      `with recursive up as (
         select id, parent_id, manager_person_id, 0 as depth from org_unit where id = $1
         union all
         select u.id, u.parent_id, u.manager_person_id, up.depth + 1 from org_unit u join up on u.id = up.parent_id where up.depth < 50
       )
       select manager_person_id as id from up where manager_person_id is not null and manager_person_id <> $2 order by depth limit 1`,
      [e.org_unit_id, e.person_id],
    );
    const steps = await r.read<StepInput & { action: StepInput['action'] | null; detail: string | null }>(
      `select title, detail, assignee, due_offset_days, action from journey_step
        where template_id = $1 and removed_at is null order by position, created_at`,
      [t.id],
    );
    for (const s of steps) {
      const assignee = s.assignee === 'hr' ? hrId
        : s.assignee === 'manager' ? (m?.id ?? hrId)
        : e.person_id;
      const forName = s.assignee === 'new_joiner' ? '' : ` for ${e.display_name}`;
      const cover = s.assignee === 'manager' && !m ? ' (their team has no manager, so this is with HR)'
        : s.assignee === 'hr' ? hrCover : '';
      await r.openTask({
        assignee_person_id: assignee,
        about_person_id: e.person_id,
        module: 'hiring',
        kind: 'onboarding.step',
        title: `${s.title}${forName}`.slice(0, 200),
        detail: s.detail || cover ? `${s.detail ?? ''}${cover}`.trim().slice(0, 2000) : null,
        action: s.action ?? null,
        // A hire entered late (or back-dated) does not open steps that are overdue from the start: due today at the earliest.
        due_date: maxDate(addDays(e.start_date, s.due_offset_days), r.today),
      });
    }
  },
};

export const journeyCommands = [createJourney, addStep, removeStep, setHrContact, showJourney, onboardingProgress];
