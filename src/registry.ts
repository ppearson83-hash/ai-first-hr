import type { CommandDef } from './core/command.ts';
import { coreCommands } from './commands/core.ts';
import { hire } from './commands/employment.ts';
import { decideLeave, leaveBalance, requestLeave } from './commands/leave.ts';
import { createUnit, overview } from './commands/org.ts';

/** Every command in the system. MCP tools, the HTTP API and `core.describe` are all generated from this map. */
export const registry = new Map<string, CommandDef>();

for (const c of [
  ...coreCommands(() => registry),
  overview,
  createUnit,
  hire,
  requestLeave,
  decideLeave,
  leaveBalance,
] as CommandDef[]) {
  if (registry.has(c.id)) throw new Error(`duplicate command ${c.id}`);
  registry.set(c.id, c);
}
