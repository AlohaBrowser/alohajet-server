'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, tmpDir, waitDead, waitFile, alive, sleep } = require('./helpers');

let gw;
let scratch;
test.before(async () => {
  scratch = tmpDir('gw-scratch-');
  gw = await startApp({
    GATEWAY_CONCURRENCY: '4',
    ALOHAJET_PROBE: 'probe-value',
    NEBIUS_API_KEY: 'nebius-test-key',
    AWS_SECRET_ACCESS_KEY: 'must-not-leak',
    SOME_RANDOM_VAR: 'nope',
  });
});
test.after(async () => {
  await gw.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('timeout kills the whole process group, grandchildren included', async () => {
  const pidFile = path.join(scratch, 'tree.pid');
  const r = await gw.req('POST', '/v1/tasks', { body: { task: `tree:${pidFile}`, timeoutSec: 1 } });
  const grandchild = Number(await waitFile(pidFile));
  assert.ok(alive(grandchild));
  const g = await gw.waitStatus(r.json.id, (s) => s === 'timeout', 8000);
  assert.equal(g.json.result, null);
  assert.equal(g.json.error, 'timeout');
  assert.ok(await waitDead(grandchild), 'grandchild that ignores SIGTERM is SIGKILLed with its group');
  assert.ok(g.json.seconds >= 1 && g.json.seconds < 4, `seconds=${g.json.seconds}`);
});

test('timeout escalates to SIGKILL when SIGTERM is ignored', async () => {
  const r = await gw.req('POST', '/v1/tasks?wait=8', { body: { task: 'hang-ignore-term', timeoutSec: 1 } });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'timeout');
});

test('timeoutSec is capped by GATEWAY_TASK_TIMEOUT_SEC', async () => {
  const capped = await startApp({ GATEWAY_TASK_TIMEOUT_SEC: '1' });
  try {
    const r = await capped.req('POST', '/v1/tasks?wait=8', { body: { task: 'hang', timeoutSec: 999 } });
    assert.equal(r.json.status, 'timeout');
    assert.ok(r.json.seconds < 3);
  } finally {
    await capped.close();
  }
});

test('a process that left the group but carries the task dir in argv is killed', async () => {
  const pidFile = path.join(scratch, 'escape.pid');
  const r = await gw.req('POST', '/v1/tasks?wait=8', { body: { task: `escape:${pidFile}` } });
  assert.equal(r.json.status, 'done');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(await waitDead(pid), 'straggler killed');
});

test('DELETE cancels a running task and kills its group', async () => {
  const pidFile = path.join(scratch, 'cancel.pid');
  const r = await gw.req('POST', '/v1/tasks', { body: { task: `tree:${pidFile}` } });
  const grandchild = Number(await waitFile(pidFile));
  const d = await gw.req('DELETE', `/v1/tasks/${r.json.id}`);
  assert.equal(d.status, 200);
  assert.equal(d.json.status, 'canceled');
  assert.ok(await waitDead(grandchild));
  assert.ok(!fs.existsSync(path.join(gw.workDir, r.json.id)), 'HOME removed after cancel');
  const again = await gw.req('DELETE', `/v1/tasks/${r.json.id}`);
  assert.equal(again.status, 200);
  assert.equal(again.json.status, 'canceled');
});

test('each task gets a fresh private HOME that is removed afterwards', async () => {
  const a = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'home' } });
  const b = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'home' } });
  const ia = JSON.parse(a.json.result.finalText);
  const ib = JSON.parse(b.json.result.finalText);
  assert.notEqual(ia.home, ib.home);
  for (const [info, rec] of [[ia, a.json], [ib, b.json]]) {
    assert.equal(info.home, path.join(gw.workDir, rec.id));
    assert.deepEqual(info.entries, ['.cache', '.config', '.local', 'tmp'], 'no .alohajet from an earlier task');
    assert.equal(info.mode, '700');
    assert.equal(info.cwd, info.home);
    assert.equal(info.tmpdir, path.join(info.home, 'tmp'));
    assert.equal(info.xdgConfig, path.join(info.home, '.config'));
    assert.equal(info.xdgCache, path.join(info.home, '.cache'));
    assert.ok(!fs.existsSync(info.home), 'HOME removed');
  }
});

test('the task process sees allowlisted env only', async () => {
  const r = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'env' } });
  const { keys, probe } = JSON.parse(r.json.result.finalText);
  assert.equal(probe, 'probe-value');
  assert.ok(keys.includes('NEBIUS_API_KEY'));
  assert.ok(keys.includes('PATH'));
  for (const k of ['GATEWAY_API_KEYS', 'AWS_SECRET_ACCESS_KEY', 'SOME_RANDOM_VAR', 'GATEWAY_WORK_DIR']) {
    assert.ok(!keys.includes(k), `${k} leaked`);
  }
  const allowed = /^(ALOHAJET_.*|NEBIUS_API_KEY|PATH|HOME|USER|TMPDIR|XDG_(CONFIG|CACHE|DATA|STATE)_HOME|LANG|LC_ALL|TZ)$/;
  for (const k of keys) assert.match(k, allowed);
});

test('stderr tail is kept bounded and shown only with GATEWAY_DEBUG=1', async () => {
  const dbg = await startApp({ GATEWAY_DEBUG: '1' });
  try {
    const r = await dbg.req('POST', '/v1/tasks?wait=10', { body: { task: 'stderr' } });
    assert.equal(r.json.status, 'done');
    assert.ok(r.json.stderrTail.includes('TAIL-MARKER'));
    assert.ok(r.json.stderrTail.length <= 8192);
    assert.equal(r.json.exitCode, 0);
  } finally {
    await dbg.close();
  }
  const plain = await gw.req('POST', '/v1/tasks?wait=10', { body: { task: 'stderr' } });
  assert.equal(plain.json.stderrTail, undefined);
});

test('work dir leftovers named like task ids are removed at start, others kept', async () => {
  const dir = tmpDir('gw-left-');
  const stale = path.join(dir, '11111111-2222-3333-4444-555555555555');
  fs.mkdirSync(path.join(stale, '.alohajet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
  const g = await startApp({ GATEWAY_WORK_DIR: dir });
  try {
    assert.ok(!fs.existsSync(stale));
    assert.ok(fs.existsSync(path.join(dir, 'keep.txt')));
  } finally {
    await g.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  await sleep(0);
});
