'use strict';

const fs = require('fs');
const path = require('path');

// Persisted rotation state: one cursor per candidate list (keyed by its content,
// so projects that inherit the global list share the global rotation), plus a
// cooldown map so a throttled model or runner is skipped until it is ready.
const STATE_PATH = process.env.LOOPARR_ROTATION_STATE
  || path.join(path.dirname(process.env.CONFIG_PATH || path.join(__dirname, '..', 'config.json')), 'rotation-state.json');

// Cooldowns are scoped per execution host: a provider limit earned by the
// account on one machine says nothing about the account behind the VPN on
// another. A key without a host is a pre-scoping (global) cooldown and still
// gates every host until it expires.
const SCOPE_SEP = '\u0000';

let state = null;

function emptyState() {
  return { version: 1, cursors: {}, cooldowns: {} };
}

function load() {
  if (state) return state;
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    state = {
      version: 1,
      cursors: raw && typeof raw.cursors === 'object' && raw.cursors ? { ...raw.cursors } : {},
      cooldowns: raw && typeof raw.cooldowns === 'object' && raw.cooldowns ? { ...raw.cooldowns } : {}
    };
  } catch {
    state = emptyState();
  }
  prune();
  return state;
}

function prune() {
  const now = Date.now();
  for (const [id, until] of Object.entries(state.cooldowns)) {
    if (!(Number(until) > now)) delete state.cooldowns[id];
  }
}

function save() {
  if (!state) return;
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const temp = `${STATE_PATH}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(state)}\n`, 'utf8');
    fs.renameSync(temp, STATE_PATH);
  } catch {
    // Rotation state must never break a run.
  }
}

function cursorKey(list) {
  return list.join('\u0000');
}

function perHostCursorKey(list, host) {
  const name = typeof host === 'string' ? host.trim() : '';
  return name ? `${name}${SCOPE_SEP}${cursorKey(list)}` : cursorKey(list);
}

function getCursor(list) {
  const current = load();
  const value = Number(current.cursors[cursorKey(list)]);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function getCursorFor(list, host = '') {
  const current = load();
  const value = Number(current.cursors[perHostCursorKey(list, host)]);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function setCursor(list, index) {
  if (!Array.isArray(list) || !list.length) return;
  const current = load();
  const normalized = ((Number(index) || 0) % list.length + list.length) % list.length;
  current.cursors[cursorKey(list)] = normalized;
  save();
}

function setCursorFor(list, host, index) {
  if (!Array.isArray(list) || !list.length) return;
  const current = load();
  const normalized = ((Number(index) || 0) % list.length + list.length) % list.length;
  current.cursors[perHostCursorKey(list, host)] = normalized;
  save();
}

function advance(list, servedIndex) {
  if (!Array.isArray(list) || list.length < 2) return;
  setCursor(list, (Number(servedIndex) || 0) + 1);
}

function advanceFor(list, host, servedIndex) {
  if (!Array.isArray(list) || list.length < 2) return;
  setCursorFor(list, host, (Number(servedIndex) || 0) + 1);
}

function scopedKey(id, host = '') {
  const name = typeof host === 'string' ? host.trim() : '';
  return name ? `${name}${SCOPE_SEP}${id}` : String(id);
}

function markCooling(id, untilMs, host = '') {
  if (!id) return;
  const current = load();
  current.cooldowns[scopedKey(id, host)] = Number(untilMs) || Date.now();
  save();
}

function readyAt(id, host = '') {
  const current = load();
  const scoped = Number(current.cooldowns[scopedKey(id, host)] || 0);
  const global = Number(current.cooldowns[String(id)] || 0);
  const until = Math.max(scoped, global);
  return until > Date.now() ? until : 0;
}

function isReady(id, host = '') {
  return readyAt(id, host) === 0;
}

// Walk the list from the stored cursor and return the first entry whose
// cooldown has expired on this host. When everything is cooling, report the
// earliest readyAt instead of handing back a throttled candidate.
// Optional skipActive: a Set of model ids to skip (e.g., already active for this host+runner).
function pick(list, { skipCooling = true, host = '', skipActive } = {}) {
  if (!Array.isArray(list) || !list.length) return { id: '', index: -1, waitMs: 0 };
  const scopedHost = typeof host === 'string' ? host.trim() : '';
  const start = scopedHost ? getCursorFor(list, scopedHost) : getCursor(list);
  const now = Date.now();
  let earliest = Infinity;
  for (let offset = 0; offset < list.length; offset += 1) {
    const index = (start + offset) % list.length;
    const id = list[index];
    if (skipActive && skipActive.has(id)) continue;
    const ready = skipCooling ? readyAt(id, scopedHost) : 0;
    if (!ready) {
      if (scopedHost && list.length > 1) setCursorFor(list, scopedHost, index + 1);
      return { id, index, waitMs: 0 };
    }
    if (ready < earliest) earliest = ready;
  }
  return { id: list[start], index: start, waitMs: earliest === Infinity ? 0 : earliest - now };
}

// Read-only view of the active cooldowns for the dashboard: model/subject id to
// the epoch ms it becomes usable again. Expired entries are pruned first.
// Cooldowns written before host scoping have no machine yet. Adopt them into
// the local host (where every step ran back then) so they stop blocking the
// other machines; expired entries are simply dropped.
function adoptLegacyCooldowns(host) {
  const name = typeof host === 'string' ? host.trim() : '';
  if (!name) return 0;
  const current = load();
  let moved = 0;
  let changed = false;
  const now = Date.now();
  for (const key of Object.keys(current.cooldowns)) {
    if (key.includes(SCOPE_SEP)) continue;
    const value = Number(current.cooldowns[key]) || 0;
    delete current.cooldowns[key];
    changed = true;
    if (!(value > now)) continue;
    const scoped = scopedKey(key, name);
    current.cooldowns[scoped] = Math.max(Number(current.cooldowns[scoped]) || 0, value);
    moved += 1;
  }
  if (changed) save();
  return moved;
}

// `cooling` keeps the legacy unscoped view; `hosts` groups host-scoped
// cooldowns by execution host. Keeping them separate is what lets the runner
// card show a model as limited on one machine and ready on another.
function snapshot() {
  const current = load();
  prune();
  const now = Date.now();
  const cooling = {};
  const hosts = {};
  for (const [key, until] of Object.entries(current.cooldowns)) {
    const value = Number(until);
    if (!(value > now)) continue;
    const sep = key.indexOf(SCOPE_SEP);
    if (sep < 0) {
      cooling[key] = value;
      continue;
    }
    const host = key.slice(0, sep);
    const id = key.slice(sep + 1);
    if (!hosts[host]) hosts[host] = {};
    hosts[host][id] = value;
  }
  return { cooling, hosts };
}

function reset() {
  state = emptyState();
  save();
}

module.exports = {
  STATE_PATH,
  load,
  save,
  cursorKey,
  perHostCursorKey,
  scopedKey,
  adoptLegacyCooldowns,
  getCursor,
  getCursorFor,
  setCursor,
  setCursorFor,
  advance,
  advanceFor,
  markCooling,
  readyAt,
  isReady,
  pick,
  snapshot,
  reset
};
