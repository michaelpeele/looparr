'use strict';

const DEFAULT_BACKGROUND_WAIT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_CAPTURE_BUFFER = 64 * 1024;

function readConfiguredTimeout() {
  if (process.env.LOOPARR_BACKGROUND_WAIT_TIMEOUT_MS) {
    const parsed = Number(process.env.LOOPARR_BACKGROUND_WAIT_TIMEOUT_MS);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return DEFAULT_BACKGROUND_WAIT_TIMEOUT_MS;
}

const BACKGROUND_WAIT_TIMEOUT_MS = readConfiguredTimeout();

function formatBackgroundWaitTimeout(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms >= 60_000) {
    const minutes = ms / 60_000;
    return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)}m`;
  }
  return `${Math.round(ms / 1000)}s`;
}

function parseEvent(line) {
  if (typeof line !== 'string' || !line.trim()) return null;
  const trimmed = line.trim();
  const candidates = [trimmed];
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start && (start !== 0 || end !== trimmed.length - 1)) {
    candidates.push(trimmed.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function createOpenCodeActivityTracker(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : BACKGROUND_WAIT_TIMEOUT_MS;
  const onTimeout = typeof options.onTimeout === 'function' ? options.onTimeout : () => {};
  const schedule = typeof options.schedule === 'function'
    ? options.schedule
    : (fn, ms) => setTimeout(fn, ms);
  const cancel = typeof options.cancel === 'function'
    ? options.cancel
    : (id) => clearTimeout(id);

  let buffer = '';
  let waiting = false;
  let jobIds = [];
  let timer = null;
  let disposed = false;

  function cancelTimer() {
    if (timer != null) {
      cancel(timer);
      timer = null;
    }
  }

  function armTimer() {
    cancelTimer();
    if (disposed || !waiting) return;
    timer = schedule(() => {
      timer = null;
      if (disposed || !waiting) return;
      const ids = [...jobIds];
      waiting = false;
      jobIds = [];
      onTimeout({ timeoutMs, jobIds: ids });
    }, timeoutMs);
  }

  function clearWait() {
    waiting = false;
    jobIds = [];
    cancelTimer();
  }

  function processLine(line) {
    if (!line.trim()) return;
    const event = parseEvent(line);
    if (event && event.type === 'background_wait') {
      waiting = true;
      jobIds = Array.isArray(event.jobs)
        ? event.jobs.map((job) => job && job.id).filter((id) => typeof id === 'string' && id)
        : [];
      armTimer();
      return;
    }
    if (event) {
      if (!waiting) return;
      if (event.type === 'step_start'
        || event.type === 'step_finish'
        || event.type === 'session.idle'
        || event.type === 'session.error') {
        clearWait();
      } else {
        armTimer();
      }
      return;
    }
    if (waiting) armTimer();
  }

  function push(stream, chunk) {
    if (disposed || chunk == null) return;
    const text = String(chunk);
    if (!text) return;
    buffer += text;
    if (buffer.length > MAX_CAPTURE_BUFFER) buffer = buffer.slice(-MAX_CAPTURE_BUFFER);
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      processLine(line);
    }
    // Complete JSON objects can arrive without a trailing newline. Process
    // them now so the timeout starts even for a final, unterminated event.
    if (buffer.trim() && parseEvent(buffer)) {
      const line = buffer;
      buffer = '';
      processLine(line);
    }
  }

  function finish() {
    if (disposed || !buffer.trim()) return;
    const line = buffer;
    buffer = '';
    processLine(line);
  }

  function touch() {
    if (!disposed && waiting) armTimer();
  }

  function dispose() {
    disposed = true;
    buffer = '';
    clearWait();
  }

  return {
    push,
    finish,
    touch,
    dispose,
    timeoutMs,
    get waiting() { return waiting; },
    get jobIds() { return [...jobIds]; }
  };
}

module.exports = {
  BACKGROUND_WAIT_TIMEOUT_MS,
  DEFAULT_BACKGROUND_WAIT_TIMEOUT_MS,
  formatBackgroundWaitTimeout,
  createOpenCodeActivityTracker
};
