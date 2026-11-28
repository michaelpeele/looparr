'use strict';

// Release state and publishing for the card up-arrow control. All git calls
// use explicit argv (never a shell) and stay in this module so server.js and
// the engine keep their "no git push" guard intact.

const path = require('path');
const { spawnSync } = require('node:child_process');

const CACHE_TTL_MS = 15_000;
const cache = new Map();
let publishLock = false;

function parseVersion(tag) {
  const match = typeof tag === 'string' ? /^v(\d+)\.(\d+)$/.exec(tag) : null;
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function nextVersion(tag, increment) {
  const version = parseVersion(tag);
  if (!version) return null;
  if (increment === 'minor') return `v${version.major}.${version.minor + 1}`;
  if (increment === 'major') return `v${version.major + 1}.0`;
  return null;
}

function runGit(args, cwd) {
  try {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      // The hosted checkout is mounted into the container under its host path,
      // where git sees a different owner. Scope this to our own git calls.
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: '*'
      }
    });
    if (result.error || result.status !== 0) {
      return {
        ok: false,
        error: (result.error && result.error.message) || String(result.stderr || '').trim().slice(0, 300) || `git ${args[0]} failed`
      };
    }
    return { ok: true, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    return { ok: false, error: error.message || 'git failed' };
  }
}

function cloneState(state) {
  return { ...state, version: state.version ? { ...state.version } : null };
}

function getReleaseState(repoRoot) {
  const root = path.resolve(repoRoot || process.cwd());
  const headResult = runGit(['rev-parse', 'HEAD'], root);
  const head = headResult.ok ? headResult.stdout.trim() : '';
  const cached = cache.get(root);
  if (cached && cached.head === head && Date.now() - cached.at < CACHE_TTL_MS) {
    return cloneState(cached.state);
  }

  const described = runGit(['describe', '--tags', '--abbrev=0', '--match', 'v*'], root);
  const tag = described.ok ? described.stdout.trim() : '';
  let commitsAhead = 0;
  if (tag) {
    const counted = runGit(['rev-list', '--count', `${tag}..HEAD`], root);
    commitsAhead = counted.ok ? Math.max(0, Number.parseInt(counted.stdout.trim(), 10) || 0) : 0;
  }
  const state = {
    tag,
    version: parseVersion(tag),
    commitsAhead,
    behind: !tag || commitsAhead > 0,
    currentVersion: tag
  };
  cache.set(root, { head, at: Date.now(), state: cloneState(state) });
  return state;
}

function invalidateReleaseCache(repoRoot) {
  if (repoRoot === undefined || repoRoot === null) {
    cache.clear();
    return;
  }
  cache.delete(path.resolve(repoRoot));
}

function currentBranch(root) {
  const result = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], root);
  if (!result.ok) return '';
  const branch = result.stdout.trim();
  if (!branch || branch === 'HEAD' || !/^[A-Za-z0-9._/-]+$/.test(branch)) return '';
  return branch;
}

function publishRelease(options = {}) {
  if (publishLock) {
    return { ok: false, busy: true, error: 'a release is already in progress' };
  }
  publishLock = true;
  try {
    const root = path.resolve(options.repoRoot || process.cwd());
    const release = getReleaseState(root);
    const base = release.tag || 'v0.0';
    const tag = nextVersion(base, options.increment);
    if (!tag) return { ok: false, error: 'increment must be minor or major' };

    const existing = runGit(['rev-parse', '--verify', `refs/tags/${tag}`], root);
    if (existing.ok) return { ok: false, tag, error: `tag ${tag} already exists` };

    const branch = currentBranch(root) || '<branch>';
    const tagArgs = ['tag', '-a', tag, '-m', `Release ${tag}`];
    const pushBranchArgs = ['push', 'origin', branch];
    const pushTagArgs = ['push', 'origin', tag];
    if (options.dryRun === true) {
      return {
        ok: true,
        tag,
        dryRun: true,
        steps: [
          { cmd: 'git', args: tagArgs, cwd: root },
          { cmd: 'git', args: pushBranchArgs, cwd: root },
          { cmd: 'git', args: pushTagArgs, cwd: root }
        ]
      };
    }

    const created = runGit(tagArgs, root);
    if (!created.ok) return { ok: false, tag, error: `could not create tag ${tag}: ${created.error}` };

    const realBranch = currentBranch(root);
    if (!realBranch) {
      return { ok: false, tag, error: 'could not determine the current branch; local tag was kept' };
    }
    const branchPush = runGit(['push', 'origin', realBranch], root);
    if (!branchPush.ok) {
      return { ok: false, tag, error: `branch push failed: ${branchPush.error}; local tag was kept` };
    }
    const tagPush = runGit(['push', 'origin', tag], root);
    if (!tagPush.ok) {
      return {
        ok: false,
        tag,
        partial: true,
        error: `tag push failed after the branch push: ${tagPush.error}; local tag was kept`
      };
    }
    return { ok: true, tag, branch: realBranch };
  } finally {
    publishLock = false;
  }
}

function hasRunningWork(state) {
  const projects = Array.isArray(state && state.projects) ? state.projects : [];
  return projects.some((project) => project && (project.active === true || project.awaitingSlot === true));
}

module.exports = {
  CACHE_TTL_MS,
  parseVersion,
  nextVersion,
  getReleaseState,
  invalidateReleaseCache,
  publishRelease,
  hasRunningWork
};
