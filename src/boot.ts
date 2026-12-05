import type { Db } from './core/db.ts';
import { pgCode, withClaims } from './core/db.ts';
import { applyMigrations, type Migration } from './db/apply.ts';
import { ensureDemoOrg } from './db/demo.ts';
import { DEMO_NAME, seedTenant } from './db/seed.ts';
import { newToken, sha256Hex } from './auth.ts';

export const DEMO_SLUG = 'demo';
export const DEMO_PERSONAS = ['admin', 'manager', 'employee', 'agent'] as const;
export type DemoPersona = (typeof DEMO_PERSONAS)[number];
/** Shortest passcode the demo sign-in accepts; a shorter configured value leaves sign-in switched off. */
export const MIN_PASSCODE = 12;
const DEMO_TOKEN_HOURS = 8;

const ready = new Map<string, Promise<void>>();
/** A boot that has not finished by then is dropped, so a cancelled first request cannot stall the isolate. */
export const BOOT_TIMEOUT_MS = 25_000;

/**
 * Brings a database up to date once per process (or Worker isolate), keyed by `key`: applies any new migrations, then,
 * when `demo` is on, creates the invented demo organisation if it does not exist yet. A failure is not cached, so
 * the next request tries again, and so is one that takes longer than BOOT_TIMEOUT_MS (if the first request is cancelled
 * its I/O never settles). Requests in the same isolate wait for the first one's work.
 *
 * `version` names the deployed code (the Worker's version id). With it, the demo set-up runs once per version and day
 * across all isolates, not once per isolate: it is about a hundred round trips, which from a region far from the
 * database outlasted BOOT_TIMEOUT_MS, so every request from there failed (Claude's connector among them). An isolate
 * that finds its version already set up spends two round trips on the whole boot.
 *
 * `background` takes the refresh off the request: when an earlier version or day already set the demo up, the request
 * goes ahead and the refresh runs on its own connection (the Worker passes it to waitUntil). Only a database where the
 * demo was never set up makes the request wait.
 */
export function ensureReady(
  key: string,
  db: Db,
  migrations: Migration[],
  opts: { demo: boolean; version?: string; background?: (work: (db: Db) => Promise<void>) => void },
): Promise<void> {
  let p = ready.get(key);
  if (!p) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      await applyMigrations(db, migrations);
      if (!opts.demo) return;
      const mark = opts.version ? `${opts.version}@${new Date().toISOString().slice(0, 10)}` : undefined;
      const done = mark ? await demoSetUp(db) : undefined;
      if (mark && done === mark) return;
      const setUp = async (q: Db) => {
        await ensureDemoTenant(q);
        if (mark) await markDemoSetUp(q, mark);
      };
      if (mark && done !== undefined && opts.background) return opts.background(setUp);
      await setUp(db);
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('database setup did not finish in time; the next request retries')), BOOT_TIMEOUT_MS);
    });
    p = Promise.race([work, timeout]).finally(() => clearTimeout(timer));
    p.catch(() => ready.delete(key));
    ready.set(key, p);
  }
  return p;
}

/**
 * Which code version last finished the demo set-up, kept as a row of schema_migration (owner-only, never reachable by
 * the application role). Its name cannot be taken for a migration: migration names are NNNN_name.sql.
 */
const DEMO_MARK = 'demo set-up';
async function demoSetUp(db: Db): Promise<string | undefined> {
  const [row] = await db.query<{ sha256: string }>('select sha256 from schema_migration where name = $1', [DEMO_MARK]);
  return row?.sha256;
}
async function markDemoSetUp(db: Db, mark: string): Promise<void> {
  await db.query(
    `insert into schema_migration (name, sha256) values ($1, $2) on conflict (name) do update set sha256 = excluded.sha256, applied_at = now()`,
    [DEMO_MARK, mark]);
}

/** Creates the demo organisation once. Runs as the owner; two isolates racing is settled by the unique slug. */
export async function ensureDemoTenant(db: Db): Promise<void> {
  const [found] = await db.query('select 1 from tenant where slug = $1', [DEMO_SLUG]);
  if (!found) {
    try {
      await seedTenant(db, DEMO_NAME, DEMO_SLUG);
    } catch (e) {
      if (pgCode(e) !== '23505') throw e;
    }
  }
  await ensureDemoOrg(db, DEMO_SLUG);
  await ensureDemoAssistants(db);
}

/**
 * Every demo person gets an assistant agent acting for them, so Claude (connected as a connector) always works as an
 * agent for a named person, never as itself. Idempotent; a race is settled by the per-owner unique name.
 */
