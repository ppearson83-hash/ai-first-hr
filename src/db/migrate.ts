import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Db } from '../core/db.ts';

const DIR = new URL('../../db/migrations/', import.meta.url).pathname;

/** Applies db/migrations/*.sql in order, once each, refusing a changed file that was already applied. */
export async function migrate(db: Db): Promise<string[]> {
  await db.exec(`create table if not exists schema_migration (
    name text primary key, sha256 text not null, applied_at timestamptz not null default now())`);
  const files = (await readdir(DIR)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const rows = await db.query<{ name: string; sha256: string }>('select name, sha256 from schema_migration');
  const applied = new Map(rows.map((r) => [r.name, r.sha256]));
  const ran: string[] = [];
  for (const f of files) {
    const sql = await readFile(join(DIR, f), 'utf8');
    const sha = createHash('sha256').update(sql).digest('hex');
    const prev = applied.get(f);
    if (prev) {
      if (prev !== sha) throw new Error(`migration ${f} changed after it was applied; add a new migration instead`);
      continue;
    }
    try {
      await db.transaction(async (q) => {
        // Migrations run one at a time across processes (tests may migrate several databases on one server at once).
        await q.query('select pg_advisory_xact_lock(7240001)');
        await q.exec(sql);
        await q.query('insert into schema_migration (name, sha256) values ($1, $2)', [f, sha]);
      });
    } catch (e) {
      throw new Error(`migration ${f} failed: ${(e as Error).message}`);
    }
    ran.push(f);
  }
  return ran;
}
