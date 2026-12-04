import type { Db } from './core/db.ts';
import type { Identity } from './core/runner.ts';

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function newToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return 'hr_' + btoa(String.fromCharCode(...b)).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' })[c]!);
}

/**
 * Resolves a bearer token to its tenant, person and agent. Tokens are stored only as hashes. The lookup runs as the
 * application role through app_resolve_token, the one function that may read api_token.
 */
export async function resolveToken(db: Db, header: string | undefined): Promise<Identity | null> {
  const m = /^Bearer\s+(hr_[A-Za-z0-9_-]{20,})$/.exec(header ?? '');
  if (!m) return null;
  const hash = await sha256Hex(m[1]);
  return db.transaction(async (q) => {
    await q.query('set local role app_user');
    const [row] = await q.query<Identity>('select tenant_id, person_id, agent_id from app_resolve_token($1)', [hash]);
    return row ?? null;
  });
}
