'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const REPO_ROOT = path.resolve(__dirname, '..');
const TEMP_DIR = path.join(REPO_ROOT, '.tmp-unique-combos-test');
const PROJECTS_ROOT = path.join(TEMP_DIR, 'projects');
const CONFIG_PATH = path.join(TEMP_DIR, 'config.json');
const BASE_URL = 'http://127.0.0.1:4201';
const FIXED_MODEL = 'opencode/unique-fixed';
const IMPLEMENT_HOLD_MS = 3000;

process.env.PORT = '4201';
process.env.HOST = '127.0.0.1';
process.env.CONFIG_PATH = CONFIG_PATH;
process.env.LOOPARR_PROJECTS_ROOT = PROJECTS_ROOT;
process.env.LOOPARR_EXECUTOR_TOKEN = 'test-token';

let server = null;
let executorServer = null;
let serverOutput = '';
const attempts = [];
const duplicates = [];
const active = new Map();

function assertEqual(actual, expected, label) {
  assert.equal(actual, expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function api(method, route, body) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['content-type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(`${BASE_URL}${route}`, options);
  const text = await response.text();
  let payload = text;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    // Keep non-JSON responses as text for diagnostics.
  }
  return { status: response.status, body: payload };
}

async function waitForServer() {
  let lastError;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${BASE_URL}/api/state`);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(`Server did not start: ${lastError && lastError.message}; output: ${serverOutput}`);
}

async function waitFor(check, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}; server output: ${serverOutput}`);
}

async function getState() {
  const response = await api('GET', '/api/state');
  assertEqual(response.status, 200, 'GET /api/state status');
  return response.body;
}

function findProject(state, id) {
  const project = state.projects.find((entry) => entry.id === id);
  assert.ok(project, `Project ${id} missing from state`);
  return project;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  return JSON.parse(text);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function comboKey(payload) {
  return `${payload.host || 'local'}|${payload.runner || ''}|${payload.model || ''}`;
}

async function startFakeExecutor() {
  executorServer = http.createServer(async (req, res) => {
    try {
      const payload = await readJsonBody(req);
      if (req.method === 'POST' && req.url === '/cancel') {
        return sendJson(res, 200, { ok: true, cancelled: [] });
      }
      if (req.method !== 'POST' || req.url !== '/run') {
        return sendJson(res, 404, { error: 'not found' });
      }

      const key = comboKey(payload);
      const count = (active.get(key) || 0) + 1;
      active.set(key, count);
      if (count > 1) duplicates.push({ key, phase: payload.phase || '', at: Date.now() });
      attempts.push({
        key,
        phase: payload.phase || '',
        projectId: payload.projectId || '',
        at: Date.now()
      });

      try {
        if (payload.phase === 'implement') await delay(IMPLEMENT_HOLD_MS);
        if (payload.phase === 'seed' || payload.phase === 'analyze') {
          const loopDir = path.join(payload.cwd, '.looparr');
          fs.mkdirSync(loopDir, { recursive: true });
          fs.writeFileSync(path.join(loopDir, 'next_prompt.txt'), 'Implement the uniqueness task.\n');
        }
        const body = [
          `${JSON.stringify({ stream: 'out', text: 'unique combo success\n' })}\n`,
          `${JSON.stringify({ exit: 0 })}\n`
        ].join('');
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'content-length': Buffer.byteLength(body) });
        return res.end(body);
      } finally {
        const remaining = (active.get(key) || 1) - 1;
        if (remaining > 0) active.set(key, remaining);
        else active.delete(key);
      }
    } catch (error) {
      return sendJson(res, 500, { error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    executorServer.once('error', reject);
    executorServer.listen(0, '127.0.0.1', resolve);
  });
  process.env.LOOPARR_EXECUTOR_URL = `http://127.0.0.1:${executorServer.address().port}`;
}

function writePlan(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['unique one', 'unique two', 'unique three'].map((task) => `- [ ] ${task}`).join('\n');
  fs.writeFileSync(path.join(dir, 'plan.md'), `# Unique combos plan\n\n${lines}\n`);
}

async function createProject(name) {
  const dir = path.join(PROJECTS_ROOT, name);
  writePlan(dir);
  const created = await api('POST', '/api/projects', {
    name,
    path: dir,
    runner: 'opencode',
    host: 'local',
    model: FIXED_MODEL,
    seedModel: FIXED_MODEL,
    analyzeModel: FIXED_MODEL,
    implementModel: FIXED_MODEL,
    modelRotation: false,
    seedRotation: false,
    analyzeRotation: false,
    implementRotation: false,
    runnerRotation: false
  });
  assertEqual(created.status, 201, `create project ${name}`);
  return created.body.project;
}

async function waitForCompleted(project) {
  await waitFor(async () => {
    const state = await getState();
    const current = findProject(state, project.id);
    return current.progress?.completed === 3 ? current : null;
  }, `completion of ${project.name}`, 90000);
}

async function main() {
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(PROJECTS_ROOT, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({
    settings: {
      maxConcurrent: 3,
      mode: 'parallel',
      rateLimitPauseSeconds: 5,
      cooloffSeconds: 0,
      model: FIXED_MODEL,
      globalRunner: 'opencode',
      modelRotation: false,
      seedRotation: false,
      analyzeRotation: false,
      implementRotation: false,
      runnerRotation: false
    },
    projects: []
  }, null, 2));

  await startFakeExecutor();
  server = spawn(process.execPath, ['server.js'], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', (chunk) => { serverOutput += chunk.toString(); });
  server.stderr.on('data', (chunk) => { serverOutput += chunk.toString(); });

  try {
    await waitForServer();
    const first = await createProject('unique-first');
    const second = await createProject('unique-second');
    const expectedKey = `local|opencode|${FIXED_MODEL}`;

    const startedFirst = await api('POST', `/api/projects/${encodeURIComponent(first.id)}/start`);
    assertEqual(startedFirst.status, 200, 'start first project');
    await waitFor(
      () => attempts.find((attempt) => attempt.projectId === first.id && attempt.phase === 'implement'),
      'first project implement start',
      30000
    );

    const startedSecond = await api('POST', `/api/projects/${encodeURIComponent(second.id)}/start`);
    assertEqual(startedSecond.status, 200, 'start second project');
    await waitForCompleted(first);
    await waitForCompleted(second);

    assert.deepEqual(duplicates, [], `no concurrent duplicate combos; got ${JSON.stringify(duplicates)}`);
    assertEqual(active.size, 0, 'all combos released after completion');
    const implementAttempts = attempts.filter((attempt) => attempt.phase === 'implement');
    assert.ok(implementAttempts.length >= 2, `both projects ran implement; got ${implementAttempts.length}`);
    assert.ok(
      implementAttempts.every((attempt) => attempt.key === expectedKey),
      `implement attempts used the expected combo; got ${JSON.stringify(implementAttempts)}`
    );
    assert.ok(
      implementAttempts.some((attempt) => attempt.projectId === first.id)
      && implementAttempts.some((attempt) => attempt.projectId === second.id),
      'both projects used the same fixed combo'
    );

    console.log('unique combos smoke test passed');
  } finally {
    if (server) server.kill('SIGTERM');
    if (executorServer) {
      await new Promise((resolve) => executorServer.close(resolve));
    }
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
