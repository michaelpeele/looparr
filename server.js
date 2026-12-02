'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');

const engine = require('./src/engine');
const bus = require('./src/events');
const configStore = require('./src/config');
const envSettings = require('./src/env-settings');
const planLib = require('./src/plan');
const iconLib = require('./src/icon');
const iconPngLib = require('./src/icon-png');
const widgetPayload = require('./src/widget-payload');
const { getRunner, listRunners } = require('./src/runners');
const hostsLib = require('./src/hosts');
const releaseLib = require('./src/release');
const { parseModelList } = require('./src/model-list');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const PROJECTS_ROOT = path.resolve(process.env.LOOPARR_PROJECTS_ROOT || '/home/michaelpeele/ai-projects');
const PLAN_FILE_PREFIXES = 'PLAN|plan|PROMPT|prompt|ANALYSIS|analysis|RESEARCH|research|INVESTIGATION|investigation|HANDOFF|handoff|PROGRESS|progress';
const PLAN_FILE_MAX_BYTES = 200000;
const PLAN_FILE_BASENAME = new RegExp(`^(?:${PLAN_FILE_PREFIXES})-[^/\\\\]+\\.md$`);
const PLAN_FILE_DIR_PREFIX = '.project_documents/';

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function rootRealPath() {
  try { return fs.realpathSync(PROJECTS_ROOT); } catch { return PROJECTS_ROOT; }
}

function normalizeRelativeDir(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: '' };
  if (typeof value !== 'string') return { ok: false, error: 'Directory must be a string' };
  if (value.includes('\0') || value.includes('\\')) return { ok: false, error: 'Invalid directory' };
  if (path.isAbsolute(value) || value.startsWith('/')) return { ok: false, error: 'Directory must be relative to the projects root' };
  const normalized = path.posix.normalize(value).replace(/\/+$/, '');
  return { ok: true, value: normalized === '.' ? '' : normalized };
}

function toRootRelative(rootReal, target) {
  if (!isInside(rootReal, target)) return null;
  return path.relative(rootReal, target).split(path.sep).join('/');
}

function resolveInsideRootDirectory(value, options = {}) {
  const { rejectSymlink = false } = options;
  const normalized = normalizeRelativeDir(value);
  if (!normalized.ok) return { ok: false, status: 400, error: normalized.error };

  const rootReal = rootRealPath();
  const candidate = path.resolve(rootReal, normalized.value || '.');
  if (!isInside(rootReal, candidate)) {
    return { ok: false, status: 400, error: 'Directory outside the projects root', rootReal };
  }

  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { ok: false, status: 404, error: 'Directory not found', rootReal, candidate };
    }
    return { ok: false, status: 400, error: 'Invalid directory', rootReal, candidate };
  }
  if (!isInside(rootReal, real)) {
    return { ok: false, status: 400, error: 'Directory outside the projects root', rootReal, candidate };
  }
  if (rejectSymlink && real !== candidate) {
    return { ok: false, status: 400, error: 'Directory outside the projects root', rootReal, candidate };
  }

  let stats;
  try {
    stats = fs.statSync(real);
  } catch {
    return { ok: false, status: 404, error: 'Directory not found', rootReal, candidate };
  }
  if (!stats.isDirectory()) {
    return { ok: false, status: 400, error: 'Not a directory', rootReal, candidate, real };
  }

  const relative = toRootRelative(rootReal, real);
  if (relative === null) {
    return { ok: false, status: 400, error: 'Directory outside the projects root', rootReal, candidate };
  }
  return { ok: true, rootReal, candidate, real, relative };
}

function validateFolderName(value) {
  if (typeof value !== 'string') return { ok: false, error: 'Folder name must be a string' };
  const name = value.trim();
  if (!name) return { ok: false, error: 'Folder name is required' };
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, error: 'Invalid folder name' };
  }
  return { ok: true, value: name };
}

function cleanupCreatedFolder(target, rootReal) {
  if (!isInside(rootReal, target)) return;
  try { fs.rmdirSync(target); } catch { /* best effort cleanup */ }
}

app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));
app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

function fail(res, status, message) {
  return res.status(status).json({ ok: false, error: message });
}

function findProject(id) {
  return engine.getState().projects.find((project) => project.id === id) || null;
}

function resolveProjectIcon(id) {
  const project = findProject(id);
  if (!project) return { ok: false, status: 404, error: 'Project not found' };
  const icon = engine.getIcon(id);
  if (!icon) return { ok: false, status: 404, error: 'No icon found' };
  if (!iconLib.isInside(project.path, icon.absolutePath)) {
    return { ok: false, status: 400, error: 'Invalid icon path' };
  }

  let projectReal;
  let iconReal;
  try {
    projectReal = fs.realpathSync(project.path);
    iconReal = fs.realpathSync(icon.absolutePath);
  } catch {
    return { ok: false, status: 404, error: 'Icon unavailable' };
  }
  if (!iconLib.isInside(projectReal, iconReal)) {
    return { ok: false, status: 400, error: 'Invalid icon path' };
  }

  return {
    ok: true,
    project,
    icon: { ...icon, absolutePath: iconReal, realPath: iconReal }
  };
}

function resolveProjectPlanFile(project, requestedPath) {
  if (typeof requestedPath !== 'string') return { ok: false, status: 400, error: 'path must be a string' };
  if (!requestedPath || requestedPath.includes('\0') || requestedPath.includes('\\') ||
      path.isAbsolute(requestedPath) || requestedPath.startsWith('/')) {
    return { ok: false, status: 400, error: 'Invalid plan file path' };
  }
  if (requestedPath.split('/').includes('..')) {
    return { ok: false, status: 400, error: 'Invalid plan file path' };
  }

  let rest = requestedPath;
  if (rest.startsWith('./')) rest = rest.slice(2);
  let relativeDir = '';
  if (rest.startsWith(PLAN_FILE_DIR_PREFIX)) {
    relativeDir = '.project_documents';
    rest = rest.slice(PLAN_FILE_DIR_PREFIX.length);
  }
  if (rest.startsWith('./')) rest = rest.slice(2);
  if (!rest || rest.includes('/') || !PLAN_FILE_BASENAME.test(rest)) {
    return { ok: false, status: 400, error: 'Invalid plan file path' };
  }

  let projectReal;
  try {
    projectReal = fs.realpathSync(project.path);
  } catch {
    return { ok: false, status: 404, error: 'Project directory not found' };
  }

  const candidateParent = path.resolve(projectReal, relativeDir || '.');
  if (!isInside(projectReal, candidateParent)) {
    return { ok: false, status: 400, error: 'Invalid plan file path' };
  }
  return {
    ok: true,
    projectReal,
    relativeDir,
    basename: rest,
    candidateParent,
    candidate: path.join(candidateParent, rest)
  };
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function parseBlockThreshold(value, fallback, label) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: fallback };
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 20) {
    return { ok: false, error: `${label} must be an integer between 1 and 20` };
  }
  return { ok: true, value: number };
}

