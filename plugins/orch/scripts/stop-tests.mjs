/**
 * Stop hook (opt-in): when `testCommand` is set in .claude/orch.json and the working tree has changes,
 * runs the tests. On failure, sends only the last `testTailLines` lines to Claude (exit 2 = keep working).
 * Costs zero tokens when tests pass.
 */
import { spawnSync } from 'node:child_process';
import {
    orch_read_input, orch_project_dir, orch_config, orch_state_dir, orch_git_raw, orch_json_file, orch_write, unlink,
    orch_win_command, orch_status_paths, orch_stat, sha1, now, err, exit,
} from './common.mjs';

/** Hash of what the working tree looks like: status + diff stat + size and mtime of every changed path. */
function treeFingerprint(project, status) {
    const [, stat] = orch_git_raw(project, ['-c', 'core.quotepath=false', 'diff', '--stat', 'HEAD']);
    const parts = [status, stat];
    for (const p of orch_status_paths(status).slice(0, 500)) {
        const st = orch_stat(`${project}/${p}`);
        parts.push(st ? `${st.size}:${Math.floor(st.mtimeMs / 1000)}` : 'gone');
    }
    return sha1(parts.join('\n'));
}

try {
    const input = orch_read_input();
    if (input.stop_hook_active) exit(0); // already continuing because of us → don't loop
    const project = orch_project_dir(input);
    const cfg = orch_config(project);
    const cmd = cfg.testCommand;
    if (typeof cmd !== 'string' || cmd.trim() === '') exit(0);
    const state = orch_state_dir(project);
    const fpFile = `${state}/tests.json`;
    let fp = null;
    // NUL-separated, unquoted paths: non-ASCII names are stat()-able as they are
    const [gcode, status] = orch_git_raw(project, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall']);
    if (gcode === 0) { // non-zero = not a git repo → always run
        if (status === '') exit(0); // nothing changed → skip tests
        // same tree as the last green run → the result would be the same, don't burn the time again
        fp = treeFingerprint(project, status);
        const last = orch_json_file(fpFile);
        if (last && last.fp === fp) exit(0);
    }

    const r = spawnSync(`${orch_win_command(cmd)} 2>&1`, { cwd: project, shell: true, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    const code = r.status ?? 1;
    if (fp !== null && code === 0) {
        orch_write(fpFile, JSON.stringify({ fp, code, ts: now() }));
    } else {
        unlink(fpFile); // red (or no fingerprint): the next Stop must run the tests again, never hide a failure
    }
    if (code !== 0) {
        const lines = String(r.stdout ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
        const tail = lines.slice(-Math.max(1, Number(cfg.testTailLines) || 30));
        err(`Tests failed (\`${cmd}\`, exit ${code}). Fix them before finishing. Last lines:\n${tail.join('\n')}\n`);
        exit(2);
    }
} catch {
    // never break a session
}
exit(0);
