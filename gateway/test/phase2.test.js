'use strict';

// Phase 2: SSE status events and the MCP endpoint.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, KEY, KEY2 } = require('./helpers');

let gw;
test.before(async () => {
  gw = await startApp();
});
test.after(async () => {
  await gw.close();
});

async function readSse(res) {
  const events = [];
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.*)$/m.exec(block);
      const data = /^data: (.*)$/m.exec(block);
      if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
    }
  }
  return events;
}

test('SSE streams status changes and ends on a terminal one', async () => {
  const r = await gw.req('POST', '/v1/tasks', { body: { task: 'sleep:400' } });
  const res = await fetch(`${gw.base}/v1/tasks/${r.json.id}/events`, { headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const events = await readSse(res);
  const statuses = events.map((e) => e.data.status);
  assert.equal(statuses[statuses.length - 1], 'done');
  assert.ok(statuses.includes('running'));
  assert.equal(events[events.length - 1].data.result.finalText, 'slept 400');

  const finished = await fetch(`${gw.base}/v1/tasks/${r.json.id}/events`, { headers: { authorization: `Bearer ${KEY}` } });
  assert.deepEqual((await readSse(finished)).map((e) => e.data.status), ['done']);

  const unauth = await fetch(`${gw.base}/v1/tasks/${r.json.id}/events`);
  assert.equal(unauth.status, 401);
  const other = await fetch(`${gw.base}/v1/tasks/${r.json.id}/events`, { headers: { authorization: `Bearer ${KEY2}` } });
  assert.equal(other.status, 404);
});

async function mcp(body, key = KEY) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${gw.base}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
}

test('MCP: initialize, notifications, tools/list, tools/call browse', async () => {
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, null)).status, 401);

  const init = await mcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2025-03-26');
  assert.ok(init.json.result.capabilities.tools);
  assert.equal(init.json.result.serverInfo.name, 'alohajet-gateway');

  const note = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);

  const list = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.json.result.tools.map((t) => t.name), ['browse']);
  assert.deepEqual(list.json.result.tools[0].inputSchema.required, ['task']);

  const call = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browse', arguments: { task: 'hello mcp' } } });
  assert.equal(call.json.id, 3);
  assert.equal(call.json.result.isError, false);
  assert.deepEqual(call.json.result.content, [{ type: 'text', text: 'echo:hello mcp' }]);
  assert.equal(call.json.result.structuredContent.status, 'done');
  // The task shows up in the REST API for the same key.
  const g = await gw.req('GET', `/v1/tasks/${call.json.result.structuredContent.id}`);
  assert.equal(g.json.status, 'done');

  const bad = await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browse', arguments: { task: '' } } });
  assert.equal(bad.json.result.isError, true);
  const failed = await mcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browse', arguments: { task: 'crash' } } });
  assert.equal(failed.json.result.isError, true);
  assert.match(failed.json.result.content[0].text, /failed/);

  assert.equal((await mcp({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } })).json.error.code, -32602);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 7, method: 'nope' })).json.error.code, -32601);
  assert.deepEqual((await mcp({ jsonrpc: '2.0', id: 8, method: 'ping' })).json.result, {});

  const batch = await mcp([{ jsonrpc: '2.0', id: 9, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }]);
  assert.deepEqual(batch.json, [{ jsonrpc: '2.0', id: 9, result: {} }]);

  const get = await fetch(`${gw.base}/mcp`, { headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(get.status, 405);
  const parse = await fetch(`${gw.base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: '{' });
  assert.equal((await parse.json()).error.code, -32700);
});
