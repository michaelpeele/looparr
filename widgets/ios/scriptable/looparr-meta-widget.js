// looparr-meta-widget
// Homepage-shaped Scriptable widget. The server's /api/widget payload owns the
// status labels, active combos, host usage, host status, and build queue, so a
// dashboard change reaches an installed widget without re-copying this script.
// Widget parameter: project id, name or path; empty shows the Home overview.
// v5 — the largest widget is a fixed height, so the card is built to fit one:
// three host blocks, two usage bars per row, one active combo line per host,
// and no project card or host pill strip above/below them. Every configured
// host gets a block, active ones first, so an idle or failing host still shows
// its usage bars and status pill. The Host Status heading carries the
// payload's last-updated time in Eastern time.

const BASE_URL = 'https://looparr.tail0307d.ts.net';
// Earliest refresh the script asks for. iOS decides the real schedule and
// budgets roughly 40-70 refreshes a day, so a lower value is not a guarantee.
const REFRESH_AFTER_MINUTES = 5;
// The largest iOS widget still has a finite height. The payload lists active
// hosts first, so this keeps every configured host on the card when three or
// fewer are doing work and a busy host never pushes the build section off it.
const HOME_HOST_LIMIT = 3;
const HOME_COMBO_LIMIT = 1;
const HOME_BUILD_LIMIT = 2;
const fm = FileManager.local();
const CACHE_PATH = fm.joinPath(fm.documentsDirectory(), 'looparr-meta-widget.json');

const STATE_COLORS = {
  ok: { bg: '#12372A', text: '#6EE7B7', dot: '#34D399' },
  down: { bg: '#3B1D1D', text: '#FCA5A5', dot: '#F87171' },
  unknown: { bg: '#1E293B', text: '#CBD5E1', dot: '#94A3B8' },
  running: { bg: '#0C2A44', text: '#38BDF8', dot: '#38BDF8' },
  queued: { bg: '#3A2E10', text: '#FCD34D', dot: '#FBBF24' }
};

// The cache only exists after the first successful fetch. Scriptable throws on
// readString for a missing path, so guard with fileExists instead of relying on
// the catch alone.
function readCache() {
  try {
    if (!fm.fileExists(CACHE_PATH)) return null;
    return JSON.parse(fm.readString(CACHE_PATH));
  } catch (e) {
    return null;
  }
}

function writeCache(payload) {
  try {
    fm.writeString(CACHE_PATH, JSON.stringify(payload));
  } catch (e) {}
}

function initials(name) {
  const words = String(name || '?').split(/\s+/).filter(Boolean);
  if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0] || '?')[0].toUpperCase();
}

function iconURLs(card) {
  const version = card.iconVersion ? '?v=' + encodeURIComponent(card.iconVersion) : '';
  const urls = [];

  if (card.iconPath) {
    urls.push(BASE_URL + card.iconPath + version);
    // Older cached payloads can still carry the SVG endpoint. Native clients
    // cannot decode SVG, so retry the PNG endpoint derived from that path.
    const pngPath = card.iconPath.endsWith('.png') ? card.iconPath : card.iconPath + '.png';
    const pngURL = BASE_URL + pngPath + version;
    if (!urls.includes(pngURL)) urls.push(pngURL);
  }

  urls.push(BASE_URL + '/apple-touch-icon.png');
  return urls;
}

async function loadImage(url) {
  try {
    return await new Request(url).loadImage();
  } catch (e) {
    return null;
  }
}

async function loadIcon(card) {
  for (const url of iconURLs(card)) {
    const image = await loadImage(url);
    if (image) return image;
  }
  return null;
}

