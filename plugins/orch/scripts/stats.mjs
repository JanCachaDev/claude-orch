/**
 * Compact report for one project:
 *   tokens + estimated USD per agent and model, budget, orchestration runs, review stats,
 *   files written/cleaned by agents, storage, guard blocks, notifications.
 * Usage: node stats.mjs [--days=7] [--project=<dir>] [--json] [--session=<id>]
 *
 * USD is an API-price estimate (see ORCH_PRICES in common.mjs). On a Pro/Max subscription
 * you don't pay per token; treat it as a relative cost measure.
 */
import {
    orch_opts, has, optStr, orch_norm, orch_project_dir, orch_config, orch_lang_init, orch_t, fmt, orch_fmt_tokens,
    orch_fmt_bytes, orch_fmt_duration, orch_read_jsonl, orch_matches, orch_glob, orch_dir_size, orch_date, orch_time,
    orch_state_dir, basename, now, isObj, ORCH_PRICES_DATE, out, exit,
} from './common.mjs';
import {
    orch_usage_messages, orch_transcript_dir, orch_usage_sum, orch_group_sum, orch_cold_summary, orch_cold_line,
    orch_top_turns, orch_claude_home, orch_format_health,
} from './lib-usage.mjs';
import { orch_budget_status } from './lib-budget.mjs';
import { orch_run_history } from './lib-history.mjs';

const opts = orch_opts({ days: true, project: true, session: true });
const asJson = has(opts, 'json');
const lines = [];
const say = (s) => lines.push(s);
const cut = (s, n) => {
    const a = [...String(s)];
    return a.length <= n ? a.join('') : a.slice(0, n - 1).join('') + '…';
};
const pairsText = (entries) => entries.map(([k, v]) => `${k} (${v})`).join(', ');
const countDesc = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]);

const res = {
    days: 0, project: '', sessions: 0, agents: {}, models: {}, totals: null, top_turns: [], cold: null, avg_ctx: 0, budget: [],
    runs: [], history: {}, storage: {}, files: {}, cleanup: {}, guard: {}, notify: {}, warnings: [], prices_date: ORCH_PRICES_DATE,
};
const days = Math.max(1, parseInt(optStr(opts, 'days', '7'), 10) || 7);
const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir();
const since = now() - days * 86400;
const cfg = orch_config(project);
const state = `${project}/.claude/orch`;
orch_lang_init(project, optStr(opts, 'session'), cfg);

const uopts = { prompts: true };
const rows = orch_usage_messages(project, since, uopts);

say(orch_t(`orch stats — posledních ${days} dní — `, `orch stats — last ${days} days — `) + basename(project)
    + orch_t(` (USD = odhad podle API ceníku z ${ORCH_PRICES_DATE})`, ` (USD = estimate from the API price list of ${ORCH_PRICES_DATE})`));

const health = orch_format_health();
if (health) {
    res.warnings.push(health);
    say(`\n⚠ ${health}`);
}

// --- tokens ---
const row = (name, s) => fmt('%-26s %6d %8s %9s %9s %8s %8s', cut(name, 26), s.calls, orch_fmt_tokens(s.in), orch_fmt_tokens(s.cw5 + s.cw1h),
    orch_fmt_tokens(s.cread), orch_fmt_tokens(s.out), s.unpriced && s.usd === 0 ? '?' : fmt('%.2f', s.usd));
