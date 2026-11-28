'use strict';

// Unit coverage for the transient OpenCode transport "continue" retry:
// a narrow transport failure (EPROTO / TLS handshake failed / fetch failed /
// ECONNRESET / ...) resumes the SAME session once with a literal `continue`
// before failover, bounded to one attempt, while terminal/auth/cert-config
// failures, waiting states, a missing session and non-opencode runners all
// fall through. Exercises engine.shouldRetryTransientTransport and
// engine.scheduleTransientTransportContinue directly (no server spawn).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const TEMP_DIR = path.join(REPO_ROOT, '.tmp-transient-transport-test');

process.env.HOSTNAME = 'looparr';
process.env.LOOPARR_ALLOW_RESUME_INTENT = '1';

const autoResume = require(path.join(REPO_ROOT, 'src/auto-resume.js'));
const { isTransientTransport } = require(path.join(REPO_ROOT, 'src/failure.js'));
const engine = require(path.join(REPO_ROOT, 'src/engine.js'));

const OPENCODE = { id: 'opencode', label: 'OpenCode' };
const VIBE = { id: 'vibe', label: 'Vibe' };
const SESSION_ID = 'ses_transient123';

let passed = 0;
function check(label, fn) {
  fn();
  passed += 1;
  console.log(`  ok ${label}`);
}

function makeProject(name) {
  const projectPath = path.join(TEMP_DIR, name);
  fs.mkdirSync(projectPath, { recursive: true });
  return { id: name, name, path: projectPath, runner: 'opencode', autoResumeOnStart: true };
}

// Build a runtime registered with the engine (so appendLog/emitState work) and
// return it with transport-relevant fields seeded.
function makeRuntime(project, overrides = {}) {
  const rt = engine.ensureRuntime(project);
  Object.assign(rt, {
    status: 'implement',
    active: true,
    paused: false,
    nextPhase: 'implement',
    currentTask: 'Implement the thing',
    stepTask: { index: 0, text: 'Implement the thing' },
    stepOutput: 'Error: write EPROTO ssl3_read_bytes: TLS handshake failed',
    opencodeSessionId: SESSION_ID,
    resumeSessionId: SESSION_ID,
    recoveryContext: null,
    transientTransportRetryCount: 0,
    transientTransportContinuePending: false,
    resumeAt: null,
    ...overrides
  });
  return rt;
}

