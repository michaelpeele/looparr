# PLAN — Mobile viewport: dvh, safe areas, form text, task rail

Status: not started.
Plan items: `Mobile viewport batch` in `plan.md`.

Looparr already has the strongest mobile layer of the four projects: a sticky
topbar, a drawer at ≤900, 44px targets throughout, full-screen modals at ≤640 and
single-column grids. These four items are the remaining iOS viewport gaps.

All work is in `public/styles.css` (plus the meta tags in `public/index.html`)
and is verified through the mandatory production section at the top of
`plan.md`.

## Constraint

CSS only. No JS, no API, no markup changes beyond the `<meta>` tags. Every change
keeps its current value as the fallback so desktop is unchanged.

---

## Task 1 — `dvh` for the mobile-only heights

`100vh` on iOS Safari includes the toolbars, so full-screen surfaces extend
below the visible area. Replace, with the `vh` line kept above each as a
fallback:

- `:1281` `.terminal-panel { max-height: 100vh; height: 100vh; }`
- `:1307` `.sidebar { height: calc(100vh - 68px); }`
- `:1340` `.folder-browser { max-height: calc(100vh - 20px); }`
- `:1341` `.add-task-modal { max-height: calc(100vh - 20px); }`
- `:1399-1400` `.drawer { height: min(860px, calc(100vh - 48px)); max-height:
  calc(100vh - 48px); }`
- `:1232`, `:1416`, `:1441` modal `max-height: min(86vh, 780px)` → `86dvh`.

**Verify.** On a phone in Safari: open the terminal overlay, the project drawer,
the folder browser and the add-task modal; each must fit above the toolbar and
its last button must be reachable without scrolling the page behind it. Desktop
heights must be identical.

---

## Task 2 — Safe-area insets for the home-screen case

`public/index.html` is `apple-mobile-web-app-capable` with a `black-translucent`
status bar, but there is no `viewport-fit=cover` and no `env()` anywhere, so an
installed copy runs the topbar under the clock and the drawer under the notch.

- `public/index.html:5`: add `viewport-fit=cover`.
- `.topbar` (`:45`): `height: calc(68px + env(safe-area-inset-top))` and
  `padding-top: env(safe-area-inset-top)` so the sticky bar clears the status bar
  in landscape too.
- `@media (max-width: 900px)` `.sidebar` (`:1301`): `top: calc(68px +
  env(safe-area-inset-top))`, height `calc(100dvh - 68px -
  env(safe-area-inset-top))`, and `padding-bottom:
  calc(16px + env(safe-area-inset-bottom))` so the last nav item clears the home
  indicator.
- `.terminal-panel` and `.drawer` footer rows: `padding-bottom:
  calc(<current> + env(safe-area-inset-bottom))`.
- `html` (`:4` area): keep/extend `-webkit-text-size-adjust: 100%` if it is not
  already there.

**Verify.** Add to Home Screen on a notched phone, then check portrait and
landscape: nothing under the clock, the drawer's last item tappable, the
terminal's command row above the home indicator.

---

## Task 3 — 16px form text below 900px

`button, input, select, textarea { font: inherit }` (`:37`) inherits the 13px
body size, so iOS Safari zooms the page on every focus. Add inside the existing
`@media (max-width: 900px)` block:
`input, select, textarea { font-size: 16px; }` and keep `.small-text` and hints
at their current sizes. Do not change button text.

**Verify.** Focus the add-task input, a settings field and the folder-browser
path on a phone; the page must not zoom.

---

## Task 4 — Fluid task-controls rail

`:1327` sets `.checklist { --task-controls-rail: 332px }` for everything at
≤900, but the stacked layout only starts at ≤520 (`:1370`-ish
`.check-item { grid-template-columns: minmax(0, 1fr) }`). Between ~521 and ~900
the control rail takes 332px — 58% of a 568px phone and still 43% of the 768px
iPad portrait width — so the task title column collapses before the stacked
layout ever applies.

Change it to `--task-controls-rail: min(332px, 46%)`, or move the 332px value
into a `@media (min-width: 700px) and (max-width: 900px)` range and keep a
smaller rail below it. Do not touch the 240px desktop default at `:1109`.

**Verify.** At 568, 640, 768 and 900 widths the task title gets at least four
words per line and the control buttons keep their 44px boxes; at 900 and 901 the
transition is visually continuous.

---

## Tests

Add `scripts/test-mobile-viewport.js`, following the static-guard style of
`scripts/test-sticky-add-task-row.js`: assert that no rule inside the mobile
media blocks uses a bare `100vh`/`86vh`, that `dvh` appears for the terminal,
drawer, sidebar and modal heights, that `env(safe-area-inset-` appears for the
topbar, drawer and terminal, that the 16px form rule exists inside the 900px
block, and that `--task-controls-rail` is no longer a fixed 332px at ≤900.
Register it in the root `test` chain in `package.json`, then run `npm test` and
`git diff --check`.

## Production

Each task is CSS-only and bundled at build time; follow the mandatory section at
the top of `plan.md` — dry-run, then `npm run restart:looparr`, then confirm the
served `styles.css` hash matches local before ticking.

## Risks

- `env()` inside `calc()` needs the plain value kept as the preceding
  declaration for older Safari.
- The topbar height feeds the drawer's `top` and the sticky offsets; change both
  in the same edit or the drawer will sit a few pixels off.
- A 16px input rule widens every label/field row slightly; check the settings
  bars for wrapping.
