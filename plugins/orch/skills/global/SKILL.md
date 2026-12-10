---
name: global
description: Machine-wide report across all projects and sessions — disk used by ~/.claude (transcripts, plugins, file history) and tokens/USD per project, agent and model.
argument-hint: "[days, default 7]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/*)
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/global.mjs" --days="$ARGUMENTS" --session="${CLAUDE_SESSION_ID}"`

The report above is already computed; do not run anything (only if it is empty, run that command once yourself with Bash, N = the argument if it is a number, else 7). Show it to the user as-is inside a code block. Add at most 3 lines of observation in the user's language (e.g. the biggest project on disk, the most expensive project, that `/orch:prune` frees space and that Claude Code removes old transcripts after `cleanupPeriodDays`). Do not delete anything.
