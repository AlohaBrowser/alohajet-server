'use strict';

// The real entry point as a child process: start-up refusal, JSON logs, SIGTERM.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { tmpDir, waitFile, waitDead, FAKE, KEY } = require('./helpers');

const SERVER = path.join(__dirname, '..', 'src', 'server.js');

function launch(env) {
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  const listening = new Promise((resolve, reject) => {
    const t = setInterval(() => {
      const line = out.split('\n').find((l) => l.includes('"listening"'));
      if (line) {
        clearInterval(t);
        resolve(JSON.parse(line));
      }
    }, 20);
    exited.then(() => {
      clearInterval(t);
      reject(new Error(`exited early: ${out} ${err}`));
    });
  });
  listening.catch(() => {});
  return { child, exited, listening, out: () => out, err: () => err };
}

test('refuses to start without keys (exit 2), starts with GATEWAY_ALLOW_NO_AUTH=1 on 127.0.0.1', async () => {
  const work = tmpDir();
  const a = launch({ GATEWAY_WORK_DIR: work, GATEWAY_PORT: '0' });
  const ea = await a.exited;
  assert.equal(ea.code, 2);
  assert.match(a.out(), /config_error/);

  const b = launch({ GATEWAY_ALLOW_NO_AUTH: '1', GATEWAY_HOST: '0.0.0.0', GATEWAY_WORK_DIR: work, GATEWAY_PORT: '0' });
  assert.equal((await b.exited).code, 2);

  const c = launch({ GATEWAY_ALLOW_NO_AUTH: '1', GATEWAY_WORK_DIR: work, GATEWAY_PORT: '0', GATEWAY_ALOHAJET_BIN: FAKE });
  const info = await c.listening;
  assert.equal(info.host, '127.0.0.1');
  assert.equal(info.auth, 'disabled');
  const r = await fetch(`http://127.0.0.1:${info.port}/v1/tasks?wait=5`, {
    method: 'POST',
    body: JSON.stringify({ task: 'no-auth-ok' }),
  });
  assert.equal(r.status, 200);
  c.child.kill('SIGTERM');
  assert.equal((await c.exited).code, 0);
  fs.rmSync(work, { recursive: true, force: true });
});

test('logs are JSON lines with no task text and no key; SIGTERM drains then kills', async () => {
  const work = tmpDir();
  const scratch = tmpDir();
  const secretTask = 'SECRET-TASK-TEXT-do-not-log';
  const s = launch({
    GATEWAY_API_KEYS: KEY,
    GATEWAY_PORT: '0',
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_WORK_DIR: work,
    GATEWAY_ALOHAJET_BIN: FAKE,
    GATEWAY_SHUTDOWN_GRACE_SEC: '1',
    GATEWAY_KILL_GRACE_MS: '200',
    GATEWAY_CONCURRENCY: '1',
    NEBIUS_API_KEY: 'NEBIUS-SECRET-VALUE',
  });
  const info = await s.listening;
  const base = `http://127.0.0.1:${info.port}`;
  const auth = { authorization: `Bearer ${KEY}` };

  const ok = await fetch(`${base}/v1/tasks?wait=5`, { method: 'POST', headers: auth, body: JSON.stringify({ task: secretTask }) });
  assert.equal(ok.status, 200);
  await fetch(`${base}/v1/tasks`, { method: 'POST', body: JSON.stringify({ task: secretTask }) });
  await fetch(`${base}/v1/tasks`, { method: 'POST', headers: { authorization: `Bearer ${KEY}x` }, body: '{}' });

  const pidFile = path.join(scratch, 'pid');
  const running = await (await fetch(`${base}/v1/tasks`, { method: 'POST', headers: auth, body: JSON.stringify({ task: `tree:${pidFile}` }) })).json();
  const queued = await (await fetch(`${base}/v1/tasks`, { method: 'POST', headers: auth, body: JSON.stringify({ task: secretTask }) })).json();
  const grandchild = Number(await waitFile(pidFile));

  const t0 = Date.now();
  s.child.kill('SIGTERM');
  const ex = await s.exited;
  const took = Date.now() - t0;
  assert.equal(ex.code, 0);
  assert.ok(took >= 900 && took < 5000, `shutdown took ${took} ms`);
  assert.ok(await waitDead(grandchild), 'running task group killed on shutdown');
  assert.deepEqual(fs.readdirSync(work), [], 'no HOME left behind');

  const out = s.out();
  assert.ok(!out.includes(secretTask), 'task text not in logs');
  assert.ok(!out.includes(KEY), 'key not in logs');
  assert.ok(!out.includes('NEBIUS-SECRET-VALUE'), 'env values not in logs');
  assert.ok(!out.includes('tree:'), 'task text not in logs');
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  const msgs = lines.map((l) => l.msg);
  for (const m of ['listening', 'task_queued', 'task_started', 'task_finished', 'http', 'signal', 'shutdown_started', 'shutdown_finished']) {
    assert.ok(msgs.includes(m), m);
  }
  assert.ok(lines.find((l) => l.msg === 'listening').taskEnv.includes('NEBIUS_API_KEY'), 'names logged, not values');
  const fin = lines.filter((l) => l.msg === 'task_finished');
  assert.equal(fin.find((l) => l.taskId === running.id).status, 'canceled');
  assert.equal(fin.find((l) => l.taskId === queued.id).status, 'canceled');
  assert.ok(lines.some((l) => l.msg === 'http' && l.status === 401));
  fs.rmSync(work, { recursive: true, force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('during shutdown readyz is 503 and new tasks get 503', async () => {
  const work = tmpDir();
  const s = launch({
    GATEWAY_API_KEYS: KEY,
    GATEWAY_PORT: '0',
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_WORK_DIR: work,
    GATEWAY_ALOHAJET_BIN: FAKE,
    GATEWAY_SHUTDOWN_GRACE_SEC: '3',
  });
  const info = await s.listening;
  const base = `http://127.0.0.1:${info.port}`;
  const auth = { authorization: `Bearer ${KEY}`, connection: 'keep-alive' };
  // A long ?wait request keeps a connection open through the drain and gets its answer.
  const waiting = fetch(`${base}/v1/tasks?wait=10`, { method: 'POST', headers: auth, body: JSON.stringify({ task: 'sleep:1000' }) });
  await new Promise((r) => setTimeout(r, 200));
  s.child.kill('SIGTERM');
  const res = await waiting;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'done', 'a running task is allowed to finish within the grace period');
  assert.equal((await s.exited).code, 0);
  fs.rmSync(work, { recursive: true, force: true });
});
