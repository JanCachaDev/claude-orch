---
name: stats
description: This project's report — tokens and estimated USD per agent and model, budget, most expensive turns, orchestration runs, files, storage, guard.
argument-hint: "[days, default 7]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/*)
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/stats.mjs" --days="$ARGUMENTS" --project="${CLAUDE_PROJECT_DIR}" --session="${CLAUDE_SESSION_ID}"`

The report above is already computed; do not run anything (only if it is empty, run that command once yourself with Bash, N = the argument if it is a number, else 7). Show it to the user as-is inside a code block. Add at most 2 lines of observation in the user's language (e.g. which agent or turn costs most, a budget close to its limit, a ⚠ warning to act on). Budget limits: `"budget": {"day": 10, "week": 50}` (USD) in `.claude/orch.json`, or for all projects in `/plugin` → orch → Configure.
