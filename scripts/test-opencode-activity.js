'use strict';

const assert = require('node:assert/strict');
const {
  BACKGROUND_WAIT_TIMEOUT_MS,
  DEFAULT_BACKGROUND_WAIT_TIMEOUT_MS,
  createOpenCodeActivityTracker,
  formatBackgroundWaitTimeout
} = require('../src/runners/opencode-activity');

function fakeClock() {
  let nextId = 0;
  const timers = new Map();
  return {
    schedule(fn, ms) {
      const id = ++nextId;
      timers.set(id, { fn, ms });
      return id;
    },
    cancel(id) {
      timers.delete(id);
    },
    count() {
      return timers.size;
    },
    fireAll() {
      const entries = [...timers.values()];
      timers.clear();
      for (const entry of entries) entry.fn();
    }
  };
}

function waitLine(jobId = 'sh_job_1') {
  return `${JSON.stringify({
    type: 'background_wait',
    timestamp: 1795978825536,
    sessionID: 'ses_test',
    jobs: [{ id: jobId, kind: 'shell', title: 'grep ...' }]
  })}\n`;
}

function testArmsOnBackgroundWait() {
  const clock = fakeClock();
  const tracker = createOpenCodeActivityTracker({ timeoutMs: 1000, schedule: clock.schedule, cancel: clock.cancel });
  tracker.push('out', waitLine('sh_2287346c000182zRnKUYLas132'));
  assert.equal(tracker.waiting, true);
  assert.deepEqual(tracker.jobIds, ['sh_2287346c000182zRnKUYLas132']);
  assert.equal(clock.count(), 1);
  tracker.dispose();
}

function testProgressResetsTimer() {
  const clock = fakeClock();
  const tracker = createOpenCodeActivityTracker({ timeoutMs: 1000, schedule: clock.schedule, cancel: clock.cancel });
  tracker.push('out', waitLine());
  assert.equal(clock.count(), 1);
  tracker.push('out', `${JSON.stringify({ type: 'tool_use', sessionID: 'ses_test' })}\n`);
  assert.equal(tracker.waiting, true);
  assert.equal(clock.count(), 1);
  tracker.dispose();
}

function testStepStartClearsWait() {
  const clock = fakeClock();
  const tracker = createOpenCodeActivityTracker({ timeoutMs: 1000, schedule: clock.schedule, cancel: clock.cancel });
  tracker.push('out', waitLine());
  tracker.push('out', `${JSON.stringify({ type: 'step_start', sessionID: 'ses_test' })}\n`);
  assert.equal(tracker.waiting, false);
  assert.equal(clock.count(), 0);
  tracker.dispose();
}

function testNonJsonOutputResetsTimer() {
  const clock = fakeClock();
  const tracker = createOpenCodeActivityTracker({ timeoutMs: 1000, schedule: clock.schedule, cancel: clock.cancel });
  tracker.push('out', waitLine());
  tracker.push('out', 'shell output without JSON\n');
  assert.equal(tracker.waiting, true);
  assert.equal(clock.count(), 1);
  tracker.dispose();
}

function testTimeoutReportsJobIds() {
  const clock = fakeClock();
  const fired = [];
  const tracker = createOpenCodeActivityTracker({
    timeoutMs: 1500,
    schedule: clock.schedule,
    cancel: clock.cancel,
    onTimeout: (info) => fired.push(info)
  });
  tracker.push('out', waitLine('sh_job_9'));
  clock.fireAll();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].timeoutMs, 1500);
  assert.deepEqual(fired[0].jobIds, ['sh_job_9']);
  assert.equal(tracker.waiting, false);
}

function testSplitChunksAndUnterminatedJson() {
  const clock = fakeClock();
  const tracker = createOpenCodeActivityTracker({ timeoutMs: 1000, schedule: clock.schedule, cancel: clock.cancel });
  const line = waitLine('sh_job_split');
  tracker.push('out', line.slice(0, 20));
  assert.equal(clock.count(), 0);
  tracker.push('out', line.slice(20));
  assert.equal(tracker.waiting, true);
  assert.deepEqual(tracker.jobIds, ['sh_job_split']);
  assert.equal(clock.count(), 1);
  tracker.dispose();
}

function testDisposeCancelsTimer() {
  const clock = fakeClock();
  const tracker = createOpenCodeActivityTracker({ timeoutMs: 1000, schedule: clock.schedule, cancel: clock.cancel });
  tracker.push('out', waitLine());
  tracker.dispose();
  assert.equal(clock.count(), 0);
  assert.equal(tracker.waiting, false);
}

function testFormattingAndDefault() {
  assert.equal(BACKGROUND_WAIT_TIMEOUT_MS, DEFAULT_BACKGROUND_WAIT_TIMEOUT_MS);
  assert.equal(formatBackgroundWaitTimeout(90_000), '1.5m');
  assert.equal(formatBackgroundWaitTimeout(900_000), '15m');
  assert.equal(formatBackgroundWaitTimeout(5_000), '5s');
}

testArmsOnBackgroundWait();
testProgressResetsTimer();
testStepStartClearsWait();
testNonJsonOutputResetsTimer();
testTimeoutReportsJobIds();
testSplitChunksAndUnterminatedJson();
testDisposeCancelsTimer();
testFormattingAndDefault();
console.log('opencode activity tests passed');
