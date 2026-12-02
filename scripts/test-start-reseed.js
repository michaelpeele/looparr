#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const TEMP_DIR = path.join(REPO_ROOT, '.tmp-start-reseed-test');
const PROJECTS_ROOT = path.join(TEMP_DIR, 'projects');
const CONFIG_PATH = path.join(TEMP_DIR, 'config.json');
const MARKER_PATH = path.join(TEMP_DIR, 'runner-count.txt');
const TASK = 'Recover after implement error';
const OLD_HANDOFF = 'Implement the task in src/engine.js and run npm test.';
const FRESH_HANDOFF = 'Implement the recovered task and run npm test.';
const RESEED_LOG = '↻ Reseed — missing .looparr/next_prompt.txt after error.';
const SEED_RESEED_LOG = '↻ Reseed — missing .looparr/next_prompt.txt for seed step.';
const HANDOFF_ERROR = 'No .looparr/next_prompt.txt for implement step';
const SEED_TASK = 'Seed writes handoff early';
const SEED_HANDOFF = 'Analyze the seed task and produce an implementation prompt.';
const SEED_MARKER_PATH = path.join(TEMP_DIR, 'seed-runner-count.txt');
const BOUNDED_MARKER_PATH = path.join(TEMP_DIR, 'bounded-runner-count.txt');
const SEED_RESEED_DIR = path.join(PROJECTS_ROOT, 'seed-reseed-project');
const BOUNDED_SEED_DIR = path.join(PROJECTS_ROOT, 'bounded-seed-project');

function loadFresh(modulePath) {
  const resolved = require.resolve(modulePath);
  delete require.cache[resolved];
  return require(resolved);
}

function runnerScript() {
  return `
const fs = require('fs');
const path = require('path');
const marker = ${JSON.stringify(MARKER_PATH)};
const handoffPath = path.join(process.cwd(), '.looparr', 'next_prompt.txt');
let count = 0;
try { count = Number(fs.readFileSync(marker, 'utf8')) || 0; } catch {}
count += 1;
try {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, String(count));
} catch {}
if (count === 1) process.exit(1);
if (count === 2) {
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  fs.writeFileSync(handoffPath, ${JSON.stringify(FRESH_HANDOFF)});
  process.exit(0);
}
setInterval(() => {}, 1000);
`;
}

// Seed invocations 1 and 2 exit 0 without a handoff; invocation 3 writes one.
function seedReseedScript() {
  return `
const fs = require('fs');
const path = require('path');
const marker = ${JSON.stringify(SEED_MARKER_PATH)};
const handoffPath = path.join(process.cwd(), '.looparr', 'next_prompt.txt');
let count = 0;
try { count = Number(fs.readFileSync(marker, 'utf8')) || 0; } catch {}
count += 1;
try {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, String(count));
} catch {}
if (count < 3) process.exit(0);
fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
fs.writeFileSync(handoffPath, ${JSON.stringify(SEED_HANDOFF)});
process.exit(0);
`;
}

// A seed runner that never writes a handoff, used to prove the reseed is bounded.
function boundedSeedScript() {
  return `
const fs = require('fs');
const path = require('path');
const marker = ${JSON.stringify(BOUNDED_MARKER_PATH)};
let count = 0;
try { count = Number(fs.readFileSync(marker, 'utf8')) || 0; } catch {}
count += 1;
try {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, String(count));
} catch {}
process.exit(0);
`;
}

function hangScript() {
  return `setInterval(() => {}, 1000);`;
}

function projectState(engine, projectId) {
  const state = engine.getState();
  return state && state.projects && state.projects.find((item) => item.id === projectId);
}

async function waitFor(getValue, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = getValue();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for expected state');
}

