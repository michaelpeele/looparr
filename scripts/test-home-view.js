'use strict';

// The Home dashboard is the default landing page: an all-host overview that
// always renders every configured host with its health, five usage bars, and
// either its active work or an Idle / Rate Limited / Error placeholder, plus the
// shared Projects build queue. Static source assertions plus a behavioral render
// in the style of test-release-control.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const APP = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
const HTML = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
const CSS = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
const EXECUTOR = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'host-executor.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(REPO_ROOT, 'server.js'), 'utf8');

// Pull a real browser function out of app.js by brace matching so the render
// can be exercised without a DOM, the same way test-release-control.js does.
function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `missing function: ${signature}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = braceStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unbalanced function body: ${signature}`);
}

const TEST_STATUS = {
  idle: ['Idle', 'idle'], seed: ['Seed', 'seed'], planQuestions: ['Plan Questions', 'plan-questions'],
  planWrite: ['Plan Write', 'plan-write'], waitingAnswer: ['Waiting for Answer', 'waiting-answer'],
  waitingConfirm: ['Plan ready for review', 'waiting-confirm'], analyze: ['Analyze', 'analyze'],
  implement: ['Implement', 'implement'], paused: ['Paused', 'paused'],
  rateLimited: ['Rate Limited', 'rate-limited'], done: ['Done', 'done'], error: ['Error', 'error'],
  setup: ['Setup Needed', 'setup']
};
const TEST_WORK_META = {
  working: { label: 'Working', cls: 'state-working' },
  idle: { label: 'Idle', cls: 'state-idle' },
  rateLimited: { label: 'Rate Limited', cls: 'state-rate-limited' },
  error: { label: 'Error', cls: 'state-error' }
};
const TEST_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

// Build a renderHome bound to the real helpers, a fake dom, and call hooks.
function makeRenderHome(appState, dom, hooks) {
  const source = [
    extractFunction(APP, 'function esc(value)'),
    extractFunction(APP, 'function hostByName(name)'),
    extractFunction(APP, 'function hostLabelFor(name)'),
    extractFunction(APP, 'function statusInfo(project)'),
    extractFunction(APP, 'function usageBar(label, value)'),
    extractFunction(APP, 'function formatRemaining(ms)'),
    extractFunction(APP, 'function renderHome(state)')
  ].join('\n');
  const factory = new Function(
    'app', 'dom', 'STATUS', 'WORK_STATE_META', 'ESC', 'isPlanSetup',
    'bindTaskToggle', 'syncAllTaskExpansion', 'renderHomeBuilds',
    `${source}\nreturn renderHome;`
  );
  return factory(
    appState, dom, TEST_STATUS, TEST_WORK_META, TEST_ESC,
    () => false,
    (button) => { hooks.bind.push(button); },
    () => { hooks.sync += 1; },
    () => { hooks.builds += 1; }
  );
}

function makeDom(buttons) {
  return {
    homeCombos: { innerHTML: '', querySelectorAll: () => buttons },
    homeCombosStatus: { textContent: '' }
  };
}

function countBars(html) {
  return (html.match(/class="usage-bar(?: unknown)?"/g) || []).length;
}

