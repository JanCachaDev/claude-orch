/**
 * Shared helpers for orch hook scripts. Plain Node.js (>= 18), no npm packages.
 * Every function fails soft: a hook must never break a session.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const IS_WIN = process.platform === 'win32';

export const ORCH_DEFAULTS = Object.freeze({
    // basename patterns (fnmatch, case-insensitive) that count as temporary
    patterns: ['tmp_*', 'temp_*', '*.tmp', 'scratch*', 'debug_*', '*.bak', '*.orig', 'test_output*'],
    // directories never touched by cleanup (relative to project root)
    protectedDirs: ['.git', '.claude', '.idea', 'vendor', 'node_modules'],
    // also sweep untracked git files matching patterns (catches files created via Bash, not Write)
    scanUntracked: true,
    // days to keep trash before it is purged
    trashDays: 7,
    // shell command run on Stop when the working tree changed; null = disabled
    testCommand: null,
    testTailLines: 30,
    // PreToolUse guard against destructive shell commands
    guard: { enabled: true, block: [], allow: [] },
    // notifications (Discord / WhatsApp credentials live in plugin userConfig, not here)
    notify: true,
    // USD limits for this project per day / ISO week; null = off (or plugin userConfig budget_*_usd)
    budget: { day: null, week: null },
    // USD per 1M tokens overrides: {"model-prefix": [input, output, cacheRead]}
    prices: {},
    // SessionStart hint pointing to the project's named sessions
    sessionHint: true,
    // warn on a prompt when the main session context is at least this many tokens (false = off)
    contextWarn: 150000,
    // also block the first prompt sent to a cold (cache expired) large session until /compact
    contextBlock: false,
    // IANA timezone for "today" / "this week" and log timestamps; the TZ env var wins
    timezone: null,
    // language of orch's own messages: "auto" (detected from your prompts, Czech or English) | "cs" | "en"
    lang: 'auto',
    // model / effort pins per agent and team caps, read by the /orch:* skills through config.mjs
    models: {},
    efforts: {},
    team: { planners: 2, workers: 4, reviewers: 3 },
});

/** Date of the built-in price list below (shown by /orch:stats so a stale table is noticed). */
export const ORCH_PRICES_DATE = '2026-11';
/**
 * USD per 1M tokens: [input, output, cache read]. Cache writes are billed at 1.25× (5 min) / 2× (1 h) input.
 * Matched by longest model-id prefix. Source: Anthropic API price list. Override via `prices` in orch.json.
 */
export const ORCH_PRICES = Object.freeze({
    'claude-fable-5-2': [8.0, 40.0, 0.20],
    'claude-mythos-5-2': [8.0, 40.0, 0.20],
    'claude-fable-5': [10.0, 50.0, 1.00],
    'claude-mythos-5': [10.0, 50.0, 1.00],
    'claude-opus-5-5': [4.0, 20.0, 0.20],
    'claude-opus-5': [5.0, 25.0, 0.50],
    'claude-opus-4': [5.0, 25.0, 0.50],
    'claude-sonnet-5-5': [2.0, 10.0, 0.10],
    'claude-sonnet-5': [2.0, 10.0, 0.20],
    'claude-sonnet-4': [3.0, 15.0, 0.30],
    'claude-haiku-5-5': [0.10, 0.50, 0.01],
    'claude-haiku-4': [1.0, 5.0, 0.10],
});

