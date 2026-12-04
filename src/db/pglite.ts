import { PGlite } from '@electric-sql/pglite';
import type { Db, Queryable } from '../core/db.ts';

/** In-process Postgres for tests and local runs. Real Postgres compiled to WebAssembly: roles and RLS behave the same. */
export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const pg = new PGlite(dataDir);
  await pg.waitReady;
  const wrap = (q: { query: PGlite['query'] }): Queryable => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await q.query<T>(sql, params);
      return r.rows;
    },
  });
  return {
    ...wrap(pg),
    transaction: (fn) => pg.transaction((tx) => fn({ ...wrap(tx), exec: async (sql: string) => { await tx.exec(sql); } })),
    exec: async (sql) => {
      await pg.exec(sql);
    },
    close: () => pg.close(),
  };
}
