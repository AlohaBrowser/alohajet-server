'use strict';

const path = require('node:path');

class ConfigError extends Error {}

const MIN_KEY_LENGTH = 16;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

// Variables a task process may see. Everything else in the gateway's environment
// (GATEWAY_API_KEYS above all) stays out of it.
const ENV_ALLOW_EXACT = new Set([
  'PATH', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NEBIUS_API_KEY',
]);
const ENV_ALLOW_PREFIX = ['ALOHAJET_'];

function intEnv(env, name, def, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  if (!/^\d+$/.test(raw.trim())) throw new ConfigError(`${name} must be an integer, got "${raw}"`);
  const n = Number(raw.trim());
  if (n < min || n > max) throw new ConfigError(`${name} must be within ${min}..${max}, got ${n}`);
  return n;
}

function filterEnv(env, extra = []) {
  const extraSet = new Set(extra);
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('GATEWAY_')) continue;
    if (ENV_ALLOW_EXACT.has(k) || extraSet.has(k) || ENV_ALLOW_PREFIX.some((p) => k.startsWith(p))) {
      out[k] = v;
    }
  }
  return out;
}

function loadConfig(env = process.env) {
  const apiKeys = (env.GATEWAY_API_KEYS || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  const allowNoAuth = env.GATEWAY_ALLOW_NO_AUTH === '1';

  for (const k of apiKeys) {
    if (k.length < MIN_KEY_LENGTH) {
      throw new ConfigError(`every key in GATEWAY_API_KEYS must be at least ${MIN_KEY_LENGTH} characters`);
    }
  }

  let host = env.GATEWAY_HOST || '';
  if (apiKeys.length === 0) {
    if (!allowNoAuth) {
      throw new ConfigError('GATEWAY_API_KEYS is empty: set keys, or GATEWAY_ALLOW_NO_AUTH=1 for 127.0.0.1 only');
    }
    if (host && !LOOPBACK.has(host)) {
      throw new ConfigError(`GATEWAY_ALLOW_NO_AUTH=1 listens on 127.0.0.1 only, GATEWAY_HOST=${host} refused`);
    }
    host = host || '127.0.0.1';
  }
  host = host || '0.0.0.0';

  const extraEnv = (env.GATEWAY_ENV_PASSTHROUGH || '')
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k && !k.startsWith('GATEWAY_'));

  const workDir = path.resolve(env.GATEWAY_WORK_DIR || '/tmp/gateway');

  return {
    host,
    port: intEnv(env, 'GATEWAY_PORT', 8080, 0, 65535),
    apiKeys,
    authDisabled: apiKeys.length === 0,
    concurrency: intEnv(env, 'GATEWAY_CONCURRENCY', 2, 1, 256),
    queueMax: intEnv(env, 'GATEWAY_QUEUE_MAX', 50, 0, 100000),
    taskTimeoutSec: intEnv(env, 'GATEWAY_TASK_TIMEOUT_SEC', 300, 1, 86400),
    resultTtlSec: intEnv(env, 'GATEWAY_RESULT_TTL_SEC', 3600, 1, 7 * 86400),
    maxWaitSec: intEnv(env, 'GATEWAY_MAX_WAIT_SEC', 600, 0, 86400),
    shutdownGraceSec: intEnv(env, 'GATEWAY_SHUTDOWN_GRACE_SEC', 25, 0, 3600),
    killGraceMs: intEnv(env, 'GATEWAY_KILL_GRACE_MS', 3000, 0, 60000),
    bin: env.GATEWAY_ALOHAJET_BIN || 'alohajet',
    workDir,
    debug: env.GATEWAY_DEBUG === '1',
    maxTaskBytes: 8192,
    maxBodyBytes: 65536,
    stderrTailBytes: 8192,
    stdoutMaxBytes: 4 * 1024 * 1024,
    taskEnv: filterEnv(env, extraEnv),
    browser: env.ALOHAJET_BROWSER || '',
  };
}

module.exports = { loadConfig, filterEnv, ConfigError, MIN_KEY_LENGTH };
