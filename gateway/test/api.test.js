'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, KEY2 } = require('./helpers');

let gw;
test.before(async () => {
  gw = await startApp();
});
test.after(async () => {
  await gw.close();
});

test('401 without a key, with a wrong key, with a malformed header', async () => {
  for (const opts of [{ key: null }, { key: 'wrong-key-0123456789abcdef' }, { key: null, headers: { authorization: 'Basic eDp5' } }]) {
    const r = await gw.req('POST', '/v1/tasks', { body: { task: 'x' }, ...opts });
    assert.equal(r.status, 401);
    assert.equal(r.json.error.code, 'unauthorized');
    assert.equal(r.headers.get('www-authenticate'), 'Bearer');
  }
  const r = await gw.req('GET', '/v1/tasks/00000000-0000-0000-0000-000000000000', { key: null });
  assert.equal(r.status, 401);
});

test('X-API-Key works as well as Bearer', async () => {
  const r = await gw.req('POST', '/v1/tasks?wait=10', { key: null, headers: { 'x-api-key': KEY2 }, body: { task: 'hi' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.result.finalText, 'echo:hi');
});

test('400 on bad bodies, 413 on big ones', async () => {
  const cases = [
    ['{not json', 400, 'invalid_json'],
    [[1, 2], 400, 'invalid_body'],
    [{}, 400, 'invalid_task'],
    [{ task: '' }, 400, 'invalid_task'],
    [{ task: '   ' }, 400, 'invalid_task'],
    [{ task: 42 }, 400, 'invalid_task'],
    [{ task: 'a\u0000b' }, 400, 'invalid_task'],
    [{ task: 'ok', timeoutSec: 0 }, 400, 'invalid_timeout'],
    [{ task: 'ok', timeoutSec: 1.5 }, 400, 'invalid_timeout'],
    [{ task: 'ok', timeoutSec: '10' }, 400, 'invalid_timeout'],
    [{ task: 'é'.repeat(4097) }, 413, 'task_too_large'],
    [{ task: 'x', pad: 'y'.repeat(70000) }, 413, 'payload_too_large'],
  ];
  for (const [body, status, code] of cases) {
    const r = await gw.req('POST', '/v1/tasks', { body });
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 60));
    assert.equal(r.json.error.code, code);
  }
  const ok = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'x'.repeat(8192) } });
  assert.equal(ok.status, 200);
  const badWait = await gw.req('POST', '/v1/tasks?wait=abc', { body: { task: 'x' } });
  assert.equal(badWait.status, 400);
});

test('POST returns a ticket, GET returns the parsed last stdout line', async () => {
  const r = await gw.req('POST', '/v1/tasks', { body: { task: 'Go to https://example.com' } });
  assert.equal(r.status, 202);
  assert.match(r.json.id, /^[0-9a-f-]{36}$/);
  assert.ok(['queued', 'running'].includes(r.json.status));
  assert.equal(r.headers.get('location'), `/v1/tasks/${r.json.id}`);
  const g = await gw.waitStatus(r.json.id, (s) => s === 'done');
  assert.deepEqual(g.json.result, {
    finalText: 'echo:Go to https://example.com',
    isSuccess: true,
    completion: 'complete',
    failureReason: null,
  });
  assert.ok(g.json.createdAt && g.json.startedAt && g.json.finishedAt);
  assert.equal(typeof g.json.seconds, 'number');
  assert.equal(g.json.stderrTail, undefined, 'stderr only with GATEWAY_DEBUG=1');
});

test('argv is exactly [-p, task, --json, --accept-terms], no shell', async () => {
  const task = 'argv:$(touch /tmp/pwned) `id` ; rm -rf / "quoted" \'single\'\nnewline';
  const r = await gw.req('POST', '/v1/tasks?wait=10', { body: { task } });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.json.result.finalText), ['-p', task, '--json', '--accept-terms']);
});

test('wait: 200 with the result when it finishes in time, 202 otherwise', async () => {
  const fast = await gw.req('POST', '/v1/tasks?wait=5', { body: { task: 'sleep:50' } });
  assert.equal(fast.status, 200);
  assert.equal(fast.json.status, 'done');
  assert.equal(fast.json.result.finalText, 'slept 50');

  const slow = await gw.req('POST', '/v1/tasks?wait=1', { body: { task: 'sleep:2500' } });
  assert.equal(slow.status, 202);
  assert.equal(slow.json.status, 'running');
  const g = await gw.waitStatus(slow.json.id, (s) => s === 'done');
  assert.equal(g.json.result.finalText, 'slept 2500');
});

