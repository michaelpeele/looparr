# Looparr Scriptable widgets

Two widgets live here, plus the loader that keeps one of them current.

| File | What it is |
| --- | --- |
| `looparr-meta-widget-loader.js` | **Install this one.** Fetches the body below from the repository's raw URL, caches the last good copy on the phone, and runs it, so a layout change reaches an installed widget without pasting the script again. |
| `looparr-meta-widget.js` | The body the loader runs. Homepage-shaped client: fetches `GET /api/widget` and renders the server's Host Status, combos, host usage, host status, and build queue. Use the largest iOS widget size. This file is never installed by hand once the loader is in place. |
| `looparr-widget.js` | Standalone v8 widget. Keeps its own status/color map and reads `/api/state`; use it if you want a script that does not depend on the payload route. |

## Endpoint

```
GET /api/widget                     # default card
GET /api/widget?project=<id|name|path>
```

`/api/widget` returns `Cache-Control: no-store` JSON:

```json
{
  "ok": true,
  "updatedAt": "2026-11-23T12:00:00.000Z",
  "choose": false,
  "project": {
    "id": "looparr",
    "name": "looparr",
    "path": "/home/me/ai-projects/looparr",
    "status": "rateLimited",
    "badge": { "label": "Rate Limited", "bg": "#3B1D1D", "text": "#FCA5A5", "dot": "#F87171" },
    "currentTask": "Fix the retry path",
    "nextTask": "Verify failover",
    "error": "",
    "runner": { "text": "opencode · big-pickle", "active": true },
    "progress": { "completed": 4, "total": 9 },
    "active": true,
    "paused": false,
    "resumeAt": 1795402950538,
    "retryInSeconds": 271,
    "iconPath": "/api/projects/looparr/icon.png",
    "iconVersion": "a1b2c3",
    "href": "/"
  },
  "home": {
    "active": 1,
    "statusText": "1 active",
    "hosts": [
      {
        "name": "local",
        "label": "pi-docker (local)",
        "status": "ok",
        "usage": [
          { "label": "cpu", "value": 42, "known": true, "text": "cpu 42%" }
        ],
        "combos": [
          {
            "projectName": "looparr",
            "model": "opencode/big-pickle",
            "phase": "Implement",
            "task": "Update the widget",
            "badge": { "label": "Implement", "bg": "#12372A", "text": "#34D399", "dot": "#34D399" }
          }
        ]
      }
    ],
    "hostStatus": [
      { "name": "local", "label": "pi-docker (local)", "status": "ok" }
    ],
    "builds": {
      "statusText": "building looparr · 1 queued",
      "rows": [
        { "id": "b-1", "project": "looparr", "status": "running", "elapsed": "1m" }
      ]
    }
  },
  "projects": [
    { "id": "looparr", "name": "looparr", "path": "/home/me/ai-projects/looparr", "status": "rateLimited", "label": "Rate Limited" }
  ]
}
```

Rules worth knowing:

- **Default selection:** the running project, then a rate-limited one, then the
  first project. An unknown `?project=` answers `404 {"ok":false,...}`.
- **Labels and colors are server-owned.** Editing `STATUS_STYLES` in
  `src/widget-payload.js` changes the widget on the next refresh; nothing is
  re-copied to the phone.
- **`home` mirrors the dashboard's Home page.** Every configured host gets a
  block: its temp/cpu/mem/swap/drive bars and its status pill, with the active
  combos under the host doing the work. Hosts with no work in flight come after
  the busy ones with an `Idle · no active work` line, and awaiting-slot and
  rate-limited projects contribute no combos. Queued or running builds follow.
  The route relays `/api/hosts` and `/api/builds` itself; the widget does not
  start extra pollers.
- **The largest iOS widget is assumed.** The card is sized to a fixed height:
  three host blocks with two usage bars per row and one combo per host, and two
  build rows, with no project card above them and no host pill strip below.
  Raise `HOME_HOST_LIMIT`, `HOME_COMBO_LIMIT` or `HOME_BUILD_LIMIT` in the body
  only when the card still has slack.
- **`retryInSeconds` is computed on the server**, so device clock skew does not
  affect the countdown.