function testAllHostRendering() {
  // Four hosts cover every health state (ok/down/unknown) and every work state
  // (working/idle/rate-limited/error) in one render.
  const hooks = { bind: [], sync: 0, builds: 0 };
  const dom = makeDom([{ dataset: {} }, { dataset: {} }]);
  const renderHome = makeRenderHome({
    hostDefault: 'local',
    hosts: [
      { name: 'local', label: 'Local', health: { ok: true, temp: 42, cpu: 35, mem: 60, swap: 0, drive: 71 } },
      { name: 'pi', label: 'Pi Docker', health: { ok: false, detail: 'mount missing' } },
      { name: 'relay', label: 'Relay', health: { ok: null, detail: 'Host executor is not configured' } },
      { name: 'gpu', label: 'GPU Box', health: { ok: true, temp: 55, cpu: 10, mem: 20, swap: 5, drive: 40 } }
    ]
  }, dom, hooks);
  renderHome({
    rotation: { cooling: {}, hosts: { relay: { 'model-c': Date.now() + 120000 } } },
    projects: [
      { id: 'p1', name: 'one', active: true, status: 'running', activeModel: 'model-a', activeHost: 'local', currentTask: 'Build the widget' },
      { id: 'p2', name: 'two', active: false, status: 'idle', activeModel: 'model-b', effectiveHost: 'pi', currentTask: 'HIDDEN idle task' },
      { id: 'p3', name: 'three', status: 'rateLimited', activeModel: 'model-c', activeHost: 'relay', currentTask: 'HIDDEN rate task' },
      { id: 'p4', name: 'four', status: 'error', error: 'boom <script>alert(1)</script>', activeHost: 'gpu', currentTask: 'HIDDEN error task' }
    ]
  });
  const html = dom.homeCombos.innerHTML;
  assert.equal((html.match(/home-host-group/g) || []).length, 4, 'every configured host renders a group');
  assert.equal(countBars(html), 20, 'five usage bars per host');
  assert.ok(html.includes('host-ok'), 'healthy host is ok');
  assert.ok(html.includes('host-down'), 'down host is down');
  assert.ok(html.includes('host-unknown'), 'relay-unavailable host is unknown, not down');
  assert.ok(html.includes('state-working'), 'working host badge');
  assert.ok(html.includes('state-idle'), 'idle host badge');
  assert.ok(html.includes('state-rate-limited'), 'rate-limited host badge');
  assert.ok(html.includes('state-error'), 'error host badge');
  assert.ok(html.includes('Build the widget'), 'active task row shows its task');
  assert.ok(!html.includes('HIDDEN idle task'), 'idle task row stays hidden');
  assert.ok(!html.includes('HIDDEN rate task'), 'rate-limited task row stays hidden');
  assert.ok(!html.includes('HIDDEN error task'), 'error task row stays hidden');
  assert.ok(html.includes('no active work'), 'idle placeholder reads no active work');
  assert.ok(html.includes('Rate Limited'), 'rate-limited placeholder present');
  assert.ok(html.includes('retry in'), 'rate-limited placeholder shows a cooldown detail');
  assert.ok(html.includes('boom &lt;script&gt;alert(1)&lt;/script&gt;'), 'error text is escaped');
  assert.ok(!html.includes('<script>alert(1)</script>'), 'raw error markup is never injected');
  assert.ok(dom.homeCombosStatus.textContent.includes('4 hosts · 1 active'), 'status describes all hosts and active work');
  assert.ok(hooks.bind.length >= 1, 'task toggles bound for real rows');
  assert.ok(hooks.sync >= 1, 'task expansion synced after render');
  assert.ok(hooks.builds >= 1, 'build panel re-rendered');

  // Before /api/hosts arrives the panel falls back to one local row.
  const domB = makeDom([]);
  const renderB = makeRenderHome({ hostDefault: 'local', hosts: [] }, domB, { bind: [], sync: 0, builds: 0 });
  renderB({ rotation: {}, projects: [] });
  const htmlB = domB.homeCombos.innerHTML;
  assert.equal((htmlB.match(/home-host-group/g) || []).length, 1, 'one local fallback group');
  assert.ok(htmlB.includes('host-unknown'), 'fallback host health is unknown');
  assert.ok(htmlB.includes('state-idle'), 'fallback host is idle');
  assert.equal(countBars(htmlB), 5, 'fallback host still shows five bars');
  assert.ok(domB.homeCombosStatus.textContent.includes('1 hosts · 0 active'), 'fallback status text');

  // Awaiting-slot work stays hidden while a real running row keeps its toggle.
  const domC = makeDom([{ dataset: {} }]);
  const renderC = makeRenderHome({
    hostDefault: 'local',
    hosts: [{ name: 'local', label: 'Local', health: { ok: true, temp: 1, cpu: 2, mem: 3, swap: 4, drive: 5 } }]
  }, domC, { bind: [], sync: 0, builds: 0 });
  renderC({
    rotation: { cooling: {}, hosts: {} },
    projects: [
      { id: 'a1', name: 'await', active: true, status: 'running', awaitingSlot: true, activeModel: 'm', activeHost: 'local', currentTask: 'HIDDEN awaiting task' },
      { id: 'a2', name: 'run', active: true, status: 'running', activeModel: 'm2', activeHost: 'local', currentTask: 'Visible running task' }
    ]
  });
  const htmlC = domC.homeCombos.innerHTML;
  assert.ok(!htmlC.includes('HIDDEN awaiting task'), 'awaiting-slot task row stays hidden');
  assert.ok(htmlC.includes('Visible running task'), 'real running task row shows');
  assert.ok(domC.homeCombosStatus.textContent.includes('1 hosts · 1 active'), 'awaiting-slot project is not counted active');
}

