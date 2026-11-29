#!/usr/bin/env node
'use strict';

// Focused tests for the card release up-arrow: version arithmetic, cached git
// state, dry-run/partial publishing with a fake git push, server routes (idle
// and running), and browser wiring. No real push or publish happens here.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const release = require(path.join(REPO_ROOT, 'src', 'release'));

function findGit() {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(entry, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('git executable not found for release control tests');
}

const REAL_GIT = findGit();
const ORIGINAL_PATH = process.env.PATH;
const serverChildren = new Set();
let testRoot = null;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The checkout may live on a mounted filesystem (sshfs), where loading the
// engine's dependency graph can take well over 15 seconds under load.
async function waitFor(label, check, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== null && value !== undefined && value !== false) return value;
    await wait(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.unref();
    socket.on('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function git(args, cwd) {
  const result = spawnSync(REAL_GIT, args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr || result.stdout || ''}`);
  return result.stdout.trim();
}

function makeRepo(name) {
  const repo = path.join(testRoot, name);
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-q', '-b', 'master'], repo);
  git(['config', 'user.email', 'release-test@example.invalid'], repo);
  git(['config', 'user.name', 'Release Test'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git(['add', 'README.md'], repo);
  git(['commit', '-qm', 'initial'], repo);
  git(['tag', '-a', 'v1.1', '-m', 'Release v1.1'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture after tag\n');
  git(['add', 'README.md'], repo);
  git(['commit', '-qm', 'after tag'], repo);
  return repo;
}

function shimScript() {
  return `#!/usr/bin/env bash
set -u
{
  printf '<%s>' "$@"
  printf '\\n'
} >> "$LOOPARR_TEST_GIT_LOG"
if [ "\${1:-}" = "push" ]; then
  if [ "\${LOOPARR_TEST_FAIL_TAG_PUSH:-0}" = "1" ] && [ "\${3:-}" = "\${LOOPARR_TEST_FAIL_TAG:-}" ]; then
    echo "simulated tag push failure" >&2
    exit 1
  fi
  exit 0
fi
exec "$LOOPARR_TEST_REAL_GIT" "$@"
`;
}

function prepareShim(logPath) {
  const bin = path.join(testRoot, 'shim-bin');
  fs.mkdirSync(bin, { recursive: true });
  const gitPath = path.join(bin, 'git');
  fs.writeFileSync(gitPath, shimScript(), { mode: 0o755 });
  process.env.LOOPARR_TEST_REAL_GIT = REAL_GIT;
  process.env.LOOPARR_TEST_GIT_LOG = logPath;
  process.env.PATH = `${bin}${path.delimiter}${ORIGINAL_PATH}`;
  return bin;
}

function pushLines(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.startsWith('<push>'));
}

function request(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: route,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON response */ }
        resolve({ status: res.statusCode, body: parsed, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startServer({ running = false } = {}) {
  const port = await freePort();
  const configPath = path.join(testRoot, running ? 'config-running.json' : 'config-idle.json');
  const projectPath = path.join(testRoot, 'server-project');
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(path.join(projectPath, 'plan.md'), '# Release test\n\n- [x] done\n');
  fs.writeFileSync(configPath, JSON.stringify({
    settings: { maxConcurrent: 1, mode: 'roundrobin', globalRunner: 'opencode' },
    projects: [{
      id: 'release-test',
      name: 'Release test',
      path: projectPath,
      runner: 'opencode',
      autoResumeOnStart: false
    }]
  }));

  const preload = path.join(testRoot, 'running-state-preload.js');
  fs.writeFileSync(preload, `const engine = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'engine'))});
