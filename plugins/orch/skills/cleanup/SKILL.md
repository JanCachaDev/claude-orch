---
name: cleanup
description: Temporary files left by agents (tmp_*, debug_*, *.bak …, never git-tracked) → .claude/orch/trash, with a preview. --restore lists or restores trashed files.
argument-hint: "[--restore [file path]]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/*)
---
Argument: "$ARGUMENTS"

**Restore** (the argument starts with `--restore`):
- No path after it: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/restore.mjs" --list --project="${CLAUDE_PROJECT_DIR}"` and show the output in a code block.
- A path: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/restore.mjs" --file="<path>" --project="${CLAUDE_PROJECT_DIR}"`. If it says the file exists, ask before re-running with `--force`.
- Reply with the script output and at most one extra line.

**Cleanup** (otherwise):
1. Run: `node "${CLAUDE_PLUGIN_ROOT}/scripts/cleanup.mjs" --manual --dry-run --project="${CLAUDE_PROJECT_DIR}"`
2. Show the list to the user. If it says nothing to clean, stop.
3. Ask for confirmation; on yes run the same command without `--dry-run` and report the result in one line. Mention `/orch:cleanup --restore` to bring a file back (the trash is kept `trashDays`, default 7).
