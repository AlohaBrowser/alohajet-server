'use strict';

// Minimal MCP server over Streamable HTTP: stateless, JSON responses (no SSE stream),
// one tool `browse` on top of the same task queue as /v1/tasks.

const { GatewayError, view, TERMINAL } = require('./tasks');

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'alohajet-gateway', version: '0.1.0' };

const BROWSE_TOOL = {
  name: 'browse',
  title: 'Browse the web with AlohaJet',
  description:
    'Give a task in plain words; an AI agent drives a headless Aloha Chromium (built-in ad blocking) ' +
    'to open pages, click and read, and returns its final answer. One task runs in a fresh browser profile.',
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'What to do, e.g. "Go to https://example.com and return the page title."' },
      timeoutSec: { type: 'integer', minimum: 1, description: 'Upper bound for this task in seconds.' },
    },
    required: ['task'],
  },
};

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handleMessage(msg, ctx) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg && msg.jsonrpc === '2.0' && msg.method === undefined && ('result' in msg || 'error' in msg)) return null;
    return rpcError(msg && msg.id, -32600, 'invalid request');
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const { id, method, params = {} } = msg;
  if (isNotification) return null;

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: [BROWSE_TOOL] } };
    case 'tools/call': {
      if (params.name !== 'browse') return rpcError(id, -32602, `unknown tool: ${params.name}`);
      let input;
      try {
        input = ctx.validateTaskInput(params.arguments || {}, ctx.config);
      } catch (err) {
        if (err instanceof GatewayError) return toolError(id, `${err.code}: ${err.message}`);
        throw err;
      }
      let rec;
      try {
        rec = ctx.manager.submit({ ...input, owner: ctx.owner });
      } catch (err) {
        if (err instanceof GatewayError) return toolError(id, `${err.code}: ${err.message}`);
        throw err;
      }
      ctx.onTask(rec);
      // Queue wait plus run time, then a margin for the kill.
      const waitMs = (input.timeoutSec + ctx.config.taskTimeoutSec) * 1000 + ctx.config.killGraceMs + 5000;
      await ctx.manager.waitFor(rec, waitMs);
      if (ctx.isGone()) {
        ctx.manager.cancel(rec.id, ctx.owner, 'client_gone');
        return null;
      }
      const v = view(rec);
      if (!TERMINAL.has(rec.status)) {
        return toolError(id, `task ${rec.id} is still ${rec.status}; poll GET /v1/tasks/${rec.id}`, v);
      }
      const ok = rec.status === 'done' && rec.result && rec.result.isSuccess === true;
      const text = rec.result && rec.result.finalText ? String(rec.result.finalText) : `task ${rec.status}: ${rec.error || (rec.result && rec.result.failureReason) || 'no answer'}`;
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }], structuredContent: v, isError: !ok },
      };
    }
    default:
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

function toolError(id, text, structured) {
  const result = { content: [{ type: 'text', text }], isError: true };
  if (structured) result.structuredContent = structured;
  return { jsonrpc: '2.0', id, result };
}

async function handleMcp(req, res, { config, manager, owner, readJson, validateTaskInput, send }) {
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { code: 'method_not_allowed', message: 'this MCP endpoint takes POST only' } }));
  }
  let gone = false;
  res.on('close', () => {
    gone = true;
  });
  let body;
  try {
    body = await readJson(req, config.maxBodyBytes);
  } catch (err) {
    if (err instanceof GatewayError && err.code === 'invalid_json') return send(res, 400, rpcError(null, -32700, 'parse error'));
    throw err;
  }
  const ctx = {
    config,
    manager,
    owner,
    validateTaskInput,
    isGone: () => gone,
    onTask: () => {},
  };
  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  if (msgs.length === 0) return send(res, 400, rpcError(null, -32600, 'empty batch'));
  const replies = (await Promise.all(msgs.map((m) => handleMessage(m, ctx)))).filter(Boolean);
  if (gone) return;
  if (replies.length === 0) {
    res.writeHead(202);
    return res.end();
  }
  const headers = {};
  const init = msgs.find((m) => m && m.method === 'initialize');
  if (init) headers['mcp-protocol-version'] = SUPPORTED.includes(init.params && init.params.protocolVersion) ? init.params.protocolVersion : SUPPORTED[0];
  return send(res, 200, batch ? replies : replies[0], headers);
}

module.exports = { handleMcp, BROWSE_TOOL };
