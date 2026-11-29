'use strict';

// Marker, lock, probe, result, and transition-log helpers for the watchdog
// self-heal trigger. The wrapper (not the healer session) owns this marker.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DIR = path.join(REPO_ROOT, '.looparr');

const DEFAULTS = {
  cooldownMinutes: 30,
  maxAttempts: 3,
  stableMinutes: 5,
  staleMinutes: 30,
  minFailureGapSeconds: 60
};

function envNumber(env, name, fallback) {
  const value = Number(env?.[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function config(env = process.env) {
  return {
    cooldownMs: envNumber(env, 'LOOPARR_SELF_HEAL_COOLDOWN_MINUTES', DEFAULTS.cooldownMinutes) * 60_000,
    maxAttempts: envNumber(env, 'LOOPARR_SELF_HEAL_MAX_ATTEMPTS', DEFAULTS.maxAttempts),
    stableMs: envNumber(env, 'LOOPARR_SELF_HEAL_STABLE_MINUTES', DEFAULTS.stableMinutes) * 60_000,
    staleMs: envNumber(env, 'LOOPARR_SELF_HEAL_STALE_MINUTES', DEFAULTS.staleMinutes) * 60_000,
    minFailureGapMs: envNumber(env, 'LOOPARR_SELF_HEAL_MIN_FAILURE_GAP_SECONDS', DEFAULTS.minFailureGapSeconds) * 1000
  };
}

function baseDir(dir) {
  return dir || process.env.LOOPARR_SELF_HEAL_DIR || DEFAULT_DIR;
}

function paths(dir) {
  const root = baseDir(dir);
  return {
    dir: root,
    lock: path.join(root, 'self-heal.lock'),
    state: path.join(root, 'self-heal.state.json'),
    probe: path.join(root, 'self-heal.probe.json'),
    result: path.join(root, 'self-heal.result.json'),
    log: path.join(root, 'logs', 'self-heal.log'),
    logsDir: path.join(root, 'logs')
  };
}

function ensureDirs(dir) {
  const p = paths(dir);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.mkdirSync(p.logsDir, { recursive: true });
  return p;
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function lockInfo(dir) {
  return readJson(paths(dir).lock, null);
}

function acquireLock(options = {}) {
  const p = ensureDirs(options.dir);
  const now = typeof options.now === 'function' ? options.now() : options.now || Date.now();
  const staleMs = options.staleMs ?? config(options.env).staleMs;
  const existing = lockInfo(options.dir);
  if (fs.existsSync(p.lock)) {
    if (isPidAlive(existing?.pid)) return { acquired: false, reason: 'held', pid: existing.pid };
    const timestamp = Date.parse(existing?.timestamp || '');
    if (!Number.isFinite(timestamp) || now - timestamp < staleMs) {
      return { acquired: false, reason: 'not-stale', pid: existing?.pid ?? null };
    }
    // Dead pid and old enough: safely reclaim the lock.
    try { fs.unlinkSync(p.lock); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  try {
    const fd = fs.openSync(p.lock, 'wx', 0o644);
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, timestamp: new Date(now).toISOString() })}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return { acquired: true };
  } catch (error) {
    if (error.code === 'EEXIST') return { acquired: false, reason: 'held' };
    throw error;
  }
}

function releaseLock(dir) {
  try {
    fs.unlinkSync(paths(dir).lock);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function isLockHeld(dir) {
  return fs.existsSync(paths(dir).lock);
}

const DEFAULT_STATE = {
  state: 'idle',
  reason: null,
  startedAt: null,
  attempt: 0,
  attemptHistory: [],
  cooldownUntil: null,
  sessionId: null,
  pid: null,
  lastResultAt: null,
  stableSince: null
};

function readState(dir) {
  const raw = readJson(paths(dir).state, null);
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE, attemptHistory: [] };
  const state = { ...DEFAULT_STATE, ...raw };
  if (!Array.isArray(state.attemptHistory)) state.attemptHistory = [];
  return state;
}

function writeState(state, options = {}) {
  const next = { ...readState(options.dir), ...state };
  atomicWriteJson(paths(options.dir).state, next);
  return next;
}

function clearState(dir) {
  try {
    fs.unlinkSync(paths(dir).state);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const DEFAULT_PROBE = { consecutiveFailures: 0, lastFailureAt: null, lastReason: null };

function readProbe(dir) {
  const raw = readJson(paths(dir).probe, null);
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_PROBE };
  return { ...DEFAULT_PROBE, ...raw };
}

function writeProbe(probe, options = {}) {
  const next = { ...readProbe(options.dir), ...probe };
  atomicWriteJson(paths(options.dir).probe, next);
  return next;
}

function attemptsInLast24h(state, options = {}) {
  const now = typeof options.now === 'function' ? options.now() : options.now || Date.now();
  const history = Array.isArray(state?.attemptHistory) ? state.attemptHistory : [];
  return history.filter((stamp) => {
    const at = Date.parse(stamp);
    return Number.isFinite(at) && at <= now && now - at < 24 * 60 * 60 * 1000;
  }).length;
}

function cooldownActive(state, options = {}) {
  const now = typeof options.now === 'function' ? options.now() : options.now || Date.now();
  const until = Date.parse(state?.cooldownUntil || '');
  return Number.isFinite(until) && until > now;
}

function canSpawn(options = {}) {
  const now = typeof options.now === 'function' ? options.now() : options.now || Date.now();
  const cfg = config(options.env);
  const probe = options.probe || readProbe(options.dir);
  const state = options.state || readState(options.dir);
  const gap = probe.lastFailureAt ? now - Date.parse(probe.lastFailureAt) : Infinity;
  if ((probe.consecutiveFailures || 0) < 2) return { ok: false, reason: 'probe-not-ready' };
  if (!(gap >= cfg.minFailureGapMs)) return { ok: false, reason: 'failure-gap-too-short' };
  if (cooldownActive(state, { now })) return { ok: false, reason: 'cooldown' };
  if (attemptsInLast24h(state, { now }) >= cfg.maxAttempts) return { ok: false, reason: 'max-attempts' };
  return { ok: true, reason: null };
}

function recordSpawn(options = {}) {
  const now = typeof options.now === 'function' ? options.now() : options.now || Date.now();
  const state = readState(options.dir);
  const next = {
    ...state,
    state: 'running',
    reason: options.reason ?? state.reason,
    startedAt: options.startedAt || new Date(now).toISOString(),
    attempt: (Number(state.attempt) || 0) + 1,
    attemptHistory: [...state.attemptHistory, new Date(now).toISOString()],
    sessionId: options.sessionId ?? null,
    pid: options.pid ?? null,
    cooldownUntil: null,
    stableSince: null
  };
  return writeState(next, options);
}

function recordFailure(options = {}) {
  const now = typeof options.now === 'function' ? options.now() : options.now || Date.now();
  const cfg = config(options.env);
  const state = readState(options.dir);
  const stamp = new Date(now).toISOString();
  const next = {
    ...state,
    state: 'failed',
    reason: options.reason ?? state.reason,
    attempt: (Number(state.attempt) || 0) + 1,
    attemptHistory: [...state.attemptHistory, stamp],
    lastResultAt: options.resultAt || stamp,
    cooldownUntil: new Date(now + cfg.cooldownMs).toISOString(),
    stableSince: null
  };
  return writeState(next, options);
}

const VALID_RESULTS = new Set(['repaired', 'no-op', 'failed']);

function readResult(dir) {
  const result = readJson(paths(dir).result, null);
  const errors = [];
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    errors.push('result-missing');
    return { ok: false, result: null, errors };
  }
  if (!VALID_RESULTS.has(result.status)) errors.push('status-invalid');
  if (typeof result.reason !== 'string' || !result.reason.trim()) errors.push('reason-missing');
  if (!Array.isArray(result.actions)) errors.push('actions-invalid');
  if (!Array.isArray(result.verification)) errors.push('verification-invalid');
  if (typeof result.blocked !== 'boolean') errors.push('blocked-invalid');
  return { ok: errors.length === 0, result: errors.length ? null : result, errors };
}

function logTransition(event, details = {}, options = {}) {
  const p = ensureDirs(options.dir);
  const now = typeof options.now === 'function' ? options.now() : options.now || Date.now();
  const line = JSON.stringify({ event, at: new Date(now).toISOString(), ...details });
  try {
    fs.appendFileSync(p.log, `${line}\n`, { mode: 0o644 });
  } catch {
    // Logging must never change the trigger's decision or unit result.
  }
  return line;
}

module.exports = {
  DEFAULT_STATE,
  VALID_RESULTS,
  acquireLock,
  attemptsInLast24h,
  canSpawn,
  clearState,
  cooldownActive,
  config,
  isLockHeld,
  isPidAlive,
  logTransition,
  paths,
  readProbe,
  readResult,
  readState,
  recordFailure,
  recordSpawn,
  releaseLock,
  writeProbe,
  writeState
};
