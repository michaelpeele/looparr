'use strict';

// The Home dashboard is the default landing page: a condensed overview with the
// active host/runner/model combos and their task, per-host usage bars, plus the
// build queue and host status mirrored from the Projects page. These are static
// DOM/render assertions in the style of test-runner-status-card.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const APP = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
const HTML = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
const CSS = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');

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
for (const id of ['home-combos', 'home-usage', 'home-builds-list', 'home-hosts']) {
  assert.ok(HTML.includes(`id="${id}"`), `home view has the ${id} container`);
}

// app.js wires the home view, render function, and default landing.
assert.ok(APP.includes("'home', 'projects', 'settings', 'add'"), 'VIEWS lists home first');
assert.ok(APP.includes('function renderHome(state)'), 'app.js defines renderHome');
assert.ok(APP.includes('showView(\'home\')'), 'app.js defaults to the home view');
assert.ok(APP.includes('homeCombos: $(\'home-combos\')'), 'app.js binds the combos container');
assert.ok(APP.includes('homeUsage: $(\'home-usage\')'), 'app.js binds the usage container');
assert.ok(APP.includes('homeBuildsList: $(\'home-builds-list\')'), 'app.js binds the build queue');
assert.ok(APP.includes('homeHosts: $(\'home-hosts\')'), 'app.js binds the host status');
assert.ok(APP.includes('function usageBar(label, value)'), 'app.js renders usage bars');
assert.ok(APP.includes('app.builds = payload'), 'home reuses the build payload without a new poller');
assert.ok(APP.includes('renderHome(app.state || {})'), 'refreshHosts refreshes the home view');
assert.ok(APP.includes('renderHome(state)'), 'applyState refreshes the home view');
assert.ok(APP.includes("project.currentTask"), 'combos show the current task');

// The home view is active-only: only running projects that hold a slot appear;
// idle and awaiting-slot projects are excluded.
assert.ok(APP.includes("project.status === 'running'"), 'home lists only running projects');
assert.ok(APP.includes('project.awaitingSlot !== true'), 'home excludes awaiting-slot projects');

// Projects are grouped by host and each row shows model/phase/task in fixed
// columns rather than a ragged flex row.
assert.ok(APP.includes('home-host-group'), 'home groups active rows by host');
assert.ok(APP.includes('home-host-bars'), 'each host block renders its usage bars');
assert.ok(APP.includes('home-combo-model'), 'rows show the model in use');
assert.ok(APP.includes('home-combo-phase'), 'rows show the phase');
assert.ok(APP.includes('project.nextPhase'), 'phase comes from nextPhase');
assert.ok(APP.includes("STATUS[phaseKey]"), 'phase maps through the STATUS table');
assert.ok(APP.includes("project.activeModel || 'idle'"), 'model falls back to idle');

// Usage-bar styles exist and degrade for unknown values.
assert.ok(CSS.includes('.usage-bar {'), 'styles.css defines the usage bar');
assert.ok(CSS.includes('.usage-bar.unknown'), 'styles.css styles the unknown state');
assert.ok(CSS.includes('.home-usage {'), 'styles.css lays out the usage grid');
assert.ok(/\.home-usage\s*\{[^}]*minmax\(220px/s.test(CSS), 'usage grid wraps responsively');

// Rows align in a fixed grid (no flex-wrap) so columns stay put regardless of
// task length, and long text truncates instead of reflowing.
assert.ok(CSS.includes('.home-combo {'), 'styles.css defines the aligned row');
assert.ok(/\.home-combo\s*\{[^}]*grid-template-areas/s.test(CSS), 'row uses named grid areas');
assert.ok(/\.home-host-group\s*\{[^}]*grid-template-areas/s.test(CSS), 'host block uses named grid areas');

console.log('home view: default landing, house icon, combos, usage bars, build queue, and host status verified.');