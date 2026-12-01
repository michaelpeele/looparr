'use strict';

// The Home dashboard is the default landing page: a condensed, active-only
// overview grouped by host with model/phase/task rows and usage bars, plus the
// shared Projects build queue. These are static DOM/render/source assertions in
// the style of test-runner-status-card.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const APP = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
const HTML = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
const CSS = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
const EXECUTOR = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'host-executor.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(REPO_ROOT, 'server.js'), 'utf8');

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

// Host Status is active-only: no idle, awaiting-slot, rate-limited, or cooling
// models. A row needs a real attached active model.
assert.ok(APP.includes("project.active === true || project.status === 'running'"), 'home lists active projects');
assert.ok(APP.includes("project.status === 'running'"), 'home still accepts legacy running projects');
assert.ok(APP.includes('project.awaitingSlot !== true'), 'home excludes awaiting-slot projects');
assert.ok(APP.includes("project.status !== 'rateLimited'"), 'home excludes rate-limited projects');
assert.ok(APP.includes('project.activeModel'), 'home requires an attached active model');
assert.ok(APP.includes('rotation.cooling || {}'), 'home reads global cooling state');
assert.ok(APP.includes('rotation.hosts || {}'), 'home reads per-host cooling state');
assert.ok(APP.includes('modelCooling(project.activeModel'), 'home filters cooled models');
assert.ok(APP.includes('> Date.now()'), 'cooling filter checks the live clock');
assert.ok(APP.includes('No active models. Running work appears here.'), 'empty state describes active work');

// Projects are grouped by host and each row shows model/phase/task in fixed
// columns. Phase uses the project-page status badge classes; task text clamps
// with the same expand arrow as project cards.
assert.ok(APP.includes('home-host-group'), 'home groups active rows by host');
assert.ok(APP.includes('home-host-bars'), 'each host block renders its usage bars');
assert.ok(APP.includes('home-combo-model'), 'rows show the model in use');
assert.ok(APP.includes('home-combo-phase'), 'rows show the phase');
assert.ok(APP.includes('statusInfo(project)'), 'phase reuses project status colors');
assert.ok(APP.includes('badge ${phaseInfo.cls} home-combo-phase'), 'phase renders as a colored badge');
assert.ok(APP.includes('home-host-name host-${hostStatus}'), 'host name carries its status color class');
assert.ok(
  APP.includes("health.ok === true ? 'ok' : health.ok === false ? 'down' : 'unknown'"),
  'host status is ok, down, or unknown'
);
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

console.log('home view: default landing, active-only hosts, colored phase/status, expandable task, shared builds, and host stats verified.');
