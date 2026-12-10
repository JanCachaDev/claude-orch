/**
 * Reads token usage from Claude Code transcripts of one project.
 *   ~/.claude/projects/<slug>/<session>.jsonl                      main thread
 *   ~/.claude/projects/<slug>/<session>/subagents/agent-<id>.jsonl subagents (+ .meta.json with agentType)
 * One API message can span several JSONL lines → deduplicated by message.id.
 * The transcript format is internal to Claude Code and may change between versions: orch_format_health() notices
 * when nothing can be read any more.
 */
import fs from 'node:fs';
import {
    orch_norm, orch_slug, orch_glob, is_dir, is_file, basename, filesize, filemtime, orch_json_file, orch_each_line,
    orch_tail, orch_time, orch_cost, orch_cut, orch_t, orch_fmt_tokens, scandir, now, isObj, isStr,
} from './common.mjs';

export function orch_claude_home() {
    return orch_norm(process.env.CLAUDE_CONFIG_DIR || `${process.env.USERPROFILE || process.env.HOME || ''}/.claude`);
}

export function orch_transcript_dir(project) {
    const root = `${orch_claude_home()}/projects`;
    const slug = orch_slug(project);
    if (is_dir(`${root}/${slug}`)) return `${root}/${slug}`;
    for (const name of scandir(root)) {
        if (name.toLowerCase() === slug.toLowerCase() && is_dir(`${root}/${name}`)) return `${root}/${name}`;
    }
    return null;
}

/**
 * Transcript files of one ~/.claude/projects/<slug> directory.
 * session: only this session's main transcript and its subagents. meta: read each subagent's .meta.json for its
 * agentType (false = 'subagent', saves one read per file). Returns Map file => 'main' | agentType.
 */
export function orch_transcript_files(dir, session = null, meta = true) {
    const files = new Map();
    const main = session === null ? orch_glob(`${dir}/*.jsonl`) : (is_file(`${dir}/${session}.jsonl`) ? [`${dir}/${session}.jsonl`] : []);
    for (const f of main) files.set(f, 'main');
    for (const f of orch_glob(session === null ? `${dir}/*/subagents/agent-*.jsonl` : `${dir}/${session}/subagents/agent-*.jsonl`)) {
        const m = meta ? orch_json_file(f.slice(0, -6) + '.meta.json') : null;
        files.set(f, String(isObj(m) && m.agentType ? m.agentType : 'subagent'));
    }
    return files;
}

/** Transcript path relative to its project directory (the key used for offsets and the usage cache). */
export function orch_transcript_rel(dir, file) {
    return file.slice(dir.length + 1);
}

/**
 * Byte offset in a transcript from which everything is at or after ts: lets `run-log end` skip the (possibly
 * hundreds of MB) history before a run. A file untouched since ts counts as fully "before" (its size). The offset is
 * conservative (never later than the first newer line); a timestamp filter on top does the exact cut.
 */
export function orch_offset_before(file, ts) {
    const size = filesize(file);
    if (size === 0 || filemtime(file) < ts) return size;
    const t = orch_tail(file, 8 * 1048576);
    if (!t) return size;
    const start = size - t.buf.length;
    const buf = t.buf;
    // line boundaries [s, e) of every line in the window
    const lines = [];
    let s = 0;
    for (let i = 0; i <= buf.length; i++) {
        if (i === buf.length || buf[i] === 10) {
            lines.push([s, i]);
            s = i + 1;
        }
    }
    for (let i = lines.length - 1; i >= 0; i--) {
        const [ls, le] = lines[i];
        if ((i > 0 || start === 0) && le > ls) { // the first line of a mid-file window may be partial: ignore it
            const m = /"timestamp":"([^"]+)"/.exec(buf.toString('utf8', ls, le));
            if (m && orch_time(m[1]) < ts - 5) return Math.min(size, start + le + 1);
        }
    }
    return start;
}

