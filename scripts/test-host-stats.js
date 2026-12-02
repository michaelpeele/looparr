'use strict';

// The Home usage bars need per-host cpu/mem/swap/drive/temp. The host executor
// parses and emits those keys (degrading to "unknown"), and the server relays
// them through the executor-token path without leaking the token to the browser.

const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const EXECUTOR = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'host-executor.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(REPO_ROOT, 'server.js'), 'utf8');

// Pull the pure functions out of the executor so they can be exercised without
// starting its HTTP listener.
function extract(name) {
  const match = EXECUTOR.match(new RegExp(`function ${name}[\\s\\S]*?\\n}`));
  assert.ok(match, `${name} is defined`);
  return match[0];
}

const parseRemoteHealth = new Function('hostsLib', `${extract('parseRemoteHealth')}; return parseRemoteHealth;`)(
  { RUNNERS: ['opencode', 'kilo', 'vibe'] }
);

const health = parseRemoteHealth([
  'mount=ok',
  'load=0.42',
  'cpu=17',
  'mem=62',
  'swap=0',
  'drive=54',
  'temp=56',
  'opencode=/usr/local/bin/opencode',
  'kilo=none'
].join('\n'));

assert.equal(health.mount, 'ok', 'mount still parsed');
assert.equal(health.load, '0.42', 'load still parsed');
assert.equal(health.cpu, '17', 'cpu parsed');
assert.equal(health.mem, '62', 'mem parsed');
assert.equal(health.swap, '0', 'swap parsed (0 is a real value)');
assert.equal(health.drive, '54', 'drive parsed');
assert.equal(health.temp, '56', 'temp parsed');
assert.equal(health.runners.opencode, '/usr/local/bin/opencode', 'runner paths still parsed');
assert.equal(health.runners.kilo, '', 'none runner stays empty');

// Missing keys degrade to empty strings from the parser; probeHost fills unknown.
const empty = parseRemoteHealth('mount=ok\n');
assert.equal(empty.cpu, '', 'absent cpu parses to empty');
assert.equal(empty.temp, '', 'absent temp parses to empty');

// The probe emits the new keys and degrades to unknown when a tool is absent.
assert.ok(EXECUTOR.includes('statsProbeLines'), 'executor builds a stats probe');
for (const key of ['cpu=', 'mem=', 'swap=', 'drive=', 'temp=']) {
  assert.ok(EXECUTOR.includes(`printf '${key}'`), `probe emits ${key}`);
}
assert.ok(EXECUTOR.includes("|| 'unknown'"), 'probeHost degrades missing stats to unknown');
assert.ok(!EXECUTOR.includes("'--version'"), 'stats probe never invokes --version');
assert.ok(EXECUTOR.includes('sleep 0.5'), 'cpu sampling stays within the SSH budget');
// Shell arithmetic is integer, so 1-(idle/total) truncated to 0 and every host
// that was not 100% idle read as a pegged 100%. The percentage has to be scaled
// before the division.
assert.ok(EXECUTOR.includes('100-100*(i2-i1)/(t2-t1)'), 'cpu percent is scaled before the integer division');
assert.ok(!EXECUTOR.includes('(1-(i2-i1)/(t2-t1))'), 'cpu percent is not a truncated fraction');
const halfIdle = spawnSync(
  'sh',
  ['-c', 'i1=0; t1=0; i2=55; t2=100; echo $((100-100*(i2-i1)/(t2-t1)))'],
  { encoding: 'utf8' }
);
assert.equal(String(halfIdle.stdout || '').trim(), '45', 'a half-idle host reads 45%, not 100%');
// iowait is not idle: a Pi sample with idle 0 and iowait 505 of 792 jiffies
// is 37% busy, not a pegged 100%.
assert.ok(EXECUTOR.includes('i1=$(( $5 + $6 ))'), 'cpu counts idle plus iowait like top');
const waited = spawnSync('sh', ['-c', 'i1=0; t1=0; i2=505; t2=792; echo $((100-100*(i2-i1)/(t2-t1)))'], { encoding: 'utf8' });
assert.equal(String(waited.stdout || '').trim(), '37', 'an io-waiting host reads 37%, not 100%');

// The server relays host health (now carrying the stats) through the executor
// token path and never sends the token to the browser.
assert.ok(SERVER.includes("app.get('/api/hosts'"), 'server exposes hosts to the UI');
assert.ok(SERVER.includes('authExecutorFetch(`/hosts'), 'hosts are relayed through the executor');
assert.ok(SERVER.includes('authorization: `Bearer ${token}`'), 'executor token is added server-side');
assert.ok(!/res\.json\([^)]*LOOPARR_EXECUTOR_TOKEN/.test(SERVER), 'token is never written into a response');
const tokenUses = SERVER.split('LOOPARR_EXECUTOR_TOKEN').length - 1;
assert.ok(tokenUses >= 1, 'server reads the executor token');
assert.ok(
  !/res\.(json|send)\([^)]*\btoken\b\s*[,}]/.test(SERVER),
  'the token value is never sent in a response body'
);

console.log('host stats: parse/emit cpu/mem/swap/drive/temp, degrade to unknown, and token-safe relay verified.');