import { z } from 'zod';
import { CommandError, check, defineCommand, found } from '../core/command.ts';
import { id } from '../schema/types.ts';

export const createUnit = defineCommand({
  id: 'org.create_unit',
  module: 'org',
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
