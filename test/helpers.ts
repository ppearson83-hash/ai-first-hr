import type { Db } from '../src/core/db.ts';
import type { Session } from '../src/core/command.ts';
import type { RunRequest } from '../src/core/runner.ts';
import { loadSession, run } from '../src/core/runner.ts';
import { createPgliteDb } from '../src/db/pglite.ts';
import { migrate } from '../src/db/migrate.ts';
import { seedTenant, type SeededTenant } from '../src/db/seed.ts';
import { registry } from '../src/registry.ts';

export interface World {
  db: Db;
  a: SeededTenant;
  b: SeededTenant;
  as(t: SeededTenant, who: 'admin' | 'manager' | 'employee' | 'agent'): Promise<Session>;
  run(s: Session, req: RunRequest): ReturnType<typeof run>;
  /** Counts rows as the owner, across every tenant. */
  count(table: string, where?: string, params?: unknown[]): Promise<number>;
}

export async function world(): Promise<World> {
  const db = await createPgliteDb();
  await migrate(db);
  const a = await seedTenant(db, 'Alpha Demo', 'alpha');
  const b = await seedTenant(db, 'Beta Demo', 'beta');
  return {
    db, a, b,
    as: (t, who) => loadSession(db, {
      tenant_id: t.tenant_id,
      person_id: who === 'agent' ? t.people.employee : t.people[who],
      agent_id: who === 'agent' ? t.agent_id : null,
    }),
    run: (s, req) => run(db, registry, s, req),
    async count(table, where = 'true', params = []) {
      const [r] = await db.query<{ n: number }>(`select count(*)::int as n from ${table} where ${where}`, params);
      return r.n;
    },
  };
}

/** A Monday far enough ahead that requests never overlap the seed. */
export const MON = '2027-03-01';
export const FRI = '2027-03-05';
