/**
 * Frees disk space in ~/.claude: moves session transcripts not touched for N days
 * (projects/<slug>/<session>.jsonl + projects/<slug>/<session>/ with subagents + file-history/<session>/)
 * to ~/.claude/orch-trash/<time>/. Nothing is deleted outright; trash older than 7 days is purged on the next real run.
 *
 *   node prune.mjs [--days=30] [--dry-run] [--keep=<session id>]
 *   node prune.mjs --restore-last        moves the newest trash batch back
 *   node prune.mjs --auto                SessionStart hook: silent, once a day, days from userConfig prune_days
 *
 * Min --days is 7. Pruned sessions disappear from /resume and from stats.
 * Never moved: named sessions (custom-title / named jobs), job sessions, running sessions (sessions/*.json), the --keep session.
 * Project memory (projects/<slug>/memory) goes to the trash only when the slug has no session transcript left.
 * Short unnamed sessions (1-2 prompts, or 0 prompts and < 100 KB) go after 1 day regardless of --days.
 */
import fs from 'node:fs';
import {
    orch_opts, has, optStr, orch_lang_init, orch_project_dir, orch_t, fmt, orch_glob, orch_slug, orch_norm, orch_option,
    orch_read_input, orch_date, orch_write, orch_cap_log, orch_fmt_bytes, orch_dir_size, orch_newest, scandir, mkdirp,
    rename, rmdir, rmtree, file_exists, is_dir, filemtime, filesize, basename, dirname, isNumeric, now, out, exit,
} from './common.mjs';
import { orch_claude_home } from './lib-usage.mjs';
import {
    orch_named_sessions, orch_job_sessions, orch_live_sessions, orch_prompt_counts, orch_prune_blocker, orch_protected_slugs,
} from './lib-sessions.mjs';

const opts = orch_opts({ days: true, keep: true, 'trash-days': true, session: true });
const home = orch_claude_home();
orch_lang_init(orch_project_dir(), optStr(opts, 'session'));
const trashRoot = `${home}/orch-trash`;
const t0 = now();
const lines = [];
const say = (s) => lines.push(s);

function readable(f) {
    try {
        fs.accessSync(f, fs.constants.R_OK);
        return true;
    } catch {
        return false;
    }
}

/** Top-level moved items of a batch, relative to ~/.claude (projects/<slug>/<x>, file-history/<sid>). */
function batchItems(batch) {
    const items = [];
    for (const slug of scandir(`${batch}/projects`)) {
        for (const x of scandir(`${batch}/projects/${slug}`)) items.push(`projects/${slug}/${x}`);
    }
    for (const x of scandir(`${batch}/file-history`)) items.push(`file-history/${x}`);
    return items;
}

/** Moves one batch item back; existing targets are merged file by file without overwriting. */
function restoreItem(batch, rel, conflicts) {
    const from = `${batch}/${rel}`;
    const to = `${home}/${rel}`;
    if (!file_exists(to)) {
        mkdirp(dirname(to));
        return rename(from, to) ? 1 : 0;
    }
    if (!is_dir(from) || !is_dir(to)) {
        conflicts.push(rel);
        return 0;
    }
    let n = 0;
    for (const e of scandir(from)) n += restoreItem(batch, `${rel}/${e}`, conflicts);
    return n;
}

function removeEmptyDirs(dir) {
    for (const e of scandir(dir)) {
        const p = `${dir}/${e}`;
        let st = null;
        try {
            st = fs.lstatSync(p);
        } catch {
            st = null;
        }
        if (st && st.isDirectory()) removeEmptyDirs(p);
    }
    rmdir(dir);
}

