# TLS handshake continue-retry

Status: draft 2026-11-28. Trigger: analyze step exited with code 1; log showed `EPROTO: The TLS handshake failed. Does the server speak TLS on this port?` in OpenCode output. User reports occasional transient in live terminal; manual "continue" in resumed session recovers.

## Problem

`src/failure.js` has no explicit TLS/EPROTO/SSL handshake transient pattern. `classifyFailure` falls to `stop` for unmatched text. `src/engine.js` `handleClose` on nonzero: rate-limit pause only for `runner.isRateLimit`; then auth detect; then `parkStepError(..., checkpoint:true)`. `tryNextCandidate` advances to another model/runner for retryable/rate-limit failures but never retries the same model/session with a continue prompt. Result: transient TLS/network handshake failure parks the step as error.

User request: "wait 10 seconds and send `continue` before moving onto the next runner?" clarified as "literally sending continue as a prompt in a resumed session".

## Goal

For narrow transient transport failures during an OpenCode step, retry once in the same resumed OpenCode session by sending literal prompt `continue` after a 10s delay, before model/runner failover or parking. Keep bounded, auditable, and safe.

## Non-goals

- No generic retry for all nonzero exits.
- No retry for auth/billing/entitlement/cert-config/persistent failures.
- No change to runner failover semantics except ordering: same-session transient continue retry happens before candidate failover when eligible.
- No Vibe/Kilo-specific session-continue in this patch unless they already support equivalent resume+prompt semantics; gate to OpenCode first.

## Detection

Add narrow transient transport matcher. Terminal wins first.

`src/failure.js`:
- Add `TRANSIENT_TRANSPORT_RE` (name bikeshed ok: `TRANSIENT_NETWORK_RE`) matching explicit transport/TLS handshake failures:
  - `/\bEPROTO\b/i`
  - `/TLS handshake failed/i`
  - `/ssl routines/i`? careful - may include cert verification; exclude terminal/cert-config? better include only clear handshake/network-transient phrases.
  - `/CLIENT_HELLO|handshake alert|wrong version number/i`? maybe.
  - `/ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|network.*(unreachable|down)|connection reset/i` as transport class? Many already in `RETRYABLE_RE`; but continue-retry should be narrower than model failover. Use separate matcher for "same-session continue worth trying": handshake/EPROTO/fetch failed/ECONNRESET/socket hang up/ETIMEDOUT/EAI_AGAIN? Need evidence; start narrow.
- Export `isTransientTransport(text)` or `classifyTransientTransport`. It must return false when `TERMINAL_RE` matches.

Recommended initial narrow set:
```js
const TRANSIENT_TRANSPORT_RE = /\bEPROTO\b|TLS handshake failed|SSL routines\s*:[^\n]*:(?:wrong version number|unexpected eof while reading|ssl\/tls alert handshake failure)|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|\bENOTFOUND\b|\bECONNREFUSED\b|socket hang up|fetch failed/i;
```
Do not match generic `certificate`/`self signed certificate`/`unable to verify` as auto-continue-safe; those are often config/persistent.

Also consider `classifyFailure`: current `RETRYABLE_RE` already catches ECONNRESET/ETIMEDOUT/ECONNREFUSED/socket hang up; adding EPROTO/TLS handshake/fetch failed/EAI_AGAIN/ENOTFOUND there makes model failover possible. Same-session continue retry should happen before failover, but adding to RETRYABLE_RE also changes behavior where session missing - acceptable if bounded? Better: add to both? Or have engine check transient-transport before tryNextCandidate.

## Engine state

`src/engine.js` runtime/auto-resume snapshot fields:
- `transientTransportRetryCount` (integer >=0), bounded by `autoResume.TRANSIENT_TRANSPORT_RETRY_LIMIT` (default 1).
- Optional `transientTransportRetryAt` not needed; reuse `rt.resumeAt` + `rt.status='rateLimited'`-like wait? Or keep status idle/error? Better use dedicated wait status? Existing statuses include `rateLimited`; UI shows countdown. Reuse `rateLimited`/backoff-like wait carefully, but semantics differ. Alternatively add internal `resumeAt` with `status='idle'` blocked by resumeAt? `eligibleProjects` excludes resumeAt.
- Optional audit reason.

`src/auto-resume.js`:
- define/export `TRANSIENT_TRANSPORT_RETRY_LIMIT = 1` (or 2, but user asked wait 10s and send continue; start 1).
- `TRANSIENT_TRANSPORT_COOLDOWN_MS = 10_000`.
- sanitize/persist `transientTransportRetryCount` in snapshot like `transientKillRetryCount`.
- restore and bound it.

## Engine flow

In `handleClose`, before auth-failure parking and before `parkStepError`, after rate-limit branch and after RECOVER branch, only for normal phase close with `code !== 0`:

```js
if (shouldRetryTransientTransport(project, rt, phase, runner, task)) {
  scheduleTransientTransportContinue(project, rt, phase, task, runner);
  return;
}
```

`shouldRetryTransientTransport` gates:
- `code !== 0` (caller knows)
- `phase` is resumable normal step; exclude `RECOVER_PHASE`? recover already special; maybe allow seed/analyze/implement/plan phases where session resume makes sense. Exclude when no task/session semantics? OpenCode session exists only after capture.
- `runner?.id === 'opencode'` (literal continue in resumed OpenCode session requested; Vibe/Kilo semantics unverified)
- not terminal by `classifyFailure`/`TERMINAL_RE` and not authFailures.detect? terminal wins.
- `failure.isTransientTransport(rt.stepOutput)` true, or narrow RE match.
- session available: `normalizeOpenCodeSessionId(rt.opencodeSessionId) || normalizeOpenCodeSessionId(rt.resumeSessionId)` present; optionally verify exists? `opencodeSessionExists` may be expensive, but avoids bad resume. Can check async before scheduling.
- attempt count < limit.
- not plan-confirm/waiting states.
- optional: `!rt.recoveryContext`.

