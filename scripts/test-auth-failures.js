'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'looparr-auth-failures-'));
process.env.LOOPARR_AUTH_FAILURES_STATE = path.join(DIR, 'auth-failures.json');

function fresh() {
  delete require.cache[require.resolve('../src/auth-failures')];
  return require('../src/auth-failures');
}

let store = fresh();

// Positive detection signatures.
for (const sig of store.SIGNATURES) {
  assert.equal(store.detect(`Kilo auth error: ${sig}`), true, `detect should match ${sig}`);
}
assert.equal(store.detect('HTTP 401 Unauthorized'), true, 'unauthorized should match');
assert.equal(store.detect('Your authentication token is invalid. Please sign in again.'), true, 'full kilo message should match');

const kiloSignupJson = JSON.stringify({
  name: 'APIError',
  message: 'Sign up for free to continue and explore 500 other models. Takes 2 minutes, no credit card required. Or come back later.',
  statusCode: 429,
  isRetryable: true
});
const kiloAuthLogin = 'Error: You need to sign up to keep going. Run `kilo auth login` to connect to Kilo Gateway.';
const kiloMarketingNoise = 'Sign up for free to continue and explore 500 other models.';

assert.equal(store.detect(kiloSignupJson), true, 'Kilo sign-up JSON should match with auth context');
assert.equal(store.detect(kiloAuthLogin), true, 'kilo auth login should match');
assert.equal(store.detect(kiloMarketingNoise), false, 'bare marketing prose needs auth context');
assert.match(store.extractMessage(kiloAuthLogin), /kilo auth login/i, 'extractMessage should keep the Kilo auth line');

const gitAuthNoise = [
  'commit 7a8b9c0d1e2f3a4b5c6d7e8f90a1b2c3d4e5f607',
  'Author: Michael Peele <michael@example.com>',
  'Date: Sun Nov 29 18:00:00 2026 +0000',
  '',
  '    docs: mention Kilo auth login and sign up for free to continue',
  '',
  'diff --git a/docs/auth.md b/docs/auth.md',
  'index 1b2c3d4..5e6f708 100644',
  '--- a/docs/auth.md',
  '+++ b/docs/auth.md',
  '@@ -1,2 +1,3 @@',
  '+  Sign up for free to continue and explore 500 other models.',
  '+  Run `kilo auth login` to connect to Kilo Gateway.'
].join('\n');
assert.equal(store.detect(gitAuthNoise), false, 'git output must not be read as a live auth failure');
const noisyAuthTail = `${gitAuthNoise}\n${kiloAuthLogin}`;
assert.equal(store.detect(noisyAuthTail), true, 'a real Kilo auth error after git output is still detected');

// Negative: bare 401 in arbitrary/fetched HTML must not match.
assert.equal(store.detect('<html>401 Unauthorized page</html>'), false, 'bare 401 html should not match');
assert.equal(store.detect('Fetched page said Sign in to continue'), false, 'benign sign-in text should not match');
assert.equal(store.detect('status code 401 from remote API body'), false, 'bare 401 in tool output should not match');
assert.equal(store.detect(''), false, 'empty should not match');

// Structured transcripts echo auth words as conversation data, not CLI errors.
const transcriptToolUse = JSON.stringify({
  type: 'tool_use',
  sessionID: 'ses_test',
  input: { text: 'HTTP 401 INVALID_TOKEN. Please sign in again.' }
});
const transcriptEffect = JSON.stringify({
  id: 'effect_test',
  sessionId: 'ses_test',
  turnId: 'turn_test',
  data: { error: 'unauthorized' }
});
assert.equal(store.detect(transcriptToolUse), false, 'tool_use transcript should not match');
assert.equal(store.detect(transcriptEffect), false, 'effect transcript should not match');
assert.equal(
  store.detect(`noise\n${transcriptToolUse}\nHTTP 401 INVALID_TOKEN`),
  true,
  'real auth error beside transcript should match'
);
assert.equal(
  store.extractMessage(`${transcriptToolUse}\nHTTP 401 INVALID_TOKEN`),
  'HTTP 401 INVALID_TOKEN',
  'extractMessage should skip transcript records'
);

