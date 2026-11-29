# HTTP API endpoints

Looparr serves the dashboard and API on port `4188` on the host and through the Tailscale sidecar. Examples below use `http://127.0.0.1:4188`.

State changes use normal HTTP status codes. JSON request bodies need `Content-Type: application/json`. Live updates use SSE at `GET /api/events`.

## State, UI, and events

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/state` | Full current app state: projects, progress, logs, settings, runner and host status. |
| `GET` | `/api/events` | Server-sent events. Initial `event: state`, then state updates. |
| `GET` | `/api/release` | Release/version information for the UI. |
| `POST` | `/api/release` | Update release information. |
| `GET` | `/api/widget` | Widget payload for external display. |
| `GET` | `/api/runners` | Known runners. |
| `GET` | `/api/hosts` | Known hosts. |

## Projects

| Method | Route | Purpose |
| --- | --- | --- |
| `POST` | `/api/projects` | Create a project from a path or folder. Body selects runner, host, models, rotations, and auto-resume. |
| `PATCH` | `/api/projects/:id` | Update project settings. |
| `DELETE` | `/api/projects/:id` | Remove a project from Looparr. |
| `POST` | `/api/projects/:id/start` | Start or resume a project manually. |
| `POST` | `/api/projects/:id/pause` | Pause a project. |
| `POST` | `/api/projects/:id/stop` | Stop the current run. |
| `GET` | `/api/projects/:id/plan` | Parsed plan, tasks, next task, and stats. |
| `PUT` | `/api/projects/:id/plan` | Save the parsed plan text. |
| `POST` | `/api/projects/:id/plan/archive` | Archive the current plan. |
| `GET` | `/api/projects/:id/plan-file` | Read raw `plan.md`. |
| `PUT` | `/api/projects/:id/plan-file` | Write raw `plan.md`. |
| `POST` | `/api/projects/:id/tasks` | Add a task. |
| `GET` | `/api/projects/:id/answer` | Read the current awaiting-answer prompt. |
| `PUT` | `/api/projects/:id/answer` | Submit an awaiting answer. |
| `POST` | `/api/projects/:id/plan-confirm` | Confirm a generated or updated plan. |
| `POST` | `/api/projects/:id/sprint/merge` | Merge a sprint worktree. |
| `POST` | `/api/projects/:id/selfheal/merge` | Merge a self-heal worktree. |
| `GET` | `/api/projects/:id/icon` | Project icon metadata. |
| `GET` | `/api/projects/:id/icon.png` | Project icon image. |

## Folders and settings

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/folders` | Known folders. |
| `POST` | `/api/folders` | Add folders. |
| `PATCH` | `/api/settings` | Update global settings, including concurrency and mode. |
| `GET` | `/api/env-settings` | Read non-secret environment setting metadata. |
| `POST` | `/api/env-settings/reveal` | Reveal a selected environment setting. |
| `PATCH` | `/api/env-settings` | Update environment settings. |
| `POST` | `/api/auto-resume/prepare` | Prepare auto-resume state. |

## Builds

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/builds` | List builds. |
| `POST` | `/api/builds` | Queue a build. |
| `GET` | `/api/builds/:id` | Read one build. |
| `POST` | `/api/builds/:id/cancel` | Cancel a build. |

## Runner auth

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/auth/clients` | List auth client state. |
| `POST` | `/api/auth/:runner/login` | Start or complete login for a runner. |
| `GET` | `/api/auth/:runner/status` | Read runner auth status. |
| `POST` | `/api/auth/:runner/cancel` | Cancel runner login. |

## Safe start pattern

Before calling `POST /api/projects/:id/start`, check two things:

1. Project is idle. Do not restart an `active`, `paused`, or `awaiting` project blindly.
2. Its own `plan.md` has more than zero unchecked tasks.

Use `/api/state` for project status and `/api/projects/:id/plan` for task state:

```bash
BASE=http://127.0.0.1:4188

curl -fsS "$BASE/api/state" \
  | jq -r '.projects[] | [.id, .name, .status] | @tsv'

# Returns plan.tasks; each task has a checked boolean.
curl -fsS "$BASE/api/projects/<id>/plan" \
  | jq '[.tasks[] | select(.checked == false)] | length'
```

If the count is greater than zero and `/api/state` shows the project is idle, start it:

```bash
curl -fsS -X POST "$BASE/api/projects/<id>/start"
```

For batch work, use a shell loop:

```bash
BASE=http://127.0.0.1:4188

for id in $(curl -fsS "$BASE/api/state" | jq -r '.projects[] | select(.status == "idle") | .id'); do
  remaining=$(curl -fsS "$BASE/api/projects/$id/plan" \
    | jq '[.tasks[] | select(.checked == false)] | length')
  if [ "$remaining" -gt 0 ]; then
    echo "starting $id ($remaining remaining)"
    curl -fsS -X POST "$BASE/api/projects/$id/start" >/dev/null
  fi
done
```

`GET /api/projects/:id/plan` reads the project's own `plan.md`. The same result comes from `src/plan.js` `readPlan(projectDir)` or `parseTasks(content)`. A task with `- [ ]` is unchecked; `- [x]` is checked. A plan with zero unchecked tasks needs no start.

Promotion uses `npm run restart:looparr` only. See [PROMOTION.md](PROMOTION.md).
