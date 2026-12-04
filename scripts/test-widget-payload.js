'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const widget = require('../src/widget-payload');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT = fs.readFileSync(path.join(REPO_ROOT, 'widgets', 'ios', 'scriptable', 'looparr-meta-widget.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(REPO_ROOT, 'server.js'), 'utf8');

const NOW = 1795400000000;

function project(overrides = {}) {
  return {
    id: 'looparr',
    name: 'Looparr',
    path: '/projects/looparr',
    status: 'idle',
    active: false,
    paused: false,
    currentTask: '',
    nextTask: '',
    activeRunner: '',
    activeModel: '',
    runner: 'opencode',
    effectiveRunners: 'opencode,kilo',
    effectiveModel: 'opencode/tidepool-alpha-free',
    progress: { completed: 0, total: 0 },
    iconVersion: 'v1',
    resumeAt: null,
    error: '',
    ...overrides
  };
}

// Status labels and colors are server-owned so the installed widget follows
// dashboard changes. These are the values the card renders.
assert.deepEqual(
  widget.statusStyle(project({ status: 'rateLimited' })),
  { label: 'Rate Limited', bg: '#3B1D1D', text: '#FCA5A5', dot: '#F87171' },
  'rate-limited style'
);
assert.equal(widget.statusStyle(project({ status: 'implement' })).label, 'Implement', 'implement label');
assert.equal(widget.statusStyle(project({ status: 'mystery' })).label, 'mystery', 'unknown status label');

// A missing plan.md still reads as setup needed, not as a red error.
const missingPlan = project({ error: 'plan.md: ENOENT' });
assert.equal(widget.isPlanSetup(missingPlan), true, 'plan setup detected');
assert.equal(widget.statusStyle(missingPlan).label, 'Setup Needed', 'setup label wins');
assert.equal(widget.buildCard(missingPlan, NOW).error, '', 'setup error is not shown as a failure');

// The runner line sits under the current task, so an active step wins over the
// configured list.
assert.equal(
  widget.runnerModelText(project({ activeRunner: 'kilo', activeModel: 'kilo/baidu/ernie-5.5-flash-preview:free' })),
  'kilo · kilo/baidu/ernie-5.5-flash-preview:free',
  'active runner/model'
);
assert.equal(widget.runnerModelText(project()), 'opencode · opencode/tidepool-alpha-free', 'idle fallback');
assert.equal(
  widget.runnerModelText(project({ runner: '' })),
  'opencode + kilo · opencode/tidepool-alpha-free',
  'configured runner list joins'
);
assert.equal(widget.runnerModelText(project({ runner: '', effectiveRunners: '', effectiveModel: '' })), '', 'empty line');

// Project resolution for the widget parameter, and the default selection order.
const running = project({ id: 'running', name: 'Running', path: '/projects/running', status: 'implement', active: true });
const limited = project({ id: 'limited', name: 'Limited', path: '/projects/limited', status: 'rateLimited' });
// A rate-limited project stays active:true, so it must not outrank a project
// that is genuinely progressing.
const limitedActive = project({ id: 'limited-active', name: 'Limited Active', path: '/projects/limited-active', status: 'rateLimited', active: true });
const idle = project({ id: 'idle', name: 'Idle', path: '/projects/idle' });

assert.equal(widget.findProject([idle, limited], 'LIMITED').id, 'limited', 'match is case-insensitive');
assert.equal(widget.findProject([idle], '/projects/idle/').id, 'idle', 'trailing slash tolerated');
assert.equal(widget.findProject([idle], 'missing'), null, 'unknown project is null');
assert.equal(widget.pickProject([idle, limited, running]).id, 'running', 'running wins by default');
assert.equal(widget.pickProject([idle, limitedActive, running]).id, 'running', 'running wins over active rate-limited');
assert.equal(widget.pickProject([idle, limited]).id, 'limited', 'then rate-limited');
assert.equal(widget.pickProject([idle]).id, 'idle', 'then first');

// The countdown is server-computed from resumeAt so phone clock skew is moot.
const paused = project({
  status: 'rateLimited',
  resumeAt: NOW + 271500,
  progress: { completed: 4, total: 9 }
});
const pausedCard = widget.buildCard(paused, NOW);
assert.equal(pausedCard.retryInSeconds, 272, 'retry seconds round up');
assert.equal(pausedCard.resumeAt, NOW + 271500, 'resumeAt passed through');
assert.deepEqual(pausedCard.progress, { completed: 4, total: 9 }, 'progress passed through');
assert.equal(widget.buildCard(project(), NOW).resumeAt, 0, 'no countdown when not rate-limited');

