'use strict';

const crypto = require('node:crypto');

function digest(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest();
}

// Keys are compared as SHA-256 digests with timingSafeEqual, so the time spent does not
// depend on the key length or on how many leading bytes match; every configured key is
// checked, so it does not depend on which key matched either.
function createAuth(apiKeys) {
  const digests = apiKeys.map(digest);
  const ids = apiKeys.map((k) => digest(`id:${k}`).toString('hex').slice(0, 12));

  function presented(req) {
    const h = req.headers.authorization;
    if (typeof h === 'string') {
      const m = /^Bearer\s+(.+)$/i.exec(h.trim());
      if (m) return m[1].trim();
    }
    const x = req.headers['x-api-key'];
    if (typeof x === 'string' && x) return x.trim();
    return null;
  }

  // Returns a stable, non-secret owner id for the key, or null.
  function check(req) {
    if (digests.length === 0) return 'anonymous';
    const key = presented(req);
    if (key === null) return null;
    const d = digest(key);
    let match = -1;
    for (let i = 0; i < digests.length; i++) {
      if (crypto.timingSafeEqual(d, digests[i]) && match === -1) match = i;
    }
    return match === -1 ? null : ids[match];
  }

  return { check };
}

module.exports = { createAuth };