// House icon is the FIRST sidebar button and is the active default.
const navMatch = HTML.match(/<nav[^>]*id="sidebar-nav"[^>]*>([\s\S]*?)<\/nav>/);
assert.ok(navMatch, 'sidebar nav exists');
const firstButton = navMatch[1].match(/<button[^>]*>/);
assert.ok(firstButton, 'sidebar has a first button');
assert.ok(firstButton[0].includes('data-view="home"'), 'home is the first sidebar button');
assert.ok(firstButton[0].includes('title="Home"'), 'home button is titled Home');
assert.ok(firstButton[0].includes('aria-label="Home"'), 'home button is labelled Home');
assert.ok(/\bactive\b/.test(firstButton[0]), 'home button carries the active class');
assert.ok(firstButton[0].includes('aria-current="page"'), 'home button is the current page');
assert.ok(firstButton[0].includes('side-icon-link'), 'home button uses the icon-link style');
const firstButtonBlock = navMatch[1].match(/<button[^>]*data-view="home"[\s\S]*?<\/button>/);
assert.ok(firstButtonBlock && firstButtonBlock[0].includes('<svg'), 'home button renders an svg house icon');
assert.ok(firstButtonBlock[0].includes('M3 11.5 12 4l9 7.5'), 'home icon is a house');

// The projects button is no longer the default active one.
const projectsButton = HTML.match(/<button[^>]*data-view="projects"[^>]*>/);
assert.ok(projectsButton, 'projects button still exists');
assert.ok(!/\bactive\b/.test(projectsButton[0]), 'projects button is not active by default');
assert.ok(!projectsButton[0].includes('aria-current="page"'), 'projects button is not the current page');

// Home view containers exist before the projects view.
const homeViewIndex = HTML.indexOf('data-view="home"');
const projectsViewIndex = HTML.indexOf('class="view" data-view="projects"');
assert.ok(homeViewIndex >= 0 && projectsViewIndex >= 0, 'home and projects views exist');
assert.ok(homeViewIndex < projectsViewIndex, 'home view comes before the projects view');
for (const id of [
  'home-combos',
  'home-combos-status',
  'home-builds-status',
  'home-builds-tabs',
  'home-builds-active',
  'home-builds-history',
  'home-builds-hide-all',
  'home-builds-list'
]) {
  assert.ok(HTML.includes(`id="${id}"`), `home view has the ${id} container`);
}
assert.ok(HTML.includes('>Host Status</h2>'), 'home combos panel is titled Host Status');
assert.ok(!HTML.includes('id="home-hosts"'), 'bottom host status strip is removed');
assert.ok(!HTML.includes('id="home-usage-panel"'), 'hidden home usage panel is removed');
assert.ok(!HTML.includes('id="home-usage"'), 'home usage container is removed');
assert.ok(HTML.includes('data-build-view="active"'), 'project build tabs expose the active view');
assert.ok(HTML.includes('data-build-view="history"'), 'project build tabs expose the history view');
assert.ok(HTML.includes('data-build-hide-all'), 'project build hide-all control is available');