function parseCooloffSeconds(value, fallback, label) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: fallback };
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 3600) {
    return { ok: false, error: `${label} must be an integer between 0 and 3600` };
  }
  return { ok: true, value: number };
}

function parseLiftScope(value, fallback, label) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: fallback };
  if (typeof value !== 'string') return { ok: false, error: `${label} must be a string` };
  const scope = value.trim();
  if (scope.length > 2000) return { ok: false, error: `${label} must be at most 2000 characters` };
  return { ok: true, value: scope };
}

function parseRepoUrl(value, label) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: '' };
  if (typeof value !== 'string') return { ok: false, error: `${label} must be a string` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: '' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `${label} must be an http(s) URL` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `${label} must be an http(s) URL` };
  }
  return { ok: true, value: trimmed };
}

function parseModel(value, fallback, label) {
  return parseModelList(value, fallback, label);
}

// Runner fields accept one id or an ordered comma list; every id must be a
// registered runner so a stale id cannot be stored.
function parseRunner(value, fallback) {
  const parsed = parseModelList(value, fallback, 'Runner');
  if (!parsed.ok) return parsed;
  const ids = String(parsed.value || '').split(',').map((id) => id.trim()).filter(Boolean);
  for (const id of ids) {
    if (!getRunner(id)) return { ok: false, error: `Unknown runner: ${id}` };
  }
  return { ok: true, value: ids.join(',') };
}

// An empty host means "inherit/global default"; otherwise the value is an
// ordered comma list and every name must exist in .looparr/hosts.json so a typo
// cannot silently run on the wrong machine.
function parseHost(value, fallback) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: fallback };
  const text = Array.isArray(value) ? value.join(',') : value;
  if (typeof text !== 'string') return { ok: false, error: 'Host must be a string' };
  const config = hostsLib.readHosts();
  const names = [];
  for (const entry of text.split(',')) {
    const name = entry.trim().toLowerCase();
    if (!name) continue;
    if (!config.hosts[name]) return { ok: false, error: `Unknown host: ${entry.trim()}` };
    if (!names.includes(name)) names.push(name);
  }
  return { ok: true, value: names.join(',') };
}

const MODEL_PHASE_FIELDS = [
  { field: 'seedModel', label: 'Seed model' },
  { field: 'analyzeModel', label: 'Analyze model' },
  { field: 'implementModel', label: 'Implement model' },
  { field: 'planModel', label: 'Plan model' }
];

function applyModelPhaseFields(body, target) {
  for (const { field, label } of MODEL_PHASE_FIELDS) {
    const parsed = parseModel(body[field], '', label);
    if (!parsed.ok) return parsed;
    if (parsed.value !== undefined) target[field] = parsed.value;
  }
  return { ok: true };
}

const MODEL_ROTATION_FIELDS = [
  { field: 'modelRotation', label: 'Model rotation' },
  { field: 'seedRotation', label: 'Seed rotation' },
  { field: 'analyzeRotation', label: 'Analyze rotation' },
  { field: 'implementRotation', label: 'Implement rotation' },
  { field: 'planRotation', label: 'Plan rotation' },
  { field: 'runnerRotation', label: 'Runner rotation' }
];

function applyRotationFields(body, target, allowNull = false) {
  for (const { field, label } of MODEL_ROTATION_FIELDS) {
    if (body[field] === undefined) continue;
    if (body[field] === null) {
      if (!allowNull) return { ok: false, error: `${label} must be a boolean` };
      target[field] = null;
      continue;
    }
    if (typeof body[field] !== 'boolean') {
      return { ok: false, error: `${label} must be a boolean` };
    }
    target[field] = body[field];
  }
  return { ok: true };
}

// Sprint/phase fields (DESIGN R7). Shaped like config.js normalization but
// rejecting instead of silently defaulting, per route style.
const SPRINT_MODES = ['off', 'serial', 'parallel'];

function parseSprintMode(value) {
  if (value === undefined) return { ok: true };
  if (!SPRINT_MODES.includes(value)) return { ok: false, error: 'sprintMode must be off, serial, or parallel' };
  return { ok: true, value };
}

function parseSprints(value) {
  if (value === undefined) return { ok: true };
  if (!Array.isArray(value) || value.length > 50) return { ok: false, error: 'sprints must be an array of at most 50 entries' };
  const normalized = [];
  const seen = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.name !== 'string' || !entry.name.trim()) {
      return { ok: false, error: 'Each sprint needs a non-empty name' };
    }
    const name = entry.name.trim().slice(0, 80);
    let id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim().slice(0, 80) : '';
    if (!id) id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || name.toLowerCase();
    if (seen.has(id)) return { ok: false, error: `Duplicate sprint id: ${id}` };
    seen.add(id);
    normalized.push({ id, name });
  }
  return { ok: true, value: normalized };
}

function parseSprintTestCommand(value) {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string' || !value.trim()) return { ok: false, error: 'sprintTestCommand must be a non-empty string' };
  if (value.length > 500) return { ok: false, error: 'sprintTestCommand must be at most 500 characters' };
  return { ok: true, value: value.trim() };
}

function applySprintFields(body, target) {
  const mode = parseSprintMode(body.sprintMode);
  if (!mode.ok) return mode;
  if (mode.value !== undefined) target.sprintMode = mode.value;
  const sprints = parseSprints(body.sprints);
  if (!sprints.ok) return sprints;
  if (sprints.value !== undefined) target.sprints = sprints.value;
  const testCommand = parseSprintTestCommand(body.sprintTestCommand);
  if (!testCommand.ok) return testCommand;
  if (testCommand.value !== undefined) target.sprintTestCommand = testCommand.value;
  for (const field of ['sprintsParallel', 'sprintDeployMain']) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'boolean') return { ok: false, error: `${field} must be a boolean` };
    target[field] = body[field];
  }
  return { ok: true };
}

const PROMPT_TEMPLATE_FIELDS = configStore.PROMPT_TEMPLATE_FIELDS;

app.get('/api/state', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(engine.getState());
});

