/**
 * Budget: this project's estimated spend today / this week (Monday 00:00 local time) against the limits.
 * Limits in USD: "budget": {"day": 10, "week": 50} in .claude/orch.json, or plugin userConfig budget_day_usd /
 * budget_week_usd (orch.json wins). Unset = off.
 */
import {
    orch_option, orch_cost, orch_day_start, orch_week_start, orch_date, orch_t, orch_json_file, orch_write, orch_append_jsonl,
    basename, isNumeric, isObj, now, fmt,
} from './common.mjs';
import { orch_usage_buckets } from './lib-usage.mjs';
import { orch_notify_send } from './lib-notify.mjs';

function limitOf(v, option) {
    v ??= orch_option(option);
    return isNumeric(v) && Number(v) > 0 ? Number(v) : null;
}

/** {day, week} limits that are set (USD). */
export function orch_budget_limits(cfg) {
    const b = isObj(cfg.budget) ? cfg.budget : {};
    const res = {};
    const day = limitOf(b.day ?? null, 'budget_day_usd');
    const week = limitOf(b.week ?? null, 'budget_week_usd');
    if (day !== null) res.day = day;
    if (week !== null) res.week = week;
    return res;
}

/** Spend today and this week (incremental: usage-cache.json keeps per-transcript 15-minute buckets). */
export function orch_budget_spend(project, state, cfg, ts = now()) {
    const dayStart = orch_day_start(ts);
    const weekStart = orch_week_start(ts);
    const spend = { day: 0, week: 0 };
    for (const b of orch_usage_buckets(project, `${state}/usage-cache.json`, Math.min(dayStart, weekStart))) {
        const usd = orch_cost(b.model, b.u, cfg.prices) ?? 0;
        if (b.ts >= dayStart) spend.day += usd;
        if (b.ts >= weekStart) spend.week += usd;
    }
    return spend;
}

/** Status lines ("today 1.23 USD / limit 10.00"), always computed. */
export function orch_budget_status(project, state, cfg, ts = now()) {
    const limits = orch_budget_limits(cfg);
    const spend = orch_budget_spend(project, state, cfg, ts);
    const label = { day: orch_t('dnes', 'today'), week: orch_t('tento týden', 'this week') };
    return ['day', 'week'].map((k) => fmt('%-11s %8.2f USD%s', label[k], spend[k],
        limits[k] !== undefined ? fmt(' / limit %.2f', limits[k]) : orch_t(' (bez limitu)', ' (no limit)')));
}

/**
 * Async Stop check: when a limit is crossed, sends one Discord/WhatsApp message per period and leaves
 * budget-alert.txt, which turn-start shows on the next prompt. Throttled: transcripts are re-read at most every
 * `budget.checkSeconds` (default 300) seconds.
 */
export function orch_budget_check(project, state, cfg, ts = now()) {
    const limits = orch_budget_limits(cfg);
    if (!Object.keys(limits).length) return;
    const file = `${state}/budget.json`;
    const mem = orch_json_file(file) ?? {};
    const b = isObj(cfg.budget) ? cfg.budget : {};
    if (ts - Number(mem.checked ?? 0) < Number(b.checkSeconds ?? 300)) return;
    const spend = orch_budget_spend(project, state, cfg, ts);
    const period = { day: orch_date('Y-m-d', ts), week: orch_date('o-\\WW', ts) };
    const label = { day: orch_t('dnes', 'today'), week: orch_t('tento týden', 'this week') };
    mem.checked = ts;
    mem.alerted = isObj(mem.alerted) ? mem.alerted : {};
    const alerts = [];
    for (const [k, limit] of Object.entries(limits)) {
        if (spend[k] >= limit && mem.alerted[k] !== period[k]) {
            mem.alerted[k] = period[k];
            alerts.push(orch_t('%s %.2f USD z limitu %.2f USD', '%s %.2f USD of the %.2f USD limit', label[k], spend[k], limit));
        }
    }
    orch_write(file, JSON.stringify(mem));
    if (!alerts.length) return;
    const text = `💸 [${basename(project)}] ` + orch_t('orch: rozpočet překročen — ', 'orch: budget exceeded — ') + alerts.join('; ');
    orch_write(`${state}/budget-alert.txt`, text);
    if (cfg.notify) {
        const results = orch_notify_send(text);
        if (Object.keys(results).length) orch_append_jsonl(`${state}/notify.log`, { ts: orch_date('c'), event: 'budget', results });
    }
}