function addIconTile(parent, image, card) {
  const tile = parent.addStack();
  tile.size = new Size(44, 44);
  tile.cornerRadius = 11;
  tile.backgroundColor = new Color('#0B1220');
  tile.borderWidth = 1;
  tile.borderColor = new Color('#243044');
  tile.setPadding(5, 5, 5, 5);
  tile.centerAlignContent();

  if (image) {
    const img = tile.addImage(image);
    img.imageSize = new Size(34, 34);
    return;
  }

  const fallback = tile.addStack();
  fallback.size = new Size(34, 34);
  fallback.cornerRadius = 8;
  const gradient = new LinearGradient();
  gradient.colors = [new Color('#2563EB'), new Color('#7C3AED')];
  gradient.locations = [0, 1];
  gradient.startPoint = new Point(0, 0);
  gradient.endPoint = new Point(1, 1);
  fallback.backgroundGradient = gradient;
  fallback.centerAlignContent();

  const label = fallback.addText(initials(card.name));
  label.font = Font.boldSystemFont(14);
  label.textColor = Color.white();
}

function addBadge(parent, badge) {
  const pill = parent.addStack();
  pill.layoutHorizontally();
  pill.spacing = 5;
  pill.cornerRadius = 10;
  pill.backgroundColor = new Color(badge.bg);
  pill.borderWidth = 1;
  pill.borderColor = new Color(badge.bg);
  pill.setPadding(3, 8, 3, 8);
  pill.centerAlignContent();

  const dot = pill.addStack();
  dot.size = new Size(6, 6);
  dot.cornerRadius = 3;
  dot.backgroundColor = new Color(badge.dot);

  const label = pill.addText(badge.label);
  label.font = Font.mediumSystemFont(10);
  label.textColor = new Color(badge.text);
  label.lineLimit = 1;
}

function stateColor(status) {
  return STATE_COLORS[status] || STATE_COLORS.unknown;
}

function addStatusPill(parent, status, label) {
  const key = stateColor(status) === STATE_COLORS.unknown ? 'unknown' : status;
  const colors = STATE_COLORS[key];
  const pill = parent.addStack();
  pill.layoutHorizontally();
  pill.spacing = 4;
  pill.cornerRadius = 7;
  pill.backgroundColor = new Color(colors.bg);
  pill.setPadding(2, 6, 2, 6);
  pill.centerAlignContent();

  const dot = pill.addStack();
  dot.size = new Size(5, 5);
  dot.cornerRadius = 2.5;
  dot.backgroundColor = new Color(colors.dot);

  const text = pill.addText(label || key);
  text.font = Font.mediumSystemFont(8);
  text.textColor = new Color(colors.text);
  text.lineLimit = 1;
}

function progressGradient(pct) {
  const track = new Color('#2C2C2E');
  const gradient = new LinearGradient();
  gradient.startPoint = new Point(0, 0.5);
  gradient.endPoint = new Point(1, 0.5);

  if (pct <= 0) {
    gradient.colors = [track, track];
    gradient.locations = [0, 1];
  } else if (pct >= 1) {
    gradient.colors = [new Color('#0A84FF'), new Color('#5E5CE6'), new Color('#30D158')];
    gradient.locations = [0, 0.5, 1];
  } else {
    gradient.colors = [new Color('#0A84FF'), new Color('#0A84FF'), track, track];
    gradient.locations = [0, pct, pct, 1];
  }
  return gradient;
}

function addProgress(w, progress) {
  const total = Number(progress && progress.total) || 0;
  const completed = Number(progress && progress.completed) || 0;
  const pct = total > 0 ? Math.max(0, Math.min(1, completed / total)) : 0;

  const row = w.addStack();
  row.layoutHorizontally();
  row.spacing = 6;

  const label = row.addText('Progress');
  label.font = Font.mediumSystemFont(11);
  label.textColor = new Color('#98989D');

  row.addSpacer(null);

  const count = row.addText(completed + ' / ' + total);
  count.font = Font.mediumSystemFont(11);
  count.textColor = new Color('#EDEDED');
  count.lineLimit = 1;

  const bar = w.addStack();
  bar.layoutHorizontally();
  bar.spacing = 0;
  bar.size = new Size(0, 8);
  bar.cornerRadius = 4;
  bar.backgroundColor = new Color('#2C2C2E');
  bar.borderWidth = 1;
  bar.borderColor = new Color('#48484A');
  bar.setPadding(0, 0, 0, 0);
  bar.backgroundGradient = progressGradient(pct);
  bar.addSpacer(null);
}

