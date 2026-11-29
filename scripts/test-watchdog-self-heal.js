'use strict';

// Focused tests for the marker-gated watchdog self-heal path.
// Plain node + node:assert/strict. No docker, no network, no real spawn:
// every dependency is injected and every marker lives in a temp dir.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const healthCheck = require('./health-check');
const marker = require('./self-heal-marker');
const trigger = require('./self-heal-trigger');

const FIXED_NOW = Date.parse('2026-11-29T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let passed = 0;
function ok(label) {
  passed += 1;
  process.stdout.write(`ok ${passed} - ${label}\n`);
}

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'looparr-selfheal-'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writePrompt(dir) {
  const file = path.join(dir, 'prompt.md');
  fs.writeFileSync(file, '# fake healer prompt\n');
  return file;
}

// ---------------------------------------------------------------------------
// health-check classification
// ---------------------------------------------------------------------------

function greenManifest() {
  return {
    files: {
      'public/index.html': 'h-index',
      'public/app.js': 'h-app',
      'public/styles.css': 'h-css',
      'public/favicon.svg': 'h-fav'
    }
  };
}

function greenServed() {
  return {
    ok: true,
    hashes: {
      '/': { localRel: 'public/index.html', hash: 'h-index' },
      '/app.js': { localRel: 'public/app.js', hash: 'h-app' },
      '/styles.css': { localRel: 'public/styles.css', hash: 'h-css' },
      '/favicon.svg': { localRel: 'public/favicon.svg', hash: 'h-fav' }
    }
  };
}

function baseHealthDeps(dir, overrides = {}) {
  const statusFile = path.join(dir, 'promotion-status.json');
  writeJson(statusFile, { imageId: 'img1' });
  return {
    repoRoot: dir,
    env: {},
    now: () => FIXED_NOW,
    inspect: () => ({ state: 'running', health: 'healthy', imageId: 'img1', containerId: 'cid' }),
    statusFile,
    computeSourceManifest: () => greenManifest(),
    readServedHashes: async () => greenServed(),
    executorSettings: { url: 'http://127.0.0.1:4187', token: '' },
    watchdogCheck: () => ({ ok: true }),
    fetchImpl: async () => ({ ok: true, json: async () => ({ projects: [], settings: {} }) }),
    ...overrides
  };
}

async function testHealthClassification() {
  // healthy
  {
    const dir = makeDir();
    const result = await healthCheck.runHealthCheck(baseHealthDeps(dir));
    assert.equal(result.ok, true, 'healthy stack passes');
    assert.equal(result.reason, null, 'healthy has no reason');
    assert.equal(result.gates.container.ok, true, 'container gate ok');
    assert.equal(result.gates.image.ok, true, 'image gate ok');
    assert.equal(result.gates.executor.skipped, true, 'executor skipped without token');
    ok('health: healthy stack passes');
  }

  // image skipped when no imageId (dry-run artifact)
  {
    const dir = makeDir();
    const deps = baseHealthDeps(dir);
    writeJson(deps.statusFile, { result: 'success' }); // no imageId
    const result = await healthCheck.runHealthCheck(deps);
    assert.equal(result.gates.image.skipped, true, 'image gate skipped without imageId');
    assert.equal(result.gates.image.ok, true, 'skipped image counts as pass');
    assert.equal(result.ok, true, 'dry-run artifact never causes outage');
    ok('health: image gate skipped when imageId absent');
  }

  // container-down
  {
    const dir = makeDir();
    const deps = baseHealthDeps(dir, { inspect: () => ({ state: 'exited', health: null, imageId: 'img1' }) });
    const result = await healthCheck.runHealthCheck(deps);
    assert.equal(result.ok, false, 'container-down fails');
    assert.equal(result.reason, 'container-down', 'reason container-down');
    ok('health: container-down');
  }

  // container-unhealthy
  {
    const dir = makeDir();
    const deps = baseHealthDeps(dir, { inspect: () => ({ state: 'running', health: 'unhealthy', imageId: 'img1' }) });
    const result = await healthCheck.runHealthCheck(deps);
    assert.equal(result.reason, 'container-unhealthy', 'reason container-unhealthy');
    ok('health: container-unhealthy');
  }

  // api-unavailable
  {
    const dir = makeDir();
    const deps = baseHealthDeps(dir, {
      fetchImpl: async (url) => {
        if (String(url).includes('/api/state')) throw new Error('boom');
        return { ok: true, json: async () => ({}) };
      }
    });
    const result = await healthCheck.runHealthCheck(deps);
    assert.equal(result.reason, 'api-unavailable', 'reason api-unavailable');
    ok('health: api-unavailable');
  }

  // assets-stale
  {
    const dir = makeDir();
    const deps = baseHealthDeps(dir, {
      readServedHashes: async () => {
        const served = greenServed();
        served.hashes['/app.js'].hash = 'stale';
        return served;
      }
    });
    const result = await healthCheck.runHealthCheck(deps);
    assert.equal(result.reason, 'assets-stale', 'reason assets-stale');
    ok('health: assets-stale');
  }

  // executor-down
  {
    const dir = makeDir();
    const deps = baseHealthDeps(dir, {
      executorSettings: { url: 'http://127.0.0.1:4187', token: 'tok' },
      fetchImpl: async (url) => {
        if (String(url).includes('/active')) throw new Error('refused');
        return { ok: true, json: async () => ({ projects: [], settings: {} }) };
      }
    });
    const result = await healthCheck.runHealthCheck(deps);
    assert.equal(result.reason, 'executor-down', 'reason executor-down');
    ok('health: executor-down');
  }

  // unknown (unexpected throw outside a known gate)
  {
    const dir = makeDir();
    const deps = baseHealthDeps(dir, {
      computeSourceManifest: () => { throw new Error('manifest exploded'); }
    });
    const result = await healthCheck.runHealthCheck(deps);
    assert.equal(result.ok, false, 'unknown fails');
    assert.ok(result.failures.includes('unknown'), 'unknown recorded');
    ok('health: unknown');
  }
}

// ---------------------------------------------------------------------------
// trigger helpers
// ---------------------------------------------------------------------------

function healthyHealth() {
  return { ok: true, reason: null };
}
function unhealthyHealth(reason) {
  return { ok: false, reason };
}

function makeSpawnCounter() {
  const state = { calls: 0, commands: [] };
  const fn = (bin, args) => {
    state.calls += 1;
    state.commands.push([bin, ...args].join(' '));
    return { pid: 4242, unref() {} };
  };
  return { state, fn };
}

async function runTrig(dir, opts = {}) {
  return trigger.runTrigger({
    dir,
    env: {},
    argv: [],
    now: opts.now ?? FIXED_NOW,
    healthCheck: async () => (opts.health || healthyHealth()),
    authAvailable: async () => true,
    promptFile: opts.promptFile || path.join(dir, 'prompt.md'),
    spawn: opts.spawn,
    readActiveChildren: opts.readActiveChildren,
    log: () => {},
    noSpawn: opts.noSpawn,
    ...opts.extra
  });
}

function seedProbe(dir, now, consecutive, lastFailureAgoMs) {
  marker.writeProbe({
    consecutiveFailures: consecutive,
    lastFailureAt: new Date(now - lastFailureAgoMs).toISOString(),
    lastReason: 'api-unavailable'
  }, { dir, now });
}

// ---------------------------------------------------------------------------
// trigger behaviour
// ---------------------------------------------------------------------------

async function testSpawnGating() {
  // one failed probe never spawns
  {
    const dir = makeDir();
    const { state, fn } = makeSpawnCounter();
    const res = await runTrig(dir, { health: unhealthyHealth('api-unavailable'), spawn: fn });
    assert.equal(res.decision, 'probe-insufficient', 'single failure does not spawn');
    assert.equal(state.calls, 0, 'no spawn on single failure');
    ok('trigger: one failed probe never spawns');
  }

  // two failures 60s apart spawn exactly one
  {
    const dir = makeDir();
    writePrompt(dir);
    const { state, fn } = makeSpawnCounter();
    const t0 = FIXED_NOW;
    const first = await runTrig(dir, { now: t0, health: unhealthyHealth('api-unavailable'), spawn: fn });
    assert.equal(first.decision, 'probe-insufficient', 'first strike waits');
    const second = await runTrig(dir, { now: t0 + MINUTE, health: unhealthyHealth('api-unavailable'), spawn: fn });
    assert.equal(second.decision, 'spawned', 'second strike spawns');
    assert.equal(state.calls, 1, 'exactly one spawn');
    const st = marker.readState(dir);
    assert.equal(st.attempt, 1, 'attempt recorded');
    assert.equal(st.pid, 4242, 'pid recorded');
    assert.equal(st.attemptHistory.length, 1, 'attempt history appended');
    ok('trigger: two failures 60s apart spawn exactly one');
  }

  // 30s gap does not spawn
  {
    const dir = makeDir();
    const { state, fn } = makeSpawnCounter();
    const t0 = FIXED_NOW;
    await runTrig(dir, { now: t0, health: unhealthyHealth('api-unavailable'), spawn: fn });
    const res = await runTrig(dir, { now: t0 + 30_000, health: unhealthyHealth('api-unavailable'), spawn: fn });
    assert.equal(res.decision, 'probe-insufficient', '30s gap is too short');
    assert.equal(state.calls, 0, 'no spawn inside gap');
    ok('trigger: 30s gap does not spawn');
  }

  // held lock blocks a second spawn and exits quietly
  {
    const dir = makeDir();
    const { state, fn } = makeSpawnCounter();
    marker.acquireLock({ dir, now: FIXED_NOW });
    seedProbe(dir, FIXED_NOW, 2, MINUTE);
    const res = await runTrig(dir, { now: FIXED_NOW, health: unhealthyHealth('api-unavailable'), spawn: fn });
    assert.equal(res.decision, 'lock-held', 'held lock blocks spawn');
    assert.equal(res.ok, true, 'lock-held is not an error');
    assert.equal(state.calls, 0, 'no spawn while lock held');
    ok('trigger: held lock blocks a second spawn');
  }
}

async function testCooldownAndAttempts() {
  // cooldown blocks an early spawn
  {
    const dir = makeDir();
    const { state, fn } = makeSpawnCounter();
    marker.writeState({ cooldownUntil: new Date(FIXED_NOW + 10 * MINUTE).toISOString() }, { dir, now: FIXED_NOW });
    seedProbe(dir, FIXED_NOW, 2, MINUTE);
    const res = await runTrig(dir, { now: FIXED_NOW, health: unhealthyHealth('api-unavailable'), spawn: fn });
    assert.equal(res.decision, 'cooldown', 'cooldown blocks spawn');
    assert.equal(state.calls, 0, 'no spawn during cooldown');
    ok('trigger: cooldown blocks an early spawn');
  }

  // third attempt in 24h blocks a fourth
  {
    const dir = makeDir();
    const { state, fn } = makeSpawnCounter();
    marker.writeState({
      attemptHistory: [0, 1, 2].map((i) => new Date(FIXED_NOW - i * MINUTE).toISOString())
    }, { dir, now: FIXED_NOW });
    seedProbe(dir, FIXED_NOW, 2, MINUTE);
    const res = await runTrig(dir, { now: FIXED_NOW, health: unhealthyHealth('api-unavailable'), spawn: fn });
    assert.equal(res.decision, 'max-attempts', 'max attempts blocks');
    assert.equal(state.calls, 0, 'no spawn past max attempts');
    ok('trigger: third attempt in 24h blocks a fourth');
  }

  // attempts older than 24h are ignored
  {
    const dir = makeDir();
    const { state, fn } = makeSpawnCounter();
    marker.writeState({
      attemptHistory: [0, 1, 2].map((i) => new Date(FIXED_NOW - 25 * HOUR - i * MINUTE).toISOString())
    }, { dir, now: FIXED_NOW });
    seedProbe(dir, FIXED_NOW, 2, MINUTE);
    const res = await runTrig(dir, { now: FIXED_NOW, health: unhealthyHealth('api-unavailable'), spawn: fn, noSpawn: true });
    assert.equal(res.decision, 'would-spawn', 'old attempts are ignored');
    ok('trigger: attempts older than 24h are ignored');
  }
}

async function testResultAndLockLifecycle() {
  // a failed result keeps the marker and increments attempt
  {
    const dir = makeDir();
    writePrompt(dir);
    const { fn } = makeSpawnCounter();
    await runTrig(dir, { now: FIXED_NOW, health: unhealthyHealth('api-unavailable'), spawn: fn });
    await runTrig(dir, { now: FIXED_NOW + MINUTE, health: unhealthyHealth('api-unavailable'), spawn: fn });
    assert.equal(marker.readState(dir).attempt, 1, 'spawn set attempt 1');
    writeJson(path.join(dir, 'self-heal.result.json'), {
      status: 'failed', reason: 'repair failed', actions: ['x'], verification: [], blocked: false
    });
    const res = await runTrig(dir, { now: FIXED_NOW + 2 * MINUTE, health: healthyHealth() });
    assert.ok(fs.existsSync(marker.paths(dir).state), 'marker kept after failed result');
    const st = marker.readState(dir);
    assert.equal(st.attempt, 2, 'failed result increments attempt');
    assert.ok(st.cooldownUntil, 'failed result applies cooldown');
    assert.equal(res.decision, 'stable-window-start', 'healthy after failure starts stability window');
    ok('trigger: failed result keeps marker and increments attempt');
  }

  // stale lock with a dead pid is reclaimed
  {
    const dir = makeDir();
    const p = marker.paths(dir);
    fs.mkdirSync(p.dir, { recursive: true });
    writeJson(p.lock, { pid: 999999, timestamp: new Date(FIXED_NOW - 60 * MINUTE).toISOString() });
    assert.equal(marker.isPidAlive(999999), false, 'test pid is dead');
    const lock = marker.acquireLock({ dir, now: FIXED_NOW });
    assert.equal(lock.acquired, true, 'stale dead-pid lock reclaimed');
    marker.releaseLock(dir);
    ok('trigger: stale lock with dead pid is reclaimed');
  }
}

async function testStabilityWindow() {
  // five minutes of green clears the marker
  {
    const dir = makeDir();
    marker.writeState({ state: 'running', stableSince: new Date(FIXED_NOW - 6 * MINUTE).toISOString() }, { dir, now: FIXED_NOW });
    const res = await runTrig(dir, { now: FIXED_NOW, health: healthyHealth() });
    assert.equal(res.decision, 'marker-cleared', 'five green minutes clear marker');
    assert.equal(fs.existsSync(marker.paths(dir).state), false, 'state removed');
    ok('trigger: five minutes of green clears the marker');
  }

  // a red probe inside the window keeps the marker and applies cooldown
  {
    const dir = makeDir();
    marker.writeState({ state: 'running', stableSince: new Date(FIXED_NOW - MINUTE).toISOString() }, { dir, now: FIXED_NOW });
    const res = await runTrig(dir, { now: FIXED_NOW, health: unhealthyHealth('api-unavailable') });
    assert.equal(res.decision, 'stability-window-broken', 'red probe breaks window');
    const st = marker.readState(dir);
    assert.ok(fs.existsSync(marker.paths(dir).state), 'marker kept inside window');
    assert.ok(st.cooldownUntil, 'cooldown applied on broken window');
    ok('trigger: red probe inside window keeps marker and applies cooldown');
  }

  // stable-window progress is logged without clearing early
  {
    const dir = makeDir();
    marker.writeState({ state: 'running', stableSince: new Date(FIXED_NOW - 2 * MINUTE).toISOString() }, { dir, now: FIXED_NOW });
    const res = await runTrig(dir, { now: FIXED_NOW, health: healthyHealth() });
    assert.equal(res.decision, 'stable-window', 'partial window keeps marker');
    assert.ok(fs.existsSync(marker.paths(dir).state), 'marker kept during partial window');
    ok('trigger: partial stable window keeps marker');
  }
}

async function testExecutorGuard() {
  // executor-down with active step children does not spawn
  {
    const dir = makeDir();
    const { state, fn } = makeSpawnCounter();
    const res = await runTrig(dir, {
      now: FIXED_NOW,
      health: unhealthyHealth('executor-down'),
      spawn: fn,
      readActiveChildren: async () => true
    });
    // first strike only records the probe; seed a ready probe for the decision
    assert.equal(res.decision, 'probe-insufficient', 'first executor-down strike waits');
    seedProbe(dir, FIXED_NOW, 2, MINUTE);
    const second = await runTrig(dir, {
      now: FIXED_NOW + MINUTE,
      health: unhealthyHealth('executor-down'),
      spawn: fn,
      readActiveChildren: async () => true
    });
    assert.equal(second.decision, 'blocked-active-children', 'active children block spawn');
    assert.equal(state.calls, 0, 'no spawn with active children');
    const st = marker.readState(dir);
    assert.equal(st.reason, 'blocked-active-children', 'blocked reason recorded');
    assert.ok(st.cooldownUntil, 'blocked path applies cooldown');
    ok('trigger: executor-down with active step children is blocked');
  }
}

// ---------------------------------------------------------------------------
// static safety scans
// ---------------------------------------------------------------------------

function testNoRawCompose() {
  const newScripts = ['health-check.js', 'self-heal-marker.js', 'self-heal-trigger.js']
    .map((f) => fs.readFileSync(path.join(REPO_ROOT, 'scripts', f), 'utf8'));
  for (const src of newScripts) {
    assert.ok(!src.includes('docker compose'), 'new script must not call raw compose');
    assert.ok(!/compose\s+up/.test(src), 'new script must not run compose up');
  }

  // A spawn stub that fails the test if the command contains compose.
  const dir = makeDir();
  writePrompt(dir);
  const spawn = (bin, args) => {
    const command = [bin, ...args].join(' ');
    assert.ok(!command.includes('compose'), `healer spawn must not be compose: ${command}`);
    return { pid: 7, unref() {} };
  };
  return runTrig(dir, { now: FIXED_NOW, health: unhealthyHealth('api-unavailable'), spawn, noSpawn: true })
    .then(() => {
      const watchdog = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'restart-watchdog.sh'), 'utf8');
      const selfHealBlock = watchdog.match(/if \[\[ "\$MODE" == "self-heal" \]\]; then[\s\S]*?\nfi/);
      assert.ok(selfHealBlock, 'restart-watchdog has a self-heal block');
      assert.ok(!selfHealBlock[0].includes('compose'), 'self-heal block must not call compose');
      assert.ok(watchdog.includes('node "$ROOT/scripts/self-heal-trigger.js" || true'),
        'timer path invokes the trigger non-fatally');
      ok('safety: no raw compose in the new self-heal path');
    });
}