/** First complete line position at or after offset (the offset may point into a line). */
function seekLine(file, offset) {
    if (offset <= 0) return 0;
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const b = Buffer.alloc(1);
        fs.readSync(fd, b, 0, 1, offset - 1);
        if (b[0] === 10) return offset;
        const chunk = Buffer.alloc(65536);
        let pos = offset;
        for (;;) {
            const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
            if (n <= 0) return pos;
            const nl = chunk.subarray(0, n).indexOf(10);
            if (nl !== -1) return pos + nl + 1;
            pos += n;
        }
    } catch {
        return 0;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function parse(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

/** Skill names called through the Skill tool on one transcript line. */
export function orch_line_skills(line) {
    const j = parse(line);
    const content = j?.message?.content;
    const res = [];
    for (const c of Array.isArray(content) ? content : []) {
        if (isObj(c) && c.type === 'tool_use' && c.name === 'Skill' && isStr(c.input?.skill)) res.push(c.input.skill);
    }
    return res;
}

/** Prompt texts collected by orch_usage_messages (prompts: true), keyed by promptId. */
export const ORCH_PROMPTS = new Map();

/** Statistics of the last orch_usage_messages*() call, for orch_format_health(). */
export const ORCH_PARSE = { files: 0, bytes: 0, usageLines: 0, rows: 0 };

/**
 * opts in: prompts (collect prompt texts for orch_top_turns), session (only that session's transcripts),
 * offsets (transcript path relative to the project dir => byte offset to start from), skills (collect subagent
 * Skill calls). out: opts.skills => list of skill names.
 * @returns {Array<{ts:number, session:string, agent:string, turn:string, model:string, u:object}>}
 */
export function orch_usage_messages(project, since = 0, opts = {}) {
    const dir = orch_transcript_dir(project);
    if (dir === null) {
        opts.skills = [];
        return [];
    }
    return orch_usage_messages_dir(dir, since, opts);
}

function usageOf(u) {
    const cw = Number(u.cache_creation_input_tokens ?? 0) || 0;
    const cw1h = Number(u.cache_creation?.ephemeral_1h_input_tokens ?? 0) || 0;
    return {
        in: Number(u.input_tokens ?? 0) || 0,
        cw5: Math.max(0, cw - cw1h),
        cw1h,
        cread: Number(u.cache_read_input_tokens ?? 0) || 0,
        out: Number(u.output_tokens ?? 0) || 0,
    };
}

/** Same as orch_usage_messages(), for one ~/.claude/projects/<slug> directory. */
export function orch_usage_messages_dir(dir, since = 0, opts = {}) {
    const files = orch_transcript_files(dir, opts.session ?? null);
    const wantPrompts = !!opts.prompts;
    const wantSkills = !!opts.skills;
    const offsets = isObj(opts.offsets) ? opts.offsets : {};
    const skills = new Set();
    const seen = new Set();
    const rows = [];
    for (const [file, agent] of files) {
        if (filemtime(file) < since) continue;
        const size = filesize(file);
        const off = Number(offsets[orch_transcript_rel(dir, file)] ?? 0) || 0;
        // a file that is now smaller than the saved offset was rewritten → read it from the start again
        const startAt = off > 0 && off <= size ? seekLine(file, off) : 0;
        ORCH_PARSE.files++;
        ORCH_PARSE.bytes += size - startAt;
        let turn = '';
        orch_each_line(file, startAt, (line) => {
            // user lines carry the promptId of the turn they belong to (subagents: the parent turn)
            if (line.includes('"type":"user"')) {
                const pm = /"promptId":"([^"]+)"/.exec(line);
                if (pm) {
                    turn = pm[1];
                    if (wantPrompts && agent === 'main' && !ORCH_PROMPTS.has(turn) && !line.includes('"isMeta":true') && !line.includes('"tool_result"')) {
                        const text = orch_prompt_text(parse(line)?.message?.content ?? '');
                        if (text !== '') ORCH_PROMPTS.set(turn, text);
                    }
                    return;
                }
            }
            if (wantSkills && agent !== 'main' && line.includes('"name":"Skill"')) {
                for (const s of orch_line_skills(line)) skills.add(s);
            }
            if (!line.includes('"usage"')) return;
            ORCH_PARSE.usageLines++;
            const j = parse(line);
            const m = j?.message;
            const u = m?.usage;
            if (!isObj(u) || m.id === undefined || seen.has(m.id)) return;
            const ts = j.timestamp !== undefined ? orch_time(j.timestamp) : 0;
            if (ts < since) return;
            seen.add(m.id);
            rows.push({ ts, session: String(j.sessionId ?? '?'), agent, turn, model: String(m.model ?? '?'), u: usageOf(u) });
        });
    }
    ORCH_PARSE.rows += rows.length;
    opts.skills = [...skills];
    return rows;
}

