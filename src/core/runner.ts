import { z } from 'zod';
import type { Claims, Db, Queryable } from './db.ts';
import { pgCode, withClaims } from './db.ts';
import type { CommandDef, Ctx, EventSpec, Explanation, Plan, Session, StoredEvent } from './command.ts';
import { CommandError } from './command.ts';
import { sha256Hex } from '../auth.ts';
import { runReactions } from './reactions.ts';

export interface RunRequest {
  command: string;
  input?: unknown;
  /** Defaults to true: nothing is written unless the caller asks to submit. */
  dry_run?: boolean;
  idempotency_key?: string;
  /** The caller's (often an agent's) reason, stored with the event for the reviewer. */
  rationale?: string;
}

export interface RunResult {
  ok: boolean;
  command: string;
  mode: 'dry_run' | 'applied' | 'query' | 'refused';
  summary?: string;
  changes?: Plan['changes'];
  explanation?: Explanation;
  warnings?: string[];
  data?: unknown;
  event_id?: string;
  seq?: number;
  /** Cross-module reactions that ran on the event (they may have opened tasks). */
  reactions?: string[];
  error?: { code: string; message: string; issues?: unknown };
}

/** Fields only the server sets. Dropped from any input, with a warning. */
const SERVER_FIELDS = ['tenant_id', 'actor_person_id', 'via_agent_id', 'recorded_at', 'person_id_of_actor'];

export type Registry = Map<string, CommandDef>;

export interface Identity {
  tenant_id: string;
  person_id: string;
  agent_id: string | null;
}

/** Reads the person's roles under RLS and returns the full session. */
export async function loadSession(db: Db, id: Identity): Promise<Session> {
  return withClaims(db, { tenant_id: id.tenant_id, person_id: id.person_id, agent_id: id.agent_id }, async (q) => {
    const [p] = await q.query<{ roles: string[] }>('select roles from person where id = $1', [id.person_id]);
    if (!p) throw new CommandError('UNAUTHENTICATED', 'person not found');
    return { ...id, roles: p.roles };
  });
}

