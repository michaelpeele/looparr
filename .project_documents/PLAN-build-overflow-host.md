# Build overflow host

Status: draft — design only, not implemented and not scheduled.
Priority: optional. The queue, memory guard and queue UI are already live; this
only matters if single-host builds start blocking on pi-docker's memory again.

Related: `src/build-queue.js`, `scripts/host-executor.js`, `server.js`,
`src/hosts.js`, `src/engine.js`, `PLAN-remote-build-dir` notes in `README.md`.

## Problem

Image builds are now serialised in the host executor on pi-docker (the box that
owns the projects tree). That fixed the two original failures: a build no longer
holds the engine's only worker slot, and a build no longer writes object files
across sshfs.

It did not add capacity. pi-docker is a Pi 5 with 8.2 GB RAM and, at the time of
writing, 2.0–2.6 GB `MemAvailable` with ~4.9 GB of swap in use while agents run.
The queue's memory guard (`LOOPARR_BUILD_MIN_MEM_MB`, default 1200 MB) can
therefore park a build for as long as the agents keep the box under the floor,
and every build still competes with those agents for four cores. A .NET image
build for Curatarr (477 MB image) or splitarr (921 MB) is the worst case.

## Goals

- Let one build at a time run on a second machine while pi-docker is short on
  memory, without changing how projects, branches or deployments work.
- Keep **one** queue and one source of truth. The UI, `/api/builds` and the
  agent prompt contract stay exactly as they are.
- Preserve the existing guarantees: only `docker build` / `docker buildx build`
  / `docker compose build`, cwd inside the projects root, persisted jobs,
  restart-terminal recovery, cancel, 30-minute timeout, 8 KB log tail.
- Make the change opt-in per host and reversible with config only.

## Non-goals

- No second queue, no per-host independent schedulers, no load balancing of
  builds round-robin.
- No move of the deploy host: compose `up`, health checks and promotion stay on
  pi-docker (`npm run restart:looparr`). Building elsewhere does not make
  smolpp-ai a deployment target.
- No multi-arch work. All three Pi 5 hosts are aarch64, so an image built on
  smolpp-ai is directly runnable on pi-docker.
- No registry service. Image return is `docker save` / `docker load` in phase 1
  (a registry is a phase 2 option, not part of this plan).

## Current state (facts the design must fit)

- The queue is created in `scripts/host-executor.js`; state lives in
  `.looparr/builds/queue.json` and logs in `.looparr/builds/logs/<id>.log`
  (gitignored). It runs exactly one job (`runningJob`), FIFO, 5 s memory poll,
  40-job history.
- Routes: `GET /builds`, `POST /build`, `GET /build/{id}` (job + log tail),
  `POST /build/{id}/cancel`, all bearer-authenticated with
  `LOOPARR_EXECUTOR_TOKEN`. The engine relays these as `/api/builds*` through
  `LOOPARR_EXECUTOR_URL` and resolves `projectId`/`project` name to
  `project.path`.
- Jobs are spawned `detached: true` so a signal reaches the whole process group;
  a cancelled job releases the slot in the `close` handler (a bug the queue
  tests caught before release).
- Hosts are declared in `.looparr/hosts.json` and normalised by `src/hosts.js`.
  Today: `local` (pi-docker), `smolpp-ai`, `raspberrypi`, all Pi 5 / 8 GB /
  4 cores. Remote hosts already carry `projectsRoot`, `requireMount` and a
  per-host `buildRoot` (default `/var/tmp/looparr-build`, deliberately not
  `/tmp`, which is tmpfs on the Pi hosts).
- Measured on this hardware: an ESP-IDF build with output on sshfs ran at
  2.3 objects/min and would have taken ~13.5 h. The same project built from a
  local rsync'd source tree with local output finished in **172 s clean, 3 s
  incremental**. Source size 207 MB, build cache 210 MB.
- smolpp-ai today: 178 GB free on `/`, ~5.2 GB `MemAvailable`, 4 cores, **no
  `docker` binary and no daemon**. Its view of the projects tree is an sshfs
  mount of pi-docker, so source must be rsynced to local disk before building.
