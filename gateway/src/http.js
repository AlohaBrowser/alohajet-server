'use strict';

const { GatewayError, view, TERMINAL } = require('./tasks');
const { readiness } = require('./ready');
const { handleMcp } = require('./mcp');

const TASK_PATH = /^\/v1\/tasks\/([0-9a-f-]{36})$/;
const EVENTS_PATH = /^\/v1\/tasks\/([0-9a-f-]{36})\/events$/;

function send(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

function sendError(res, status, code, message, headers) {
  send(res, status, { error: { code, message } }, headers);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new GatewayError(413, 'payload_too_large', `body over ${limit} bytes`));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        failed = true;
        reject(new GatewayError(413, 'payload_too_large', `body over ${limit} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (e) => {
      if (!failed) reject(e);
    });
  });
}

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  try {
    return JSON.parse(raw);
  } catch {
    throw new GatewayError(400, 'invalid_json', 'body must be a JSON object');
  }
}

// Validates {task, timeoutSec}; shared by REST and MCP.
function validateTaskInput(body, config) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new GatewayError(400, 'invalid_body', 'body must be a JSON object');
  }
  const { task } = body;
  if (typeof task !== 'string' || task.trim() === '') {
    throw new GatewayError(400, 'invalid_task', '"task" must be a non-empty string');
  }
  if (Buffer.byteLength(task, 'utf8') > config.maxTaskBytes) {
    throw new GatewayError(413, 'task_too_large', `"task" is limited to ${config.maxTaskBytes} bytes`);
  }
  if (task.includes('\0')) throw new GatewayError(400, 'invalid_task', '"task" must not contain NUL');
  let timeoutSec = config.taskTimeoutSec;
  if (body.timeoutSec !== undefined && body.timeoutSec !== null) {
    if (!Number.isInteger(body.timeoutSec) || body.timeoutSec < 1) {
      throw new GatewayError(400, 'invalid_timeout', '"timeoutSec" must be a positive integer');
    }
    timeoutSec = Math.min(body.timeoutSec, config.taskTimeoutSec);
  }
  return { task, timeoutSec };
}

function parseWait(url, config) {
  const raw = url.searchParams.get('wait');
  if (raw === null) return 0;
  if (!/^\d+$/.test(raw)) throw new GatewayError(400, 'invalid_wait', '"wait" must be whole seconds');
  return Math.min(Number(raw), config.maxWaitSec);
}

function metricsText(manager) {
  const s = manager.stats();
  const lines = [
    '# HELP gateway_tasks_queued Tasks waiting for a slot.',
    '# TYPE gateway_tasks_queued gauge',
    `gateway_tasks_queued ${s.queued}`,
    '# HELP gateway_tasks_running Tasks running now.',
    '# TYPE gateway_tasks_running gauge',
    `gateway_tasks_running ${s.running}`,
    '# HELP gateway_tasks_stored Task records held in memory.',
    '# TYPE gateway_tasks_stored gauge',
    `gateway_tasks_stored ${s.stored}`,
    '# HELP gateway_tasks_submitted_total Tasks accepted.',
    '# TYPE gateway_tasks_submitted_total counter',
    `gateway_tasks_submitted_total ${s.submitted}`,
    '# HELP gateway_tasks_finished_total Tasks finished, by final status.',
    '# TYPE gateway_tasks_finished_total counter',
    ...Object.entries(s.finished).map(([k, v]) => `gateway_tasks_finished_total{status="${k}"} ${v}`),
    '# HELP gateway_tasks_succeeded_total Finished tasks whose result had isSuccess=true.',
    '# TYPE gateway_tasks_succeeded_total counter',
    `gateway_tasks_succeeded_total ${s.succeeded}`,
    '# HELP gateway_tasks_rejected_total Submissions refused, by reason.',
    '# TYPE gateway_tasks_rejected_total counter',
    ...Object.entries(s.rejected).map(([k, v]) => `gateway_tasks_rejected_total{reason="${k}"} ${v}`),
    '# HELP gateway_task_duration_seconds Run time of finished tasks.',
    '# TYPE gateway_task_duration_seconds summary',
    `gateway_task_duration_seconds_sum ${s.durationSum.toFixed(3)}`,
    `gateway_task_duration_seconds_count ${s.durationCount}`,
  ];
  return lines.join('\n') + '\n';
}

function streamEvents(req, res, manager, rec, debug) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  let last = null;
  const push = (r) => {
    if (r.id !== rec.id || r.status === last) return;
    last = r.status;
    res.write(`event: status\ndata: ${JSON.stringify(view(r, { debug }))}\n\n`);
    if (TERMINAL.has(r.status)) cleanup(true);
  };
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  ping.unref();
  let closed = false;
  function cleanup(end) {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    manager.off('update', push);
    if (end) res.end();
  }
  manager.on('update', push);
  req.on('close', () => cleanup(false));
  push(rec);
}

function createHandler({ config, manager, auth, logger }) {
  async function route(req, res, url, ctx) {
    const { pathname } = url;
    const method = req.method;

    if (pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, 'method_not_allowed', 'use GET');
      return send(res, 200, { status: 'ok' });
    }
    if (pathname === '/readyz') {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, 'method_not_allowed', 'use GET');
      const r = readiness(config, manager);
      return send(res, r.ready ? 200 : 503, { status: r.ready ? 'ready' : 'not_ready', checks: r.checks });
    }
    if (pathname === '/metrics') {
      if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', 'use GET');
      const body = metricsText(manager);
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(body);
    }

    const isApi = pathname === '/v1/tasks' || pathname.startsWith('/v1/tasks/') || pathname === '/mcp';
    if (!isApi) return sendError(res, 404, 'not_found', 'no such endpoint');

    const owner = auth.check(req);
    if (owner === null) {
      return sendError(res, 401, 'unauthorized', 'missing or invalid API key', { 'www-authenticate': 'Bearer' });
    }
    ctx.owner = owner;

    if (pathname === '/mcp') return handleMcp(req, res, { config, manager, owner, readJson, validateTaskInput, send });

    if (pathname === '/v1/tasks') {
      if (method !== 'POST') return sendError(res, 405, 'method_not_allowed', 'use POST');
      const wait = parseWait(url, config);
      const body = await readJson(req, config.maxBodyBytes);
      const input = validateTaskInput(body, config);
      const rec = manager.submit({ ...input, owner });
      ctx.taskId = rec.id;
      if (wait > 0) {
        let gone = false;
        req.on('close', () => {
          gone = true;
        });
        res.on('close', () => {
          gone = true;
        });
        await manager.waitFor(rec, wait * 1000);
        if (gone) return;
        return send(res, TERMINAL.has(rec.status) ? 200 : 202, view(rec, { debug: config.debug }));
      }
      return send(res, 202, { id: rec.id, status: rec.status }, { location: `/v1/tasks/${rec.id}` });
    }

    let m = EVENTS_PATH.exec(pathname);
    if (m) {
      if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', 'use GET');
      const rec = manager.get(m[1], owner);
      if (!rec) return sendError(res, 404, 'not_found', 'no such task');
      ctx.taskId = rec.id;
      return streamEvents(req, res, manager, rec, config.debug);
    }

    m = TASK_PATH.exec(pathname);
    if (m) {
      ctx.taskId = m[1];
      if (method === 'GET') {
        const rec = manager.get(m[1], owner);
        if (!rec) return sendError(res, 404, 'not_found', 'no such task');
        return send(res, 200, view(rec, { debug: config.debug }));
      }
      if (method === 'DELETE') {
        const rec = manager.cancel(m[1], owner);
        if (!rec) return sendError(res, 404, 'not_found', 'no such task');
        if (!TERMINAL.has(rec.status)) await manager.waitFor(rec, config.killGraceMs + 5000);
        return send(res, 200, view(rec, { debug: config.debug }));
      }
      return sendError(res, 405, 'method_not_allowed', 'use GET or DELETE');
    }
    return sendError(res, 404, 'not_found', 'no such endpoint');
  }

  return async function handler(req, res) {
    const started = process.hrtime.bigint();
    let url;
    try {
      url = new URL(req.url, 'http://gateway');
    } catch {
      return sendError(res, 400, 'bad_request', 'invalid URL');
    }
    const ctx = { owner: null, taskId: null };
    res.on('finish', () => {
      // Path only: the query carries nothing but `wait`, and the body is never logged.
      logger.info('http', {
        method: req.method,
        path: url.pathname,
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1000000n),
        owner: ctx.owner,
        taskId: ctx.taskId,
      });
    });
    try {
      await route(req, res, url, ctx);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof GatewayError) {
        const headers = err.status === 429 ? { 'retry-after': '5' } : {};
        return sendError(res, err.status, err.code, err.message, headers);
      }
      logger.error('internal_error', { message: err.message });
      sendError(res, 500, 'internal', 'internal error');
    }
  };
}

module.exports = { createHandler, validateTaskInput, metricsText };