// Runner logs can place several transcript records on one line.
const transcriptPair = `${transcriptToolUse} ${transcriptEffect}`;
assert.equal(store.detect(transcriptPair), false, 'multi-object transcript line should not match');
assert.equal(store.extractMessage(transcriptPair), '', 'extractMessage should skip multi-object transcripts');
assert.equal(
  store.detect(`${transcriptPair} HTTP 401 INVALID_TOKEN`),
  true,
  'real auth error beside multi-object transcripts should match'
);

// Sticky blocks recorded by older builds held transcript echoes as evidence.
fs.writeFileSync(process.env.LOOPARR_AUTH_FAILURES_STATE, JSON.stringify({
  version: 1,
  failures: {
    opencode: {
      runnerId: 'opencode',
      runnerLabel: 'OpenCode',
      at: '2026-11-27T21:26:36.005Z',
      message: '{"type":"tool_use","timestamp":1795814088190,"sessionID":"ses_x","part":{"partID":"prt_x","messageID":"msg_x","type":"to',
      hint: store.hintFor('opencode')
    },
    kilo: {
      runnerId: 'kilo',
      runnerLabel: 'Kilo',
      at: '2026-11-27T22:16:09.210Z',
      message: 'Your authentication token is invalid. Please sign in again.',
      hint: store.hintFor('kilo')
    }
  }
}), 'utf8');
store = fresh();
assert.equal(store.isBlocked('opencode'), false, 'stale transcript block should be pruned');
assert.equal(store.isBlocked('kilo'), true, 'genuine block should survive migration');
assert.equal(store.clear('kilo'), true);

// Real runner logs put several transcript records on one prefixed line, split
// them across lines, truncate them, or wrap them in ANSI color codes.
const transcriptUserTurn = JSON.stringify({
  id: 'user-turn-1',
  sessionId: 'ses_test',
  type: 'message',
  role: 'user',
  content: [{ type: 'text', text: 'HTTP 401 INVALID_TOKEN. sign in again' }]
});
const transcriptReasoning = JSON.stringify({
  id: 'reasoning-1',
  sessionId: 'ses_test',
  type: 'reasoning',
  text: 'unauthorized'
});
const prefixedTranscript = `Warning: project not trusted. ${transcriptUserTurn} ${transcriptReasoning}`;
assert.equal(store.detect(prefixedTranscript), false, 'prefixed transcript line should not match');

const prettyTranscript = JSON.stringify({ sessionId: 'ses_test', type: 'effect', data: { error: 'unauthorized' } }, null, 2);
assert.equal(store.detect(`noise\n${prettyTranscript}\nnoise`), false, 'pretty transcript should not match');

const truncatedTranscript = '{"id":"effect-1","sessionId":"ses_test","type":"effect","state":{"outputText":"INVALID_TOKEN"';
assert.equal(store.detect(truncatedTranscript), false, 'truncated transcript should not match');

const ansiTranscript = `\u001B[32m${transcriptToolUse}\u001B[0m`;
assert.equal(store.detect(ansiTranscript), false, 'ansi-wrapped transcript should not match');

assert.equal(
  store.detect(`${prefixedTranscript}\nHTTP 401 INVALID_TOKEN`),
  true,
  'real auth error beside prefixed transcript should match'
);
assert.equal(
  store.extractMessage(`${prefixedTranscript}\nHTTP 401 INVALID_TOKEN`),
  'HTTP 401 INVALID_TOKEN',
  'extractMessage should skip prefixed transcript records'
);
assert.equal(
  store.detect('{"error":"invalid_token","status":401}'),
  true,
  'cli auth error json should still match'
);