- The two boxes sit in the same cabinet on one D-Link 8-port 1 GbE switch:
  `eth0` is 1000 Mb/s full duplex on both, `tailscale ping` reports a direct
  path (`192.168.1.202:41641`, 1 ms), and there is no WAN hop on this leg. That
  is the leg the design needs; the 415 kB/s tailnet hairpin applies to
  raspberrypi on 192.168.4.0/22, not here.
- `ssh 192.168.1.202` from pi-docker does **not** work, and that is expected:
  pi-docker accepts Tailscale subnet routes (`RouteAll: true`), so its table 52
  carries `192.168.1.202/32 dev tailscale0` and even a LAN-IP SSH is carried
  inside WireGuard, where port 22 has no listener. Use the `smolpp-ai` name —
  its direct path already runs over that same switch.
- raspberrypi is not a candidate: no Docker, 2.0 GB free on a 29.5 GB SD card,
  and it already carries the ESP toolchains and agent load. SD-card write
  amplification alone rules it out.

## Design

### One queue, a target per job

The queue stays where it is. A job gains a build target (`host`), defaulting to
`local`, and the pump asks that target the memory question instead of always
asking pi-docker. Everything else about the job stays identical, so existing
queue state files load unchanged (`host` missing ⇒ `local`).

```jsonc
// .looparr/hosts.json — new optional per-host block
"smolpp-ai": {
  "buildRoot": "/var/tmp/looparr-build",
  "buildHost": {
    "enabled": false,          // opt-in; keep false until Docker is installed
    "workRoot": "/var/tmp/looparr-overflow",
    "minMemMb": 1500,
    "sourceSyncTimeoutMs": 300000,
    "imageReturn": "save-load" // phase 1 only value
  }
}
```

`enabled: false` is the whole rollback: the queue ignores the host and behaves
exactly as today.

### Request surface

`POST /api/builds` (engine) accepts an optional `host`. The engine validates it
against `hostsLib.readHosts()` and forwards it; the executor re-validates
(`buildHost.enabled`, `transport === 'ssh'`, `projectsRoot` set) and rejects
anything else with 400. Absent or `"local"` keeps today's behaviour.

When to use it is a scheduling rule, not a user decision:

1. If a `local` job is waiting on memory for more than
   `overflowAfterMs` (default 120 s) **and** the overflow target reports at
   least its own `minMemMb`, move that job to the overflow target and log
   `build-overflow-moved`.
2. An explicit `"host":"smolpp-ai"` bypasses the wait but still obeys the
   overflow memory floor.
3. Never run two jobs at once in phase 1 (`maxConcurrent` stays 1 globally).
   Overflow is a substitute for a stalled local build, not extra throughput.

### Execution phases

Each overflow job is three bounded phases, all inside the existing 30-minute
timeout, with the phase recorded on the job (`phase: syncing|building|returning`):

1. **Syncing** — rsync the project tree from pi-docker's **local** disk to
   `<workRoot>/src/<project>` on the overflow host:
   `rsync -a --delete --exclude .git/index.lock --exclude .looparr <project.path>/ <host>:<workRoot>/src/<project>/`.
   Skip `node_modules` only if the project's Dockerfile installs dependencies;
   otherwise include it (a build that re-resolves dependencies on a Pi costs
   more than the sync). Record bytes and elapsed time on the job.
2. **Building** — run the same validated argv inside a named transient unit so
   cancel is deterministic:
   `ssh <host> systemd-run --user --scope --unit=looparr-build-<id> --collect docker build …`
   with `cwd` set to the synced tree, stdout/stderr streamed back into the
   existing log file. The remote daemon's BuildKit cache is keyed by project and
   survives between jobs, so a repeat build is cheap.
3. **Returning** — `docker save <image:tag>` on the overflow host, streamed into
   `ssh pi-docker docker load`, then record the returned image id on the job.
   Sizes observed so far: looparr 339 MB, Curatarr API 477 MB, splitarr 921 MB.
   Measured over the shared 1 GbE switch, the image transfer is ~10–13 s for
   the largest of those — but only when pi-docker has CPU headroom. The same
   stream stalled to ~5 MB/s and hung outright while the agents held pi-docker
   at load 5.9 on four cores (see the numbers under Verification). So the
   return step must stream with a retry and a bounded timeout rather than one
   long-lived pipe, and the preflight has to be measured under agent load.

