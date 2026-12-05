import type { Queryable } from './db.ts';
import type { Ctx, StoredEvent } from './command.ts';
import { CommandError } from './command.ts';

/**
 * Cross-module reactions: module B reacts to an event module A wrote (a hire opens onboarding tasks, 360 feedback
 * given opens a review task) without A knowing B exists. A reaction runs inside the same transaction as the command
 * that wrote the event, as the same signed-in person, so it is audited with that event and rolls back with it.
 *
 * The contract: a reaction may read (through RLS, as the person) and may open tasks. It never writes other tables;
 * anything more is a command a person or a flow submits. Undoing the event cancels the tasks it opened.
 */
export interface TaskSpec {
  assignee_person_id: string;
  about_person_id?: string | null;
  module: string;
  kind: string;
  title: string;
  detail?: string | null;
  /** The command that does the work, with suggested input, so an assistant can preview it in one step. */
  action?: { command: string; input?: Record<string, unknown> } | null;
  due_date?: string | null;
}

export interface ReactionCtx {
  /** Reads only: a statement that is not a select (or with ... select) is refused. */
  read: Queryable['query'];
  session: Ctx['session'];
  today: string;
  openTask(spec: TaskSpec): Promise<string>;
}

export interface Reaction {
  /** module.name, unique. */
  id: string;
  module: string;
  /** Event types this reacts to, such as employment.hired. */
  on: string[];
  description: string;
  run(rctx: ReactionCtx, event: StoredEvent): Promise<void>;
}

export const reactions: Reaction[] = [];

export function registerReaction(r: Reaction) {
  if (reactions.some((x) => x.id === r.id)) throw new Error(`duplicate reaction ${r.id}`);
  reactions.push(r);
}

/**
 * Opens a task tied to the event that caused it. Commands don't call this: they return `tasks` on their EventSpec and
 * the runner opens them after the event is written. Reactions call it through ReactionCtx. The id is made here so no
 * read-back is needed (the assignee may be someone the caller cannot see tasks of).
 */
export async function openTask(q: Queryable, spec: TaskSpec, source_event_id: string): Promise<string> {
  const id = crypto.randomUUID();
  await q.query(
    `insert into task (id, assignee_person_id, about_person_id, module, kind, title, detail, action, source_event_id, due_date)
     values ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $9, $10)`,
    [id, spec.assignee_person_id, spec.about_person_id ?? null, spec.module, spec.kind, spec.title, spec.detail ?? null,
      spec.action ? JSON.stringify(spec.action) : null, source_event_id, spec.due_date ?? null],
  );
  return id;
}

const READ_ONLY = /^\s*(select|with)\b/i;

/** Runs every reaction registered for the event's type. Called by the runner after the event is written. */
export async function runReactions(ctx: Ctx, event: StoredEvent): Promise<string[]> {
  const ran: string[] = [];
  for (const r of reactions) {
    if (!r.on.includes(event.event_type)) continue;
    const rctx: ReactionCtx = {
      session: ctx.session,
      today: ctx.today,
      read: (sql, params) => {
        if (!READ_ONLY.test(sql) || /\b(insert|update|delete|merge|truncate)\b/i.test(sql)) {
          throw new CommandError('REACTION_WRITE', `reaction ${r.id} may only read and open tasks`);
        }
        return ctx.q.query(sql, params);
      },
      openTask: (spec) => openTask(ctx.q, spec, event.id),
    };
    await r.run(rctx, event);
    ran.push(r.id);
  }
  return ran;
}
