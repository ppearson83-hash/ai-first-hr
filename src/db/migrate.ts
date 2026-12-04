import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from '../core/db.ts';
import { applyMigrations, MIGRATION_NAME, type Migration } from './apply.ts';

export const MIGRATIONS_DIR = new URL('../../db/migrations/', import.meta.url).pathname;

/** Reads db/migrations/*.sql from disk (Node: tests, local runs). The Worker bundles the same files instead. */
export async function readMigrations(): Promise<Migration[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((f) => MIGRATION_NAME.test(f)).sort();
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(MIGRATIONS_DIR, name), 'utf8') })));
}

/** Applies db/migrations/*.sql in order, once each, refusing a changed file that was already applied. */
export async function migrate(db: Db): Promise<string[]> {
  return applyMigrations(db, await readMigrations());
}