function runPrune(days, dry, keep, trashDays = 7, liveSlugs = []) {
    const cutoff = t0 - days * 86400;
    const shortCutoff = t0 - 86400;
    const protectedIds = new Set(keep !== '' ? [keep] : []);
    for (const sid of orch_named_sessions(home).keys()) protectedIds.add(sid);
    for (const sid of orch_job_sessions(home)) protectedIds.add(sid);
    for (const sid of orch_live_sessions(home)) protectedIds.add(sid);
    const counts = orch_prompt_counts(home);
    let nProtected = 0;
    const protSlugs = orch_protected_slugs(home);
    for (const s of liveSlugs) protSlugs.add(s.toLowerCase());

    const plan = new Map(); // project slug => {sessions, bytes}
    const moves = [];
    const orphans = [];
    for (const dir of orch_glob(`${home}/projects/*`, true)) {
        const slug = basename(dir);
        let left = 0;
        for (const f of orch_glob(`${dir}/*.jsonl`)) {
            left++;
            const sid = basename(f, '.jsonl');
            const mt = filemtime(f);
            const c = counts.get(sid) ?? 0;
            const short = (c >= 1 && c <= 2) || (c === 0 && filesize(f) < 102400);
            const limit = mt < cutoff ? cutoff : short && mt < shortCutoff ? shortCutoff : null;
            if (limit === null) continue;
            if (protectedIds.has(sid) || !readable(f)) { // unreadable: cannot check its title, so keep it
                nProtected++;
                continue;
            }
            const items = [`projects/${slug}/${sid}.jsonl`];
            if (is_dir(`${dir}/${sid}`)) {
                if (orch_newest(`${dir}/${sid}`) >= limit) continue; // a subagent of this session was active recently
                items.push(`projects/${slug}/${sid}`);
            }
            if (is_dir(`${home}/file-history/${sid}`)) items.push(`file-history/${sid}`);
            let bytes = 0;
            for (const rel of items) {
                const p = `${home}/${rel}`;
                bytes += is_dir(p) ? orch_dir_size(p).bytes : filesize(p);
            }
            if (!plan.has(slug)) plan.set(slug, { sessions: 0, bytes: 0 });
            plan.get(slug).sessions++;
            plan.get(slug).bytes += bytes;
            moves.push(...items);
            left--;
        }
        if (left === 0 && is_dir(`${dir}/memory`) && !protSlugs.has(slug.toLowerCase())) orphans.push(slug);
    }

    const label = orch_t(`chráněno: ${nProtected} (pojmenovaná, úlohy, běžící)`, `protected: ${nProtected} (named, jobs, running)`);
    let movedOk = 0;
    if (!moves.length && !orphans.length) {
        say(orch_t(`Nic k úklidu: žádné sezení starší než ${days} dní.`, `Nothing to clean up: no session older than ${days} days.`));
        say(label);
    } else {
        const sorted = [...plan].sort((a, b) => b[1].bytes - a[1].bytes);
        const total = sorted.reduce((a, [, p]) => a + p.bytes, 0);
        say((dry ? orch_t('Náhled — ', 'Preview — ') : '') + orch_t(`sezení nepoužitá ${days}+ dní (krátká nepojmenovaná 1+ den):`, `sessions unused for ${days}+ days (short unnamed ones 1+ day):`));
        for (const [slug, p] of sorted) say(fmt(orch_t('  %-50s %3d sezení %10s', '  %-50s %3d sessions %10s'), slug, p.sessions, orch_fmt_bytes(p.bytes)));
        say(fmt(orch_t('Celkem %d sezení, %s.', 'Total %d sessions, %s.'), sorted.reduce((a, [, p]) => a + p.sessions, 0), orch_fmt_bytes(total)));
        for (const o of orphans) say(orch_t(`osiřelá paměť: ${o}`, `orphaned memory: ${o}`));
        say(label);
        if (!dry) {
            const batch = `${trashRoot}/` + orch_date('Ymd-His', t0);
            let count = moves.length;
            for (const rel of moves) {
                mkdirp(dirname(`${batch}/${rel}`));
                movedOk += rename(`${home}/${rel}`, `${batch}/${rel}`) ? 1 : 0;
            }
            for (const o of orphans) { // decided after the renames: only when the last session really left
                if (!orch_glob(`${home}/projects/${o}/*.jsonl`).length && is_dir(`${home}/projects/${o}/memory`)) {
                    mkdirp(`${batch}/projects/${o}`);
                    count++;
                    movedOk += rename(`${home}/projects/${o}/memory`, `${batch}/projects/${o}/memory`) ? 1 : 0;
                    rmdir(`${home}/projects/${o}`); // only succeeds when empty
                }
            }
            say(orch_t(`Přesunuto ${movedOk}/${count} položek do ${batch} (vrátíš: /orch:prune --restore-last).`,
                `Moved ${movedOk}/${count} items to ${batch} (undo: /orch:prune --restore-last).`));
        }
    }

    if (!dry) {
        const keepDays = Math.max(1, trashDays);
        let purged = 0;
        for (const b of orch_glob(`${trashRoot}/*`, true)) {
            if (filemtime(b) < t0 - keepDays * 86400) {
                rmtree(b);
                purged++;
            }
        }
        if (purged) say(orch_t(`Smazáno ${purged} starých košů (> ${keepDays} dní).`, `Deleted ${purged} old trash batches (> ${keepDays} days).`));
    }
    return movedOk;
}

