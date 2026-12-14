'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, sleep } = require('./helpers');

test('concurrency limit, queue, 429 when the queue is full', async () => {
  const gw = await startApp({ GATEWAY_CONCURRENCY: '2', GATEWAY_QUEUE_MAX: '2' });
  try {
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const r = await gw.req('POST', '/v1/tasks', { body: { task: 'sleep:800' } });
      assert.equal(r.status, 202);
      ids.push(r.json.id);
    }
    const full = await gw.req('POST', '/v1/tasks', { body: { task: 'sleep:10' } });
    assert.equal(full.status, 429);
    assert.equal(full.json.error.code, 'queue_full');
    assert.equal(full.headers.get('retry-after'), '5');

    const statuses = await Promise.all(ids.map(async (id) => (await gw.req('GET', `/v1/tasks/${id}`)).json.status));
    assert.deepEqual(statuses, ['running', 'running', 'queued', 'queued']);

    const m = await gw.req('GET', '/metrics', { key: null });
    assert.match(m.text, /gateway_tasks_running 2/);
    assert.match(m.text, /gateway_tasks_queued 2/);
    assert.match(m.text, /gateway_tasks_rejected_total\{reason="queue_full"\} 1/);

    // A queued task can be canceled before it starts.
    const d = await gw.req('DELETE', `/v1/tasks/${ids[3]}`);
    assert.equal(d.json.status, 'canceled');
    assert.equal(d.json.startedAt, null);

    const first = await gw.waitStatus(ids[0], (s) => s === 'done');
    const third = await gw.waitStatus(ids[2], (s) => s === 'done');
    assert.ok(new Date(third.json.startedAt) >= new Date(first.json.finishedAt) - 50, 'third started after a slot freed');
  } finally {
    await gw.close();
  }
});

test('GATEWAY_QUEUE_MAX=0 accepts only what can start now', async () => {
  const gw = await startApp({ GATEWAY_CONCURRENCY: '1', GATEWAY_QUEUE_MAX: '0' });
  try {
    assert.equal((await gw.req('POST', '/v1/tasks', { body: { task: 'sleep:300' } })).status, 202);
    assert.equal((await gw.req('POST', '/v1/tasks', { body: { task: 'sleep:300' } })).status, 429);
  } finally {
    await gw.close();
  }
});

test('results expire after GATEWAY_RESULT_TTL_SEC', async () => {
  const gw = await startApp({ GATEWAY_RESULT_TTL_SEC: '1' });
  try {
    const r = await gw.req('POST', '/v1/tasks?wait=5', { body: { task: 'quick' } });
    assert.equal(r.status, 200);
    assert.equal((await gw.req('GET', `/v1/tasks/${r.json.id}`)).status, 200);
    await sleep(1300);
    assert.equal((await gw.req('GET', `/v1/tasks/${r.json.id}`)).status, 404);
    // The sweeper removes unread records too.
    const r2 = await gw.req('POST', '/v1/tasks?wait=5', { body: { task: 'quick' } });
    await sleep(2000);
    assert.equal(gw.app.manager.tasks.has(r2.json.id), false);
  } finally {
    await gw.close();
  }
});

test('the task text is dropped from memory once the task finishes', async () => {
  const gw = await startApp();
  try {
    const r = await gw.req('POST', '/v1/tasks?wait=5', { body: { task: 'remember-me' } });
    assert.equal(gw.app.manager.tasks.get(r.json.id).task, null);
  } finally {
    await gw.close();
  }
});
