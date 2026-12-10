/**
 * Keeps the shared "Model and effort / Team size" block identical in every skill.
 *
 *   node tools/sync-levels.mjs          rewrite plugins/orch/skills/<name>/SKILL.md blocks from tools/levels.md
 *   node tools/sync-levels.mjs --check  change nothing; exit 1 when any block differs from tools/levels.md
 *
 * A skill opts in by containing the lines `<!-- orch:levels -->` and `<!-- /orch:levels -->`;
 * everything between them is replaced. Skills without the markers are left alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const check = process.argv.includes('--check');
let src;
try {
    src = fs.readFileSync(path.join(root, 'tools/levels.md'), 'utf8');
} catch {
    process.stderr.write('missing tools/levels.md\n');
    process.exit(2);
}
const block = src.replace(/\r\n/g, '\n').replace(/\n+$/, '');
const open = '<!-- orch:levels -->';
const close = '<!-- /orch:levels -->';
const skillsDir = path.join(root, 'plugins/orch/skills');
const files = fs.readdirSync(skillsDir).sort().map((d) => path.join(skillsDir, d, 'SKILL.md')).filter((f) => fs.existsSync(f));
const drift = [];
let synced = 0;
const count = (s, needle) => s.split(needle).length - 1;
for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    const crlf = raw.includes('\r\n');
    const text = raw.replace(/\r\n/g, '\n');
    const rel = path.relative(root, file).replace(/\\/g, '/');
    const a = count(text, open);
    const b = count(text, close);
    if (a === 0 && b === 0) continue;
    if (a !== 1 || b !== 1 || text.indexOf(open) > text.indexOf(close)) {
        process.stderr.write(`${rel}: broken or duplicated orch:levels markers\n`);
        process.exit(2);
    }
    const s = text.indexOf(open);
    const e = text.indexOf(close) + close.length;
    const next = text.slice(0, s) + `${open}\n${block}\n${close}` + text.slice(e);
    synced++;
    if (next === text) continue;
    drift.push(rel);
    if (!check) fs.writeFileSync(file, crlf ? next.replace(/\n/g, '\r\n') : next);
}
if (check) {
    if (drift.length) {
        process.stderr.write(`levels block out of sync (run: node tools/sync-levels.mjs):\n  ${drift.join('\n  ')}\n`);
        process.exit(1);
    }
    process.stdout.write(`levels in sync (${synced} skills)\n`);
    process.exit(0);
}
process.stdout.write(drift.length ? `updated: ${drift.join(', ')}\n` : `levels already in sync (${synced} skills)\n`);
