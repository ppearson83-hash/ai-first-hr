import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { Db } from './core/db.ts';
import type { Session } from './core/command.ts';
import { CommandError } from './core/command.ts';
import { loadSession, run } from './core/runner.ts';
import { resolveToken } from './auth.ts';
import { handleMcp } from './mcp.ts';
import { registry } from './registry.ts';

type Env = { Variables: { session: Session } };

/** The HTTP surface. The same app runs in the Worker (Hyperdrive) and in Node (PGlite) for local use and tests. */
export function createApp(getDb: (env: unknown) => Db) {
  const app = new Hono<Env>();

  app.get('/health', (c) => c.json({ ok: true }));

  const authenticate = createMiddleware<Env>(async (c, next) => {
    const db = getDb(c.env);
    const id = await resolveToken(db, c.req.header('authorization'));
    if (!id) return c.json({ error: { code: 'UNAUTHENTICATED', message: 'send Authorization: Bearer <token>' } }, 401);
    try {
      c.set('session', await loadSession(db, id));
    } catch (e) {
      if (e instanceof CommandError) return c.json({ error: { code: e.code, message: e.message } }, 401);
      throw e;
    }
    await next();
  });
  app.use('/mcp', authenticate);
  app.use('/api/*', authenticate);

  app.post('/mcp', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400);
    const db = getDb(c.env);
    const session = c.get('session');
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handleMcp(db, registry, session, m)))).filter(Boolean);
      return out.length ? c.json(out) : c.body(null, 202);
    }
    const out = await handleMcp(db, registry, session, body);
    return out ? c.json(out) : c.body(null, 202);
  });
  app.get('/mcp', (c) => c.body(null, 405));

  app.get('/api/describe', async (c) => c.json(await run(getDb(c.env), registry, c.get('session'), { command: 'core.describe' })));

  app.post('/api/commands/:id', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const res = await run(getDb(c.env), registry, c.get('session'), {
      command: c.req.param('id'),
      input: body.input ?? {},
      dry_run: body.dry_run === false ? false : true,
      idempotency_key: typeof body.idempotency_key === 'string' ? body.idempotency_key : undefined,
      rationale: typeof body.rationale === 'string' ? body.rationale : undefined,
    });
    const status = res.ok ? 200 : res.error?.code === 'UNKNOWN_COMMAND' || res.error?.code === 'NOT_FOUND' ? 404 : res.error?.code === 'INTERNAL' ? 500 : 422;
    return c.json(res, status);
  });

  return app;
}
