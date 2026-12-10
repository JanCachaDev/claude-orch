---
name: v
description: orch version — the one this session runs, the installed one and the newest on GitHub, and how to update or reload.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/*)
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/version.mjs" --session="${CLAUDE_SESSION_ID}"`

The output above is already computed; do not run anything (only if it is empty, run that command once yourself with Bash). Show it in a code block.
If a line starts with `→` and asks for an update or `/reload-plugins`, add one line (user's language) telling the user to run it themselves — `/reload-plugins` is a Claude Code command you cannot run.
