import { z } from 'zod';
import { CommandError, check, defineCommand, found } from '../core/command.ts';
import { id } from '../schema/types.ts';

interface TaskRow {
  id: string;
  source_event_id?: string | null;
  assignee_person_id: string;
  title: string;
  status: string;
  closed_by: string | null;
  closed_note: string | null;
  closed_at: string | null;
}

/** The shared inbox: everything any module asks of the signed-in person, in one list. */
export const myTasks = defineCommand({
  id: 'task.mine',
  module: 'core',
  title: 'What needs me',
  description:
    'Lists the open tasks for you from every module (approvals, feedback to give, onboarding steps), soonest due first, each with the command that does it. An assistant should start the day here.',
  tier: 'query',
  input: z.object({
    include_closed: z.boolean().default(false).describe('Also list tasks closed in the last 30 days.'),
    module: z.string().optional().describe('Only tasks from this module, such as growth.'),
  }),
  async plan(ctx, input) {
    const tasks = await ctx.q.query(
      `select t.id, t.module, t.kind, t.title, t.detail, t.action, t.due_date::text, t.status, t.created_at::text,
              p.display_name as about
         from task t left join person p on p.id = t.about_person_id
        where t.assignee_person_id = $1
          and (t.status = 'open' or ($2 and t.closed_at > now() - interval '30 days'))
          and ($3::text is null or t.module = $3)
        order by (t.status = 'open') desc, t.due_date nulls last, t.created_at
        limit 200`,
      [ctx.session.person_id, input.include_closed, input.module ?? null],
    );
    return {
      summary: `${tasks.length} task${tasks.length === 1 ? '' : 's'}`,
      changes: [],
      explanation: { summary: 'Tasks assigned to you, from every module.', decision: 'Shown', checks: [] },
      data: { tasks },
    };
  },
});

export const closeTask = defineCommand({
  id: 'task.close',
  module: 'core',
  title: 'Close a task',
  description:
    'Marks one of your tasks done or dismissed, with an optional note. Closing a task does not do the work: run the task\'s action command for that. Undo reopens it.',
  tier: 'self_service',
  input: z.object({
    task_id: id('task'),
    outcome: z.enum(['done', 'dismissed']).default('done').describe('done when the work is finished; dismissed when it is not needed.'),
    note: z.string().trim().max(1000).optional().describe('Why, for the record.'),
  }),
  async plan(ctx, input) {
    const t = found(
      (await ctx.q.query<TaskRow>('select id, assignee_person_id, title, status from task where id = $1 for update', [input.task_id]))[0],
      'task',
    );
    if (t.status !== 'open') throw new CommandError('NOT_OPEN', `the task is already ${t.status}`);
    const mine = t.assignee_person_id === ctx.session.person_id;
    if (!mine && !ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only the assignee or an HR admin can close a task');
    return {
      summary: `Mark "${t.title}" ${input.outcome}`,
      changes: [{ entity: 'task', id: t.id, field: 'status', before: 'open', after: input.outcome }],
      explanation: {
        summary: mine ? 'You may close your own tasks.' : 'An HR admin may close any task.',
        decision: 'Allowed',
        checks: [check('Task is open', true, t.title), check(mine ? 'Task is yours' : 'You are an HR admin', true, mine ? 'assignee' : 'hr_admin')],
      },
      data: t.assignee_person_id,
    };
  },
  async apply(ctx, input, plan) {
    const done = await ctx.q.query(
      `update task set status = $2, closed_by = $3, closed_note = $4, closed_at = now() where id = $1 and status = 'open' returning id`,
      [input.task_id, input.outcome, ctx.session.person_id, input.note ?? null],
    );
    if (!done.length) throw new CommandError('NOT_OPEN', 'the task was closed by someone else first');
    // About the assignee, so they see in their feed when someone else (an HR admin) closed their task.
    return { event_type: 'task.closed', subject_type: 'task', subject_id: input.task_id, subject_person_id: plan.data, payload: { outcome: input.outcome } };
  },
  undo: {
    description: 'Reopens the task, if it is still closed.',
    async plan(ctx, event) {
      const t = found(
        (await ctx.q.query<TaskRow & { source_undone: boolean }>(
          `select id, title, status, app_task_source_undone(id) as source_undone from task where id = $1 for update`, [event.subject_id]))[0],
        'task',
      );
      if (t.status === 'open') throw new CommandError('ALREADY_UNDONE', 'the task is already open');
      if (t.status === 'cancelled' || t.source_undone) throw new CommandError('SOURCE_UNDONE', 'what opened this task has been undone, so it stays closed');
      return {
        summary: `Reopen "${t.title}"`,
        changes: [{ entity: 'task', id: t.id, field: 'status', before: t.status, after: 'open' }],
        explanation: { summary: 'Undoing a close reopens the task.', decision: 'Allowed', checks: [check('Task is closed', true, t.status)] },
        data: null,
      };
    },
    async apply(ctx, event) {
      const [row] = await ctx.q.query<{ assignee_person_id: string }>(
        `update task set status = 'open', closed_by = null, closed_note = null, closed_at = null
          where id = $1 and status in ('done', 'dismissed') returning assignee_person_id`, [event.subject_id]);
      if (!row) throw new CommandError('ALREADY_UNDONE', 'the task is no longer closed');
      return { event_type: 'task.reopened', subject_type: 'task', subject_id: event.subject_id, subject_person_id: row.assignee_person_id };
    },
  },
});

export const taskCommands = [myTasks, closeTask];