/**
 * Null when the transcripts look readable, else a one-line warning: transcripts with usage-like lines were read but
 * no usage row came out of them (Claude Code changed its transcript format → orch needs an update).
 */
export function orch_format_health(stats = ORCH_PARSE) {
    if (stats.usageLines >= 5 && stats.rows === 0) {
        return orch_t('orch: přepisy sezení nejdou přečíst (Claude Code asi změnil jejich formát) — tokeny a USD chybí, aktualizuj orch.',
            'orch: session transcripts cannot be read (Claude Code probably changed their format) — tokens and USD are missing, update orch.');
    }
    return null;
}

export const ORCH_BUCKET = 900;

/**
 * Usage per 15-minute bucket and model, kept incrementally in cacheFile (state/usage-cache.json): per transcript the
 * parsed byte offset, size and mtime, the last few message ids (a message can span lines) and the bucket sums. Only
 * new bytes are parsed on later calls; a file that shrank or whose offset no longer fits is parsed from 0 again.
 * @returns {Array<{ts:number, model:string, calls:number, u:object}>} buckets starting at or after since
 */
export function orch_usage_buckets(project, cacheFile, since) {
    const dir = orch_transcript_dir(project);
    if (dir === null) return [];
    let cache = orch_json_file(cacheFile);
    cache = isObj(cache) && cache.v === 1 && isObj(cache.files) ? cache : { v: 1, files: {} };
    const keepFrom = now() - 15 * 86400;
    const live = new Set();
    let dirty = false;
    for (const file of orch_transcript_files(dir, null, false).keys()) {
        const rel = orch_transcript_rel(dir, file);
        const size = filesize(file);
        const mtime = filemtime(file);
        let c = cache.files[rel] ?? null;
        if (c === null && mtime < since) continue; // never parsed and too old to matter
        live.add(rel);
        if (c !== null && c.size === size && c.mtime === mtime) continue;
        let off = c !== null ? Number(c.off ?? 0) : 0;
        if (c === null || off > size) {
            c = { off: 0, ids: [], b: {} }; // new or shrunk → start over
            off = 0;
        }
        if (!isObj(c.b)) c.b = {};
        const ids = Array.isArray(c.ids) ? c.ids.map(String) : [];
        const seen = new Set(ids);
        const lastIds = [...ids];
        const pos = orch_each_line(file, off, (line, bytes, complete) => {
            if (!complete) return false; // incomplete last line: parse it next time
            if (!line.includes('"usage"')) return;
            const j = parse(line);
            const m = j?.message;
            const u = m?.usage;
            if (!isObj(u) || m.id === undefined || seen.has(String(m.id))) return;
            seen.add(String(m.id));
            lastIds.push(String(m.id));
            const ts = j.timestamp !== undefined ? orch_time(j.timestamp) : 0;
            if (ts < keepFrom) return;
            const x = usageOf(u);
            const bucket = String(Math.floor(ts / ORCH_BUCKET) * ORCH_BUCKET);
            const model = String(m.model ?? '?');
            c.b[bucket] ??= {};
            const b = (c.b[bucket][model] ??= [0, 0, 0, 0, 0, 0]); // calls, in, cw5, cw1h, cread, out
            b[0]++;
            b[1] += x.in;
            b[2] += x.cw5;
            b[3] += x.cw1h;
            b[4] += x.cread;
            b[5] += x.out;
        });
        c.off = pos;
        c.size = size;
        c.mtime = mtime;
        c.ids = [...new Set(lastIds)].slice(-20);
        cache.files[rel] = c;
        dirty = true;
    }
    for (const rel of Object.keys(cache.files)) {
        if (!live.has(rel)) {
            delete cache.files[rel]; // deleted, pruned or too old
            dirty = true;
            continue;
        }
        const c = cache.files[rel];
        for (const bucket of Object.keys(c.b ?? {})) {
            if (Number(bucket) < keepFrom) delete c.b[bucket];
        }
    }
    if (dirty) {
        const tmp = `${cacheFile}.${process.pid}.tmp`;
        try {
            fs.writeFileSync(tmp, JSON.stringify(cache));
            fs.renameSync(tmp, cacheFile);
        } catch {
            try {
                fs.unlinkSync(tmp);
            } catch {
                // ignore
            }
        }
    }
    const sum = new Map();
    for (const c of Object.values(cache.files)) {
        for (const [bucket, models] of Object.entries(c.b ?? {})) {
            if (Number(bucket) + ORCH_BUCKET <= since) continue;
            for (const [model, v] of Object.entries(models)) {
                const key = `${bucket}|${model}`;
                if (!sum.has(key)) sum.set(key, { ts: Number(bucket), model, calls: 0, u: { in: 0, cw5: 0, cw1h: 0, cread: 0, out: 0 } });
                const r = sum.get(key);
                r.calls += v[0];
                ['in', 'cw5', 'cw1h', 'cread', 'out'].forEach((k, i) => { r.u[k] += v[i + 1]; });
            }
        }
    }
    return [...sum.values()];
}