function releaseRepoRoot() {
  const override = process.env.LOOPARR_RELEASE_REPO;
  if (override && String(override).trim()) return path.resolve(override);
  const sourceRoot = path.resolve(__dirname);
  if (fs.existsSync(path.join(sourceRoot, '.git'))) return sourceRoot;
  // The published image has no .git directory, but compose mounts the host
  // projects tree at the same absolute path. Use that checkout so the card
  // reflects the real tag/commitsAhead instead of an empty repository.
  const hostedRoot = path.resolve(PROJECTS_ROOT, 'looparr');
  if (fs.existsSync(path.join(hostedRoot, '.git'))) return hostedRoot;
  return sourceRoot;
}

app.get('/api/release', (req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json(releaseLib.getReleaseState(releaseRepoRoot()));
});

app.post('/api/release', (req, res) => {
  const increment = req.body && req.body.increment;
  if (increment !== 'minor' && increment !== 'major') {
    return fail(res, 400, 'increment must be minor or major');
  }
  if (releaseLib.hasRunningWork(engine.getState())) {
    return fail(res, 409, 'tasks-running');
  }
  const result = releaseLib.publishRelease({ repoRoot: releaseRepoRoot(), increment });
  if (!result.ok) {
    return fail(res, result.busy ? 409 : 500, result.error || 'Release failed');
  }
  releaseLib.invalidateReleaseCache(releaseRepoRoot());
  return res.json({ ok: true, tag: result.tag });
});

// Card payload for native clients (the iOS Scriptable widget). Labels, colors
// and the retry countdown are built here so an installed widget follows card
// changes without a script re-copy.
app.get('/api/widget', async (req, res) => {
  const raw = req.query?.project ?? req.query?.name ?? req.query?.path ?? '';
  const needle = typeof raw === 'string' ? raw : '';
  const state = engine.getState();

  // The widget mirrors the Home page, so it needs the same host health and
  // build queue sources. Both relays are best-effort: a missing executor still
  // renders the card and home sections with unknown/down host data.
  const [hostsResult, buildsResult] = await Promise.allSettled([
    authExecutorFetch('/hosts'),
    relayBuildExecutor('/builds')
  ]);
  const reported = hostsResult.status === 'fulfilled' && hostsResult.value.ok
    && hostsResult.value.body && Array.isArray(hostsResult.value.body.hosts)
    ? hostsResult.value.body.hosts
    : [];
  const healthByName = new Map();
  for (const host of reported) {
    if (host && host.name) healthByName.set(host.name, host.health || {});
  }
  const hosts = hostsLib.readHosts().list.map((host) => ({
    name: host.name,
    label: host.label,
    health: healthByName.get(host.name) || { ok: null }
  }));
  const builds = buildsResult.status === 'fulfilled' && buildsResult.value.status === 200
    && buildsResult.value.body && !buildsResult.value.body.error
    ? buildsResult.value.body
    : {};

  const payload = widgetPayload.buildPayload(state.projects, { project: needle, hosts, builds });
  if (!payload.project && needle.trim()) return fail(res, 404, 'Project not found');
  res.set('Cache-Control', 'no-store');
  return res.json(payload);
});

app.get('/api/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  if (res.flushHeaders) res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  res.write('retry: 3000\n\n');
  send('state', engine.getState());

  const onState = (state) => send('state', state);
  const onLog = (entry) => send('log', entry);
  bus.on('state', onState);
  bus.on('log', onLog);

  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
  req.on('close', () => {
    clearInterval(heartbeat);
    bus.off('state', onState);
    bus.off('log', onLog);
  });
});

