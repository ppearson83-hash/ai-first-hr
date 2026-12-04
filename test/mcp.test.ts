// MCP over HTTP: the tools are generated from the registry and run the same commands.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { registry } from '../src/registry.ts';
import { world, type World } from './helpers.ts';

let w: World;
let app: ReturnType<typeof createApp>;
after(() => w?.db.close());
before(async () => {
  w = await world();
  app = createApp(() => w.db);
});

async function rpc(token: string | null, body: unknown) {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
}

describe('MCP endpoint', () => {
  it('needs a valid token', async () => {
    assert.equal((await rpc(null, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
    assert.equal((await rpc('hr_' + 'x'.repeat(40), { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  });

  it('initializes and lists one tool per command, with input schemas', async () => {
    const init = await rpc(w.a.tokens.employee, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
    assert.equal(init.body.result.serverInfo.name, 'ai-first-hr');
    assert.equal((await rpc(w.a.tokens.employee, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const list = await rpc(w.a.tokens.employee, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = list.body.result.tools as { name: string; inputSchema: { properties: Record<string, unknown> }; annotations: { readOnlyHint: boolean } }[];
    assert.equal(tools.length, registry.size);
    const req = tools.find((t) => t.name === 'leave_request')!;
    assert.ok(req.inputSchema.properties.plan_code && req.inputSchema.properties.dry_run);
    assert.equal(tools.find((t) => t.name === 'leave_balance')!.annotations.readOnlyHint, true);
    for (const t of tools) assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/);
  });

  it('calls a tool as a preview by default, then submits when asked', async () => {
    const args = { plan_code: 'PTO', start_date: '2027-03-01', end_date: '2027-03-02' };
    const preview = await rpc(w.a.tokens.agent, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'leave_request', arguments: args } });
    assert.equal(preview.body.result.structuredContent.mode, 'dry_run');
    assert.equal(preview.body.result.isError, false);
    const submit = await rpc(w.a.tokens.agent, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'leave_request', arguments: { ...args, dry_run: false, rationale: 'person agreed' } } });
    assert.equal(submit.body.result.structuredContent.mode, 'applied');
    const refused = await rpc(w.a.tokens.agent, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'leave_decide', arguments: { request_id: '00000000-0000-4000-8000-000000000000', decision: 'approve', dry_run: false } } });
    assert.equal(refused.body.result.isError, true);
    assert.equal(refused.body.result.structuredContent.error.code, 'AGENT_MAY_ONLY_PREVIEW');
  });

  it('answers unknown tools and methods with JSON-RPC errors', async () => {
    assert.equal((await rpc(w.a.tokens.employee, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } })).body.error.code, -32602);
    assert.equal((await rpc(w.a.tokens.employee, { jsonrpc: '2.0', id: 7, method: 'resources/list' })).body.error.code, -32601);
  });

  it('the JSON API runs the same commands', async () => {
    const res = await app.request('/api/commands/leave.balance', { method: 'POST', headers: { authorization: `Bearer ${w.a.tokens.employee}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 200);
    const unknown = await app.request('/api/commands/nope', { method: 'POST', headers: { authorization: `Bearer ${w.a.tokens.employee}` }, body: '{}' });
    assert.equal(unknown.status, 404);
  });
});
