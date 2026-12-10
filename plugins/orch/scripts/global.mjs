/**
 * Machine-wide report across ALL projects and sessions:
 *   disk usage of ~/.claude (per top-level dir and per project transcripts, plus each project's .claude/orch),
 *   tokens + estimated USD per project, agent and model for the last N days.
 * Usage: node global.mjs [--days=7] [--top=12] [--json] [--session=<id>]
 * Reads only; changes nothing. USD uses built-in prices (per-project overrides are ignored).
 */
import {
    orch_opts, has, optStr, orch_lang_init, orch_project_dir, orch_t, fmt, orch_fmt_bytes, orch_fmt_tokens, orch_fmt_duration,
    orch_date, orch_glob, orch_dir_size, orch_norm, orch_each_line, scandir, is_dir, filesize, filemtime, basename, now, out, exit,
} from './common.mjs';
import {
    orch_claude_home, orch_usage_messages_dir, orch_usage_sum, orch_group_sum, orch_top_turns, orch_cold_summary, orch_cold_line,
    orch_format_health,
} from './lib-usage.mjs';

const opts = orch_opts({ days: true, top: true, session: true });
const days = Math.max(1, parseInt(optStr(opts, 'days', '7'), 10) || 7);
const top = Math.max(1, parseInt(optStr(opts, 'top', '12'), 10) || 12);
const since = now() - days * 86400;
const home = orch_claude_home();
orch_lang_init(orch_project_dir(), optStr(opts, 'session')); // machine-wide report: language of the current project

const tok = (s) => s.in + s.cw5 + s.cw1h + s.cread + s.out;
const chars = (s) => [...String(s)];
/** Keeps the tail (the project name). */
const cutStart = (s, n) => (chars(s).length <= n ? String(s) : '…' + chars(s).slice(-(n - 1)).join(''));
const cutEnd = (s, n) => (chars(s).length <= n ? String(s) : chars(s).slice(0, n - 1).join('') + '…');
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - chars(s).length));
function shortPath(p) {
    const h = orch_norm(process.env.USERPROFILE || process.env.HOME || '');
    return h !== '' && p.toLowerCase().startsWith(h.toLowerCase()) ? '~' + p.slice(h.length) : p;
}

/** Real project path from the "cwd" field of the newest transcript. */
function projectPath(sessions) {
    const sorted = [...sessions].sort((a, b) => filemtime(b) - filemtime(a));
    for (const f of sorted.slice(0, 3)) {
        let found = null;
        let i = 0;
        orch_each_line(f, 0, (line) => {
            if (++i > 50) return false;
            const m = line.includes('"cwd"') ? /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line) : null;
            if (m) {
                try {
                    found = orch_norm(JSON.parse(`"${m[1]}"`));
                } catch {
                    found = null;
                }
                return false;
            }
        });
        if (found) return found;
    }
    return null;
}

// --- disk: top-level dirs of ~/.claude ---
const disk = [];
let total = 0;
for (const name of scandir(home)) {
    const p = `${home}/${name}`;
    const s = is_dir(p) ? orch_dir_size(p) : { bytes: filesize(p), files: 1 };
    total += s.bytes;
    if (is_dir(p)) disk.push([name, s]);
}
disk.sort((a, b) => b[1].bytes - a[1].bytes);

// --- per project ---
const projects = [];
const allRows = [];
for (const dir of orch_glob(`${home}/projects/*`, true)) {
    const sessions = orch_glob(`${dir}/*.jsonl`);
    const last = sessions.reduce((m, f) => Math.max(m, filemtime(f)), 0);
    const p = projectPath(sessions) ?? basename(dir);
    const rows = orch_usage_messages_dir(dir, since, { prompts: true });
    for (const r of rows) {
        r.project = p;
        allRows.push(r);
    }
    projects.push([p, {
        slug: basename(dir), bytes: orch_dir_size(dir).bytes, sessions: sessions.length, last,
        orch_bytes: is_dir(`${p}/.claude/orch`) ? orch_dir_size(`${p}/.claude/orch`).bytes : 0, usage: orch_usage_sum(rows),
    }]);
}
projects.sort((a, b) => b[1].bytes - a[1].bytes);