export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isStr = (v) => typeof v === 'string';
export const isNumeric = (v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
export const now = () => Math.floor(Date.now() / 1000);

// ------------------------------------------------------------------------------------------------ output / process

function writeAll(fd, s) {
    const buf = Buffer.from(String(s), 'utf8');
    let off = 0;
    for (let tries = 0; off < buf.length && tries < 1000; tries++) {
        try {
            off += fs.writeSync(fd, buf, off, buf.length - off);
        } catch (e) {
            if (e.code !== 'EAGAIN') return;
        }
    }
}
/** Synchronous stdout write (process.stdout can be async on pipes and lose data on process.exit). */
export const out = (s) => writeAll(1, s);
export const err = (s) => writeAll(2, s);
export const exit = (code = 0) => process.exit(code);

/**
 * Parses --key=value / --key value / --flag. `spec` maps names to true (takes a value) or false (flag).
 * Unknown --keys with =value are kept too; positional args land in `_`.
 */
export function orch_opts(spec = {}, argv = process.argv.slice(2)) {
    const o = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const m = /^--([A-Za-z0-9-]+)(?:=([\s\S]*))?$/.exec(a);
        if (!m) {
            o._.push(a);
            continue;
        }
        const k = m[1];
        if (m[2] !== undefined) o[k] = m[2];
        else if (spec[k] === true && i + 1 < argv.length && !argv[i + 1].startsWith('--')) o[k] = argv[++i];
        else o[k] = true;
    }
    return o;
}
export const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** Option value as a string ('' for a bare flag / missing). */
export const optStr = (o, k, def = '') => (has(o, k) && o[k] !== true ? String(o[k]) : def);

// ------------------------------------------------------------------------------------------------ formatting

/** printf-style formatting: %s %d %f %% with -, 0, width and .precision (the subset orch uses). */
export function fmt(format, ...args) {
    let i = 0;
    return String(format).replace(/%(-)?(0)?(\d+)?(?:\.(\d+))?([sdf%])/g, (all, left, zero, width, prec, type) => {
        if (type === '%') return '%';
        const v = args[i++];
        let s;
        if (type === 'd') {
            const n = Number(v);
            s = String(Number.isFinite(n) ? Math.trunc(n) : 0);
        } else if (type === 'f') {
            const n = Number(v);
            s = (Number.isFinite(n) ? n : 0).toFixed(prec === undefined ? 6 : Number(prec));
        } else {
            s = v === null || v === undefined ? '' : String(v);
            if (prec !== undefined) s = s.slice(0, Number(prec));
        }
        const w = width ? Number(width) : 0;
        if ([...s].length < w) {
            const padLen = w - [...s].length;
            if (left) s = s + ' '.repeat(padLen);
            else if (zero && type !== 's') {
                const neg = s.startsWith('-');
                s = (neg ? '-' : '') + '0'.repeat(padLen) + (neg ? s.slice(1) : s);
            } else s = ' '.repeat(padLen) + s;
        }
        return s;
    });
}

/** UTF-8-safe cut to at most `bytes` bytes (never splits a character); suffix appended only when something was cut. */
export function orch_cut(s, bytes, suffix = '') {
    s = String(s);
    const buf = Buffer.from(s, 'utf8');
    if (buf.length <= bytes) return s;
    let n = Math.max(0, bytes);
    while (n > 0 && (buf[n] & 0xc0) === 0x80) n--;
    return buf.subarray(0, n).toString('utf8') + suffix;
}

export function orch_fmt_tokens(n) {
    n = Number(n) || 0;
    return n >= 1_000_000 ? fmt('%.1fM', n / 1e6) : n >= 1000 ? fmt('%.1fk', n / 1e3) : String(Math.trunc(n));
}

export function orch_fmt_bytes(b) {
    b = Number(b) || 0;
    for (const [u, n] of [['GB', 2 ** 30], ['MB', 2 ** 20], ['kB', 2 ** 10]]) {
        if (b >= n) return fmt('%.1f %s', b / n, u);
    }
    return `${b} B`;
}

export function orch_fmt_duration(s) {
    s = Math.trunc(Number(s) || 0);
    return s >= 3600 ? fmt('%dh %02dm', Math.floor(s / 3600), Math.floor((s % 3600) / 60))
        : s >= 60 ? fmt('%dm %02ds', Math.floor(s / 60), s % 60) : `${s}s`;
}

/** PHP rawurlencode (RFC 3986: also encodes !'()*). */
export const rawurlencode = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
export const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');

// ------------------------------------------------------------------------------------------------ dates (local time)

const pad2 = (n) => String(n).padStart(2, '0');

