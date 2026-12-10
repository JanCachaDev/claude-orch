/**
 * Restores files moved to .claude/orch/trash by cleanup.
 *   --list [--limit=20]       recent files still in trash (newest first)
 *   --file=<relative path>    restore the newest trashed copy of that file
 *   --batch=<trash dir name>  restore a whole cleanup batch
 *   --force                   overwrite an existing file
 *   --project=<dir>
 */
import {
    orch_opts, has, optStr, orch_norm, orch_project_dir, orch_lang_init, orch_state_dir, orch_read_jsonl, orch_t, fmt,
    orch_append_jsonl, orch_date, is_file, mkdirp, rename, unlink, dirname, out, err, exit,
} from './common.mjs';

const opts = orch_opts({ limit: true, file: true, batch: true, project: true, session: true });
const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir();
orch_lang_init(project, optStr(opts, 'session'));
const state = orch_state_dir(project);
const force = has(opts, 'force');

// newest first
const entries = [];
for (const r of orch_read_jsonl(`${state}/cleanup.log`).reverse()) {
    for (const m of Array.isArray(r.moved) ? r.moved : []) {
        const src = `${state}/trash/${r.trash}/${m.file}`;
        if (is_file(src)) entries.push({ trash: String(r.trash), file: String(m.file), agent: String(m.agent ?? '?'), src });
    }
}

if (has(opts, 'list') || (!has(opts, 'file') && !has(opts, 'batch'))) {
    if (!entries.length) {
        out(orch_t('Koš je prázdný.\n', 'The trash is empty.\n'));
        exit(0);
    }
    const limit = Math.max(1, parseInt(optStr(opts, 'limit', '20'), 10) || 20);
    out(entries.slice(0, limit).map((e) => fmt('%-24s %-40s [%s]', e.trash, e.file, e.agent)).join('\n') + '\n');
    exit(0);
}

let todo = [];
if (has(opts, 'file')) {
    const want = orch_norm(optStr(opts, 'file')).replace(/^\/+|\/+$/g, '').toLowerCase();
    const hit = entries.find((e) => e.file.toLowerCase() === want);
    if (hit) todo = [hit];
} else {
    todo = entries.filter((e) => e.trash === optStr(opts, 'batch'));
}
if (!todo.length) {
    err(orch_t('V koši nic takového není. Seznam: --list\n', 'There is nothing like that in the trash. List: --list\n'));
    exit(1);
}

let code = 0;
for (const e of todo) {
    const dest = `${project}/${e.file}`;
    if (is_file(dest) && !force) {
        out(orch_t(`! ${e.file} už existuje (použij --force)\n`, `! ${e.file} already exists (use --force)\n`));
        code = 1;
        continue;
    }
    mkdirp(dirname(dest));
    if (force && is_file(dest)) unlink(dest);
    if (rename(e.src, dest)) {
        out(orch_t(`↩ ${e.file}  (z ${e.trash})\n`, `↩ ${e.file}  (from ${e.trash})\n`));
        orch_append_jsonl(`${state}/cleanup.log`, { ts: orch_date('c'), restored: e.file, trash: e.trash });
    } else {
        out(orch_t(`! ${e.file}: nepodařilo se přesunout\n`, `! ${e.file}: could not be moved\n`));
        code = 1;
    }
}
exit(code);