function main() {
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEMP_DIR, { recursive: true });

  // isTransientTransport: narrow transport text is true; terminal/auth wins.
  check('isTransientTransport true for EPROTO', () => {
    assert.equal(isTransientTransport('write EPROTO (SSL routines:unexpected eof while reading)'), true);
  });
  check('isTransientTransport true for TLS handshake failed', () => {
    assert.equal(isTransientTransport('fetch failed: TLS handshake failed'), true);
  });
  check('isTransientTransport true for fetch failed', () => {
    assert.equal(isTransientTransport('TypeError: fetch failed'), true);
  });
  check('isTransientTransport true for EAI_AGAIN', () => {
    assert.equal(isTransientTransport('getaddrinfo EAI_AGAIN api.example.com'), true);
  });
  check('isTransientTransport false for terminal auth with TLS text', () => {
    assert.equal(isTransientTransport('401 unauthorized ... TLS handshake failed'), false);
  });
  check('isTransientTransport false for invalid api key EPROTO', () => {
    assert.equal(isTransientTransport('invalid api key EPROTO'), false);
  });
  check('isTransientTransport false for empty', () => {
    assert.equal(isTransientTransport(''), false);
  });

  // shouldRetryTransientTransport gating.
  check('shouldRetry true for opencode EPROTO with session', () => {
    const project = makeProject('gate-ok');
    const rt = makeRuntime(project);
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', OPENCODE), true);
  });
  check('shouldRetry true for seed phase', () => {
    const project = makeProject('gate-seed');
    const rt = makeRuntime(project, { status: 'seed', nextPhase: 'seed' });
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'seed', OPENCODE), true);
  });
  check('shouldRetry false for non-opencode runner', () => {
    const project = makeProject('gate-vibe');
    const rt = makeRuntime(project);
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', VIBE), false);
  });
  check('shouldRetry false when session missing', () => {
    const project = makeProject('gate-nosession');
    const rt = makeRuntime(project, { opencodeSessionId: '', resumeSessionId: '' });
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', OPENCODE), false);
  });
  check('shouldRetry false at retry limit', () => {
    const project = makeProject('gate-limit');
    const rt = makeRuntime(project, { transientTransportRetryCount: autoResume.TRANSIENT_TRANSPORT_RETRY_LIMIT });
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', OPENCODE), false);
  });
  check('shouldRetry false for terminal auth text', () => {
    const project = makeProject('gate-terminal');
    const rt = makeRuntime(project, { stepOutput: '401 unauthorized ... TLS handshake failed' });
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', OPENCODE), false);
  });
  check('shouldRetry false for waiting status', () => {
    const project = makeProject('gate-waiting');
    const rt = makeRuntime(project, { status: 'waitingConfirm' });
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', OPENCODE), false);
  });
  check('shouldRetry false for planQuestions phase', () => {
    const project = makeProject('gate-planq');
    const rt = makeRuntime(project);
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'planQuestions', OPENCODE), false);
  });
  check('shouldRetry false for recover phase', () => {
    const project = makeProject('gate-recover');
    const rt = makeRuntime(project);
    assert.equal(engine.shouldRetryTransientTransport(project, rt, engine.RECOVER_PHASE, OPENCODE), false);
  });
  check('shouldRetry false with recoveryContext set', () => {
    const project = makeProject('gate-recoveryctx');
    const rt = makeRuntime(project, { recoveryContext: { phase: 'implement' } });
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', OPENCODE), false);
  });
  check('shouldRetry false for non-transport error', () => {
    const project = makeProject('gate-other');
    const rt = makeRuntime(project, { stepOutput: 'SyntaxError: unexpected token' });
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', OPENCODE), false);
  });

  // scheduleTransientTransportContinue: one bounded 10s same-session continue.
  check('schedule sets one 10s continue with same session', () => {
    const project = makeProject('sched');
    const rt = makeRuntime(project);
    const before = Date.now();
    const scheduled = engine.scheduleTransientTransportContinue(project, rt, 'implement', rt.stepTask, OPENCODE);
    const after = Date.now();
    assert.equal(scheduled, true, 'schedule reports true');
    assert.equal(rt.transientTransportRetryCount, 1, 'count incremented to 1');
    assert.equal(rt.transientTransportContinuePending, true, 'continue pending set');
    assert.equal(rt.status, 'rateLimited', 'status rateLimited for countdown');
    assert.equal(rt.active, true, 'stays active');
    assert.equal(rt.nextPhase, 'implement', 'same phase');
    assert.equal(rt.currentTask, 'Implement the thing', 'same task');
    assert.deepEqual(rt.stepTask, { index: 0, text: 'Implement the thing' }, 'same stepTask');
    assert.equal(rt.resumeSessionId, SESSION_ID, 'resumeSessionId preserved');
    assert.equal(rt.opencodeSessionId, SESSION_ID, 'opencodeSessionId preserved');
    assert.equal(rt.stepOutput, '', 'stepOutput cleared so text cannot retrigger');
    assert.ok(rt.resumeAt >= before + autoResume.TRANSIENT_TRANSPORT_COOLDOWN_MS - 50
      && rt.resumeAt <= after + autoResume.TRANSIENT_TRANSPORT_COOLDOWN_MS + 50, 'resumeAt ~ now + 10s');
    assert.equal(autoResume.TRANSIENT_TRANSPORT_COOLDOWN_MS, 10000, 'cooldown is 10s');
    assert.equal(autoResume.TRANSIENT_TRANSPORT_RETRY_LIMIT, 1, 'retry limit is 1');
    // A scheduled continue cannot retrigger: count is now at the limit.
    assert.equal(engine.shouldRetryTransientTransport(project, rt, 'implement', OPENCODE), false, 'no second continue');
    // The 10s wakeup timer must not keep the process alive.
    rt.resumeAt = null;
  });

  check('snapshot sanitizes transient-transport fields bounded', () => {
    assert.equal(autoResume.sanitizeSnapshot({ transientTransportRetryCount: 1 }).transientTransportRetryCount, 1, 'in-range kept');
    assert.equal(autoResume.sanitizeSnapshot({ transientTransportRetryCount: 0 }).transientTransportRetryCount, 0, 'zero kept');
    assert.equal((autoResume.sanitizeSnapshot({ transientTransportRetryCount: 2 }) || {}).transientTransportRetryCount, undefined, 'over-limit omitted');
    assert.equal((autoResume.sanitizeSnapshot({ transientTransportRetryCount: -1 }) || {}).transientTransportRetryCount, undefined, 'negative omitted');
    assert.equal(autoResume.sanitizeSnapshot({ transientTransportContinuePending: true }).transientTransportContinuePending, true, 'pending kept');
    assert.ok(!('transientTransportContinuePending' in (autoResume.sanitizeSnapshot({}) || {})), 'absent stays absent');
  });

  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  console.log(`transient-transport retry: ${passed} checks passed.`);
}

try {
  main();
  process.exit(0);
} catch (error) {
  console.error(error);
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  process.exit(1);
}