app.post('/api/projects', (req, res) => {
  const body = req.body || {};
  const rawPath = String(body.path || '').trim();
  if (!rawPath) return fail(res, 400, 'Project path is required');

  let projectPath;
  try {
    projectPath = path.resolve(rawPath.replace(/^~(?=\/)/, process.env.HOME || '~'));
  } catch {
    return fail(res, 400, 'Invalid project path');
  }

  let stats;
  try {
    stats = fs.statSync(projectPath);
  } catch {
    return fail(res, 400, `Directory does not exist: ${projectPath}`);
  }
  if (!stats.isDirectory()) return fail(res, 400, `Not a directory: ${projectPath}`);

  const runnerParsed = parseRunner(body.runner, engine.getState().settings.globalRunner);
  if (!runnerParsed.ok) return fail(res, 400, runnerParsed.error);
  const selected = runnerParsed.value;

  const hostParsed = parseHost(body.host, '');
  if (!hostParsed.ok) return fail(res, 400, hostParsed.error);

  const model = parseModel(body.model, '', 'Model');
  if (!model.ok) return fail(res, 400, model.error);
  const modelFields = { model: model.value };
  const phaseModels = applyModelPhaseFields(body, modelFields);
  if (!phaseModels.ok) return fail(res, 400, phaseModels.error);
  const rotations = applyRotationFields(body, modelFields, true);
  if (!rotations.ok) return fail(res, 400, rotations.error);

  const threshold = parseBlockThreshold(body.blockThreshold, null, 'Block threshold');
  if (!threshold.ok) return fail(res, 400, threshold.error);
  const cooloff = parseCooloffSeconds(body.cooloffSeconds, null, 'Cooloff');
  if (!cooloff.ok) return fail(res, 400, cooloff.error);
  const temporaryLift = parseLiftScope(body.temporaryLiftScope, '', 'Temporary lift scope');
  if (!temporaryLift.ok) return fail(res, 400, temporaryLift.error);
  const permanentLift = parseLiftScope(body.permanentLift, '', 'Permanent lift');
  if (!permanentLift.ok) return fail(res, 400, permanentLift.error);
  const sprintFields = {};
  const sprintParsed = applySprintFields(body, sprintFields);
  if (!sprintParsed.ok) return fail(res, 400, sprintParsed.error);

  if (body.autoResumeOnStart !== undefined && typeof body.autoResumeOnStart !== 'boolean') {
    return fail(res, 400, 'autoResumeOnStart must be a boolean');
  }

  const name = String(body.name || '').trim() || path.basename(projectPath);
  try {
    const project = engine.addProject({
      name,
      path: projectPath,
      runner: selected,
      host: hostParsed.value || '',
      ...modelFields,
      blockThreshold: threshold.value,
      cooloffSeconds: cooloff.value,
      temporaryLiftScope: temporaryLift.value,
      permanentLift: permanentLift.value,
      autoResumeOnStart: body.autoResumeOnStart,
      ...sprintFields
    });
    return res.status(201).json({ ok: true, project });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

app.get('/api/folders', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const dir = resolveInsideRootDirectory(req.query?.dir, { rejectSymlink: true });
  if (!dir.ok) return fail(res, dir.status, dir.error);

  let entries;
  try {
    entries = fs.readdirSync(dir.real, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return fail(res, 404, 'Directory not found');
    return fail(res, 400, 'Unable to read directory');
  }

  const folders = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const folderPath = path.join(dir.real, entry.name);
      return { name: entry.name, path: folderPath, relative: toRootRelative(dir.rootReal, folderPath) };
    })
    .sort((a, b) => {
      const natural = a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      if (natural) return natural;
      return a.name.localeCompare(b.name) || a.relative.localeCompare(b.relative);
    });

  const relative = dir.relative;
  const parent = relative === '' ? null : (relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '');
  return res.json({ ok: true, root: dir.rootReal, current: dir.real, relative, parent, folders });
});

app.post('/api/folders', (req, res) => {
  const body = req.body || {};
  const name = validateFolderName(body.name);
  if (!name.ok) return fail(res, 400, name.error);

  const dir = resolveInsideRootDirectory(body.dir, { rejectSymlink: true });
  if (!dir.ok) return fail(res, dir.status, dir.error);

  const target = path.join(dir.real, name.value);
  if (!isInside(dir.rootReal, target)) return fail(res, 400, 'Folder outside the projects root');

  let existing;
  try {
    existing = fs.lstatSync(target);
  } catch (error) {
    if (error.code !== 'ENOENT') return fail(res, 400, 'Unable to inspect folder path');
  }
  if (existing) return fail(res, 409, 'Folder already exists');

  try {
    fs.mkdirSync(target);
  } catch (error) {
    if (error.code === 'EEXIST') return fail(res, 409, 'Folder already exists');
    return fail(res, 400, 'Unable to create folder');
  }

  let createdReal;
  try {
    createdReal = fs.realpathSync(target);
  } catch {
    cleanupCreatedFolder(target, dir.rootReal);
    return fail(res, 400, 'Unable to create folder');
  }
  if (!isInside(dir.rootReal, createdReal)) {
    cleanupCreatedFolder(target, dir.rootReal);
    return fail(res, 400, 'Folder outside the projects root');
  }
  const createdRelative = toRootRelative(dir.rootReal, createdReal);
  if (createdRelative === null) {
    cleanupCreatedFolder(target, dir.rootReal);
    return fail(res, 400, 'Folder outside the projects root');
  }

  return res.status(201).json({
    ok: true,
    folder: {
      name: name.value,
      path: createdReal,
      relative: createdRelative,
      parent: dir.relative
    }
  });
});

app.patch('/api/projects/:id', (req, res) => {
  const body = req.body || {};
  const patch = {};
  const model = parseModel(body.model, '', 'Model');
  if (!model.ok) return fail(res, 400, model.error);
  if (model.value !== undefined) patch.model = model.value;
  const phaseModels = applyModelPhaseFields(body, patch);
  if (!phaseModels.ok) return fail(res, 400, phaseModels.error);
  const rotations = applyRotationFields(body, patch, true);
  if (!rotations.ok) return fail(res, 400, rotations.error);
  if (body.runner !== undefined) {
    const runner = parseRunner(body.runner, '');
    if (!runner.ok) return fail(res, 400, runner.error);
    patch.runner = runner.value;
  }
  if (body.host !== undefined) {
    const host = parseHost(body.host, '');
    if (!host.ok) return fail(res, 400, host.error);
    patch.host = host.value;
  }
  if (body.autoResumeOnStart !== undefined) {
    if (typeof body.autoResumeOnStart !== 'boolean') {
      return fail(res, 400, 'autoResumeOnStart must be a boolean');
    }
    patch.autoResumeOnStart = body.autoResumeOnStart;
  }
  const threshold = parseBlockThreshold(body.blockThreshold, null, 'Block threshold');
  if (!threshold.ok) return fail(res, 400, threshold.error);
  if (threshold.value !== undefined) patch.blockThreshold = threshold.value;
  const cooloff = parseCooloffSeconds(body.cooloffSeconds, null, 'Cooloff');
  if (!cooloff.ok) return fail(res, 400, cooloff.error);
  if (cooloff.value !== undefined) patch.cooloffSeconds = cooloff.value;
  const temporaryLift = parseLiftScope(body.temporaryLiftScope, '', 'Temporary lift scope');
  if (!temporaryLift.ok) return fail(res, 400, temporaryLift.error);
  if (temporaryLift.value !== undefined) patch.temporaryLiftScope = temporaryLift.value;
  const permanentLift = parseLiftScope(body.permanentLift, '', 'Permanent lift');
  if (!permanentLift.ok) return fail(res, 400, permanentLift.error);
  if (permanentLift.value !== undefined) patch.permanentLift = permanentLift.value;
  const githubRepoUrl = parseRepoUrl(body.githubRepoUrl, 'GitHub repo URL');
  if (!githubRepoUrl.ok) return fail(res, 400, githubRepoUrl.error);
  if (githubRepoUrl.value !== undefined) patch.githubRepoUrl = githubRepoUrl.value;
  const dockerRepoUrl = parseRepoUrl(body.dockerRepoUrl, 'Docker repo URL');
  if (!dockerRepoUrl.ok) return fail(res, 400, dockerRepoUrl.error);
  if (dockerRepoUrl.value !== undefined) {
    patch.dockerRepoUrl = configStore.normalizedDockerRepoUrl(dockerRepoUrl.value);
  }
  if (body.path !== undefined) {
    const rawPath = String(body.path || '').trim();
    if (!rawPath) return fail(res, 400, 'Project path is required');
    let resolved;
    try {
      resolved = fs.realpathSync(path.resolve(rawPath.replace(/^~(?=\/)/, process.env.HOME || '~')));
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        return fail(res, 400, `Directory does not exist: ${rawPath}`);
      }
      return fail(res, 400, 'Invalid project path');
    }
    let pathStats;
    try {
      pathStats = fs.statSync(resolved);
    } catch {
      return fail(res, 400, `Directory does not exist: ${rawPath}`);
    }
    if (!pathStats.isDirectory()) return fail(res, 400, `Not a directory: ${rawPath}`);
    const current = findProject(req.params.id);
    if (!current) return fail(res, 404, 'Project not found');
    // A running project holds its old directory in a child process, so the path
    // is only editable while the project is stopped.
    if (current.active) return fail(res, 409, 'Stop the project before changing its path');
    const clash = engine.getState().projects.find(
      (project) => project.id !== req.params.id && path.resolve(project.path) === resolved
    );
    if (clash) return fail(res, 409, `Path already used by ${clash.name}`);
    patch.path = resolved;
  }
  const sprintParsed = applySprintFields(body, patch);
  if (!sprintParsed.ok) return fail(res, 400, sprintParsed.error);
  if (!Object.keys(patch).length) return fail(res, 400, 'No project fields to update');
  try {
    const project = engine.updateProject(req.params.id, patch);
    if (!project) return fail(res, 404, 'Project not found');
    return res.json({ ok: true, project });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

app.delete('/api/projects/:id', (req, res) => {
  const ok = engine.removeProject(req.params.id);
  if (!ok) return fail(res, 404, 'Project not found');
  return res.json({ ok: true });
});

for (const action of ['start', 'pause', 'stop']) {
  app.post(`/api/projects/:id/${action}`, (req, res) => {
    if (!findProject(req.params.id)) return fail(res, 404, 'Project not found');
    if (action === 'start') engine.start(req.params.id, { manual: true });
    else engine[action](req.params.id);
    return res.json({ ok: true });
  });
}

app.patch('/api/settings', (req, res) => {
  const body = req.body || {};
  const current = engine.getState().settings;
  const patch = {};

  if (body.maxConcurrent !== undefined) {
    const value = clampNumber(body.maxConcurrent, 0, 10000, current.maxConcurrent);
    patch.maxConcurrent = Math.floor(value);
  }
  if (body.mode !== undefined) {
    if (body.mode !== 'parallel' && body.mode !== 'roundrobin') {
      return fail(res, 400, 'Mode must be parallel or roundrobin');
    }
    patch.mode = body.mode;
  }
  if (body.globalRunner !== undefined) {
    const globalRunner = parseRunner(body.globalRunner, current.globalRunner);
    if (!globalRunner.ok) return fail(res, 400, globalRunner.error);
    patch.globalRunner = globalRunner.value;
  }
  if (body.host !== undefined) {
    const host = parseHost(body.host, current.host);
    if (!host.ok) return fail(res, 400, host.error);
    patch.host = host.value;
  }
  const model = parseModel(body.model, '', 'Model');
  if (!model.ok) return fail(res, 400, model.error);
  if (model.value !== undefined) patch.model = model.value;
  const phaseModels = applyModelPhaseFields(body, patch);
  if (!phaseModels.ok) return fail(res, 400, phaseModels.error);
  const rotations = applyRotationFields(body, patch);
  if (!rotations.ok) return fail(res, 400, rotations.error);
  if (body.rateLimitPauseSeconds !== undefined) {
    patch.rateLimitPauseSeconds = clampNumber(
      body.rateLimitPauseSeconds,
      5,
      600,
      current.rateLimitPauseSeconds
    );
  }
  if (body.cooloffSeconds !== undefined) {
    patch.cooloffSeconds = clampNumber(body.cooloffSeconds, 0, 3600, current.cooloffSeconds);
  }
  const threshold = parseBlockThreshold(body.blockThreshold, current.blockThreshold, 'Block threshold');
  if (!threshold.ok) return fail(res, 400, threshold.error);
  if (threshold.value !== undefined) patch.blockThreshold = threshold.value;
  const temporaryLift = parseLiftScope(
    body.temporaryLiftScope,
    current.temporaryLiftScope,
    'Temporary lift scope'
  );
  if (!temporaryLift.ok) return fail(res, 400, temporaryLift.error);
  if (temporaryLift.value !== undefined) patch.temporaryLiftScope = temporaryLift.value;
  const permanentLift = parseLiftScope(body.permanentLift, current.permanentLift, 'Permanent lift');
  if (!permanentLift.ok) return fail(res, 400, permanentLift.error);
  if (permanentLift.value !== undefined) patch.permanentLift = permanentLift.value;
  if (body.promptCliToolsNote !== undefined) {
    if (typeof body.promptCliToolsNote !== 'boolean') {
      return fail(res, 400, 'promptCliToolsNote must be a boolean');
    }
    patch.promptCliToolsNote = body.promptCliToolsNote;
  }
  if (body.stickyAddTaskRow !== undefined) {
    if (typeof body.stickyAddTaskRow !== 'boolean') {
      return fail(res, 400, 'stickyAddTaskRow must be a boolean');
    }
    patch.stickyAddTaskRow = body.stickyAddTaskRow;
  }
  if (body.paseoTransport !== undefined) {
    if (typeof body.paseoTransport !== 'boolean') {
      return fail(res, 400, 'paseoTransport must be a boolean');
    }
    patch.paseoTransport = body.paseoTransport;
  }
  if (body.handoffRecovery !== undefined) {
    if (typeof body.handoffRecovery !== 'boolean') {
      return fail(res, 400, 'handoffRecovery must be a boolean');
    }
    patch.handoffRecovery = body.handoffRecovery;
  }
  if (body.selfHealing !== undefined) {
    if (typeof body.selfHealing !== 'boolean') {
      return fail(res, 400, 'selfHealing must be a boolean');
    }
    patch.selfHealing = body.selfHealing;
  }
  if (body.showCardAccessRoute !== undefined) {
    if (typeof body.showCardAccessRoute !== 'boolean') {
      return fail(res, 400, 'showCardAccessRoute must be a boolean');
    }
    patch.showCardAccessRoute = body.showCardAccessRoute;
  }
  for (const { field, label, placeholders } of PROMPT_TEMPLATE_FIELDS) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'string') return fail(res, 400, `${label} must be a string`);
    const template = body[field];
    if (!template.trim()) return fail(res, 400, `${label} cannot be empty`);
    if (template.length > 20000) return fail(res, 400, `${label} must be at most 20000 characters`);
    for (const placeholder of placeholders) {
      if (!template.includes(placeholder)) return fail(res, 400, `${label} must include ${placeholder}`);
    }
    patch[field] = template;
  }

  try {
    return res.json({ ok: true, settings: engine.updateSettings(patch) });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

app.get('/api/projects/:id/plan', (req, res) => {
  const plan = engine.getPlan(req.params.id);
  if (!plan) return fail(res, 404, 'Project not found');
  res.set('Cache-Control', 'no-store');
  return res.json(plan);
});

app.put('/api/projects/:id/plan', (req, res) => {
  if (!findProject(req.params.id)) return fail(res, 404, 'Project not found');
  if (typeof req.body?.content !== 'string') return fail(res, 400, 'content must be a string');
  try {
    engine.writePlan(req.params.id, req.body.content, req.body.change);
    return res.json({ ok: true });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

app.post('/api/projects/:id/plan/archive', (req, res) => {
  const project = findProject(req.params.id);
  if (!project) return fail(res, 404, 'Project not found');
  const result = planLib.archivePlan(project.path);
  if (!result.ok) return fail(res, 400, result.error);
  return res.json(result);
});

app.get('/api/projects/:id/plan-file', (req, res) => {
  const project = findProject(req.params.id);
  if (!project) return fail(res, 404, 'Project not found');
  const target = resolveProjectPlanFile(project, req.query.path);
  if (!target.ok) return fail(res, target.status, target.error);

  let realFile;
  try {
    realFile = fs.realpathSync(target.candidate);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return fail(res, 404, 'Plan file not found');
    return fail(res, 400, 'Invalid plan file path');
  }
  if (!isInside(target.projectReal, realFile)) return fail(res, 400, 'Invalid plan file path');

  let stats;
  try {
    stats = fs.statSync(realFile);
  } catch {
    return fail(res, 404, 'Plan file not found');
  }
  if (!stats.isFile()) return fail(res, 400, 'Not a file');
  if (stats.size > PLAN_FILE_MAX_BYTES) return fail(res, 413, 'Plan file too large');

  try {
    const content = fs.readFileSync(realFile, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > PLAN_FILE_MAX_BYTES) return fail(res, 413, 'Plan file too large');
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, content });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

app.put('/api/projects/:id/plan-file', (req, res) => {
  const project = findProject(req.params.id);
  if (!project) return fail(res, 404, 'Project not found');
  if (typeof req.body?.content !== 'string') return fail(res, 400, 'content must be a string');
  if (Buffer.byteLength(req.body.content, 'utf8') > PLAN_FILE_MAX_BYTES) {
    return fail(res, 413, 'content must be at most 200000 bytes');
  }
  const target = resolveProjectPlanFile(project, req.query.path);
  if (!target.ok) return fail(res, target.status, target.error);

  let realParent;
  try {
    realParent = fs.realpathSync(target.candidateParent);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return fail(res, 404, 'Plan file directory not found');
    return fail(res, 400, 'Invalid plan file path');
  }
  if (!isInside(target.projectReal, realParent)) return fail(res, 400, 'Invalid plan file path');

  let parentStats;
  try {
    parentStats = fs.statSync(realParent);
  } catch {
    return fail(res, 404, 'Plan file directory not found');
  }
  if (!parentStats.isDirectory()) return fail(res, 400, 'Not a directory');

  const file = path.join(realParent, target.basename);
  let currentStats = null;
  try {
    currentStats = fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return fail(res, 400, 'Invalid plan file path');
  }
  if (currentStats?.isSymbolicLink()) {
    let linkedFile;
    try {
      linkedFile = fs.realpathSync(file);
    } catch {
      return fail(res, 400, 'Invalid plan file path');
    }
    if (!isInside(target.projectReal, linkedFile)) return fail(res, 400, 'Invalid plan file path');
    try {
      if (!fs.statSync(linkedFile).isFile()) return fail(res, 400, 'Not a file');
    } catch {
      return fail(res, 400, 'Invalid plan file path');
    }
  } else if (currentStats && !currentStats.isFile()) {
    return fail(res, 400, 'Not a file');
  }

  const temp = path.join(realParent, `.${target.basename}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temp, req.body.content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temp, file);
    return res.json({ ok: true });
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* best effort cleanup */ }
    return fail(res, 500, error.message);
  }
});

app.post('/api/projects/:id/tasks', (req, res) => {
  if (!findProject(req.params.id)) return fail(res, 404, 'Project not found');
  const index = Number(req.body?.index);
  if (!Number.isInteger(index) || index < 0) return fail(res, 400, 'index must be a non-negative integer');
  const result = engine.setTaskChecked(req.params.id, index, Boolean(req.body?.checked));
  if (!result.ok) return fail(res, 400, result.error || 'Could not update task');
  return res.json({ ok: true });
});

app.get('/api/projects/:id/answer', (req, res) => {
  const answer = engine.getAnswer(req.params.id);
  if (!answer) return fail(res, 404, 'Project not found');
  if (!answer.ok) return fail(res, 500, answer.error || 'Could not read answer');
  res.set('Cache-Control', 'no-store');
  return res.json(answer);
});

app.put('/api/projects/:id/answer', (req, res) => {
  if (!findProject(req.params.id)) return fail(res, 404, 'Project not found');
  if (typeof req.body?.content !== 'string') return fail(res, 400, 'content must be a string');
  // While the engine parks in waitingAnswer for the plan flow, the answer must
  // be non-empty: the questions+answers text becomes the planWrite handoff.
  if (engine.isWaitingForAnswer(req.params.id) && !req.body.content.trim()) {
    return fail(res, 400, 'Answer cannot be empty while the plan questions wait for an answer');
  }
  const answer = engine.writeAnswer(req.params.id, req.body.content);
  if (!answer.ok) return fail(res, 400, answer.error || 'Could not save answer');
  const advanced = engine.onAnswerSaved(req.params.id);
  if (!advanced.ok) return fail(res, advanced.status || 400, advanced.error || 'Could not advance plan');
  return res.json(answer);
});

app.post('/api/projects/:id/plan-confirm', (req, res) => {
  if (!findProject(req.params.id)) return fail(res, 404, 'Project not found');
  const result = engine.confirmPlan(req.params.id);
  if (!result.ok) return fail(res, result.status || 409, result.error || 'Could not confirm plan');
  return res.json({ ok: true });
});

// Idempotent manual end-of-sprint merge retry (R9): merges the sprint's task
// branches into looparr/sprint/<name>, local only. Mirrors the self-heal
// merge route style; also used to retry after a conflict is resolved.
app.post('/api/projects/:id/sprint/merge', (req, res) => {
  if (!findProject(req.params.id)) return fail(res, 404, 'Project not found');
  const sprintName = typeof req.body?.sprint === 'string' ? req.body.sprint.trim() : '';
  const result = engine.mergeSprintBranches(req.params.id, sprintName);
  if (!result.ok) return fail(res, result.status || 500, result.error || 'Could not merge sprint branches');
  return res.json(result);
});

app.post('/api/projects/:id/selfheal/merge', async (req, res) => {  if (!findProject(req.params.id)) return fail(res, 404, 'Project not found');
  // Dev checkout: the local engine owns the checkout and merges in-process.
  if (engine.selfHealingEnabled()) {
    const branch = req.body && typeof req.body.branch === 'string' ? req.body.branch : undefined;
    const result = engine.mergeHealerBranch(req.params.id, branch);
    if (!result.ok) return fail(res, result.status || 409, result.error || 'Could not merge self-heal branch');
    return res.json(result);
  }
  // Prod/viewer: no git or docker here. Validate the status file locally, then
  // relay the merge to the authenticated host executor. Prod cannot spawn a
  // healer; it only reflects the dev engine's status file.
  const selfhealStatus = require('./src/selfheal-status');
  const branch = req.body && typeof req.body.branch === 'string' ? req.body.branch : '';
  const check = selfhealStatus.validateMergeRequest(engine.selfhealRepoRoot(), req.params.id, { branch });
  if (!check.ok) return fail(res, check.status, check.error);
  const executorUrl = process.env.LOOPARR_EXECUTOR_URL || 'http://172.17.0.1:4187';
  const token = process.env.LOOPARR_EXECUTOR_TOKEN || '';
  if (!token) {
    return fail(res, 503, 'Host executor is not configured (LOOPARR_EXECUTOR_TOKEN missing)');
  }
  let relay;
  try {
    const upstream = await fetch(`${executorUrl.replace(/\/$/, '')}/selfheal/merge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ projectId: req.params.id, branch }),
      signal: AbortSignal.timeout(120_000)
    });
    relay = { status: upstream.status, body: await upstream.json().catch(() => null) };
  } catch (error) {
    return fail(res, 502, `Host executor unreachable: ${error.message}`);
  }
  if (!relay.body || relay.body.ok !== true) {
    return fail(res, relay.status || 502, (relay.body && relay.body.error) || 'Host executor rejected the merge');
  }
  return res.status(relay.status || 200).json(relay.body);
});

app.get('/api/projects/:id/icon', (req, res) => {
  const resolved = resolveProjectIcon(req.params.id);
  if (!resolved.ok) return fail(res, resolved.status, resolved.error);

  const icon = resolved.icon;
  const contentType = icon.mime || 'application/octet-stream';
  const headers = { 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff' };
  if (contentType === 'image/svg+xml') {
    headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
  }
  if (icon.version) headers.ETag = `"${icon.version}"`;
  res.set('Cache-Control', 'no-cache');
  res.set(headers);
  return res.sendFile(icon.absolutePath, { headers }, (error) => {
    if (!error) return;
    if (!res.headersSent) return fail(res, 404, 'Icon unavailable');
    if (!res.writableEnded) res.end();
  });
});

app.get('/api/projects/:id/icon.png', async (req, res) => {
  const resolved = resolveProjectIcon(req.params.id);
  if (!resolved.ok) return fail(res, resolved.status, resolved.error);

  let rendered;
  try {
    rendered = await iconPngLib.renderPng(resolved.icon);
  } catch {
    rendered = null;
  }
  if (!rendered) return fail(res, 404, 'Icon unavailable');

  const etag = `"${rendered.etag}"`;
  res.set({
    'Content-Type': 'image/png',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
    ETag: etag
  });
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  return res.status(200).send(rendered.buffer);
});

app.get('/api/runners', (req, res) => {
  res.json({ runners: listRunners() });
});

// Hosts come from .looparr/hosts.json; only the host executor can reach them,
// so it reports health and this route merges it for the UI.
app.get('/api/hosts', async (req, res) => {
  const config = hostsLib.readHosts();
  const relay = await authExecutorFetch(`/hosts${req.query && req.query.refresh ? '?refresh=1' : ''}`);
  const health = new Map();
  if (relay.ok && relay.body && Array.isArray(relay.body.hosts)) {
    for (const host of relay.body.hosts) health.set(host.name, host.health);
  }
  const hosts = config.list.map((host) => ({
    name: host.name,
    label: host.label,
    transport: host.transport,
    address: host.address,
    projectsRoot: host.projectsRoot,
    requireMount: host.requireMount,
    runners: host.runners.slice(),
    health: health.get(host.name) || {
      ok: null,
      checkedAt: '',
      detail: relay.ok ? 'health unavailable' : relay.error,
      runners: {}
    }
  }));
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, defaultHost: config.defaultHost, path: config.path, error: config.error, hosts });
});

// Client sign-in proxies (plan 03). The browser never sees
// LOOPARR_EXECUTOR_TOKEN: these routes add it and relay to the host executor.
// When the bridge is not configured we answer 503 so the home card hides
// instead of breaking the page (local dev without the executor).
const AUTH_CLIENTS = {
  kilo: { name: 'Kilo CLI', detail: 'Kilo Gateway', method: 'Kilo Gateway (Device Authorization)' }
};

function authExecutorConfig() {
  const executorUrl = (process.env.LOOPARR_EXECUTOR_URL || 'http://172.17.0.1:4187').replace(/\/$/, '');
  const token = process.env.LOOPARR_EXECUTOR_TOKEN || '';
  return { executorUrl, token };
}

function authClientKnown(runner) {
  return Object.prototype.hasOwnProperty.call(AUTH_CLIENTS, runner);
}

async function authExecutorFetch(route, { method = 'GET', body } = {}) {
  const { executorUrl, token } = authExecutorConfig();
  if (!token) {
    return { ok: false, status: 503, error: 'Host executor is not configured (LOOPARR_EXECUTOR_TOKEN missing)' };
  }
  try {
    const upstream = await fetch(`${executorUrl}${route}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(method === 'GET' ? 15_000 : 20_000)
    });
    const relayBody = await upstream.json().catch(() => null);
    return { ok: true, status: upstream.status, body: relayBody };
  } catch (error) {
    return { ok: false, status: 502, error: `Host executor unreachable: ${error.message}` };
  }
}

// Image builds run in the host executor's queue (one at a time, on the machine
// that owns the projects tree) instead of inside an agent step. These routes
// are the only way in from the UI or an agent, and they only forward the
// executor's own answer so the queue stays the single source of truth.
async function relayBuildExecutor(route, { method = 'GET', body } = {}) {
  const { executorUrl, token } = authExecutorConfig();
  if (!token) {
    return { status: 503, body: { ok: false, error: 'Host executor is not configured (LOOPARR_EXECUTOR_TOKEN missing)' } };
  }
  try {
    const response = await fetch(`${executorUrl}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = { error: text };
    }
    return { status: response.status, body: payload };
  } catch (error) {
    return { status: 502, body: { ok: false, error: `host executor unreachable: ${error.message}` } };
  }
}

function findProjectForBuild(body) {
  const key = String((body && (body.projectId || body.project)) || '').trim();
  if (!key) return null;
  const projects = engine.getState().projects;
  return projects.find((project) => project.id === key)
    || projects.find((project) => String(project.name || '').toLowerCase() === key.toLowerCase())
    || null;
}

app.get('/api/builds', async (req, res) => {
  const result = await relayBuildExecutor('/builds');
  return res.status(result.status).json(result.body);
});

app.post('/api/builds', async (req, res) => {
  const project = findProjectForBuild(req.body || {});
  if (!project) return fail(res, 404, 'Project not found');
  if (!Array.isArray(req.body && req.body.argv) || !req.body.argv.length) {
    return fail(res, 400, 'argv is required');
  }
  const result = await relayBuildExecutor('/build', {
    method: 'POST',
    body: {
      project: project.name || project.id,
      cwd: project.path,
      argv: req.body.argv.map((part) => String(part)),
      requestedBy: 'engine'
    }
  });
  return res.status(result.status).json(result.body);
});

app.get('/api/builds/:id', async (req, res) => {
  const result = await relayBuildExecutor(`/build/${encodeURIComponent(req.params.id)}`);
  return res.status(result.status).json(result.body);
});

app.post('/api/builds/:id/cancel', async (req, res) => {
  const result = await relayBuildExecutor(`/build/${encodeURIComponent(req.params.id)}/cancel`, { method: 'POST' });
  return res.status(result.status).json(result.body);
});

app.post('/api/builds/:id/hide', async (req, res) => {
  const result = await relayBuildExecutor(`/build/${encodeURIComponent(req.params.id)}/hide`, { method: 'POST' });
  return res.status(result.status).json(result.body);
});

app.get('/api/auth/clients', (req, res) => {
  const state = engine.getState();
  const blocked = Array.isArray(state.authFailures) ? state.authFailures : [];
  const { token } = authExecutorConfig();
  const hostLabels = new Map(
    (hostsLib.readHosts().list || []).map((host) => [host.name, host.label || host.name])
  );
  const clients = blocked.map((failure) => {
    const meta = AUTH_CLIENTS[failure.runnerId] || { name: failure.runnerLabel || failure.runnerId, detail: '' };
    const host = failure.host || hostsLib.LOCAL_HOST;
    return {
      runnerId: failure.runnerId,
      host,
      hostLabel: failure.hostLabel || hostLabels.get(host) || host,
      name: meta.name,
      detail: meta.detail,
      method: meta.method || '',
      at: failure.at,
      message: failure.message,
      hint: failure.hint
    };
  });
  return res.json({ ok: true, available: Boolean(token), clients });
});

app.post('/api/auth/:runner/login', async (req, res) => {
  const runner = String(req.params.runner || '').toLowerCase();
  if (!authClientKnown(runner)) return fail(res, 404, 'Unknown auth client');
  const host = req.body && typeof req.body.host === 'string' ? req.body.host : '';
  const relay = await authExecutorFetch(`/auth/${encodeURIComponent(runner)}/login`, { method: 'POST', body: host ? { host } : {} });
  if (!relay.ok) return fail(res, relay.status, relay.error);
  if (relay.status >= 400 || !relay.body) {
    return fail(res, relay.status || 502, (relay.body && relay.body.error) || 'Host executor rejected the sign-in request');
  }
  return res.status(relay.status || 200).json(relay.body);
});

app.get('/api/auth/:runner/status', async (req, res) => {
  const runner = String(req.params.runner || '').toLowerCase();
  if (!authClientKnown(runner)) return fail(res, 404, 'Unknown auth client');
  const host = req.query && typeof req.query.host === 'string' ? req.query.host : '';
  const query = host ? `?host=${encodeURIComponent(host)}` : '';
  const relay = await authExecutorFetch(`/auth/${encodeURIComponent(runner)}/status${query}`);
  if (!relay.ok) return fail(res, relay.status, relay.error);
  if (relay.status >= 400 || !relay.body) {
    return fail(res, relay.status || 502, (relay.body && relay.body.error) || 'Host executor rejected the status request');
  }
  return res.status(200).json(relay.body);
});

app.post('/api/auth/:runner/cancel', async (req, res) => {
  const runner = String(req.params.runner || '').toLowerCase();
  if (!authClientKnown(runner)) return fail(res, 404, 'Unknown auth client');
  const host = req.body && typeof req.body.host === 'string' ? req.body.host : '';
  const relay = await authExecutorFetch(`/auth/${encodeURIComponent(runner)}/cancel`, { method: 'POST', body: host ? { host } : {} });
  if (!relay.ok) return fail(res, relay.status, relay.error);
  if (relay.status >= 400 || !relay.body) {
    return fail(res, relay.status || 502, (relay.body && relay.body.error) || 'Host executor rejected the cancel request');
  }
  return res.status(200).json(relay.body);
});

// The browser calls this after the executor reports `authorized`. The persisted
// block is cleared only on that verified success, and only for the (runner, host)
// pair, so a second host's block and the card survive.
app.post('/api/auth/:runner/complete', async (req, res) => {
  const runner = String(req.params.runner || '').toLowerCase();
  if (!authClientKnown(runner)) return fail(res, 404, 'Unknown auth client');
  const host = req.body && typeof req.body.host === 'string' ? req.body.host : '';
  const query = host ? `?host=${encodeURIComponent(host)}` : '';
  const relay = await authExecutorFetch(`/auth/${encodeURIComponent(runner)}/status${query}`);
  if (!relay.ok) return fail(res, relay.status, relay.error);
  if (relay.status >= 400 || !relay.body) {
    return fail(res, relay.status || 502, (relay.body && relay.body.error) || 'Host executor rejected the completion request');
  }
  const cleared = relay.body.state === 'authorized';
  if (cleared) engine.authFailures.clear(runner, host || hostsLib.LOCAL_HOST);
  return res.json({ ok: true, cleared });
});

app.get('/api/env-settings', (req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, entries: envSettings.list() });
});

app.post('/api/env-settings/reveal', (req, res) => {
  const result = envSettings.reveal(req.body?.key);
  if (!result.ok) return fail(res, 400, result.error || 'Could not reveal value');
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, key: req.body.key, value: result.value });
});