if (!rows.length) {
    say(orch_t('\nŽádné přepisy sezení', '\nNo session transcripts') + (orch_transcript_dir(project) ? '' : orch_t(' (adresář nenalezen)', ' (directory not found)')) + '.');
} else {
    res.sessions = new Set(rows.map((r) => r.session)).size;
    res.totals = orch_usage_sum(rows, cfg.prices);
    say(orch_t(`Sezení: ${res.sessions}`, `Sessions: ${res.sessions}`));
    for (const [key, title] of [['agent', orch_t('Podle agenta', 'By agent')], ['model', orch_t('Podle modelu', 'By model')]]) {
        const sums = orch_group_sum(rows, key, cfg.prices);
        res[key === 'agent' ? 'agents' : 'models'] = Object.fromEntries(sums);
        say('\n' + fmt('%-26s %6s %8s %9s %9s %8s %8s', title, 'calls', 'input', 'cache_wr', 'cache_rd', 'output', 'USD'));
        for (const [name, s] of sums) say(row(name, s));
        say(row(orch_t('CELKEM', 'TOTAL'), res.totals));
    }
    const unpriced = orch_group_sum(rows, 'model', cfg.prices).filter(([, s]) => s.unpriced > 0).map(([m]) => m);
    if (unpriced.length) {
        say(orch_t(`Bez ceny (doplň "prices" v .claude/orch.json): ${unpriced.join(', ')}`, `No price (add "prices" to .claude/orch.json): ${unpriced.join(', ')}`));
    }
    const cold = orch_cold_summary(rows, cfg.prices, res.totals.usd);
    res.cold = { count: cold.count, tokens: cold.tokens, usd: Math.round(cold.usd * 10000) / 10000, share: cold.share };
    res.avg_ctx = cold.avg_ctx;
    say('\n' + orch_cold_line(cold));
    const top = orch_top_turns(rows, cfg.prices, 5);
    res.top_turns = top;
    if (top.length) {
        say(orch_t('\nNejdražší tahy:', '\nMost expensive turns:'));
        for (const t of top) {
            say(fmt('  %7.2f USD %6d calls %8s  %s  %s', t.usd, t.calls, orch_fmt_duration(t.to - t.from), orch_date('m-d H:i', t.from), cut(t.prompt, 60)));
        }
    }
}

// --- budget ---
try {
    res.budget = orch_budget_status(project, orch_state_dir(project), cfg);
    say(orch_t('\nRozpočet:', '\nBudget:'));
    for (const l of res.budget) say('  ' + l);
} catch {
    // ignore
}

// --- runs ---
const runs = orch_read_jsonl(`${state}/runs.log`).filter((r) => r.event === 'end' && Number(r.epoch ?? 0) >= since);
res.runs = runs;
if (runs.length) {
    say(orch_t('\nBěhy orchestrace (', '\nOrchestration runs (') + runs.length + '):');
    say(fmt('  %-8s %-7s %-30s %-17s %6s %8s %7s  %s', orch_t('mód', 'mode'), orch_t('úroveň', 'level'), orch_t('úkol', 'task'), orch_t('verdikt', 'verdict'),
        orch_t('kola', 'rounds'), orch_t('čas', 'time'), 'USD', orch_t('modely', 'models')));
    for (const r of [...runs].reverse().slice(0, 10)) {
        const m = isObj(r.models) ? r.models : {};
        const ef = isObj(r.efforts) ? r.efforts : {};
        say(fmt('  %-8s %-7s %-30s %-17s %6d %8s %7.2f  %s', r.mode, r.level ?? '-', cut(String(r.task ?? ''), 30), r.verdict, r.rounds,
            orch_fmt_duration(Number(r.seconds) || 0), Number(r.usd) || 0,
            Object.entries(m).map(([a, v]) => `${a}:${v}` + (ef[a] ? `/${ef[a]}` : '')).join(' ') || '-'));
    }
    const approvedFirst = runs.filter((r) => r.verdict === 'APPROVED' && Number(r.rounds) <= 1).length;
    const avgRounds = runs.reduce((a, r) => a + (Number(r.rounds) || 0), 0) / runs.length;
    const avgUsd = runs.reduce((a, r) => a + (Number(r.usd) || 0), 0) / runs.length;
    say(fmt(orch_t('Review: schváleno na 1. pokus %d %%, průměrně %.1f kol, ~$%.2f za běh', 'Review: approved on the 1st try %d %%, %.1f rounds on average, ~$%.2f per run'),
        Math.round(100 * approvedFirst / runs.length), avgRounds, avgUsd));
    const cats = {};
    const skills = {};
    for (const r of runs) {
        for (const c of Array.isArray(r.categories) ? r.categories : []) cats[c] = (cats[c] ?? 0) + 1;
        for (const s of Array.isArray(r.skills) ? r.skills : []) skills[s] = (skills[s] ?? 0) + 1;
    }
    if (Object.keys(cats).length) say(orch_t('Nejčastější nálezy: ', 'Most common findings: ') + pairsText(countDesc(cats)));
    if (Object.keys(skills).length) say(orch_t('Použité skills: ', 'Skills used: ') + pairsText(countDesc(skills)));
}
res.history = orch_run_history(project);
if (Object.keys(res.history).length) {
    say(orch_t('Typický běh podle úrovně (60 dní): ', 'Typical run per level (60 days): ') + Object.entries(res.history)
        .map(([l, h]) => orch_t(`${l} ~$${h.usd.toFixed(2)}, ~${h.min} min, 2. kolo ${h.round2} % (${h.runs}×)`, `${l} ~$${h.usd.toFixed(2)}, ~${h.min} min, round 2 ${h.round2} % (${h.runs}×)`)).join('; '));
}

