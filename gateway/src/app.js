'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createAuth } = require('./auth');
const { createLogger } = require('./log');
const { TaskManager } = require('./tasks');
const { createHandler } = require('./http');

const UUID_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// HOMEs of tasks a previous gateway process did not get to remove (crash, SIGKILL).
// Only directories named like task ids are touched.
function cleanWorkDir(workDir) {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  let removed = 0;
  for (const name of fs.readdirSync(workDir)) {
    if (!UUID_DIR.test(name)) continue;
    fs.rmSync(path.join(workDir, name), { recursive: true, force: true });
    removed++;
  }
  return removed;
}

function createApp(config, { logger = createLogger() } = {}) {
  const leftovers = cleanWorkDir(config.workDir);
  if (leftovers) logger.warn('work_dir_cleaned', { removed: leftovers });
  const manager = new TaskManager({ config, logger });
  const auth = createAuth(config.apiKeys);
  const server = http.createServer(createHandler({ config, manager, auth, logger }));
  server.requestTimeout = 0;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 5000;

  let stopping = null;
  async function stop() {
    if (stopping) return stopping;
    stopping = (async () => {
      logger.info('shutdown_started', { running: manager.running.size, queued: manager.queue.length });
      const closed = new Promise((r) => server.close(r));
      server.closeIdleConnections();
      const outcome = await manager.shutdown(config.shutdownGraceSec * 1000);
      // Give in-flight responses (?wait, MCP) a moment to be written.
      await new Promise((r) => setTimeout(r, 100));
      server.closeAllConnections();
      await closed;
      logger.info('shutdown_finished', { outcome });
      return outcome;
    })();
    return stopping;
  }

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve(server.address());
      });
    });
  }

  return { server, manager, listen, stop, logger };
}

module.exports = { createApp, cleanWorkDir };
