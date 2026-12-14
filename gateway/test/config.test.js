'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadConfig, filterEnv, ConfigError } = require('../src/config');
const { createAuth } = require('../src/auth');

test('refuses to start without keys', () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ GATEWAY_API_KEYS: ' , ' }), ConfigError);
});

test('GATEWAY_ALLOW_NO_AUTH=1 binds 127.0.0.1 and refuses other hosts', () => {
  const c = loadConfig({ GATEWAY_ALLOW_NO_AUTH: '1' });
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.authDisabled, true);
  assert.throws(() => loadConfig({ GATEWAY_ALLOW_NO_AUTH: '1', GATEWAY_HOST: '0.0.0.0' }), /127\.0\.0\.1/);
  assert.equal(loadConfig({ GATEWAY_ALLOW_NO_AUTH: '1', GATEWAY_HOST: '::1' }).host, '::1');
});

test('defaults match the contract', () => {
  const c = loadConfig({ GATEWAY_API_KEYS: 'k'.repeat(32) });
  assert.equal(c.host, '0.0.0.0');
  assert.equal(c.port, 8080);
  assert.equal(c.concurrency, 2);
  assert.equal(c.queueMax, 50);
  assert.equal(c.taskTimeoutSec, 300);
  assert.equal(c.resultTtlSec, 3600);
  assert.equal(c.bin, 'alohajet');
  assert.equal(c.workDir, '/tmp/gateway');
});

test('rejects short keys and bad integers', () => {
  assert.throws(() => loadConfig({ GATEWAY_API_KEYS: 'short' }), /at least 16/);
  assert.throws(() => loadConfig({ GATEWAY_API_KEYS: 'k'.repeat(32), GATEWAY_CONCURRENCY: 'two' }), /integer/);
  assert.throws(() => loadConfig({ GATEWAY_API_KEYS: 'k'.repeat(32), GATEWAY_CONCURRENCY: '0' }), /within/);
});

test('task env is an allowlist: ALOHAJET_*, NEBIUS_API_KEY, PATH; never GATEWAY_*', () => {
  const env = filterEnv(
    {
      PATH: '/usr/bin',
      HOME: '/root',
      ALOHAJET_BROWSER: '/b',
      NEBIUS_API_KEY: 'nk',
      GATEWAY_API_KEYS: 'secret',
      AWS_SECRET_ACCESS_KEY: 'x',
      KUBERNETES_SERVICE_HOST: '10.0.0.1',
      EXTRA_ONE: 'e',
    },
    ['EXTRA_ONE'],
  );
  assert.deepEqual(Object.keys(env).sort(), ['ALOHAJET_BROWSER', 'EXTRA_ONE', 'NEBIUS_API_KEY', 'PATH']);
  const c = loadConfig({ GATEWAY_API_KEYS: 'k'.repeat(32), GATEWAY_ENV_PASSTHROUGH: 'GATEWAY_API_KEYS,FOO', FOO: '1' });
  assert.equal(c.taskEnv.GATEWAY_API_KEYS, undefined);
  assert.equal(c.taskEnv.FOO, '1');
});

test('auth compares every key with timingSafeEqual on fixed-size digests', (t) => {
  const keys = ['a'.repeat(20), 'b'.repeat(40), 'c'.repeat(16)];
  const auth = createAuth(keys);
  const calls = [];
  const orig = crypto.timingSafeEqual;
  t.mock.method(crypto, 'timingSafeEqual', (a, b) => {
    calls.push([a.length, b.length]);
    return orig(a, b);
  });
  const r = (h) => ({ headers: h });
  assert.ok(auth.check(r({ authorization: `Bearer ${'a'.repeat(20)}` })));
  assert.equal(calls.length, 3, 'all keys compared even after the first matched');
  assert.ok(calls.every(([a, b]) => a === 32 && b === 32));
  calls.length = 0;
  assert.equal(auth.check(r({ authorization: 'Bearer x' })), null);
  assert.equal(calls.length, 3);
  assert.ok(auth.check(r({ 'x-api-key': 'c'.repeat(16) })));
  assert.equal(auth.check(r({})), null);
  assert.equal(auth.check(r({ authorization: 'Basic abc' })), null);
  const owner1 = auth.check(r({ authorization: `Bearer ${'b'.repeat(40)}` }));
  assert.match(owner1, /^[0-9a-f]{12}$/);
});