export async function ensureDemoAssistants(db: Db): Promise<void> {
  const [t] = await db.query<{ id: string }>('select id from tenant where slug = $1', [DEMO_SLUG]);
  if (!t) return;
  await withClaims(db, { tenant_id: t.id }, async (q) => {
    await q.query(
      `insert into agent (name, owner_person_id, allowed_commands, daily_limit)
       select 'assistant for ' || p.display_name, p.id, '{*}', 200 from person p
        where p.tenant_id = $1 and not exists (select 1 from agent a where a.tenant_id = p.tenant_id and a.owner_person_id = p.id)
       on conflict do nothing`, [t.id]);
  }, { asApp: false });
}

const PERSONA_EMAIL: Record<DemoPersona, string> = { admin: 'avery', manager: 'morgan', employee: 'emery', agent: 'emery' };

/** The demo person a persona names, and that person's assistant agent. Owner connection, demo organisation only. */
export async function demoIdentity(db: Db, persona: DemoPersona): Promise<{ tenant_id: string; person_id: string; agent_id: string; display_name: string } | null> {
  const [row] = await db.query<{ tenant_id: string; person_id: string; agent_id: string; display_name: string }>(
    `select p.tenant_id, p.id as person_id, a.id as agent_id, p.display_name
       from person p join tenant t on t.id = p.tenant_id
       join lateral (select id from agent where tenant_id = p.tenant_id and owner_person_id = p.id order by name limit 1) a on true
      where t.slug = $1 and p.work_email = $2`, [DEMO_SLUG, `${PERSONA_EMAIL[persona]}@${DEMO_SLUG}.example`]);
  return row ?? null;
}

/** Compares two strings without leaking where they differ (both are hashed first, so lengths match). */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

export type DemoSignIn =
  | { ok: true; token: string; persona: DemoPersona; display_name: string; expires_at: string }
  | { ok: false; status: 401 | 404 | 422; code: string; message: string };

/**
 * Demo sign-in: whoever knows the deployment's passcode gets a short-lived token for one invented demo person (or the
 * employee's assistant agent). Only the demo organisation is reachable this way; the token then works like any other,
 * through the same RLS and command checks. Switched off unless a passcode of MIN_PASSCODE or more characters is set.
 */
export async function demoSignIn(db: Db, configured: string | undefined, passcode: unknown, persona: unknown): Promise<DemoSignIn> {
  if (!configured || configured.length < MIN_PASSCODE) return { ok: false, status: 404, code: 'DEMO_OFF', message: 'demo sign-in is not switched on here' };
  if (typeof passcode !== 'string' || !(await sameSecret(passcode, configured))) {
    return { ok: false, status: 401, code: 'BAD_PASSCODE', message: 'that passcode is not right' };
  }
  if (!DEMO_PERSONAS.includes(persona as DemoPersona)) {
    return { ok: false, status: 422, code: 'BAD_PERSONA', message: `persona must be one of ${DEMO_PERSONAS.join(', ')}` };
  }
  const p = persona as DemoPersona;
  const email = `${PERSONA_EMAIL[p]}@${DEMO_SLUG}.example`;
  // Owner connection: reads the demo organisation by slug, then writes one hashed token. Nothing else is touched.
  return db.transaction(async (q) => {
    const [who] = await q.query<{ tenant_id: string; person_id: string; display_name: string }>(
      `select p.tenant_id, p.id as person_id, p.display_name from person p join tenant t on t.id = p.tenant_id
        where t.slug = $1 and p.work_email = $2`, [DEMO_SLUG, email]);
    if (!who) return { ok: false, status: 404, code: 'DEMO_MISSING', message: 'the demo organisation is not set up' } as const;
    let agent_id: string | null = null;
    if (p === 'agent') {
      const [a] = await q.query<{ id: string }>(
        `select id from agent where tenant_id = $1 and owner_person_id = $2 and name = 'assistant'`, [who.tenant_id, who.person_id]);
      if (!a) return { ok: false, status: 404, code: 'DEMO_MISSING', message: 'the demo assistant is not set up' } as const;
      agent_id = a.id;
    }
    const token = newToken();
    const [{ expires_at }] = await q.query<{ expires_at: string }>(
      `insert into api_token (token_hash, tenant_id, person_id, agent_id, label, expires_at)
       values ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) returning expires_at::text`,
      [await sha256Hex(token), who.tenant_id, who.person_id, agent_id, `demo sign-in (${p})`, DEMO_TOKEN_HOURS]);
    return { ok: true, token, persona: p, display_name: p === 'agent' ? `Assistant for ${who.display_name}` : who.display_name, expires_at } as const;
  });
}
