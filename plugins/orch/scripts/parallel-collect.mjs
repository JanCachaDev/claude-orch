/**
 * Collects the work of parallel workers that ran in git worktrees (/orch:parallel) into the main working tree.
 *
 *   node parallel-collect.mjs --base=<sha> --worktrees=P1=<path>,P2=<path> [--project=<dir>]
 *
 * For every worktree, in order: stage everything there, write the diff against <base> to .claude/orch/p<n>.patch,
 * try it on a temporary copy of the index (`git apply --cached --3way`), and only when that works apply it for real
 * (`git apply --3way`: working tree + index). A successfully applied worktree is removed together with its
 * worktree-* branch. A failing one leaves the main tree untouched and keeps patch and worktree for a manual look.
 * A patch touching a file that already had uncommitted changes in the main tree fails before any apply.
 * Output, one line per worktree: `P1 applied (3 files)`, `P1 applied (no changes)` or `P1 failed: <reason>; ...`.
 * Exit code 1 when any worktree failed.
 */
import fs from 'node:fs';
import {
    orch_opts, has, optStr, orch_norm, orch_project_dir, orch_git, orch_git_raw, orch_state_dir, orch_config, orch_lang_init,
    orch_t, orch_cut, orch_status_paths, realpath, tempFile, unlink, is_file, filesize, basename, fmt, out, err, exit,
} from './common.mjs';

const opts = orch_opts({ base: true, worktrees: true, project: true });
const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir();
const base = optStr(opts, 'base');
const wts = [];
for (const pair of optStr(opts, 'worktrees').split(',')) {
    const m = /^([A-Za-z0-9_-]+)=(.+)$/.exec(pair.trim());
    if (m) wts.push([m[1], m[2]]);
}
if (base === '' || !wts.length) {
    err('usage: parallel-collect.mjs --base=<sha> --worktrees=P1=<path>,P2=<path> [--project=<dir>]\n');
    exit(2);
}
if (orch_git(project, ['rev-parse', '--verify', '--quiet', base + '^{commit}'])[0] !== 0) {
    err(`unknown base commit: ${base}\n`);
    exit(2);
}

const keyOf = (p) => orch_norm(realpath(p) ?? p).toLowerCase();

// registered worktrees: key => branch (or '')
const registered = new Map();
let cur = null;
for (const line of orch_git(project, ['worktree', 'list', '--porcelain'])[1]) {
    if (line.startsWith('worktree ')) {
        cur = keyOf(line.slice(9));
        registered.set(cur, '');
    } else if (cur !== null && line.startsWith('branch refs/heads/')) {
        registered.set(cur, line.slice(18));
    }
}

const state = orch_state_dir(project);
const cfg = orch_config(project);
orch_lang_init(project, process.env.CLAUDE_SESSION_ID ?? '', cfg);
const keepDays = Math.max(1, Number(cfg.trashDays) || 7);
// files the user had already changed in the main tree before collecting (not the ones applied below)
const [, dirtyRaw] = orch_git_raw(project, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall']);
const dirty = new Set(orch_status_paths(dirtyRaw));

function removeWorktree(p, branch) {
    orch_git_raw(project, ['worktree', 'remove', '--force', p]);
    if (branch.startsWith('worktree-')) orch_git_raw(project, ['branch', '-D', branch]); // only the branches Claude Code made for its worktrees
    orch_git_raw(project, ['worktree', 'prune']);
}

/** [ok, report line] */
function collectOne(name, p) {
    const key = keyOf(p);
    const patch = `${state}/${name.toLowerCase()}.patch`;
    const rel = '.claude/orch/' + basename(patch);
    // cleanup's state hygiene deletes p<n>.patch files older than trashDays; the worktree itself is never removed by it
    const kept = /^p[0-9]/.test(basename(patch))
        ? orch_t('patch ponechán: %s (úklid ho smaže po %d dnech), worktree ponechán: %s', 'patch kept: %s (cleanup deletes it after %d days), worktree kept: %s', rel, keepDays, orch_norm(p))
        : orch_t('patch ponechán: %s, worktree ponechán: %s', 'patch kept: %s, worktree kept: %s', rel, orch_norm(p));
    const fail = (why) => [false, `${name} failed: ${why}; ${kept}`];
    if (!registered.has(key) || key === keyOf(project)) return [false, `${name} failed: ${p} is not a registered worktree of this repository`];
    let [c, o] = orch_git_raw(p, ['add', '-A']);
    if (c !== 0) return fail(`git add failed in the worktree (${o.trim()})`);
    unlink(patch);
    [c, o] = orch_git_raw(p, ['diff', '--cached', '--binary', '--no-color', `--output=${patch}`, base]);
    if (c !== 0) return fail(`git diff failed (${o.trim()})`);
    const [, names] = orch_git_raw(p, ['diff', '--cached', '--name-only', '-z', base]);
    const files = names.split('\0').filter((f) => f !== '');

    if (filesize(patch) === 0) {
        unlink(patch);
        removeWorktree(p, registered.get(key));
        return [true, `${name} applied (no changes)`];
    }

    const clash = files.filter((f) => dirty.has(f));
    if (clash.length) {
        const list = clash.slice(0, 10).join(', ') + (clash.length > 10 ? ', …' : '');
        return fail(orch_t('v hlavním stromu jsou necommitnuté změny v souborech, které patch mění; nejdřív je commitni nebo stashni: %s',
            'the main tree has uncommitted changes in files the patch touches; commit or stash them first: %s', list));
    }

    // trial on a copy of the real index: nothing in the main tree changes unless the patch applies cleanly
    const gitDir = (orch_git(project, ['rev-parse', '--absolute-git-dir'])[1][0] ?? '').trim();
    const tmpIdx = tempFile('orchidx');
    try {
        if (is_file(`${gitDir}/index`)) fs.copyFileSync(`${gitDir}/index`, tmpIdx);
    } catch {
        // an empty index is fine for the trial
    }
    [c, o] = orch_git_raw(project, ['apply', '--cached', '--3way', patch], { GIT_INDEX_FILE: tmpIdx });
    unlink(tmpIdx);
    if (c !== 0) return fail('does not apply cleanly: ' + orch_cut(o.trim().replace(/\n/g, ' / '), 300, '…'));
    [c, o] = orch_git_raw(project, ['apply', '--3way', patch]);
    if (c !== 0) return fail('apply failed: ' + orch_cut(o.trim().replace(/\n/g, ' / '), 300, '…'));
    unlink(patch);
    removeWorktree(p, registered.get(key));
    return [true, fmt('%s applied (%d file%s)', name, files.length, files.length === 1 ? '' : 's')];
}

let failed = 0;
for (const [name, p] of wts) {
    const [ok, line] = collectOne(name, p);
    if (!ok) failed++;
    out(line + '\n');
}
exit(failed ? 1 : 0);
