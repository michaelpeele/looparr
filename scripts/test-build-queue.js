'use strict';

// The build queue is what keeps image builds out of agent steps: one at a time,
// on the machine that owns the tree, and never while that machine is already
// swapping. These tests drive it with a fake child process so ordering, the
// memory guard, cancellation and restart recovery are all exercised without
// running docker.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const TEMP_DIR = path.join(REPO_ROOT, '.tmp-build-queue-test');
const { createBuildQueue, DEFAULT_MIN_MEM_MB } = require(path.join(REPO_ROOT, 'src/build-queue.js'));

fs.rmSync(TEMP_DIR, { recursive: true, force: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });

const children = [];
function fakeSpawn(file, args, options) {
  const child = new EventEmitter();
  child.pid = 9000 + children.length;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  children.push({ file, args, options, child });
  return child;
}

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// The temp tree lives on an sshfs mount, where a just-closed log stream can
// leave a directory briefly non-empty. Retry rather than failing the suite on
// the cleanup after every assertion has already passed.
async function removeTemp() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(TEMP_DIR, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== 'ENOTEMPTY') throw error;
      await wait(50);
    }
  }
  // sshfs can keep reporting an empty directory as non-empty after a stream
  // closes. The native rm client settles the dentry where fs.rmSync cannot.
  // Log streams in this process can still hold sshfs dentries open. Once the
  // process exits they settle; the next run's startup cleanup removes them.
  spawnSync('rm', ['-rf', TEMP_DIR], { encoding: 'utf8' });
}

let clock = 1_700_000_000_000;

function makeQueue(overrides = {}) {
  return createBuildQueue({
    stateFile: path.join(TEMP_DIR, 'queue.json'),
    logDir: path.join(TEMP_DIR, 'logs'),
    spawnImpl: fakeSpawn,
    memAvailableMb: () => 8000,
    minMemMb: DEFAULT_MIN_MEM_MB,
    pollMs: 10,
    timeoutMs: 60_000,
    now: () => ++clock,
    random: () => 0.5,
    ...overrides
  });
}

function check(label, fn) {
  try {
    fn();
    console.log(`ok - ${label}`);
  } catch (error) {
    console.error(`not ok - ${label}`);
    throw error;
  }
}

