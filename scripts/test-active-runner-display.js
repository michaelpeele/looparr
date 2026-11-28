'use strict';

// Regression: the home and drawer cards showed `opencode` after the Kilo CLI
// ran, because a container restart wiped the in-memory runtime and the cards
// fell back to the configured runner. The executed runner/model/host is now
// persisted in last-run-store, hydrated into the runtime, published as
// `activeRunner`/`lastRunner`, and rendered through one shared display path.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'looparr-active-runner-'));
const STATE_PATH = path.join(TMP, 'last-run-state.json');
const CONFIG_PATH = path.join(TMP, 'config.json');

process.env.LOOPARR_LAST_RUN_STATE = STATE_PATH;
process.env.CONFIG_PATH = CONFIG_PATH;
process.env.HOSTNAME = 'test-host';
delete process.env.LOOPARR_ALLOW_RESUME_INTENT;

function freshStore() {
  delete require.cache[require.resolve('../src/last-run-store')];
  return require('../src/last-run-store');
}

// --- last-run-store: record, reload (restart analogue), foreign/stale safety.
let store = freshStore();
assert.equal(store.get('p1'), null, 'unknown project has no last run');

store.record('p1', { runner: 'kilo', model: 'kilo/baidu/ernie-5.5-flash-preview:free', host: 'local' });
let entry = store.get('p1');
assert.equal(entry.runner, 'kilo', 'runner recorded');
assert.equal(entry.model, 'kilo/baidu/ernie-5.5-flash-preview:free', 'model recorded');
assert.ok(entry.at > 0, 'timestamp recorded');

store = freshStore();
entry = store.get('p1');
assert.equal(entry.runner, 'kilo', 'runner survives a module reload (restart)');

store.record('p2', { runner: '', model: 'x' });
assert.equal(store.get('p2'), null, 'a record without a runner is ignored');

store.clear('p1');
assert.equal(store.get('p1'), null, 'clear removes the entry');

// The state file is valid JSON and never left a temp file behind.
assert.ok(fs.existsSync(STATE_PATH), 'state file written');
assert.ok(!fs.existsSync(`${STATE_PATH}.tmp`), 'no leftover temp file');
JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));

// --- engine hydration: ensureRuntime restores the last executed runner.
const project = { id: 'p1', name: 'P1', path: TMP, runner: 'opencode' };
fs.writeFileSync(CONFIG_PATH, `${JSON.stringify({ settings: {}, projects: [project] })}\n`, 'utf8');

function freshEngine() {
  delete require.cache[require.resolve('../src/engine')];
  return require('../src/engine');
}

store = freshStore();
store.record('p1', { runner: 'kilo', model: 'kilo/baidu/ernie-5.5-flash-preview:free', host: 'local' });
const engine2 = freshEngine();
const rt = engine2.ensureRuntime(project);
assert.equal(rt.activeRunner, 'kilo', 'ensureRuntime hydrates the last executed runner');
assert.equal(rt.activeModel, 'kilo/baidu/ernie-5.5-flash-preview:free', 'hydrates a valid model for that runner');

// A foreign model id (claimed by another runner) is dropped on hydration.
store.record('p1', { runner: 'kilo', model: 'opencode/tidepool-alpha-free', host: '' });
const engine3 = freshEngine();
const rt3 = engine3.ensureRuntime(project);
assert.equal(rt3.activeRunner, 'kilo', 'runner still hydrates');
assert.equal(rt3.activeModel, '', 'foreign model id is not shown for the runner');

// A stale/unknown runner id is ignored entirely.
store.record('p1', { runner: 'nope', model: '', host: '' });
const engine4 = freshEngine();
const rt4 = engine4.ensureRuntime(project);
assert.equal(rt4.activeRunner, '', 'unknown runner id is ignored on hydration');

// getState publishes the hydrated runner as activeRunner and lastRunner.
store.record('p1', { runner: 'kilo', model: 'kilo/baidu/ernie-5.5-flash-preview:free', host: 'local' });
const engine5 = freshEngine();
const state = engine5.getState();
const pub = state.projects.find((p) => p.id === 'p1');
assert.ok(pub, 'project present in state');
assert.equal(pub.activeRunner, 'kilo', 'getState publishes activeRunner');
assert.equal(pub.lastRunner, 'kilo', 'getState publishes lastRunner');

// --- widget: same precedence (active, then last, then configured).
const widget = require('../src/widget-payload');
assert.equal(
  widget.runnerModelText({ activeRunner: 'kilo', lastRunner: 'kilo', runner: 'opencode', activeModel: 'kilo/baidu/ernie-5.5-flash-preview:free' }),
  'kilo · kilo/baidu/ernie-5.5-flash-preview:free',
  'widget prefers the active runner'
);
assert.equal(
  widget.runnerModelText({ activeRunner: '', lastRunner: 'kilo', runner: 'opencode', effectiveModel: 'kilo/baidu/ernie-5.5-flash-preview:free' }),
  'kilo · kilo/baidu/ernie-5.5-flash-preview:free',
  'widget falls back to the persisted last runner'
);
assert.equal(
  widget.runnerModelText({ activeRunner: '', lastRunner: '', runner: 'opencode', effectiveModel: 'opencode/tidepool-alpha-free' }),
  'opencode · opencode/tidepool-alpha-free',
  'widget falls back to the configured runner when nothing ran'
);

// --- app.js: one shared display path used by both cards.
const APP = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
assert.ok(APP.includes('function cardRunner(project)'), 'cardRunner helper exists');
assert.ok(APP.includes('function cardModelText(project)'), 'cardModelText helper exists');
assert.ok(
  /project\.activeRunner \|\| project\.lastRunner \|\| project\.runner/.test(APP),
  'cardRunner prefers activeRunner, then lastRunner, then configured runner'
);
// Home card uses the shared helper.
assert.ok(
  /const modelLine = card\.querySelector\('\.card-model'\);\s*if \(modelLine\) \{\s*modelLine\.textContent = cardModelText\(project\);/.test(APP),
  'home card renders through cardModelText'
);
// Drawer card uses the shared helper too.
assert.ok(
  /const cardText = cardModelText\(project\);\s*dom\.drawerCardModel\.textContent = cardText \|\| defaultModel;/.test(APP),
  'drawer card renders through cardModelText'
);

console.log('active runner display: store, hydration, state, widget, and shared card path verified.');