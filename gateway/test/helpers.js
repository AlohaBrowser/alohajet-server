'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const FAKE = path.join(__dirname, 'fixtures', 'fake-alohajet.js');
const KEY = 'test-key-0123456789abcdef';
const KEY2 = 'other-key-0123456789abcdef';
fs.chmodSync(FAKE, 0o755);

function tmpDir(prefix = 'gw-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureLogger() {
  const lines = [];
  const stream = { write: (s) => lines.push(s) };
  const { createLogger } = require('../src/log');
  return { logger: createLogger(stream), lines };
}

async function startApp(env = {}) {
  const workDir = tmpDir('gw-work-');
  const config = loadConfig({
    PATH: process.env.PATH,
    GATEWAY_API_KEYS: `${KEY},${KEY2}`,
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_PORT: '0',
    GATEWAY_ALOHAJET_BIN: FAKE,
    GATEWAY_WORK_DIR: workDir,
    GATEWAY_KILL_GRACE_MS: '300',
    GATEWAY_SHUTDOWN_GRACE_SEC: '1',
    ...env,
  });
  const { logger, lines } = captureLogger();
  const app = createApp(config, { logger });
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;

  async function req(method, p, { body, key = KEY, headers = {} } = {}) {
    const h = { ...headers };
    if (key) h.authorization = `Bearer ${key}`;
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers: h,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text, headers: res.headers };
  }

  async function waitStatus(id, pred, ms = 10000) {
    const until = Date.now() + ms;
    for (;;) {
      const r = await req('GET', `/v1/tasks/${id}`);
      if (pred(r.json && r.json.status, r)) return r;
      if (Date.now() > until) throw new Error(`timeout waiting, last ${JSON.stringify(r.json)}`);
      await sleep(25);
    }
  }

  return {
    app,
    config,
    base,
    req,
    waitStatus,
    lines,
    workDir,
    close: async () => {
      await app.stop();
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers kill(0); count it as dead.
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !/\) Z /.test(stat);
  } catch {
    return false;
  }
}

async function waitDead(pid, ms = 5000) {
  const until = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() > until) return false;
    await sleep(25);
  }
  return true;
}

async function waitFile(p, ms = 5000) {
  const until = Date.now() + ms;
  while (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') === '') {
    if (Date.now() > until) throw new Error(`no file ${p}`);
    await sleep(20);
  }
  return fs.readFileSync(p, 'utf8');
}

module.exports = { startApp, tmpDir, sleep, alive, waitDead, waitFile, FAKE, KEY, KEY2 };
