import type { z } from 'zod';
import type { Queryable } from './db.ts';

/**
 * Who may submit a command.
 * - query: reads only; anyone signed in, person or agent, within the command's own checks.
 * - self_service: a person, or an agent the person allowed, may submit.
 * - rule_completed: like self_service; a rule may complete it, otherwise it goes to a named person.
 * - human_only: an agent may only preview (dry run). A person submits.
 */
export type Tier = 'query' | 'self_service' | 'rule_completed' | 'human_only';

export interface Session {
  tenant_id: string;
  person_id: string;
  agent_id: string | null;
  roles: string[];
}

export interface Ctx {
  q: Queryable;
  session: Session;
  /** Today's date in the tenant (UTC for now), YYYY-MM-DD. */
  today: string;
  /**
   * The id the event of this call will get. A command that opens tasks in apply passes it as their source, so undoing
   * the event cancels them (the foreign key is checked at commit, after the event is written).
   */
  event_id: string;
}

export interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

/** Why a decision came out the way it did. Stored on every event. */
export interface Explanation {
  summary: string;
  decision: string;
  rule?: { id: string; version: number; title: string };
  checks: Check[];
}

export interface Change {
  entity: string;
  id?: string;
  field?: string;
  before?: unknown;
  after?: unknown;
  note?: string;
}

export interface Plan<D = unknown> {
  summary: string;
  changes: Change[];
  explanation: Explanation;
  warnings?: string[];
  /** Data the apply step needs; not shown to callers. */
  data: D;
}

export interface EventSpec {
  event_type: string;
  subject_type: string;
  subject_id: string;
  subject_person_id?: string | null;
  payload?: Record<string, unknown>;
}

export interface StoredEvent {
  id: string;
  seq: number;
  event_type: string;
  subject_type: string;
  subject_id: string;
  subject_person_id: string | null;
  command: string;
  input: Record<string, unknown>;
  payload: Record<string, unknown>;
  reverses_event_id: string | null;
  actor_person_id: string | null;
}

export interface CommandDef<I extends z.ZodTypeAny = z.ZodTypeAny, D = unknown> {
  id: string;
  module: string;
  title: string;
  /** Plain words for a person or a model: what it does, who may run it, which rule applies. */
  description: string;
  tier: Tier;
  /** Roles of which the person must hold at least one. Omit for everyone in the tenant. */
  roles?: string[];
  input: I;
  /** Reads only. For a query this is the whole command and its data is the result. */
  plan(ctx: Ctx, input: z.infer<I>): Promise<Plan<D>>;
  /** Writes. Required for every command except a query. */
  apply?(ctx: Ctx, input: z.infer<I>, plan: Plan<D>): Promise<EventSpec>;
  /** How to reverse an applied event of this command. Required for every command except a query. */
  undo?: {
    description: string;
    plan(ctx: Ctx, event: StoredEvent): Promise<Plan<unknown>>;
    apply(ctx: Ctx, event: StoredEvent, plan: Plan<unknown>): Promise<EventSpec>;
  };
}

export class CommandError extends Error {
  constructor(
    public code: string,
    message: string,
    public explanation?: Explanation,
  ) {
    super(message);
  }
}

export function defineCommand<I extends z.ZodTypeAny, D>(def: CommandDef<I, D>): CommandDef<I, D> {
  if (def.tier !== 'query' && (!def.apply || !def.undo)) {
    throw new Error(`command ${def.id} changes data, so it needs apply and undo`);
  }
  return def;
}

export function check(name: string, passed: boolean, detail: string): Check {
  return { name, passed, detail };
}

/** Throws NOT_FOUND unless the row exists in the caller's tenant and is visible to them. */
export function found<T>(row: T | undefined, what: string): T {
  if (!row) throw new CommandError('NOT_FOUND', `${what} not found`);
  return row;
}
