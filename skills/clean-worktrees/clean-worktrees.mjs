#!/usr/bin/env node
// Removes orphaned folders under ~/.claude/worktrees and merged worktree-agent-* branches.
//
// A folder is deleted only when ALL of these hold:
//   - it is not a live git worktree (no .git link, or the link points to a gitdir that no longer exists)
//   - nothing in it, or the folder itself, was modified within the grace period
//   - no running process mentions its path in its command line or executable path
// Registered worktrees are never touched, whatever their state.
//
// Branch cleanup runs in the current repo (if cwd is in one): `git worktree prune`, then every
// `worktree-agent-*` branch that is not checked out and is an ancestor of the default branch is
// deleted with `git branch -d` (which itself refuses unmerged branches).
//
// Then local branches whose pull request is done: after `git fetch --prune`, a local branch is
// deleted only when ALL of these hold:
//   - its upstream branch is gone from the remote
//   - it is not the default branch, not a worktree-agent-* branch, and not checked out anywhere
//   - GitHub (`gh`) has no open pull request from it, and a merged or closed one whose head commit
//     is exactly the branch's local tip (so nothing local is unpushed)
// Squash merges leave such a branch unmerged in git's eyes, so it is deleted with `git branch -D`;
// the report lists each deleted tip so `git branch <name> <sha>` can restore it. Without `gh`, or
// when the fetch fails, nothing is deleted.
//
// Usage: node clean-worktrees.mjs [--dry-run] [--grace-minutes N] [--root DIR] [--no-branches]
//                                 [--no-local-branches]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const dryRun = flag('--dry-run');
const graceMinutes = Number(opt('--grace-minutes', '15'));
const root = path.resolve(opt('--root', path.join(os.homedir(), '.claude', 'worktrees')));
const doBranches = !flag('--no-branches');
const doLocalBranches = doBranches && !flag('--no-local-branches');

if (!Number.isFinite(graceMinutes) || graceMinutes < 0) {
  console.error('--grace-minutes must be a non-negative number');
  process.exit(2);
}

const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

// Never wait on a credential prompt: this script also runs unattended.
const quietEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };

function run(cmd, cmdArgs, cwd) {
  try {
    return execFileSync(cmd, cmdArgs, {
      cwd,
      env: quietEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
  } catch {
    return null;
  }
}

function processText() {
  const out =
    process.platform === 'win32'
      ? run('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ExecutablePath)`t$($_.CommandLine)" }',
        ])
      : run('ps', ['-eo', 'pid=,args=']);
  if (out === null) {
    console.error('Could not list processes; refusing to delete anything.');
    process.exit(1);
  }
  return out
    .split(/\r?\n/)
    .filter((l) => l && !l.includes('clean-worktrees.mjs'))
    .map((l) => l.replace(/\\/g, '/').toLowerCase());
}

function newestMtime(dir) {
  // The folder and its top-level entries. Deep scans of node_modules are too slow and add nothing:
  // an active session touches top-level files or the folder itself.
  let newest = fs.statSync(dir).mtimeMs;
  for (const name of fs.readdirSync(dir)) {
    try {
      newest = Math.max(newest, fs.lstatSync(path.join(dir, name)).mtimeMs);
    } catch {
      /* vanished mid-scan */
    }
  }
  return newest;
}

function classify(dir) {
  const dotGit = path.join(dir, '.git');
  if (!fs.existsSync(dotGit)) return { orphan: true, why: 'no .git link' };
  if (fs.statSync(dotGit).isDirectory()) return { orphan: false, why: 'standalone repository' };
  const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
  if (!m) return { orphan: false, why: 'unreadable .git file' };
  const gitdir = path.resolve(dir, m[1].trim());
  if (!fs.existsSync(gitdir)) return { orphan: true, why: 'gitdir missing (repo pruned it)' };
  return { orphan: false, why: 'registered worktree' };
}

// ---- folders ----
const results = { removed: [], kept: [], failed: [] };

if (fs.existsSync(root)) {
  const procs = processText();
  const cutoff = Date.now() - graceMinutes * 60_000;

  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;

    const { orphan, why } = classify(dir);
    if (!orphan) {
      results.kept.push(`${name}  (${why})`);
      continue;
    }
    if (newestMtime(dir) > cutoff) {
      results.kept.push(`${name}  (modified within ${graceMinutes} min)`);
      continue;
    }
    const needle = norm(dir);
    const user = procs.find((p) => p.includes(needle));
    if (user) {
      results.kept.push(`${name}  (in use by process ${user.split('\t')[0]})`);
      continue;
    }
    if (dryRun) {
      results.removed.push(`${name}  (${why}) [dry run]`);
      continue;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      results.removed.push(`${name}  (${why})`);
    } catch (err) {
      results.failed.push(`${name}  (${err.code ?? err.message}; partially removed, retry later)`);
    }
  }
}

// ---- branches ----
const branches = { deleted: [], kept: [] };
const local = { deleted: [], kept: [], notes: [] };
const repoTop = doBranches ? run('git', ['rev-parse', '--show-toplevel'])?.trim() : null;