app.patch('/api/env-settings', (req, res) => {
  const result = envSettings.update(req.body?.updates);
  if (!result.ok) return fail(res, 400, result.error || 'Could not update .env');
  return res.json({ ok: true, updated: result.updated, entries: result.entries });
});

app.post('/api/auto-resume/prepare', async (req, res, next) => {
  const reason = req.body?.reason === undefined ? 'planned-restart' : req.body.reason;
  if (reason !== 'planned-restart' && reason !== 'container-shutdown') {
    return fail(res, 400, 'Unknown auto-resume reason');
  }
  try {
    const result = await engine.prepareShutdownResume(reason);
    return res.json({ ok: true, ...result });
  } catch (error) {
    return next(error);
  }
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return fail(res, 404, 'Not found');
  return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.use((error, req, res, next) => {
  console.error('[looparr] request error:', error);
  if (res.headersSent) return next(error);
  return fail(res, 500, error.message || 'Internal server error');
});

engine.init();

const server = app.listen(PORT, HOST, () => {
  console.log(`[looparr] Dashboard running at http://${HOST}:${PORT}`);
});

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[looparr] Shutting down');
  try {
    await engine.prepareShutdownResume('container-shutdown');
  } catch (error) {
    console.error('[looparr] prepare shutdown resume failed:', error.message);
  }
  engine.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