/** Sum usage + cost of messages; optional filter callback. */
export function orch_usage_sum(rows, prices = {}, filter = null) {
    const sum = { calls: 0, in: 0, cw5: 0, cw1h: 0, cread: 0, out: 0, usd: 0, unpriced: 0 };
    for (const r of rows) {
        if (filter && !filter(r)) continue;
        sum.calls++;
        for (const [k, v] of Object.entries(r.u)) sum[k] += v;
        const c = orch_cost(r.model, r.u, prices);
        if (c === null) sum.unpriced++;
        else sum.usd += c;
    }
    return sum;
}

/** Short one-line version of a user prompt ("/orch:run …" for slash commands). */
export function orch_prompt_text(content) {
    let s = Array.isArray(content) ? content.map((c) => (isObj(c) && c.type === 'text' ? String(c.text) : '')).join(' ') : String(content ?? '');
    const m = /<command-name>([^<]*)<\/command-name>/.exec(s);
    if (m) {
        const a = /<command-args>([^<]*)<\/command-args>/.exec(s);
        s = m[1] + (a ? ' ' + a[1] : '');
    }
    s = s.replace(/<(system-reminder|local-command-[a-z]+)>[\s\S]*?<\/\1>/g, '');
    s = s.replace(/<[^>]*>/g, '').replace(/\s+/gu, ' ').trim();
    return orch_cut(s, 200);
}

/** Most expensive turns (one user prompt and everything it triggered, subagents included). */
export function orch_top_turns(rows, prices = {}, n = 5) {
    const g = new Map();
    for (const r of rows) {
        if (r.turn === '') continue;
        const k = `${r.session}|${r.turn}`;
        if (!g.has(k)) g.set(k, []);
        g.get(k).push(r);
    }
    const turns = [];
    for (const [key, list] of g) {
        const i = key.indexOf('|');
        const ts = list.map((r) => r.ts);
        turns.push({
            ...orch_usage_sum(list, prices),
            session: key.slice(0, i), turn: key.slice(i + 1), prompt: ORCH_PROMPTS.get(key.slice(i + 1)) ?? '?',
            from: Math.min(...ts), to: Math.max(...ts), project: String(list[0].project ?? ''),
            agents: new Set(list.map((r) => r.agent)).size,
        });
    }
    turns.sort((a, b) => b.usd - a.usd);
    return turns.slice(0, n);
}

export const ORCH_CONTEXT_TAIL = 524288;

/**
 * Context size of the main session from the LAST assistant call, read from the final 512 KB of its transcript only
 * (never the whole file). ctx = input + cache write + cache read; ttl = 3600 when the newest cache write used the
 * 1 h cache, else 300. Null when nothing usable is found or when the context was just compacted (the old size no
 * longer applies; why.reason is then 'compact'). Never throws.
 */
