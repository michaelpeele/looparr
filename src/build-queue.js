'use strict';

// One serialised build queue for the machine that owns the projects tree.
//
// Builds used to be agent shell commands, which meant the agent's step (and the
// engine's single worker slot) stayed open for the whole build, and a build that
// landed on a remote host wrote every object file across sshfs (an ESP-IDF build
// measured 2.3 objects/min and held the slot for hours). The queue moves them off
// the step: FIFO, one at a time, always on the tree owner, with a memory guard so
// a .NET or ESP-IDF build never starts while the box is already swapping.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const QUEUED = 'queued';
const RUNNING = 'running';
const SUCCEEDED = 'succeeded';
const FAILED = 'failed';
const CANCELLED = 'cancelled';
const FINISHED = new Set([SUCCEEDED, FAILED, CANCELLED]);

const DEFAULT_MIN_MEM_MB = 1200;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_POLL_MS = 5000;
const MAX_HISTORY = 40;
const TAIL_BYTES = 8000;

function readMemAvailableMb() {
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const match = /MemAvailable:\s+(\d+)\s+kB/.exec(text);
    if (!match) return null;
    return Math.round(Number(match[1]) / 1024);
  } catch {
    return null;
  }
}

function newId(now, random) {
  return `b-${now.toString(36)}-${random().toString(36).slice(2, 7)}`;
}

function isFinished(job) {
  return FINISHED.has(job.status);
}

// The public view of a job: never leaks the child handle or the spawn options.
function view(job) {
  return {
    id: job.id,
    project: job.project,
    cwd: job.cwd,
    argv: job.argv,
    command: job.argv.join(' '),
    status: job.status,
    requestedBy: job.requestedBy || '',
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    exitCode: Number.isInteger(job.exitCode) ? job.exitCode : null,
    error: job.error || '',
    waitingForMemoryMb: Number.isInteger(job.waitingForMemoryMb) ? job.waitingForMemoryMb : null,
    elapsedMs: job.startedAt ? (job.finishedAt || Date.now()) - job.startedAt : 0,
    hidden: !!job.hidden
  };
}

