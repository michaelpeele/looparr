// looparr-meta-widget-loader
// Installed copy of the Looparr meta widget. It fetches the widget body from
// the repository, caches the last good copy on the phone, and runs it, so a
// layout change reaches the widget on its next refresh instead of needing the
// whole script pasted into Scriptable again.
//
// Install: put this file in Scriptable once, point the widget at it, and keep
// the widget parameter as before (empty for the Home overview, a project id,
// name or path for that card). The body it runs is
// widgets/ios/scriptable/looparr-meta-widget.js on the repository's default
// branch; change SOURCE_URL only for a fork or another branch.

const SOURCE_URL = 'https://raw.githubusercontent.com/michaelpeele/looparr/master/widgets/ios/scriptable/looparr-meta-widget.js';
const MARKER = '// looparr-meta-widget';
const FAILURE_REFRESH_MINUTES = 5;
const fm = FileManager.local();
const CURRENT = fm.joinPath(fm.documentsDirectory(), 'looparr-meta-widget-source.js');
const PREVIOUS = fm.joinPath(fm.documentsDirectory(), 'looparr-meta-widget-source.prev.js');

function readText(path) {
  try {
    return fm.fileExists(path) ? fm.readString(path) : null;
  } catch (error) {
    return null;
  }
}

function writeText(path, text) {
  try {
    fm.writeString(path, text);
  } catch (error) {}
}

// An error page, an empty answer or a truncated file must never replace the
// copy that currently renders the widget.
function isWidgetSource(text) {
  return typeof text === 'string' && text.length > 1000 && text.includes(MARKER);
}

async function fetchSource() {
  try {
    const text = await new Request(SOURCE_URL).loadString();
    return isWidgetSource(text) ? text : null;
  } catch (error) {
    return null;
  }
}

// The widget body ends with a top-level await. Wrapping it in an async
// function keeps that await legal and leaves the body's own scope inside.
async function execute(source) {
  await eval('(async () => {\n' + source + '\n})()');
}

function renderFailure(detail) {
  const w = new ListWidget();
  w.refreshAfterDate = new Date(Date.now() + FAILURE_REFRESH_MINUTES * 60 * 1000);
  w.backgroundColor = new Color('#111114');
  w.setPadding(12, 12, 12, 12);

  const title = w.addText('Looparr widget');
  title.font = Font.boldSystemFont(12);
  title.textColor = Color.white();

  w.addSpacer(6);

  const note = w.addText('Could not load the widget script. ' + detail);
  note.font = Font.systemFont(9);
  note.textColor = new Color('#FF9F0A');
  note.lineLimit = 4;

  if (config.runsInWidget) {
    Script.setWidget(w);
    Script.complete();
  } else {
    Safari.open(SOURCE_URL);
  }
}

async function run() {
  const fetched = await fetchSource();
  if (fetched) {
    const current = readText(CURRENT);
    if (current && current !== fetched) writeText(PREVIOUS, current);
    writeText(CURRENT, fetched);
    try {
      await execute(fetched);
      return;
    } catch (error) {
      const previous = readText(PREVIOUS);
      if (previous) {
        try {
          await execute(previous);
          return;
        } catch (ignored) {}
      }
      renderFailure('The fetched script failed: ' + (error && error.message ? error.message : String(error)));
      return;
    }
  }

  const cached = readText(CURRENT);
  if (cached) {
    try {
      await execute(cached);
      return;
    } catch (error) {
      renderFailure('The cached script failed: ' + (error && error.message ? error.message : String(error)));
      return;
    }
  }

  renderFailure('Nothing is cached yet and ' + SOURCE_URL + ' is unreachable.');
}

await run();