`docker compose build` on a remote daemon builds nested `build:` services but
resolves bind mounts for `up` on the remote host, so compose stays a *build*
command only; the deploy still runs on pi-docker against the returned image.

### Memory guard per target

`pump()` currently reads `/proc/meminfo` in-process. For a remote target the
executor asks the host: `ssh <host> cat /proc/meminfo` (5 s poll while waiting,
`BatchMode=yes`, existing key, 5 s connect timeout). A preflight that fails
three times marks the target `unavailable`, logs it once, and puts the job back
on `local` rather than freezing the queue. The waiting state is exposed through
the existing `waitingForMemoryMb` field plus `waitingHost` so the UI can say
which machine is short.

### Cancel, timeout, restart

- **Queued on overflow** — same as today: mark cancelled, no remote work exists.
- **Syncing / building** — `SIGTERM` the local ssh process group (existing
  `killChild`), then `ssh <host> systemctl --user stop looparr-build-<id>` with
  the existing 10 s `SIGKILL` fallback. A remote unit that outlives the ssh
  client is the one real hazard of this design; the named unit is what makes it
  recoverable.
- **Timeout** — the existing 30-minute timer runs across all three phases; on
  expiry the same stop path runs and the job fails with the phase in `error`
  (e.g. `build exceeded 30 min during returning`).
- **Executor restart** — unchanged rule: a job that was `running` becomes
  `failed`. Add a best-effort sweep that stops any `looparr-build-*` user units
  found on enabled overflow hosts at boot, and record what it stopped.

### Visibility

No new panel. The existing build list gains a small host badge and the phase
while running; `/api/builds` already returns the whole job view, so the only
client change is rendering `host` and `phase`. Polling stays at 5 s.

### Agent contract

`buildQueueNote()` in `src/engine.js` gains one line: builds run on the tree
owner by default; the queue may place one on a configured overflow host when
pi-docker is short on memory, and agents must not try to choose a host, call
`ssh`, or start their own remote build. The rule that a step never runs
`docker … build` itself is unchanged.

## Options considered

| Option | Verdict |
| --- | --- |
| Raise `maxConcurrent` / drop the memory guard | Rejected. pi-docker has ~2.5 GB available and 4.9 GB swap in use; two concurrent builds would OOM the agents. |
| Independent queue on each host, UI merges both | Rejected. Two sources of truth, duplicate ids, two "cancel" targets, and no global memory accounting. |
| `DOCKER_HOST=ssh://…` / `docker --context` from the existing queue | Viable and less code, but cancel leaves a remote BuildKit job running, the image lands only on the overflow daemon, and compose bind-mount paths become ambiguous. Kept as the fallback if phase 1 proves too heavy. |
| rsync + named remote unit + `save`/`load` (recommended) | Explicit cancel, plain log streaming, warm remote cache, no new queue, no registry. Costs a source sync (~3 s for a 207 MB tree at 75 MB/s) and an image transfer (~10–13 s at 1 GbE). |
| Build on raspberrypi | Rejected. No Docker, 2.0 GB free disk, SD-card wear, already hosts the toolchains. |
| Registry (GHCR or a local `registry:2`) | Phase 2. Removes `save`/`load` and gives tag-based handoff, but adds a service, credentials and cleanup. |

## Files likely touched

- `src/build-queue.js` — target/host field, per-target memory probe hook,
  phase tracking, remote start/stop callbacks, overflow selection; keep all
  process spawning behind injectable implementations so tests need no ssh.
- `scripts/host-executor.js` — pass host config and probe/rsync/stop helpers
  into the queue, validate `host` on `POST /build`, put host/phase in `/builds`
  and `/health`.
- `src/hosts.js` — normalise the optional `buildHost` block (enabled, workRoot,
  minMemMb, sourceSyncTimeoutMs, imageReturn) and export it with the host.
- `server.js` — accept and validate `host` on `POST /api/builds`, keep the
  project lookup as the only path source.
- `src/engine.js` — one line in `buildQueueNote()`; no new transport.
- `public/app.js`, `public/styles.css` — host badge and phase text in the
  existing build rows.
- `scripts/test-build-queue.js` — extend; new `scripts/test-build-overflow.js`
  for selection, probe failure, sync/build/return failures, cancel and restart
  sweep; wire into `npm test`.
