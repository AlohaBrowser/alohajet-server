#!/usr/bin/env node
'use strict';

const { loadConfig, ConfigError } = require('./config');
const { createLogger } = require('./log');
const { createApp } = require('./app');

async function main() {
  const logger = createLogger();
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error('config_error', { message: err.message });
      process.exit(2);
    }
    throw err;
  }

  const app = createApp(config, { logger });
  const addr = await app.listen();
  logger.info('listening', {
    host: addr.address,
    port: addr.port,
    auth: config.authDisabled ? 'disabled' : `${config.apiKeys.length} key(s)`,
    concurrency: config.concurrency,
    queueMax: config.queueMax,
    taskTimeoutSec: config.taskTimeoutSec,
    bin: config.bin,
    browser: config.browser || null,
    workDir: config.workDir,
    taskEnv: Object.keys(config.taskEnv).sort(),
  });

  let signals = 0;
  const onSignal = (sig) => {
    signals++;
    if (signals > 1) {
      logger.warn('second_signal_exit', { signal: sig });
      app.manager.killAllNow();
      process.exit(1);
    }
    logger.info('signal', { signal: sig });
    app.stop().then(
      () => process.exit(0),
      (err) => {
        logger.error('shutdown_error', { message: err.message });
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
}

main().catch((err) => {
  process.stderr.write(`fatal: ${err.stack || err}\n`);
  process.exit(1);
});
