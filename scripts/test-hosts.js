'use strict';

// Host config is the seam that lets a project run its CLI steps on another
// machine. These tests cover the loader, path mapping, and the host field that
// travels from config to the bridge payload.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'looparr-hosts-'));
const hostsPath = path.join(tmpDir, 'hosts.json');
process.env.LOOPARR_HOSTS_PATH = hostsPath;
process.env.LOOPARR_EXECUTOR_URL = 'http://127.0.0.1:4187';
process.env.LOOPARR_EXECUTOR_TOKEN = 'test-executor-token';

const hosts = require('../src/hosts');
const configStore = require('../src/config');
const { getRunner } = require('../src/runners');

const REPO_ROOT = path.resolve(__dirname, '..');
const PROJECTS_ROOT = '/home/michaelpeele/ai-projects';
const HOST_CONFIG = {
  version: 1,
  default: 'smolpp-ai',
  hosts: {
    local: { label: 'pi-docker (local)', transport: 'local', runners: ['opencode', 'kilo'] },
    'smolpp-ai': {
      label: 'smolpp-ai',
      transport: 'ssh',
      address: '192.168.1.202',
      user: 'michaelpeele',
      port: 2222,
      identityFile: '/home/michaelpeele/.ssh/id_ed25519',
      projectsRoot: PROJECTS_ROOT,
      runners: ['opencode', 'kilo', 'vibe', 'freebuff'],
      bins: { opencode: '/usr/local/bin/opencode', vibe: '/home/michaelpeele/.local/bin/vibe' }
    },
    broken: { label: 'broken', transport: 'ssh', address: '' }
  }
};