function createBuildQueue(options = {}) {
  const stateFile = options.stateFile || '';
  const logDir = options.logDir || '';
  const minMemMb = Number.isInteger(options.minMemMb) ? options.minMemMb : DEFAULT_MIN_MEM_MB;
  const timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const pollMs = Number.isInteger(options.pollMs) ? options.pollMs : DEFAULT_POLL_MS;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const memAvailableMb = typeof options.memAvailableMb === 'function' ? options.memAvailableMb : readMemAvailableMb;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};

  let jobs = [];
  let runningJob = null;
  let runningChild = null;
  let killTimer = null;
  let pumpTimer = null;
  let closed = false;

  function load() {
    if (!stateFile) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const list = Array.isArray(parsed.jobs) ? parsed.jobs : Array.isArray(parsed) ? parsed : [];
      jobs = list.filter((job) => job && job.id && Array.isArray(job.argv)).map((job) => ({
        ...job,
        // A restart cannot adopt a live child: anything that was running is
        // reported as failed instead of hanging in the queue forever.
        status: job.status === RUNNING ? FAILED : job.status,
        error: job.status === RUNNING ? 'build was running when the executor restarted' : job.error || '',
        finishedAt: job.status === RUNNING ? Date.now() : job.finishedAt || null
      }));
    } catch {
      jobs = [];
    }
  }

  function persist() {
    if (!stateFile) return;
    const history = jobs.filter(isFinished).slice(-MAX_HISTORY);
    const pending = jobs.filter((job) => !isFinished(job));
    const payload = JSON.stringify({ jobs: [...pending, ...history] }, null, 2);
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp`;
      fs.writeFileSync(tmp, payload);
      fs.renameSync(tmp, stateFile);
    } catch {
      /* the queue must keep working even when the state file cannot be written */
    }
  }

  function schedule(delay) {
    if (closed || pumpTimer) return;
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      pump();
    }, delay === undefined ? pollMs : delay);
    if (pumpTimer.unref) pumpTimer.unref();
  }

  function startJob(job) {
    fs.mkdirSync(logDir, { recursive: true });
    job.status = RUNNING;
    job.startedAt = job.startedAt || now();
    job.finishedAt = null;
    job.exitCode = null;
    job.error = '';
    job.waitingForMemoryMb = null;
    job.logPath = path.join(logDir, `${job.id}.log`);
    runningJob = job;
    persist();
    onEvent({ type: 'build-start', job: view(job) });

    const stream = fs.createWriteStream(job.logPath, { flags: 'a' });
    let child;
    try {
      child = spawnImpl(job.argv[0], job.argv.slice(1), {
        cwd: job.cwd,
        env: { ...process.env, CI: '1' },
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      stream.end();
      finish(job, FAILED, null, error.message);
      return;
    }
    runningChild = child;
    const write = (chunk) => {
      stream.write(chunk);
      onEvent({ type: 'build-log', id: job.id, chunk: String(chunk) });
    };
    child.stdout?.on('data', write);
    child.stderr?.on('data', write);

    const timer = setTimeout(() => {
      job.error = `build exceeded ${Math.round(timeoutMs / 60000)} min and was stopped`;
      killChild('SIGTERM');
      killTimer = setTimeout(() => killChild('SIGKILL'), 10_000);
      if (killTimer.unref) killTimer.unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.on('error', (error) => {
      clearTimeout(timer);
      stream.end();
      finish(job, FAILED, null, error.message);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      stream.end();
      // A cancelled build still has to release the slot:
      // returning here would leave `running` set forever and the queue frozen.
      if (job.status === CANCELLED) {
        finish(job, CANCELLED, code === null ? null : code, job.error || 'cancelled');
        return;
      }
      if (!job.error && signal) job.error = `build was killed (${signal})`;
      finish(job, code === 0 ? SUCCEEDED : FAILED, code === null ? null : code, job.error);
    });
  }

  function killChild(signal) {
    if (!runningChild || !runningChild.pid) return;
    try {
      // detached:true gives the build its own process group, so one signal
      // reaches docker build and every compiler it spawned.
      process.kill(-runningChild.pid, signal);
    } catch {
      try { runningChild.kill(signal); } catch { /* already gone */ }
    }
  }

  function finish(job, status, exitCode, error) {
    if (job.status === CANCELLED && status !== CANCELLED) {
      status = CANCELLED;
    }
    job.status = status;
    job.exitCode = Number.isInteger(exitCode) ? exitCode : null;
    job.finishedAt = now();
    if (error) job.error = String(error);
    if (runningJob === job) {
      runningJob = null;
      runningChild = null;
    }
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    persist();
    onEvent({ type: 'build-finish', job: view(job) });
    schedule(0);
  }

  function pump() {
    if (closed || runningJob) return;
    const next = jobs.find((job) => job.status === QUEUED);
    if (!next) return;
    const available = memAvailableMb();
    if (Number.isInteger(available) && available < minMemMb) {
      next.waitingForMemoryMb = available;
      onEvent({ type: 'build-waiting-memory', job: view(next), availableMb: available, minMemMb });
      schedule();
      return;
    }
    next.waitingForMemoryMb = null;
    startJob(next);
  }

  function enqueue(input = {}) {
    const argv = Array.isArray(input.argv) ? input.argv.map((part) => String(part)) : [];
    if (!argv.length) throw new Error('argv is required');
    const job = {
      id: newId(now(), random),
      project: String(input.project || ''),
      cwd: String(input.cwd || ''),
      argv,
      status: QUEUED,
      requestedBy: String(input.requestedBy || ''),
      createdAt: now(),
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      error: '',
      waitingForMemoryMb: null
    };
    jobs.push(job);
    persist();
    onEvent({ type: 'build-queued', job: view(job) });
    schedule(0);
    return view(job);
  }

  function list() {
    return jobs.map(view).reverse();
  }

  function get(id) {
    const job = jobs.find((entry) => entry.id === id);
    return job ? view(job) : null;
  }

  function tail(id, bytes = TAIL_BYTES) {
    const job = jobs.find((entry) => entry.id === id);
    if (!job || !job.logPath) return '';
    try {
      const stat = fs.statSync(job.logPath);
      const start = Math.max(0, stat.size - bytes);
      const fd = fs.openSync(job.logPath, 'r');
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      fs.closeSync(fd);
      return buffer.toString('utf8');
    } catch {
      return '';
    }
  }

  function cancel(id) {
    const job = jobs.find((entry) => entry.id === id);
    if (!job) return null;
    if (job.status === QUEUED) {
      job.status = CANCELLED;
      job.finishedAt = now();
      job.error = 'cancelled before it started';
      persist();
      onEvent({ type: 'build-finish', job: view(job) });
      return view(job);
    }
    if (job.status === RUNNING && runningJob === job) {
      job.status = CANCELLED;
      job.error = 'cancelled';
      killChild('SIGTERM');
      killTimer = setTimeout(() => killChild('SIGKILL'), 10_000);
      if (killTimer.unref) killTimer.unref();
      persist();
      return view(job);
    }
    return view(job);
  }

  function hide(id) {
    const job = jobs.find((entry) => entry.id === id);
    if (!job || !isFinished(job)) return null;
    job.hidden = true;
    persist();
    return view(job);
  }

  function status() {
    return {
      running: runningJob ? view(runningJob) : null,
      queued: jobs.filter((job) => job.status === QUEUED).length,
      memAvailableMb: memAvailableMb(),
      minMemMb,
      timeoutMs
    };
  }

  function close() {
    closed = true;
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = null;
    }
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (runningChild) killChild('SIGTERM');
  }

  load();
  for (const job of jobs) {
    if (job.status === RUNNING) job.status = FAILED;
  }
  if (jobs.some((job) => job.status === QUEUED)) schedule(0);

  return { enqueue, list, get, tail, cancel, hide, status, close };
}

module.exports = {
  createBuildQueue,
  readMemAvailableMb,
  DEFAULT_MIN_MEM_MB,
  DEFAULT_TIMEOUT_MS,
  QUEUED,
  RUNNING,
  SUCCEEDED,
  FAILED,
  CANCELLED
};
