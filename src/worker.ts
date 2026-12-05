import { OAuthProvider, AuthorizationError, CimdFetchError, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { createApp } from './app.ts';
import { createPostgresDb } from './db/postgres.ts';
import { bundledMigrations } from './db/bundled.ts';
import { ensureReady } from './boot.ts';
import { CONNECTOR_PATH, CONNECTOR_SCOPE, decideSignIn, openFacts, pageHeaders, sealFacts, signInPage } from './connector.ts';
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
  /** The deployed version (wrangler.jsonc version_metadata), so the demo set-up runs once per deploy, not per isolate. */
  CF_VERSION_METADATA?: { id?: string };
}

const openDb = (env: Env): Db => createPostgresDb(env.HYPERDRIVE.connectionString);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const prepare = (db: Db, env: Env, ctx?: any) =>
  ensureReady('hyperdrive', db, bundledMigrations, {
    demo: env.DEMO === '1',
    version: env.CF_VERSION_METADATA?.id,
    // A refresh of an existing demo runs after the response, on its own connection, so no request waits for it.
    background: ctx
      ? (work) => {
          const own = openDb(env);
          ctx.waitUntil(work(own).catch((e: unknown) => console.error('demo refresh failed', e)).finally(() => own.close()));
        }
      : undefined,
  });

const app = createApp((env) => openDb(env as Env), {
  prepare: (db, env, ctx) => prepare(db, env as Env, ctx),
  release: (db) => db.close(),
  demoPasscode: (env) => (env as Env).DEMO_PASSCODE,
});

const plain = (msg: string, status = 400) => new Response(msg, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function authorize(req: Request, env: Env, ctx?: any): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === 'GET') {
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      const sealed = env.DEMO_PASSCODE ? await sealFacts(details, env.DEMO_PASSCODE) : undefined;
      return new Response(signInPage(details, consent.handle, undefined, 'employee', sealed), { headers: pageHeaders(consent.headers) });
    }
    if (req.method !== 'POST') return plain('method not allowed', 405);
    const form = await req.formData().catch(() => null);
    if (!form) return plain('send the sign-in form');
    const handle = String(form.get('handle') ?? '');
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(req, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const persona = String(form.get('persona') ?? '');
    const db = openDb(env);
    try {
      await prepare(db, env, ctx);
      const decision = await decideSignIn(db, env.DEMO_PASSCODE, form.get('passcode'), persona);
      // A wrong passcode shows the form again with the same one-time handle, which is only spent by approve or deny.
      if (!decision.ok) {
        const key = env.DEMO_PASSCODE ?? '';
        const facts = await openFacts(form.get('facts'), form.get('facts_sig'), key);
        const sealed = facts ? await sealFacts(facts, key) : undefined;
        return new Response(signInPage(facts, handle, decision.message, persona, sealed), { status: 400, headers: pageHeaders() });
      }
      const approved = await oauth.approveConsent(req, handle, { scope: [CONNECTOR_SCOPE] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: decision.userId,
        metadata: { persona },
        scope: [CONNECTOR_SCOPE],
        props: decision.props,
        // Testers share persona user ids and Claude shares one client id; a new grant must not revoke another's.
        revokeExistingGrants: false,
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
      fetch: (req: Request, env: Env, ctx: any) => (new URL(req.url).pathname === '/authorize' ? authorize(req, env, ctx) : app.fetch(req, env, ctx)),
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
    if (!oauth) {
      try {
        oauth = provider(new URL(env.PUBLIC_URL).origin);
      } catch {
        // Without a valid PUBLIC_URL the connector cannot run, but the rest of the server still can.
        return app.fetch(req, env, ctx);
      }
    }
    return oauth.fetch(req, env, ctx);
  },
};