const payload = widget.buildPayload([idle, limited], { project: 'limited', now: NOW });
assert.equal(payload.ok, true, 'payload ok');
assert.equal(payload.choose, false, 'chosen card');
assert.equal(payload.project.id, 'limited', 'requested project');
assert.equal(payload.projects.length, 2, 'project list for the picker');
assert.equal(payload.projects[1].label, 'Rate Limited', 'project list labels');
assert.equal(payload.project.iconPath, '/api/projects/limited/icon.png', 'icon path');

const empty = widget.buildPayload([], { now: NOW });
assert.equal(empty.project, null, 'no projects renders the choose view');
assert.equal(empty.choose, true, 'choose flag');

const unknown = widget.buildPayload([idle], { project: 'nope', now: NOW });
assert.equal(unknown.project, null, 'unknown parameter selects nothing');

// The Home overview mirrors the dashboard: every configured host gets a block,
// grouped hosts first with their active combos, then idle or failing hosts with
// their usage bars and status pill, plus the build queue.
const homeHosts = [
  {
    name: 'local',
    label: 'pi-docker (local)',
    health: { ok: true, cpu: '42', mem: 'unknown', swap: '0', drive: '71', temp: '55' }
  },
  { name: 'raspberrypi', label: 'raspberrypi', health: { ok: false, detail: 'ssh failed' } },
  { name: 'smolpp-ai', label: 'smolpp-ai', health: { ok: null } }
];
const homeBuilds = {
  running: { project: 'looparr', id: 'b-1' },
  queued: 1,
  jobs: [
    { id: 'b-1', project: 'looparr', status: 'running', elapsedMs: 65000 },
    { id: 'b-2', project: 'receiptarr', status: 'queued', elapsedMs: 0 },
    { id: 'b-old', project: 'splitarr', status: 'succeeded', elapsedMs: 1000 }
  ]
};
const homeProjects = [
  project({
    id: 'looparr', name: 'looparr', status: 'implement', active: true,
    activeHost: 'local', activeRunner: 'opencode', activeModel: 'opencode/big-pickle',
    nextPhase: 'implement', currentTask: 'Make the widget look like Home'
  }),
  project({
    id: 'waiting', name: 'waiting', active: true, awaitingSlot: true,
    activeHost: 'local', activeModel: 'opencode/big-pickle', nextPhase: 'seed',
    currentTask: 'Queued behind another project'
  }),
  project({
    id: 'idle-home', name: 'idle-home', active: false,
    activeHost: 'raspberrypi', currentTask: ''
  })
];
const homePayload = widget.buildPayload(homeProjects, { hosts: homeHosts, builds: homeBuilds, now: NOW });
assert.ok(homePayload.home, 'payload carries the Home overview');
assert.equal(homePayload.home.active, 1, 'only active work counts');
assert.equal(homePayload.home.statusText, '1 active', 'Home status matches the dashboard');
assert.equal(homePayload.home.hosts.length, 3, 'every configured host gets a block');
assert.equal(homePayload.home.hosts[0].label, 'pi-docker (local)', 'a working host comes first');
assert.equal(homePayload.home.hosts[0].status, 'ok', 'host health becomes a status');
assert.equal(homePayload.home.hosts[0].combos[0].projectName, 'looparr', 'combo names its project');
assert.equal(homePayload.home.hosts[0].combos[0].model, 'opencode/big-pickle', 'combo shows the model in use');
assert.equal(homePayload.home.hosts[0].combos[0].phase, 'Implement', 'phase uses the shared label table');
assert.equal(homePayload.home.hosts[0].combos[0].task, 'Make the widget look like Home', 'combo shows the task');

const usage = homePayload.home.hosts[0].usage;
assert.deepEqual(usage.map((bar) => bar.label), ['temp', 'cpu', 'mem', 'swap', 'drive'], 'usage order matches Home');
assert.equal(usage[0].known, true, 'numeric usage is known');
assert.equal(usage[0].text, 'temp 55%', 'usage text matches the dashboard bar');
assert.equal(usage[1].value, 42, 'cpu percentage is passed through');
assert.equal(usage[2].known, false, 'unknown usage stays unknown');
assert.equal(usage[2].text, 'mem unknown', 'unknown usage degrades cleanly');