// --- files ---
const written = {};
let tmpWritten = 0;
for (const r of orch_read_jsonl(`${state}/files.log`)) {
    if (orch_time(r.ts) >= since) {
        const a = String(r.agent ?? 'main');
        written[a] = (written[a] ?? 0) + 1;
        tmpWritten += orch_matches(String(r.file ?? ''), cfg.patterns) ? 1 : 0;
    }
}
let moved = 0;
let movedBytes = 0;
let restored = 0;
for (const r of orch_read_jsonl(`${state}/cleanup.log`)) {
    if (orch_time(r.ts) < since) continue;
    restored += r.restored !== undefined ? 1 : 0;
    for (const m of Array.isArray(r.moved) ? r.moved : []) {
        moved++;
        movedBytes += Number(m.bytes ?? 0) || 0;
    }
}
const trashDirs = orch_glob(`${state}/trash/*`, true).length;
const writes = Object.values(written).reduce((a, b) => a + b, 0);
res.files = { writes, temporary: tmpWritten, by_agent: written };
res.cleanup = { moved, bytes: movedBytes, restored, trash_dirs: trashDirs };
say(orch_t('\nSoubory (Write): ', '\nFiles (Write): ') + writes + orch_t(` zápisů, dočasných ${tmpWritten}`, ` writes, ${tmpWritten} temporary`)
    + (writes ? ' — ' + countDesc(written).map(([k, v]) => `${k} ${v}`).join(', ') : ''));
say(fmt(orch_t('Úklid: %d souborů do koše (%s), obnoveno %d, košů na disku %d', 'Cleanup: %d files to trash (%s), %d restored, %d trash batches on disk'),
    moved, orch_fmt_bytes(movedBytes), restored, trashDirs));

// --- storage ---
const home = orch_claude_home();
const storage = {};
for (const [k, p] of [['orch', state], ['orch_trash', `${state}/trash`], ['worktrees', `${project}/.claude/worktrees`], ['prune_trash', `${home}/orch-trash`]]) {
    storage[k] = orch_dir_size(p).bytes;
}
storage.orch = Math.max(0, storage.orch - storage.orch_trash); // the trash is a subfolder of .claude/orch: report it separately
res.storage = storage;
say(orch_t('Úložiště: ', 'Storage: ') + '.claude/orch ' + orch_fmt_bytes(storage.orch) + orch_t(', koš ', ', trash ') + orch_fmt_bytes(storage.orch_trash)
    + ', worktrees ' + orch_fmt_bytes(storage.worktrees) + ', ~/.claude/orch-trash ' + orch_fmt_bytes(storage.prune_trash));

// --- guard / notify ---
const blocks = orch_read_jsonl(`${state}/guard.log`).filter((r) => orch_time(r.ts) >= since && r.command !== undefined);
const why = {};
for (const b of blocks) why[b.reason] = (why[b.reason] ?? 0) + 1;
res.guard = { blocked: blocks.length, by_reason: why };
if (blocks.length) say(orch_t('Pojistka zablokovala: ', 'Guard blocked: ') + blocks.length + ' — ' + pairsText(countDesc(why)));
const notes = orch_read_jsonl(`${state}/notify.log`).filter((r) => orch_time(r.ts) >= since);
const fail = notes.filter((r) => Object.values(isObj(r.results) ? r.results : {}).some((v) => v !== 'ok')).length;
res.notify = { sent: notes.length, failed: fail };
if (notes.length) {
    say(orch_t('Notifikace: ', 'Notifications: ') + notes.length + orch_t(' odesláno', ' sent')
        + (fail ? orch_t(`, ${fail} s chybou (viz .claude/orch/notify.log)`, `, ${fail} failed (see .claude/orch/notify.log)`) : ''));
}

if (asJson) {
    res.days = days;
    res.project = basename(project);
    out(JSON.stringify(res, null, 4) + '\n');
} else {
    out(lines.join('\n') + '\n');
}
exit(0);