// app.js wires the home view, render function, and default landing.
assert.ok(APP.includes("'home', 'projects', 'settings', 'add'"), 'VIEWS lists home first');
assert.ok(APP.includes('function renderHome(state)'), 'app.js defines renderHome');
assert.ok(APP.includes("showView('home')"), 'app.js defaults to the home view');
assert.ok(APP.includes("homeCombos: $('home-combos')"), 'app.js binds the combos container');
assert.ok(!APP.includes('homeUsage:'), 'app.js no longer binds the stale usage container');
assert.ok(!APP.includes('homeUsageStatus:'), 'app.js no longer binds the stale usage status');
assert.ok(APP.includes("homeBuildsTabs: $('home-builds-tabs')"), 'app.js binds the home build tabs');
assert.ok(APP.includes("homeBuildsActive: $('home-builds-active')"), 'app.js binds the home active tab');
assert.ok(APP.includes("homeBuildsHistory: $('home-builds-history')"), 'app.js binds the home history tab');
assert.ok(APP.includes("homeBuildsHideAll: $('home-builds-hide-all')"), 'app.js binds the home hide-all control');
assert.ok(APP.includes("homeBuildsList: $('home-builds-list')"), 'app.js binds the home build queue');
assert.ok(APP.includes("homeBuildsStatus: $('home-builds-status')"), 'app.js binds the home build status');
assert.ok(!APP.includes("homeHosts: $('home-hosts')"), 'app.js no longer binds the bottom host strip');
assert.ok(APP.includes('function usageBar(label, value)'), 'app.js renders usage bars');
assert.ok(APP.includes('app.builds = payload'), 'home reuses the build payload without a new poller');
assert.ok(APP.includes('renderHome(app.state || {})'), 'refreshHosts refreshes the home view');
assert.ok(APP.includes('renderHome(state)'), 'applyState refreshes the home view');
assert.ok(APP.includes('project.currentTask'), 'combos show the current task');

// Host Status enumerates EVERY configured host and always renders a group,
// even with no active work. Idle, awaiting-slot, rate-limited, and cooling
// projects stay hidden as rows; the host itself is still shown.
assert.ok(APP.includes('const configuredHosts = (app.hosts && app.hosts.length)'), 'home enumerates app.hosts');
assert.ok(APP.includes('? app.hosts'), 'home prefers the configured host list');
assert.ok(APP.includes("app.hostDefault || 'local'"), 'home falls back to a local row before the payload arrives');
assert.ok(APP.includes("project.active === true || project.status === 'running'"), 'home lists active projects');
assert.ok(APP.includes("project.status === 'running'"), 'home still accepts legacy running projects');
assert.ok(APP.includes('project.awaitingSlot !== true'), 'home excludes awaiting-slot projects');
assert.ok(APP.includes("project.status !== 'rateLimited'"), 'home excludes rate-limited projects');
assert.ok(APP.includes('project.activeModel'), 'home requires an attached active model');
assert.ok(APP.includes('rotation.cooling || {}'), 'home reads global cooling state');
assert.ok(APP.includes('rotation.hosts || {}'), 'home reads per-host cooling state');
assert.ok(APP.includes('modelCooling(project.activeModel'), 'home filters cooled models');
assert.ok(APP.includes('> Date.now()'), 'cooling filter checks the live clock');
assert.ok(!APP.includes('No active models. Running work appears here.'), 'active-only empty state is gone');