// An idle host keeps its block so its stats stay visible, and a failing host
// still shows its own status instead of vanishing from the card.
assert.equal(homePayload.home.hosts[1].label, 'raspberrypi', 'idle host is still listed');
assert.equal(homePayload.home.hosts[1].status, 'down', 'idle host keeps its status');
assert.deepEqual(homePayload.home.hosts[1].combos, [], 'idle host has no combos');
assert.equal(homePayload.home.hosts[1].usage.length, 5, 'idle host still carries usage bars');
assert.equal(homePayload.home.hosts[1].usage[0].known, false, 'idle host usage degrades to unknown');
assert.equal(homePayload.home.hosts[2].status, 'unknown', 'unreported host reads unknown');

assert.deepEqual(homePayload.home.hostStatus, [
  { name: 'local', label: 'pi-docker (local)', status: 'ok' },
  { name: 'raspberrypi', label: 'raspberrypi', status: 'down' },
  { name: 'smolpp-ai', label: 'smolpp-ai', status: 'unknown' }
], 'host status covers every configured host');
assert.equal(homePayload.home.builds.statusText, 'building looparr · 1 queued', 'build status mirrors Home');
assert.deepEqual(homePayload.home.builds.rows, [
  { id: 'b-1', project: 'looparr', status: 'running', elapsed: '65s' },
  { id: 'b-2', project: 'receiptarr', status: 'queued', elapsed: '0s' }
], 'only queued and running builds appear');
assert.ok(!JSON.stringify(homePayload).includes('LOOPARR_EXECUTOR_TOKEN'), 'payload carries no executor token');

const idleHome = widget.buildPayload(homeProjects.slice(2), { hosts: homeHosts, builds: {}, now: NOW });
assert.equal(idleHome.home.active, 0, 'idle projects do not count as active');
assert.equal(idleHome.home.statusText, 'idle', 'idle status label');
assert.equal(idleHome.home.hosts.length, 3, 'idle work still lists every configured host');
assert.deepEqual(idleHome.home.hosts.map((host) => host.combos), [[], [], []], 'no combos when nothing is running');
assert.equal(idleHome.home.builds.statusText, 'idle', 'empty build queue reads idle');

// An active project with no step running keeps a stale nextPhase of 'seed'.
// The widget must show the real status (Idle), matching the dashboard, and not
// claim that seeding is in progress while nothing owns the host.
const staleSeed = project({
  id: 'splitarr', name: 'splitarr', status: 'idle', active: true,
  activeHost: 'raspberrypi', nextPhase: 'seed', currentTask: '',
  nextTask: '(validation: Backend) [Backend] Validation'
});
const staleSeedHome = widget.buildPayload([staleSeed], {
  hosts: [{ name: 'raspberrypi', label: 'raspberrypi', health: { ok: true } }],
  builds: {},
  now: NOW
}).home;
const staleSeedCombo = staleSeedHome.hosts[0].combos[0];
assert.equal(staleSeedCombo.phase, 'Idle', 'idle project with stale seed phase reads Idle');
assert.equal(staleSeedCombo.badge.label, 'Idle', 'combo badge matches the same status');
assert.equal(staleSeedCombo.task, 'no current task', 'idle combo has no task');

// The installed Scriptable script must render every server-owned section.
for (const text of [
  'function renderHome(w, home, offline, updatedAt)',
  "addSectionTitle(w, 'Host Status'",
  "addSectionTitle(w, 'Build queue'",
  'home.hosts',
  'host.usage',
  'Idle · no active work',
  'Last Updated: ',
  "UPDATED_TIME_ZONE = 'America/New_York'",
  'combo.projectName',
  'combo.model',
  'combo.phase',
  'combo.task',
  'builds.rows',
  'ListWidget',
  'refreshAfterDate',
  '/api/widget'
]) {
  assert.ok(SCRIPT.includes(text), `script renders ${text}`);
}

// No second client-side poller: /api/widget relays both sources itself.
assert.ok(SERVER.includes("app.get('/api/widget', async"), 'widget route is async');
assert.ok(SERVER.includes("authExecutorFetch('/hosts')"), 'widget route reads host health');
assert.ok(SERVER.includes("relayBuildExecutor('/builds')"), 'widget route reads the build queue');
assert.ok(SERVER.includes('{ project: needle, hosts, builds }'), 'widget payload receives both sources');

console.log('widget payload: status, runner, selection, retry, and Home fields.');
