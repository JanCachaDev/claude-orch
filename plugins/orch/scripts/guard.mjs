/**
 * PreToolUse(Bash|PowerShell) hook: denies destructive shell commands before they run.
 * Config (.claude/orch.json): {"guard": {"enabled": true, "block": ["regex"], "allow": ["regex"]}}
 *   allow wins over block. Regexes are JavaScript regexes without delimiters, case-insensitive.
 * Costs zero tokens unless it blocks (then Claude gets a one-line reason).
 *
 *   node guard.mjs --check="<command>" [--project=<dir>]   → prints "ok" or "BLOCK: <reason>"
 */
import {
    orch_read_input, orch_project_dir, orch_config, orch_state_dir, orch_append_jsonl, orch_cut, orch_date, orch_norm,
    orch_opts, has, out, err, exit, orch_json_file, orch_write,
} from './common.mjs';

/** `git` plus optional global options (`-C <dir>`, `-c k=v`, quoted or not) before the subcommand. */
const GIT = String.raw`(?:^|[\s;&|])git(?:\s+-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+))*\s+`;
/** A pathspec meaning the whole tree: `.`, `./`, `:/`, `:/.`, `:(top)`, optionally quoted. */
const GIT_ALL = String.raw`["']?(?:\.|\./|:/|:/\.|:\(top\)\.?)["']?(?=$|[\s;&|])`;

export const ORCH_GUARD_RULES = [
    // rm -r on root, home, cwd, parent or wildcard-everything
    [String.raw`(?:^|[\s;&|(])rm\s+(?:-\S+\s+)*-[a-z]*r[a-z]*\s+(?:-\S+\s+)*(?:\S+\s+)*?(?:/|/\*|~|~/|~/\*|\*|\.|\./|\./\*|\.\.|\.\./?|\$HOME/?|"\$HOME"/?)(?=$|[\s;&|)])`,
        'rm -r on /, ~, ., .. or *'],
    [GIT + String.raw`push\b(?=.*\s(?:--force(?!-with-lease)\b|-f\b|\+\S+))`, 'git force push (use --force-with-lease if really needed)'],
    [GIT + String.raw`reset\s+(?:\S+\s+)*--hard\b`, 'git reset --hard discards uncommitted work'],
    [GIT + String.raw`clean\s+(?:\S+\s+)*-[a-z]*f`, 'git clean -f deletes untracked files'],
    [GIT + String.raw`(?:checkout|restore)\s+(?:--\s+)?` + GIT_ALL, 'discards all uncommitted changes'],
    [GIT + String.raw`checkout\s+(?:-\S+\s+)*(?:HEAD|@)\s+(?:--\s+)?` + GIT_ALL, 'discards all uncommitted changes'],
    [GIT + String.raw`restore\s+(?:[^\s;&|]+\s+)*?(?:--worktree|-[a-z]*W[a-z]*|--source(?:=|\s+)[^\s;&|]+)\s+(?:[^\s;&|]+\s+)*?` + GIT_ALL,
        'discards all uncommitted changes'],
    [GIT + String.raw`(?:checkout|switch)\s+(?:[^\s;&|]+\s+)*?(?:-f|--force|--discard-changes)(?=$|[\s;&|])`,
        'git checkout/switch --force discards uncommitted work'],
    [String.raw`Remove-Item\b(?=[^;&|]*-Recurse)(?=[^;&|]*\s(?:\*|\.[\\/]?|\.[\\/]\*)(?=$|[\s;"']))`, 'Remove-Item -Recurse on the whole project'],
    [GIT + String.raw`stash\s+(?:drop|clear)\b`, 'drops stashed work'],
    [String.raw`\b(?:drop\s+(?:table|database|schema)|truncate\s+(?:table\s+)?[` + '`' + String.raw`"\w.]+\s*(?:;|$|["']))`, 'DROP/TRUNCATE SQL'],
    [String.raw`\bdelete\s+from\s+[` + '`' + String.raw`"\w.]+\s*(?:;|$|["'])`, 'DELETE without WHERE'],
    [String.raw`\bmkfs(?:\.\w+)?\b|\bdd\s+if=|\bformat\s+[a-z]:`, 'disk formatting / raw disk write'],
    [String.raw`chmod\s+-R\s+0?777\b`, 'chmod -R 777'],
    [String.raw`:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`, 'fork bomb'],
    [String.raw`\b(?:curl|wget|iwr|Invoke-WebRequest)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b|\|\s*iex\b`, 'piping a download into a shell'],
    [String.raw`Remove-Item\b(?=.*-Recurse)(?=.*\s(?:[a-z]:\\?|~|\\|\$HOME|\$env:USERPROFILE)(?:$|[\s;"']))`, 'Remove-Item -Recurse on a drive/home'],
    [String.raw`\b(?:rd|rmdir)\s+/s\b(?=.*\s(?:[a-z]:\\?|\\)(?:$|\s))|\bdel\s+(?:/\w\s+)*/s\b(?=.*\s[a-z]:\\?(?:$|\s))`, 'recursive delete of a drive'],
    [String.raw`(?:^\s*|[;&|(]\s*|\bsudo\s+)(?:shutdown|reboot|halt|poweroff)\b`, 'shutdown / reboot'],
];

