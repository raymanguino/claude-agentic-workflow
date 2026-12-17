---
name: clean-worktrees
description: Remove orphaned folders under ~/.claude/worktrees (left behind when `git worktree remove` unregisters a worktree but cannot delete locked files on Windows), merged worktree-agent-* branches, and local branches whose pull request is merged or closed (squash merges leave them unmerged in git). Never touches a registered worktree, a folder modified in the last 15 minutes, a folder a running process references, or a branch with an open pull request or unpushed commits. Usage /agentic-workflow:clean-worktrees [--dry-run] [--no-local-branches]
argument-hint: [--dry-run] [--no-local-branches] [-h]
---

Clean up orphaned agent worktrees and finished local branches. All safety checks live in the script; do not reimplement them or delete anything by hand.

Arguments: `$ARGUMENTS`
- `--dry-run`: report what would be removed without removing it.
- `--no-local-branches`: skip the local-branch pass.
- `--help` or `-h`: print the help below and stop.

## Help
If the arguments include `--help` or `-h`, print exactly this and stop:

```
/agentic-workflow:clean-worktrees [--dry-run] [--no-local-branches]

Remove orphaned folders in ~/.claude/worktrees, merged worktree-agent-* branches, and
local branches whose pull request is merged or closed.

  --dry-run              Show what would be removed, remove nothing
  --no-local-branches    Skip the local-branch pass
  -h, --help             Show this help

Safe by construction: registered worktrees, folders modified in the last 15 minutes,
and folders referenced by a running process are always kept. A local branch is deleted
only when its upstream is gone, it has no open pull request, and a merged or closed one
last pushed exactly its tip. Each deleted tip is printed for `git branch <name> <tip>`.
```

## Run
1. From the current repository, run with the Bash tool (it can take a minute or two for large `node_modules` trees):
   ```sh
   node "${CLAUDE_PLUGIN_ROOT}/skills/clean-worktrees/clean-worktrees.mjs" [--dry-run] [--no-local-branches]
   ```
   Pass the flags through only if the user gave them. Use a timeout of 600000 ms.
2. Report the result in a few lines: folders removed, folders kept and why, branches deleted (with their tips, for local branches), local branches kept and why, and anything that failed or was skipped (for example, `gh` not signed in). Exit code 1 means some folder could not be fully removed (usually a locked file); say so and suggest rerunning later.
3. Do not delete anything the script kept, and do not retry with other tools.