function testProductionRepairPath() {
  const prompt = fs.readFileSync(path.join(REPO_ROOT, '.project_documents', 'WATCHDOG-self-heal.md'), 'utf8');
  const docs = fs.readFileSync(path.join(REPO_ROOT, '.project_documents', 'PROMOTION.md'), 'utf8');
  assert.ok(prompt.includes('npm run restart:looparr'), 'prompt references restart:looparr');
  assert.ok(docs.includes('npm run restart:looparr'), 'docs reference restart:looparr');
  assert.ok(docs.includes('Raw compose build/up paths are never used'),
    'docs state raw compose is never used');
  ok('safety: production repair path is npm run restart:looparr');
}

function testResultValidation() {
  const dir = makeDir();
  const file = marker.paths(dir).result;
  const valid = [
    { status: 'repaired', reason: 'r', actions: [], verification: [], blocked: false },
    { status: 'no-op', reason: 'r', actions: [], verification: [], blocked: false },
    { status: 'failed', reason: 'r', actions: ['a'], verification: ['v'], blocked: true }
  ];
  for (const v of valid) {
    writeJson(file, v);
    const res = marker.readResult(dir);
    assert.equal(res.ok, true, `valid status ${v.status} accepted`);
    assert.equal(res.result.status, v.status, 'result parsed');
  }
  // bad status
  writeJson(file, { status: 'exploded', reason: 'r', actions: [], verification: [], blocked: false });
  assert.equal(marker.readResult(dir).ok, false, 'bad status rejected');
  // missing fields
  writeJson(file, { status: 'repaired' });
  const missing = marker.readResult(dir);
  assert.equal(missing.ok, false, 'missing fields rejected');
  assert.ok(missing.errors.length > 0, 'errors reported');
  ok('result: readResult accepts valid statuses and rejects bad ones');
}

function testWatchdogModes() {
  const watchdog = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'restart-watchdog.sh'), 'utf8');
  assert.ok(watchdog.includes('fix|check|timer'), 'legacy modes preserved');
  assert.ok(watchdog.includes('self-heal'), 'self-heal mode present');
  assert.ok(watchdog.includes('restart-lock.sh'), 'fix keeps restart lock discipline');
  ok('watchdog: fix|check|timer preserved and timer invokes the trigger');
}

// ---------------------------------------------------------------------------

(async () => {
  await testHealthClassification();
  await testSpawnGating();
  await testCooldownAndAttempts();
  await testResultAndLockLifecycle();
  await testStabilityWindow();
  await testExecutorGuard();
  await testNoRawCompose();
  testProductionRepairPath();
  testResultValidation();
  testWatchdogModes();
  process.stdout.write(`watchdog self-heal: ${passed} checks passed\n`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});