const original = engine.getState;
engine.getState = function patchedGetState(...args) {
  const state = original.apply(this, args);
  for (const project of state.projects) project.active = true;
  return state;
};
`);

  const args = [path.join(REPO_ROOT, 'server.js')];
  if (running) args.unshift('--require', preload);
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      CONFIG_PATH: configPath,
      LOOPARR_RELEASE_REPO: path.join(testRoot, 'server-repo'),
      LOOPARR_PROJECTS_ROOT: testRoot,
      LOOPARR_AUTH_FAILURES_STATE: path.join(testRoot, 'auth-failures.json'),
      LOOPARR_ROTATION_STATE: path.join(testRoot, 'rotation-state.json'),
      LOOPARR_LAST_RUN_STATE: path.join(testRoot, 'last-run-state.json'),
      LOOPARR_LOG_DIR: path.join(testRoot, 'logs'),
      LOOPARR_SELFHEAL: '0',
      LOOPARR_ALLOW_RESUME_INTENT: '0',
      ...(running ? { LOOPARR_TEST_FORCE_RUNNING: '1' } : {})
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  serverChildren.add(child);
  child.once('exit', () => serverChildren.delete(child));
  await waitFor(`server on ${port} to answer`, async () => {
    if (child.exitCode !== null) throw new Error(`server exited: ${stderr}`);
    try {
      const res = await request(port, 'GET', '/api/state');
      return res.status === 200;
    } catch { return false; }
  }, 240000);
  return { child, port, stderr: () => stderr };
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, wait(5000).then(() => child.kill('SIGKILL'))]);
}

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

function testReleaseVisibility() {
  // Exercise the real browser helper with a minimal row stub: the up-arrow is
  // meaningful only when a GitHub or container link is present.
  const app = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const source = [
    extractFunction(app, 'function renderRepoLinks(rowElement, project)'),
    extractFunction(app, 'function normalizedRepoLink(value)'),
    extractFunction(app, 'function normalizedDockerRepoLink(value)')
  ].join('\n');
  const renderRepoLinks = new Function(`${source}\nreturn renderRepoLinks;`)();

  function fakeRow() {
    const makeLink = () => ({
      hidden: true,
      attrs: {},
      setAttribute(key, value) { this.attrs[key] = value; },
      removeAttribute(key) { delete this.attrs[key]; }
    });
    const links = { github: makeLink(), docker: makeLink() };
    const releaseButton = { hidden: false };
    return {
      links,
      releaseButton,
      querySelector(selector) {
        const match = /\.repo-link\[data-repo-link="(github|docker)"\]/.exec(selector);
        if (match) return links[match[1]];
        if (selector === '.release-button') return releaseButton;
        return null;
      }
    };
  }

  const none = fakeRow();
  renderRepoLinks(none, { githubRepoUrl: '', dockerRepoUrl: '' });
  assert.equal(none.releaseButton.hidden, true, 'no links hides the up-arrow');
  assert.equal(none.links.github.hidden, true, 'no GitHub link stays hidden');
  assert.equal(none.links.docker.hidden, true, 'no Docker link stays hidden');

  const invalid = fakeRow();
  renderRepoLinks(invalid, { githubRepoUrl: 'javascript:alert(1)', dockerRepoUrl: '' });
  assert.equal(invalid.releaseButton.hidden, true, 'unsafe link does not enable the up-arrow');

  const githubOnly = fakeRow();
  renderRepoLinks(githubOnly, { githubRepoUrl: 'https://github.com/o/r', dockerRepoUrl: '' });
  assert.equal(githubOnly.releaseButton.hidden, false, 'GitHub link shows the up-arrow');
  assert.equal(githubOnly.links.github.hidden, false, 'GitHub link is visible');
  assert.equal(githubOnly.links.docker.hidden, true, 'Docker link stays hidden');

  const dockerOnly = fakeRow();
  renderRepoLinks(dockerOnly, { githubRepoUrl: '', dockerRepoUrl: 'https://ghcr.io/o/image' });
  assert.equal(dockerOnly.releaseButton.hidden, false, 'container link shows the up-arrow');
  assert.equal(dockerOnly.links.docker.attrs.href, 'https://github.com/users/o/packages/container/package/image');
}

function assertStaticWiring() {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
  const server = fs.readFileSync(path.join(REPO_ROOT, 'server.js'), 'utf8');
  const engine = fs.readFileSync(path.join(REPO_ROOT, 'src', 'engine.js'), 'utf8');
  const includes = (text, fragment, label) => {
    assert.ok(text.includes(fragment), `${label}: missing ${JSON.stringify(fragment)}`);
  };
  includes(html, 'id="icon-release"', 'release icon symbol');
  includes(html, 'id="drawer-release-button"', 'drawer button');
  includes(html, 'data-release-increment="minor"', '+0.1 option');
  includes(html, 'data-release-increment="major"', '+1.0 option');
  includes(html, 'data-release-cancel', 'cancel option');
  includes(app, 'data-action="release"', 'home card button');
  includes(app, 'handleReleaseClick', 'click handler');
  includes(app, 'loadRelease', 'release state load');
  includes(app, 'updateReleaseButtons', 'button state update');
  includes(app, 'Tasks are running. Add the GitHub and Docker release tasks to the current plan?', 'running confirm');
  includes(app, 'Push release ${tag} to GitHub', 'GitHub plan task');
  includes(app, 'releaseButton.hidden = !hasReleaseTarget', 'release visibility guard');
  includes(app, 'Publish Docker image for ${tag}', 'Docker plan task');
  includes(css, '.release-button', 'release button style');
  includes(css, '.in-sync', 'in-sync style');
  includes(css, '.behind', 'behind style');
  assert.match(css, /\.release-button\s*\{[^}]*width:\s*44px[^}]*min-height:\s*44px/s, '44px release touch target');
  assert.match(css, /\.release-button\.in-sync\s*\{[^}]*var\(--green/s, 'green in-sync style');
  assert.match(css, /\.release-button\.behind\s*\{[^}]*#facc15/s, 'yellow behind style');
  includes(server, "app.get('/api/release'", 'release GET route');
  includes(server, "app.post('/api/release'", 'release POST route');
  includes(server, "'tasks-running'", 'running guard');
  includes(server, 'hostedRoot', 'mounted checkout fallback');
  assert.ok(!/\bgit\s+push\b/.test(server), 'server.js must not invoke git push');
  assert.ok(!/\bgit\s+push\b/.test(engine), 'engine.js must not invoke git push');
}

async function main() {
  testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'looparr-release-test-'));
  assertStaticWiring();
  testReleaseVisibility();

  // Version arithmetic and the running-work predicate.
  assert.deepEqual(release.parseVersion('v1.1'), { major: 1, minor: 1 });
  assert.equal(release.parseVersion('release-1.1'), null);
  assert.equal(release.nextVersion('v1.1', 'minor'), 'v1.2');
  assert.equal(release.nextVersion('v1.1', 'major'), 'v2.0');
  assert.equal(release.nextVersion('v1.1', 'patch'), null);
  assert.equal(release.hasRunningWork({ projects: [{ active: true }] }), true);
  assert.equal(release.hasRunningWork({ projects: [{ awaitingSlot: true }] }), true);
  assert.equal(release.hasRunningWork({ projects: [{ active: false }] }), false);

  // Release state against a real temporary git repository.
  const stateRepo = makeRepo('state-repo');
  release.invalidateReleaseCache(stateRepo);
  const behind = release.getReleaseState(stateRepo);
  assert.equal(behind.tag, 'v1.1');
  assert.deepEqual(behind.version, { major: 1, minor: 1 });
  assert.equal(behind.commitsAhead, 1);
  assert.equal(behind.behind, true);
  git(['checkout', '-q', 'v1.1'], stateRepo);
  release.invalidateReleaseCache(stateRepo);
  const atTag = release.getReleaseState(stateRepo);
  assert.equal(atTag.commitsAhead, 0);
  assert.equal(atTag.behind, false);

  // Dry run plans the steps without creating a tag or calling a remote.
  const dryRepo = makeRepo('dry-repo');
  release.invalidateReleaseCache(dryRepo);
  const dry = release.publishRelease({ repoRoot: dryRepo, increment: 'minor', dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.tag, 'v1.2');
  assert.equal(dry.dryRun, true);
  assert.equal(dry.steps.length, 3);
  assert.deepEqual(dry.steps[0].args.slice(0, 2), ['tag', '-a']);
  assert.equal(dry.steps[1].args[2], 'master');
  assert.equal(dry.steps[2].args[2], 'v1.2');
  assert.equal(git(['tag', '--list', 'v1.2'], dryRepo), '');

  // Real tag creation with a shim that logs and fakes only push. The tag is
  // created by real git; no remote is configured and no network call occurs.
  const shimRepo = makeRepo('shim-repo');
  const shimLog = path.join(testRoot, 'shim-git.log');
  prepareShim(shimLog);
  delete process.env.LOOPARR_TEST_FAIL_TAG_PUSH;
  release.invalidateReleaseCache(shimRepo);
  const published = release.publishRelease({ repoRoot: shimRepo, increment: 'minor' });
  assert.equal(published.ok, true, published.error);
  assert.equal(published.tag, 'v1.2');
  assert.notEqual(git(['tag', '--list', 'v1.2'], shimRepo), '');
  const pushes = pushLines(shimLog);
  assert.ok(pushes.includes('<push><origin><master>'), `branch push missing: ${pushes.join(',')}`);
  assert.ok(pushes.includes('<push><origin><v1.2>'), `tag push missing: ${pushes.join(',')}`);
  assert.equal(git(['remote'], shimRepo), '');

  // A tag-push failure after a good branch push is partial and keeps the tag.
  const partialRepo = makeRepo('partial-repo');
  const partialLog = path.join(testRoot, 'partial-git.log');
  fs.writeFileSync(partialLog, '');
  process.env.LOOPARR_TEST_GIT_LOG = partialLog;
  process.env.LOOPARR_TEST_FAIL_TAG_PUSH = '1';
  process.env.LOOPARR_TEST_FAIL_TAG = 'v2.0';
  release.invalidateReleaseCache(partialRepo);
  const partial = release.publishRelease({ repoRoot: partialRepo, increment: 'major' });
  assert.equal(partial.ok, false);
  assert.equal(partial.partial, true);
  assert.match(partial.error, /tag push failed after the branch push/);
  assert.notEqual(git(['tag', '--list', 'v2.0'], partialRepo), '');
  delete process.env.LOOPARR_TEST_FAIL_TAG_PUSH;
  delete process.env.LOOPARR_TEST_FAIL_TAG;

  // Server integration: idle publish writes a push through the shim.
  const serverRepo = makeRepo('server-repo');
  const serverLog = path.join(testRoot, 'server-git.log');
  fs.writeFileSync(serverLog, '');
  process.env.LOOPARR_TEST_GIT_LOG = serverLog;

  let idle = null;
  try {
    idle = await startServer();
    const get = await request(idle.port, 'GET', '/api/release');
    assert.equal(get.status, 200);
    assert.equal(get.body.tag, 'v1.1');
    assert.equal(get.body.behind, true);
    const bad = await request(idle.port, 'POST', '/api/release', { increment: 'patch' });
    assert.equal(bad.status, 400);
    const post = await request(idle.port, 'POST', '/api/release', { increment: 'minor' });
    assert.equal(post.status, 200, JSON.stringify(post.body));
    assert.equal(post.body.tag, 'v1.2');
    assert.ok(pushLines(serverLog).includes('<push><origin><v1.2>'), 'server did not push the release tag');
  } finally {
    await stopServer(idle && idle.child);
  }

  // With a running project the same POST is rejected before any push.
  const runningLog = path.join(testRoot, 'running-git.log');
  fs.writeFileSync(runningLog, '');
  process.env.LOOPARR_TEST_GIT_LOG = runningLog;
  let running = null;
  try {
    running = await startServer({ running: true });
    const post = await request(running.port, 'POST', '/api/release', { increment: 'minor' });
    assert.equal(post.status, 409);
    assert.equal(post.body.error, 'tasks-running');
    assert.deepEqual(pushLines(runningLog), []);
  } finally {
    await stopServer(running && running.child);
  }

  process.env.PATH = ORIGINAL_PATH;
  console.log('release control tests passed');
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  for (const child of [...serverChildren]) await stopServer(child);
  if (testRoot) fs.rmSync(testRoot, { recursive: true, force: true });
});