test('crash, garbage and non-object output are failed; isSuccess=false is done', async () => {
  const crash = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'crash' } });
  assert.equal(crash.json.status, 'failed');
  assert.equal(crash.json.result, null);
  assert.match(crash.json.error, /no JSON/);

  const garbage = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'garbage' } });
  assert.equal(garbage.json.status, 'failed');

  const arr = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'array' } });
  assert.equal(arr.json.status, 'failed');

  const fail = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'fail' } });
  assert.equal(fail.json.status, 'done');
  assert.equal(fail.json.result.isSuccess, false);
  assert.equal(fail.json.result.failureReason, 'blocked');
});

test('tasks are visible to the key that made them only', async () => {
  const r = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'mine' } });
  assert.equal(r.status, 200);
  const other = await gw.req('GET', `/v1/tasks/${r.json.id}`, { key: KEY2 });
  assert.equal(other.status, 404);
  const del = await gw.req('DELETE', `/v1/tasks/${r.json.id}`, { key: KEY2 });
  assert.equal(del.status, 404);
});

test('404 and 405', async () => {
  assert.equal((await gw.req('GET', '/v1/tasks/00000000-0000-0000-0000-000000000000')).status, 404);
  assert.equal((await gw.req('GET', '/v1/tasks/not-an-id')).status, 404);
  assert.equal((await gw.req('GET', '/nope', { key: null })).status, 404);
  assert.equal((await gw.req('GET', '/v1/tasks')).status, 405);
  assert.equal((await gw.req('POST', '/healthz')).status, 405);
});

test('healthz, readyz, metrics need no key', async () => {
  const h = await gw.req('GET', '/healthz', { key: null });
  assert.equal(h.status, 200);
  assert.equal(h.json.status, 'ok');
  const r = await gw.req('GET', '/readyz', { key: null });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.checks, { alohajet: true, browser: true, workDir: true, accepting: true });
  const m = await gw.req('GET', '/metrics', { key: null });
  assert.equal(m.status, 200);
  assert.match(m.headers.get('content-type'), /text\/plain/);
  for (const name of ['gateway_tasks_queued', 'gateway_tasks_running', 'gateway_tasks_submitted_total', 'gateway_tasks_finished_total{status="done"}', 'gateway_tasks_finished_total{status="failed"}', 'gateway_tasks_rejected_total{reason="queue_full"}', 'gateway_task_duration_seconds_count']) {
    assert.ok(m.text.includes(name), name);
  }
  const done = Number(/gateway_tasks_finished_total\{status="done"\} (\d+)/.exec(m.text)[1]);
  assert.ok(done >= 1);
});

test('readyz is 503 when the binary or the browser is missing', async () => {
  const bad = await startApp({ GATEWAY_ALOHAJET_BIN: '/nonexistent/alohajet', ALOHAJET_BROWSER: '/nonexistent/chrome' });
  try {
    const r = await bad.req('GET', '/readyz', { key: null });
    assert.equal(r.status, 503);
    assert.equal(r.json.checks.alohajet, false);
    assert.equal(r.json.checks.browser, false);
    const t = await bad.req('POST', '/v1/tasks?wait=10', { body: { task: 'x' } });
    assert.equal(t.json.status, 'failed');
    assert.match(t.json.error, /spawn: ENOENT/);
  } finally {
    await bad.close();
  }
  const byPath = await startApp({ GATEWAY_ALOHAJET_BIN: 'node' });
  try {
    assert.equal((await byPath.req('GET', '/readyz', { key: null })).status, 200);
  } finally {
    await byPath.close();
  }
});

test('a client that drops a ?wait request does not cancel the task or break the server', async () => {
  const ac = new AbortController();
  const p = fetch(`${gw.base}/v1/tasks?wait=30`, {
    method: 'POST',
    headers: { authorization: `Bearer ${require('./helpers').KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'sleep:400' }),
    signal: ac.signal,
  });
  await new Promise((r) => setTimeout(r, 100));
  ac.abort();
  await assert.rejects(p);
  const ids = [...gw.app.manager.tasks.values()].filter((t) => t.status === 'running').map((t) => t.id);
  assert.equal(ids.length, 1);
  const g = await gw.waitStatus(ids[0], (s) => s === 'done');
  assert.equal(g.json.result.finalText, 'slept 400');
  assert.equal((await gw.req('GET', '/healthz', { key: null })).status, 200);
});