const bad = new Set();

function test(re, cmd) {
    try {
        return new RegExp(re, 'i').test(cmd);
    } catch {
        bad.add(re); // invalid user regex: reported, never fatal
        return false;
    }
}

export function orch_guard_check(cmd, cfg) {
    const g = cfg.guard ?? {};
    if (!g.enabled) return null;
    for (const re of Array.isArray(g.allow) ? g.allow : []) {
        if (test(String(re), cmd)) return null;
    }
    const rules = [...ORCH_GUARD_RULES];
    for (const re of Array.isArray(g.block) ? g.block : []) rules.push([String(re), 'blocked by project guard rule']);
    for (const [re, why] of rules) {
        if (test(re, cmd)) return why;
    }
    return null;
}

/** Logs each invalid user regex once (state/guard-bad.json remembers which) so a typo does not silently disable a rule. */
function reportBad(state) {
    if (!bad.size) return;
    const file = `${state}/guard-bad.json`;
    const known = orch_json_file(file);
    const knownList = Array.isArray(known) ? known : [];
    const fresh = [...bad].filter((re) => !knownList.includes(re));
    for (const re of fresh) {
        orch_append_jsonl(`${state}/guard.log`, { ts: orch_date('c'), reason: 'invalid guard regex in orch.json (ignored)', regex: orch_cut(re, 200, '…') });
    }
    if (fresh.length) orch_write(file, JSON.stringify([...new Set([...knownList, ...bad])]));
}

const opts = orch_opts({ check: true, project: true });
if (has(opts, 'check')) {
    const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir();
    const why = orch_guard_check(String(opts.check === true ? '' : opts.check), orch_config(project));
    for (const re of bad) err(`orch guard: invalid regex in .claude/orch.json, ignored: ${re}\n`);
    out(why === null ? 'ok\n' : `BLOCK: ${why}\n`);
    exit(why === null ? 0 : 1);
}

try {
    const input = orch_read_input();
    const cmd = input.tool_input?.command;
    if (typeof cmd === 'string' && cmd !== '') {
        const project = orch_project_dir(input);
        const why = orch_guard_check(cmd, orch_config(project));
        if (bad.size) reportBad(orch_state_dir(project));
        if (why !== null) {
            orch_append_jsonl(`${orch_state_dir(project)}/guard.log`, {
                ts: orch_date('c'), session: input.session_id ?? null, agent: input.agent_type ?? 'main', reason: why, command: orch_cut(cmd, 300, '…'),
            });
            out(JSON.stringify({ hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: `orch guard: ${why}. Use a safer alternative or ask the user to run it.`,
            } }));
        }
    }
} catch {
    // never break a session
}
exit(0);