export function orch_last_context(transcript, why = {}) {
    try {
        const t = orch_tail(transcript, ORCH_CONTEXT_TAIL);
        if (!t) return null;
        const lines = t.buf.toString('utf8').split('\n');
        if (t.partial) lines.shift(); // starts mid-line
        let last = null;
        let ttl = null;
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i];
            if (last === null && (line.includes('"isCompactSummary":true') || line.includes('"subtype":"compact_boundary"'))) {
                why.reason = 'compact';
                return null;
            }
            if (!line.includes('"usage"') || !line.includes('"type":"assistant"') || line.includes('"isSidechain":true')) continue;
            const j = parse(line);
            const u = j?.message?.usage;
            if (!isObj(u)) continue;
            const cw = Number(u.cache_creation_input_tokens ?? 0) || 0;
            if (last === null) {
                const ctx = (Number(u.input_tokens ?? 0) || 0) + cw + (Number(u.cache_read_input_tokens ?? 0) || 0);
                const ts = j.timestamp !== undefined ? orch_time(j.timestamp) : 0;
                if (ctx <= 0 || ts <= 0) continue;
                last = { ts, ctx, model: String(j.message.model ?? '') };
            }
            if (cw > 0) { // the newest call that wrote cache tells which TTL is in use
                ttl = (Number(u.cache_creation?.ephemeral_1h_input_tokens ?? 0) || 0) > 0 ? 3600 : 300;
                break;
            }
        }
        return last === null ? null : { ...last, ttl: ttl ?? 300 };
    } catch {
        return null;
    }
}

/** Main-agent calls that wrote >= min tokens to the cache at once (a cold cache rewritten after an idle gap). */
export function orch_cold_rewrites(rows, prices = {}, min = 50000) {
    const res = { count: 0, tokens: 0, usd: 0 };
    for (const r of rows) {
        if ((r.agent ?? '') !== 'main' || r.u.cw5 + r.u.cw1h < min) continue;
        res.count++;
        res.tokens += r.u.cw5 + r.u.cw1h;
        res.usd += orch_cost(r.model, { cw5: r.u.cw5, cw1h: r.u.cw1h }, prices) ?? 0;
    }
    return res;
}

/** Average context (in + cache write + cache read) of main-agent calls; 0 when there are none. */
export function orch_avg_context(rows) {
    let sum = 0;
    let n = 0;
    for (const r of rows) {
        if ((r.agent ?? '') === 'main') {
            sum += r.u.in + r.u.cw5 + r.u.cw1h + r.u.cread;
            n++;
        }
    }
    return n ? Math.floor(sum / n) : 0;
}

/** Cold-cache numbers shared by stats and global. */
export function orch_cold_summary(rows, prices, totalUsd) {
    const c = orch_cold_rewrites(rows, prices);
    return { ...c, share: totalUsd > 0 ? Math.round(1000 * c.usd / totalUsd) / 10 : 0, avg_ctx: orch_avg_context(rows) };
}

export function orch_cold_line(c) {
    return orch_t('Studená cache: %d tahů přepsalo >=50k, $%.2f (%d %% útraty); průměrný kontext main %s',
        'Cold cache: %d turns rewrote >=50k, $%.2f (%d %% of spend); average main context %s',
        c.count, c.usd, Math.round(c.share), orch_fmt_tokens(c.avg_ctx));
}

/** Rows grouped by a key, summed and sorted by USD (then tokens) descending. Returns [[name, sum], ...]. */
export function orch_group_sum(rows, key, prices = {}) {
    const g = new Map();
    for (const r of rows) {
        const k = String(r[key]);
        if (!g.has(k)) g.set(k, []);
        g.get(k).push(r);
    }
    const tok = (s) => s.in + s.cw5 + s.cw1h + s.cread + s.out;
    return [...g].map(([k, list]) => [k, orch_usage_sum(list, prices)]).sort((a, b) => b[1].usd - a[1].usd || tok(b[1]) - tok(a[1]));
}
