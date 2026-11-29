#!/usr/bin/env node
'use strict';

// Watchdog-owned marker controller. Detection is read-only; the only mutation
// is starting one detached OpenCode repair session. Production repair itself
// is always delegated to `npm run restart:looparr` inside that session.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { loadDotEnv } = require('../src/env-file');
const healthCheck = require('./health-check');
const marker = require('./self-heal-marker');

const REPO_ROOT = path.resolve(__dirname, '..');
const LOCAL_OPENCODE = '/home/michaelpeele/.opencode/bin/opencode';
const ACTIVE_STEP_STATES = /^(?:running|active|working|implementing|healing|in-progress)$/i;

function parseArgs(argv = process.argv.slice(2)) {
  return {
    json: argv.includes('--json'),
    dryRun: argv.includes('--dry-run'),
    noSpawn: argv.includes('--no-spawn')
  };
}

function resolveOpencodeBin(env = process.env, existsSync = fs.existsSync) {
  if (env.LOOPARR_OPENCODE_BIN) return env.LOOPARR_OPENCODE_BIN;
  if (existsSync(LOCAL_OPENCODE)) return LOCAL_OPENCODE;
  return 'opencode';
}

function authFingerprint(value) {
  if (!value) return null;
  return {
    fingerprint: crypto.createHash('sha256').update(value).digest('hex').slice(0, 8),
    last4: value.slice(-4)
  };
}

function asFunction(value) {
  return typeof value === 'function' ? value : () => Boolean(value);
}

async function checkAuth(options = {}) {
  const env = options.env || process.env;
  const repoRoot = options.repoRoot || REPO_ROOT;
  const envFile = options.authEnvFile || path.join(repoRoot, '.env');
  // Raw sessions do not load the repo .env; load only the auth keys.
  loadDotEnv(envFile, { keys: ['OPENROUTER_API_KEY', 'OPENCODE_PASSWORD'] });
  const key = env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY || '';
  const password = env.OPENCODE_PASSWORD || process.env.OPENCODE_PASSWORD || '';
  const fingerprint = authFingerprint(key || password);
  if (options.authAvailable !== undefined) {
    return { ok: await asFunction(options.authAvailable)(), source: 'injected', fingerprint };
  }
  if (key || password) {
    return { ok: true, source: 'env', fingerprint };
  }
  const bin = options.opencodeBin || resolveOpencodeBin(env, options.existsSync);
  try {
    const result = spawnSync(bin, ['auth', 'list'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000
    });
    return { ok: !result.error && result.status === 0, source: 'service', fingerprint: null };
  } catch {
    return { ok: false, source: 'service', fingerprint: null };
  }
}

function activeState(value) {
  return typeof value === 'string' && ACTIVE_STEP_STATES.test(value.trim());
}

// Read-only check used only for the executor-down guard. No child is killed or
// restarted here; active children block a repair and require human action.
async function readActiveChildren(options = {}) {
  if (typeof options.readActiveChildren === 'function') {
    return Boolean(await options.readActiveChildren());
  }
  const fetchImpl = options.fetchImpl || fetch;
  const repoRoot = options.repoRoot || REPO_ROOT;
  const baseUrl = (options.baseUrl || 'http://127.0.0.1:4188').replace(/\/$/, '');
  const envFile = path.join(repoRoot, '.env');
  loadDotEnv(envFile, { keys: ['LOOPARR_EXECUTOR_URL', 'LOOPARR_EXECUTOR_TOKEN'] });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchImpl(`${baseUrl}/api/state`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    if (res.ok) {
      const state = await res.json();
      for (const project of state?.projects || []) {
        if (activeState(project.state) || activeState(project.status)) return true;
        for (const step of project.steps || project.tasks || []) {
          if (activeState(step.state) || activeState(step.status)) return true;
        }
      }
    }
  } catch {
    // Fall through to the executor endpoint.
  } finally {
    clearTimeout(timer);
  }

  const token = options.env?.LOOPARR_EXECUTOR_TOKEN || process.env.LOOPARR_EXECUTOR_TOKEN || '';
  if (!token) return false;
  const executorUrl = (options.env?.LOOPARR_EXECUTOR_URL ||
    process.env.LOOPARR_EXECUTOR_URL || 'http://127.0.0.1:4187').replace(/\/$/, '');
  const executorController = new AbortController();
  const executorTimer = setTimeout(() => executorController.abort(), 5000);
  try {
    const res = await fetchImpl(`${executorUrl}/active`, {
      headers: { authorization: `Bearer ${token}` },
      signal: executorController.signal
    });
    if (!res.ok) return false;
    const active = await res.json();
    if (Array.isArray(active)) return active.length > 0;
    if (active && typeof active === 'object') return Object.keys(active).length > 0;
  } catch {
    return false;
  } finally {
    clearTimeout(executorTimer);
  }
  return false;
}

