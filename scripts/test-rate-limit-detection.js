'use strict';

const assert = require('node:assert/strict');
const { isRateLimit, isModelFailure } = require('../src/runners/opencode.js');

const falsePositives = [
  'Rate limit detected. Retrying in 600s.',
  'Provider backoff engaged. Retrying in 600s.',
  '{"tool":"grep","output":"Rate limit detected. Retrying in 600s."}',
  '- [ ] Document rate limit handling and 429 backoff',
  'Keep next_prompt.txt Lean: Only have what’s needed for the next task',
  'throttle the throughput to stay under budget',
  'Output containing 429, rate limit, quota, usage limit, or throttle pauses only that project.',
  'status rateLimited',
  'rate limit detected',
  'Tokens per minute is a budget metric, not an error',
  'We track tokens per minute usage in the dashboard',
  'The plan mentions tokens per minute and 429 handling as prose',
  '"status":400',
  '{"status":200,"message":"ok"}',
  'the team reviewed the budget for next quarter',
  'max price is configured in the account settings',
  'a spending limit exists on the card',
  'status: 402',
  '{"status":402,"message":"Payment Required"}',
  'credits are available in the account settings',
  '{"statusCode":400,"message":"Bad Request"}'
];

const truePositives = [
  'HTTP 429',
  'HTTP/1.1 429 Too Many Requests',
  '429 too many requests',
  'status: 429',
  'code=429',
  '429: quota exceeded',
  'quota exceeded',
  'usage limit reached',
  'rate limit error',
  'API rate limit exceeded',
  'throttling error',
  'throttled request',
  'SessionError: [429]: Tokens per minute limit exceeded - too many tokens processed. (reset after 1m)',
  'Tokens per minute limit exceeded',
  '[429]: Tokens per minute limit exceeded',
  '"status":429',
  "'code': 429",
  '{"status":429,"message":"Too Many Requests"}',
  'Error: Vibe budget exhausted.',
  'budget exceeded',
  'max price exceeded',
  'spending limit reached',
  'error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
  '{"type":"error","error":{"type":"provider.free-limit","message":"Free usage limit reached"}}',
  'requires more credits',
  'you can only afford 48954 tokens',
  'would exceed your available credits',
  'retry after in-flight requests settle',
  '{"type":"error","error":{"type":"provider.quota","status":402,"message":"This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 48954."}}',
  '{"type":"error","error":{"type":"provider.quota","status":402,"message":"This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits."}}',
  '{"statusCode":429,"message":"Too Many Requests"}',
  '{"statusCode":429,"message":"Sign up for free to continue and explore 500 other models. Takes 2 minutes, no credit card required. Or come back later.","isRetryable":true}'
];

for (const text of falsePositives) {
  assert.equal(isRateLimit(text), false, `false positive: ${text}`);
}

for (const text of truePositives) {
  assert.equal(isRateLimit(text), true, `missed rate limit: ${text}`);
}