const byAgent = orch_group_sum(allRows, 'agent');
const byModel = orch_group_sum(allRows, 'model');
const totals = orch_usage_sum(allRows);
const topTurns = orch_top_turns(allRows, {}, 5);
const cold = orch_cold_summary(allRows, {}, totals.usd);
const health = orch_format_health();

if (has(opts, 'json')) {
    out(JSON.stringify({
        top_turns: topTurns,
        cold: { count: cold.count, tokens: cold.tokens, usd: Math.round(cold.usd * 10000) / 10000, share: cold.share },
        avg_ctx: cold.avg_ctx, days, home, disk_total: total, disk: Object.fromEntries(disk),
        projects: Object.fromEntries(projects), agents: Object.fromEntries(byAgent), models: Object.fromEntries(byModel), totals,
        warnings: health ? [health] : [],
    }, null, 4) + '\n');
    exit(0);
}

const L = [];
L.push(`orch global — ${home} — ` + orch_t('celkem ', 'total ') + orch_fmt_bytes(total));
if (health) L.push(`\n⚠ ${health}`);
L.push('\nDisk (~/.claude)');
for (const [name, s] of disk.slice(0, 8)) {
    L.push(fmt(orch_t('  %-22s %10s %8d souborů', '  %-22s %10s %8d files'), `${name}/`, orch_fmt_bytes(s.bytes), s.files));
}

L.push(fmt(orch_t('\nProjekty (%d) — přepisy na disku, tokeny za %d dní', '\nProjects (%d) — transcripts on disk, tokens for %d days'), projects.length, days));
L.push(fmt('  %-34s %10s %7s %11s %9s %8s %9s', orch_t('projekt', 'project'), orch_t('přepisy', 'transcripts'), orch_t('sezení', 'sessions'),
    orch_t('naposledy', 'last used'), orch_t('tokeny', 'tokens'), 'USD', 'orch/'));
for (const [p, x] of projects.slice(0, top)) {
    const u = x.usage;
    L.push(fmt('  %s %9s %6d %11s %9s %8.2f %9s', pad(cutStart(shortPath(p), 34), 34), orch_fmt_bytes(x.bytes), x.sessions,
        x.last ? orch_date('Y-m-d', x.last) : '-', orch_fmt_tokens(tok(u)), u.usd, x.orch_bytes ? orch_fmt_bytes(x.orch_bytes) : '-'));
}
if (projects.length > top) L.push(orch_t('  … a ', '  … and ') + (projects.length - top) + orch_t(' dalších (--top=N)', ' more (--top=N)'));

if (allRows.length) {
    for (const [title, sums] of [[orch_t('Podle agenta', 'By agent'), byAgent], [orch_t('Podle modelu', 'By model'), byModel]]) {
        L.push('\n' + fmt('%-26s %6s %9s %8s %8s', title + orch_t(` (${days} dní)`, ` (${days} days)`), 'calls', orch_t('tokeny', 'tokens'), 'output', 'USD'));
        for (const [name, s] of sums.slice(0, 10)) {
            L.push(fmt('%-26s %6d %9s %8s %8.2f', cutEnd(name, 26), s.calls, orch_fmt_tokens(tok(s)), orch_fmt_tokens(s.out), s.usd));
        }
        L.push(fmt('%-26s %6d %9s %8s %8.2f', orch_t('CELKEM', 'TOTAL'), totals.calls, orch_fmt_tokens(tok(totals)), orch_fmt_tokens(totals.out), totals.usd));
    }
    L.push('\n' + orch_cold_line(cold));
    L.push(orch_t(`\nNejdražší tahy (${days} dní):`, `\nMost expensive turns (${days} days):`));
    for (const t of topTurns) {
        L.push(fmt('  %7.2f USD %6d calls %8s  %s  %s  %s', t.usd, t.calls, orch_fmt_duration(t.to - t.from), orch_date('m-d H:i', t.from),
            pad(cutStart(basename(t.project), 18), 18), cutEnd(t.prompt, 50)));
    }
} else {
    L.push(orch_t(`\nZa posledních ${days} dní žádné tokeny.`, `\nNo tokens in the last ${days} days.`));
}
L.push(orch_t('\nPřepisy starší než cleanupPeriodDays (settings.json, výchozí 30) maže Claude Code sám.',
    '\nClaude Code deletes transcripts older than cleanupPeriodDays (settings.json, default 30) by itself.'));
out(L.join('\n') + '\n');
exit(0);
