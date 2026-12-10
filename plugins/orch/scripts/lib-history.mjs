/**
 * Run history per level from .claude/orch/runs.log, for the cost estimate and the level advice the orchestration
 * skills show before a run. Only finished runs of the last 60 days that recorded their level count (newest 30 per level).
 */
import { orch_read_jsonl, now } from './common.mjs';

export const ORCH_LEVELS = ['simple', 'normal', 'hard'];

/**
 * {level: {runs, usd, min, round2}}: median USD and minutes per run, share (%) of runs that needed review round 2.
 * Levels with fewer than 2 runs are left out.
 */
export function orch_run_history(project, since = now() - 60 * 86400) {
    const by = {};
    for (const r of orch_read_jsonl(`${project}/.claude/orch/runs.log`)) {
        if (r.event !== 'end' || !ORCH_LEVELS.includes(r.level) || Number(r.epoch ?? 0) < since || r.verdict === 'ABORTED') continue;
        (by[r.level] ??= []).push(r);
    }
    const median = (xs) => {
        const s = [...xs].sort((a, b) => a - b);
        const m = Math.floor(s.length / 2);
        return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    };
    const res = {};
    for (const level of ORCH_LEVELS) {
        const runs = (by[level] ?? []).slice(-30);
        if (runs.length < 2) continue;
        res[level] = {
            runs: runs.length,
            usd: Math.round(100 * median(runs.map((r) => Number(r.usd) || 0))) / 100,
            min: Math.max(1, Math.round(median(runs.map((r) => Number(r.seconds) || 0)) / 60)),
            round2: Math.round(100 * runs.filter((r) => Number(r.rounds) >= 2).length / runs.length),
        };
    }
    return res;
}

/** `history={…}` token for config.mjs, or '' without history. */
export function orch_history_token(project) {
    const h = orch_run_history(project);
    return Object.keys(h).length ? 'history=' + JSON.stringify(h) : '';
}
