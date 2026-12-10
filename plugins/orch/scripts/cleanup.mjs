/**
 * Moves temporary files left by agents into .claude/orch/trash/<timestamp>/ (never deletes directly)
 * and purges trash older than `trashDays`.
 *
 * A file is moved only when ALL hold:
 *   - its basename matches a temp pattern from config,
 *   - it is inside the project and not in a protected dir,
 *   - it is not tracked by git.
 * Candidates: files written via Write in this session (files.log) + untracked git files matching
 * patterns modified since the session started (catches files created via Bash).
 *
 * Hook mode (SessionEnd): reads hook JSON from stdin.
 * Manual mode: node cleanup.mjs --manual [--dry-run] [--project=<dir>]
 *   considers every logged session and all untracked matching files regardless of age
 */
import {
    orch_opts, has, optStr, orch_read_input, orch_norm, orch_project_dir, orch_config, orch_state_dir, orch_session_id,
    orch_lang_init, orch_is_git, orch_read_jsonl, orch_git_raw, orch_git, orch_matches, orch_is_protected, orch_read,
    orch_date, orch_append_jsonl, orch_glob, orch_t, orch_cap_log, orch_time, orch_write, mkdirp, rename, rmtree, unlink,
    is_file, is_dir, filemtime, filesize, dirname, basename, now, out, err, exit,
} from './common.mjs';

const opts = orch_opts({ project: true, session: true });
const manual = has(opts, 'manual');
const dryRun = has(opts, 'dry-run');
const all = has(opts, 'all') || manual; // manual run has no session → consider everything

/**
 * Keeps .claude/orch small: drops stale session markers, plan and patch files, old files.log rows, caps the other
 * logs, removes an oversized usage cache and prunes dead git worktree records. Never touches transcripts or worktrees
 * (leftover .claude/worktrees/* older than a day are only listed, in manual mode).
 */
function stateHygiene(project, state, olderThan, isManual) {
    const notes = [];
    for (const ext of ['start', 'turn', 'vercheck', 'ctxband', 'ctxcold', 'lang']) {
        for (const f of orch_glob(`${state}/sessions/*.${ext}`)) if (filemtime(f) < olderThan) unlink(f);
    }
    for (const f of [...orch_glob(`${state}/plan-*.md`), ...orch_glob(`${state}/p[0-9]*.patch`)]) if (filemtime(f) < olderThan) unlink(f);
    // files.log: rows older than the retention are no longer cleanup candidates
    const log = `${state}/files.log`;
    if (is_file(log)) {
        const rows = orch_read_jsonl(log);
        const keep = rows.filter((r) => orch_time(r.ts) >= olderThan);
        if (keep.length < rows.length) orch_write(log, keep.length ? keep.map((r) => JSON.stringify(r)).join('\n') + '\n' : '');
    }
    for (const name of ['guard', 'notify', 'cleanup', 'runs']) orch_cap_log(`${state}/${name}.log`);
    if (filesize(`${state}/usage-cache.json`) > 1048576) unlink(`${state}/usage-cache.json`);
    if (is_dir(`${project}/.git`) || is_file(`${project}/.git`)) orch_git(project, ['worktree', 'prune']);
    if (isManual) {
        for (const wt of orch_glob(`${project}/.claude/worktrees/*`, true)) {
            if (filemtime(wt) < now() - 86400) {
                notes.push(orch_t('Starý worktree (smaž ručně: git worktree remove --force): ', 'Old worktree (remove it manually: git worktree remove --force): ') + wt);
            }
        }
    }
    return notes;
}