if (has(opts, 'restore-last')) {
    const batches = orch_glob(`${trashRoot}/*`, true);
    const last = batches[batches.length - 1];
    if (!last) {
        out(orch_t('Koš je prázdný.\n', 'The trash is empty.\n'));
        exit(0);
    }
    let n = 0;
    const conflicts = [];
    for (const rel of batchItems(last)) n += restoreItem(last, rel, conflicts);
    removeEmptyDirs(last);
    say(orch_t(`Obnoveno ${n} položek z `, `Restored ${n} items from `) + basename(last) + '.');
    if (is_dir(last)) {
        say(orch_t('Ponecháno v koši (cíl už existuje, nic nebylo přepsáno nebo smazáno): ', 'Left in the trash (the target already exists, nothing was overwritten or deleted): ') + basename(last) + ':');
        for (const c of conflicts) say(`  ${c}`);
    }
    out(lines.join('\n') + '\n');
    exit(0);
}

const auto = has(opts, 'auto');
let keep = optStr(opts, 'keep', process.env.CLAUDE_SESSION_ID ?? '');
const liveSlugs = [];
if ((process.env.CLAUDE_PROJECT_DIR ?? '') !== '') liveSlugs.push(orch_slug(process.env.CLAUDE_PROJECT_DIR));

if (auto) {
    try {
        const input = orch_read_input(); // stdin is read only in --auto and never from a terminal
        if (typeof input.session_id === 'string' && input.session_id !== '') keep = input.session_id;
        if (typeof input.transcript_path === 'string' && input.transcript_path !== '') liveSlugs.push(basename(dirname(orch_norm(input.transcript_path))));
        if (typeof input.cwd === 'string' && input.cwd !== '') liveSlugs.push(orch_slug(input.cwd));
        const cfg = orch_option('prune_days');
        const n = isNumeric(cfg) ? parseInt(cfg, 10) : 30; // unset/empty = default 30
        const stamp = `${trashRoot}/.last-auto`;
        if (n <= 0 || (file_exists(stamp) && t0 - filemtime(stamp) < 86400) || orch_prune_blocker(home) !== null) exit(0);
        const days = Math.max(7, n);
        mkdirp(trashRoot);
        orch_write(stamp, String(t0));
        const moved = runPrune(days, false, keep, 7, liveSlugs);
        if (moved > 0) {
            orch_write(`${trashRoot}/prune.log`, orch_date('Y-m-d H:i:s', t0) + orch_t(` auto-prune: ${moved} položek (nepoužito ${days}+ dní, krátká sezení 1+ den)\n`,
                ` auto-prune: ${moved} items (unused ${days}+ days, short sessions 1+ day)\n`), true);
            orch_cap_log(`${trashRoot}/prune.log`, 262144, 131072);
        }
    } catch {
        // silent
    }
    exit(0);
}

const blocker = orch_prune_blocker(home);
if (blocker !== null) {
    out(orch_t(`Úklid přerušen, nic nepřesunuto: ${blocker}`, `Cleanup aborted, nothing moved: ${blocker}`) + '\n');
    exit(0);
}
runPrune(Math.max(7, parseInt(optStr(opts, 'days', '30'), 10) || 30), has(opts, 'dry-run'), keep, parseInt(optStr(opts, 'trash-days', '7'), 10) || 7, liveSlugs);
out(lines.join('\n') + '\n');
exit(0);
