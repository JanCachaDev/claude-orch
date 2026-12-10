/**
 * orch versions: the one loaded in this session (the scripts' own plugin dir), the one installed
 * (~/.claude/plugins/installed_plugins.json) and the newest published one (marketplace clone / git tags).
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { orch_json_file, orch_norm, isObj, isStr, IS_WIN, tempFile, unlink } from './common.mjs';

export const ORCH_PLUGIN_ID = 'orch@claude-orch';
export const ORCH_REPO_URL = 'https://github.com/JanCachaDev/claude-orch.git';
export const PLUGIN_ROOT = orch_norm(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

/** Repo used for the remote version lookup; the ORCH_REPO_URL env var overrides it (tests, forks). */
export function orch_repo_url() {
    return process.env.ORCH_REPO_URL || ORCH_REPO_URL;
}

/** "X.Y.Z" part of a version string (drops build/hash suffixes), or null when it is not semver-like. */
export function orch_semver(v) {
    const m = isStr(v) ? /^\d+\.\d+\.\d+/.exec(v) : null;
    return m ? m[0] : null;
}

/** -1, 0, 1 like version_compare() for X.Y.Z strings. */
export function orch_vcmp(a, b) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
    }
    return 0;
}

export function orch_manifest_version(pluginRoot) {
    const m = orch_json_file(`${pluginRoot}/.claude-plugin/plugin.json`);
    return isObj(m) ? orch_semver(m.version) : null;
}

/** Version of the scripts that are running right now (= what this session loaded). */
export function orch_loaded_version() {
    return orch_manifest_version(PLUGIN_ROOT);
}

/** Installed version per installed_plugins.json (newest entry across scopes), or null. */
export function orch_installed_version(home) {
    const d = orch_json_file(`${home}/plugins/installed_plugins.json`);
    let best = null;
    const entries = d?.plugins?.[ORCH_PLUGIN_ID];
    for (const e of Array.isArray(entries) ? entries : isObj(entries) ? Object.values(entries) : []) {
        const v = isObj(e) ? orch_semver(e.version) : null;
        if (v !== null && (best === null || orch_vcmp(v, best) > 0)) best = v;
    }
    return best;
}

/** Version in the local marketplace clone (what `claude plugin update` would install). */
export function orch_marketplace_version(home) {
    return orch_manifest_version(`${home}/plugins/marketplaces/claude-orch/plugins/orch`);
}

/** Newest vX.Y.Z tag on GitHub (network, short timeout), or null when offline. */
export function orch_remote_version(timeout = 5) {
    // Output goes to a temp file, not a pipe: a leftover git-remote-https child could keep a pipe open past the deadline.
    let o = '';
    const tmp = tempFile('orchv');
    let fd;
    try {
        fd = fs.openSync(tmp, 'w');
        const r = spawnSync('git', ['-c', 'credential.helper=', '-c', `http.lowSpeedTime=${timeout}`, '-c', 'http.lowSpeedLimit=1',
            'ls-remote', '--tags', '--refs', orch_repo_url()], {
            windowsHide: true, timeout: timeout * 1000, killSignal: 'SIGKILL', stdio: ['ignore', fd, 'ignore'],
            // no credential prompts (terminal or GUI)
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' },
        });
        fs.closeSync(fd);
        fd = undefined;
        if (r.error && IS_WIN && r.pid) { // kill git's child git-remote-https too, not only git.exe
            spawnSync('taskkill', ['/T', '/F', '/PID', String(r.pid)], { windowsHide: true, stdio: 'ignore' });
        }
        o = r.status === 0 ? fs.readFileSync(tmp, 'utf8') : '';
    } catch {
        return null;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
        unlink(tmp);
    }
    let best = null;
    for (const m of o.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)$/gm)) {
        if (best === null || orch_vcmp(m[1], best) > 0) best = m[1];
    }
    return best;
}

/** True when a strictly newer version is installed than the one this session runs. */
export function orch_reload_needed(loaded, installed) {
    return loaded !== null && installed !== null && orch_vcmp(installed, loaded) > 0;
}
