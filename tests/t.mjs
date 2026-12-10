// Small helpers for tests/hooks-test.sh (portable replacements for date/touch/JSON one-liners).
//   node t.mjs touch-ago <days> <file>...     set mtime to N days ago
//   node t.mjs iso-ago <seconds>              UTC ISO timestamp N seconds ago
//   node t.mjs json-str <string>              JSON-encode a string
//   node t.mjs slug <path>                    Claude Code project folder name
//   node t.mjs json <expr> [file]             evaluate `expr` with `d` = parsed JSON (stdin or file); exit 0 when truthy
//   node t.mjs jsonl-ok <file>                every line of the file is valid JSON
//   node t.mjs js <code>                      run async code; lib(name) imports plugins/orch/scripts/<name>; exit 0 when it returns truthy,
//                                             a returned string is printed instead
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [cmd, ...args] = process.argv.slice(2);
const scripts = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'plugins/orch/scripts');
const stdin = () => fs.readFileSync(0, 'utf8');

switch (cmd) {
    case 'touch-ago': {
        const t = Date.now() / 1000 - Number(args[0]) * 86400;
        for (const f of args.slice(1)) fs.utimesSync(f, t, t);
        break;
    }
    case 'iso-ago':
        process.stdout.write(new Date(Date.now() - Number(args[0]) * 1000).toISOString());
        break;
    case 'json-str':
        process.stdout.write(JSON.stringify(args[0]));
        break;
    case 'slug':
        process.stdout.write(args[0].replace(/[^A-Za-z0-9]/g, '-'));
        break;
    case 'json': {
        let d;
        try {
            d = JSON.parse(args[1] ? fs.readFileSync(args[1], 'utf8') : stdin());
        } catch {
            process.exit(1);
        }
        process.exit(new Function('d', `return (${args[0]});`)(d) ? 0 : 1);
        break;
    }
    case 'jsonl-ok':
        for (const l of fs.readFileSync(args[0], 'utf8').split('\n')) {
            if (l.trim() === '') continue;
            try {
                JSON.parse(l);
            } catch {
                process.exit(1);
            }
        }
        break;
    case 'js': {
        const lib = (name) => import(pathToFileURL(path.join(scripts, name)).href);
        const AsyncFunction = (async () => {}).constructor;
        const r = await new AsyncFunction('lib', 'fs', args[0])(lib, fs);
        if (typeof r === 'string') process.stdout.write(r);
        else process.exit(r === undefined || r ? 0 : 1);
        break;
    }
    default:
        process.stderr.write(`unknown: ${cmd}\n`);
        process.exit(2);
}
