'use strict';

// Card presentation for native clients (the iOS Scriptable widget).
// Building the card here means a layout or wording change on the dashboard
// reaches already-installed widgets without re-copying script code to a phone.

const STATUS_STYLES = {
  idle:        { label: 'Idle',         bg: '#1E293B', text: '#CBD5E1', dot: '#94A3B8' },
  seed:        { label: 'Seed',         bg: '#0C2A44', text: '#38BDF8', dot: '#38BDF8' },
  analyze:     { label: 'Analyze',      bg: '#2A1F4A', text: '#A78BFA', dot: '#A78BFA' },
  implement:   { label: 'Implement',    bg: '#12372A', text: '#34D399', dot: '#34D399' },
  paused:      { label: 'Paused',       bg: '#3A2E10', text: '#FCD34D', dot: '#FBBF24' },
  rateLimited: { label: 'Rate Limited', bg: '#3B1D1D', text: '#FCA5A5', dot: '#F87171' },
  done:        { label: 'Done',         bg: '#12372A', text: '#6EE7B7', dot: '#34D399' },
  error:       { label: 'Error',        bg: '#3B1D1D', text: '#FCA5A5', dot: '#F87171' }
};

const SETUP_STYLE = { label: 'Setup Needed', bg: '#3A2E10', text: '#FCD34D', dot: '#FBBF24' };
const FALLBACK_STYLE = { label: 'Unknown', bg: '#1E293B', text: '#CBD5E1', dot: '#94A3B8' };

// Phase labels mirror the dashboard's STATUS table. The widget only needs the
// label, so the server owns this copy just like the status badge styles.
const PHASE_LABELS = {
  idle: 'Idle',
  seed: 'Seed',
  planQuestions: 'Plan Questions',
  planWrite: 'Plan Write',
  waitingAnswer: 'Waiting for Answer',
  waitingConfirm: 'Plan ready for review',
  analyze: 'Analyze',
  implement: 'Implement',
  paused: 'Paused',
  rateLimited: 'Rate Limited',
  done: 'Done',
  error: 'Error',
  setup: 'Setup Needed'
};

const USAGE_FIELDS = ['temp', 'cpu', 'mem', 'swap', 'drive'];

function isPlanSetup(project) {
  return Boolean(project && project.error && String(project.error).indexOf('plan.md:') === 0);
}

function statusStyle(project) {
  if (isPlanSetup(project)) return { ...SETUP_STYLE };
  const status = String((project && project.status) || 'idle');
  const found = STATUS_STYLES[status];
  if (found) return { ...found };
  return { ...FALLBACK_STYLE, label: status };
}

