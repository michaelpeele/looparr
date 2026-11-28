# PLAN — Honor the provider's retry window on a 429

Plan item: `plan.md` → **Provider retry window batch**.

## Problem

Looparr paused a rate-limited project with a fixed backoff
(`settings.rateLimitPauseSeconds`, clamped to 5–600 s) and ignored the wait the
provider published. A real log showed:

```
provider.free-limit  retryAfterMs: 37688000   (≈ 10.5 h)
```

while the engine retried after 60 s, so the same free lane was hit long before
the provider said it was ready. Rotation cooling used the same short window, so
the model came back into rotation early too.

## Change

- `src/failure.js`: new `retryAfterMsFromText(text)` parses the provider's own
  window from three shapes:
  - structured millisecond key — `"retryAfterMs":37688000`, `retry_after_ms: 1500`
  - header/second key — `retry-after: 42` (seconds)
  - prose with a unit — `(reset after 1m)`, `retry after 30 seconds`,
    `try again in 2 hours`
- `src/engine.js`: `rateLimitPauseMs(text)` now takes the failed step output and
  uses `max(configured pause, provider window)`, capped at
  `MAX_RATE_LIMIT_PAUSE_MS` (12 h) so an absurd value cannot park a project
  indefinitely. All three backoff sites pass their text:
  single-step `handleClose`, candidate failover `tryNextCandidate`, and
  `sprintRateLimit`.
- Rotation cooling (`rotationStore.markCooling`) uses the same pause, so a model
  is not returned to the rotation before its window.
- The backoff log names the provider window when it differs from the pause:
  `Provider backoff engaged. Retrying in 43200s (provider asked for 37688s).`

## Tests

`scripts/test-failure-classification.js` gains six parsing cases (structured ms,
`retry_after_ms`, `retry-after` seconds, `reset after 1m`, `retry after 30
seconds`, `try again in 2 hours`) and three "no window" guards. Existing
`test-self-heal`, `test-transient-transport-retry`, `npm test` stay green.

## Notes

- This is the retry-timing half of the 429 work; the self-heal half
  (`isProviderFailure`, commit `1a94c22`) stopped a provider failure from
  starting a heal round.
- No new setting: the cap is a constant so the UI and schema are unchanged.