function resultStamp(file) {
  try {
    return new Date(fs.statSync(file).mtimeMs).toISOString();
  } catch {
    return null;
  }
}

function consumeResult(options) {
  const { dir, now, log, dryRun } = options;
  if (dryRun) return null;
  const p = marker.paths(dir);
  if (!fs.existsSync(p.result)) return null;
  const stamp = resultStamp(p.result);
  const state = marker.readState(dir);
  if (!stamp || state.lastResultStamp === stamp) return null;
  const validation = marker.readResult(dir);
  if (!validation.ok) {
    log('result-invalid', { errors: validation.errors });
    marker.writeState({ lastResultStamp: stamp }, { dir, now });
    marker.recordFailure({ dir, now, env: options.env, reason: 'result-invalid', resultAt: stamp });
    return 'invalid';
  }
  const status = validation.result.status;
  log('result-accepted', { status });
  if (status === 'failed') {
    marker.writeState({ lastResultStamp: stamp }, { dir, now });
    marker.recordFailure({ dir, now, env: options.env, reason: validation.result.reason, resultAt: stamp });
    return 'failed';
  }
  marker.writeState({
    lastResultStamp: stamp,
    lastResultAt: new Date(now).toISOString(),
    state: status === 'no-op' ? 'idle' : 'repaired',
    reason: validation.result.reason
  }, { dir, now });
  return status;
}

function spawnSession(options) {
  const { dir, now, log, env, dryRun, noSpawn, healthReason } = options;
  if (dryRun || noSpawn || env.LOOPARR_SELF_HEAL_NO_SPAWN === '1') {
    log('spawn-skipped', { reason: healthReason });
    return { decision: 'would-spawn', pid: null };
  }
  const repoRoot = options.repoRoot || REPO_ROOT;
  const promptFile = options.promptFile || path.join(repoRoot, '.project_documents', 'WATCHDOG-self-heal.md');
  const prompt = fs.readFileSync(promptFile, 'utf8');
  const bin = options.opencodeBin || resolveOpencodeBin(env, options.existsSync);
  const runId = `${new Date(now).toISOString().replace(/[^0-9]/g, '').slice(0, 14)}-${process.pid}`;
  const logPath = path.join(marker.paths(dir).logsDir, `self-heal-session-${runId}.log`);
  const fd = fs.openSync(logPath, 'a', 0o644);
  let child;
  try {
    child = (options.spawn || spawn)(bin, ['run', '--title', 'Looparr watchdog self-heal', prompt], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env
    });
  } finally {
    fs.closeSync(fd);
  }
  if (child && typeof child.unref === 'function') child.unref();
  const pid = child?.pid ?? null;
  marker.recordSpawn({ dir, now, env, pid, sessionId: null, reason: healthReason });
  log('spawned', { pid, attempt: marker.readState(dir).attempt, bin: path.basename(bin) });
  return { decision: 'spawned', pid };
}