function claimsOf(s: Session): Claims {
  return { tenant_id: s.tenant_id, person_id: s.person_id, agent_id: s.agent_id, roles: s.roles };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function refused(command: string, code: string, message: string, explanation?: Explanation, issues?: unknown): RunResult {
  return { ok: false, command, mode: 'refused', error: { code, message, ...(issues ? { issues } : {}) }, explanation };
}

/**
 * The agent gate: kill switch, allowed commands, daily limit, preview-only tiers. The limit is counted with one atomic
 * update on the database clock, so concurrent calls cannot overshoot it. The command's own transaction checks the
 * kill switch again (see execute), so an agent switched off mid-call cannot finish that call.
 */
async function agentGate(db: Db, s: Session, def: CommandDef, dryRun: boolean): Promise<RunResult | null> {
  if (!s.agent_id) return null;
  if (def.tier === 'human_only' && !dryRun) {
    return refused(def.id, 'AGENT_MAY_ONLY_PREVIEW', `${def.title} needs a person to submit; an agent may only preview it`);
  }
  return withClaims(db, claimsOf(s), async (q) => {
    const counted = await q.query(
      `update agent set calls_today = case when calls_day = current_date then calls_today + 1 else 1 end, calls_day = current_date
        where id = $1 and disabled_at is null and ($2 = any(allowed_commands) or '*' = any(allowed_commands))
          and (calls_day is distinct from current_date or calls_today < daily_limit)
        returning id`,
      [s.agent_id, def.id],
    );
    if (counted.length) return null;
    const [a] = await q.query<{ disabled_at: string | null; disabled_reason: string | null; allowed_commands: string[]; daily_limit: number }>(
      `select disabled_at::text, disabled_reason, allowed_commands, daily_limit from agent where id = $1`, [s.agent_id],
    );
    if (!a) return refused(def.id, 'AGENT_UNKNOWN', 'agent not found in this organisation');
    if (a.disabled_at) return refused(def.id, 'AGENT_DISABLED', `agent is switched off: ${a.disabled_reason ?? 'no reason given'}`);
    if (!a.allowed_commands.includes('*') && !a.allowed_commands.includes(def.id)) {
      return refused(def.id, 'AGENT_COMMAND_NOT_ALLOWED', `this agent may not use ${def.id}`);
    }
    return refused(def.id, 'AGENT_LIMIT_REACHED', `daily limit of ${a.daily_limit} calls reached`);
  });
}

async function trace(db: Db, s: Session, req: RunRequest, res: RunResult, ms: number) {
  if (!s.agent_id) return;
  await withClaims(db, claimsOf(s), (q) =>
    q.query(
      `insert into agent_call (agent_id, person_id, command, mode, outcome, error_code, event_id, rationale, duration_ms)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        s.agent_id, s.person_id, req.command, req.dry_run === false ? 'submit' : 'dry_run',
        res.mode === 'applied' ? 'applied' : res.mode === 'refused' ? (res.error?.code === 'INTERNAL' ? 'error' : 'refused') : 'previewed',
        res.error?.code ?? null, res.event_id ?? null, req.rationale ?? null, Math.round(ms),
      ],
    ),
  );
}

export async function writeEvent(q: Queryable, def: CommandDef, input: unknown, spec: EventSpec, explanation: Explanation,
  extra: { rationale?: string; idempotency_key?: string; reverses_event_id?: string; command?: string; id?: string } = {}) {
  const [ev] = await q.query<{ id: string; seq: number }>(
    `insert into event_log (id, event_type, subject_type, subject_id, subject_person_id, command, input, payload, explanation,
       rationale, reverses_event_id, idempotency_key)
     values (coalesce($12::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6::text::jsonb, $7::text::jsonb, $8::text::jsonb, $9, $10, $11)
     returning id, seq`,
    [
      spec.event_type, spec.subject_type, spec.subject_id, spec.subject_person_id ?? null, extra.command ?? def.id,
      JSON.stringify(input ?? {}), JSON.stringify(spec.payload ?? {}), JSON.stringify(explanation),
      extra.rationale ?? null, extra.reverses_event_id ?? null, extra.idempotency_key ?? null, extra.id ?? null,
    ],
  );
  await q.query(`insert into outbox (event_id, topic, payload) values ($1, $2, $3::text::jsonb)`, [
    ev.id, spec.event_type, JSON.stringify({ event_id: ev.id, seq: Number(ev.seq), subject_type: spec.subject_type, subject_id: spec.subject_id }),
  ]);
  return { id: ev.id, seq: Number(ev.seq) };
}

/** Runs one command for a signed-in session: the same path for people, agents, MCP and the HTTP API. */
export async function run(db: Db, registry: Registry, s: Session, req: RunRequest): Promise<RunResult> {
  const started = performance.now();
  const def = registry.get(req.command);
  if (!def) return refused(req.command, 'UNKNOWN_COMMAND', `no command ${req.command}; call describe for the list`);
  const dryRun = def.tier === 'query' ? true : req.dry_run !== false;

  const gate = await agentGate(db, s, def, dryRun);
  if (gate) {
    await trace(db, s, req, gate, performance.now() - started);
    return gate;
  }

  const result = await execute(db, def, s, req, dryRun);
  await trace(db, s, req, result, performance.now() - started);
  return result;
}

async function execute(db: Db, def: CommandDef, s: Session, req: RunRequest, dryRun: boolean): Promise<RunResult> {
  const warnings: string[] = [];
  let raw = req.input ?? {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const copy = { ...(raw as Record<string, unknown>) };
    for (const f of SERVER_FIELDS) if (f in copy) { delete copy[f]; warnings.push(`SERVER_FIELD_IGNORED: ${f}`); }
    raw = copy;
  }
  const parsed = def.input.safeParse(raw);
  if (!parsed.success) return refused(def.id, 'INVALID_INPUT', 'the input does not match the command', undefined, z.treeifyError(parsed.error));
  if (def.roles && !def.roles.some((r) => s.roles.includes(r))) {
    return refused(def.id, 'FORBIDDEN', `${def.title} needs one of the roles: ${def.roles.join(', ')}`);
  }
  if (!dryRun && def.tier !== 'query' && req.idempotency_key !== undefined && !/^[\w.:-]{8,100}$/.test(req.idempotency_key)) {
    return refused(def.id, 'INVALID_INPUT', 'idempotency_key must be 8 to 100 letters, digits or . _ : -');
  }

  try {
    return await withClaims(db, claimsOf(s), async (q) => {
      const ctx: Ctx = { q, session: s, today: today(), event_id: crypto.randomUUID() };
      if (s.agent_id) {
        // Holds the agent row until commit: a kill switch set now waits for this call, and one set before it stops it.
        const [live] = await q.query('select 1 from agent where id = $1 and disabled_at is null for share', [s.agent_id]);
        if (!live) throw new CommandError('AGENT_DISABLED', 'agent is switched off');
      }
      const inputHash = await sha256Hex(JSON.stringify(parsed.data));
      if (!dryRun && req.idempotency_key) {
        const [prior] = await q.query<{ result: RunResult; input_hash: string }>(
          `select result, input_hash from command_receipt where person_id = $1 and command = $2 and idempotency_key = $3`,
          [s.person_id, def.id, req.idempotency_key],
        );
        if (prior && prior.input_hash !== inputHash) {
          throw new CommandError('IDEMPOTENCY_KEY_REUSED', 'this key was used with different input; use a new key');
        }
        if (prior) return { ...prior.result, warnings: [...(prior.result.warnings ?? []), 'IDEMPOTENT_REPLAY'] };
      }
      const plan = await def.plan(ctx, parsed.data);
      const base = {
        ok: true, command: def.id, summary: plan.summary, changes: plan.changes, explanation: plan.explanation,
        warnings: [...warnings, ...(plan.warnings ?? [])],
      };
      if (def.tier === 'query') return { ...base, mode: 'query' as const, data: plan.data };
      if (dryRun) return { ...base, mode: 'dry_run' as const };

      const spec = await def.apply!(ctx, parsed.data, plan);
      const ev = await writeEvent(q, def, parsed.data, spec, plan.explanation, {
        rationale: req.rationale, idempotency_key: req.idempotency_key, id: ctx.event_id,
        reverses_event_id: (spec.payload?.reverses_event_id as string | undefined) ?? undefined,
      });
      const reversed = (spec.payload?.reverses_event_id as string | undefined) ?? null;
      // An undo cancels the open tasks the original event opened, whoever they belong to.
      if (reversed) await q.query('select app_cancel_tasks_of($1)', [reversed]);
      const reacted = await runReactions(ctx, {
        id: ev.id, seq: ev.seq, event_type: spec.event_type, subject_type: spec.subject_type, subject_id: spec.subject_id,
        subject_person_id: spec.subject_person_id ?? null, command: def.id, input: parsed.data as Record<string, unknown>,
        payload: spec.payload ?? {}, reverses_event_id: reversed, actor_person_id: s.person_id,
      });
      const result: RunResult = { ...base, mode: 'applied', event_id: ev.id, seq: ev.seq, ...(reacted.length ? { reactions: reacted } : {}) };
      if (req.idempotency_key) {
        await q.query(
          `insert into command_receipt (person_id, command, idempotency_key, input_hash, result) values ($1, $2, $3, $4, $5::text::jsonb)`,
          [s.person_id, def.id, req.idempotency_key, inputHash, JSON.stringify(result)],
        );
      }
      return result;
    });
  } catch (e) {
    if (e instanceof CommandError) return refused(def.id, e.code, e.message, e.explanation);
    const code = pgCode(e);
    // 42501: insufficient privilege or a row-level security check; 23503: a foreign key in another tenant.
    if (code === '42501') return refused(def.id, 'FORBIDDEN', 'not allowed in this organisation');
    if (code === '23503') return refused(def.id, 'NOT_FOUND', 'a referenced record was not found in this organisation');
    if (code === '23505') return refused(def.id, 'CONFLICT', 'that would duplicate an existing record');
    if (code === '23P01') return refused(def.id, 'CONFLICT', 'that overlaps an existing record');
    if (code === '40P01' || code === '40001') return refused(def.id, 'CONFLICT', 'another change got there first; try again');
    if (code === 'P0001') return refused(def.id, 'REFUSED', (e as Error).message);
    console.error(`command ${def.id} failed`, e);
    return refused(def.id, 'INTERNAL', 'the command failed; nothing was written');
  }
}

export type { StoredEvent };
