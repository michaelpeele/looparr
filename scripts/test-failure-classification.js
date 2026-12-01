'use strict';

const assert = require('node:assert/strict');
const { classifyFailure, isProviderFailure, isTransientKill, isTransientTransport, retryAfterMsFromText } = require('../src/failure');

const isRateLimit = (text) => /\b429\b|rate[ _-]?limit/i.test(String(text));

const cases = [
  ['advance', 'HTTP 429 Too Many Requests', { isRateLimit }],
  ['advance', 'SessionError: [429]: Tokens per minute limit exceeded', { isRateLimit }],
  ['advance', 'Error: provider returned [400]: unsupported property reasoning_details', {}],
  ['advance', 'Error: 503 service unavailable', {}],
  ['advance', 'Error: model not found', {}],
  ['advance', 'connect ECONNREFUSED 172.17.0.1:4187', {}],
  ['advance', 'read ECONNRESET', {}],
  ['advance', 'write EPROTO (SSL routines:unexpected eof while reading)', {}],
  ['advance', 'fetch failed: TLS handshake failed', {}],
  ['advance', 'TypeError: fetch failed', {}],
  ['advance', 'getaddrinfo EAI_AGAIN api.example.com', {}],
  ['advance', 'SessionError: Service temporarily unavailable: all targets were skipped by pre-dispatch filters', {}],
  ['advance', 'Error: Vibe budget exhausted.', {}],
  ['advance', 'max price exceeded', {}],
  ['advance', 'error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.', {}],
  ['advance', '{"type":"error","error":{"type":"provider.quota","status":402,"message":"This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 48954."}}', {}],
  ['advance', '{"type":"error","error":{"type":"provider.quota","status":402,"message":"This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits."}}', {}],
  ['stop', 'status: 402', {}],
  ['stop', '{"status":402,"message":"Payment Required"}', {}],
  ['stop', 'Error: billing: subscription required', {}],
  ['stop', 'Error: 401 invalid api key', {}],
  ['stop', '401 unauthorized ... TLS handshake failed', {}],
  ['stop', 'invalid api key EPROTO', {}],
  ['stop', 'Error: 403 forbidden', {}],
  ['stop', 'payment required: out of credits', {}],
  ['stop', 'handoff missing', {}],
  ['stop', 'rotation success', {}],
  ['stop', '', {}]
];

for (const [expected, text, options] of cases) {
  assert.equal(classifyFailure(text, options), expected, `classify ${JSON.stringify(text)}`);
}

// isTransientKill: SIGKILL / exit 137 / OOM / cgroup-kill phrasings are
// retryable transient kills; terminal auth/billing/permission text always wins.
const sprintKillMessage = 'Sprint implement killed by SIGKILL (exit 137) — likely OOM or a resource/cgroup kill of the agent CLI. Reduce memory pressure or raise the limit, then resume.';
const transientCases = [
  sprintKillMessage,
  'process killed by SIGKILL',
  'Sprint implement exited with code 137',
  'exit 137',
  'JavaScript heap out of memory',
  'OOMKilled: container exceeded memory limit',
  'cgroup memory limit exceeded, killed by kernel',
  'resource/cgroup kill of the agent CLI'
];
for (const text of transientCases) {
  assert.equal(isTransientKill(text), true, `transient kill ${JSON.stringify(text)}`);
}

const terminalKillCases = [
  '401 unauthorized: killed by OOM after SIGKILL',
  'invalid api key (exit 137 SIGKILL)',
  'billing subscription required; process OOM killed',
  '403 forbidden cgroup kill'
];
for (const text of terminalKillCases) {
  assert.equal(isTransientKill(text), false, `terminal wins ${JSON.stringify(text)}`);
}

const nonKillCases = ['', 'handoff missing', 'Sprint implement exited with code 1', 'rate limit exceeded'];
for (const text of nonKillCases) {
  assert.equal(isTransientKill(text), false, `non-kill ${JSON.stringify(text)}`);
}

// isTransientTransport: narrow OpenCode transport failures are retryable; a
// terminal auth/cert-config failure that mentions the same text still wins.
const transportCases = [
  'write EPROTO (SSL routines:unexpected eof while reading)',
  'fetch failed: TLS handshake failed',
  'TypeError: fetch failed',
  'getaddrinfo EAI_AGAIN api.example.com',
  'read ECONNRESET',
  'socket hang up'
];
for (const text of transportCases) {
  assert.equal(isTransientTransport(text), true, `transient transport ${JSON.stringify(text)}`);
}
const terminalTransportCases = [
  '401 unauthorized ... TLS handshake failed',
  'invalid api key EPROTO'
];
for (const text of terminalTransportCases) {
  assert.equal(isTransientTransport(text), false, `terminal wins ${JSON.stringify(text)}`);
}
for (const text of ['', 'handoff missing', 'SyntaxError: unexpected token']) {
  assert.equal(isTransientTransport(text), false, `non-transport ${JSON.stringify(text)}`);
}

// isProviderFailure: retry/failover-owned failures (429, 5xx, transport/TLS)
// must never start a self-heal round; terminal auth/billing and code errors
// still classify as 'stop' so a real defect can be healed.
const providerFailureCases = [
  'HTTP 429 Too Many Requests',
  'error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
  'write EPROTO (SSL routines:unexpected eof while reading)',
  'Error: EPROTO: The TLS handshake failed. Does the server speak TLS on this port?',
  'Error: 503 service unavailable',
  '{"type":"error","error":{"type":"provider.quota","status":402,"message":"This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 48954."}}',
  '{"type":"error","error":{"type":"provider.quota","status":402,"message":"This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits."}}'
];
for (const text of providerFailureCases) {
  assert.equal(isProviderFailure(text, { isRateLimit }), true, `provider failure ${JSON.stringify(text)}`);
}
for (const text of ['', 'handoff missing', 'SyntaxError: unexpected token', 'Error: 401 invalid api key', 'status: 402']) {
  assert.equal(isProviderFailure(text, { isRateLimit }), false, `not provider failure ${JSON.stringify(text)}`);
}

// retryAfterMsFromText: the provider's own retry window on a 429.
const retryAfterCases = [
  ['{"error":{"code":"provider.free-limit","retryAfterMs":37688000}}', 37688000],
  ['retry_after_ms: 1500', 1500],
  ['retry-after: 42', 42000],
  ['Error: 429 too many requests (reset after 1m)', 60000],
  ['429: retry after 30 seconds', 30000],
  ['429: try again in 2 hours', 7200000]
];
for (const [text, expected] of retryAfterCases) {
  assert.equal(retryAfterMsFromText(text), expected, `retry-after ${JSON.stringify(text)}`);
}
for (const text of ['', 'HTTP 429 Too Many Requests', 'SyntaxError: unexpected token']) {
  assert.equal(retryAfterMsFromText(text), null, `no retry-after ${JSON.stringify(text)}`);
}

console.log(`failure classification: ${cases.length} classify cases + ${transientCases.length + terminalKillCases.length + nonKillCases.length} transient-kill cases + ${transportCases.length + terminalTransportCases.length + 3} transient-transport cases matched, ${providerFailureCases.length + 5} provider-failure cases matched, ${retryAfterCases.length + 3} retry-after cases matched.`);
