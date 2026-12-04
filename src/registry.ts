import type { CommandDef } from './core/command.ts';
import { registerReaction } from './core/reactions.ts';
import { coreCommands } from './commands/core.ts';
import { overview } from './commands/org.ts';
import { taskCommands } from './commands/task.ts';
import { modules } from './modules/index.ts';

/** Every command in the system. MCP tools, the HTTP API and `core.describe` are all generated from this map. */
export const registry = new Map<string, CommandDef>();

/** Which MCP surface each command belongs to: core (on every surface), or a module id. Used for /mcp/<module>. */
export const surfaceOf = new Map<string, string>();

function add(c: CommandDef, surface: string) {
  if (registry.has(c.id)) throw new Error(`duplicate command ${c.id}`);
  registry.set(c.id, c);
  surfaceOf.set(c.id, surface);
}

// Core: describe, explain, undo, events, agents, the shared inbox and the organisation overview, on every surface.
for (const c of [...coreCommands(() => registry), overview, ...taskCommands] as CommandDef[]) add(c, 'core');
for (const m of modules) {
  for (const c of m.commands) add(c, m.id);
  for (const r of m.reactions ?? []) registerReaction(r);
}