// An agent that commits inside a step prints the commit body and diff to stderr.
// The commit that documents the widened 429 pattern must not trip the pattern.
const gitNoise = [
  [
    'commit 4cfcc6f8a1b2c3d4e5f60718293a4b5c6d7e8f90',
    'Author: Michael Peele <michael@example.com>',
    'Date: Mon Nov 23 01:09:16 2026 +0000',
    '',
    '    fix(engine): name runner default model, widen 429 parser',
    '',
    '    - src/runners/opencode.js: RATE_LIMIT_PATTERN now matches bracketed',
    "      [429]:, '429: tokens per minute', and 'tokens per minute limit",
    "      exceeded/reached' so SessionError rate-limit lines trip the fallback.",
    '',
    'diff --git a/src/engine.js b/src/engine.js',
    'index 4cfcc6f..6fc2a7c 100644',
    '--- a/src/engine.js',
    '+++ b/src/engine.js',
    '@@ -712,11 +712,17 @@ function rateLimitRetry(project, rt, pauseMs) {',
    "+  return `${runner?.label || 'Runner'} default`;",
    "-  const currentModel = models[rt.modelIndex] || 'OpenCode default';"
  ].join('\n'),
  "+ expect(isRateLimit('HTTP 429 rate limit exceeded')).toBe(true)",
  "- '429: quota exceeded' moved to the new parser test",
  [
    'commit 5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7',
    'Author: Michael Peele <michael@example.com>',
    'Date: Sun Nov 29 12:00:00 2026 +0000',
    '',
    '    fix(runner): detect OpenRouter 402 quota wording',
    '',
    '    - match "requires more credits" and "can only afford 48954"',
    "      so provider.quota lines trip model failover.",
    '',
    'diff --git a/src/runners/opencode.js b/src/runners/opencode.js',
    'index 1a2b3c4..5d6e7f8 100644',
    '--- a/src/runners/opencode.js',
    '+++ b/src/runners/opencode.js',
    '@@ -232,6 +232,10 @@ const RATE_LIMIT_PATTERN = ...',
    '+requires\\s+more\\s+credits|can\\s+only\\s+afford\\s+\\d[\\d,]*',
    '-quota\\s+(?:exceeded|reached)'
  ].join('\n'),
  [
    'commit 6b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708',
    'Author: Michael Peele <michael@example.com>',
    'Date: Sun Nov 29 18:00:00 2026 +0000',
    '',
    '    docs(runner): describe model-unavailable failover',
    '',
    '    - provider.no-route and Model unavailable: are documented here',
    '      so this commit body must not be read as a live provider error.',
    '',
    'diff --git a/docs/rotation.md b/docs/rotation.md',
    'index 2b3c4d5..6e7f809 100644',
    '--- a/docs/rotation.md',
    '+++ b/docs/rotation.md',
    '@@ -1,3 +1,4 @@',
    '+The plan explains provider.no-route and Model unavailable: wording.',
    '-Model unavailable: was not documented'
  ].join('\n')
];

for (const text of gitNoise) {
  assert.equal(isRateLimit(text), false, `git output misread as rate limit: ${text.slice(0, 60)}`);
}

const noisyTail = `${gitNoise[0]}\nSessionError: [429]: Tokens per minute limit exceeded - too many tokens processed. (reset after 1m)`;
assert.equal(isRateLimit(noisyTail), true, 'a real 429 after git output is still detected');

const quotaNoisyTail = `${gitNoise[2]}\n{"type":"error","error":{"type":"provider.quota","status":402,"message":"This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 48954."}}`;
assert.equal(isRateLimit(quotaNoisyTail), true, 'a real 402 quota error after git output is still detected');

const modelFalsePositives = [
  'The plan mentions model availability and failover',
  '{"type":"error","error":{"type":"provider.free-limit","message":"Free usage limit reached"}}'
];

const modelTruePositives = [
  'provider.no-route',
  'Model unavailable: kilo/baidu/ernie-5.5-flash-preview:free',
  '{"type":"error","error":{"type":"provider.no-route","message":"Model unavailable: kilo/baidu/ernie-5.5-flash-preview:free"}}'
];

for (const text of modelFalsePositives) {
  assert.equal(isModelFailure(text), false, `model-failure false positive: ${text}`);
}

for (const text of modelTruePositives) {
  assert.equal(isModelFailure(text), true, `missed model failure: ${text}`);
}

for (const text of gitNoise) {
  assert.equal(isModelFailure(text), false, `git output misread as model failure: ${text.slice(0, 60)}`);
}

const modelNoisyTail = `${gitNoise[3]}\n{"type":"error","error":{"type":"provider.no-route","message":"Model unavailable: kilo/baidu/ernie-5.5-flash-preview:free"}}`;
assert.equal(isModelFailure(modelNoisyTail), true, 'a real model-unavailable error after git output is still detected');

console.log(
  `Rate-limit detection: ${falsePositives.length + gitNoise.length + modelFalsePositives.length} false positives rejected, ${truePositives.length + modelTruePositives.length + 3} signatures detected.`
);
