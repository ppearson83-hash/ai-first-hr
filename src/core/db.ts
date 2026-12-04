// A minimal database interface so the same code runs on PGlite (tests, local) and Postgres (Neon via Hyperdrive).

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** A connection inside a transaction: queries, plus scripts of several statements. */
export interface TxQueryable extends Queryable {
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /** Runs fn in one transaction; rolls back if it throws. */
  transaction<T>(fn: (q: TxQueryable) => Promise<T>): Promise<T>;
  /** Runs a script of several statements (migrations, seeds). */
  exec(sql: string): Promise<void>;
  /** Closes connections. */
  close(): Promise<void>;
}

/** Claims the server sets from a verified token. Never taken from a request body. */
export interface Claims {
  tenant_id: string;
  person_id?: string;
  agent_id?: string | null;
  roles?: string[];
}

/**
 * Opens a transaction as the application role with the given claims. Row-level security then limits every query
 * to the claims' tenant. `asApp: false` keeps the connection's own role (the owner), used only by seeds and
 * migrations, which still run under the tenant policies because RLS is forced.
 */
export async function withClaims<T>(
  db: Db,
  claims: Claims,
  fn: (q: Queryable) => Promise<T>,
  opts: { asApp?: boolean } = {},
): Promise<T> {
  return db.transaction(async (q) => {
    if (opts.asApp !== false) await q.query('set local role app_user');
    await q.query(`select set_config('app.claims', $1, true)`, [JSON.stringify(claims)]);
    return fn(q);
  });
}

/** Postgres error code from either driver. */
export function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}
