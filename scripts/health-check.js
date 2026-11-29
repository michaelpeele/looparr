#!/usr/bin/env node
'use strict';

// Read-only, structured health check for the Looparr host UI/API stack.
// Exit 0 means every gate passed; exit 1 means at least one gate failed.
// This module never mutates containers, images, services, or marker files.

const fs = require('fs');
const path = require('path');
const { loadDotEnv } = require('../src/env-file');
const restart = require('./restart-looparr');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASE_URL = (
  process.env.LOOPARR_BASE_URL ||
  `http://127.0.0.1:${process.env.LOOPARR_LOCAL_PORT || '4188'}`
).replace(/\/$/, '');
const DEFAULT_EXECUTOR_URL = 'http://127.0.0.1:4187';
const TIMEOUT_MS = Number(process.env.LOOPARR_FETCH_TIMEOUT_MS || 5000);

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function gate(ok, extra = {}) {
  return { ok: Boolean(ok), ...extra };
}

// The promotion helper logs to stdout; suppress it while reusing its read-only
// watchdog gate so this command's stdout stays a single JSON document.
function quietWatchdogCheck() {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return restart.runWatchdogCheck();
  } finally {
    console.log = log;
    console.error = error;
  }
}

async function fetchJson(url, fetchImpl, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function readExecutorSettings(envFile, env) {
  // loadDotEnv only fills missing keys, so real process environment wins.
  loadDotEnv(envFile, { keys: ['LOOPARR_EXECUTOR_URL', 'LOOPARR_EXECUTOR_TOKEN'] });
  const url = (env.LOOPARR_EXECUTOR_URL || process.env.LOOPARR_EXECUTOR_URL || DEFAULT_EXECUTOR_URL)
    .replace(/\/$/, '');
  const token = env.LOOPARR_EXECUTOR_TOKEN || process.env.LOOPARR_EXECUTOR_TOKEN || '';
  return { url, token };
}

/**
 * Evaluate every gate. Dependency injection keeps the classification testable
 * without docker, network, or real subprocesses.
 */
async function runHealthCheck(deps = {}) {
  const repoRoot = deps.repoRoot || REPO_ROOT;
  const env = deps.env || process.env;
  const now = typeof deps.now === 'function' ? deps.now() : deps.now || Date.now();
  const fetchImpl = deps.fetchImpl || fetch;
  const baseUrl = (deps.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  const gates = {};
  const failures = [];
  let reason = null;

  const record = (name, result) => {
    gates[name] = result;
    if (!result.ok && result.reason && !failures.includes(result.reason)) {
      failures.push(result.reason);
    }
  };

  try {
    // 1. Container status.
    const inspect = deps.inspect || restart.inspectLooparrDetails;
    const container = inspect();
    if (!container || container.state !== 'running') {
      record('container', gate(false, { reason: 'container-down', detail: container?.state || 'missing' }));
    } else if (container.health !== 'healthy') {
      record('container', gate(false, { reason: 'container-unhealthy', detail: container.health || 'missing' }));
    } else {
      record('container', gate(true, { containerId: container.containerId || null }));
    }

    // 2. Image id from the promotion evidence. A dry-run artifact has no imageId.
    const statusFile = deps.statusFile || path.join(repoRoot, '.looparr', 'promotion-status.json');
    const status = readJsonFile(statusFile, null);
    const expectedImageId = status && typeof status.imageId === 'string' && status.imageId
      ? status.imageId
      : null;
    if (!expectedImageId) {
      record('image', gate(true, { skipped: true, reason: 'no-image-id' }));
    } else if (!container || container.imageId !== expectedImageId) {
      record('image', gate(false, { reason: 'image-mismatch', expected: expectedImageId }));
    } else {
      record('image', gate(true, { imageId: expectedImageId }));
    }

    // 3. API state.
    try {
      const state = await fetchJson(`${baseUrl}/api/state`, fetchImpl, { Accept: 'application/json' });
      if (!state || typeof state !== 'object' || !('projects' in state) || !('settings' in state)) {
        record('api', gate(false, { reason: 'api-unavailable', detail: 'missing projects or settings' }));
      } else {
        record('api', gate(true));
      }
    } catch (error) {
      record('api', gate(false, { reason: 'api-unavailable', detail: error.message }));
    }

    // 4. Served asset hashes against the local source files.
    const manifestFn = deps.computeSourceManifest || restart.computeSourceManifest;
    const servedFn = deps.readServedHashes || restart.readServedHashes;
    const manifest = manifestFn(repoRoot);
    const served = await servedFn(baseUrl, fetchImpl, repoRoot);
    const assetMismatches = [];
    for (const [urlPath, info] of Object.entries(served.hashes || {})) {
      const localHash = manifest.files[info.localRel];
      if (!served.ok || !localHash || localHash !== info.hash) assetMismatches.push(urlPath);
    }
    for (const [urlPath] of restart.SERVED_ASSETS) {
      if (!served.hashes?.[urlPath]) assetMismatches.push(urlPath);
    }
    if (assetMismatches.length || !served.ok) {
      record('assets', gate(false, { reason: 'assets-stale', mismatches: [...new Set(assetMismatches)] }));
    } else {
      record('assets', gate(true));
    }

    // 5. Host executor. No token means the gate is skipped, never a failure.
    const envFile = deps.envFile || path.join(repoRoot, '.env');
    const executor = deps.executorSettings
      ? deps.executorSettings
      : readExecutorSettings(envFile, env);
    if (!executor.token) {
      record('executor', gate(true, { skipped: true, reason: 'no-executor-token' }));
    } else {
      try {
        await fetchJson(`${executor.url}/active`, fetchImpl, {
          authorization: `Bearer ${executor.token}`
        });
        record('executor', gate(true));
      } catch (error) {
        record('executor', gate(false, { reason: 'executor-down', detail: error.message }));
      }
    }

    // 6. Existing read-only watchdog gate.
    const watchdogFn = deps.watchdogCheck || quietWatchdogCheck;
    const watchdog = watchdogFn();
    if (!watchdog || !watchdog.ok) {
      record('watchdog', gate(false, { reason: 'watchdog-failed', status: watchdog?.status ?? null }));
    } else {
      record('watchdog', gate(true));
    }

    reason = failures[0] || null;
    return { ok: failures.length === 0, reason, checkedAt: new Date(now).toISOString(), gates, failures };
  } catch (error) {
    // Anything not classified by a known gate is reported as unknown.
    record('unknown', gate(false, { reason: 'unknown', detail: error.message }));
    failures.unshift('unknown');
    reason = 'unknown';
    return { ok: false, reason, checkedAt: new Date(now).toISOString(), gates, failures };
  }
}

if (require.main === module) {
  runHealthCheck()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = result.ok ? 0 : 1;
    })
    .catch((error) => {
      process.stdout.write(`${JSON.stringify({
        ok: false,
        reason: 'unknown',
        checkedAt: new Date().toISOString(),
        gates: {},
        failures: ['unknown'],
        detail: error.message
      })}\n`);
      process.exitCode = 1;
    });
}

module.exports = { runHealthCheck };
