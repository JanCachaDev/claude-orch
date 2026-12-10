/**
 * Shows the orch version loaded in this session, the installed one and the newest published one,
 * plus what to do when they differ.
 *
 *   node version.mjs [--offline] [--json] [--session=<id>]
 */
import { orch_opts, has, optStr, orch_lang_init, orch_project_dir, orch_t, fmt, out, exit } from './common.mjs';
import { orch_claude_home } from './lib-usage.mjs';
import {
    orch_loaded_version, orch_installed_version, orch_marketplace_version, orch_remote_version, orch_reload_needed, orch_vcmp,
} from './lib-version.mjs';

const opts = orch_opts({ session: true });
orch_lang_init(orch_project_dir(), optStr(opts, 'session'));
const home = orch_claude_home();
const loaded = orch_loaded_version();
const installed = orch_installed_version(home);
const market = orch_marketplace_version(home);
const remote = has(opts, 'offline') ? null : orch_remote_version();
let latest = remote ?? market;
for (const v of [market, installed]) {
    if (v !== null && (latest === null || orch_vcmp(v, latest) > 0)) latest = v;
}

const advice = [];
const base = installed ?? loaded;
if (latest !== null && base !== null && orch_vcmp(latest, base) > 0) {
    advice.push(orch_t(`Je venku novější verze ${latest}. Aktualizuj: claude plugin marketplace update claude-orch && claude plugin update orch@claude-orch — pak v běžících sezeních /reload-plugins.`,
        `A newer version ${latest} is out. Update: claude plugin marketplace update claude-orch && claude plugin update orch@claude-orch — then run /reload-plugins in running sessions.`));
} else if (orch_reload_needed(loaded, installed)) {
    advice.push(orch_t(`Toto sezení běží na ${loaded}, nainstalovaná je ${installed}: spusť /reload-plugins (nebo sezení zavři a otevři znovu).`,
        `This session is running ${loaded}, ${installed} is installed: run /reload-plugins (or close and reopen the session).`));
}
if (!advice.length) advice.push(orch_t('Vše aktuální.', 'Everything is up to date.'));

if (has(opts, 'json')) {
    out(JSON.stringify({ loaded, installed, marketplace: market, remote, latest, reload_needed: orch_reload_needed(loaded, installed), advice }, null, 4) + '\n');
    exit(0);
}

const show = (v) => v ?? '?';
out(orch_t('orch verze\n', 'orch version\n'));
out(fmt(orch_t('  toto sezení:    %s\n', '  this session:   %s\n'), show(loaded)));
out(fmt(orch_t('  nainstalováno:  %s\n', '  installed:      %s\n'), show(installed)));
out(fmt(orch_t('  nejnovější:     %s%s\n', '  latest:         %s%s\n'), show(latest), remote !== null ? ' (GitHub)'
    : has(opts, 'offline') ? orch_t(' (offline, z marketplace)', ' (offline, from the marketplace)') : orch_t(' (GitHub nedostupný, z marketplace)', ' (GitHub unreachable, from the marketplace)')));
for (const a of advice) out(`→ ${a}\n`);
exit(0);
