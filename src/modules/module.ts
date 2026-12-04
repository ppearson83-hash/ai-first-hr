import type { CommandDef } from '../core/command.ts';
import type { Queryable } from '../core/db.ts';
import type { Reaction } from '../core/reactions.ts';

/** What a module's demo seed gets: the demo organisation and its people by email, so seeds can name who does what. */
export interface DemoContext {
  tenant_id: string;
  /** work email (such as emery@demo.example) to person id, for every person in the demo organisation. */
  people: Map<string, string>;
  today: string;
}

/**
 * A module plugs into the platform here and nowhere else: its commands join the one registry (so they are MCP tools,
 * API routes and part of describe), its tables are its own migrations in its number range, and its reactions listen
 * to events from any module. It never redefines person, org_unit, employment, task, rule or event_log.
 * See docs/MODULES.md.
 */
export interface ModuleDef {
  /** Short id; also its MCP surface at /mcp/<id> and /connector/mcp/<id>. */
  id: string;
  title: string;
  /** One or two sentences for a person or a model choosing which surface to connect. */
  summary: string;
  /** Inclusive migration number range this module owns, such as [100, 199]. */
  migrations: [number, number];
  commands: CommandDef[];
  reactions?: Reaction[];
  /**
   * Idempotent and additive: adds this module's invented demo data to Demo Co on every boot. Runs as the owner, which
   * may bypass row-level security, so every read must filter on demo.tenant_id itself.
   */
  demoSeed?: (q: Queryable, demo: DemoContext) => Promise<void>;
}

export function defineModule(m: ModuleDef): ModuleDef {
  if (!/^[a-z][a-z0-9]{1,20}$/.test(m.id)) throw new Error(`bad module id ${m.id}`);
  for (const r of m.reactions ?? []) if (r.module !== m.id) throw new Error(`reaction ${r.id} belongs to ${r.module}, not ${m.id}`);
  return m;
}
