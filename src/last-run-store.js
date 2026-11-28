'use strict';

const fs = require('fs');
const path = require('path');

// Durable record of the runner/model/host that actually executed the most
// recent step, keyed by project id. A container restart wipes the in-memory
// runtime map, so without this the home and drawer cards fall back to the
// configured runner (default `opencode`) even when Kilo ran. Reads and writes
// must never throw into a run; writes use temp-file plus rename.
const STATE_PATH = process.env.LOOPARR_LAST_RUN_STATE
  || path.join(path.dirname(process.env.CONFIG_PATH || path.join(__dirname, '..', 'config.json')), 'last-run-state.json');

let state = null;

function emptyState() {
  return { version: 1, projects: {} };
}

function load() {
  if (state) return state;
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    const projects = raw && typeof raw.projects === 'object' && raw.projects ? { ...raw.projects } : {};
    state = { version: 1, projects };
  } catch {
    state = emptyState();
  }
  return state;
}

function save() {
  if (!state) return;
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const temp = `${STATE_PATH}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(state)}\n`, 'utf8');
    fs.renameSync(temp, STATE_PATH);
  } catch {
    // Last-run display state must never break a run.
  }
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const runner = typeof entry.runner === 'string' ? entry.runner.trim() : '';
  if (!runner) return null;
  return {
    runner,
    model: typeof entry.model === 'string' ? entry.model.trim() : '',
    host: typeof entry.host === 'string' ? entry.host.trim() : '',
    at: Number(entry.at) || 0
  };
}

function get(projectId) {
  if (!projectId) return null;
  const current = load();
  return normalizeEntry(current.projects[String(projectId)]);
}

function record(projectId, { runner, model, host } = {}) {
  if (!projectId) return;
  const entry = normalizeEntry({ runner, model, host, at: Date.now() });
  if (!entry) return;
  const current = load();
  current.projects[String(projectId)] = entry;
  save();
}

function clear(projectId) {
  if (!projectId) return;
  const current = load();
  if (current.projects[String(projectId)]) {
    delete current.projects[String(projectId)];
    save();
  }
}

function reset() {
  state = emptyState();
  save();
}

// Preload once at startup so the first ensureRuntime() hydration is a pure
// in-memory read and cannot perturb project watcher/timer ordering.
load();

module.exports = {
  STATE_PATH,
  load,
  save,
  get,
  record,
  clear,
  reset
};