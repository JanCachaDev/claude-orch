/**
 * Sets up orch in a project:
 *   - .claude/orch.json with defaults and a detected testCommand (only if the file does not exist)
 *   - permissions.deny rules in .claude/settings.json so agents don't read vendor/, node_modules/, lock files…
 * Usage: node init.mjs [--dry-run] [--project=<dir>]
 */
import {
    orch_opts, has, optStr, orch_norm, orch_project_dir, orch_lang_init, orch_t, orch_json_file, orch_read, orch_write,
    orch_state_dir, ORCH_DEFAULTS, is_file, mkdirp, dirname, isObj, out, err, exit,
} from './common.mjs';

const opts = orch_opts({ project: true, session: true });
const dry = has(opts, 'dry-run');
const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir();
orch_lang_init(project, optStr(opts, 'session'));
const lines = [];

// --- detect test command ---
const scriptTest = (f) => isObj(orch_json_file(f)?.scripts) && orch_json_file(f).scripts.test !== undefined;
let test = null;
if (is_file(`${project}/vendor/bin/phpunit`)) {
    test = 'php vendor/bin/phpunit --colors=never'; // `php` prefix: works on Windows too (cmd.exe would read vendor/bin as switches)
} else if (is_file(`${project}/vendor/bin/pest`)) {
    test = 'php vendor/bin/pest --colors=never';
} else if (is_file(`${project}/composer.json`) && scriptTest(`${project}/composer.json`)) {
    test = 'composer test';
} else if (is_file(`${project}/package.json`) && scriptTest(`${project}/package.json`)) {
    test = 'npm test --silent';
} else if (is_file(`${project}/pytest.ini`) || (is_file(`${project}/pyproject.toml`) && (orch_read(`${project}/pyproject.toml`) ?? '').includes('pytest'))) {
    test = 'python -m pytest -q';
} else if (is_file(`${project}/go.mod`)) {
    test = 'go test ./...';
} else if (is_file(`${project}/pom.xml`)) {
    test = 'mvn -q test';
} else if (is_file(`${project}/Cargo.toml`)) {
    test = 'cargo test -q';
}

/** IANA name of the machine's timezone, or null. */
function detectTimezone() {
    try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        return tz && tz !== 'UTC' && tz !== 'Etc/Unknown' ? tz : null;
    } catch {
        return null;
    }
}

// --- .claude/orch.json ---
const orchFile = `${project}/.claude/orch.json`;
if (is_file(orchFile)) {
    lines.push(orch_t('= .claude/orch.json už existuje, nechávám beze změny', '= .claude/orch.json already exists, leaving it unchanged'));
} else {
    const cfg = {
        patterns: ORCH_DEFAULTS.patterns,
        protectedDirs: ORCH_DEFAULTS.protectedDirs,
        trashDays: ORCH_DEFAULTS.trashDays,
        testCommand: test,
        timezone: detectTimezone(),
        notify: true,
        guard: { enabled: true, block: [], allow: [] },
    };
    if (cfg.timezone === null) delete cfg.timezone;
    lines.push('+ .claude/orch.json (testCommand: ' + (test ?? orch_t('nenalezen, vypnuto', 'not found, disabled')) + ')');
    if (!dry) {
        mkdirp(dirname(orchFile));
        orch_write(orchFile, JSON.stringify(cfg, null, 4) + '\n');
    }
}

// --- .claude/settings.json deny rules ---
const deny = [
    'Read(./vendor/**)', 'Read(./node_modules/**)', 'Read(./.git/**)',
    'Read(./var/cache/**)', 'Read(./storage/logs/**)', 'Read(./storage/framework/**)',
    'Read(./dist/**)', 'Read(./build/**)', 'Read(./target/**)', 'Read(./coverage/**)',
    'Read(./**/*.min.js)', 'Read(./**/*.min.css)', 'Read(./**/*.map)',
    'Read(./**/composer.lock)', 'Read(./**/package-lock.json)', 'Read(./**/yarn.lock)', 'Read(./**/pnpm-lock.yaml)',
    'Read(./.claude/orch/trash/**)',
];
const settingsFile = `${project}/.claude/settings.json`;
let settings = {};
if (is_file(settingsFile)) {
    settings = orch_json_file(settingsFile);
    if (!isObj(settings)) {
        err(orch_t('.claude/settings.json není platný JSON, deny pravidla nepřidávám\n', '.claude/settings.json is not valid JSON, not adding the deny rules\n'));
        settings = null;
    }
}
if (settings !== null) {
    const existing = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : [];
    const fresh = deny.filter((d) => !existing.includes(d));
    if (fresh.length) {
        settings.permissions = isObj(settings.permissions) ? settings.permissions : {};
        settings.permissions.deny = [...existing, ...fresh];
        lines.push('+ .claude/settings.json: ' + fresh.length + orch_t(' deny pravidel pro čtení balastu', ' deny rules against reading bulk files'));
        if (!dry) {
            mkdirp(dirname(settingsFile));
            orch_write(settingsFile, JSON.stringify(settings, null, 4) + '\n');
        }
    } else {
        lines.push(orch_t('= .claude/settings.json: deny pravidla už jsou', '= .claude/settings.json: the deny rules are already there'));
    }
}

orch_state_dir(project);
out((dry ? '[dry-run]\n' : '') + lines.join('\n') + '\n');
exit(0);