- **Host Status carries a `Last Updated` note.** The small text beside the
  heading is the payload's `updatedAt` rendered in Eastern time
  (`America/New_York`) with its current abbreviation, EST or EDT. A card that
  fell back to its cached payload shows the time that payload was fetched and
  prefixes the status with `Offline ·`.
- **`runner.active`** is true only while a model is actually running a step,
  which is what colors the runner dot.
- The payload carries no secrets and no settings; it is safe to expose wherever
  the dashboard is reachable.

## Install (iOS)

1. Copy `looparr-meta-widget-loader.js` into Scriptable once (share sheet →
   Copy, or paste into a new script named `looparr-meta-widget-loader`). This is
   the only step that touches the phone.
2. Add a Scriptable widget to the home screen and choose that script. Use the
   largest widget size. Empty parameter shows the Home overview.
3. Optional: set **Widget Parameter** to a project id, name, or full path to
   request that project with the payload; the largest card still renders the Home
   overview, and the project card appears only if the payload carries no Home.
4. Run the script inside Scriptable once. It fetches the body from
   `SOURCE_URL`, caches it at `Documents/looparr-meta-widget-source.js`, and
   builds the card.

The loader reads `widgets/ios/scriptable/looparr-meta-widget.js` from this
repository's default branch. Edit that file, commit, push: the next refresh runs
the new layout with nothing pasted into Scriptable. GitHub's edge cache can keep
a body for a few minutes, so allow for that before expecting a change. Only
`BASE_URL` in the body and `SOURCE_URL` in the loader are set by hand.

Server-owned card data — status text, colors, retry countdown, runner line,
progress, and icon path — needs no edit; it arrives with each payload. The
layout lives in the repository instead: the loader fetches the body on every
refresh, falls back to its cached copy, then to the copy before that, so a bad
edit shows the previous card rather than an empty widget.

The meta-widget loads icons in this order: the versioned `iconPath` from
`/api/widget`, a PNG endpoint derived from that path, and finally
`/apple-touch-icon.png`. This keeps the favicon visible when a cached payload
still points at an SVG path that native Scriptable cannot decode.

## Offline behavior

The last good payload is cached at `Documents/looparr-meta-widget.json` in
Scriptable's local container (created by the first successful fetch; the script
checks `fileExists` before reading, so a fresh install does not raise a
missing-file error). When the request fails, the cached card renders with an
**Offline** marker; with no cache it falls back to a short "server unreachable"
view.

## Refresh cadence

iOS decides when a widget snapshot is rebuilt. A script can only ask for the
next opportunity with `ListWidget.refreshAfterDate`, which
`looparr-meta-widget.js` sets to five minutes (`REFRESH_AFTER_MINUTES`).

That is a hint, not a schedule. WidgetKit budgets roughly 40-70 refreshes a day
for a frequently viewed widget (about every 15-60 minutes) and skips refreshes
when the phone is low on battery or the widget is rarely seen. Asking for a
shorter interval does not guarantee faster updates and spends the same budget,
so one to five minutes is the practical floor.

The `Retry Ns` countdown comes from the server payload and reflects the backoff
at snapshot time. It does not tick between refreshes; the next snapshot shows
the new value.

None of these rebuild the home-screen snapshot: tapping the widget (it opens the
dashboard), running the script inside Scriptable (it shows an in-app preview),
or restarting Looparr. Only the system's next scheduled refresh picks up new
data, so the widget can trail the dashboard by a few minutes.

## Adding a field

1. Add it in `buildCard()` or `buildHome()` (`src/widget-payload.js`).
2. Render it in `looparr-meta-widget.js` **only if** it is a new visual block.
   New text inside existing blocks needs no script change.
3. Run `node scripts/test-widget-payload.js`, `node scripts/test-widget-home.js`,
   and `npm test`, then
   `npm run restart:looparr` so the container serves the new payload.
4. Commit and push. The widget picks the layout up on a refresh once GitHub's
   edge cache expires, with no rebuild and nothing pasted into Scriptable.

## Quick check

```bash
# against the local sandbox or the running instance
curl -fsS http://127.0.0.1:4188/api/widget | head -c 600
curl -fsS 'http://127.0.0.1:4188/api/widget?project=looparr' | head -c 600
```

In Scriptable, `Request(...).loadJSON()` throws on non-2xx, which is why an
unknown project parameter shows the offline/cached card rather than an empty one.
