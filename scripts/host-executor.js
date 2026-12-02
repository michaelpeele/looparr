'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { ensureKiloProvider } = require('../src/opencode-provider');
const { buildKiloArgs } = require('../src/kilo-command');
const { buildVibeArgs } = require('../src/vibe-command');
const {
  normalizeOpenCodeSessionId,
  opencodeSessionExists,
  createOpenCodeSessionCapture
} = require('../src/runners/opencode-session');
const selfhealStatus = require('../src/selfheal-status');
const hostsLib = require('../src/hosts');
const { createBuildQueue } = require('../src/build-queue');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PROJECTS_ROOT = '/home/michaelpeele/ai-projects';
const DEFAULT_OPENCODE_BIN = '/home/michaelpeele/.opencode/bin/opencode';
const DEFAULT_OPENCODE_SERVER_PORT = 4096;
const OPENCODE_PORT_ATTEMPTS = 10;
const RUNNERS = new Set(['opencode', 'kilo', 'vibe']);
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_RUN_KEY_LENGTH = 128;
const RUN_KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;
const CHILD_TERMINATE_TIMEOUT_MS = 3000;
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const AUTH_LOG_MAX_LINES = 100;
const AUTH_RAW_MAX_CHARS = 64 * 1024;
const KILO_AUTH_METHOD = 'Kilo Gateway (Device Authorization)';
const KILO_AUTH_URL_RE = /Go to:\s*(https:\/\/app\.kilo\.ai\/device-auth\?code=\S+)/;
const KILO_AUTH_CODE_RE = /enter code:\s*(\S+)/;

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    if (process.env[key] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadDotEnv(path.join(REPO_ROOT, '.env'));

function fail(message) {
  process.stderr.write(`[host-executor] ${message}\n`);
  process.exit(1);
}

const token = process.env.LOOPARR_EXECUTOR_TOKEN || '';
if (token.length < 16 || token.includes('REPLACE')) {
  fail('LOOPARR_EXECUTOR_TOKEN must be set to a random value of at least 16 characters');
}

const portRaw = process.env.LOOPARR_EXECUTOR_PORT;
const port = portRaw === undefined || portRaw === '' ? 4187 : Number(portRaw);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  fail('LOOPARR_EXECUTOR_PORT must be an integer from 0 to 65535');
}

const opencodeServerPort = Number(process.env.LOOPARR_EXECUTOR_OPENCODE_PORT || DEFAULT_OPENCODE_SERVER_PORT);
if (!Number.isInteger(opencodeServerPort) || opencodeServerPort < 1 || opencodeServerPort > 65535) {
  fail('LOOPARR_EXECUTOR_OPENCODE_PORT must be an integer from 1 to 65535');
}
function serverUrl(port) {
  return `http://127.0.0.1:${port}/`;
}