function addSectionTitle(w, title, meta, note) {
  const row = w.addStack();
  row.layoutHorizontally();
  row.spacing = 6;
  row.centerAlignContent();

  const label = row.addText(title);
  label.font = Font.boldSystemFont(12);
  label.textColor = Color.white();
  label.lineLimit = 1;

  // The note sits next to the title (when the card's data was last updated),
  // small and dim so it reads as an aside rather than a second heading.
  if (note) {
    const asOf = row.addText(String(note));
    asOf.font = Font.mediumSystemFont(8);
    asOf.textColor = new Color('#8E8E93');
    asOf.lineLimit = 1;
    asOf.minimumScaleFactor = 0.7;
  }

  row.addSpacer(null);
  if (meta) {
    const metaText = row.addText(String(meta));
    metaText.font = Font.mediumSystemFont(9);
    metaText.textColor = new Color('#98989D');
    metaText.lineLimit = 1;
  }
}

// The payload's timestamps are server UTC. "Last Updated" is shown in Eastern
// time, the zone the hosts and the user are in, with its current abbreviation
// (EST or EDT) so the label stays truthful across daylight saving.
const UPDATED_TIME_ZONE = 'America/New_York';

function updatedLabel(updatedAt) {
  const at = Date.parse(String(updatedAt || ''));
  if (!Number.isFinite(at)) return '';

  try {
    const stamp = new DateFormatter();
    stamp.timeZone = UPDATED_TIME_ZONE;
    stamp.locale = 'en_US';
    stamp.dateFormat = 'M/d/yy h:mm a';

    const zone = new DateFormatter();
    zone.timeZone = UPDATED_TIME_ZONE;
    zone.locale = 'en_US';
    zone.dateFormat = 'zzz';

    const when = new Date(at);
    return 'Last Updated: ' + stamp.string(when) + ' (' + zone.string(when) + ')';
  } catch (e) {
    return '';
  }
}

// Usage is the densest part of a host block, so two bars share a row: a fixed
// label and a flexible track each. That halves the height three hosts need
// without dropping a metric.
function addUsageStat(row, bar) {
  const labelBox = row.addStack();
  labelBox.size = new Size(26, 9);
  labelBox.centerAlignContent();
  const label = labelBox.addText(bar.text || bar.label);
  label.font = Font.mediumSystemFont(7);
  label.textColor = new Color(bar.known ? '#8E8E93' : '#5A5A5E');
  label.lineLimit = 1;
  label.minimumScaleFactor = 0.7;

  const track = row.addStack();
  track.layoutHorizontally();
  track.spacing = 0;
  track.size = new Size(0, 4);
  track.cornerRadius = 2;
  track.backgroundColor = new Color('#2C2C2E');
  track.setPadding(0, 0, 0, 0);
  if (bar.known) track.backgroundGradient = progressGradient(Number(bar.value) / 100);
  track.addSpacer(null);
}

function addUsageGrid(parent, bars) {
  const grid = parent.addStack();
  grid.layoutVertically();
  grid.spacing = 2;

  for (let i = 0; i < bars.length; i += 2) {
    const row = grid.addStack();
    row.layoutHorizontally();
    row.spacing = 4;
    row.centerAlignContent();
    addUsageStat(row, bars[i]);
    row.addSpacer(6);
    // An odd count leaves a half-width slot: the flexible spacer keeps the lone
    // track the same length as the paired ones.
    if (bars[i + 1]) addUsageStat(row, bars[i + 1]);
    else row.addSpacer(null);
  }
}

