'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const os = require('node:os');

// Temp dir, not the repo root: the container image runs as uid 1000 and /app is
// read-only for it, so the test has to run there too.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'looparr-rotation-'));
process.env.LOOPARR_ROTATION_STATE = path.join(DIR, 'state.json');

function freshStore() {
  delete require.cache[require.resolve('../src/rotation-store')];
  return require('../src/rotation-store');
}

const MODELS = ['model-a', 'model-b', 'model-c'];
let store = freshStore();

assert.equal(store.getCursor(MODELS), 0, 'a fresh cursor starts at 0');

store.setCursor(MODELS, 2);
assert.equal(store.getCursor(MODELS), 2, 'the cursor is readable after a set');

// Reloading the module is the closest analogue to an engine restart.
store = freshStore();
assert.equal(store.getCursor(MODELS), 2, 'the cursor survives a reload');
assert.equal(store.getCursor(['model-a', 'model-b', 'model-c']), 2, 'identical lists share one cursor');
assert.equal(store.getCursor(['model-b', 'model-c']), 0, 'a different list gets its own cursor');

store.markCooling('model-b', Date.now() + 60000);
let picked = store.pick(MODELS);
assert.equal(picked.id, 'model-c', 'a cooling model is skipped from the stored cursor');
assert.equal(picked.index, 2, 'the skipped index is reported');
assert.equal(picked.waitMs, 0, 'a ready candidate needs no wait');

store.markCooling('model-c', Date.now() + 30000);
store.markCooling('model-a', Date.now() + 60000);
picked = store.pick(MODELS);
assert.ok(picked.waitMs > 0, 'all-cooling returns the earliest wait instead of a throttled id');

store.markCooling('model-b', Date.now() - 1000);
store.markCooling('model-a', Date.now() - 1000);
store.markCooling('model-c', Date.now() - 1000);
picked = store.pick(MODELS);
assert.equal(picked.waitMs, 0, 'expired cooldowns are ignored');

store.setCursor(['x', 'y'], 1);
store.advance(['x', 'y'], 1);
assert.equal(store.getCursor(['x', 'y']), 0, 'advance wraps to the start');
store.advance(['only'], 0);
assert.equal(store.getCursor(['only']), 0, 'single-entry lists never move');

// Cooldowns are per execution host: a provider limit on one machine's account
// must not park the same model id behind a different account on another host.
store.reset();
store.markCooling('model-a', Date.now() + 60000, 'host-a');
assert.ok(store.readyAt('model-a', 'host-a') > 0, 'the host that hit the limit cools');
assert.equal(store.readyAt('model-a', 'host-b'), 0, 'another host keeps the model ready');
picked = store.pick(MODELS, { host: 'host-b' });
assert.equal(picked.id, 'model-a', 'the host-scoped pick skips only that host\'s cooldowns');
const hostSnapshot = store.snapshot();
assert.ok(hostSnapshot.hosts['host-a']['model-a'] > Date.now(), 'the snapshot groups cooldowns by host');
assert.equal(hostSnapshot.hosts['host-b'], undefined, 'a ready host has no cooldown bucket');
assert.equal(hostSnapshot.cooling['model-a'], undefined, 'host-scoped cooldowns do not leak into the global map');

// A pre-scoping cooldown (no host) still gates every host until startup adopts
// it into the machine that earned it.
store.reset();
store.markCooling('model-b', Date.now() + 60000);
assert.ok(store.readyAt('model-b', 'host-a') > 0, 'legacy cooldowns apply to every host');
assert.ok(store.readyAt('model-b', 'host-b') > 0, 'legacy cooldowns apply to every host');
assert.equal(store.adoptLegacyCooldowns('local'), 1, 'startup adopts legacy cooldowns once');
assert.ok(store.readyAt('model-b', 'local') > 0, 'the adopted cooldown keeps its expiry on the local host');
assert.equal(store.readyAt('model-b', 'smolpp-ai'), 0, 'the adopted cooldown stops blocking other hosts');
assert.equal(store.adoptLegacyCooldowns('local'), 0, 'adoption is idempotent');

// Model cursors are per host too: freeing a host must continue that host's
// own list instead of jumping to another machine's position.
store.reset();
assert.equal(store.getCursorFor(MODELS, 'host-a'), 0, 'a fresh per-host cursor starts at 0');
store.setCursorFor(MODELS, 'host-a', 1);
store = freshStore();
assert.equal(store.getCursorFor(MODELS, 'host-a'), 1, 'a per-host cursor survives a reload');
assert.equal(store.getCursorFor(MODELS, 'host-b'), 0, 'another host keeps its own cursor');
picked = store.pick(MODELS, { host: 'host-a' });
assert.equal(picked.id, 'model-b', 'a host-scoped pick starts at that host cursor');
assert.equal(store.getCursorFor(MODELS, 'host-a'), 2, 'a ready host-scoped pick advances that host cursor');
picked = store.pick(MODELS, { host: 'host-b' });
assert.equal(picked.id, 'model-a', 'a second host starts independently');
assert.equal(store.getCursorFor(MODELS, 'host-b'), 1, 'the second host advances independently');
store.advanceFor(['x', 'y'], 'host-a', 1);
assert.equal(store.getCursorFor(['x', 'y'], 'host-a'), 0, 'per-host advance wraps');

fs.rmSync(DIR, { recursive: true, force: true });
console.log('rotation store: cursors persist, cooling is skipped, expiry honoured.');
