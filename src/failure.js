'use strict';

// Classifies a failed step so the engine knows whether another candidate is
// worth trying. Auth, entitlement and billing failures are terminal: switching
// model or runner cannot fix them.
const TERMINAL_RE = /\b(?:401|403)\b|unauthorized|forbidden|invalid[ _-]?api[ _-]?key|incorrect api key|api key (?:is )?(?:invalid|missing)|payment required|billing|subscription|out of credits|insufficient (?:credits|funds|balance)|plan (?:limit|required|upgrade)|higher_plan/i;

// Provider-shaped failures that another candidate may avoid.
const RETRYABLE_RE = /\b(?:429|500|502|503|504)\b|too many requests|rate[ _-]?limit|quota (?:exceeded|reached)|usage limit|throttl|tokens per minute|budget (?:exhausted|exceeded)|max[\s-]?price (?:exceeded|reached)|spend(?:ing)? limit (?:exceeded|reached)|timed? out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|EPROTO|TLS handshake failed|fetch failed|EAI_AGAIN|ENOTFOUND|model (?:not found|does not exist|unsupported|unavailable)|unsupported (?:field|property|parameter|model)|reasoning_details|provider error|overloaded|internal server error|service temporarily unavailable|all targets were skipped by pre-dispatch filters|requires\s+more\s+credits|can\s+only\s+afford\s+\d[\d,]*(?:\s+tokens?)?|would\s+exceed\s+your\s+available\s+credits|in[\s-]?flight\s+requests\s+settle/i;

// Narrow transient OpenCode transport failures: TLS/protocol/connection resets
// that clear on their own. Used to resume the SAME session with a literal
// `continue` before model/runner failover. Terminal auth/cert-config text wins.
const TRANSIENT_TRANSPORT_RE = /\bEPROTO\b|TLS handshake failed|SSL routines\s*:[^\n]*:(?:wrong version number|unexpected eof while reading|ssl\/tls alert handshake failure)|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|\bENOTFOUND\b|\bECONNREFUSED\b|socket hang up|fetch failed/i;

// Transient process kills: SIGKILL / exit 137 (128+9), OOM, and resource/cgroup
// kills of the agent CLI. Phrasing matches what engine.sprintExitFailure emits.
// Terminal (auth/billing/permission) text always wins over this class.
const TRANSIENT_KILL_RE = /\bsigkill\b|\bexit(?:ed)?\b[^.\n]*\b137\b|\bcode 137\b|\boom\b|out of memory|memory (?:limit|pressure)|cgroup|resource[\s/_-]*(?:kill|limit|constraint)|killed by (?:the )?(?:oom|kernel|cgroup|resource)/i;

// A provider 429 can name its own retry window. The structured form
// (`{"code":"provider.free-limit","retryAfterMs":37688000}`) is milliseconds;
// a `retry-after` header/key is seconds; prose (`reset after 1m`, `retry after
// 30 seconds`, `try again in 2 hours`) carries its own unit.
const RETRY_AFTER_MS_KEY_RE = /retry[_-]?after[_-]?ms["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/i;
const RETRY_AFTER_SECONDS_KEY_RE = /retry[_-]after["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/i;
const RETRY_AFTER_DURATION_RE = /(?:retry|reset|try)(?:\s+again)?\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\b/i;

const RETRY_AFTER_UNIT_MS = {
  ms: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60000,
  min: 60000,
  mins: 60000,
  minute: 60000,
  minutes: 60000,
  h: 3600000,
  hr: 3600000,
  hrs: 3600000,
  hour: 3600000,
  hours: 3600000
};

// The wait the provider asked for, in milliseconds, or null when the text has
// no retry window. Used to stop a free lane being re-hit before it is ready.
function retryAfterMsFromText(text) {
  const value = String(text || '');
  if (!value.trim()) return null;

  const msKey = RETRY_AFTER_MS_KEY_RE.exec(value);
  if (msKey) {
    const ms = Math.round(Number(msKey[1]));
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  const secondsKey = RETRY_AFTER_SECONDS_KEY_RE.exec(value);
  if (secondsKey) {
    const seconds = Number(secondsKey[1]);
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  }

  const duration = RETRY_AFTER_DURATION_RE.exec(value);
  if (duration) {
    const amount = Number(duration[1]);
    const unitMs = RETRY_AFTER_UNIT_MS[duration[2].toLowerCase()];
    if (Number.isFinite(amount) && amount > 0 && unitMs) return Math.round(amount * unitMs);
  }

  return null;
}

function classifyFailure(text, { isRateLimit } = {}) {
  const value = String(text || '');
  if (!value.trim()) return 'stop';
  if (TERMINAL_RE.test(value)) return 'stop';
  if (typeof isRateLimit === 'function' && isRateLimit(value)) return 'advance';
  if (RETRYABLE_RE.test(value)) return 'advance';
  return 'stop';
}

// True for provider/transport failures that retry or failover can clear but a
// code fix cannot: rate limits, 429/5xx, timeouts and transient TLS/transport
// errors. Terminal auth/billing text classifies as 'stop', so it never matches.
function isProviderFailure(text, { isRateLimit } = {}) {
  const value = String(text || '');
  if (!value.trim()) return false;
  return classifyFailure(value, { isRateLimit }) === 'advance';
}

// True only for a transient SIGKILL/OOM/resource kill that is not also a
// terminal auth/billing/permission failure. Terminal always wins.
function isTransientKill(text) {
  const value = String(text || '');
  if (!value.trim()) return false;
  if (TERMINAL_RE.test(value)) return false;
  return TRANSIENT_KILL_RE.test(value);
}

// True only for a narrow transient OpenCode transport failure (TLS/protocol/
// connection reset) that is not also a terminal auth/cert-config failure.
// Terminal always wins.
function isTransientTransport(text) {
  const value = String(text || '');
  if (!value.trim()) return false;
  if (TERMINAL_RE.test(value)) return false;
  return TRANSIENT_TRANSPORT_RE.test(value);
}

module.exports = { classifyFailure, isProviderFailure, isTransientKill, isTransientTransport, retryAfterMsFromText, TERMINAL_RE, RETRYABLE_RE, TRANSIENT_KILL_RE, TRANSIENT_TRANSPORT_RE };