try {
    const input = manual ? {} : orch_read_input();
    const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir(input);
    const cfg = orch_config(project);
    const state = orch_state_dir(project);
    const session = orch_session_id(input);
    orch_lang_init(project, session !== '' ? session : optStr(opts, 'session'), cfg);
    const isGit = orch_is_git(project);

    // --- collect candidates ---
    const candidates = new Map();
    for (const r of orch_read_jsonl(`${state}/files.log`)) {
        if (all || (session !== '' && (r.session ?? '') === session)) candidates.set(String(r.file), String(r.agent ?? 'main'));
    }
    if (isGit && cfg.scanUntracked) {
        let since = 0;
        if (!all) {
            const startFile = `${state}/sessions/${session}.start`;
            // without a known session start, do not sweep untracked files at all
            since = session !== '' && is_file(startFile) ? parseInt(orch_read(startFile) ?? '0', 10) || 0 : Infinity;
        }
        const [code, raw] = orch_git_raw(project, ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z']);
        if (code === 0) {
            for (let rel of raw.split('\0')) {
                rel = orch_norm(rel);
                if (rel === '') continue;
                if (orch_matches(rel, cfg.patterns) && filemtime(`${project}/${rel}`) >= since && !candidates.has(rel)) candidates.set(rel, 'untracked');
            }
        }
    }

    // --- filter ---
    const toMove = new Map();
    for (const [rel, agent] of candidates) {
        if (is_file(`${project}/${rel}`) && orch_matches(rel, cfg.patterns) && !orch_is_protected(rel, cfg.protectedDirs)) toMove.set(rel, agent);
    }
    if (isGit && toMove.size) {
        // one git call per chunk instead of one per file; a failed call keeps everything in place
        const tracked = new Set();
        const keys = [...toMove.keys()];
        for (let i = 0; i < keys.length; i += 100) {
            const [code, raw] = orch_git_raw(project, ['--literal-pathspecs', 'ls-files', '-z', '--', ...keys.slice(i, i + 100)]);
            if (code !== 0) {
                for (const k of keys) tracked.add(k.toLowerCase());
                break;
            }
            for (const t of raw.split('\0')) if (t !== '') tracked.add(orch_norm(t).toLowerCase());
        }
        for (const rel of keys) if (tracked.has(rel.toLowerCase())) toMove.delete(rel); // tracked by git → never touch
    }

    // --- move to trash ---
    if (toMove.size && !dryRun) {
        const trash = `${state}/trash/` + orch_date('Y-m-d_His') + (session !== '' ? '_' + session.slice(0, 8) : '');
        const moved = [];
        for (const [rel, agent] of toMove) {
            const dest = `${trash}/${rel}`;
            mkdirp(dirname(dest));
            if (rename(`${project}/${rel}`, dest)) moved.push({ file: rel, agent, bytes: filesize(dest) });
        }
        if (moved.length) orch_append_jsonl(`${state}/cleanup.log`, { ts: orch_date('c'), session: session || null, trash: basename(trash), moved });
    }

    // --- purge old trash ---
    let purged = 0;
    let hygiene = [];
    if (!dryRun) {
        const limit = now() - (Number(cfg.trashDays) || 7) * 86400;
        for (const dir of orch_glob(`${state}/trash/*`, true)) {
            if (filemtime(dir) < limit) {
                rmtree(dir);
                purged++;
            }
        }
        hygiene = stateHygiene(project, state, limit, manual);
    }

    if (manual) {
        const o = [];
        if (!toMove.size) o.push(orch_t('Nic k úklidu.', 'Nothing to clean up.'));
        else {
            o.push((dryRun ? orch_t('Přesunul bych do koše', 'Would move to trash') : orch_t('Přesunuto do koše', 'Moved to trash')) + ` (${toMove.size}):`);
            for (const [rel, agent] of toMove) o.push(`  ${rel}  [${agent}]`);
        }
        if (purged) o.push(orch_t(`Vysypáno starých košů: ${purged}`, `Old trash batches purged: ${purged}`));
        o.push(...hygiene);
        out(o.join('\n') + '\n');
    }
} catch (e) {
    if (manual) {
        err(`orch cleanup error: ${e.message}\n`);
        exit(1);
    }
}
exit(0);
