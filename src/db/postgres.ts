import postgres from 'postgres';
import type { Db, Queryable } from '../core/db.ts';

/** Postgres over a connection string: Neon directly, or Cloudflare Hyperdrive's connectionString in the Worker. */
export function createPostgresDb(connectionString: string): Db {
  const sql = postgres(connectionString, { max: 5, fetch_types: false, prepare: false });
  const wrap = (s: postgres.Sql | postgres.TransactionSql): Queryable => ({
    async query<T>(text: string, params: unknown[] = []) {
      return (await s.unsafe(text, params as postgres.ParameterOrJSON<never>[])) as unknown as T[];
    },
  });
  return {
    ...wrap(sql),
    transaction: (fn) => sql.begin((tx) => fn({ ...wrap(tx), exec: async (text: string) => { await tx.unsafe(text); } })) as Promise<never>,
    exec: async (text) => {
      await sql.unsafe(text);
    },
    close: () => sql.end(),
  };
}