const rec = store.record('kilo', {
  runnerLabel: 'Kilo',
  message: 'Your authentication token is invalid. Please sign in again.',
  hint: store.hintFor('kilo')
});
assert.equal(rec.runnerId, 'kilo');
assert.equal(rec.runnerLabel, 'Kilo');
assert.match(rec.at, /^\d{4}-\d{2}-\d{2}T/);
assert.equal(rec.hint, 'Open CLI and /models, pick Kilo gateway and reauthenticate.');
assert.equal(store.isBlocked('kilo'), true);
assert.equal(store.isBlocked('unknown'), false);

const listed = store.list();
assert.equal(listed.length, 1);
assert.equal(listed[0].runnerId, 'kilo');

// Persistence across re-require.
store = fresh();
assert.equal(store.isBlocked('kilo'), true, 'block persists across reload');
assert.equal(store.get('kilo').message, 'Your authentication token is invalid. Please sign in again.');

// Sticky: no time expiry / simulated restart-cooloff has no effect.
store = fresh();
assert.equal(store.isBlocked('kilo'), true, 'block remains sticky after reload');

// Clear on success/manual Start equivalent.
assert.equal(store.clear('kilo'), true);
assert.equal(store.isBlocked('kilo'), false);
assert.equal(store.clear('kilo'), false, 'clearing absent runner returns false');
store.record('kilo', { runnerLabel: 'Kilo', message: 'INVALID_TOKEN' });
assert.equal(store.isBlocked('kilo'), true);
store.clear(); // clear all
assert.equal(store.isBlocked('kilo'), false);

// Host scoping: the same runner on two hosts is isolated, and a missing host is
// the local machine.
store.reset();
store.record('kilo', { runnerLabel: 'Kilo', message: 'INVALID_TOKEN' }, 'local');
store.record('kilo', { runnerLabel: 'Kilo', message: 'INVALID_TOKEN' }, 'smolpp-ai');
assert.equal(store.isBlocked('kilo', 'local'), true, 'local block present');
assert.equal(store.isBlocked('kilo', 'smolpp-ai'), true, 'smolpp-ai block present');
assert.equal(store.isBlocked('kilo', 'raspberrypi'), false, 'other host not blocked');
const hostList = store.list();
assert.equal(hostList.length, 2, 'one entry per (host, runner)');
assert.ok(hostList.every((entry) => entry.host), 'entries carry host');
assert.equal(store.clear('kilo', 'smolpp-ai'), true, 'clear one host');
assert.equal(store.isBlocked('kilo', 'smolpp-ai'), false, 'smolpp-ai cleared');
assert.equal(store.isBlocked('kilo', 'local'), true, 'local block survives host clear');
assert.equal(store.authKey('local', 'kilo'), store.authKey(undefined, 'kilo'), 'missing host is local');

// A legacy no-host entry migrates to the local host on load.
fs.writeFileSync(process.env.LOOPARR_AUTH_FAILURES_STATE, JSON.stringify({
  version: 2,
  failures: {
    kilo: {
      runnerId: 'kilo',
      runnerLabel: 'Kilo',
      at: '2026-11-27T00:00:00.000Z',
      message: 'INVALID_TOKEN',
      hint: store.hintFor('kilo')
    }
  }
}), 'utf8');
store = fresh();
assert.equal(store.isBlocked('kilo'), true, 'legacy no-host entry loads as local');
assert.equal(store.isBlocked('kilo', 'local'), true, 'legacy entry keyed local');
assert.equal(store.get('kilo').host, 'local', 'legacy entry host migrated');
store.reset();

// File mode 0600.
const stat = fs.statSync(process.env.LOOPARR_AUTH_FAILURES_STATE);
assert.equal(stat.mode & 0o777, 0o600, 'state file should be 0600');

fs.rmSync(DIR, { recursive: true, force: true });
console.log(`auth-failures store: ${store.SIGNATURES.length} signatures plus Kilo sign-up cases, persistence, sticky, clear, mode ok.`);
