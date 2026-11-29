'use strict';

// Hosts config (.looparr/hosts.json) is read by both the server (validation and
// /api/hosts) and the host executor (which actually reaches the host). It lives
// under .looparr so it stays out of git and is edited without a rebuild.

const fs = require('fs');
const path = require('path');

const RUNNERS = ['opencode', 'kilo', 'vibe'];
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const LOCAL_HOST = 'local';
const DEFAULT_BUILD_ROOT = '/var/tmp/looparr-build';
const HOSTS_PATH = path.resolve(
  process.env.LOOPARR_HOSTS_PATH || path.join(__dirname, '..', '.looparr', 'hosts.json')
);

let cache = { mtimeMs: -1, size: -1, value: null };

function text(value, max) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : '';
}

function hostName(value) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return NAME_PATTERN.test(name) ? name : '';
}

// Host fields accept one name or an ordered comma list; the engine cycles
// through the list so steps spread over the configured machines.
function hostNameList(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const names = [];
  for (const entry of raw) {
    const name = hostName(entry);
    if (!name || names.includes(name)) continue;
    names.push(name);
  }
  return names;
}

function runnerList(value) {
  if (!Array.isArray(value)) return [];
  const ids = [];
  for (const entry of value) {
    const id = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
    if (!RUNNERS.includes(id) || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

function runnerBins(value) {
  const bins = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bins;
  for (const id of RUNNERS) {
    const bin = text(value[id], 4096);
    if (bin) bins[id] = bin;
  }
  return bins;
}

function normalizeHost(name, raw) {
  const validName = hostName(name);
  if (!validName || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const transport = raw.transport === 'ssh' ? 'ssh' : 'local';
  const port = Number(raw.port);
  const connectTimeout = Number(raw.connectTimeoutSeconds);
  const runners = runnerList(raw.runners);
  return {
    name: validName,
    label: text(raw.label, 80) || validName,
    transport,
    address: text(raw.address, 255),
    user: text(raw.user, 64),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22,
    identityFile: text(raw.identityFile, 4096),
    projectsRoot: text(raw.projectsRoot, 4096),
    // A dropped sshfs mount would otherwise let a run edit an empty directory
    // that looks like the project, so remote runs check the mount by default.
    requireMount: transport === 'ssh' ? raw.requireMount !== false : false,
    // Build output stays on this host's own disk, never on the sshfs mount.
    // /var/tmp rather than /tmp: /tmp is tmpfs on the Pi hosts, so a build
    // there would eat RAM (and vanish on reboot).
    buildRoot: transport === 'ssh' ? text(raw.buildRoot, 4096) || DEFAULT_BUILD_ROOT : '',
    connectTimeoutSeconds: Number.isInteger(connectTimeout) && connectTimeout > 0 && connectTimeout <= 120
      ? connectTimeout
      : 8,
    runners: runners.length ? runners : [...RUNNERS],
    bins: runnerBins(raw.bins)
  };
}

function localHost() {
  return normalizeHost(LOCAL_HOST, { label: 'Local host', transport: 'local' });
}

function readHosts(file = HOSTS_PATH) {
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch { /* missing hosts.json falls back to the local host */ }
  const mtimeMs = stat ? stat.mtimeMs : -1;
  const size = stat ? stat.size : -1;
  if (cache.value && cache.mtimeMs === mtimeMs && cache.size === size) return cache.value;

  const result = {
    path: file,
    error: '',
    defaultHost: LOCAL_HOST,
    hosts: { [LOCAL_HOST]: localHost() }
  };
  let raw = null;
  if (stat) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      result.error = `invalid hosts.json: ${error.message}`;
    }
  }
  const entries = raw && typeof raw === 'object' && raw.hosts && typeof raw.hosts === 'object' && !Array.isArray(raw.hosts)
    ? raw.hosts
    : {};
  for (const [name, entry] of Object.entries(entries)) {
    const host = normalizeHost(name, entry);
    if (host) result.hosts[host.name] = host;
  }
  const wanted = hostName(raw && raw.default);
  if (wanted && result.hosts[wanted]) result.defaultHost = wanted;
  result.list = Object.keys(result.hosts)
    .sort((a, b) => (a === LOCAL_HOST ? -1 : b === LOCAL_HOST ? 1 : a.localeCompare(b)))
    .map((name) => result.hosts[name]);

  cache = { mtimeMs, size, value: result };
  return result;
}

// Project list wins over the global list; both keep only hosts that still
// exist, and an empty or fully stale list falls back to the default host.
function resolveHostNames(config, { project, settings } = {}) {
  const hosts = config && config.hosts ? config.hosts : {};
  const projectNames = hostNameList(project && project.host);
  const names = (projectNames.length ? projectNames : hostNameList(settings && settings.host))
    .filter((name) => hosts[name]);
  if (names.length) return names;
  const fallback = config && config.defaultHost;
  return [fallback && hosts[fallback] ? fallback : LOCAL_HOST];
}

function resolveHostName(config, options) {
  return resolveHostNames(config, options)[0];
}

function isUsableHost(host) {
  if (!host) return false;
  if (host.transport !== 'ssh') return true;
  return Boolean(host.address && host.user && host.projectsRoot);
}

function hostSupportsRunner(host, runnerId) {
  if (!host) return false;
  const id = typeof runnerId === 'string' ? runnerId.trim().toLowerCase() : '';
  return Boolean(id) && host.runners.includes(id);
}

// The server and the executor both see the projects tree at the same absolute
// paths, so a remote run reuses the path below the projects root rather than
// inventing a second layout.
function remotePath(host, localCwd, localRoot) {
  if (!host || host.transport !== 'ssh') throw new Error('host is not a remote host');
  if (!host.projectsRoot) throw new Error(`host ${host.name} has no projectsRoot`);
  const root = path.resolve(String(localRoot || ''));
  const cwd = path.resolve(String(localCwd || ''));
  const relative = path.relative(root, cwd);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('cwd is outside the projects root');
  }
  if (!relative) return host.projectsRoot;
  return path.posix.join(host.projectsRoot, relative.split(path.sep).join('/'));
}

module.exports = {
  HOSTS_PATH,
  LOCAL_HOST,
  DEFAULT_BUILD_ROOT,
  RUNNERS,
  readHosts,
  hostName,
  hostNameList,
  normalizeHost,
  resolveHostNames,
  resolveHostName,
  isUsableHost,
  hostSupportsRunner,
  remotePath
};