function renderHome(w, home, offline, updatedAt) {
  addSectionTitle(w, 'Host Status', (offline ? 'Offline · ' : '') + (home.statusText || 'idle'), updatedLabel(updatedAt));

  const hosts = (home.hosts || []).slice(0, HOME_HOST_LIMIT);
  if (!hosts.length) {
    const empty = w.addText('No hosts configured.');
    empty.font = Font.systemFont(9);
    empty.textColor = new Color('#98989D');
    empty.lineLimit = 2;
  }

  for (const host of hosts) {
    const block = w.addStack();
    block.layoutVertically();
    block.spacing = 3;
    block.setPadding(6, 6, 6, 6);
    block.cornerRadius = 10;
    block.backgroundColor = new Color('#18181B');
    block.borderWidth = 1;
    block.borderColor = new Color('#2C2C2E');

    const head = block.addStack();
    head.layoutHorizontally();
    head.spacing = 5;
    head.centerAlignContent();
    const name = head.addText(host.label || host.name);
    name.font = Font.boldSystemFont(10);
    name.textColor = Color.white();
    name.lineLimit = 1;
    name.minimumScaleFactor = 0.7;
    head.addSpacer(null);
    addStatusPill(head, host.status, host.status || 'unknown');

    addUsageGrid(block, host.usage || []);

    const combos = (host.combos || []).slice(0, HOME_COMBO_LIMIT);
    for (const combo of combos) {
      const row = block.addStack();
      row.layoutHorizontally();
      row.spacing = 4;
      row.centerAlignContent();

      const dot = row.addStack();
      dot.size = new Size(5, 5);
      dot.cornerRadius = 2.5;
      dot.backgroundColor = new Color(combo.badge && combo.badge.dot ? combo.badge.dot : '#94A3B8');

      const info = row.addStack();
      info.layoutVertically();
      info.spacing = 0;
      info.size = new Size(90, 17);
      const project = info.addText(combo.projectName || 'project');
      project.font = Font.mediumSystemFont(7);
      project.textColor = new Color('#98989D');
      project.lineLimit = 1;
      project.minimumScaleFactor = 0.7;
      const model = info.addText(combo.model || 'idle');
      model.font = Font.mediumMonospacedSystemFont(7);
      model.textColor = new Color('#9BD1FF');
      model.lineLimit = 1;
      model.minimumScaleFactor = 0.6;

      const phase = row.addText(combo.phase || 'Idle');
      phase.font = Font.mediumSystemFont(7);
      phase.textColor = new Color('#A78BFA');
      phase.lineLimit = 1;
      phase.minimumScaleFactor = 0.7;
      phase.size = new Size(48, 9);

      const task = row.addText(combo.task || 'no current task');
      task.font = Font.systemFont(8);
      task.textColor = new Color('#EDEDED');
      task.lineLimit = 1;
      task.minimumScaleFactor = 0.7;
    }

    // A host with nothing in flight keeps its block: the usage bars and the
    // status pill above already say whether it is idle, down or out of space.
    if (!combos.length) {
      const quiet = block.addText('Idle · no active work');
      quiet.font = Font.mediumSystemFont(7);
      quiet.textColor = new Color('#8E8E93');
      quiet.lineLimit = 1;
    }
  }

  const builds = home.builds || {};
  addSectionTitle(w, 'Build queue', builds.statusText || 'idle');
  const jobs = (builds.rows || []).slice(0, HOME_BUILD_LIMIT);
  if (!jobs.length) {
    const empty = w.addText('Nothing queued or running.');
    empty.font = Font.systemFont(9);
    empty.textColor = new Color('#98989D');
    empty.lineLimit = 1;
  }
  for (const job of jobs) {
    const row = w.addStack();
    row.layoutHorizontally();
    row.spacing = 5;
    row.centerAlignContent();
    addStatusPill(row, job.status, job.status);
    const project = row.addText(job.project || job.id || 'job');
    project.font = Font.mediumSystemFont(8);
    project.textColor = new Color('#EDEDED');
    project.lineLimit = 1;
    project.minimumScaleFactor = 0.7;
    row.addSpacer(null);
    const elapsed = row.addText(job.elapsed || '');
    elapsed.font = Font.mediumMonospacedSystemFont(7);
    elapsed.textColor = new Color('#98989D');
    elapsed.lineLimit = 1;
  }
}

