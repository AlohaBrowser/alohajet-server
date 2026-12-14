#!/usr/bin/env node
'use strict';

// Stand-in for `alohajet -p <task> --json --accept-terms`. The task text picks the behaviour.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const argv = process.argv.slice(2);
if (argv.length !== 4 || argv[0] !== '-p' || argv[2] !== '--json' || argv[3] !== '--accept-terms') {
  process.stderr.write(`bad argv: ${JSON.stringify(argv)}\n`);
  process.exit(64);
}
const task = argv[1];
const [cmd, ...rest] = task.split(':');
const arg = rest.join(':');

function result(finalText, extra = {}) {
  return JSON.stringify({ finalText, isSuccess: true, completion: 'complete', failureReason: null, steps: 3, ...extra });
}
function done(finalText, extra) {
  process.stdout.write('step 1: opening\n{"partial": true}\n');
  process.stdout.write(result(finalText, extra) + '\n');
  process.exit(0);
}
const hang = () => setInterval(() => {}, 1 << 30);

switch (cmd) {
  case 'argv':
    done(JSON.stringify(argv));
    break;
  case 'home': {
    const home = process.env.HOME;
    const entries = fs.readdirSync(home).sort();
    fs.mkdirSync(path.join(home, '.alohajet'));
    fs.writeFileSync(path.join(home, '.alohajet', 'device-id'), 'dev-1234\n');
    const mode = (fs.statSync(home).mode & 0o777).toString(8);
    done(JSON.stringify({
      home,
      entries,
      mode,
      cwd: process.cwd(),
      tmpdir: process.env.TMPDIR,
      xdgConfig: process.env.XDG_CONFIG_HOME,
      xdgCache: process.env.XDG_CACHE_HOME,
    }));
    break;
  }
  case 'env':
    done(JSON.stringify({ keys: Object.keys(process.env).sort(), probe: process.env.ALOHAJET_PROBE || null }));
    break;
  case 'sleep':
    setTimeout(() => done(`slept ${arg}`), Number(arg));
    break;
  case 'hang':
    hang();
    break;
  case 'hang-ignore-term':
    process.on('SIGTERM', () => {});
    hang();
    break;
  case 'tree': {
    // A grandchild in the same process group, like Chrome under alohajet.
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1<<30)'], {
      stdio: 'ignore',
    });
    fs.writeFileSync(arg, String(child.pid));
    hang();
    break;
  }
  case 'escape': {
    // Leaves the group (setsid) but carries the task's TMPDIR in argv, like a browser
    // with --user-data-dir under it.
    const dir = path.join(process.env.TMPDIR, 'profile');
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1<<30)', `--user-data-dir=${dir}`], {
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    fs.writeFileSync(arg, String(child.pid));
    setTimeout(() => done('escaped'), 100);
    break;
  }
  case 'crash':
    process.stdout.write('starting\n');
    process.stderr.write('Segmentation fault (pretend)\n');
    process.exit(3);
    break;
  case 'garbage':
    process.stdout.write('{"finalText": "x"}\nthis is not json\n');
    process.exit(0);
    break;
  case 'array':
    process.stdout.write('[1,2,3]\n');
    process.exit(0);
    break;
  case 'fail':
    process.stdout.write(JSON.stringify({ finalText: 'could not', isSuccess: false, completion: 'failed', failureReason: 'blocked' }) + '\n');
    process.exit(1);
    break;
  case 'stderr':
    process.stderr.write('x'.repeat(20000) + '\nTAIL-MARKER\n');
    done('ok');
    break;
  default:
    done(`echo:${task}`);
}
