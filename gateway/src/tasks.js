'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { TaskProcess } = require('./runner');

const TERMINAL = new Set(['done', 'failed', 'timeout', 'canceled']);

class GatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class TaskManager extends EventEmitter {
  constructor({ config, logger, Process = TaskProcess }) {
    super();
    this.setMaxListeners(0);
    this.config = config;
    this.logger = logger;
    this.Process = Process;
    this.tasks = new Map();
    this.queue = [];
    this.running = new Map();
    this.draining = false;
    this.counters = {
      submitted: 0,
      rejected: { queue_full: 0, shutting_down: 0 },
      finished: { done: 0, failed: 0, timeout: 0, canceled: 0 },
      succeeded: 0,
      durationSum: 0,
      durationCount: 0,
    };
    const every = Math.max(250, Math.min((config.resultTtlSec * 1000) / 2, 30000));
    this._sweeper = setInterval(() => this.sweep(), every);
    this._sweeper.unref();
  }

  submit({ task, timeoutSec, owner }) {
    if (this.draining) {
      this.counters.rejected.shutting_down++;
      throw new GatewayError(503, 'shutting_down', 'the gateway is shutting down');
    }
    if (this.queue.length >= this.config.queueMax && this.running.size >= this.config.concurrency) {
      this.counters.rejected.queue_full++;
      throw new GatewayError(429, 'queue_full', 'too many tasks waiting, retry later');
    }
    const rec = {
      id: crypto.randomUUID(),
      owner,
      task,
      taskBytes: Buffer.byteLength(task, 'utf8'),
      timeoutSec,
      status: 'queued',
      createdAt: new Date(),
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
      exitCode: null,
      stderrTail: null,
      proc: null,
    };
    this.tasks.set(rec.id, rec);
    this.queue.push(rec.id);
    this.counters.submitted++;
    this.logger.info('task_queued', { taskId: rec.id, owner, taskBytes: rec.taskBytes, timeoutSec });
    this._emit(rec);
    this._pump();
    return rec;
  }

  get(id, owner) {
    const rec = this.tasks.get(id);
    if (!rec) return null;
    if (owner !== undefined && rec.owner !== owner) return null;
    if (this._expired(rec)) {
      this.tasks.delete(id);
      return null;
    }
    return rec;
  }

  cancel(id, owner, reason = 'canceled') {
    const rec = this.get(id, owner);
    if (!rec) return null;
    if (rec.status === 'queued') {
      this.queue = this.queue.filter((q) => q !== id);
      this._finish(rec, { status: 'canceled', result: null, error: reason });
    } else if (rec.status === 'running' && rec.proc) {
      rec.proc.kill(reason);
    }
    return rec;
  }

  // Resolves with the record once it is terminal, or after `ms`.
  waitFor(rec, ms) {
    if (TERMINAL.has(rec.status) || ms <= 0) return Promise.resolve(rec);
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimeout(timer);
        this.off('update', onUpdate);
        resolve(rec);
      };
      const onUpdate = (r) => {
        if (r.id === rec.id && TERMINAL.has(r.status)) done();
      };
      timer = setTimeout(done, ms);
      this.on('update', onUpdate);
    });
  }

  _pump() {
    while (!this.draining && this.running.size < this.config.concurrency && this.queue.length > 0) {
      const id = this.queue.shift();
      const rec = this.tasks.get(id);
      if (!rec || rec.status !== 'queued') continue;
      this._start(rec);
    }
  }

  _start(rec) {
    rec.status = 'running';
    rec.startedAt = new Date();
    const proc = new this.Process({
      id: rec.id,
      task: rec.task,
      timeoutMs: rec.timeoutSec * 1000,
      config: this.config,
    });
    rec.proc = proc;
    const p = proc.run().then(
      (out) => this._finish(rec, out),
      (err) => this._finish(rec, { status: 'failed', result: null, error: `internal: ${err.message}` }),
    );
    this.running.set(rec.id, p);
    this.logger.info('task_started', { taskId: rec.id, running: this.running.size, queued: this.queue.length });
    this._emit(rec);
  }

  _finish(rec, out) {
    if (TERMINAL.has(rec.status)) return;
    rec.status = out.status;
    rec.result = out.result || null;
    rec.error = out.error || null;
    rec.exitCode = out.exitCode ?? null;
    rec.stderrTail = out.stderrTail || null;
    rec.finishedAt = new Date();
    rec.task = null;
    rec.proc = null;
    this.running.delete(rec.id);
    this.counters.finished[rec.status]++;
    if (rec.result && rec.result.isSuccess === true) this.counters.succeeded++;
    if (rec.startedAt) {
      this.counters.durationSum += (rec.finishedAt - rec.startedAt) / 1000;
      this.counters.durationCount++;
    }
    this.logger.info('task_finished', {
      taskId: rec.id,
      status: rec.status,
      isSuccess: rec.result ? rec.result.isSuccess : null,
      exitCode: rec.exitCode,
      seconds: seconds(rec),
      error: rec.error,
    });
    this._emit(rec);
    this._pump();
  }

  _emit(rec) {
    this.emit('update', rec);
  }

  _expired(rec) {
    return rec.finishedAt && Date.now() - rec.finishedAt.getTime() > this.config.resultTtlSec * 1000;
  }

  sweep() {
    for (const [id, rec] of this.tasks) if (this._expired(rec)) this.tasks.delete(id);
  }

  stats() {
    return { queued: this.queue.length, running: this.running.size, stored: this.tasks.size, ...this.counters };
  }

  // Last resort on a second signal: SIGKILL every running task's process group now.
  killAllNow() {
    for (const id of this.running.keys()) {
      const rec = this.tasks.get(id);
      const pid = rec && rec.proc && rec.proc.child && rec.proc.child.pid;
      if (pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {}
      }
    }
  }

  // Stop taking tasks, cancel the queue, give running tasks `graceMs`, then kill them.
  async shutdown(graceMs) {
    this.draining = true;
    clearInterval(this._sweeper);
    for (const id of [...this.queue]) {
      const rec = this.tasks.get(id);
      if (rec) this.cancel(id, undefined, 'shutdown');
    }
    this.queue = [];
    const all = () => Promise.all([...this.running.values()]);
    let timer;
    const expired = new Promise((r) => {
      timer = setTimeout(() => r('timeout'), graceMs);
    });
    const outcome = await Promise.race([all().then(() => 'drained'), expired]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      for (const id of this.running.keys()) {
        const rec = this.tasks.get(id);
        if (rec && rec.proc) rec.proc.kill('shutdown');
      }
      await all();
    }
    return outcome;
  }
}

function seconds(rec) {
  if (!rec.startedAt) return null;
  const end = rec.finishedAt || new Date();
  return Math.round((end - rec.startedAt) / 10) / 100;
}

function view(rec, { debug = false } = {}) {
  const out = {
    id: rec.id,
    status: rec.status,
    result: rec.result,
    error: rec.error,
    createdAt: rec.createdAt.toISOString(),
    startedAt: rec.startedAt ? rec.startedAt.toISOString() : null,
    finishedAt: rec.finishedAt ? rec.finishedAt.toISOString() : null,
    seconds: seconds(rec),
  };
  if (debug) {
    out.exitCode = rec.exitCode;
    out.stderrTail = rec.stderrTail;
  }
  return out;
}

module.exports = { TaskManager, GatewayError, view, TERMINAL };