async function renderSelected(w, card, offline) {
  const block = w.addStack();
  block.layoutVertically();
  block.spacing = 5;
  block.setPadding(8, 8, 8, 8);
  block.cornerRadius = 10;
  block.backgroundColor = new Color('#18181B');
  block.borderWidth = 1;
  block.borderColor = new Color('#2C2C2E');

  const head = block.addStack();
  head.layoutHorizontally();
  head.spacing = 6;
  head.centerAlignContent();
  addIconTile(head, await loadIcon(card), card);
  const name = head.addText(card.name || card.id || 'project');
  name.font = Font.boldSystemFont(12);
  name.textColor = Color.white();
  name.lineLimit = 1;
  name.minimumScaleFactor = 0.75;
  head.addSpacer(null);
  addBadge(head, card.badge);
  if (offline) {
    const note = block.addText('Offline · cached card');
    note.font = Font.mediumSystemFont(8);
    note.textColor = new Color('#FF9F0A');
    note.lineLimit = 1;
  }

  const task = block.addText(card.currentTask || 'No current task');
  task.font = Font.systemFont(10);
  task.textColor = new Color('#EDEDED');
  task.lineLimit = 2;

  if (card.runner && card.runner.text) {
    const line = block.addText(card.runner.text);
    line.font = Font.mediumMonospacedSystemFont(9);
    line.textColor = new Color(card.runner.active ? '#9BD1FF' : '#98989D');
    line.lineLimit = 1;
    line.minimumScaleFactor = 0.7;
  }

  addProgress(block, card.progress);
}

function renderChoose(w, payload, offline) {
  w.url = 'scriptable:///run?scriptName=looparr-picker';

  const title = w.addText('Looparr');
  title.font = Font.boldSystemFont(20);
  title.textColor = Color.white();

  const sub = w.addText('Tap to open the dashboard');
  sub.font = Font.mediumSystemFont(12);
  sub.textColor = new Color('#98989D');

  const projects = (payload && payload.projects) || [];
  if (projects.length) {
    const names = projects.slice(0, 3).map((project) => project.name).join(', ');
    const hint = w.addText('Set the widget parameter to a project: ' + names);
    hint.font = Font.systemFont(10);
    hint.textColor = new Color('#98989D');
    hint.lineLimit = 2;
  } else {
    const err = w.addText(offline ? 'Server unreachable and no cached card' : 'No projects yet');
    err.font = Font.systemFont(10);
    err.textColor = new Color('#FF453A');
  }
}

async function run() {
  const w = new ListWidget();
  w.refreshAfterDate = new Date(Date.now() + REFRESH_AFTER_MINUTES * 60 * 1000);
  w.backgroundColor = new Color('#111114');
  w.spacing = 5;
  w.setPadding(8, 8, 8, 8);

  const param = String(args.widgetParameter || '').trim();
  const cache = readCache();
  const url = BASE_URL + '/api/widget' + (param ? '?project=' + encodeURIComponent(param) : '');

  let payload = null;
  let offline = false;

  try {
    payload = await new Request(url).loadJSON();
  } catch (e) {
    offline = true;
    payload = cache;
  }

  if (payload && payload.ok && !offline) {
    writeCache(payload);
  } else if (!payload) {
    payload = cache;
    offline = true;
  }

  // The home payload wins even when a widget parameter names a project: the
  // large widget has room for the three host blocks and nothing above them.
  if (payload && payload.home) {
    renderHome(w, payload.home, offline, payload.updatedAt);
  } else if (payload && payload.project) {
    await renderSelected(w, payload.project, offline);
  } else {
    renderChoose(w, payload, offline);
  }

  // A widget shorter than its area gets its content centered vertically, which
  // shows up as a blank band above the first block. Pin the card to the top:
  // the alignment call where the runtime has it, and a trailing flexible spacer
  // so any leftover height collects below the content either way.
  if (typeof w.topAlignContent === 'function') w.topAlignContent();
  w.addSpacer(null);

  if (config.runsInWidget) {
    Script.setWidget(w);
  } else {
    Safari.open(BASE_URL);
  }
  Script.complete();
}

await run();
