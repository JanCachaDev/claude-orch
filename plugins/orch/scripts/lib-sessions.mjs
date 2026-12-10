/**
 * Session discovery under ~/.claude: named sessions, background-job sessions, prompt counts.
 * Formats are internal to Claude Code and may change between versions; every reader tolerates garbage.
 */
import {
    orch_glob, orch_tail, orch_json_file, orch_read, orch_norm, orch_slug, orch_each_line, orch_t, basename, dirname,
    filemtime, is_file, isObj, isStr,
} from './common.mjs';

export const ORCH_TITLE_TAIL = 262144;

/** Last custom-title in the final 256 KB of a transcript (Claude Code re-appends it), or null. */
export function orch_last_title(file) {
    const t = orch_tail(file, ORCH_TITLE_TAIL);
    if (!t) return null;
    let title = null;
    for (const line of t.buf.toString('utf8').split('\n')) {
        if (!line.includes('"custom-title"')) continue;
        try {
            const j = JSON.parse(line);
            if (isObj(j) && j.type === 'custom-title' && isStr(j.customTitle) && j.customTitle !== '') title = j.customTitle;
        } catch {
            // partial or garbage line
        }
    }
    return title;
}

/** Decoded jobs/<x>/state.json files, each with _mtime. */
export function orch_job_states(home) {
    const res = [];
    for (const f of orch_glob(`${home}/jobs/*/state.json`)) {
        const j = orch_json_file(f);
        if (isObj(j)) {
            j._mtime = filemtime(f);
            res.push(j);
        }
    }
    return res;
}

/** Map session id => {name, slug, mtime}. */
export function orch_named_sessions(home, slug = null) {
    const res = new Map();
    for (const f of orch_glob(`${home}/projects/${slug ?? '*'}/*.jsonl`)) {
        const title = orch_last_title(f);
        if (title !== null) res.set(basename(f, '.jsonl'), { name: title, slug: basename(dirname(f)), mtime: filemtime(f) });
    }
    for (const j of orch_job_states(home)) {
        const sid = j.sessionId;
        if (j.nameSource !== 'user' || !isStr(sid) || sid === '' || res.has(sid)) continue;
        const name = String(j.name ?? '');
        if (name === '') continue;
        const link = isStr(j.linkScanPath) ? orch_norm(j.linkScanPath) : '';
        const jslug = link !== '' ? basename(dirname(link)) : String(j.cwd ?? '').replace(/[^A-Za-z0-9]/g, '-');
        if (slug !== null && jslug.toLowerCase() !== slug.toLowerCase()) continue;
        const mt = link !== '' && is_file(link) ? filemtime(link) : j._mtime;
        res.set(sid, { name, slug: jslug, mtime: mt });
    }
    return res;
}

/** Set of session ids that belong to background jobs. */
export function orch_job_sessions(home) {
    const res = new Set();
    for (const j of orch_job_states(home)) {
        for (const k of ['sessionId', 'resumeSessionId']) {
            if (isStr(j[k]) && j[k] !== '') res.add(j[k]);
        }
    }
    return res;
}

/** Map session id => number of prompts (history.jsonl). */
export function orch_prompt_counts(home) {
    const res = new Map();
    orch_each_line(`${home}/history.jsonl`, 0, (line) => {
        if (!line.includes('sessionId')) return;
        try {
            const j = JSON.parse(line);
            if (isObj(j) && isStr(j.sessionId) && j.sessionId !== '') res.set(j.sessionId, (res.get(j.sessionId) ?? 0) + 1);
        } catch {
            // ignore
        }
    });
    return res;
}

/** Sessions of running Claude Code processes (sessions/*.json), kept regardless of pid liveness. */
export function orch_live_sessions(home) {
    const res = new Set();
    for (const f of orch_glob(`${home}/sessions/*.json`)) {
        const j = orch_json_file(f);
        if (isObj(j) && isStr(j.sessionId) && j.sessionId !== '') res.add(j.sessionId);
    }
    return res;
}

/** Reason pruning must not run (a job / session state file exists but cannot be read), or null. */
export function orch_prune_blocker(home) {
    for (const f of [...orch_glob(`${home}/jobs/*/state.json`), ...orch_glob(`${home}/sessions/*.json`)]) {
        const raw = orch_read(f);
        let ok = false;
        try {
            ok = raw !== null && isObj(JSON.parse(raw));
        } catch {
            ok = false;
        }
        if (!ok) return orch_t(`nelze přečíst ${f}.`, `cannot read ${f}.`);
    }
    return null;
}

/** Lowercase slugs of projects with a running session or a job (cwd of running sessions and jobs). */
export function orch_protected_slugs(home) {
    const res = new Set();
    const cwds = orch_job_states(home).map((j) => j.cwd);
    for (const f of orch_glob(`${home}/sessions/*.json`)) {
        const j = orch_json_file(f);
        cwds.push(isObj(j) ? j.cwd : null);
    }
    for (const c of cwds) {
        if (isStr(c) && c !== '') res.add(orch_slug(c).toLowerCase());
    }
    return res;
}