/** ISO-8601 week-numbering year and week of a local date. */
function isoWeek(d) {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const dow = (t.getDay() + 6) % 7; // Monday = 0
    t.setDate(t.getDate() - dow + 3); // Thursday of this week
    const year = t.getFullYear();
    const first = new Date(year, 0, 4);
    const week = 1 + Math.round(((t - first) / 86400000 - 3 + ((first.getDay() + 6) % 7)) / 7);
    return [year, week];
}

/** PHP date() subset: Y y m n d j H G i s N W o U c P, backslash escapes. ts in seconds (default now). */
export function orch_date(format, ts = now()) {
    const d = new Date(ts * 1000);
    const offMin = -d.getTimezoneOffset();
    const P = (offMin >= 0 ? '+' : '-') + pad2(Math.floor(Math.abs(offMin) / 60)) + ':' + pad2(Math.abs(offMin) % 60);
    let res = '';
    for (let i = 0; i < format.length; i++) {
        const c = format[i];
        switch (c) {
            case '\\': res += format[++i] ?? ''; break;
            case 'Y': res += d.getFullYear(); break;
            case 'y': res += pad2(d.getFullYear() % 100); break;
            case 'm': res += pad2(d.getMonth() + 1); break;
            case 'n': res += d.getMonth() + 1; break;
            case 'd': res += pad2(d.getDate()); break;
            case 'j': res += d.getDate(); break;
            case 'H': res += pad2(d.getHours()); break;
            case 'G': res += d.getHours(); break;
            case 'i': res += pad2(d.getMinutes()); break;
            case 's': res += pad2(d.getSeconds()); break;
            case 'N': res += ((d.getDay() + 6) % 7) + 1; break;
            case 'W': res += pad2(isoWeek(d)[1]); break;
            case 'o': res += isoWeek(d)[0]; break;
            case 'U': res += ts; break;
            case 'P': res += P; break;
            case 'c': res += orch_date('Y-m-d\\TH:i:s', ts) + P; break;
            default: res += c;
        }
    }
    return res;
}

/** Seconds of an ISO / RFC timestamp, 0 when it does not parse (like (int)strtotime()). */
export function orch_time(s) {
    if (s === null || s === undefined || s === '') return 0;
    const t = Date.parse(String(s));
    return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}

/** Local midnight of the day of ts. */
export function orch_day_start(ts = now()) {
    const d = new Date(ts * 1000);
    return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000);
}

/** Local Monday 00:00 of the ISO week of ts. */
export function orch_week_start(ts = now()) {
    const d = new Date(ts * 1000);
    const dow = (d.getDay() + 6) % 7;
    return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow).getTime() / 1000);
}

