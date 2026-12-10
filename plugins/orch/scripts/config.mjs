/**
 * One-line view of the project config for the /orch:* skills (they read it instead of parsing orch.json themselves):
 *
 *   node config.mjs [--project=<dir>] [--git] [--session=<id>]
 *   → models={} efforts={} team={"planners":2,"workers":4,"reviewers":3} testCommand="npm test" lang="cs" [invalid-json:<err>] [git=clean|dirty|none head=<sha>] [history=…]
 *
 * Space-separated key=<compact JSON> tokens. `lang` is the language orch's messages use for this project/session ("cs" or "en":
 * the `lang` key of orch.json, or in "auto" mode the language detected from the prompts). `invalid-json:<err>` appears when
 * .claude/orch.json does not parse (defaults are then in effect). With --git the working tree state follows: clean, dirty or
 * none (not a repo). `history=` is the run history per level from runs.log (see lib-history.mjs), when there is any.
 * Never fails: exit code 0.
 */
import { orch_opts, has, optStr, orch_norm, orch_project_dir, orch_config, orch_lang_init, orch_config_error, orch_git, out, exit } from './common.mjs';
import { orch_history_token } from './lib-history.mjs';

const opts = orch_opts({ project: true, session: true });
const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir();
const tokens = [];
try {
    const cfg = orch_config(project);
    const test = typeof cfg.testCommand === 'string' && cfg.testCommand.trim() !== '' ? cfg.testCommand : null;
    tokens.push(
        'models=' + JSON.stringify(cfg.models),
        'efforts=' + JSON.stringify(cfg.efforts),
        'team=' + JSON.stringify(cfg.team),
        'testCommand=' + JSON.stringify(test),
        'lang=' + JSON.stringify(orch_lang_init(project, optStr(opts, 'session'), cfg)),
    );
    const e = orch_config_error(project);
    if (e !== null) tokens.push('invalid-json:' + e.replace(/ /g, '_'));
    if (has(opts, 'git')) {
        const [code, status] = orch_git(project, ['status', '--porcelain']);
        if (code !== 0) {
            tokens.push('git=none');
        } else {
            tokens.push('git=' + (status.length ? 'dirty' : 'clean'));
            const [hc, head] = orch_git(project, ['rev-parse', 'HEAD']);
            if (hc === 0 && head[0] && /^[0-9a-f]{7,64}$/.test(head[0])) tokens.push('head=' + head[0]);
        }
    }
    const h = orch_history_token(project);
    if (h !== '') tokens.push(h);
} catch {
    // never fail
}
out(tokens.join(' ') + '\n');
exit(0);