`scheduleTransientTransportContinue`:
- increment `rt.transientTransportRetryCount` (or set attempt).
- clear `rt.child`, keep `rt.active`.
- set `rt.nextPhase = phase`, `rt.currentTask = task.text`, `rt.stepTask = task`.
- set `rt.resumeSessionId = sessionId`; `rt.opencodeSessionId = sessionId`.
- set `rt.status = 'rateLimited'`? Or new status? `rateLimited` has UI countdown behavior and `start()` currently refuses auto-start while rateLimited/resumeAt future unless manual. `start()` allows manual to clear resumeAt. Also auto path: `eligibleProjects` excludes resumeAt; scheduleTick wakes via resumeAt? Need to confirm timer. Simpler: set `rt.resumeAt = Date.now()+10000`, `rt.status='idle'` not enough because eligible excludes resumeAt; can set status `rateLimited` and `resumeAt`; but start() blocks auto resumeAt for rateLimited. Maybe set `status='idle'` and `resumeAt` and have tick/startStep respect it? `eligibleProjects` returns false when resumeAt. Need wakeup timer like rateLimitRetry.
- Append log: `↻ Transient transport failure (EPROTO/TLS handshake...); resuming same OpenCode session in 10s with "continue" (attempt 1/1).`
- `autoResume.snapshot(project, rt, 'checkpoint')` / write checkpoint intent with resumeSessionId/opencodeSessionId and phase/task.
- clear `rt.stepOutput`? keep tail for audit? maybe preserve in log only; clear before next run to avoid repeated detection.
- set `rt.modelFallbackPending = false`? not a model fallback.
- schedule wakeup `setTimeout(scheduleTick, 10000+25)`; also `emitState()`.

On next `startStep`, if a one-shot continue prompt flag is set, use prompt `continue` (literal) instead of normal phase prompt. Need state: `rt.resumeContinuePrompt = 'continue'` or `rt.transientTransportContinuePending = true`.

Careful: `startStep` currently builds normal prompt by phase. For this retry, user asked to "literally sending continue as a prompt in a resumed session". So override prompt to `continue` (or `Continue.`?) exactly as user said: "send \\"continue\\"". Use `continue`.

Implementation option:
- set `rt.pendingContinuePrompt = 'continue'`; in `startStep`, after phase/task resolved and before prompt render, if pendingContinuePrompt and same phase/task/session retry context, prompt = pendingContinuePrompt; clear flag; do not inject normal seed/analyze/implement template. Still pass `sessionId`.
- But `startStep` expects to build prompt from phase templates and handoff files. For implement, it reads `.looparr/next_prompt.txt`; for analyze/seed similar. Sending `continue` should not require re-reading handoff as prompt body; it should resume session. Also avoid promotion rule injection? maybe not necessary; `continue` is enough.
- Alternatively in `spawnRunnerAttempt`/`startStep`, when `rt.transientTransportContinuePending`, set `prompt='continue'` and keep phase/status bookkeeping.

State shape:
```js
rt.transientTransportContinuePending = false;
rt.transientTransportRetryCount = 0;
```
Snapshot both? Pending flag should persist across restart if resumeAt not elapsed? Maybe persist pending + resumeAt + resumeSessionId.

## Interaction with failover

If same-session continue retry is eligible, do it before `tryNextCandidate`. If retry limit exhausted or session unavailable, fall through to existing `tryNextCandidate`/`parkStepError`. `classifyFailure` may currently return `stop` for EPROTO; update it to `advance`? That would also allow model failover when continue retry impossible. Good fallback.

## Risks / safeguards

- Duplicate side effects: continue in same session may re-run tool calls if model lost context; risk similar to manual continue. Mitigate by narrow detection, limit 1, same session only.
- Persistent TLS/config issue: retry once then failover/park.
- Session missing/not resumable: skip continue retry, fall through.
- Output accumulation: clear or mark stepOutput so same failure text does not retrigger loop.
- Waiting states/plan confirmation: never auto-continue.
- Auth/billing: terminal wins.

## Tests

Add/extend:
- `scripts/test-failure-classification.js`: EPROTO/TLS handshake/fetch failed/EAI_AGAIN classify as advance or transient transport as designed; terminal cert/auth still stop.
- `scripts/test-auto-resume.js` or new `scripts/test-transient-transport-retry.js`: nonzero opencode exit with EPROTO + existing session => schedules 10s continue retry, same phase/task/model/runner, prompt `continue`, resumeSessionId preserved, count incremented; second failure parks/failover; missing session falls back; terminal/auth does not retry; Vibe/Kilo excluded initially.
- Engine close-handler unit via mocked runner/rt if test style supports; else integration-style script.

## Verification

- `node scripts/test-failure-classification.js`
- focused new test
- `npm test`
- `git diff --check`

## Open decisions

- Include ECONNRESET/ETIMEDOUT/socket hang up in same-session continue retry or only EPROTO/TLS handshake? User reported TLS handshake; broader transport may help but increases duplicate-risk.
- Retry limit 1 or 2.
- Status during 10s wait: reuse `rateLimited`+`resumeAt` (UI shows countdown) or add `retrying` status; reuse avoids UI/schema churn.
- Exact prompt text: `continue` vs `Continue.`; use `continue`.
