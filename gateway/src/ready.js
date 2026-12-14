'use strict';

const fs = require('node:fs');
const path = require('node:path');

function executable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveBin(bin, pathEnv) {
  if (bin.includes('/')) return executable(bin) ? path.resolve(bin) : null;
  for (const dir of (pathEnv || '').split(':')) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    if (executable(p)) return p;
  }
  return null;
}

// What /readyz reports: the agent binary resolves, the browser (if named) is executable,
// the work directory is writable, and the gateway is not draining.
function readiness(config, manager) {
  const checks = {};
  checks.alohajet = resolveBin(config.bin, config.taskEnv.PATH) !== null;
  checks.browser = config.browser ? executable(config.browser) : true;
  try {
    fs.accessSync(config.workDir, fs.constants.W_OK);
    checks.workDir = true;
  } catch {
    checks.workDir = false;
  }
  checks.accepting = !manager.draining;
  return { ready: Object.values(checks).every(Boolean), checks };
}

module.exports = { readiness, resolveBin };