async function runTrigger(deps = {}) {
  const args = parseArgs(deps.argv);
  const env = deps.env || process.env;
  const dir = deps.dir || env.LOOPARR_SELF_HEAL_DIR;
  const now = typeof deps.now === 'function' ? deps.now() : deps.now || Date.now();
  const cfg = marker.config(env);
  const dryRun = deps.dryRun ?? (args.dryRun || env.LOOPARR_SELF_HEAL_DRY_RUN === '1');
  const noSpawn = deps.noSpawn ?? (args.noSpawn || env.LOOPARR_SELF_HEAL_NO_SPAWN === '1');
  const jsonMode = deps.json ?? args.json;
  const log = deps.log || ((event, details) => marker.logTransition(event, details, { dir, now }));
  const at = new Date(now).toISOString();
  let acquired = false;
  let healthResult = null;
  let decision = 'unknown';

  try {
    const check = deps.healthCheck || (() => healthCheck.runHealthCheck());
    healthResult = await check();
    consumeResult({ dir, now, log, env, dryRun });
    let state = marker.readState(dir);
    const probe = marker.readProbe(dir);

    if (healthResult.ok) {
      if (!dryRun) {
        marker.writeProbe({ consecutiveFailures: 0, lastFailureAt: null, lastReason: null }, { dir, now });
      }
      if (fs.existsSync(marker.paths(dir).state)) {
        if (!state.stableSince) {
          if (!dryRun) marker.writeState({ stableSince: at }, { dir, now });
          log('stable-window-start', { reason: healthResult.reason });
          decision = 'stable-window-start';
        } else {
          const elapsed = now - Date.parse(state.stableSince);
          if (elapsed >= cfg.stableMs) {
            if (!dryRun) {
              marker.releaseLock(dir);
              marker.clearState(dir);
              try { fs.unlinkSync(marker.paths(dir).result); } catch (error) { if (error.code !== 'ENOENT') throw error; }
            }
            log('marker-cleared', { elapsedMinutes: Math.round(elapsed / 60000) });
            decision = 'marker-cleared';
          } else {
            log('stable-window', { elapsedMinutes: Math.round(elapsed / 60000), requiredMinutes: cfg.stableMs / 60000 });
            decision = 'stable-window';
          }
        }
      } else {
        decision = 'healthy';
      }
    } else {
      const gap = probe.lastFailureAt ? now - Date.parse(probe.lastFailureAt) : Infinity;
      const consecutive = (Number(probe.consecutiveFailures) || 0) + 1;
      if (!dryRun) {
        marker.writeProbe({ consecutiveFailures: consecutive, lastFailureAt: at, lastReason: healthResult.reason }, { dir, now });
      }
      log('probe-failed', { reason: healthResult.reason, consecutive });

      if (state.stableSince) {
        // A red probe inside the clear window breaks stability; never spawn
        // straight back into a repair loop.
        if (!dryRun) {
          marker.writeState({
            state: 'failed',
            reason: healthResult.reason,
            cooldownUntil: new Date(now + cfg.cooldownMs).toISOString(),
            stableSince: null
          }, { dir, now });
        }
        log('stability-window-broken', { reason: healthResult.reason });
        decision = 'stability-window-broken';
      } else if (consecutive < 2 || !(gap >= cfg.minFailureGapMs)) {
        decision = 'probe-insufficient';
      } else {
        const lock = marker.acquireLock({ dir, now, env, staleMs: cfg.staleMs });
        if (!lock.acquired) {
          log('lock-held', { reason: lock.reason });
          decision = 'lock-held';
        } else {
          acquired = true;
          state = marker.readState(dir);
          if (marker.cooldownActive(state, { now })) {
            log('cooldown', { until: state.cooldownUntil });
            decision = 'cooldown';
          } else if (marker.attemptsInLast24h(state, { now }) >= cfg.maxAttempts) {
            log('max-attempts', { attempts: marker.attemptsInLast24h(state, { now }) });
            decision = 'max-attempts';
          } else if (marker.isPidAlive(state.pid)) {
            log('session-active', { pid: state.pid });
            decision = 'session-active';
          } else if (healthResult.reason === 'executor-down' && await readActiveChildren(deps)) {
            if (!dryRun) {
              marker.writeState({
                state: 'failed',
                reason: 'blocked-active-children',
                cooldownUntil: new Date(now + cfg.cooldownMs).toISOString()
              }, { dir, now });
            }
            log('blocked-active-children', { reason: healthResult.reason });
            decision = 'blocked-active-children';
          } else {
            const auth = await checkAuth({ ...deps, env });
            if (!auth.ok) {
              if (!dryRun) {
                marker.writeState({
                  state: 'failed',
                  reason: 'auth-unavailable',
                  cooldownUntil: new Date(now + cfg.cooldownMs).toISOString()
                }, { dir, now });
              }
              log('auth-unavailable', { source: auth.source, fingerprint: auth.fingerprint });
              decision = 'auth-unavailable';
            } else {
              log('auth-ok', { source: auth.source, fingerprint: auth.fingerprint });
              const spawned = spawnSession({
                dir, now, log, env, dryRun, noSpawn,
                repoRoot: deps.repoRoot, promptFile: deps.promptFile,
                opencodeBin: deps.opencodeBin, existsSync: deps.existsSync,
                spawn: deps.spawn, healthReason: healthResult.reason
              });
              decision = spawned.decision;
            }
          }
          if (acquired) {
            marker.releaseLock(dir);
            acquired = false;
          }
        }
      }
    }
  } catch (error) {
    log('trigger-error', { message: error.message });
    decision = 'error';
  } finally {
    if (acquired) marker.releaseLock(dir);
  }

  const result = {
    decision,
    ok: decision !== 'error',
    reason: healthResult?.reason ?? null,
    checkedAt: at,
    dryRun
  };
  if (jsonMode) process.stdout.write(`${JSON.stringify(result)}\n`);
  else process.stdout.write(`self-heal: ${decision}${result.reason ? ` (${result.reason})` : ''}\n`);
  return result;
}

if (require.main === module) {
  runTrigger().then((result) => {
    if (result.decision === 'error') process.exitCode = 1;
  });
}

module.exports = {
  authFingerprint,
  checkAuth,
  parseArgs,
  readActiveChildren,
  resolveOpencodeBin,
  runTrigger
};