- `.project_documents/PROMOTION.md` / `README.md` — config and rollback note.

## Acceptance criteria

- With `buildHost.enabled: false` (default), queue behaviour, JSON shape,
  endpoints and UI are byte-for-byte unchanged; existing tests pass untouched.
- With one enabled overflow host, a build moves there only after the local
  memory wait threshold or an explicit `host`, never runs concurrently with a
  local build, and the job view shows host and phase throughout.
- A failed source sync, remote build or image return fails the job with the
  phase and exit code in `error`, releases the slot, and leaves the queue
  pumping.
- Cancel during any phase stops the remote `looparr-build-<id>` unit within
  10 s and frees the slot.
- Executor restart leaves no running job and no orphaned remote unit.
- Image throughput preflight: `save` + `load` of the splitarr image (921 MB)
  completes in under 90 s over the real switch **while pi-docker's agents are
  running**, or the host is not enabled. An idle-only number is not the gate.
- A returned image runs on pi-docker (`docker run --rm <image> <smoke command>`
  or the project's compose health check) before any promotion uses it.
- `npm test` and `git diff --check` clean; sandbox-first per `AGENTS.md`.

## Verification

1. Focused: `node scripts/test-build-overflow.js` (injected probe/spawn
   implementations, no ssh, no Docker) and `node scripts/test-build-queue.js`.
2. Host facts: `ssh smolpp-ai 'docker version && free -m && df -h /var/tmp'` and
   a timed `rsync --dry-run` of the largest project.
3. Network gate: `dd if=/dev/zero bs=1M count=400 2>/dev/null | ssh smolpp-ai
   'cat > /dev/null'`, both directions, once with the box idle and once with
   the agents running; record MB/s in this file. (`pv` and `socat` are not
   installed on pi-docker; `rsync` and `nc` are.)
   Baseline measured 2026-11-28 on the shared switch: 400 MB in 4.10 s
   (97.7 MB/s), 100 MB in 1.35 s (73.8 MB/s), 100 MB in 1.50 s (66.8 MB/s).
   Interleaved runs stalled at a timeout (20 s, ~5 MB/s) while pi-docker sat at
   load 5.92 / 3.1 GB available; `tailscale ping` stayed at 1 ms throughout, so
   the variance is sender CPU, not the link or the switch.
4. Real build in sandbox mode: enable the host, queue Curatarr's
   `docker compose build` with `"host":"smolpp-ai"`, watch `phase` go
   syncing → building → returning, then `docker run` the returned image on
   pi-docker.
5. Rollback drill: set `buildHost.enabled: false`, queue a build, confirm it
   runs locally.

## Prerequisites and open questions

- smolpp-ai needs Docker Engine installed (aarch64) and the executor's user in
  the `docker` group. Idle daemon cost on an 8 GB Pi is small but real, and the
  box also runs agents — hence the 1500 MB overflow floor and `enabled: false`
  by default.
- Resolved: the pi-docker ↔ smolpp-ai leg is LAN (one 1 GbE switch, direct
  Tailscale path, 1 ms) and fast enough for `save`/`load` even at the 921 MB
  image size. The remaining risk is not the link but pi-docker's own CPU: the
  executor, ssh and tailscaled all compete with the agents for four cores, so
  the sync and return phases need per-phase retry and should carry their byte
  counts on the job so a slow run is diagnosable from `/api/builds` alone.
- Optional follow-up, not a prerequisite: routing `192.168.1.202` over `eth0`
  instead of WireGuard would take one CPU-bound hop out of the transfer. Doing
  that means changing Tailscale subnet-route advertisement (`RouteAll` is on
  for raspberrypi's 192.168.4.0/22), so it is not worth touching unless the
  preflight fails under load.
- Should a local build that is already *running* be pre-empted when memory
  drops, or only new jobs diverted? Proposal: only new jobs; pre-emption is a
  separate change with its own restart semantics.
- Does `docker save` of a multi-tag compose build need every tag, or only the
  one compose `up` resolves? Record tags on the job so the return step is
  explicit rather than "everything in the daemon".
- Estimate: phase 1 ≈ 1–1.5 days including tests and one real cross-host build;
  registry phase 2 ≈ 1 day, not planned.
