// UserPromptSubmit hook: remembers when the current turn started (notify sends "done" only for long turns),
// shows a pending budget alert (written by budget.mjs) once, tells the user to run /reload-plugins
// (once per installed version) when a newer orch is installed than the one this session loaded, and warns about
// a large main-session context (cold cache = whole context rewritten; warm = every call re-reads it).
// The language of each prompt is detected here and kept per session (see orch_detect_lang in common.mjs); every
// other script reads it. "contextBlock": true in .claude/orch.json blocks the first prompt sent to a cold, large session.
import {
    orch_read_input, orch_session_id, orch_project_dir, orch_state_dir, orch_config, orch_detect_lang, orch_lang_init,
    orch_t, orch_cost, orch_fmt_tokens, fmt, is_file, mkdirp, orch_write, orch_read, unlink, touch, now, dirname,
    isNumeric, isObj, out, exit,
} from './common.mjs';
import { orch_last_context, orch_claude_home } from './lib-usage.mjs';
import { orch_loaded_version, orch_installed_version, orch_reload_needed } from './lib-version.mjs';

/** Context warning for this prompt, or null. Reads only the tail of the transcript. */
function contextWarning(input, cfg, dir, session) {
    const why = {};
    const limit = cfg.contextWarn ?? 150000;
    const tp = typeof input.transcript_path === 'string' ? input.transcript_path : '';
    if (session === '' || tp === '' || !isNumeric(limit) || Number(limit) <= 0) return null;
    const c = orch_last_context(tp, why);
    if (why.reason === 'compact') { // the old context is gone: the next growth must be announced again
        unlink(`${dir}/${session}.ctxband`);
        unlink(`${dir}/${session}.ctxcold`);
    }
    if (c === null || c.ctx < Number(limit)) return null;
    const prices = isObj(cfg.prices) ? cfg.prices : {};
    const k = orch_fmt_tokens(c.ctx);
    const idle = now() - c.ts;
    if (idle > c.ttl) {
        const usd = orch_cost(c.model, { [c.ttl >= 3600 ? 'cw1h' : 'cw5']: c.ctx }, prices);
        const base = orch_t('orch: cache vypršela (%d min), kontext %s — tento tah ho přepíše%s.',
            'orch: cache expired (%d min), context %s — this turn rewrites it%s.',
            Math.floor(idle / 60), k, usd === null ? '' : fmt(' (~$%.2f)', usd));
        return { text: base + orch_t(' Příště nejdřív /compact.', ' Next time /compact first.'), base, cold: true, ts: c.ts };
    }
    const band = Math.floor((c.ctx - Number(limit)) / 100000);
    const file = `${dir}/${session}.ctxband`;
    const seen = is_file(file) ? parseInt(orch_read(file) ?? '-1', 10) : -1;
    if (band <= seen) return null;
    orch_write(file, String(band));
    const usd = orch_cost(c.model, { cread: c.ctx }, prices);
    return {
        text: orch_t('orch: kontext %s: každé volání čte %s%s; zvaž /compact', 'orch: context %s: every call reads %s%s; consider /compact', k, k,
            usd === null ? '' : fmt(' (~$%.2f)', usd)),
        cold: false,
    };
}

try {
    const input = orch_read_input();
    const session = orch_session_id(input);
    const project = orch_project_dir(input);
    const state = orch_state_dir(project);
    const cfg = orch_config(project);
    const lang = typeof cfg.lang === 'string' ? cfg.lang.trim().toLowerCase() : 'auto';
    if (session !== '' && lang !== 'cs' && lang !== 'en') { // auto: detect from this prompt, keep the last one when unsure
        const mark = `${state}/sessions/${session}.lang`;
        const seen = orch_detect_lang(String(input.prompt ?? ''));
        if (seen !== null) {
            mkdirp(dirname(mark));
            orch_write(mark, seen);
        } else if (is_file(mark)) {
            touch(mark); // keeps it the newest marker of the project
        }
    }
    orch_lang_init(project, session, cfg);
    const messages = [];
    let block = false;
    const alert = `${state}/budget-alert.txt`;
    if (is_file(alert)) {
        messages.push(orch_read(alert) ?? '');
        unlink(alert);
    }
    if (session !== '') {
        const dir = `${state}/sessions`;
        mkdirp(dir);
        orch_write(`${dir}/${session}.turn`, String(now()));
        // checked on every prompt (an update can happen while the session is open), announced once per installed version
        const loaded = orch_loaded_version();
        const installed = orch_installed_version(orch_claude_home());
        const announced = `${dir}/${session}.vercheck`;
        if (orch_reload_needed(loaded, installed) && orch_read(announced) !== installed) {
            orch_write(announced, String(installed));
            messages.push(orch_t(`orch: toto sezení běží na ${loaded}, nainstalovaná je ${installed} — spusť /reload-plugins.`,
                `orch: this session is running ${loaded}, ${installed} is installed — run /reload-plugins.`));
        }
        try {
            const w = contextWarning(input, cfg, dir, session);
            if (w !== null) {
                let text = w.text;
                if (w.cold) {
                    // the same cold state is announced / blocked only once: sending the prompt again goes through
                    const mark = `${dir}/${session}.ctxcold`;
                    const stamp = String(w.ts ?? '');
                    const already = stamp !== '' && orch_read(mark) === stamp;
                    const exempt = /^\s*\/(compact|clear)\b/i.test(String(input.prompt ?? ''));
                    if (stamp !== '') orch_write(mark, stamp);
                    if (!already && !exempt && cfg.contextBlock === true) {
                        block = true;
                        text = (w.base ?? text) + orch_t(' Spusť nejdřív /compact (prompt nebyl odeslán); chceš-li pokračovat bez něj, pošli ho znovu.',
                            ' Run /compact first (the prompt was not sent); to continue without it, send it again.');
                    } else if (already) {
                        text = '';
                    }
                }
                if (text !== '') messages.push(text);
            }
        } catch {
            // ignore
        }
    }
    if (messages.length) {
        const msg = messages.join('\n');
        out(JSON.stringify(block ? { decision: 'block', reason: msg } : { systemMessage: msg }) + '\n');
    }
} catch {
    // never break a session
}
exit(0);