async function main() {
  // 1. FIFO, one build at a time, log captured, exit code recorded.
  const queue = makeQueue();
  const first = queue.enqueue({ project: 'looparr', cwd: REPO_ROOT, argv: ['docker', 'compose', 'build'], requestedBy: 'test' });
  const second = queue.enqueue({ project: 'Curatarr', cwd: REPO_ROOT, argv: ['docker', 'build', '.'], requestedBy: 'test' });
  await wait();

  check('first build starts immediately', () => {
    assert.equal(queue.get(first.id).status, 'running');
    assert.equal(queue.get(second.id).status, 'queued');
    assert.equal(children.length, 1, 'only one child spawned');
    assert.deepEqual(children[0].args, ['compose', 'build'], 'argv is split into file + args');
    assert.equal(children[0].options.cwd, REPO_ROOT);
  });

  children[0].child.stdout.emit('data', Buffer.from('Step 1/4 : FROM node:20-alpine\n'));
  children[0].child.emit('close', 0, null);
  await wait();

  check('a finished build frees the slot and the next one starts', () => {
    assert.equal(queue.get(first.id).status, 'succeeded');
    assert.equal(queue.get(first.id).exitCode, 0);
    assert.equal(queue.get(second.id).status, 'running');
    assert.equal(children.length, 2);
    assert.match(queue.tail(first.id), /FROM node:20-alpine/);
  });

  children[1].child.stderr.emit('data', Buffer.from('error: failed to solve\n'));
  children[1].child.emit('close', 1, null);
  await wait();

  check('a failing build is recorded with its exit code and output', () => {
    const job = queue.get(second.id);
    assert.equal(job.status, 'failed');
    assert.equal(job.exitCode, 1);
    assert.match(queue.tail(second.id), /failed to solve/);
    assert.equal(queue.status().queued, 0);
  });

  // 2. Memory guard: nothing starts while the box is below the floor.
  let available = 600;
  const guarded = makeQueue({ memAvailableMb: () => available, pollMs: 5 });
  const blocked = guarded.enqueue({ project: 'Curatarr', cwd: REPO_ROOT, argv: ['docker', 'build', '.'] });
  await wait(40);
  check('a build waits while memory is below the floor', () => {
    assert.equal(guarded.get(blocked.id).status, 'queued');
    assert.equal(guarded.get(blocked.id).waitingForMemoryMb, 600);
    assert.equal(guarded.status().minMemMb, DEFAULT_MIN_MEM_MB);
  });

  const before = children.length;
  available = 6000;
  await wait(60);
  check('the same build starts once memory recovers', () => {
    assert.equal(guarded.get(blocked.id).status, 'running');
    assert.equal(children.length, before + 1);
    assert.equal(guarded.get(blocked.id).waitingForMemoryMb, null);
  });
  guarded.close();

  // 3. Cancelling a queued job never spawns it; cancelling a running job marks it.
  const cancelling = makeQueue();
  const running = cancelling.enqueue({ project: 'looparr', cwd: REPO_ROOT, argv: ['docker', 'compose', 'build'] });
  const parked = cancelling.enqueue({ project: 'splitarr', cwd: REPO_ROOT, argv: ['docker', 'build', '.'] });
  await wait();
  cancelling.cancel(parked.id);
  check('cancelling a queued build keeps it out of the queue', () => {
    assert.equal(cancelling.get(parked.id).status, 'cancelled');
    assert.equal(cancelling.status().queued, 0);
  });
  const cancelResult = cancelling.cancel(running.id);
  check('cancelling a running build marks it cancelled immediately', () => {
    assert.equal(cancelResult.status, 'cancelled');
    assert.equal(cancelling.get(running.id).error, 'cancelled');
  });
  children[children.length - 1].child.emit('close', null, 'SIGTERM');
  await wait();
  cancelling.close();
  check('a cancelled build is not reported as failed after it exits', () => {
    assert.equal(cancelling.get(running.id).status, 'cancelled');
    assert.equal(cancelling.status().running, null);
  });

  // 3b. Hiding touches only finished builds and survives an executor restart.
  const hideStateFile = path.join(TEMP_DIR, 'hide.json');
  const hideLogDir = path.join(TEMP_DIR, 'hide-logs');
  const firstHideChild = children.length;
  const hiding = makeQueue({ stateFile: hideStateFile, logDir: hideLogDir });
  const finished = hiding.enqueue({ project: 'hide-me', cwd: REPO_ROOT, argv: ['docker', 'build', '.'], requestedBy: 'test' });
  const stillActive = hiding.enqueue({ project: 'keep-me', cwd: REPO_ROOT, argv: ['docker', 'build', '.'], requestedBy: 'test' });
  await wait();
  check('hiding a queued or running build is a no-op', () => {
    assert.equal(hiding.hide(stillActive.id), null);
    assert.equal(hiding.hide(finished.id), null);
    assert.equal(hiding.get(stillActive.id).hidden, false);
    assert.equal(hiding.get(finished.id).hidden, false);
  });
  children[firstHideChild].child.emit('close', 0, null);
  await wait();
  check('hiding a finished build marks it hidden without deleting it', () => {
    const hidden = hiding.hide(finished.id);
    assert.equal(hidden.hidden, true);
    assert.equal(hiding.get(finished.id).hidden, true);
    assert.equal(hiding.get(finished.id).status, 'succeeded');
  });
  hiding.close();
  const hiddenReload = makeQueue({ stateFile: hideStateFile, logDir: hideLogDir });
  check('hidden builds stay hidden after a queue reload', () => {
    assert.equal(hiddenReload.get(finished.id).hidden, true);
    assert.equal(hiddenReload.get(finished.id).status, 'succeeded');
  });
  hiddenReload.close();

  // 4. Restart recovery: a job that was running when the executor died is failed,
  //    never left hanging in the queue.
  const stateFile = path.join(TEMP_DIR, 'restart.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    jobs: [
      { id: 'b-old', project: 'looparr', cwd: REPO_ROOT, argv: ['docker', 'build', '.'], status: 'running', createdAt: 1 },
      { id: 'b-next', project: 'Curatarr', cwd: REPO_ROOT, argv: ['docker', 'build', '.'], status: 'queued', createdAt: 2 }
    ]
  }));
  const restored = makeQueue({ stateFile });
  check('a build interrupted by an executor restart is failed, not hanging', () => {
    assert.equal(restored.get('b-old').status, 'failed');
    assert.match(restored.get('b-old').error, /restarted/);
  });
  await wait(40);
  check('a queued build resumes after the restart', () => {
    assert.equal(restored.get('b-next').status, 'running');
  });
  restored.close();

  // 5. The redirect and the executor routes exist and stay narrow.
  const engineSource = fs.readFileSync(path.join(REPO_ROOT, 'src/engine.js'), 'utf8');
  const executorSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/host-executor.js'), 'utf8');
  const serverSource = fs.readFileSync(path.join(REPO_ROOT, 'server.js'), 'utf8');
  const appSource = fs.readFileSync(path.join(REPO_ROOT, 'public/app.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
  const cssSource = fs.readFileSync(path.join(REPO_ROOT, 'public/styles.css'), 'utf8');

  check('the prompt tells agents to queue builds instead of running them', () => {
    assert.ok(engineSource.includes('function buildQueueNote'), 'engine has the queue note');
    assert.ok(engineSource.includes('/api/builds'), 'prompt names the queue endpoint');
    assert.ok(
      engineSource.includes('buildQueueNote(project.path)') && engineSource.includes('remoteBuildNote(project, hostName)'),
      'both build notes reach the step prompt'
    );
  });

  check('only docker image builds are accepted by the queue', () => {
    assert.ok(executorSource.includes('function buildArgvAllowed'), 'executor validates the command');
    assert.ok(executorSource.includes("argv[0] !== 'docker'"), 'non-docker commands are rejected');
    assert.ok(executorSource.includes("rest[0] === 'compose' && rest.includes('build')"), 'compose is build-only');
    assert.ok(executorSource.includes('only `docker build` / `docker compose build` can be queued'));
    assert.ok(executorSource.includes("path.join(REPO_ROOT, '.looparr', 'builds')"), 'queue state lives under .looparr');
  });

  check('the engine exposes the queue over /api/builds', () => {
    assert.ok(serverSource.includes("app.get('/api/builds'"), 'list route');
    assert.ok(serverSource.includes("app.post('/api/builds'"), 'submit route');
    assert.ok(serverSource.includes("app.post('/api/builds/:id/cancel'"), 'cancel route');
    assert.ok(serverSource.includes("app.post('/api/builds/:id/hide'"), 'hide route');
  });

  check('the executor shares one POST action branch for cancel and hide', () => {
    assert.ok(executorSource.includes("const action = match[3] || ''"), 'action is parsed from the build route');
    assert.ok(
      executorSource.includes("action === 'hide' ? buildQueue.hide(id) : buildQueue.cancel(id)"),
      'hide and cancel use the same narrow action branch'
    );
  });

  check('history rows and the toolbar both expose hide actions', () => {
    assert.ok(htmlSource.includes('id="builds-tabs"'), 'tabs still own the tablist id');
    assert.ok(htmlSource.includes('id="builds-hide-all"'), 'hide all button exists');
    assert.ok(htmlSource.includes('class="build-tabs-row"'), 'tabs and hide all share a row');
    assert.ok(appSource.includes('data-build-action="hide"'), 'history rows render a hide button');
    assert.ok(appSource.includes('function hideAllBuilds()'), 'hide all handler exists');
    assert.ok(appSource.includes('dom.buildsHideAll.hidden = buildsView !== \'history\''), 'hide all is hidden on active view');
    assert.ok(appSource.includes('dom.buildsHideAll.disabled = buildsHidingAll'), 'hide all is disabled while busy or empty');
    assert.ok(appSource.includes("/api/builds/${encodeURIComponent(id)}/hide"), 'hide all calls the hide route per job');
    assert.ok(cssSource.includes('.build-tabs-row { display: flex;'), 'tabs row lays out left and right controls');
    assert.ok(cssSource.includes('justify-content: space-between;'), 'hide all aligns right');
  });

  console.log('build queue tests passed');
}

main().then(
  async () => {
    await removeTemp();
    process.exit(0);
  },
  async (error) => {
    console.error(error && error.stack ? error.stack : error);
    await removeTemp();
    process.exit(1);
  }
);
