// SessionStart hook: remembers when the session started (scopes the untracked-file sweep in cleanup)
// and, on a fresh start, points to the project's named sessions.
import {
    orch_read_input, orch_session_id, orch_project_dir, orch_lang_init, orch_config_error, orch_config, orch_state_dir,
    orch_t, orch_norm, orch_fmt_tokens, is_file, mkdirp, orch_write, now, basename, dirname, isNumeric, out, exit,
} from './common.mjs';
import { orch_last_context, orch_transcript_dir, orch_claude_home } from './lib-usage.mjs';
import { orch_named_sessions } from './lib-sessions.mjs';

/** " (kontext 337k; po --resume nejdřív /compact)" for a session whose last context is known, else "". */
function resumeContext(home, slug, sid, cfg) {
    try {
        const c = orch_last_context(`${home}/projects/${slug}/${sid}.jsonl`);
        if (c === null) return '';
        const limit = cfg.contextWarn ?? 150000;
        const big = isNumeric(limit) && Number(limit) > 0 && c.ctx >= Number(limit);
        return orch_t(' (kontext ', ' (context ') + orch_fmt_tokens(c.ctx)
            + (big ? orch_t('; po --resume nejdřív /compact, resume je vždy studený start', '; after --resume run /compact first, a resume is always a cold start') : '') + ')';
    } catch {
        return '';
    }
}

try {
    const input = orch_read_input();
    const session = orch_session_id(input);
    const project = orch_project_dir(input);
    const messages = [];
    orch_lang_init(project, session); // no prompt yet: the session's marker (resume), else the project's newest one
    const cfgErr = orch_config_error(project);
    if (cfgErr !== null) {
        messages.push(orch_t(`orch: .claude/orch.json není platný JSON (${cfgErr}) — používám výchozí hodnoty, oprav ho.`,
            `orch: .claude/orch.json is not valid JSON (${cfgErr}) — using the defaults, fix it.`));
    }
    if (session !== '') {
        const dir = `${orch_state_dir(project)}/sessions`;
        mkdirp(dir);
        const file = `${dir}/${session}.start`;
        if (!is_file(file)) orch_write(file, String(now())); // keep the first start on resume
    }
    const cfg = orch_config(project);
    if (input.source === 'startup' && cfg.sessionHint !== false) {
        const tp = typeof input.transcript_path === 'string' ? orch_norm(input.transcript_path) : '';
        let slug = tp !== '' ? basename(dirname(tp)) : '';
        if (slug === '' || slug === '.') {
            const d = orch_transcript_dir(project);
            slug = d !== null ? basename(d) : '';
        }
        if (slug !== '') {
            const home = orch_claude_home();
            const mine = [...orch_named_sessions(home, slug)]
                .filter(([sid, s]) => sid !== session && s.slug.toLowerCase() === slug.toLowerCase())
                .sort((a, b) => b[1].mtime - a[1].mtime);
            const parts = mine.slice(0, 3).map(([sid, s]) => orch_t(`„${s.name}“ — pokračuj v něm: claude --resume ${sid}`, `"${s.name}" — continue it: claude --resume ${sid}`)
                + resumeContext(home, s.slug, sid, cfg));
            if (parts.length) messages.push(orch_t('orch: v tomhle projektu máš pojmenované sezení ', 'orch: named session in this project: ') + parts.join(' | '));
        }
    }
    if (messages.length) out(JSON.stringify({ systemMessage: messages.join('\n') }));
} catch {
    // never break a session
}
exit(0);
