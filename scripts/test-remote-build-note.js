'use strict';

// Remote steps run over ssh against an sshfs mount of this machine's projects
// tree, so an in-tree build writes every object file across SSH (an ESP-IDF
// build measured 2.3 objects/min and held the only worker slot). The engine
// prepends a note telling the agent to build into a local cache dir instead;
// local hosts must never see it, and the cache must live on disk, not /tmp
// (tmpfs on the Pi hosts, so a build there would eat RAM).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const TEMP_DIR = path.join(REPO_ROOT, '.tmp-remote-build-note-test');
const CONFIG_PATH = path.join(TEMP_DIR, 'config.json');
const HOSTS_PATH = path.join(TEMP_DIR, 'hosts.json');

fs.rmSync(TEMP_DIR, { recursive: true, force: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });
fs.writeFileSync(CONFIG_PATH, JSON.stringify({ settings: { maxConcurrent: 1 }, projects: [] }, null, 2));
fs.writeFileSync(HOSTS_PATH, JSON.stringify({
  default: 'local',
  hosts: {
    raspberrypi: {
      transport: 'ssh',
      address: 'pi.example',
      user: 'michael',
      projectsRoot: '/home/michael/ai-projects',
      runners: ['opencode']
    },
    bigdisk: {
      transport: 'ssh',
      address: 'big.example',
      user: 'michael',
      projectsRoot: '/home/michael/ai-projects',
      buildRoot: '/mnt/builds/',
      runners: ['opencode']
    }
  }
}, null, 2));

process.env.CONFIG_PATH = CONFIG_PATH;
process.env.LOOPARR_HOSTS_PATH = HOSTS_PATH;

const hostsLib = require(path.join(REPO_ROOT, 'src/hosts.js'));
const engine = require(path.join(REPO_ROOT, 'src/engine.js'));

function check(label, fn) {
  try {
    fn();
    console.log(`ok - ${label}`);
  } catch (error) {
    console.error(`not ok - ${label}`);
    throw error;
  }
}

try {
  check('local host gets no build note', () => {
    assert.equal(engine.remoteBuildNote({ id: 'a', name: 'looparr-puck' }, 'local'), '');
  });

  check('unknown host gets no build note', () => {
    assert.equal(engine.remoteBuildNote({ id: 'a', name: 'looparr-puck' }, 'nope'), '');
  });

  check('ssh hosts default to a disk-backed build root, never /tmp', () => {
    assert.equal(hostsLib.DEFAULT_BUILD_ROOT, '/var/tmp/looparr-build');
    assert.equal(hostsLib.readHosts().hosts.raspberrypi.buildRoot, '/var/tmp/looparr-build');
    assert.equal(
      engine.remoteBuildDir({ id: 'c7237b3a', name: 'looparr-puck' }, hostsLib.readHosts().hosts.raspberrypi),
      '/var/tmp/looparr-build/looparr-puck'
    );
  });

  check('a host buildRoot overrides the default and trailing slashes are trimmed', () => {
    assert.equal(
      engine.remoteBuildDir({ id: 'x', name: 'looparr-puck' }, hostsLib.readHosts().hosts.bigdisk),
      '/mnt/builds/looparr-puck'
    );
  });

  check('project names are slugged, with the id as fallback', () => {
    assert.equal(engine.remoteBuildDir({ id: 'x', name: 'Meta Datarr!' }), '/var/tmp/looparr-build/meta-datarr');
    assert.equal(engine.remoteBuildDir({ id: 'x', name: '!!!' }), '/var/tmp/looparr-build/x');
  });

  check('note carries the per-toolchain out-of-tree flags', () => {
    const note = engine.remoteBuildNote({ id: 'c7237b3a', name: 'looparr-puck' }, 'raspberrypi');
    assert.ok(note.includes('raspberrypi'), 'names the host');
    assert.ok(note.includes('idf.py -B /var/tmp/looparr-build/looparr-puck build'), 'ESP-IDF build dir');
    assert.ok(note.includes('dotnet test --artifacts-path /var/tmp/looparr-build/looparr-puck'), '.NET artifacts path');
    assert.ok(note.includes('cmake -S . -B /var/tmp/looparr-build/looparr-puck'), 'CMake build dir');
    assert.ok(note.includes('PYTHONPYCACHEPREFIX'), 'pytest cache prefix');
    assert.ok(/never `docker` or `docker compose`/.test(note), 'no docker on remote hosts');
    assert.ok(!/curl https?:\/\//.test(note), 'note is guidance only');
  });

  check('the note reaches the runner prompt when spawnRunnerAttempt builds it', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'src/engine.js'), 'utf8');
    assert.ok(
      source.includes('buildQueueNote(project.path), remoteBuildNote(project, hostName)'),
      'spawnRunnerAttempt prepends the build notes to the prompt it hands the runner'
    );
  });

  console.log('remote-build-note tests passed');
} finally {
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
}
