import { z } from 'zod';
import type { CommandDef, Ctx, StoredEvent } from '../core/command.ts';
import { CommandError, check, defineCommand, found } from '../core/command.ts';
import { entities } from '../schema/entities.ts';
import { id } from '../schema/types.ts';

type GetRegistry = () => Map<string, CommandDef>;

const EVENT_COLUMNS = `id, seq, event_type, subject_type, subject_id, subject_person_id, command, input, payload,
  reverses_event_id, actor_person_id`;

export function jsonSchemaOf(schema: z.ZodTypeAny) {
  return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
}

/** Someone other than the person who switched an agent off may switch it on only as an HR admin. */
function mayReenable(ctx: Ctx, disabledBy: string | null) {
  if (disabledBy && disabledBy !== ctx.session.person_id && !ctx.session.roles.includes('hr_admin')) {
    throw new CommandError('FORBIDDEN', 'someone else switched this agent off; an HR admin must switch it on');
  }
}

export function coreCommands(getRegistry: GetRegistry) {
  const undo = defineCommand({
    id: 'core.undo',
    module: 'core',
    title: 'Undo a change',
    description:
      'Reverses an applied change by its event id, using that command\'s own undo. The undo is a new event pointing at the original; nothing is edited. Each change can be undone once, an undo cannot itself be undone, and an agent may only preview.',
    tier: 'human_only',
    input: z.object({ event_id: id('event to undo') }),
    async plan(ctx, input) {
      const ev = found((await ctx.q.query<StoredEvent>(`select ${EVENT_COLUMNS} from event_log where id = $1`, [input.event_id]))[0], 'event');
      if (ev.reverses_event_id) throw new CommandError('UNDO_OF_UNDO', 'this event is itself an undo; make the change again instead');
      const [done] = await ctx.q.query('select 1 from event_log where reverses_event_id = $1', [ev.id]);
      if (done) throw new CommandError('ALREADY_UNDONE', 'this change was already undone');
      const def = getRegistry().get(ev.command);
      if (!def?.undo) throw new CommandError('NO_UNDO', `${ev.command} has no undo`);
      const p = await def.undo.plan(ctx, ev);
      return { ...p, data: { event: ev, inner: p } };
    },
    async apply(ctx, _input, plan) {
      const { event, inner } = plan.data as { event: StoredEvent; inner: Parameters<NonNullable<CommandDef['undo']>['apply']>[2] };
      const spec = await getRegistry().get(event.command)!.undo!.apply(ctx, event, inner);
      return { ...spec, payload: { ...spec.payload, reverses_event_id: event.id } };
    },
    undo: {
      description: 'An undo cannot be undone; make the change again instead.',
      async plan() {
        throw new CommandError('UNDO_OF_UNDO', 'an undo cannot be undone; make the change again instead');
      },
      async apply() {
        throw new CommandError('UNDO_OF_UNDO', 'an undo cannot be undone');
      },
    },
  });

  const explain = defineCommand({
    id: 'core.explain',
    module: 'core',
    title: 'Explain a decision',
    description: 'Returns why an event happened: the rule and version, each check and its outcome, who acted and through which agent.',
    tier: 'query',
    input: z.object({ event_id: id('event') }),
    async plan(ctx, input) {
      const ev = found(
        (await ctx.q.query<Record<string, unknown> & { explanation: { summary: string } }>(
          `select e.id, e.seq, e.event_type, e.command, e.explanation, e.rationale, e.reverses_event_id, e.recorded_at::text,
                  a.display_name as actor, g.name as via_agent
             from event_log e left join person a on a.id = e.actor_person_id left join agent g on g.id = e.via_agent_id
            where e.id = $1`,
          [input.event_id],
        ))[0],
        'event',
      );
      return {
        summary: ev.explanation.summary,
        changes: [],
        explanation: { summary: 'Explanations are stored with each event when it is written.', decision: 'Shown', checks: [] },
        data: ev,
      };
    },
  });

  const feed = defineCommand({
    id: 'events.feed',
    module: 'core',
    title: 'Read the event feed',
    description: 'Lists events after a position, oldest first, that you may see. Pass the last seq you read to continue.',
    tier: 'query',
    input: z.object({
      after_seq: z.number().int().min(0).default(0).describe('Return events after this position.'),
      limit: z.number().int().min(1).max(200).default(50).describe('Most events to return.'),
    }),
    async plan(ctx, input) {
      const events = await ctx.q.query<{ seq: string }>(
        `select seq, id, event_type, subject_type, subject_id, command, explanation->>'decision' as decision,
                reverses_event_id, recorded_at::text
           from event_log where seq > $1 order by seq limit $2`,
        [input.after_seq, input.limit],
      );
      const rows = events.map((e) => ({ ...e, seq: Number(e.seq) }));
      return {
        summary: `${rows.length} event${rows.length === 1 ? '' : 's'}`,
        changes: [],
        explanation: { summary: 'You see the events you acted in, that are about you, or all of them as an HR admin.', decision: 'Shown', checks: [] },
        data: { events: rows, next_after_seq: rows.length ? rows[rows.length - 1].seq : input.after_seq },
      };
    },
  });

  const describe = defineCommand({
    id: 'core.describe',
    module: 'core',
    title: 'Describe the system',
    description: 'Lists every command with its fields, tier, roles and undo, and every record type with its fields. Start here.',
    tier: 'query',
    input: z.object({ module: z.string().optional().describe('Only this module, such as time. Core commands are on every module.') }),
    async plan(_ctx, input) {
      const known = new Set([...getRegistry().values()].map((c) => c.module));
      if (input.module && !known.has(input.module)) {
        throw new CommandError('UNKNOWN_MODULE', `no module ${input.module}; modules are ${[...known].sort().join(', ')}`);
      }
      const commands = [...getRegistry().values()]
        .filter((c) => !input.module || c.module === input.module || c.module === 'core')
        .map((c) => ({
          id: c.id, module: c.module, title: c.title, description: c.description, tier: c.tier, roles: c.roles ?? ['any'],
          undo: c.undo?.description ?? null, input: jsonSchemaOf(c.input),
        }));
      const records = Object.fromEntries(Object.entries(entities).map(([k, v]) => [k, jsonSchemaOf(v)]));
      return {
        summary: `${commands.length} commands, ${Object.keys(records).length} record types`,
        changes: [],
        explanation: { summary: 'Generated from the typed schema at runtime.', decision: 'Shown', checks: [] },
        data: {
          conventions: {
            dry_run: 'Every command previews by default. Send dry_run: false to submit.',
            idempotency_key: 'Send the same key when retrying a submit; you get the first result back.',
            tiers: { query: 'reads only', self_service: 'a person or their agent may submit', rule_completed: 'a rule may approve, otherwise a named person decides', human_only: 'an agent may only preview' },
          },
          commands,
          records,
        },
      };
    },
  });

  const killSwitch = defineCommand({
    id: 'agent.set_kill_switch',
    module: 'core',
    title: 'Switch an agent off or on',
    description: "Turns an agent's kill switch on (it can do nothing, not even preview) or off. The agent's owner or an HR admin may switch it off; once an HR admin has switched it off, only an HR admin may switch it on. Undo restores the previous state under the same rule.",
    tier: 'human_only',
    input: z.object({
      agent_id: id('agent'),
      off: z.boolean().describe('true switches the agent off; false lets it act again.'),
      reason: z.string().trim().min(1).max(300).describe('Why.'),
    }),
    async plan(ctx, input) {
      const a = found(
        (await ctx.q.query<{ name: string; owner_person_id: string; disabled_at: string | null; disabled_reason: string | null; disabled_by: string | null }>(
          'select name, owner_person_id, disabled_at::text, disabled_reason, disabled_by from agent where id = $1 for update', [input.agent_id],
        ))[0],
        'agent',
      );
      const owner = a.owner_person_id === ctx.session.person_id;
      if (!owner && !ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only the agent\'s owner or an HR admin');
      if (!input.off) mayReenable(ctx, a.disabled_by);
      return {
        summary: `${input.off ? 'Switch off' : 'Switch on'} agent ${a.name}`,
        changes: [{ entity: 'agent', id: input.agent_id, field: 'disabled', before: Boolean(a.disabled_at), after: input.off }],
        explanation: { summary: 'Owners and HR admins control the kill switch.', decision: 'Allowed', checks: [check('You own the agent or are an HR admin', true, owner ? 'owner' : 'hr_admin')] },
        data: { before: { disabled_at: a.disabled_at, disabled_reason: a.disabled_reason, disabled_by: a.disabled_by } },
      };
    },
    async apply(ctx, input, plan) {
      await ctx.q.query(
        `update agent set disabled_at = case when $2 then now() end, disabled_reason = case when $2 then $3 end,
           disabled_by = case when $2 then $4::uuid end where id = $1`,
        [input.agent_id, input.off, input.reason, ctx.session.person_id],
      );
      return { event_type: input.off ? 'agent.switched_off' : 'agent.switched_on', subject_type: 'agent', subject_id: input.agent_id, payload: plan.data as Record<string, unknown> };
    },
    undo: {
      description: 'Restores the kill switch to what it was before.',
      async plan(ctx, event) {
        const a = found((await ctx.q.query<{ owner_person_id: string; disabled_by: string | null }>('select owner_person_id, disabled_by from agent where id = $1 for update', [event.subject_id]))[0], 'agent');
        if (a.owner_person_id !== ctx.session.person_id && !ctx.session.roles.includes('hr_admin')) throw new CommandError('FORBIDDEN', 'only the agent\'s owner or an HR admin');
        const before = (event.payload as { before: { disabled_at: string | null; disabled_by?: string | null } }).before;
        if (!before.disabled_at) mayReenable(ctx, a.disabled_by);
        return {
          summary: `Restore agent to ${before.disabled_at ? 'off' : 'on'}`,
          changes: [{ entity: 'agent', id: event.subject_id, field: 'disabled', after: Boolean(before.disabled_at) }],
          explanation: { summary: 'Undo restores the previous state.', decision: 'Allowed', checks: [] },
          data: before,
        };
      },
      async apply(ctx, event, plan) {
        const b = plan.data as { disabled_at: string | null; disabled_reason: string | null; disabled_by?: string | null };
        await ctx.q.query('update agent set disabled_at = $2::timestamptz, disabled_reason = $3, disabled_by = $4::uuid where id = $1',
          [event.subject_id, b.disabled_at, b.disabled_reason, b.disabled_by ?? null]);
        return { event_type: 'agent.kill_switch_restored', subject_type: 'agent', subject_id: event.subject_id, payload: { reverses_event_id: event.id } };
      },
    },
  });

  return [undo, explain, feed, describe, killSwitch];
}
