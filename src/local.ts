// Local run: in-memory Postgres (PGlite), two demo organisations, the HTTP and MCP server on http://localhost:8787.
//   npm run dev
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { createPgliteDb } from './db/pglite.ts';
import { migrate } from './db/migrate.ts';
import { seedTenant } from './db/seed.ts';

const db = await createPgliteDb();
await migrate(db);
const a = await seedTenant(db, 'Northwind Demo', 'northwind');
const b = await seedTenant(db, 'Southpoint Demo', 'southpoint');
const port = Number(process.env.PORT ?? 8787);
serve({ fetch: createApp(() => db).fetch, port });
console.log(`ai-first-hr on http://localhost:${port}  (MCP at /mcp, API at /api/commands/:id)`);
console.log('Demo tokens (in-memory, gone when you stop the server):');
for (const [org, t] of [['northwind', a], ['southpoint', b]] as const) {
  for (const [who, tok] of Object.entries(t.tokens)) console.log(`  ${org} ${who.padEnd(8)} ${tok}`);
}
