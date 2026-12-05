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

/**
 * A guard rail for lane code, not a sandbox: reactions are reviewed code in this repository. Comments and quoted text
 * are ignored, then a statement must be one select (or with ... select) with no writes, locks, settings or role
 * changes. After each reaction the runner also checks that the role and claims are unchanged.
 */
export function isReadOnly(sql: string): boolean {
  const bare = codeOnly(sql);
  if (bare === null) return false;
  const stmt = bare.trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(stmt)) return false;
  if (stmt.includes(';')) return false;
  // Writes, select ... into, locks, settings and role changes, outside quoted text.
  if (/\b(insert|update|delete|merge|truncate|copy|call|do|set|reset|lock|notify|listen|grant|revoke|create|alter|drop|into)\b/i.test(stmt)) return false;
  if (/\bfor\s+(no\s+key\s+)?(share|key\s+share)\b/i.test(stmt)) return false;
  if (/\b(set_config|pg_\w+|nextval|setval|txid_\w+|dblink\w*|lo_\w+|app_cancel_tasks_of)\s*\(/i.test(stmt)) return false;
  return true;
}

/**
 * The SQL with comments and quoted text blanked, read left to right as Postgres reads it, so a quote inside a comment
 * or a comment marker inside a quote cannot hide code. Null when a quote or comment is never closed.
 */
function codeOnly(sql: string): string | null {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const e = sql.indexOf('\n', i);
      i = e < 0 ? sql.length : e + 1;
      out += ' ';
    } else if (two === '/*') {
      // Postgres block comments nest.
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql.startsWith('/*', j)) { depth++; j += 2; } else if (sql.startsWith('*/', j)) { depth--; j += 2; } else j++;
      }
      if (depth > 0) return null;
      i = j;
      out += ' ';
    } else if (c === "'" || c === '"') {
      // E'...' strings may escape a quote with a backslash; standard ones double it.
      const escapes = c === "'" && /[eE]$/.test(sql.slice(0, i)) && !/[\w$\u0080-\uffff][eE]$/.test(sql.slice(0, i));
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) return null;
        if (escapes && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          break;
        }
        j++;
      }
      i = j + 1;
      out += c + c;
    } else if (c === '$' && /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i)) && !/[\w$\u0080-\uffff]$/.test(sql.slice(0, i))) {
      const tag = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)![0];
      const e = sql.indexOf(tag, i + tag.length);
      if (e < 0) return null;
      i = e + tag.length;
      out += "''";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

async function guardState(ctx: Ctx): Promise<string> {
  const [r] = await ctx.q.query<{ s: string }>(`select current_user || '|' || coalesce(current_setting('app.claims', true), '') as s`);
  return r.s;
}

/** Runs every reaction registered for the event's type. Called by the runner after the event is written. */
export async function runReactions(ctx: Ctx, event: StoredEvent): Promise<string[]> {
  const ran: string[] = [];
  const mine = reactions.filter((r) => r.on.includes(event.event_type));
  if (!mine.length) return ran;
  const before = await guardState(ctx);
  for (const r of mine) {
    const rctx: ReactionCtx = {
      session: ctx.session,
      today: ctx.today,
      read: (sql, params) => {
        if (!isReadOnly(sql)) {
          throw new CommandError('REACTION_WRITE', `reaction ${r.id} may only read and open tasks`);
        }
        return ctx.q.query(sql, params);
      },
      openTask: (spec) => openTask(ctx.q, spec, event.id),
    };
    await r.run(rctx, event);
    if ((await guardState(ctx)) !== before) {
      throw new CommandError('REACTION_WRITE', `reaction ${r.id} changed the session's role or claims`);
    }
    ran.push(r.id);
  }
  return ran;
}
