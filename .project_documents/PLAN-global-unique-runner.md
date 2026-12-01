# Plan: Global Unique (host, runner, model) Combo

## Context
User intent: "I wanted it to be global so I am never using the same host+runner+model combo at the same time. that was the intent at least."

Current state: `maxConcurrent=3` limits only by count. Multiple projects can simultaneously use the same `(host, runner, model)` combination.

## Required Work

### 1. Active-Combo Reservation Map in `src/engine.js`
- Add in-memory `Set<string>` or `Map` tracking active combos: `${host}|${runner}|${model}`
- Collect active combos from:
  - `rt.activeHost`, `rt.activeRunner`, `rt.activeModel` (normal steps)
  - `rt.sprintRuns[].runnerId`, `rt.sprintRuns[].model` (sprint runs)
  - `rt.sprintValidation.runner`, `rt.sprintValidation.model` (sprint validation)
- Helper: `getActiveCombos()` → `Set<string>`
- Reserve combo at spawn (when `rt.activeRunner/Model/Host` set), release on close/error/step end

### 2. Skip Used Combos in Selection
- `pickHostRunner(project, phase)` — skip hosts whose runners/models are all used
- `pickRunner(project, phase, list, host)` — skip runners whose models are all used on that host
- Model selection (`rotationStore.pick`) — skip models already active for `(host, runner)`
- Fallback/wait if all combos exhausted (similar to cooling logic)

### 3. Sprint Run Combo Tracking
- `startSprintRun(project, rt, entry, options)` (lines ~3500-3669) — ensure `entry.runnerId`, `entry.model`, `entry.host` are stored and reserved
- `pumpSprintWork` — respect active combos when starting validation/implement runs

### 4. Verify Auth Fix
- After host-executor restart, confirm no new `No cookie auth credentials found` errors
- Stale executor caused 22:23:58 splitarr error post-promotion; should be resolved

## Key Code Locations
- `src/engine.js`: `pickHost`, `pickRunner`, `pickHostRunner`, model selection (4113-4175), `tick()` (4225-4326), `pumpSprintWork` (3747-3775), `startSprintRun` (~3500), `startStep` (3823)
- `src/rotation-store.js`: `pick()` — add optional `skipActive` set
- `scripts/host-executor.js`: already fixed (bridge-key forwarding)
- `.looparr/hosts.json`: 3 hosts (local, raspberrypi, smolpp-ai)
- `data/config.json`: rotation settings, `maxConcurrent=3`

## Acceptance Criteria
- No two concurrent runs share the same `(host, runner, model)`
- `maxConcurrent=3` still respected (slots = unique combos, not just count)
- Sprint implement/validation respects same uniqueness
- No auth errors after executor restart
- Tests pass, promotion clean