function discoverBind() {
  const explicit = process.env.LOOPARR_EXECUTOR_BIND;
  if (explicit) return explicit.trim();
  try {
    const gateway = execFileSync(
      'docker',
      ['network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (gateway) return gateway;
  } catch {
    // Explicit LOOPARR_EXECUTOR_BIND is required when discovery fails.
  }
  fail('Cannot discover Docker bridge gateway; set LOOPARR_EXECUTOR_BIND');
}

const bind = discoverBind();
if (bind === '0.0.0.0' || bind === '::' || bind === '[::]') {
  fail('Refusing to bind host executor to all interfaces');
}

const opencodeBin = process.env.LOOPARR_EXECUTOR_OPENCODE_BIN
  || process.env.OPENCODE_BIN
  || DEFAULT_OPENCODE_BIN;
if (!fs.existsSync(opencodeBin)) fail(`OpenCode binary not found: ${opencodeBin}`);
const kiloBin = process.env.LOOPARR_EXECUTOR_KILO_BIN || 'kilo';
const vibeBin = process.env.LOOPARR_EXECUTOR_VIBE_BIN || 'vibe';

// The kilo lane only resolves when the OpenCode server started below can read a
// config that declares the provider, so keep it in place before anything spawns.
let providerStatus;
try {
  providerStatus = ensureKiloProvider({ root: REPO_ROOT });
  process.stdout.write(`[host-executor] kilo provider ${providerStatus.status}: ${providerStatus.path}\n`);
} catch (error) {
  providerStatus = { status: 'error', path: path.join(REPO_ROOT, 'opencode.json'), error: error.message };
  process.stderr.write(`[host-executor] kilo provider config error: ${error.message}\n`);
}

let projectsRoot;
try {
  projectsRoot = fs.realpathSync(process.env.LOOPARR_PROJECTS_ROOT || DEFAULT_PROJECTS_ROOT);
} catch {
  fail(`Projects root not found: ${process.env.LOOPARR_PROJECTS_ROOT || DEFAULT_PROJECTS_ROOT}`);
}

function envInt(name, fallback) {
  const parsed = Number.parseInt(process.env[name] || '', 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

// Image builds are queued here instead of running inside an agent step: they
// need the machine that owns the projects tree (local disk, the big volume),
// they are minutes long, and the engine only has one worker slot to lose.
const BUILD_STATE_DIR = path.join(REPO_ROOT, '.looparr', 'builds');
const buildQueue = createBuildQueue({
  stateFile: path.join(BUILD_STATE_DIR, 'queue.json'),
  logDir: path.join(BUILD_STATE_DIR, 'logs'),
  minMemMb: envInt('LOOPARR_BUILD_MIN_MEM_MB', 1200),
  timeoutMs: envInt('LOOPARR_BUILD_TIMEOUT_MS', 30 * 60 * 1000),
  onEvent: (event) => {
    const job = event.job || {};
    if (event.type === 'build-start') {
      process.stdout.write(`[host-executor] build start ${job.id} ${job.command} in ${job.cwd}\n`);
    } else if (event.type === 'build-finish') {
      process.stdout.write(`[host-executor] build ${job.status} ${job.id} exit=${job.exitCode} ${job.error || ''}\n`);
    } else if (event.type === 'build-waiting-memory') {
      process.stdout.write(`[host-executor] build ${job.id} waiting for memory: ${event.availableMb} MB available < ${event.minMemMb} MB required\n`);
    }
  }
});

// Only image builds are accepted: everything else an agent can still run itself
// in the step, and a generic shell queue would be a second remote executor.
function buildArgvAllowed(argv) {
  if (!Array.isArray(argv) || !argv.length) return false;
  if (argv[0] !== 'docker') return false;
  const rest = argv.slice(1);
  if (rest[0] === 'build' || rest[0] === 'buildx') return true;
  return rest[0] === 'compose' && rest.includes('build');
}

function buildJobFromBody(body) {
  const argv = Array.isArray(body && body.argv) ? body.argv.map((part) => String(part)) : [];
  if (!buildArgvAllowed(argv)) {
    throw new Error('only `docker build` / `docker compose build` can be queued');
  }
  if (!body || typeof body.cwd !== 'string' || !body.cwd.trim()) throw new Error('cwd is required');
  let cwd;
  try {
    cwd = fs.realpathSync(path.resolve(body.cwd));
  } catch {
    throw new Error('cwd does not exist');
  }
  if (!isInside(projectsRoot, cwd)) throw new Error('cwd is outside the allowed projects root');
  const project = typeof body.project === 'string' && body.project.trim()
    ? body.project.trim().slice(0, 120)
    : path.basename(cwd);
  return {
    project,
    cwd,
    argv,
    requestedBy: typeof body.requestedBy === 'string' ? body.requestedBy.trim().slice(0, 80) : ''
  };
}

const activeRuns = new Map();
const replacingRuns = new Map();
const authSessions = new Map();
let attachFlag = null;
let attachProbed = false;
let serverPromise = null;
let managedServer = null;

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// Remote hosts are reached with the same key the host executor already uses for
// git, so no password is ever prompted: batch mode turns a missing key into a
// clean failure instead of a hung step.
const SSH_BASE_OPTIONS = [
  '-o', 'BatchMode=yes',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=4'
];

function sshArgs(host, { attempts = 1, connectTimeout } = {}) {
  const timeout = Number.isInteger(connectTimeout) ? connectTimeout : host.connectTimeoutSeconds;
  const args = [...SSH_BASE_OPTIONS, '-o', `ConnectTimeout=${timeout}`, '-o', `ConnectionAttempts=${Math.max(1, attempts)}`];
  if (host.port && host.port !== 22) args.push('-p', String(host.port));
  if (host.identityFile) args.push('-i', host.identityFile);
  args.push('-T');
  return args;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function remotePidPath(runKey) {
  return `"$HOME/.looparr/run-${runKey}.pid"`;
}

// The remote wrapper writes its own pid before exec, so the pid file names the
// CLI process itself and cancel can signal the whole tree. requireMount guards
// a dropped sshfs mount: without it the run would edit an empty directory that
// looks like the project.
function remoteRunScript({ host, cwd, command, args, runKey, envFile = '' }) {
  const steps = [];
  if (host.requireMount) {
    steps.push(`mountpoint -q -- ${shellQuote(host.projectsRoot)} || { printf 'LOOPARR_MOUNT_MISSING %s\\n' ${shellQuote(host.projectsRoot)} >&2; exit 97; }`);
  }
  steps.push('mkdir -p "$HOME/.looparr"');
  steps.push(`cd ${shellQuote(cwd)} || { printf 'LOOPARR_CWD_MISSING %s\\n' ${shellQuote(cwd)} >&2; exit 97; }`);
  if (envFile) {
    steps.push(`if [ -f ${shellQuote(envFile)} ]; then set -a; . ${shellQuote(envFile)}; set +a; fi`);
  }
  steps.push(`printf '%s' "$$" > ${remotePidPath(runKey)}`);
  steps.push(`exec ${shellQuote(command)}${args.length ? ` ${args.map(shellQuote).join(' ')}` : ''}`);
  return steps.join('\n');
}

function cancelRemoteScript(runKey) {
  const pidPath = remotePidPath(runKey);
  return [
    `if [ -f ${pidPath} ]; then`,
    `pid=$(cat ${pidPath})`,
    `if [ -n "$pid" ]; then`,
    'pkill -TERM -P "$pid" 2>/dev/null || true',
    'kill -TERM "$pid" 2>/dev/null || true',
    'sleep 1',
    'pkill -KILL -P "$pid" 2>/dev/null || true',
    'kill -KILL "$pid" 2>/dev/null || true',
    'fi',
    `rm -f ${pidPath}`,
    'fi'
  ].join('\n');
}

function runSsh(host, script, timeoutMs, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('ssh', [...sshArgs(host, options), `${host.user}@${host.address}`, script], {
        cwd: projectsRoot,
        env: process.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      resolve({ ok: false, code: null, out: '', err: error.message });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ ok: false, code: null, out, err: err || 'ssh timed out' });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => finish({ ok: false, code: null, out, err: error.message }));
    child.on('close', (code) => finish({ ok: code === 0, code, out, err }));
  });
}

async function cancelRemoteRun(host, runKey) {
  await runSsh(host, cancelRemoteScript(runKey), 10000, { attempts: 2 });
}

function localRunnerAvailable(bin) {
  if (!bin) return false;
  if (bin.includes('/')) return fs.existsSync(bin);
  try {
    return spawnSync('sh', ['-c', `command -v ${shellQuote(bin)}`], { timeout: 3000, stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

// Health only asks whether a CLI and the projects tree are present. It never
// runs `--version`: freebuff downloads ~49 MB on that flag, and a health poll
// must stay read-only.
function parseRemoteHealth(out) {
  const health = { mount: '', runners: {}, load: '', cpu: '', mem: '', swap: '', drive: '', temp: '' };
  for (const rawLine of String(out).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const index = line.indexOf('=');
    if (index < 0) continue;
    const key = line.slice(0, index);
    const value = line.slice(index + 1).trim();
    if (key === 'mount') health.mount = value;
    else if (key === 'load') health.load = value;
    else if (key === 'cpu') health.cpu = value;
    else if (key === 'mem') health.mem = value;
    else if (key === 'swap') health.swap = value;
    else if (key === 'drive') health.drive = value;
    else if (key === 'temp') health.temp = value;
    else if (hostsLib.RUNNERS.includes(key)) health.runners[key] = value && value !== 'none' ? value : '';
  }
  return health;
}

// Read-only usage stats (percent 0-100, or "unknown"). Fast enough for the
// health poll's 14s budget and safe on minimal Pi hosts: every command degrades
// to "unknown" when its tool or /proc entry is missing. Never mutating.
function statsProbeLines(root) {
  const q = shellQuote(root || projectsRoot);
  return [
    // Two traps here, and both read as a pegged 100%:
    // - sh arithmetic is integer, so 1-(idle/total) truncated to 0 on any host
    //   that was not 100% idle. The percentage is scaled before the division.
    // - iowait is not idle, but on the Pi hosts (sshfs, SD card) it often is
    //   most of the sample, so it is counted with idle like top/htop do.
    // Window is 0.5s: CONFIG_HZ=100 puts ~50 jiffies in it, a 2% step.
    `printf 'cpu='; set -- $(head -n1 /proc/stat); t1=0; for v in $2 $3 $4 $5 $6 $7 $8; do t1=$((t1+v)); done; i1=$(( $5 + $6 )); sleep 0.5; set -- $(head -n1 /proc/stat); t2=0; for v in $2 $3 $4 $5 $6 $7 $8; do t2=$((t2+v)); done; i2=$(( $5 + $6 )); if [ "$t2" -gt "$t1" ]; then echo $((100-100*(i2-i1)/(t2-t1))); else echo unknown; fi`,
    `printf 'mem='; awk '/^MemTotal/{t=$2}/^MemAvailable/{a=$2;f=1}END{if(t>0&&f)printf "%d\\n",100*(1-a/t);else print "unknown"}' /proc/meminfo`,
    `printf 'swap='; awk '/^SwapTotal/{t=$2}/^SwapFree/{f=$2}END{if(t>0)printf "%d\\n",100*(1-f/t);else print "unknown"}' /proc/meminfo`,
    `printf 'drive='; df -P -- ${q} 2>/dev/null | awk 'NR==2{gsub(/%/,"");print $5;f=1}END{if(!f)print "unknown"}'`,
    `printf 'temp='; t=$(cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | head -n1); if [ -n "$t" ]; then echo $((t/1000)); else printf 'unknown\\n'; fi`
  ].join('\n');
}

let healthCache = { at: 0, value: null };

async function probeHost(host) {
  const checkedAt = new Date().toISOString();
  if (host.transport !== 'ssh') {
    const runners = {
      opencode: localRunnerAvailable(opencodeBin) ? opencodeBin : '',
      kilo: localRunnerAvailable(kiloBin) ? kiloBin : '',
      vibe: localRunnerAvailable(vibeBin) ? vibeBin : ''
    };
    let stats = {};
    try {
      const local = spawnSync('sh', ['-c', statsProbeLines(projectsRoot)], { timeout: 4000, encoding: 'utf8' });
      stats = parseRemoteHealth(local.stdout || '');
    } catch { stats = {}; }
    return {
      ok: true, checkedAt, detail: 'local', mount: 'ok', runners,
      cpu: stats.cpu || 'unknown', mem: stats.mem || 'unknown', swap: stats.swap || 'unknown',
      drive: stats.drive || 'unknown', temp: stats.temp || 'unknown'
    };
  }
  if (!hostsLib.isUsableHost(host)) {
    return { ok: false, checkedAt, detail: 'host is missing address, user, or projectsRoot', mount: '', runners: {} };
  }
  const probe = [
    `printf 'mount='; if mountpoint -q -- ${shellQuote(host.projectsRoot)}; then printf 'ok\\n'; else printf 'missing\\n'; fi`,
    'for b in opencode kilo vibe; do printf "%s=" "$b"; command -v "$b" || printf none; printf "\\n"; done',
    'printf "load="; cut -d" " -f1 /proc/loadavg',
    statsProbeLines(host.projectsRoot)
  ].join('\n');
  // Two short connects: the link to the Pi drops the first SYN often, and a
  // health poll must stay fast enough for the UI's 15s relay timeout.
  const result = await runSsh(host, probe, 14000, { attempts: 2, connectTimeout: 4 });
  if (!result.ok) {
    const detail = (result.err || '').trim().split(/\r?\n/).slice(-1)[0] || 'ssh failed';
    return { ok: false, checkedAt, detail, mount: '', runners: {} };
  }
  const health = parseRemoteHealth(result.out);
  const missingMount = host.requireMount && health.mount !== 'ok';
  const available = Object.entries(health.runners).filter(([, bin]) => Boolean(bin)).map(([id]) => id);
  return {
    ok: !missingMount && available.length > 0,
    checkedAt,
    detail: missingMount
      ? `projects mount missing at ${host.projectsRoot}`
      : (available.length ? `ssh ok · load ${health.load || '?'}` : 'no CLI found on host'),
    mount: health.mount,
    load: health.load,
    cpu: health.cpu || 'unknown',
    mem: health.mem || 'unknown',
    swap: health.swap || 'unknown',
    drive: health.drive || 'unknown',
    temp: health.temp || 'unknown',
    runners: health.runners
  };
}

async function hostsReport({ refresh = false } = {}) {
  if (!refresh && healthCache.value && Date.now() - healthCache.at < 15000) return healthCache.value;
  const config = hostsLib.readHosts();
  const hosts = [];
  for (const host of config.list) {
    hosts.push({
      name: host.name,
      label: host.label,
      transport: host.transport,
      address: host.address,
      user: host.user,
      port: host.port,
      projectsRoot: host.projectsRoot,
      requireMount: host.requireMount,
      runners: host.runners.slice(),
      health: await probeHost(host)
    });
  }
  const value = { ok: true, defaultHost: config.defaultHost, path: config.path, error: config.error, hosts };
  healthCache = { at: Date.now(), value };
  return value;
}

function normalizeRunner(value) {
  if (value === undefined || value === null || value === '') return 'opencode';
  if (typeof value !== 'string') throw new Error('runner must be a string');
  const runner = value.trim().toLowerCase();
  if (!RUNNERS.has(runner)) throw new Error(`unknown runner: ${value}`);
  return runner;
}

function normalizeModel(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('model must be a string');
  const model = value.trim();
  if (!model) return '';
  if (model.includes(',') || model.length > 200 || /\s/.test(model) || /[\u0000-\u001f\u007f]/.test(model) || model.startsWith('-')) {
    throw new Error('model is invalid');
  }
  return model;
}

function authorized(req) {
  const header = req.headers.authorization || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  const expected = Buffer.from(token);
  const actual = Buffer.from(supplied);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function probeUrl(url) {
  try {
    const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(1000) });
    await response.arrayBuffer();
    return response.ok;
  } catch {
    return false;
  }
}

function waitForServer(child, url) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const tick = async () => {
      if (await probeUrl(url)) return resolve();
      if (child && child.exitCode !== null) return reject(new Error('opencode serve exited before becoming ready'));
      if (Date.now() > deadline) return reject(new Error('opencode serve did not become ready in 15s'));
      setTimeout(tick, 250);
    };
    tick();
  });
}

function getAttachFlag() {
  if (attachProbed) return attachFlag;
  attachProbed = true;
  try {
    const help = execFileSync(opencodeBin, ['run', '--help'], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    // Legacy builds take an explicit attach URL; modern builds connect to the
    // background service themselves, and their `--server` URL requires a server
    // password we do not have, so it exits 1. Prefer no attach flag there.
    attachFlag = /^\s+--attach\b/m.test(help) ? '--attach' : '';
  } catch {
    attachFlag = '--attach';
  }
  return attachFlag;
}

async function ensureServer(env = process.env) {
  if (serverPromise) {
    try {
      const cached = await serverPromise;
      if (await probeUrl(cached)) return cached;
      process.stderr.write('[opencode] cached server is unreachable; starting a new one\n');
    } catch { /* the cached start failed; retry below */ }
    serverPromise = null;
  }
  serverPromise = (async () => {
    let lastError = null;
    for (let offset = 0; offset < OPENCODE_PORT_ATTEMPTS; offset += 1) {
      const candidate = opencodeServerPort + offset;
      if (candidate > 65535) break;
      const url = serverUrl(candidate);
      // A server we did not start cannot be trusted to carry this repo's config,
      // so it is skipped rather than reused.
      if (await probeUrl(url)) {
        process.stdout.write(`[opencode] port ${candidate} is served by a process this executor does not own; trying the next port\n`);
        continue;
      }
      const child = spawn(opencodeBin, ['serve', '--port', String(candidate)], {
        cwd: REPO_ROOT,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      child.stdout.on('data', (chunk) => {
        process.stdout.write(`[opencode] ${chunk.toString()}`);
      });
      child.stderr.on('data', (chunk) => {
        process.stderr.write(`[opencode] ${chunk.toString()}`);
      });
      child.once('exit', (code, signal) => {
        if (managedServer === child) {
          managedServer = null;
          // Drop the cached URL with the process: otherwise the next run keeps
          // retrying this closed port (ECONNREFUSED) instead of starting a new
          // server.
          serverPromise = null;
        }
        process.stderr.write(`[opencode] serve exited (code=${code}, signal=${signal || 'none'}, port=${candidate})\n`);
      });
      try {
        await waitForServer(child, url);
      } catch (error) {
        lastError = error;
        process.stderr.write(`[opencode] server on port ${candidate} failed: ${error.message}\n`);
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        continue;
      }
      managedServer = child;
      process.stdout.write(`[opencode] serving ${url} from ${REPO_ROOT}\n`);
      return url;
    }
    throw new Error(lastError ? lastError.message : `no free OpenCode port from ${opencodeServerPort} to ${opencodeServerPort + OPENCODE_PORT_ATTEMPTS - 1}`);
  })();
  try {
    return await serverPromise;
  } catch (error) {
    serverPromise = null;
    throw error;
  }
}

function frame(res, value) {
  if (res.destroyed || res.writableEnded) return;
  res.write(`${JSON.stringify(value)}\n`);
}

function bridgeOpenRouterKey(payload, host) {
  if (!payload || host.transport === 'ssh') return '';
  const key = typeof payload.openrouterApiKey === 'string' ? payload.openrouterApiKey.trim() : '';
  if (!key || key.length > 256 || /[\r\n]/.test(key)) return '';
  return key;
}

function validateRun(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('payload must be an object');
  if (typeof payload.runKey !== 'string' || !payload.runKey) throw new Error('runKey is required');
  if (payload.runKey.length > MAX_RUN_KEY_LENGTH || !RUN_KEY_PATTERN.test(payload.runKey)) {
    throw new Error('runKey is invalid');
  }
  if (typeof payload.prompt !== 'string' || !payload.prompt.trim()) throw new Error('prompt is required');

  const cwd = fs.realpathSync(path.resolve(payload.cwd || ''));
  if (!isInside(projectsRoot, cwd)) throw new Error('cwd is outside the allowed projects root');

  const files = Array.isArray(payload.files) ? payload.files : [];
  const checkedFiles = files.map((file) => {
    if (typeof file !== 'string' || !file) throw new Error('files must be strings');
    const resolved = path.resolve(cwd, file);
    if (!isInside(cwd, resolved)) throw new Error('file is outside the project directory');
    const real = fs.realpathSync(resolved);
    if (!isInside(cwd, real)) throw new Error('file resolves outside the project directory');
    return real;
  });

  const config = hostsLib.readHosts();
  const hostName = hostsLib.hostName(payload.host);
  const host = (hostName && config.hosts[hostName]) || config.hosts[config.defaultHost];
  if (!host) throw new Error('unknown host');
  if (!hostsLib.isUsableHost(host)) throw new Error(`host ${host.name} is missing address, user, or projectsRoot`);
  const remoteCwd = host.transport === 'ssh' ? hostsLib.remotePath(host, cwd, projectsRoot) : '';
  const remoteFiles = host.transport === 'ssh'
    ? checkedFiles.map((file) => hostsLib.remotePath(host, file, projectsRoot))
    : [];

  const model = normalizeModel(payload.model);
  const runner = normalizeRunner(payload.runner);
  if (!hostsLib.hostSupportsRunner(host, runner)) {
    throw new Error(`runner ${runner} is not available on host ${host.name}`);
  }
  const projectId = typeof payload.projectId === 'string' && payload.projectId.trim()
    ? payload.projectId.trim().slice(0, 128)
    : '';
  const sessionId = normalizeOpenCodeSessionId(payload.sessionId);
  const sessionInvalid = typeof payload.sessionId === 'string' && payload.sessionId.trim() !== '' && !sessionId;
  return {
    prompt: payload.prompt,
    cwd,
    files: checkedFiles,
    remoteFiles,
    remoteCwd,
    host,
    model,
    runner,
    runKey: payload.runKey,
    projectId,
    sessionId,
    sessionInvalid,
    openrouterApiKey: bridgeOpenRouterKey(payload, host)
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function terminateEntry(entry) {
  const child = entry.child;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.kill('SIGTERM');
  const exited = await Promise.race([
    closed.then(() => true),
    wait(CHILD_TERMINATE_TIMEOUT_MS).then(() => false)
  ]);
  if (!exited && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await closed;
  }
  // Killing the local ssh only drops the transport; the remote CLI keeps
  // running unless it is told to stop.
  if (typeof entry.cancelRemote === 'function') {
    try {
      await entry.cancelRemote();
    } catch { /* the host may already be gone */ }
  }
}

function stripAnsi(text) {
  return text
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '');
}

// Remove anything that looks like credential material before it reaches a
// browser. The device code is surfaced through the parsed `code` field, never
// by dumping raw pty output.
function redactTokens(text) {
  return text
    .replace(/\b(?:sk|pk|rk|ak)[-_][A-Za-z0-9]{8,}/g, '[redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|bearer)\b\s*[:=]?\s*[A-Za-z0-9._-]{8,}/gi, '$1=[redacted]')
    .replace(/\b[A-Za-z0-9._-]{40,}\b/g, '[redacted]');
}

function isSpinnerFrame(line) {
  return /^\s*[\u280b\u280d\u2819\u2839\u283c\u2834\u2832\u2837\u2836\u2827\u25d0\u25d3\u25d1\u25d2]/.test(line);
}

function cleanLogLine(rawLine) {
  let line = stripAnsi(rawLine).replace(/\u0008/g, '');
  line = redactTokens(line).replace(/\s+$/g, '');
  if (!line.trim()) return '';
  if (isSpinnerFrame(line)) return '';
  return line.length > 500 ? line.slice(0, 500) : line;
}

function pushAuthLog(session, chunk) {
  for (const rawLine of String(chunk).split(/\r\n|\r|\n/)) {
    const line = cleanLogLine(rawLine);
    if (!line) continue;
    session.log.push(line);
    if (session.log.length > AUTH_LOG_MAX_LINES) {
      session.log.splice(0, session.log.length - AUTH_LOG_MAX_LINES);
    }
  }
}

function authRunnerFromPath(url) {
  const pathOnly = String(url || '').split('?')[0];
  const match = pathOnly.match(/^\/auth\/([^/]+)\/(login|status|cancel)$/);
  if (!match) return null;
  if (!RUNNERS.has(match[1])) return { error: 'unknown runner' };
  return { runner: match[1] };
}

function authStateFor(session) {
  if (!session) return 'idle';
  return session.state;
}

// Auth sessions are keyed by (host, runner): the same Kilo runner on `local`,
// `smolpp-ai`, and `raspberrypi` must not collide, and a block recorded on one
// host is signed in on that host. A missing host means the local machine.
function authSessionKey(host, runner) {
  return `${host}|${runner}`;
}

function resolveAuthHost(value) {
  const config = hostsLib.readHosts();
  const raw = typeof value === 'string' ? value.trim() : '';
  const name = raw ? hostsLib.hostName(raw) : hostsLib.LOCAL_HOST;
  const host = name ? config.hosts[name] : null;
  if (!host) {
    const error = new Error(raw ? `unknown host: ${raw}` : 'unknown host');
    error.status = 400;
    throw error;
  }
  return host;
}

function authHostFromQuery(url) {
  try {
    return new URL(String(url || ''), 'http://localhost').searchParams.get('host') || '';
  } catch {
    return '';
  }
}

async function readJsonAllowEmpty(req) {
  try {
    return await readJson(req);
  } catch (error) {
    if (error && /invalid JSON body/.test(error.message)) return {};
    throw error;
  }
}

// The remote wrapper writes its own pid before exec, so cancel can signal the
// whole remote process tree (the pty `script` and the CLI under it).
function remoteAuthPidPath(key) {
  const safe = String(key).replace(/[^A-Za-z0-9._-]/g, '-');
  return `"$HOME/.looparr/auth-${safe}.pid"`;
}

function cancelPidScript(pidPath) {
  return [
    `if [ -f ${pidPath} ]; then`,
    `pid=$(cat ${pidPath})`,
    'if [ -n "$pid" ]; then',
    'pkill -TERM -P "$pid" 2>/dev/null || true',
    'kill -TERM "$pid" 2>/dev/null || true',
    'sleep 1',
    'pkill -KILL -P "$pid" 2>/dev/null || true',
    'kill -KILL "$pid" 2>/dev/null || true',
    'fi',
    `rm -f ${pidPath}`,
    'fi'
  ].join('\n');
}

function remoteAuthScript({ command, key }) {
  return [
    'mkdir -p "$HOME/.looparr"',
    `printf '%s' "$$" > ${remoteAuthPidPath(key)}`,
    `exec script -qec ${shellQuote(command)} /dev/null`
  ].join('\n');
}

function buildKiloLoginCommand(bin) {
  const resolved = bin || kiloBin;
  const quoted = /\s/.test(resolved) ? `'${resolved}'` : resolved;
  return `${quoted} auth login -p kilo -m "${KILO_AUTH_METHOD}"`;
}

function startAuthSession(runner, host, res) {
  const remote = host.transport === 'ssh';
  const bin = remote ? (host.bins.kilo || 'kilo') : kiloBin;
  const command = buildKiloLoginCommand(bin);
  const key = authSessionKey(host.name, runner);
  let child;
  let cancelRemote = null;
  try {
    if (remote) {
      const script = remoteAuthScript({ command, key });
      child = spawn('ssh', [...sshArgs(host, { attempts: 3 }), `${host.user}@${host.address}`, script], {
        cwd: projectsRoot,
        env: process.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      cancelRemote = () => runSsh(host, cancelPidScript(remoteAuthPidPath(key)), 10000, { attempts: 2 });
    } else {
      child = spawn('script', ['-qec', command, '/dev/null'], {
        cwd: REPO_ROOT,
        env: process.env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    }
  } catch (error) {
    return sendJson(res, 500, { error: error.message });
  }

  const session = {
    runner,
    host: host.name,
    hostLabel: host.label,
    authKey: key,
    child,
    cancelRemote,
    state: 'starting',
    url: null,
    code: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    reason: '',
    log: [],
    raw: '',
    timer: null,
    finalized: false
  };
  authSessions.set(key, session);
  pushAuthLog(session, remote
    ? `[host-executor] $ ssh ${host.user}@${host.address} script -qec '${command}' /dev/null\n`
    : `[host-executor] $ script -qec '${command}' /dev/null\n`);

  const ingest = (chunk) => {
    const text = chunk.toString();
    session.raw = (session.raw + text).slice(-AUTH_RAW_MAX_CHARS);
    const clean = stripAnsi(session.raw);
    if (!session.url) {
      const urlMatch = clean.match(KILO_AUTH_URL_RE);
      if (urlMatch) {
        session.url = urlMatch[1];
        if (session.state === 'starting') session.state = 'waiting';
      }
    }
    if (!session.code) {
      const codeMatch = clean.match(KILO_AUTH_CODE_RE);
      if (codeMatch) session.code = codeMatch[1];
    }
    pushAuthLog(session, text);
  };
  child.stdout.on('data', ingest);
  child.stderr.on('data', ingest);
  child.on('error', (error) => {
    pushAuthLog(session, `[host-executor] ${error.message}\n`);
    finalizeAuthSession(session, 1, null);
  });
  child.on('close', (code, signal) => {
    finalizeAuthSession(session, Number.isInteger(code) ? code : 1, signal || null);
  });

  session.timer = setTimeout(() => {
    if (session.finalized) return;
    session.reason = 'login timed out';
    pushAuthLog(session, '[host-executor] login timed out\n');
    session.state = 'failed';
    session.finishedAt = new Date().toISOString();
    session.finalized = true;
    terminateAuthSession(session).catch(() => {});
  }, LOGIN_TIMEOUT_MS);
  session.timer.unref?.();

  return sendJson(res, 200, {
    state: session.state,
    host: session.host,
    hostLabel: session.hostLabel,
    url: session.url,
    code: session.code,
    startedAt: session.startedAt
  });
}

function finalizeAuthSession(session, code, signal) {
  if (session.finalized) return;
  session.finalized = true;
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  session.finishedAt = new Date().toISOString();
  if (session.state === 'authorized') return;
  if (code === 0 && !signal) {
    session.state = 'authorized';
    session.reason = '';
    return;
  }
  session.state = 'failed';
  if (!session.reason) {
    const lastLine = session.log.length ? session.log[session.log.length - 1] : '';
    session.reason = lastLine || `login exited with code ${code}`;
  }
}

async function terminateAuthSession(session) {
  const child = session.child;
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = new Promise((resolve) => child.once('close', resolve));
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
    const exited = await Promise.race([
      closed.then(() => true),
      wait(CHILD_TERMINATE_TIMEOUT_MS).then(() => false)
    ]);
    if (!exited && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      await closed;
    }
  }
  // Killing the local ssh only drops the transport; the remote pty/CLI keeps
  // running unless the remote pid file is signalled too.
  if (typeof session.cancelRemote === 'function') {
    try {
      await session.cancelRemote();
    } catch { /* the host may already be gone */ }
  }
}

function runnerHasActiveRun(runner, host) {
  for (const entry of activeRuns.values()) {
    if (entry.runner === runner && (entry.host || hostsLib.LOCAL_HOST) === host) return true;
  }
  return false;
}

async function handleAuthLogin(req, res, runner) {
  if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
  let body;
  try {
    body = await readJsonAllowEmpty(req);
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
  let host;
  try {
    host = resolveAuthHost(body && body.host);
  } catch (error) {
    return sendJson(res, error.status || 400, { error: error.message });
  }
  if (!hostsLib.hostSupportsRunner(host, runner)) {
    return sendJson(res, 400, { error: `runner ${runner} is not available on host ${host.name}` });
  }
  const key = authSessionKey(host.name, runner);
  const existing = authSessions.get(key);
  if (existing && (existing.state === 'starting' || existing.state === 'waiting')) {
    return sendJson(res, 409, { error: 'a login session is already running for this runner' });
  }
  if (runnerHasActiveRun(runner, host.name)) {
    return sendJson(res, 409, { error: 'runner has an active step; finish or cancel it before signing in' });
  }
  return startAuthSession(runner, host, res);
}

function handleAuthStatus(req, res, runner) {
  if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
  let host;
  try {
    host = resolveAuthHost(authHostFromQuery(req.url));
  } catch (error) {
    return sendJson(res, error.status || 400, { error: error.message });
  }
  const session = authSessions.get(authSessionKey(host.name, runner));
  if (!session) {
    return sendJson(res, 200, {
      state: 'idle',
      host: host.name,
      hostLabel: host.label,
      url: null,
      code: null,
      startedAt: null,
      finishedAt: null,
      log: []
    });
  }
  return sendJson(res, 200, {
    state: authStateFor(session),
    host: session.host,
    hostLabel: session.hostLabel,
    url: session.url,
    code: session.code,
    startedAt: session.startedAt,
    finishedAt: session.finishedAt,
    log: session.log.slice()
  });
}

async function handleAuthCancel(req, res, runner) {
  if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
  let body;
  try {
    body = await readJsonAllowEmpty(req);
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
  let host;
  try {
    host = resolveAuthHost(body && body.host);
  } catch (error) {
    return sendJson(res, error.status || 400, { error: error.message });
  }
  const session = authSessions.get(authSessionKey(host.name, runner));
  const running = session && (session.state === 'starting' || session.state === 'waiting');
  if (!running) {
    return sendJson(res, 200, { ok: true, cancelled: false, host: host.name, hostLabel: host.label });
  }
  session.finalized = true;
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  session.state = 'failed';
  session.reason = 'cancelled';
  session.finishedAt = new Date().toISOString();
  pushAuthLog(session, '[host-executor] login cancelled\n');
  await terminateAuthSession(session);
  return sendJson(res, 200, { ok: true, cancelled: true, host: host.name, hostLabel: host.label });
}

async function replaceActiveRun(runKey, res) {
  for (;;) {
    const pending = replacingRuns.get(runKey);
    if (pending) {
      await pending.promise;
      continue;
    }

    let release = null;
    let released = false;
    const record = { promise: null, release: null };
    record.promise = new Promise((resolve) => {
      release = () => {
        if (released) return;
        released = true;
        if (replacingRuns.get(runKey) === record) replacingRuns.delete(runKey);
        resolve();
      };
    });
    record.release = release;
    replacingRuns.set(runKey, record);

    const previous = activeRuns.get(runKey);
    if (!previous) return release;
    try {
      frame(res, { stream: 'err', text: '[host-executor] previous run for this key is being replaced\n' });
      previous.finish(137);
      await terminateEntry(previous);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }
}

async function handleRun(req, res) {
  if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
  let payload;
  try {
    payload = validateRun(await readJson(req));
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }

  const remote = payload.host.transport === 'ssh';
  const openrouterApiKey = payload.openrouterApiKey || '';
  delete payload.openrouterApiKey;
  const childEnv = { ...process.env };
  if (remote) {
    delete childEnv.OPENROUTER_API_KEY;
  } else if (openrouterApiKey) {
    childEnv.OPENROUTER_API_KEY = openrouterApiKey;
  }
  let command;
  let args;
  let sessionCapture = null;
  let sessionFrame = '';
  if (payload.runner === 'kilo') {
    command = kiloBin;
    try {
      args = buildKiloArgs({ prompt: payload.prompt, files: payload.files, model: payload.model });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  } else if (payload.runner === 'vibe') {
    command = vibeBin;
    try {
      args = buildVibeArgs({ prompt: payload.prompt, files: payload.files, model: payload.model });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  } else if (remote) {
    // The remote OpenCode keeps its own service; this executor does not own it,
    // so the run gets no attach URL and always starts a fresh session.
    command = payload.host.bins.opencode || 'opencode';
    args = ['run', '--auto', '--format', 'json'];
    if (payload.sessionId) sessionFrame = '[host-executor] remote host starts a fresh session\n';
    payload.sessionId = '';
    if (payload.model) args.push('--model', payload.model);
    for (const file of payload.remoteFiles) args.push('--file', file);
    args.push(payload.prompt);
  } else {
    let serverUrl;
    try {
      serverUrl = await ensureServer(childEnv);
    } catch (error) {
      return sendJson(res, 500, { error: error.message });
    }
    const flag = getAttachFlag();
    args = ['run'];
    if (flag) args.push(flag, serverUrl);
    args.push('--auto', '--format', 'json');
    let resumeSessionId = '';
    if (payload.sessionInvalid) {
      sessionFrame = '[host-executor] session-invalid; starting fresh run\n';
    } else if (payload.sessionId) {
      if (opencodeSessionExists({ cwd: payload.cwd, sessionId: payload.sessionId, bin: opencodeBin })) {
        resumeSessionId = payload.sessionId;
        sessionFrame = `[host-executor] opencode run --session ${resumeSessionId} (resume)\n`;
      } else {
        sessionFrame = '[host-executor] session-missing; starting fresh run\n';
      }
    }
    if (resumeSessionId) args.push('--session', resumeSessionId);
    if (payload.model) args.push('--model', payload.model);
    for (const file of payload.files) args.push('--file', file);
    args.push(payload.prompt);
    command = opencodeBin;
    sessionCapture = createOpenCodeSessionCapture();
    payload.sessionId = resumeSessionId;
  }
  if (remote && payload.runner !== 'opencode') {
    command = payload.host.bins[payload.runner] || payload.runner;
  }

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'connection': 'keep-alive',
    'x-accel-buffering': 'no'
  });
  res.flushHeaders?.();
  if (sessionFrame) frame(res, { stream: 'err', text: sessionFrame });

  const releaseReplacement = await replaceActiveRun(payload.runKey, res);

  let child;
  try {
    if (remote) {
      const script = remoteRunScript({
        host: payload.host,
        cwd: payload.remoteCwd,
        command,
        args,
        runKey: payload.runKey,
        envFile: payload.runner === 'opencode'
          ? `${String(payload.remoteCwd).replace(/\/+$/, '')}/.env.openrouter-${payload.host.name}`
          : ''
      });
      // ConnectionAttempts rides out the flaky link to smolpp-ai (the host is
      // reached over wifi/mDNS and drops the first TCP connect often).
      child = spawn('ssh', [...sshArgs(payload.host, { attempts: 3 }), `${payload.host.user}@${payload.host.address}`, script], {
        cwd: projectsRoot,
        env: childEnv,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } else {
      child = spawn(command, args, {
        cwd: payload.cwd,
        env: childEnv,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    }
  } catch (error) {
    releaseReplacement();
    frame(res, { stream: 'err', text: `[host-executor] ${error.message}\n` });
    frame(res, { exit: 1 });
    if (!res.destroyed && !res.writableEnded) res.end();
    return;
  }

  let finished = false;
  const entry = {
    child,
    runKey: payload.runKey,
    runner: payload.runner,
    projectId: payload.projectId,
    cwd: payload.cwd,
    host: payload.host.name,
    startedAt: new Date().toISOString(),
    opencodeSessionId: payload.sessionId || '',
    cancelRemote: remote ? () => cancelRemoteRun(payload.host, payload.runKey) : null,
    finish: null
  };
  entry.finish = (code) => {
    if (finished) return;
    finished = true;
    if (activeRuns.get(payload.runKey) === entry) activeRuns.delete(payload.runKey);
    if (res.destroyed || res.writableEnded) return;
    frame(res, { exit: code });
    res.end();
  };
  activeRuns.set(payload.runKey, entry);
  releaseReplacement();

  child.stdout.on('data', (chunk) => {
    if (sessionCapture) {
      sessionCapture.push(chunk);
      const captured = sessionCapture.sessionId;
      if (captured) entry.opencodeSessionId = captured;
    }
    frame(res, { stream: 'out', text: chunk.toString() });
  });
  child.stderr.on('data', (chunk) => frame(res, { stream: 'err', text: chunk.toString() }));
  child.on('error', (error) => {
    frame(res, { stream: 'err', text: `[host-executor] ${error.message}\n` });
    entry.finish(1);
  });
  child.on('close', (code, signal) => {
    if (sessionCapture) {
      const captured = sessionCapture.finish();
      if (captured) entry.opencodeSessionId = captured;
    }
    if (finished) return;
    if (signal && code === null) {
      frame(res, { stream: 'err', text: `[host-executor] ${payload.runner} run terminated by ${signal}\n` });
    }
    entry.finish(Number.isInteger(code) ? code : 1);
  });
  req.on('aborted', () => {
    if (!finished) child.kill('SIGTERM');
  });
  res.on('close', () => {
    if (!finished && !res.writableEnded) {
      entry.finish(137);
      terminateEntry(entry).catch(() => {});
    }
  });
}

async function handleCancel(req, res) {
  if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
  let payload;
  try {
    payload = await readJson(req);
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
  if (!payload || typeof payload !== 'object') {
    return sendJson(res, 400, { error: 'payload must be an object' });
  }

  const runKey = typeof payload.runKey === 'string' && payload.runKey ? payload.runKey : '';
  const keepRunKey = typeof payload.keepRunKey === 'string' && payload.keepRunKey ? payload.keepRunKey : '';
  const projectId = typeof payload.projectId === 'string' && payload.projectId ? payload.projectId : '';
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? path.resolve(payload.cwd) : '';
  if (!runKey && !projectId && !cwd) {
    return sendJson(res, 400, { error: 'one of projectId, cwd, or runKey is required' });
  }

  const matches = [];
  for (const entry of activeRuns.values()) {
    if (keepRunKey && entry.runKey === keepRunKey) continue;
    const cwdMatch = Boolean(cwd && path.resolve(entry.cwd || '') === cwd);
    const matched = Boolean(
      (runKey && entry.runKey === runKey)
      || (projectId && entry.projectId === projectId)
      || cwdMatch
    );
    if (matched) matches.push(entry);
  }

  const cancelled = [];
  for (const entry of matches) {
    cancelled.push({ runKey: entry.runKey, projectId: entry.projectId || '' });
    entry.finish(137);
    await terminateEntry(entry);
  }
  return sendJson(res, 200, { ok: true, cancelled });
}

// Prod merge relay. Prod cannot run git or docker, so it asks the host executor
// (which shares the repo checkout and the Docker CLI) to merge a healed branch
// locally, then rebuild/recreate prod. The response is written before the
// detached restart is scheduled so the browser sees the 200 first.
async function handleSelfhealMerge(req, res) {
  if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
  let payload;
  try {
    payload = await readJson(req);
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
  if (!payload || typeof payload !== 'object') {
    return sendJson(res, 400, { error: 'payload must be an object' });
  }
  const projectId = typeof payload.projectId === 'string' ? payload.projectId : '';
  const branch = typeof payload.branch === 'string' ? payload.branch : '';
  if (!selfhealStatus.isValidProjectId(projectId)) {
    return sendJson(res, 400, { error: 'invalid projectId' });
  }

  // Operate only inside the fixed repo root; no caller-supplied paths.
  const check = selfhealStatus.validateMergeRequest(REPO_ROOT, projectId, { branch });
  if (!check.ok) return sendJson(res, check.status, { error: check.error });

  const repoRoot = REPO_ROOT;
  // Already-merged is idempotent-refused: nothing to do.
  const ancestor = spawnSyncGit(['merge-base', '--is-ancestor', branch, 'HEAD'], repoRoot);
  if (ancestor.status === 0) {
    const record = check.record;
    record.mergedAt = record.mergedAt || new Date().toISOString();
    selfhealStatus.writeStatus(repoRoot, record);
    return sendJson(res, 200, { ok: true, branch, mergeCommit: null, restart: 'already-merged' });
  }

  const merged = spawnSyncGit(
    ['merge', '--no-ff', '-m', `selfheal: merge ${branch}`, branch],
    repoRoot
  );
  if (merged.status !== 0) {
    // Conflict (or any merge failure): keep the branch, report 409.
    return sendJson(res, 409, { error: 'merge failed; branch kept for review', detail: String(merged.stderr || '').trim().slice(0, 300) });
  }
  const head = spawnSyncGit(['rev-parse', '--short', 'HEAD'], repoRoot);
  const mergeCommit = head.status === 0 ? String(head.stdout || '').trim() : '';

  // Mark the status file merged so prod hides the merge button after reconnect.
  const record = check.record;
  record.mergedAt = new Date().toISOString();
  record.exitCode = record.exitCode == null ? null : record.exitCode;
  selfhealStatus.writeStatus(repoRoot, record);

  // Send the response first; schedule the rebuild/restart detached after a short
  // delay so the prod container is not recreated mid-response.
  sendJson(res, 200, { ok: true, branch, mergeCommit, restart: 'scheduled' });

  scheduleRestart(repoRoot);
  process.stdout.write(`[host-executor] self-heal merge complete for ${projectId} on ${branch}; restart scheduled\n`);
}

function spawnSyncGit(args, cwd) {
  // Local helper to keep the merge logic readable; git only ever runs against
  // the fixed repo root.
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 60_000 });
}

function scheduleRestart(repoRoot) {
  // The rebuild recreates the prod container, so wait long enough for the 200 to
  // reach prod and the browser before tearing anything down. Restart execution is
  // delegated to restart-looparr.js, which runs compose outside the agent cgroup
  // when systemd-run --user is available.
  setTimeout(() => {
    try {
      const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'restart-looparr.js')], {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore'
      });
      child.unref();
    } catch (error) {
      process.stderr.write(`[host-executor] failed to schedule restart: ${error.message}\n`);
    }
  }, 5000).unref?.();
}

function handleBuilds(req, res) {
  return sendJson(res, 200, { ...buildQueue.status(), jobs: buildQueue.list() });
}

function handleBuildSubmit(req, res) {
  return readJson(req).then(
    (body) => {
      try {
        const job = buildQueue.enqueue(buildJobFromBody(body));
        return sendJson(res, 202, { job, status: buildQueue.status() });
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    },
    (error) => sendJson(res, 400, { error: error.message })
  );
}

const BUILD_ROUTE = /^\/build\/([^/?]+)(\/(cancel|hide))?$/;

function handleBuildRoute(req, res, match) {
  const id = decodeURIComponent(match[1]);
  const action = match[3] || '';
  if (action) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    const job = action === 'hide' ? buildQueue.hide(id) : buildQueue.cancel(id);
    return job ? sendJson(res, 200, { job }) : sendJson(res, 404, { error: 'unknown build' });
  }
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  const job = buildQueue.get(id);
  if (!job) return sendJson(res, 404, { error: 'unknown build' });
  return sendJson(res, 200, { job, log: buildQueue.tail(id) });
}

const server = http.createServer((req, res) => {
  if (req.url === '/health' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      projectsRoot,
      opencodeBin,
      kiloProvider: providerStatus.status,
      kiloProviderPath: providerStatus.path,
      runnerBinaries: { opencode: opencodeBin, kilo: kiloBin, vibe: vibeBin },
      hostsPath: hostsLib.HOSTS_PATH,
      hostsError: hostsLib.readHosts().error,
      builds: buildQueue.status()
    });
  }
  if (req.url.startsWith('/hosts') && req.method === 'GET') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const refresh = req.url.includes('refresh=1');
    return hostsReport({ refresh }).then(
      (report) => sendJson(res, 200, report),
      (error) => sendJson(res, 500, { error: error.message })
    );
  }
  if (req.url === '/active' && req.method === 'GET') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const active = Array.from(activeRuns.values(), (entry) => ({
      runKey: entry.runKey,
      runner: entry.runner || 'opencode',
      projectId: entry.projectId || '',
      cwd: entry.cwd || '',
      host: entry.host || 'local',
      startedAt: entry.startedAt,
      ...(entry.opencodeSessionId ? { opencodeSessionId: entry.opencodeSessionId } : {})
    }));
    return sendJson(res, 200, active);
  }
  if (req.url === '/run' && req.method === 'POST') {
    return handleRun(req, res);
  }
  if (req.url === '/cancel' && req.method === 'POST') {
    return handleCancel(req, res);
  }
  if (req.url === '/builds' && req.method === 'GET') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    return handleBuilds(req, res);
  }
  if (req.url === '/build' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    return handleBuildSubmit(req, res);
  }
  const buildMatch = BUILD_ROUTE.exec(req.url);
  if (buildMatch) {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    return handleBuildRoute(req, res, buildMatch);
  }
  if (req.url === '/selfheal/merge' && req.method === 'POST') {
    return handleSelfhealMerge(req, res);
  }
  const authRoute = authRunnerFromPath(req.url);
  if (authRoute && req.method) {
    if (authRoute.error) return sendJson(res, 400, { error: authRoute.error });
    const authPath = String(req.url).split('?')[0];
    if (req.method === 'POST') {
      if (authPath.endsWith('/login')) return handleAuthLogin(req, res, authRoute.runner);
      if (authPath.endsWith('/cancel')) return handleAuthCancel(req, res, authRoute.runner);
    }
    if (req.method === 'GET' && authPath.endsWith('/status')) {
      return handleAuthStatus(req, res, authRoute.runner);
    }
  }
  return sendJson(res, 404, { error: 'not found' });
});

server.listen(port, bind, () => {
  const address = server.address();
  const listeningPort = address && typeof address === 'object' ? address.port : port;
  process.stdout.write(`[host-executor] listening on http://${bind}:${listeningPort}\n`);
});

server.on('error', (error) => fail(`server error: ${error.message}`));

function shutdown() {
  buildQueue.close();
  for (const entry of activeRuns.values()) entry.child.kill('SIGTERM');
  for (const session of authSessions.values()) {
    session.finalized = true;
    if (session.timer) clearTimeout(session.timer);
    terminateAuthSession(session).catch(() => {});
  }
  if (managedServer) managedServer.kill('SIGTERM');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