// "opencode · omniroute/auto/coding". Active steps win; idle cards fall back to
// the persisted last runner, then the configured runner list and effective
// model, matching the dashboard card.
function runnerModelText(project) {
  const runners = String(project.activeRunner || project.lastRunner || project.runner || project.effectiveRunners || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const runner = runners.length > 1 ? runners.join(' + ') : (runners[0] || '');
  const model = String(project.activeModel || project.effectiveModel || '').trim();

  if (!runner && !model) return '';
  return (runner || 'runner') + ' · ' + (model || 'default');
}

function normalize(value) {
  return String(value || '').trim().replace(/\/+$/, '').toLowerCase();
}

function findProject(projects, needle) {
  const wanted = normalize(needle);
  if (!wanted) return null;
  return projects.find((project) =>
    normalize(project.id) === wanted ||
    normalize(project.name) === wanted ||
    normalize(project.path) === wanted
  ) || null;
}

// With no parameter the widget tracks whatever is happening: a genuinely running
// project, then one waiting on a rate limit, then the first card. Non-progressing
// states (rate-limited/error/done) stay active-but-stuck, so they must not win
// over a project that is actually making progress.
function pickProject(projects) {
  return projects.find((project) => project.active && !project.paused && project.status !== 'rateLimited' && project.status !== 'error' && project.status !== 'done') ||
    projects.find((project) => project.status === 'rateLimited') ||
    projects[0] ||
    null;
}

function phaseLabel(value) {
  const key = String(value || '');
  return PHASE_LABELS[key] || (key || 'Idle');
}

function hostStatus(host) {
  const ok = host && host.health && host.health.ok;
  if (ok === true) return 'ok';
  if (ok === false) return 'down';
  return 'unknown';
}

function usageBars(health) {
  return USAGE_FIELDS.map((key) => {
    const raw = health ? health[key] : undefined;
    const known = raw !== undefined && raw !== null && raw !== '' && raw !== 'unknown'
      && Number.isFinite(Number(raw));
    const pct = known ? Math.max(0, Math.min(100, Number(raw))) : 0;
    return {
      label: key,
      value: Math.round(pct),
      known,
      text: known ? `${key} ${Math.round(pct)}%` : `${key} unknown`
    };
  });
}

function buildElapsed(job) {
  const seconds = Math.max(0, Math.round((Number(job && job.elapsedMs) || 0) / 1000));
  return seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

// The homepage's condensed view: one block per configured host with its usage
// bars and status, the combos under the host doing the work, and the build queue
// beside it. A host with no work in flight still gets a block, but an
// awaiting-slot project never contributes a combo.
function buildHome(projects, options = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const hosts = Array.isArray(options.hosts) ? options.hosts : [];
  const buildData = options.builds && typeof options.builds === 'object' ? options.builds : {};
  const hostMap = new Map(hosts.map((host) => [String(host.name || ''), host]));

  const active = list.filter((project) => (project.active === true || project.status === 'running')
    && project.awaitingSlot !== true);
  const groups = new Map();
  for (const project of active) {
    const key = project.activeHost || project.effectiveHost || 'local';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({
      projectId: project.id,
      projectName: project.name || project.id || '',
      model: project.activeModel || 'idle',
      runner: runnerModelText(project),
      phase: phaseLabel(project.nextPhase),
      task: project.currentTask || 'no current task',
      badge: statusStyle(project)
    });
  }

  // Host Status covers every configured host, not only the ones doing work: an
  // idle or failing machine still has usage bars and a status pill worth seeing.
  // Active groups come first so a busy host is never pushed past the card's
  // height budget by idle ones.
  const activeGroups = Array.from(groups.entries()).map(([name, combos]) => {
    const host = hostMap.get(name) || {};
    return {
      name,
      label: String(host.label || name),
      status: hostStatus(host),
      usage: usageBars(host.health),
      combos
    };
  });
  const grouped = new Set(activeGroups.map((group) => group.name));
  const idleGroups = hosts
    .filter((host) => !grouped.has(String(host.name || '')))
    .map((host) => ({
      name: String(host.name || ''),
      label: String(host.label || host.name || ''),
      status: hostStatus(host),
      usage: usageBars(host.health),
      combos: []
    }));

  const running = buildData.running;
  const queued = Number.isInteger(buildData.queued) ? buildData.queued : 0;
  const statusParts = [running ? `building ${running.project || running.id || 'job'}` : 'idle'];
  if (queued) statusParts.push(`${queued} queued`);
  const jobs = Array.isArray(buildData.jobs)
    ? buildData.jobs.filter((job) => job && (job.status === 'queued' || job.status === 'running'))
    : [];

  return {
    active: active.length,
    statusText: active.length ? `${active.length} active` : 'idle',
    hosts: [...activeGroups, ...idleGroups],
    hostStatus: hosts.map((host) => {
      const status = hostStatus(host);
      return {
        name: String(host.name || ''),
        label: String(host.label || host.name || ''),
        status
      };
    }),
    builds: {
      statusText: statusParts.join(' · '),
      rows: jobs.slice(0, 6).map((job) => ({
        id: job.id || '',
        project: job.project || job.id || '',
        status: job.status,
        elapsed: buildElapsed(job)
      }))
    }
  };
}

function buildCard(project, now) {
  const badge = statusStyle(project);
  const total = Number(project.progress && project.progress.total) || 0;
  const completed = Number(project.progress && project.progress.completed) || 0;
  const resumeAt = Number(project.resumeAt) || 0;
  const retryInSeconds = project.status === 'rateLimited' && resumeAt > now
    ? Math.ceil((resumeAt - now) / 1000)
    : 0;
  const error = isPlanSetup(project)
    ? ''
    : String(project.error || '').split('\n')[0];

  return {
    id: project.id,
    name: project.name || project.id,
    path: project.path || '',
    status: String(project.status || 'idle'),
    badge,
    currentTask: project.currentTask || '',
    nextTask: project.nextTask || '',
    error,
    runner: {
      text: runnerModelText(project),
      active: Boolean(project.activeModel)
    },
    progress: { completed, total },
    active: Boolean(project.active),
    paused: Boolean(project.paused),
    resumeAt: retryInSeconds > 0 ? resumeAt : 0,
    retryInSeconds,
    iconPath: project.id ? '/api/projects/' + encodeURIComponent(project.id) + '/icon.png' : '',
    iconVersion: project.iconVersion || '',
    href: '/'
  };
}

function buildPayload(projects, options = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const needle = String(options.project || '').trim();
  const selected = needle ? findProject(list, needle) : pickProject(list);

  return {
    ok: true,
    updatedAt: new Date(now).toISOString(),
    project: selected ? buildCard(selected, now) : null,
    choose: !selected,
    home: buildHome(list, { hosts: options.hosts, builds: options.builds }),
    projects: list.map((project) => ({
      id: project.id,
      name: project.name || project.id,
      path: project.path || '',
      status: String(project.status || 'idle'),
      label: statusStyle(project).label
    }))
  };
}

module.exports = {
  STATUS_STYLES,
  buildCard,
  buildHome,
  buildPayload,
  findProject,
  hostStatus,
  isPlanSetup,
  phaseLabel,
  pickProject,
  runnerModelText,
  statusStyle,
  usageBars
};
