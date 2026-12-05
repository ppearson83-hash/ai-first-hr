import type { Db } from '../core/db.ts';
import { sha256Hex } from '../auth.ts';

export interface Migration {
  name: string;
  sql: string;
}

export const MIGRATION_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

/**
 * Applies migrations in name order, once each, refusing a changed file that was already applied. Runs anywhere
 * (Node or the Worker): the caller supplies the files. Each file runs in its own transaction under an advisory lock,
 * so two processes (or two Worker isolates) starting at once apply each file exactly once.
 */
export async function applyMigrations(db: Db, files: Migration[]): Promise<string[]> {
  // Fast path, one round trip: nothing to apply when every file is recorded with the same hash. Every Worker isolate
  // runs this on its first request, and through Hyperdrive from a far region each round trip can cost 150 ms or more,
  // so the locked path below (four round trips a file) must only run when there is something to do.
  const shas = await Promise.all(files.map((f) => sha256Hex(f.sql)));
  const applied = await db.query<{ name: string; sha256: string }>('select name, sha256 from schema_migration').catch(() => null);
  if (applied) {
    const known = new Map(applied.map((r) => [r.name, r.sha256]));
    if (files.every((f, i) => known.get(f.name) === shas[i])) return [];
  }
  await db.transaction(async (q) => {
    // Under the lock too: two processes creating the table at once on an empty database can collide otherwise.
    await q.query('select pg_advisory_xact_lock(7240001)');
    await q.exec(`create table if not exists schema_migration (
      name text primary key, sha256 text not null, applied_at timestamptz not null default now())`);
  });
  const sorted = [...files].sort((x, y) => x.name.localeCompare(y.name));
  for (const f of sorted) if (!MIGRATION_NAME.test(f.name)) throw new Error(`bad migration name ${f.name}`);
  const ran: string[] = [];
  for (const f of sorted) {
    const sha = await sha256Hex(f.sql);
    try {
      const applied = await db.transaction(async (q) => {
        await q.query('select pg_advisory_xact_lock(7240001)');
        const [prev] = await q.query<{ sha256: string }>('select sha256 from schema_migration where name = $1', [f.name]);
        if (prev) {
          if (prev.sha256 !== sha) throw new Error('changed after it was applied; add a new migration instead');
          return false;
        }
        await q.exec(f.sql);
        await q.query('insert into schema_migration (name, sha256) values ($1, $2)', [f.name, sha]);
        return true;
      });
      if (applied) ran.push(f.name);
    } catch (e) {
      throw new Error(`migration ${f.name} failed: ${(e as Error).message}`);
    }
  }
  return ran;
}
