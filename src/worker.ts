import { createApp } from './app.ts';
import { createPostgresDb } from './db/postgres.ts';
import { bundledMigrations } from './db/bundled.ts';
import { ensureReady } from './boot.ts';

/**
 * Cloudflare Worker entry. Each request opens its own client through Hyperdrive (Workers may not share a connection
 * between requests; Hyperdrive keeps the real connections to Neon warm) and closes it after the response. The first
 * request in each isolate applies any new migrations and, with DEMO on, creates the demo organisation.
 */
interface Env {
  HYPERDRIVE: { connectionString: string };
  DEMO?: string;
  DEMO_PASSCODE?: string;
}

export default createApp((env) => createPostgresDb((env as Env).HYPERDRIVE.connectionString), {
  prepare: (db, env) => ensureReady('hyperdrive', db, bundledMigrations, { demo: (env as Env).DEMO === '1' }),
  release: (db) => db.close(),
  demoPasscode: (env) => (env as Env).DEMO_PASSCODE,
});
