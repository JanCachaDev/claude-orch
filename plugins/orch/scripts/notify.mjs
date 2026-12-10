/**
 * Sends notifications to Discord and/or WhatsApp. Runs as an async hook, never blocks Claude.
 *
 *   --event=stop          Stop hook: sends a finished /orch:* run (notify-pending.json),
 *                         otherwise "done" when the turn took >= notify_min_seconds; then the budget check
 *                         (one process for both)
 *   --event=notification  Notification hook: Claude waits for you (permission, question)
 *   --event=test          sends a test message right away (--project=<dir>: prints the result)
 *
 * Credentials come from plugin userConfig (env CLAUDE_PLUGIN_OPTION_*), stored by Claude Code
 * in the OS credential store, never in the project:
 *   discord_webhook_url
 *   whatsapp_provider  callmebot (default) | twilio
 *   whatsapp_phone     +420…  (recipient)
 *   whatsapp_apikey    CallMeBot apikey, or Twilio "ACCOUNT_SID:AUTH_TOKEN"
 *   whatsapp_from      Twilio sender, e.g. +14155238886
 *   notify_min_seconds default 60
 * Disable per project with {"notify": false} in .claude/orch.json.
 */
import {
    orch_opts, has, optStr, orch_read_input, orch_norm, orch_project_dir, orch_config, orch_session_id, orch_lang_init,
    orch_state_dir, orch_t, orch_json_file, orch_read, unlink, is_file, orch_option, orch_cut, orch_fmt_duration,
    orch_append_jsonl, orch_date, basename, now, isObj, out, exit,
} from './common.mjs';
import { orch_notify_send } from './lib-notify.mjs';
import { orch_budget_check } from './lib-budget.mjs';

const opts = orch_opts({ event: true, project: true });
const event = optStr(opts, 'event', 'stop');

try {
    const input = event === 'test' && has(opts, 'project') ? {} : orch_read_input();
    const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir(input);
    const cfg = orch_config(project);
    const session = orch_session_id(input);
    orch_lang_init(project, session, cfg);
    const state = orch_state_dir(project);
    const name = basename(project);
    let text = null;

    if (cfg.notify) {
        if (event === 'notification') {
            const msg = String(input.message ?? orch_t('Claude čeká na tebe', 'Claude is waiting for you')).trim();
            text = `⏸ [${name}] ${msg}`;
        } else if (event === 'test') {
            text = `🔔 [${name}] ` + orch_t('orch: testovací notifikace funguje.', 'orch: test notification works.');
        } else { // stop
            const pendingFile = `${state}/notify-pending.json`;
            const pending = orch_json_file(pendingFile);
            if (isObj(pending) && ((pending.session ?? '') === '' || pending.session === session)) {
                unlink(pendingFile);
                text = String(pending.text ?? '');
            } else {
                const turnFile = `${state}/sessions/${session}.turn`;
                const min = parseInt(orch_option('notify_min_seconds', '60'), 10) || 0;
                if (session !== '' && is_file(turnFile)) {
                    const elapsed = now() - (parseInt(orch_read(turnFile) ?? '0', 10) || 0);
                    if (elapsed >= min) {
                        unlink(turnFile); // one notification per turn
                        const last = orch_cut(String(input.last_assistant_message ?? '').replace(/\s+/g, ' ').trim(), 300, '…');
                        text = `✅ [${name}] ` + orch_t('Claude dokončil (', 'Claude finished (') + orch_fmt_duration(elapsed) + ')' + (last !== '' ? `\n${last}` : '');
                    }
                }
            }
        }
    }

    if (text !== null) {
        const results = orch_notify_send(text);
        if (Object.keys(results).length) orch_append_jsonl(`${state}/notify.log`, { ts: orch_date('c'), event, results });
        if (event === 'test' && has(opts, 'project')) {
            out(Object.keys(results).length ? JSON.stringify(results) + '\n'
                : orch_t('Žádný kanál není nastavený (discord_webhook_url / whatsapp_*).\n', 'No channel is configured (discord_webhook_url / whatsapp_*).\n'));
        }
    } else if (event === 'test' && has(opts, 'project') && !cfg.notify) {
        out(orch_t('Notifikace jsou v .claude/orch.json vypnuté ("notify": false).\n', 'Notifications are off in .claude/orch.json ("notify": false).\n'));
    }
    if (event === 'stop') {
        try {
            orch_budget_check(project, state, cfg);
        } catch {
            // ignore
        }
    }
} catch {
    // never break a session
}
exit(0);
