# PLAN — View persistence across refresh

Status: not started.
Plan item: `View persistence batch` in `plan.md`.

## Problem

The active view lives only in memory. `showView(view)`
(`public/app.js:1218`) sets `app.view` and toggles `.view[hidden]`; the boot
sequence ends with `showView('home')` (`public/app.js:5746`), and
`public/index.html` marks `data-view="home"` visible with the other three
(`projects`, `settings`, `add`) `hidden`. Nothing reads or writes
`location.hash`, and there is no `hashchange` listener, so a refresh always lands
on Home no matter where you were.

Per-project UI state (section open/closed, plan guide, log follow) **is**
persisted in `localStorage` under `UI_STATE_KEY`, so this is only about the view
itself.

Splitarr keeps the current page across a refresh with `HashRouter` and Curatarr
with a `#view` read/write plus a `hashchange` listener
(`Curatarr.Web/src/App.tsx:259-291`). Looparr's views are plain buttons, so the
same read/write pattern applies directly.

## Design

- `readViewFromHash()`: strip a leading `#` and `/`, take the part before any
  `?`, and return it only if it is in `VIEWS` (`['home', 'projects', 'settings',
  'add']`); otherwise `null`.
- Boot: replace the hardcoded `showView('home')` at `:5746` with
  `showView(readViewFromHash() || 'home')`. Do not write the hash for a default
  view — writing it would consume the first Back press.
- `showView(view)`: keep the existing validation, then if
  `location.hash.slice(1) !== view` set `location.hash = view` (an assignment, so
  Back/Forward work). Keep `document.body.classList` and `aria-current` handling
  untouched.
- `window.addEventListener('hashchange', () => showView(readViewFromHash() || 'home'))`
  registered next to the other boot listeners. Because `showView` only writes
  when the hash differs, the listener cannot loop.
- The sidebar click handler at `:5031` already calls `showView(link.dataset.view)`
  and needs no change beyond the hash write inside `showView`.

## Out of scope

- The project drawer (`#drawer`, `dom.drawer`) and the task detail page are not
  URL-encoded; a refresh still closes the drawer and returns to the view. Adding
  `#projects/<id>` deep links is a separate, larger task — a follow-up can extend
  `readViewFromHash()` to return a view plus a project id.
- Sub-state inside a view (expanded tasks, show-completed) is already persisted
  per project and must not be moved into the URL.

## Files

- `public/app.js` — `readViewFromHash`, `showView`, boot line `:5746`, listener.
- `scripts/test-view-persistence.js` — new static guard, registered in the root
  `test` chain in `package.json`.

## Test

`scripts/test-view-persistence.js`, in the static-assert style used by
`scripts/test-sticky-add-task-row.js`: assert that `readViewFromHash` exists and
validates against `VIEWS`; that boot calls `showView(readViewFromHash() || 'home')`
and no longer contains a bare `showView('home')`; that `showView` assigns
`location.hash`; and that a `hashchange` listener is registered. Then run
`npm test` and `git diff --check`.

Manual (per the production section at the top of `plan.md`): open Home, switch to
Projects, reload — Projects stays selected and visible; do the same for Settings;
Back returns to the previous view; a hand-edited `#nope` lands on Home; the
project drawer still opens and closes normally.

## Risks

- The four views are toggled with the `hidden` attribute in `index.html`; if a
  hash view is applied after first paint there can be a one-frame flash of Home.
  Calling the hash-aware `showView` in the same boot position as today limits it
  to that frame.
- `location.hash` values are user-editable; `showView`'s existing `VIEWS` check
  is what keeps an unknown hash from hiding every view.
- The container serves `public/` as static files and `index.html` at every route,
  so no server change is needed.