// Health (ok/down/unknown) and work state (working/idle/rateLimited/error) are
// distinct. A healthy host whose executor relay is unavailable stays unknown.
assert.ok(APP.includes("const healthState = health.ok === true ? 'ok' : health.ok === false ? 'down' : 'unknown'"), 'health is ok, down, or unknown');
assert.ok(APP.includes('health.detail'), 'health detail is surfaced in the title');
assert.ok(APP.includes('const WORK_STATE_META'), 'work-state badge metadata exists');
assert.ok(APP.includes("working: { label: 'Working', cls: 'state-working' }"), 'working work state');
assert.ok(APP.includes("idle: { label: 'Idle', cls: 'state-idle' }"), 'idle work state');
assert.ok(APP.includes("rateLimited: { label: 'Rate Limited', cls: 'state-rate-limited' }"), 'rate-limited work state');
assert.ok(APP.includes("error: { label: 'Error', cls: 'state-error' }"), 'error work state');
assert.ok(APP.includes('home-host-state ${workMeta.cls}'), 'host renders one work-state badge beside its name');
assert.ok(APP.includes('home-host-name host-${healthState}'), 'host name carries its health color class');
assert.ok(APP.includes('home-combo home-combo-empty'), 'empty hosts render one aligned placeholder row');
assert.ok(APP.includes('no active work'), 'idle placeholder reads no active work');
assert.ok(APP.includes('Rate Limited'), 'rate-limited placeholder label');
assert.ok(APP.includes('retry in'), 'rate-limited placeholder shows a cooldown detail');
assert.ok(APP.includes('esc(placeholderDetail)'), 'placeholder detail is escaped');
assert.ok(APP.includes('${hostOrder.length} hosts · ${activeCount} active'), 'status describes all hosts and active work');
testAllHostRendering();

// Projects are grouped by host and each row shows model/phase/task in fixed
// columns. Phase uses the project-page status badge classes; task text clamps
// with the same expand arrow as project cards.
assert.ok(APP.includes('home-host-group'), 'home groups rows by host');
assert.ok(APP.includes('home-host-bars'), 'each host block renders its usage bars');
assert.ok(APP.includes('home-combo-model'), 'rows show the model in use');
assert.ok(APP.includes('home-combo-phase'), 'rows show the phase');
assert.ok(APP.includes('statusInfo(project)'), 'phase reuses project status colors');
assert.ok(APP.includes('badge ${phaseInfo.cls} home-combo-phase'), 'phase renders as a colored badge');
assert.ok(APP.includes('task-detail-wrap home-combo-task'), 'task uses the shared expand wrapper');
assert.ok(APP.includes('task-detail-text task-detail-clamped'), 'task text starts clamped');
assert.ok(APP.includes('task-expand-toggle'), 'task has an expand arrow');
assert.ok(APP.includes('bindTaskToggle(button)'), 'task arrows are bound');
assert.ok(APP.includes('syncAllTaskExpansion()'), 'task expansion is synced');

// Host Status shows all requested server stats in each host header.
assert.ok(APP.includes("usageBar('temp', health.temp)"), 'host header shows temp');
assert.ok(APP.includes("usageBar('cpu', health.cpu)"), 'host header shows cpu');
assert.ok(APP.includes("usageBar('mem', health.mem)"), 'host header shows mem');
assert.ok(APP.includes("usageBar('swap', health.swap)"), 'host header shows swap');
assert.ok(APP.includes("usageBar('drive', health.drive)"), 'host header shows drive');

// Home and Projects share one build view/hide state and one card markup.
assert.ok(APP.includes('renderBuilds(app.builds || {})'), 'home reuses the build renderer');
assert.ok(APP.includes('[dom.buildsList, dom.homeBuildsList].filter(Boolean)'), 'build rows render in both lists');
assert.ok(APP.includes('[dom.buildsStatus, dom.homeBuildsStatus].filter(Boolean)'), 'build status renders in both panels');
assert.ok(APP.includes('[dom.buildsActive, dom.buildsHistory]'), 'project build tabs share state');
assert.ok(APP.includes('[dom.homeBuildsActive, dom.homeBuildsHistory]'), 'home build tabs share state');
assert.ok(APP.includes('[dom.buildsHideAll, dom.homeBuildsHideAll]'), 'hide-all is shared');
assert.ok(APP.includes('[dom.buildsTabs, dom.homeBuildsTabs]'), 'both tab groups are bound');
assert.ok(APP.includes("tabs.querySelectorAll('[data-build-view]')"), 'tabs bind through data-build-view');

