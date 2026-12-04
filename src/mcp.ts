import type { Db } from './core/db.ts';
import type { Session } from './core/command.ts';
import type { Registry, RunResult } from './core/runner.ts';
import { run } from './core/runner.ts';
import { jsonSchemaOf } from './commands/core.ts';

/**
 * MCP over streamable HTTP, JSON responses only (no server-sent events needed for these tools). One tool per
 * command, generated from the registry, so a new command is a new tool with no extra code.
 */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export const toolName = (commandId: string) => commandId.replace(/\./g, '_');

interface JsonRpc {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * A module's own MCP surface (/mcp/<module>): only that module's tools plus the core ones (describe, explain, undo,
 * events, tasks). Every call still goes through the one runner, so identity, agent limits, dry run, rules, the event
 * log and undo are the same whichever surface a client connected to.
 */
export interface Surface {
  id: string;
  title: string;
  summary: string;
  commands: Set<string>;
}

export function listTools(registry: Registry, surface?: Surface) {
  return [...registry.values()].filter((c) => !surface || surface.commands.has(c.id)).map((c) => {
    const schema = jsonSchemaOf(c.input) as { properties?: Record<string, unknown>; required?: string[] };
    const properties = { ...(schema.properties ?? {}) };
    if (c.tier !== 'query') {
      properties.dry_run = { type: 'boolean', default: true, description: 'Preview only (the default). Send false to submit after the person agrees.' };
      properties.idempotency_key = { type: 'string', description: 'Send the same key when retrying a submit.' };
    }
    properties.rationale = { type: 'string', description: 'Why you are calling this, for the audit trail.' };
    return {
      name: toolName(c.id),
      title: c.title,
      description: `${c.description}${c.tier === 'human_only' ? ' Agents may only preview this.' : ''}`,
      inputSchema: { type: 'object', properties, required: schema.required ?? [], additionalProperties: false },
      annotations: { readOnlyHint: c.tier === 'query', destructiveHint: false, idempotentHint: c.tier === 'query', openWorldHint: false },
    };
  });
}

function toolResult(res: RunResult) {
  return {
    content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
    structuredContent: res,
    isError: !res.ok,
  };
}

export async function handleMcp(db: Db, registry: Registry, session: Session, msg: JsonRpc, surface?: Surface): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  if (msg.id === undefined) return null; // a notification, such as notifications/initialized
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: surface ? `ai-first-hr/${surface.id}` : 'ai-first-hr', version: '0.1.0' },
        instructions:
          (surface ? `${surface.title}: ${surface.summary} This is one module's tools; the full set is at /mcp. ` : '') +
          'HR system for one organisation. Call org_overview first to see who is here and what to try; core_describe lists every command. Every change previews by default (dry_run true): show the person the summary and explanation, and submit with dry_run false only after they agree.',
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: listTools(registry, surface) });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const def = [...registry.values()].find((c) => toolName(c.id) === name && (!surface || surface.commands.has(c.id)));
      if (!def) return fail(-32602, `unknown tool ${name}`);
      const { dry_run, idempotency_key, rationale, ...input } = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const res = await run(db, registry, session, {
        command: def.id, input, dry_run: dry_run === false ? false : true,
        idempotency_key: typeof idempotency_key === 'string' ? idempotency_key : undefined,
        rationale: typeof rationale === 'string' ? rationale.slice(0, 1000) : undefined,
      });
      return reply(toolResult(res));
    }
    default:
      return fail(-32601, `method ${msg.method} not supported`);
  }
}
