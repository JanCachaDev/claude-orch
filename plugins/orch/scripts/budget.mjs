/**
 * Budget alert / status.
 *   node budget.mjs                                   async Stop hook (hook JSON on stdin): alert when a limit is crossed
 *   node budget.mjs --project=<dir> --status          prints spend vs. limits, no alerts
 *   node budget.mjs --project=<dir> [--now=<epoch>]   one check without stdin (tests)
 * The Stop hook normally runs this check from notify.mjs (one process for both).
 */
import { orch_opts, has, optStr, orch_read_input, orch_norm, orch_project_dir, orch_config, orch_lang_init, orch_session_id, orch_state_dir, now, out, exit } from './common.mjs';
import { orch_budget_status, orch_budget_check } from './lib-budget.mjs';

const opts = orch_opts({ project: true, now: true, session: true });
try {
    const input = has(opts, 'project') ? {} : orch_read_input();
    const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir(input);
    const cfg = orch_config(project);
    orch_lang_init(project, orch_session_id(input) || optStr(opts, 'session'), cfg);
    const state = orch_state_dir(project);
    const ts = has(opts, 'now') ? parseInt(opts.now, 10) : now();
    if (has(opts, 'status')) {
        out(orch_budget_status(project, state, cfg, ts).join('\n') + '\n');
    } else {
        orch_budget_check(project, state, cfg, ts);
    }
} catch {
    // never break a session
}
exit(0);