// Usage-bar styles exist and degrade for unknown values.
assert.ok(CSS.includes('.usage-bar {'), 'styles.css defines the usage bar');
assert.ok(CSS.includes('.usage-bar.unknown'), 'styles.css styles the unknown state');
assert.ok(!CSS.includes('.home-usage'), 'styles.css no longer styles the stale usage grid');

// Host names carry the removed bottom strip's status colors.
assert.ok(CSS.includes('.home-host-name.host-ok'), 'styles.css colors healthy hosts');
assert.ok(CSS.includes('.home-host-name.host-down'), 'styles.css colors down hosts');
assert.ok(CSS.includes('.home-host-name.host-unknown'), 'styles.css colors unknown hosts');

// Work-state badge and empty placeholder styles exist and stay distinct.
assert.ok(CSS.includes('.home-host-title {'), 'styles.css lays out the host title and badge');
assert.ok(CSS.includes('.home-host-state {'), 'styles.css styles the work-state badge');
assert.ok(CSS.includes('.home-host-state.state-working'), 'styles.css colors the working badge');
assert.ok(CSS.includes('.home-host-state.state-idle'), 'styles.css colors the idle badge');
assert.ok(CSS.includes('.home-host-state.state-rate-limited'), 'styles.css colors the rate-limited badge');
assert.ok(CSS.includes('.home-host-state.state-error'), 'styles.css colors the error badge');
assert.ok(CSS.includes('.home-combo-empty {'), 'styles.css styles the empty placeholder row');

// Phase sits upper right as a badge; task text wraps and uses a compact arrow.
assert.ok(CSS.includes('.home-combo-phase {'), 'styles.css styles the phase badge');
assert.ok(/\.home-combo-phase\s*\{[^}]*display:\s*inline-flex/s.test(CSS), 'phase badge is inline-flex');
assert.ok(/\.home-combo-phase\s*\{[^}]*justify-self:\s*end/s.test(CSS), 'phase badge aligns to the right');
assert.ok(CSS.includes('.home-combo-task {'), 'styles.css styles the task column');
assert.ok(/\.home-combo-task\s*\{[^}]*overflow:\s*visible/s.test(CSS), 'home task is no longer ellipsis-clipped');
assert.ok(/\.home-combo-task\s*\{[^}]*white-space:\s*normal/s.test(CSS), 'home task can wrap');
assert.ok(CSS.includes('.home-combo-task .task-detail-text'), 'home task text uses shared detail text style');
assert.ok(CSS.includes('.home-combo-task .task-expand-toggle'), 'home task arrow is compact');

// Rows align in a fixed grid so columns stay put while task text expands.
assert.ok(CSS.includes('.home-combo {'), 'styles.css defines the aligned row');
assert.ok(/\.home-combo\s*\{[^}]*grid-template-areas/s.test(CSS), 'row uses named grid areas');
assert.ok(/\.home-host-group\s*\{[^}]*grid-template-areas/s.test(CSS), 'host block uses named grid areas');

// Backend emits the same stats the front end renders, and the server relays them.
assert.ok(EXECUTOR.includes("printf 'cpu='"), 'executor probes cpu');
assert.ok(EXECUTOR.includes("printf 'mem='"), 'executor probes mem');
assert.ok(EXECUTOR.includes("printf 'swap='"), 'executor probes swap');
assert.ok(EXECUTOR.includes("printf 'drive='"), 'executor probes drive');
assert.ok(EXECUTOR.includes("printf 'temp='"), 'executor probes temp');
assert.ok(SERVER.includes("app.get('/api/hosts'"), 'server exposes host health over /api/hosts');

console.log('home view: default landing, all-host groups with health + work states, five usage bars, escaped placeholders, expandable task, shared builds, and host stats verified.');
