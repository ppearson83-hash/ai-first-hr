import { OAuthProvider, AuthorizationError, CimdFetchError, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { createApp } from './app.ts';
import { createPostgresDb } from './db/postgres.ts';
import { bundledMigrations } from './db/bundled.ts';
import { ensureReady } from './boot.ts';
import { CONNECTOR_PATH, CONNECTOR_SCOPE, decideSignIn, signInPage } from './connector.ts';
import type { Db } from './core/db.ts';

/**
 * Cloudflare Worker entry. Each request opens its own client through Hyperdrive (Workers may not share a connection
 * between requests; Hyperdrive keeps the real connections to Neon warm) and closes it after the response. The first
 * request in each isolate applies any new migrations and, with DEMO on, creates the demo organisation.
 *
 * In front of the app sits an OAuth provider, so Claude can add the server as a connector: discovery, client
 * registration and tokens are the library's; the sign-in page (/authorize) is ours (src/connector.ts). Only
 * CONNECTOR_PATH needs an OAuth token; /mcp and /api keep working with the server's own bearer tokens.
 */
interface Env {
  HYPERDRIVE: { connectionString: string };
  OAUTH_KV: unknown;
  OAUTH_PROVIDER: OAuthHelpers;
  /** The public origin, named in OAuth metadata (wrangler.jsonc vars; a local run overrides it). */
  PUBLIC_URL: string;
  DEMO?: string;
  DEMO_PASSCODE?: string;
}

const openDb = (env: Env): Db => createPostgresDb(env.HYPERDRIVE.connectionString);
const prepare = (db: Db, env: Env) => ensureReady('hyperdrive', db, bundledMigrations, { demo: env.DEMO === '1' });

const app = createApp((env) => openDb(env as Env), {
  prepare: (db, env) => prepare(db, env as Env),
  release: (db) => db.close(),
  demoPasscode: (env) => (env as Env).DEMO_PASSCODE,
});

const html = (body: string, status = 200, headers = new Headers()) => {
  headers.set('content-type', 'text/html; charset=utf-8');
  return new Response(body, { status, headers });
};
const plain = (msg: string, status = 400) => new Response(msg, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

async function authorize(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === 'GET') {
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      return html(signInPage(details, consent.handle), 200, consent.headers);
    }
    if (req.method !== 'POST') return plain('method not allowed', 405);
    const form = await req.formData();
    const handle = String(form.get('handle') ?? '');
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(req, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const persona = String(form.get('persona') ?? '');
    const db = openDb(env);
    try {
      await prepare(db, env);
      const decision = await decideSignIn(db, env.DEMO_PASSCODE, form.get('passcode'), persona);
      // A wrong passcode shows the form again with the same one-time handle, which is only spent by approve or deny.
      if (!decision.ok) return html(signInPage({ clientName: 'Claude', redirectHost: '', redirectIsLoopback: false }, handle, decision.message, persona), 400);
      const approved = await oauth.approveConsent(req, handle, { scope: [CONNECTOR_SCOPE] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: decision.userId,
        metadata: { persona },
        scope: [CONNECTOR_SCOPE],
        props: decision.props,
      });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    } finally {
      await db.close();
    }
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return plain(`${error.description} Start connecting again from Claude.`);
    if (error instanceof CimdFetchError) return plain('This app could not be verified.');
    throw error;
  }
}

function provider(publicUrl: string) {
  return new OAuthProvider<Env>({
    apiRoute: CONNECTOR_PATH,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    apiHandler: { fetch: (req: Request, env: Env, ctx: any) => app.fetch(req, env, ctx) },
    defaultHandler: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetch: (req: Request, env: Env, ctx: any) => (new URL(req.url).pathname === '/authorize' ? authorize(req, env) : app.fetch(req, env, ctx)),
    },
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    scopesSupported: [CONNECTOR_SCOPE],
    requiredScopes: [CONNECTOR_SCOPE],
    resourceMetadata: { resource: `${publicUrl}${CONNECTOR_PATH}`, authorization_servers: [publicUrl] },
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 3600,
    refreshTokenTTL: 7 * 24 * 3600,
  });
}

// Built on the first request, once the public origin is known from the environment.
let oauth: OAuthProvider<Env> | undefined;
export default {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch(req: Request, env: Env, ctx: any) {
    oauth ??= provider(env.PUBLIC_URL);
    return oauth.fetch(req, env, ctx);
  },
};
