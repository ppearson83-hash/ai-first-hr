// The self-describing schema must match the database, column for column, and describe must cover everything.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { entities } from '../src/schema/entities.ts';
import { registry } from '../src/registry.ts';
import { world, type World } from './helpers.ts';

let w: World;
after(() => w?.db.close());
before(async () => {
  w = await world();
});

describe('self-describing schema', () => {
  it('every app table has an entity, and every entity matches its columns exactly', async () => {
    const tables = (await w.db.query<{ t: string }>(
      `select c.relname as t from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
        where ns.nspname = 'public' and c.relkind = 'r' and has_table_privilege('app_user', c.oid, 'select')`,
    )).map((r) => r.t).sort();
    assert.deepEqual(Object.keys(entities).sort(), tables);
    for (const t of tables) {
      const cols = (await w.db.query<{ c: string }>(
        `select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1`, [t],
      )).map((r) => r.c).sort();
      const fields = Object.keys((entities as Record<string, z.ZodObject>)[t].shape).sort();
      assert.deepEqual(fields, cols, `${t}: schema and database disagree`);
    }
  });

  it('every entity field and every command input field has a description', () => {
    for (const [name, e] of Object.entries(entities)) {
      const js = z.toJSONSchema(e, { io: 'input', unrepresentable: 'any' }) as { properties: Record<string, { description?: string }> };
      for (const [f, p] of Object.entries(js.properties)) assert.ok(p.description, `${name}.${f} has no description`);
    }
    for (const c of registry.values()) {
      const js = z.toJSONSchema(c.input, { io: 'input', unrepresentable: 'any' }) as { properties?: Record<string, { description?: string }> };
      for (const [f, p] of Object.entries(js.properties ?? {})) assert.ok(p.description, `${c.id}.${f} has no description`);
    }
  });

  it('every table carries a comment in the database', async () => {
    for (const t of Object.keys(entities)) {
      const [r] = await w.db.query<{ d: string | null }>(`select obj_description($1::regclass, 'pg_class') as d`, [t]);
      assert.ok(r.d, `${t} has no table comment`);
    }
  });

  it('core.describe lists every command and record type', async () => {
    const r = await w.run(await w.as(w.a, 'employee'), { command: 'core.describe' });
    const data = r.data as { commands: { id: string; input: unknown }[]; records: Record<string, unknown> };
    assert.deepEqual(data.commands.map((c) => c.id).sort(), [...registry.keys()].sort());
    assert.deepEqual(Object.keys(data.records).sort(), Object.keys(entities).sort());
  });
});