if (repoTop) {
  if (!dryRun) run('git', ['worktree', 'prune'], repoTop);

  const headRef = run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoTop)?.trim();
  const base = headRef || (run('git', ['rev-parse', '--verify', 'main'], repoTop) ? 'main' : null);

  const checkedOut = new Set(
    (run('git', ['worktree', 'list', '--porcelain'], repoTop) ?? '')
      .split(/\r?\n/)
      .filter((l) => l.startsWith('branch refs/heads/'))
      .map((l) => l.slice('branch refs/heads/'.length)),
  );
  const agentBranches = (
    run('git', ['branch', '--list', 'worktree-agent-*', '--format=%(refname:short)'], repoTop) ?? ''
  )
    .split(/\r?\n/)
    .filter(Boolean);

  for (const b of agentBranches) {
    if (checkedOut.has(b)) {
      branches.kept.push(`${b}  (checked out in a worktree)`);
    } else if (!base || run('git', ['merge-base', '--is-ancestor', b, base], repoTop) === null) {
      branches.kept.push(`${b}  (not merged into ${base ?? 'default branch'})`);
    } else if (dryRun) {
      branches.deleted.push(`${b}  [dry run]`);
    } else if (run('git', ['branch', '-d', b], repoTop) !== null) {
      branches.deleted.push(b);
    } else {
      branches.kept.push(`${b}  (git branch -d refused)`);
    }
  }

  if (doLocalBranches) cleanLocalBranches(base, headRef, checkedOut);
}

function cleanLocalBranches(base, headRef, checkedOut) {
  const remote = headRef ? headRef.split('/')[0] : 'origin';
  const defaultName = base ? base.replace(new RegExp(`^${remote}/`), '') : 'main';

  // A dry run changes nothing, so it reads the remote state of the last fetch.
  if (dryRun) {
    local.notes.push('not fetched (dry run): upstreams as of the last fetch');
  } else if (run('git', ['fetch', '--prune', '--quiet', remote], repoTop) === null) {
    local.notes.push(`git fetch --prune ${remote} failed; no local branch deleted`);
    return;
  }

  const gone = (
    run(
      'git',
      [
        'for-each-ref',
        '--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(upstream:track)',
        'refs/heads',
      ],
      repoTop,
    ) ?? ''
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, sha, upstream, track] = line.split('\t');
      return { name, sha, upstream, track };
    })
    .filter(
      (b) =>
        b.upstream &&
        b.track === '[gone]' &&
        b.name !== defaultName &&
        !b.name.startsWith('worktree-agent-'),
    );
  if (!gone.length) return;

  // One call for the recent pull requests; a branch not among them is looked up on its own.
  const prFields = 'number,state,headRefName,headRefOid';
  const listed = run(
    'gh',
    ['pr', 'list', '--state', 'all', '--limit', '1000', '--json', prFields],
    repoTop,
  );
  if (listed === null) {
    local.notes.push('gh is not available or not signed in; no local branch deleted');
    return;
  }
  const byHead = new Map();
  for (const pr of JSON.parse(listed)) {
    if (!byHead.has(pr.headRefName)) byHead.set(pr.headRefName, []);
    byHead.get(pr.headRefName).push(pr);
  }

  for (const b of gone) {
    if (checkedOut.has(b.name)) {
      local.kept.push(`${b.name}  (checked out in a worktree)`);
      continue;
    }
    let prs = byHead.get(b.name);
    if (!prs) {
      const one = run(
        'gh',
        ['pr', 'list', '--state', 'all', '--head', b.name, '--json', prFields],
        repoTop,
      );
      prs = one === null ? [] : JSON.parse(one);
    }
    const open = prs.find((pr) => pr.state === 'OPEN');
    const done = prs.find(
      (pr) => (pr.state === 'MERGED' || pr.state === 'CLOSED') && pr.headRefOid === b.sha,
    );
    if (open) {
      local.kept.push(`${b.name}  (pull request #${open.number} is open)`);
    } else if (!prs.length) {
      local.kept.push(`${b.name}  (upstream gone, but no pull request found)`);
    } else if (!done) {
      local.kept.push(`${b.name}  (local tip differs from the pull request's last pushed commit)`);
    } else {
      const what = `${b.name}  (#${done.number} ${done.state.toLowerCase()}; tip ${b.sha.slice(0, 12)})`;
      if (dryRun) {
        local.deleted.push(`${what} [dry run]`);
      } else if (run('git', ['branch', '-D', b.name], repoTop) !== null) {
        local.deleted.push(what);
      } else {
        local.kept.push(`${b.name}  (git branch -D refused)`);
      }
    }
  }
}

// ---- report ----
const section = (title, items) => {
  if (items.length) console.log(`${title}:\n${items.map((i) => `  - ${i}`).join('\n')}`);
};
console.log(`Worktree cleanup${dryRun ? ' (dry run)' : ''} — ${root}`);
section('Removed folders', results.removed);
section('Kept folders', results.kept);
section('Failed folders', results.failed);
if (repoTop) {
  section('Deleted branches', branches.deleted);
  section('Kept branches', branches.kept);
  section('Deleted local branches (restore with: git branch <name> <tip>)', local.deleted);
  section('Kept local branches', local.kept);
  section('Local branch notes', local.notes);
}
const nothing =
  !results.removed.length &&
  !results.kept.length &&
  !results.failed.length &&
  !branches.deleted.length &&
  !branches.kept.length &&
  !local.deleted.length &&
  !local.kept.length &&
  !local.notes.length;
if (nothing) console.log('Nothing to clean.');
process.exit(results.failed.length ? 1 : 0);
