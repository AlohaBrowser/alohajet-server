'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const RESULT_FIELDS = ['finalText', 'isSuccess', 'completion', 'failureReason'];

async function prepareHome(workDir, id) {
  const home = path.join(workDir, id);
  // No `recursive`: the call fails if the directory already exists, so a task never
  // inherits anything (device id, accepted Terms, profiles) from a previous one.
  await fsp.mkdir(home, { mode: 0o700 });
  const dirs = {
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    TMPDIR: path.join(home, 'tmp'),
  };
  for (const d of Object.values(dirs)) await fsp.mkdir(d, { recursive: true, mode: 0o700 });
  return { home, dirs };
}

function parseLastLine(stdout) {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  try {
    const obj = JSON.parse(lines[lines.length - 1]);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const result = {};
    for (const f of RESULT_FIELDS) result[f] = obj[f] === undefined ? null : obj[f];
    return result;
  } catch {
    return null;
  }
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

// Safety net for processes that left the group (setsid) but still carry the task's
// private directory in their argv, e.g. a browser with --user-data-dir under its TMPDIR.
// Only PIDs whose command line contains this task's unique path are touched.
function killStragglers(home) {
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return 0;
  }
  let n = 0;
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const pid = Number(e);
    if (pid === process.pid) continue;
    let cmd;
    try {
      cmd = fs.readFileSync(`/proc/${e}/cmdline`, 'utf8');
    } catch {
      continue;
    }
    if (cmd.includes(home + '/') || cmd.split('\0').includes(home)) {
      try {
        process.kill(pid, 'SIGKILL');
        n++;
      } catch {}
    }
  }
  return n;
}

// Runs one task in its own process group with a fresh HOME. `run()` resolves once the
// process has exited, its group is gone and its HOME is removed; it never rejects.
class TaskProcess {
  constructor({ id, task, timeoutMs, config }) {
    this.id = id;
    this.task = task;
    this.timeoutMs = timeoutMs;
    this.config = config;
    this.child = null;
    this.killReason = null;
    this._timers = [];
  }

  kill(reason) {
    if (this.killReason) return;
    this.killReason = reason;
    if (!this.child || !this.child.pid) return;
    const pid = this.child.pid;
    killGroup(pid, 'SIGTERM');
    const t = setTimeout(() => killGroup(pid, 'SIGKILL'), this.config.killGraceMs);
    t.unref();
    this._timers.push(t);
  }

  async run() {
    const { config } = this;
    let home;
    try {
      ({ home, dirs: this.dirs } = await prepareHome(config.workDir, this.id));
    } catch (err) {
      return { status: 'failed', result: null, error: `work dir: ${err.code || err.message}` };
    }
    this.home = home;
    if (this.killReason) {
      await this._removeHome();
      return { status: this.killReason === 'timeout' ? 'timeout' : 'canceled', result: null, error: this.killReason };
    }

    const env = { ...config.taskEnv, ...this.dirs, HOME: home, USER: process.env.USER || 'jet' };
    const argv = ['-p', this.task, '--json', '--accept-terms'];

    let stdout = '';
    let stdoutDropped = false;
    let stderrTail = '';

    const outcome = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(config.bin, argv, {
          cwd: home,
          env,
          detached: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({ spawnError: err });
        return;
      }
      this.child = child;
      if (this.killReason) this.kill(this.killReason);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        stdout += d;
        if (stdout.length > config.stdoutMaxBytes) {
          stdout = stdout.slice(stdout.length - config.stdoutMaxBytes);
          stdoutDropped = true;
        }
      });
      child.stderr.on('data', (d) => {
        stderrTail += d;
        if (stderrTail.length > config.stderrTailBytes * 2) {
          stderrTail = stderrTail.slice(stderrTail.length - config.stderrTailBytes);
        }
      });

      const timer = setTimeout(() => this.kill('timeout'), this.timeoutMs);
      this._timers.push(timer);

      let exited = null;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve(exited);
      };
      child.on('error', (err) => {
        exited = exited || { spawnError: err };
        finish();
      });
      child.on('exit', (code, signal) => {
        exited = { code, signal };
        // Whatever the agent left behind in its group (a browser, a crashpad handler)
        // goes with it.
        if (child.pid) killGroup(child.pid, 'SIGKILL');
        // A grandchild holding the pipes open must not keep the task alive.
        const t = setTimeout(finish, 2000);
        t.unref();
        this._timers.push(t);
      });
      child.on('close', finish);
    });

    for (const t of this._timers) clearTimeout(t);
    if (this.child && this.child.pid) killGroup(this.child.pid, 'SIGKILL');
    killStragglers(home);
    await this._removeHome();

    stderrTail = stderrTail.slice(-config.stderrTailBytes);
    const base = {
      exitCode: outcome.code ?? null,
      exitSignal: outcome.signal ?? null,
      stderrTail,
    };

    if (outcome.spawnError) {
      return { ...base, status: 'failed', result: null, error: `spawn: ${outcome.spawnError.code || outcome.spawnError.message}` };
    }
    if (this.killReason === 'timeout') return { ...base, status: 'timeout', result: null, error: 'timeout' };
    if (this.killReason) return { ...base, status: 'canceled', result: null, error: this.killReason };

    const result = parseLastLine(stdout);
    if (result) return { ...base, status: 'done', result, error: null };
    return {
      ...base,
      status: 'failed',
      result: null,
      error: stdoutDropped ? 'no JSON result (stdout truncated)' : 'no JSON result on the last stdout line',
    };
  }

  async _removeHome() {
    if (!this.home) return;
    try {
      await fsp.rm(this.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
}

module.exports = { TaskProcess, parseLastLine, prepareHome, killStragglers };
