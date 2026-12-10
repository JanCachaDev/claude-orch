---
name: init
description: Set up orch in this project — .claude/orch.json (with detected test command) and deny rules that stop agents from reading vendor/, node_modules/, lock files. --notify-test sends a test notification.
argument-hint: "[--notify-test]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/*)
---
Argument: "$ARGUMENTS"

**Notification test** (the argument is `--notify-test`): run `node "${CLAUDE_PLUGIN_ROOT}/scripts/notify.mjs" --event=test --project="${CLAUDE_PROJECT_DIR}"` and show the output (per channel `ok` or the error). Add one line (user's language): channels are set in `/plugin` → orch → Configure (Discord webhook URL, WhatsApp phone + apikey); results are logged to `.claude/orch/notify.log`. Stop there.

**Setup** (otherwise):
1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/init.mjs" --dry-run --project="${CLAUDE_PROJECT_DIR}"` and show the output.
2. Ask the user to confirm; on yes run it without `--dry-run`.
3. Reply in max 4 lines (user's language): what was created/changed, that `testCommand` in `.claude/orch.json` runs on every Stop when the tree is dirty (set it to null to disable), and that `/orch:init --notify-test` checks the notifications.
