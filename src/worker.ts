import { createApp } from './app.ts';
import { createPostgresDb } from './db/postgres.ts';
import type { Db } from './core/db.ts';

/** Cloudflare Worker entry. Hyperdrive pools connections to Neon; the app role's credentials live in Hyperdrive. */
interface Env {
  HYPERDRIVE: { connectionString: string };
}

const pools = new WeakMap<object, Db>();

export default createApp((env) => {
  const e = env as Env;
  let db = pools.get(e.HYPERDRIVE);
  if (!db) {
    db = createPostgresDb(e.HYPERDRIVE.connectionString);
    pools.set(e.HYPERDRIVE, db);
  }
  return db;
});