function validTz(tz) {
    try {
        new Intl.DateTimeFormat('en', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/**
 * Timezone for "today" / "this week" and log timestamps. Node already follows the TZ env var and the OS zone;
 * the `timezone` config key applies only when TZ is not set. Returns the zone in use.
 */
export function orch_tz(configured = null) {
    if (!process.env.TZ && isStr(configured) && configured !== '' && validTz(configured)) {
        process.env.TZ = configured;
    }
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
        return 'UTC';
    }
}

// ------------------------------------------------------------------------------------------------ prices

export function orch_price(model, overrides = {}) {
    const table = { ...ORCH_PRICES, ...(isObj(overrides) ? overrides : {}) };
    let best = null;
    let bestLen = 0;
    for (const [prefix, p] of Object.entries(table)) {
        if (String(model).startsWith(prefix) && prefix.length > bestLen && Array.isArray(p)) {
            best = p.map(Number);
            bestLen = prefix.length;
        }
    }
    return best;
}

/** Usage row (in, cw5, cw1h, cread, out) → USD, or null when the model has no price. */
export function orch_cost(model, u, overrides = {}) {
    const p = orch_price(model, overrides);
    if (p === null) return null;
    const [inp, outp, read] = p;
    return ((u.in ?? 0) * inp + (u.cw5 ?? 0) * inp * 1.25 + (u.cw1h ?? 0) * inp * 2.0 + (u.cread ?? 0) * read + (u.out ?? 0) * outp) / 1_000_000;
}

// ------------------------------------------------------------------------------------------------ files

export function orch_read(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
}
export function orch_write(file, data, append = false) {
    try {
        (append ? fs.appendFileSync : fs.writeFileSync)(file, data);
        return true;
    } catch {
        return false;
    }
}
export function orch_json_file(file) {
    const raw = orch_read(file);
    if (raw === null) return null;
    try {
        return JSON.parse(orch_strip_bom(raw));
    } catch {
        return null;
    }
}
export function orch_stat(p) {
    try {
        return fs.statSync(p);
    } catch {
        return null;
    }
}
export const is_file = (p) => !!orch_stat(p)?.isFile();
export const is_dir = (p) => !!orch_stat(p)?.isDirectory();
export const file_exists = (p) => orch_stat(p) !== null;
export const filesize = (p) => orch_stat(p)?.size ?? 0;
export const filemtime = (p) => Math.floor((orch_stat(p)?.mtimeMs ?? 0) / 1000);
export function mkdirp(dir) {
    try {
        fs.mkdirSync(dir, { recursive: true });
        return true;
    } catch {
        return false;
    }
}
export function unlink(p) {
    try {
        fs.unlinkSync(p);
        return true;
    } catch {
        return false;
    }
}
export function rename(a, b) {
    try {
        fs.renameSync(a, b);
        return true;
    } catch {
        return false;
    }
}
export function rmdir(p) {
    try {
        fs.rmdirSync(p);
        return true;
    } catch {
        return false;
    }
}
export function rmtree(p) {
    try {
        fs.rmSync(p, { recursive: true, force: true });
    } catch {
        // ignore
    }
}
export function touch(p, ts = now()) {
    try {
        if (!file_exists(p)) fs.writeFileSync(p, '');
        fs.utimesSync(p, ts, ts);
        return true;
    } catch {
        return false;
    }
}
export function scandir(dir) {
    try {
        return fs.readdirSync(dir).sort();
    } catch {
        return [];
    }
}
export const basename = (p, ext = '') => {
    const b = path.posix.basename(orch_norm(p));
    return ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b;
};
export const dirname = (p) => path.posix.dirname(orch_norm(p));
export function realpath(p) {
    try {
        return fs.realpathSync.native(p);
    } catch {
        return null;
    }
}
export function tempFile(prefix) {
    return path.join(os.tmpdir(), `${prefix}${process.pid}-${randomHex(4)}`);
}

/** fnmatch-style pattern (* ? [..]) → RegExp; `dots` = false keeps * from matching a leading dot (like glob()). */
function patternRe(p, caseFold = false) {
    let re = '';
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '*') re += '[^/]*';
        else if (c === '?') re += '[^/]';
        else if (c === '[') {
            const j = p.indexOf(']', i + 1);
            if (j < 0) re += '\\[';
            else {
                let cls = p.slice(i + 1, j);
                if (cls.startsWith('!')) cls = '^' + cls.slice(1);
                re += '[' + cls.replace(/\\/g, '\\\\') + ']';
                i = j;
            }
        } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
    }
    return new RegExp('^' + re + '$', caseFold ? 'i' : '');
}

export function orch_fnmatch(pattern, name, caseFold = true) {
    try {
        return patternRe(String(pattern), caseFold).test(name);
    } catch {
        return false;
    }
}

/**
 * Minimal glob(): wildcards (* ? [..]) inside path segments, no **. Like PHP glob(): sorted, `*` never matches a
 * leading dot. onlyDir = GLOB_ONLYDIR.
 */