function writeHosts(value) {
  fs.writeFileSync(hostsPath, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function testMissingFile() {
  fs.rmSync(hostsPath, { force: true });
  const loaded = hosts.readHosts();
  assert.deepEqual(Object.keys(loaded.hosts), ['local'], 'only the local host exists without a config file');
  assert.equal(loaded.defaultHost, 'local', 'default host falls back to local');
  assert.equal(loaded.error, '', 'a missing file is not an error');
}

function testInvalidFile() {
  writeHosts('{ not json');
  const loaded = hosts.readHosts();
  assert.ok(loaded.error.startsWith('invalid hosts.json'), 'invalid JSON is reported');
  assert.ok(loaded.hosts.local, 'local host still exists after a parse error');
}

function testNormalization() {
  writeHosts(HOST_CONFIG);
  const loaded = hosts.readHosts();
  assert.equal(loaded.defaultHost, 'smolpp-ai', 'configured default host wins');
  const remote = loaded.hosts['smolpp-ai'];
  assert.equal(remote.transport, 'ssh', 'ssh transport is kept');
  assert.equal(remote.port, 2222, 'configured port is kept');
  assert.equal(remote.requireMount, true, 'remote hosts check the mount by default');
  assert.deepEqual(remote.runners, ['opencode', 'kilo', 'vibe'], 'unknown runners are dropped');
  assert.deepEqual(
    remote.bins,
    { opencode: '/usr/local/bin/opencode', vibe: '/home/michaelpeele/.local/bin/vibe' },
    'runner binaries keep only known ids'
  );
  assert.equal(loaded.hosts.local.requireMount, false, 'local hosts never require a mount');
  assert.ok(loaded.hosts.broken, 'a host missing details is still listed');
  assert.equal(hosts.isUsableHost(loaded.hosts.broken), false, 'a host without an address is unusable');
  assert.equal(hosts.isUsableHost(remote), true, 'a complete remote host is usable');
  assert.equal(loaded.list[0].name, 'local', 'local sorts first');
}

function testHostName() {
  assert.equal(hosts.hostName('Smolpp-AI'), 'smolpp-ai', 'host names normalize to lowercase');
  assert.equal(hosts.hostName('../etc/passwd'), '', 'path-like host names are rejected');
  assert.equal(hosts.hostName(''), '', 'empty host names are rejected');
}

function testRemotePath() {
  const loaded = hosts.readHosts();
  const remote = loaded.hosts['smolpp-ai'];
  assert.equal(
    hosts.remotePath(remote, `${PROJECTS_ROOT}/looparr`, PROJECTS_ROOT),
    `${PROJECTS_ROOT}/looparr`,
    'the projects tree keeps the same absolute path on both sides'
  );
  assert.equal(
    hosts.remotePath(remote, `${PROJECTS_ROOT}/looparr/worktrees/a`, PROJECTS_ROOT),
    `${PROJECTS_ROOT}/looparr/worktrees/a`,
    'nested worktrees map under the remote root'
  );
  assert.equal(hosts.remotePath(remote, PROJECTS_ROOT, PROJECTS_ROOT), PROJECTS_ROOT, 'the root maps to itself');
  assert.throws(
    () => hosts.remotePath(remote, '/etc', PROJECTS_ROOT),
    /outside the projects root/,
    'a cwd above the root is rejected'
  );
  assert.throws(
    () => hosts.remotePath(loaded.hosts.local, PROJECTS_ROOT, PROJECTS_ROOT),
    /not a remote host/,
    'local hosts have no remote path'
  );
}

function testResolution() {
  const loaded = hosts.readHosts();
  assert.equal(hosts.resolveHostName(loaded, { project: { host: 'local' } }), 'local', 'project host wins');
  assert.equal(
    hosts.resolveHostName(loaded, { project: { host: 'local' }, settings: { host: 'smolpp-ai' } }),
    'local',
    'project host beats the global host'
  );
  assert.equal(hosts.resolveHostName(loaded, { settings: { host: 'smolpp-ai' } }), 'smolpp-ai', 'global host applies');
  assert.equal(hosts.resolveHostName(loaded, { project: { host: 'gone' } }), 'smolpp-ai', 'unknown host falls back to the default');
  assert.equal(hosts.resolveHostName(loaded, {}), 'smolpp-ai', 'no host uses the default');

  assert.deepEqual(
    hosts.resolveHostNames(loaded, { settings: { host: 'local,smolpp-ai' } }),
    ['local', 'smolpp-ai'],
    'a host list keeps its configured order'
  );
  assert.deepEqual(
    hosts.resolveHostNames(loaded, { project: { host: 'smolpp-ai,local, smolpp-ai' }, settings: { host: 'local' } }),
    ['smolpp-ai', 'local'],
    'the project list wins over the global list and duplicates are dropped'
  );
  assert.deepEqual(
    hosts.resolveHostNames(loaded, { settings: { host: 'local,gone' } }),
    ['local'],
    'stale names are removed from the cycle'
  );
  assert.deepEqual(
    hosts.resolveHostNames(loaded, { settings: { host: 'gone,also-gone' } }),
    ['smolpp-ai'],
    'a fully stale list falls back to the default host'
  );
}

function testRunnerSupport() {
  const loaded = hosts.readHosts();
  assert.equal(hosts.hostSupportsRunner(loaded.hosts['smolpp-ai'], 'vibe'), true, 'vibe is configured remotely');
  assert.equal(hosts.hostSupportsRunner(loaded.hosts.local, 'vibe'), false, 'the local entry here lists only opencode and kilo');
  assert.equal(hosts.hostSupportsRunner(loaded.hosts['smolpp-ai'], 'freebuff'), false, 'freebuff stays out of the runner set');
}

function testConfigNormalization() {
  const project = configStore.normalizeProject({ host: 'Smolpp-AI' });
  assert.equal(project.host, 'smolpp-ai', 'project host is normalized');
  const unsafe = configStore.normalizeProject({ host: '../escape' });
  assert.equal(unsafe.host, '', 'an invalid project host is dropped, not stored');
  assert.equal(configStore.normalizeSettings({}).host, '', 'the global host defaults to inherit');
  assert.equal(configStore.normalizeSettings({ host: 'LOCAL' }).host, 'local', 'the global host is normalized');
  assert.equal(
    configStore.normalizeSettings({ host: 'Local, Smolpp-AI,local' }).host,
    'local,smolpp-ai',
    'a global host list is normalized, ordered, and deduped'
  );
  assert.equal(
    configStore.normalizeProject({ host: ['local', '../escape', 'smolpp-ai'] }).host,
    'local,smolpp-ai',
    'an array host list drops unsafe names instead of the whole field'
  );
}

function testRunnerPayloadCarriesHost() {
  for (const id of ['opencode', 'kilo', 'vibe']) {
    const runner = getRunner(id);
    assert.ok(runner, `${id} is registered`);
    const built = runner.buildCommand({
      prompt: 'do the thing',
      cwd: `${PROJECTS_ROOT}/looparr`,
      files: [],
      model: '',
      runKey: `host-test-${id}`,
      projectId: 'p1',
      phase: 'implement',
      task: 'task',
      host: 'smolpp-ai'
    });
    const payload = JSON.parse(built.options.env.LOOPARR_TASK_PAYLOAD);
    assert.equal(payload.host, 'smolpp-ai', `${id} forwards the execution host to the executor`);
    assert.equal(payload.cwd, `${PROJECTS_ROOT}/looparr`, `${id} keeps the local cwd for validation`);

    const local = runner.buildCommand({
      prompt: 'do the thing',
      cwd: `${PROJECTS_ROOT}/looparr`,
      files: [],
      model: '',
      runKey: `host-test-local-${id}`,
      projectId: 'p1',
      phase: 'implement',
      task: 'task'
    });
    const localPayload = JSON.parse(local.options.env.LOOPARR_TASK_PAYLOAD);
    assert.equal(Object.prototype.hasOwnProperty.call(localPayload, 'host'), false, `${id} omits an empty host`);
  }
}

function testExecutorAndServerWiring() {
  const executor = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'host-executor.js'), 'utf8');
  assert.ok(executor.includes("require('../src/hosts')"), 'the executor reads the host config');
  assert.ok(executor.includes('LOOPARR_MOUNT_MISSING'), 'a missing mount aborts the run instead of editing an empty tree');
  assert.ok(executor.includes('mountpoint -q --'), 'remote runs verify the projects mount');
  assert.ok(executor.includes("req.url.startsWith('/hosts')"), 'the executor reports host health');
  assert.ok(executor.includes('-o\', \'BatchMode=yes'), 'ssh never prompts for a password');
  assert.ok(executor.includes('run-${runKey}.pid'), 'remote runs leave a pid file for cancel');
  assert.ok(executor.includes('command -v \"$b\"'), 'remote health probes use command -v only');
  assert.ok(!executor.includes("'--version'"), 'health checks never invoke --version');

  const server = fs.readFileSync(path.join(REPO_ROOT, 'server.js'), 'utf8');
  assert.ok(server.includes("app.get('/api/hosts'"), 'the server exposes hosts to the UI');
  assert.ok(server.includes('function parseHost'), 'host values are validated against hosts.json');

  const engine = fs.readFileSync(path.join(REPO_ROOT, 'src', 'engine.js'), 'utf8');
  assert.ok(engine.includes('host: rt.activeHost || hostsLib.LOCAL_HOST'), 'normal steps carry the resolved host');
  assert.ok(engine.includes('function pickHost'), 'hosts are picked from the configured cycle');
  assert.ok(engine.includes('function selectStepHost'), 'the host is selected before the runner');
  assert.ok(engine.includes('rotationStore.markCooling(saturated, Date.now() + pauseMs, rt.activeHost)'), 'rate limits are stored per host');
  assert.ok(engine.includes('rotationStore.setCursor(hostList, hostIndex + 1)'), 'the host cycle advances when reserved');
  assert.ok(engine.includes("host: hostsLib.LOCAL_HOST"), 'healer and sprint steps stay local');
  assert.ok(engine.includes('effectiveHost:'), 'project state exposes the effective host');
  assert.ok(engine.includes('effectiveHosts:'), 'project state exposes the configured host cycle');
  assert.ok(engine.includes('activeHost:'), 'project state exposes the host of the current step');
  assert.ok(engine.includes('hostSupportsRunner(hostDef, id)'), 'the runner list is filtered by what the chosen host runs');
  assert.ok(engine.includes('function stepHostNames'), 'every configured host is a step candidate');
  assert.ok(engine.includes('function runnersForHost'), 'each host contributes its own supported runner list');
  assert.ok(engine.includes('function pickHostRunner'), 'a step sweeps hosts until one has a ready runner');
  assert.ok(engine.includes('function otherHostReady'), 'a rate limit checks the other hosts before parking the project');
  assert.ok(engine.includes('const waitMs = failover ? HOST_FAILOVER_PAUSE_MS : pauseMs'), 'another host shortens the rate-limit wait');
  assert.ok(engine.includes('? pickHostRunner(project, phase)'), 'the step start uses the cross-host runner pick');

  const app = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(app.includes("drawerHost: $('drawer-host')"), 'the drawer binds a host selector');
  assert.ok(app.includes('function readHostSelect'), 'host selects save every selected host');
  assert.ok(app.includes('hostPrefix'), 'cards label the host');
  assert.ok(app.includes("api('/api/hosts')"), 'the UI loads host health');

  const html = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('id="host-active"'), 'the bottom card shows the execution host');
  assert.ok(html.includes('id="host"'), 'settings expose the global host');
  assert.ok(html.includes('id="project-host"'), 'project setup exposes the host');
}

const cases = [
  ['missing hosts.json', testMissingFile],
  ['invalid hosts.json', testInvalidFile],
  ['host normalization', testNormalization],
  ['host names', testHostName],
  ['remote path mapping', testRemotePath],
  ['host resolution', testResolution],
  ['runner support', testRunnerSupport],
  ['config normalization', testConfigNormalization],
  ['runner payload host', testRunnerPayloadCarriesHost],
  ['executor and server wiring', testExecutorAndServerWiring]
];

for (const [name, run] of cases) {
  run();
  process.stdout.write(`  ok ${name}\n`);
}

fs.rmSync(tmpDir, { recursive: true, force: true });
process.stdout.write('host config, path mapping, and host passthrough verified\n');
