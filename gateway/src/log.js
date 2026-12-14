'use strict';

// One JSON object per line. Callers pass only metadata: never the task text, never a key.
function createLogger(stream = process.stdout) {
  function write(level, msg, fields) {
    const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
    stream.write(line + '\n');
  }
  return {
    info: (msg, fields = {}) => write('info', msg, fields),
    warn: (msg, fields = {}) => write('warn', msg, fields),
    error: (msg, fields = {}) => write('error', msg, fields),
  };
}

module.exports = { createLogger };