export function orch_glob(pattern, onlyDir = false) {
    const parts = orch_norm(pattern).split('/');
    let i = 0;
    while (i < parts.length && !/[*?[]/.test(parts[i])) i++;
    let bases = [parts.slice(0, i).join('/') || (pattern.startsWith('/') ? '/' : '.')];
    if (i === parts.length) {
        const st = orch_stat(bases[0]);
        return st && (!onlyDir || st.isDirectory()) ? [bases[0]] : [];
    }
    for (; i < parts.length; i++) {
        const seg = parts[i];
        const last = i === parts.length - 1;
        const next = [];
        if (!/[*?[]/.test(seg)) {
            for (const b of bases) next.push(`${b}/${seg}`);
        } else {
            const re = patternRe(seg);
            for (const b of bases) {
                for (const name of scandir(b)) {
                    if (name.startsWith('.') && !seg.startsWith('.')) continue;
                    if (re.test(name)) next.push(`${b}/${name}`);
                }
            }
        }
        bases = next.filter((p) => {
            const st = orch_stat(p);
            if (!st) return false;
            return last ? (!onlyDir || st.isDirectory()) : st.isDirectory();
        });
    }
    return bases.sort();
}

/** Recursive size in bytes and file count; never throws. */
export function orch_dir_size(dir) {
    let bytes = 0;
    let files = 0;
    const walk = (d) => {
        let entries;
        try {
            entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            const p = `${d}/${e.name}`;
            if (e.isDirectory()) walk(p);
            else if (e.isFile()) {
                bytes += orch_stat(p)?.size ?? 0;
                files++;
            }
        }
    };
    if (is_dir(dir)) walk(dir);
    return { bytes, files };
}

/** Newest mtime (seconds) of a directory tree. */
export function orch_newest(dir) {
    let t = filemtime(dir);
    const walk = (d) => {
        let entries;
        try {
            entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            const p = `${d}/${e.name}`;
            t = Math.max(t, filemtime(p));
            if (e.isDirectory()) walk(p);
        }
    };
    walk(dir);
    return t;
}

/**
 * Reads a file line by line from byte `start`, synchronously, in 1 MB chunks.
 * cb(text, bytes, complete) — text without "\n", bytes = length incl. "\n", complete = ended with "\n".
 * Returning false from cb stops. Returns the byte position after the last line given to cb.
 */
export function orch_each_line(file, start, cb) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
    } catch {
        return start;
    }
    let pos = start;
    try {
        const chunk = Buffer.alloc(1 << 20);
        let carry = Buffer.alloc(0);
        let readPos = start;
        for (;;) {
            const n = fs.readSync(fd, chunk, 0, chunk.length, readPos);
            if (n <= 0) break;
            readPos += n;
            let buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
            let from = 0;
            let nl;
            while ((nl = buf.indexOf(10, from)) !== -1) {
                const len = nl - from + 1;
                const text = buf.toString('utf8', from, nl);
                pos += len;
                if (cb(text, len, true) === false) return pos;
                from = nl + 1;
            }
            carry = Buffer.from(buf.subarray(from));
        }
        if (carry.length) {
            if (cb(carry.toString('utf8'), carry.length, false) !== false) pos += carry.length;
        }
    } catch {
        // ignore
    } finally {
        try {
            fs.closeSync(fd);
        } catch {
            // ignore
        }
    }
    return pos;
}