async function main() {
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(PROJECTS_ROOT, { recursive: true });
  process.env.CONFIG_PATH = CONFIG_PATH;
  process.env.LOOPARR_PROJECTS_ROOT = PROJECTS_ROOT;
  process.env.HOSTNAME = 'test-host';
  process.env.LOOPARR_ALLOW_RESUME_INTENT = '1';

  let engine = null;
  try {
    const configStore = loadFresh('../src/config.js');
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ settings: configStore.DEFAULT_SETTINGS }, null, 2));

    const runners = loadFresh('../src/runners/index.js');
    let seedPayload = null;
    runners.registerRunner({
      id: 'opencode',
      label: 'Fake',
      description: 'Fake runner for reseed regression test',
      ensureServer: async () => null,
      buildCommand: ({ cwd, ...payload }) => {
        if (payload.phase === 'seed') seedPayload = { ...payload, prompt: payload.prompt };
        let script = runnerScript();
        if (cwd === SEED_RESEED_DIR) {
          script = payload.phase === 'seed' ? seedReseedScript() : hangScript();
        } else if (cwd === BOUNDED_SEED_DIR) {
          script = payload.phase === 'seed' ? boundedSeedScript() : hangScript();
        }
        return {
          command: process.execPath,
          args: ['-e', script],
          options: { cwd: cwd || process.cwd(), env: process.env, shell: false }
        };
      },
      isRateLimit: () => false
    });

    engine = loadFresh('../src/engine.js');
    const autoResume = loadFresh('../src/auto-resume.js');

    const reseedCases = [
      [{ status: 'error', nextPhase: 'implement' }, false, true],
      [{ status: 'error', nextPhase: 'analyze' }, false, true],
      [{ status: 'error', nextPhase: 'implement' }, true, false],
      [{ status: 'error', nextPhase: 'seed' }, false, false],
      [{ status: 'error', nextPhase: 'done' }, false, false],
      [{ status: 'idle', nextPhase: 'implement' }, false, false]
    ];
    for (const [runtime, hasHandoffFile, expected] of reseedCases) {
      assert.strictEqual(
        engine.shouldReseedOnStart(runtime, hasHandoffFile),
        expected,
        `wrong reseed decision for ${runtime.status}/${runtime.nextPhase}/${hasHandoffFile}`
      );
    }

    const projectDir = path.join(PROJECTS_ROOT, 'reseed-project');
    const handoffPath = path.join(projectDir, '.looparr', 'next_prompt.txt');
    fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'plan.md'), `# Plan\n\n- [ ] ${TASK}\n`);

    fs.writeFileSync(handoffPath, '  \n\t ');
    assert.strictEqual(engine.hasHandoff({ path: projectDir }), false);
    fs.writeFileSync(handoffPath, OLD_HANDOFF);
    assert.strictEqual(engine.hasHandoff({ path: projectDir }), true);
    fs.rmSync(handoffPath, { force: true });
    assert.strictEqual(engine.hasHandoff({ path: projectDir }), false);

    const project = engine.addProject({
      name: 'Reseed project',
      path: projectDir,
      runner: 'opencode',
      autoResumeOnStart: true
    });
    fs.writeFileSync(handoffPath, OLD_HANDOFF);
    fs.writeFileSync(path.join(projectDir, '.looparr', 'handoff_task.txt'), TASK);
    autoResume.writeIntent(project, {
      reason: 'planned-restart',
      nextPhase: 'implement',
      status: 'error',
      error: 'implement step exited with code 1',
      currentTask: TASK
    });
    engine.resumeOnStart();

    const errorState = await waitFor(() => {
      const state = projectState(engine, project.id);
      return state && state.status === 'error' && state.nextPhase === 'implement' ? state : null;
    });
    assert.strictEqual(errorState.active, false);
    assert.ok(!errorState.logs.some((log) => log.text.includes(HANDOFF_ERROR)));

    fs.rmSync(handoffPath, { force: true });
    assert.strictEqual(engine.hasHandoff({ path: projectDir }), false);

    assert.strictEqual(engine.start(project.id), true);
    const afterStart = projectState(engine, project.id);
    assert.strictEqual(afterStart.nextPhase, 'seed');
    assert.strictEqual(afterStart.status, 'idle');

    const recovered = await waitFor(() => {
      const state = projectState(engine, project.id);
      if (!state) return null;
      const texts = state.logs.map((log) => log.text);
      const handoffError = texts.some((text) => text.includes(HANDOFF_ERROR));
      if (handoffError) throw new Error(`unexpected error: ${HANDOFF_ERROR}`);
      if (!texts.includes(RESEED_LOG)) return null;
      if (!texts.includes(`▶ SEED — ${TASK}`)) return null;
      if (!texts.includes(`▶ ANALYZE — ${TASK}`)) return null;
      return state;
    });

    const reseedIndex = recovered.logs.findIndex((log) => log.text === RESEED_LOG);
    const seedIndex = recovered.logs.findIndex((log) => log.text === `▶ SEED — ${TASK}`);
    assert.ok(reseedIndex >= 0 && seedIndex > reseedIndex, 'reseed log must precede SEED');
    assert.strictEqual(recovered.logs.find((log) => log.text === RESEED_LOG).stream, 'system');
    assert.strictEqual(fs.readFileSync(handoffPath, 'utf8'), FRESH_HANDOFF);

    assert.ok(seedPayload, 'fake runner captured a seed-phase payload');
    assert.ok(Array.isArray(seedPayload.files) && seedPayload.files.length === 0, 'seed payload carries no files');
    assert.ok(seedPayload.prompt.includes(path.join(projectDir, 'plan.md')), 'seed prompt contains the plan path');
    assert.ok(!seedPayload.prompt.includes('{{planPath}}'), 'seed prompt has no unresolved {{planPath}}');

    const checkpoint = await waitFor(() => {
      const checked = autoResume.readIntent(project);
      return checked.ok && checked.intent.reason === 'checkpoint' ? checked.intent : null;
    });
    assert.strictEqual(checkpoint.currentTask, TASK);
    assert.ok(autoResume.PHASES.has(checkpoint.nextPhase), 'checkpoint phase must be valid');
    assert.strictEqual(engine.stop(project.id), true);
    assert.strictEqual(fs.existsSync(autoResume.statePath(project)), false);

    const externalTask = 'External plan edit clears stale handoff';
    const externalDir = path.join(PROJECTS_ROOT, 'external-plan-project');
    const externalPlan = path.join(externalDir, 'plan.md');
    const externalHandoff = path.join(externalDir, '.looparr', 'next_prompt.txt');
    fs.mkdirSync(path.dirname(externalPlan), { recursive: true });
    fs.writeFileSync(externalPlan, `# Plan\n\n- [ ] ${externalTask}\n`);
    const externalProject = engine.addProject({
      name: 'External plan project',
      path: externalDir,
      runner: 'opencode',
      autoResumeOnStart: true
    });
    assert.strictEqual(engine.start(externalProject.id), true);
    await waitFor(() => {
      const state = projectState(engine, externalProject.id);
      return state && state.currentTask === externalTask ? state : null;
    });
    fs.writeFileSync(externalHandoff, 'stale handoff after external edit', 'utf8');
    assert.strictEqual(engine.pause(externalProject.id), true);
    fs.writeFileSync(externalPlan, `# Plan\n\n- [x] ${externalTask}\n`);

    const reconciled = await waitFor(() => {
      const state = projectState(engine, externalProject.id);
      if (!state) return null;
      if (state.currentTask !== '' || state.nextTask !== '' || state.nextPhase !== 'seed') return null;
      if (fs.existsSync(externalHandoff) || fs.existsSync(autoResume.statePath(externalProject))) return null;
      let audit = '';
      try {
        audit = fs.readFileSync(autoResume.logPath(externalProject), 'utf8');
      } catch {
        return null;
      }
      const degraded = audit.split('\n').filter(Boolean).some((line) => {
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          return false;
        }
        return entry.event === 'plan-reconcile-degraded'
          && entry.cause === 'task-explicitly-checked';
      });
      return degraded ? state : null;
    }, 10000);
    assert.strictEqual(reconciled.active, true);
    assert.strictEqual(reconciled.paused, true);
    assert.strictEqual(fs.existsSync(externalHandoff), false, 'checked task clears stale handoff');
    // Release the single test host held by the paused/active projects above.
    engine.stop(externalProject.id);
    engine.stop(project.id);

    // A seed step that exits 0 without a handoff reseeds (bounded) and then succeeds.
    const seedDir = SEED_RESEED_DIR;
    const seedHandoffPath = path.join(seedDir, '.looparr', 'next_prompt.txt');
    fs.mkdirSync(path.dirname(seedHandoffPath), { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'plan.md'), `# Plan\n\n- [ ] ${SEED_TASK}\n`);
    const seedProject = engine.addProject({
      name: 'Seed reseed project',
      path: seedDir,
      runner: 'opencode',
      autoResumeOnStart: true
    });
    assert.strictEqual(engine.start(seedProject.id), true);

    const seedRecovered = await waitFor(() => {
      const state = projectState(engine, seedProject.id);
      if (!state) return null;
      const texts = state.logs.map((log) => log.text);
      const reseeds = texts.filter((text) => text === SEED_RESEED_LOG).length;
      if (reseeds < 1) return null;
      if (texts.filter((text) => text === `▶ SEED — ${SEED_TASK}`).length < 2) return null;
      if (!texts.includes(`▶ ANALYZE — ${SEED_TASK}`)) return null;
      return state;
    });
    const seedReseedLogs = seedRecovered.logs.filter((log) => log.text === SEED_RESEED_LOG);
    assert.strictEqual(seedReseedLogs.length, 2, 'two reseeds before the third seed writes a handoff');
    assert.ok(seedReseedLogs.every((log) => log.stream === 'system'));
    assert.strictEqual(fs.readFileSync(seedHandoffPath, 'utf8'), SEED_HANDOFF);
    assert.strictEqual(seedRecovered.nextPhase, 'analyze');
    // Free the host before the bounded scenario starts its own seed loop.
    engine.stop(seedProject.id);

    // Bounded: a seed that never writes parks at error after SEED_RESEED_LIMIT reseeds.
    const boundedDir = BOUNDED_SEED_DIR;
    fs.mkdirSync(path.join(boundedDir, '.looparr'), { recursive: true });
    fs.writeFileSync(path.join(boundedDir, 'plan.md'), `# Plan\n\n- [ ] ${SEED_TASK}\n`);
    const boundedProject = engine.addProject({
      name: 'Bounded seed project',
      path: boundedDir,
      runner: 'opencode',
      autoResumeOnStart: true
    });
    assert.strictEqual(engine.start(boundedProject.id), true);

    const boundedState = await waitFor(() => {
      const state = projectState(engine, boundedProject.id);
      return state && state.status === 'error' ? state : null;
    });
    const boundedTexts = boundedState.logs.map((log) => log.text);
    assert.strictEqual(
      boundedTexts.filter((text) => text === SEED_RESEED_LOG).length,
      engine.SEED_RESEED_LIMIT,
      'reseed count is bounded by SEED_RESEED_LIMIT'
    );
    assert.strictEqual(
      boundedTexts.filter((text) => text === `▶ SEED — ${SEED_TASK}`).length,
      engine.SEED_RESEED_LIMIT + 1,
      'seed runs once more than the reseed limit before parking'
    );
    // Give the loop a chance to (incorrectly) keep reseeding; it must stay parked.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const stillBounded = projectState(engine, boundedProject.id);
    assert.strictEqual(stillBounded.status, 'error');
    assert.strictEqual(
      stillBounded.logs.filter((log) => log.text === SEED_RESEED_LOG).length,
      engine.SEED_RESEED_LIMIT,
      'parked project does not reseed again'
    );

    console.log('test-start-reseed: ok');
  } finally {
    if (engine) await engine.shutdown();
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
