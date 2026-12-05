import { architecturePage, architecturePageHeaders } from './architecture-page.ts';
import { demoPage, demoPageHeaders } from './demo-page.ts';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import type { Db } from './core/db.ts';
import type { Session } from './core/command.ts';
import { CommandError } from './core/command.ts';
import { loadSession, run } from './core/runner.ts';
import { resolveToken } from './auth.ts';
import { handleMcp, type Surface } from './mcp.ts';
import { registry, surfaceOf } from './registry.ts';
import { modules } from './modules/index.ts';
import { demoSignIn } from './boot.ts';
import { CONNECTOR_SCOPE, connectorIdentity } from './connector.ts';

type Env = { Variables: { session: Session; db: Db } };

/** One MCP surface per module: its own commands plus the core ones. */
export const surfaces = new Map<string, Surface>(modules.map((m) => [m.id, {
  id: m.id, title: m.title, summary: m.summary,
  commands: new Set([...surfaceOf].filter(([, s]) => s === m.id || s === 'core').map(([c]) => c)),
}]));

export interface AppOptions {
  /** Runs before each request that touches the database (the Worker applies migrations here, once per isolate). */
  /** ctx is the Worker's execution context, when there is one (for work that may finish after the response). */
  prepare?: (db: Db, env: unknown, ctx?: unknown) => Promise<void>;
  /** Called after the response with the request's database handle (the Worker closes its per-request client). */
  release?: (db: Db) => Promise<void>;
  /** The deployment's demo passcode; demo sign-in is off without one. */
  demoPasscode?: (env: unknown) => string | undefined;
}

/**
 * The HTTP surface. The same app runs in the Worker (Hyperdrive) and in Node (PGlite) for local use and tests.
 * `getDb` is called once per request: the Worker opens a fresh client each time, because Workers may not reuse a
 * connection across requests (Hyperdrive keeps the real connections warm).
 */
export function createApp(getDb: (env: unknown) => Db, opts: AppOptions = {}) {
  const app = new Hono<Env>();

  // Bearer tokens, no cookies: any origin may call, which lets a Claude app or any client drive the API.
  app.use('*', cors({ origin: '*', allowHeaders: ['authorization', 'content-type', 'mcp-protocol-version', 'mcp-session-id'], allowMethods: ['GET', 'POST', 'OPTIONS'], maxAge: 600 }));

  app.get('/health', (c) => c.json({ ok: true }));
  // What is in the invented demo organisation and what to try. Public: it describes only the seed, no live data.
  app.get('/', (c) => c.body(demoPage(new URL(c.req.url).origin), 200, demoPageHeaders()));
  app.get('/architecture', (c) => c.body(architecturePage(new URL(c.req.url).origin), 200, architecturePageHeaders()));

  const withDb = createMiddleware<Env>(async (c, next) => {
    const db = getDb(c.env);
    c.set('db', db);
    try {
      if (opts.prepare) {
        let ctx: unknown;
        try {
          ctx = c.executionCtx;
        } catch {
          ctx = undefined; // no execution context outside the Worker
        }
        await opts.prepare(db, c.env, ctx);
      }
      await next();
    } finally {
      if (opts.release) {
        const done = opts.release(db).catch(() => undefined);
        try {
          c.executionCtx.waitUntil(done);
        } catch {
          await done; // no execution context outside the Worker
        }
      }
    }
  });
  // '/mcp/*' also matches the bare '/mcp' in Hono, so each path gets the middleware exactly once.
  app.use('/mcp/*', withDb);
  app.use('/api/*', withDb);
  app.use('/demo/*', withDb);

  app.post('/demo/session', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const r = await demoSignIn(c.get('db'), opts.demoPasscode?.(c.env), body.passcode, body.persona);
    if (!r.ok) return c.json({ error: { code: r.code, message: r.message } }, r.status);
    return c.json(r);
  });

  const authenticate = createMiddleware<Env>(async (c, next) => {
    const db = c.get('db');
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
  app.use('/mcp/*', authenticate);
  app.use('/api/*', authenticate);

  // The Claude connector's endpoint. The OAuth provider in front of the Worker (src/worker.ts) only lets a request
  // through here with a valid access token, and hands over the grant's identity as ctx.props. Nothing else can set
  // props, so without them the request is refused; a bearer token is never accepted here.
  const connectorAuth = createMiddleware<Env>(async (c, next) => {
    let props: unknown;
    let scope: unknown;
    try {
      const ctx = c.executionCtx as unknown as { props?: unknown; auth?: { scope?: unknown } };
      props = ctx.props;
      scope = ctx.auth?.scope;
    } catch {
      props = undefined;
    }
    // The provider advertises the required scope but leaves enforcing it to us.
    const id = Array.isArray(scope) && scope.includes(CONNECTOR_SCOPE) ? connectorIdentity(props) : null;
    if (!id) return c.json({ error: { code: 'UNAUTHENTICATED', message: 'connect through Claude to use this endpoint' } }, 401);
    try {
      c.set('session', await loadSession(c.get('db'), id));
    } catch (e) {
      if (e instanceof CommandError) return c.json({ error: { code: e.code, message: e.message } }, 401);
      throw e;
    }
    await next();
  });
  app.use('/connector/mcp/*', withDb);
  app.use('/connector/mcp/*', connectorAuth);

  const mcp = async (c: Context<Env>) => {
    // /mcp/<module> and /connector/mcp/<module> serve one module's surface; the bare paths serve every tool.
    const mod = c.req.param('module');
    const surface = mod ? surfaces.get(mod) : undefined;
    if (mod && !surface) return c.json({ error: { code: 'UNKNOWN_MODULE', message: `no module ${mod}; modules: ${[...surfaces.keys()].join(', ')}` } }, 404);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400);
    const db = c.get('db');
    const session = c.get('session');
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handleMcp(db, registry, session, m, surface)))).filter(Boolean);
      return out.length ? c.json(out) : c.body(null, 202);
    }
    const out = await handleMcp(db, registry, session, body, surface);
    return out ? c.json(out) : c.body(null, 202);
  };
  app.post('/mcp', mcp);
  app.post('/connector/mcp', mcp);
  app.get('/mcp', (c) => c.body(null, 405));
  app.get('/connector/mcp', (c) => c.body(null, 405));
  app.post('/mcp/:module', mcp);
  app.post('/connector/mcp/:module', mcp);
  app.get('/mcp/:module', (c) => c.body(null, 405));
  app.get('/connector/mcp/:module', (c) => c.body(null, 405));

  app.get('/api/describe', async (c) => c.json(await run(c.get('db'), registry, c.get('session'), { command: 'core.describe' })));

  app.post('/api/commands/:id', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const res = await run(c.get('db'), registry, c.get('session'), {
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