/** Last `bytes` bytes of a file as a Buffer (whole file when smaller). */
export function orch_tail(file, bytes) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, bytes);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        return { buf, size, partial: size > bytes };
    } catch {
        return null;
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // ignore
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------ plugin / project

/** Plugin userConfig value (exported to hooks as CLAUDE_PLUGIN_OPTION_<KEY>). */
export function orch_option(key, def = null) {
    const v = process.env['CLAUDE_PLUGIN_OPTION_' + key.toUpperCase()];
    return v === undefined || v === '' ? def : v;
}

/** Hook JSON from stdin ({} when stdin is a terminal, empty or not JSON). */
export function orch_read_input() {
    if (process.stdin.isTTY) return {};
    try {
        const data = JSON.parse(fs.readFileSync(0, 'utf8'));
        return isObj(data) ? data : {};
    } catch {
        return {};
    }
}

export function orch_norm(p) {
    const s = String(p ?? '').replace(/\\/g, '/');
    return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

export function orch_project_dir(input = {}) {
    return orch_norm(process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
}

export function orch_state_dir(project) {
    const dir = `${project}/.claude/orch`;
    if (!is_dir(dir)) mkdirp(dir);
    if (!is_file(`${dir}/.gitignore`)) orch_write(`${dir}/.gitignore`, '*\n');
    return dir;
}

export function orch_strip_bom(s) {
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

const clone = (v) => JSON.parse(JSON.stringify(v));

export function orch_config(project) {
    const cfg = clone(ORCH_DEFAULTS);
    const user = orch_json_file(`${project}/.claude/orch.json`);
    if (isObj(user)) {
        Object.assign(cfg, user);
        cfg.guard = { ...ORCH_DEFAULTS.guard, ...(isObj(user.guard) ? user.guard : {}) };
        for (const k of ['models', 'efforts', 'team']) { // a wrong type must not break the skills that read these
            cfg[k] = isObj(user[k]) ? { ...ORCH_DEFAULTS[k], ...user[k] } : clone(ORCH_DEFAULTS[k]);
        }
        if (!isObj(cfg.prices)) cfg.prices = {};
    }
    orch_tz(isStr(cfg.timezone) ? cfg.timezone : null);
    return cfg;
}

/** Why .claude/orch.json is ignored ("Unexpected token …", "not a JSON object"), or null when it is absent or fine. */
export function orch_config_error(project) {
    const raw = orch_read(`${project}/.claude/orch.json`);
    if (raw === null) return null;
    try {
        return isObj(JSON.parse(orch_strip_bom(raw))) ? null : 'not a JSON object';
    } catch (e) {
        return String(e.message || 'Syntax error').split('\n')[0];
    }
}

/** Claude Code's project folder name for a path: every non-alphanumeric character becomes '-'. */
export function orch_slug(p) {
    return String(p).replace(/[^A-Za-z0-9]/gu, '-');
}

/** On Windows cmd.exe reads `/` in `vendor/bin/phpunit` as a switch: turn the first word's slashes into backslashes. */
export function orch_win_command(cmd, windows = IS_WIN) {
    const m = /^(\s*)((?:\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)+)(?=\s|$)/.exec(cmd);
    if (windows && m) return m[1] + m[2].replace(/\//g, '\\') + cmd.slice(m[0].length);
    return cmd;
}

/** Keeps the last ~keep bytes (from a line start) of a log once it grows past max. Returns true when it trimmed. */
export function orch_cap_log(file, max = 1048576, keep = 524288) {
    const size = filesize(file);
    if (size <= max) return false;
    const t = orch_tail(file, keep);
    if (!t) return false;
    const nl = t.buf.indexOf(10);
    const rest = nl === -1 ? Buffer.alloc(0) : t.buf.subarray(nl + 1); // drop the partial first line
    try {
        fs.writeFileSync(file, rest);
        return true;
    } catch {
        return false;
    }
}

/** Absolute or relative path -> path relative to project, or null when outside the project. */
export function orch_relative(p, project) {
    p = orch_norm(p);
    if (!/^([a-zA-Z]:)?\//.test(p)) p = `${project}/${p}`;
    const prefix = project + '/';
    if (p.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
    const rel = p.slice(prefix.length);
    return rel === '' || `/${rel}/`.includes('/../') ? null : rel;
}

export function orch_append_jsonl(file, row) {
    orch_write(file, JSON.stringify(row) + '\n', true);
}

export function orch_read_jsonl(file) {
    const raw = orch_read(file);
    if (raw === null) return [];
    const rows = [];
    for (const line of raw.split('\n')) {
        if (line.trim() === '') continue;
        try {
            const r = JSON.parse(line);
            if (r !== null && typeof r === 'object') rows.push(r);
        } catch {
            // skip garbage
        }
    }
    return rows;
}

/**
 * Runs a program without a shell (argv array, no quoting problems on Windows, no console window).
 * @returns {[number, string]} [exit code (127 = could not start), stdout + stderr]
 */
export function orch_run(cmd, args, { cwd, env, input, timeout } = {}) {
    try {
        const r = spawnSync(cmd, args, {
            cwd, input, timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024,
            env: env ? { ...process.env, ...env } : process.env,
            stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        });
        if (r.error && r.status === null) return [r.error.code === 'ENOENT' ? 127 : 1, String(r.stdout ?? '') + String(r.stderr ?? '')];
        return [r.status ?? 1, String(r.stdout ?? '') + String(r.stderr ?? '')];
    } catch {
        return [127, ''];
    }
}

/** git in the project; stderr is appended to stdout. args: array, or a string split on whitespace. */
export function orch_git_raw(project, args, env = null) {
    const argv = Array.isArray(args) ? args.map(String) : String(args).trim().split(/\s+/).filter(Boolean);
    return orch_run('git', ['-C', project, ...argv], { env: env || undefined });
}

/** Runs git in the project; returns [exitCode, outputLines]. */
export function orch_git(project, args) {
    const [code, o] = orch_git_raw(project, args);
    return [code, o === '' ? [] : o.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')];
}

export function orch_is_git(project) {
    return orch_git(project, 'rev-parse --is-inside-work-tree')[0] === 0;
}

export function orch_matches(rel, patterns) {
    const base = basename(rel);
    return (Array.isArray(patterns) ? patterns : []).some((p) => orch_fnmatch(String(p), base, true));
}

export function orch_is_protected(rel, dirs) {
    const r = rel.toLowerCase();
    for (let d of Array.isArray(dirs) ? dirs : []) {
        d = orch_norm(String(d)).replace(/^\/+|\/+$/g, '').toLowerCase();
        if (d !== '' && (r === d || r.startsWith(`${d}/`))) return true;
    }
    return false;
}

export function orch_session_id(input) {
    return String(input?.session_id ?? '').replace(/[^A-Za-z0-9_-]/g, '');
}

/** "Status" paths from `git status --porcelain -z` (a rename/copy entry's extra original-name field is skipped). */
export function orch_status_paths(status) {
    const paths = [];
    const fields = status.replace(/\0+$/, '').split('\0');
    for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        if (f.length < 4) continue;
        paths.push(f.slice(3));
        if (/[RC]/.test(f.slice(0, 2))) i++;
    }
    return paths;
}

// ------------------------------------------------------------------------------------------------ curl

/** Quote a value for a curl config file ("..." with \" and \\ escapes). */
export function orch_curl_quote(v) {
    return '"' + String(v).replace(/[\\"\n\r\t]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' })[c]) + '"';
}

/**
 * Runs curl with options passed via stdin (`--config -`) so secrets never appear in the process list.
 * options: list of [option, value|null]. Returns [exit code, output].
 */
export function orch_curl(options, timeout = 8) {
    let cfg = `silent\nshow-error\nmax-time = ${timeout}\n`;
    for (const [opt, val] of options) cfg += val === null ? `${opt}\n` : `${opt} = ${orch_curl_quote(val)}\n`;
    const outbox = process.env.ORCH_NOTIFY_OUTBOX; // test mode: write config instead of sending
    if (outbox) {
        orch_write(outbox, cfg + '---\n', true);
        return [0, ''];
    }
    const [code, o] = orch_run('curl', ['--config', '-'], { input: cfg, timeout: (timeout + 5) * 1000 });
    return code === 127 ? [127, 'curl not found'] : [code, o];
}

// ------------------------------------------------------------------------------------------------ language
// Language of orch's own messages (Czech / English). `lang` in .claude/orch.json: "auto" (default) | "cs" | "en".
// Auto: turn-start detects the language of each prompt and keeps it per session in
// .claude/orch/sessions/<session>.lang; scripts without a prompt use their session's marker, else the newest marker
// in the project, else Czech.

const CS_WORDS = new Set(('je jsou jsem jsi jsme jste byl byla bylo bude budou se si na že aby jak jako ale nebo tak tohle tomhle tady tam teď ted '
    + 'není nejde nemám mám máš má mají můžeš muzes můžu můžeme můžete které která který když protože protoze jestli taky také ještě jeste jen pak bez '
    + 'podle prosím prosim ahoj díky diky dík udělej udelej udělat udelat koukni chci chceš chtěl nějak nejak nějaký nejaky oprav přidej pridej zkus '
    + 'ukaž ukaz smaž smaz spusť spust vytvoř vytvor napiš napis změň zmen uprav zkontroluj projdi soubor soubory kód proč proc kde kdy co ano ne jo '
    + 'tento tato toto tuto této těch všechny vsechny mě nám vás nás už uz hlavně hlavne trochu hodně hodne pořád porad').split(' '));
const EN_WORDS = new Set(('the is are and of in it this that with for you your please can could should would what how why when where which who not be been '
    + 'have has had there here just need want from if but then into also will does did was were let make look using use add show about all any some '
    + 'new only more our their these those they them its than too very because after before each other same work works get give take instead '
    + 'still now out over yes thanks thank hello hi').split(' '));

/**
 * "cs", "en" or null (too short / mixed → the caller keeps the previous language). Czech letters and a few dozen
 * common words per language. Code blocks, inline code and URLs are ignored.
 */
export function orch_detect_lang(text) {
    let t = orch_cut(String(text ?? ''), 4000);
    t = t.replace(/```[\s\S]*?```/gu, ' ').replace(/`[^`\n]*`/gu, ' ').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, ' ');
    t = t.toLowerCase();
    let score = 3 * (t.match(/[ěščřžťďňů]/gu)?.length ?? 0) + (t.match(/[áíéýú]/gu)?.length ?? 0);
    let en = 0;
    for (const w of t.match(/\p{L}+/gu) ?? []) {
        if (CS_WORDS.has(w)) score += 2;
        if (EN_WORDS.has(w)) en += 2;
    }
    if (score >= 2 && score > en) return 'cs';
    return en >= 4 && en > score ? 'en' : null;
}

/** Language marker of a session ("cs" / "en"), else the newest marker in the project, else null. Never creates anything. */
export function orch_lang_marker(project, session = '') {
    const dir = `${project}/.claude/orch/sessions`;
    const read = (f) => {
        const v = (orch_read(f) ?? '').trim();
        return v === 'cs' || v === 'en' ? v : null;
    };
    session = String(session).replace(/[^A-Za-z0-9_-]/g, '');
    if (session !== '') {
        const v = read(`${dir}/${session}.lang`);
        if (v !== null) return v;
    }
    let best = null;
    let bestTime = -1;
    for (const name of scandir(dir)) {
        if (!name.endsWith('.lang')) continue;
        const st = orch_stat(`${dir}/${name}`);
        const t = st ? st.mtimeMs : -1;
        if (t > bestTime) {
            const v = read(`${dir}/${name}`);
            if (v !== null) {
                best = v;
                bestTime = t;
            }
        }
    }
    return best;
}

/** Language for this project and session: forced by `lang`, else the session / newest marker, else "cs". Fails soft. */
export function orch_lang_resolve(project, session = '', cfg = null) {
    try {
        const l = (cfg ?? orch_config(project)).lang;
        const forced = isStr(l) && l ? l.trim().toLowerCase() : 'auto';
        if (forced === 'cs' || forced === 'en') return forced;
        return orch_lang_marker(project, session !== '' ? session : (process.env.CLAUDE_SESSION_ID ?? '')) ?? 'cs';
    } catch {
        return 'cs';
    }
}

let curLang = null;
/** Current message language; with `set` it is changed first. Not set yet → resolved for the current project. */
export function orch_lang(set = null) {
    if (set !== null) return (curLang = set === 'en' ? 'en' : 'cs');
    return (curLang ??= orch_lang_resolve(orch_project_dir()));
}

/** Resolves the language for this project / session and makes it the current one; call once per script. */
export function orch_lang_init(project, session = '', cfg = null) {
    return orch_lang(orch_lang_resolve(project, session, cfg));
}

/** A user-visible message in the current language; with args both texts are printf formats. */
export function orch_t(cs, en, ...args) {
    const s = orch_lang() === 'en' ? en : cs;
    return args.length ? fmt(s, ...args) : s;
}

orch_tz(); // timezone from the environment right away; orch_config() refines it with the `timezone` key
