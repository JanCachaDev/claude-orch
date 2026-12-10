/**
 * Run journal used by the /orch:* orchestration skills (.claude/orch/runs.log, JSONL).
 *
 *   start  --mode=run|bugfix|backend|parallel|fix --task="…" --session=<id> [--level=simple|normal|hard]   → prints run id
 *   end    --id=<id> --verdict=APPROVED|CHANGES_REQUESTED|ABORTED --rounds=N [--level=simple|normal|hard]
 *          [--categories=bug,security,…] [--summary="…"] [--open="unresolved items | none"]
 *          [--models=agent:model,…] [--efforts=agent:level,…] [--skills=name,name,…]   (overrides; normally derived from the transcripts)
 *          → logs the run (duration, tokens, USD, models per agent, skills used by subagents) and queues a notification for the Stop hook
 *   last   [--json] [--session=<id>]   → the newest finished run: id, verdict, mode, task, open items, plan file
 *   notify --text="…" --session=<id>   → queues a custom notification (sent by the Stop hook)
 *
 * Common: --project=<dir> (default CLAUDE_PROJECT_DIR / cwd)
 */
import {
    orch_opts, has, optStr, orch_norm, orch_project_dir, orch_state_dir, orch_lang_init, orch_date, randomHex, orch_read,
    is_file, filemtime, orch_append_jsonl, orch_cut, orch_read_jsonl, orch_config, orch_t, orch_fmt_duration, orch_fmt_tokens,
    orch_write, basename, fmt, now, isObj, out, err, exit,
} from './common.mjs';
import {
    orch_transcript_dir, orch_transcript_files, orch_offset_before, orch_transcript_rel, orch_usage_messages, orch_usage_sum,
} from './lib-usage.mjs';
import { ORCH_LEVELS } from './lib-history.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] ?? '';
const opts = orch_opts({}, argv.slice(1)); // only --key=value forms
const project = has(opts, 'project') ? orch_norm(opts.project) : orch_project_dir();
const state = orch_state_dir(project);
const log = `${state}/runs.log`;
const session = optStr(opts, 'session').replace(/[^A-Za-z0-9_-]/g, '');
orch_lang_init(project, session);
const levelOpt = ORCH_LEVELS.includes(optStr(opts, 'level').toLowerCase()) ? optStr(opts, 'level').toLowerCase() : null;

function queueNotification(sess, text) {
    orch_write(`${state}/notify-pending.json`, JSON.stringify({ session: sess, text }));
}

/** Pairs "agent:value,…" (agent names may carry the orch: prefix, so split on the last colon). */
function pairs(s) {
    const res = [];
    for (const pair of String(s).split(',')) {
        const pos = pair.lastIndexOf(':');
        if (pos <= 0) continue;
        res.push([pair.slice(0, pos).trim(), pair.slice(pos + 1).trim()]);
    }
    return res;
}

/**
 * Model family per agent type (without the orch: prefix) from the calls of one run, e.g. {worker: 'sonnet'}.
 * Several families are joined by '+' by number of calls. The main thread is skipped (it is the user's session model).
 */
function modelsByAgent(rows) {
    const count = {};
    for (const r of rows) {
        if (r.agent === 'main' || r.agent === 'subagent') continue;
        const m = /^claude-([a-z]+)/.exec(r.model);
        const fam = m ? m[1] : r.model;
        const a = r.agent.replace(/^orch:/, '');
        count[a] ??= {};
        count[a][fam] = (count[a][fam] ?? 0) + 1;
    }
    const res = {};
    for (const [a, fams] of Object.entries(count)) {
        res[a] = Object.entries(fams).sort((x, y) => y[1] - x[1]).map(([f]) => f).join('+');
    }
    return res;
}

switch (cmd) {
    case 'start': {
        const id = orch_date('Ymd-His') + '-' + randomHex(2);
        // count cost from the start of the user's turn (the /orch:* prompt), not from this call
        const turnFile = `${state}/sessions/${session}.turn`;
        const turn = session !== '' && is_file(turnFile) ? parseInt(orch_read(turnFile) ?? '0', 10) || 0 : 0;
        const costFrom = turn > 0 && now() - turn < 600 ? turn : now();
        // where each transcript stood at the start of the cost window: `end` then reads only the bytes after it
        const offsets = {};
        const tdir = orch_transcript_dir(project);
        if (tdir) {
            for (const file of orch_transcript_files(tdir, session !== '' ? session : null, false).keys()) {
                if (session !== '' || filemtime(file) > now() - 2 * 86400) {
                    const off = orch_offset_before(file, costFrom);
                    if (off > 0) offsets[orch_transcript_rel(tdir, file)] = off;
                }
            }
        }
        orch_append_jsonl(log, {
            id, event: 'start', ts: orch_date('c'), epoch: now(), cost_from: costFrom, session: session || null,
            mode: optStr(opts, 'mode', 'run'), level: levelOpt, task: orch_cut(optStr(opts, 'task').trim(), 300, '…'), offsets,
        });
        out(id + '\n');
        break;
    }

    case 'end': {
        const id = optStr(opts, 'id');
        let start = null;
        for (const r of orch_read_jsonl(log)) {
            if (r.id === id && r.event === 'start') start = r;
        }
        if (start === null) {
            err(`unknown run id: ${id}\n`);
            exit(1);
        }
        const t = now();
        const sess = String(start.session ?? session ?? '');
        const from = Number(start.cost_from ?? start.epoch) - 2;
        const uopts = { session: sess !== '' ? sess : null, offsets: isObj(start.offsets) ? start.offsets : {}, skills: true };
        const rows = orch_usage_messages(project, from, uopts);
        const inRun = (r) => (sess === '' || r.session === sess) && r.ts >= from && r.ts <= t + 5;
        const sum = orch_usage_sum(rows, orch_config(project).prices, inRun);
        const verdict = optStr(opts, 'verdict', 'UNKNOWN').toUpperCase();
        const rounds = parseInt(optStr(opts, 'rounds', '0'), 10) || 0;
        const cats = [...new Set(optStr(opts, 'categories').toLowerCase().split(',').map((c) => c.trim()).filter((c) => c !== '' && c !== 'none'))];
        const models = modelsByAgent(rows.filter(inRun)); // derived; --models overrides per agent
        for (const [a, m] of pairs(optStr(opts, 'models'))) {
            if (a !== '' && m !== '' && /^[\w.:-]+$/.test(a + m)) models[a.replace(/^orch:/, '')] = m.toLowerCase();
        }
        const efforts = {};
        for (const [a, e] of pairs(optStr(opts, 'efforts'))) {
            if (a !== '' && /^[\w.:-]+$/.test(a) && ['low', 'medium', 'high', 'xhigh', 'max'].includes(e.toLowerCase())) efforts[a.replace(/^orch:/, '')] = e.toLowerCase();
        }
        const extra = optStr(opts, 'skills').split(',').map((s) => s.trim()).filter((s) => s !== '' && s !== 'none' && /^[\w.:@/-]+$/.test(s));
        const skills = [...new Set([...(uopts.skills ?? []), ...extra])];
        const openRaw = optStr(opts, 'open').trim();
        let plan = '';
        for (const pf of [sess !== '' ? `plan-${sess}.md` : '', 'plan.md']) {
            if (pf !== '' && is_file(`${state}/${pf}`)) {
                plan = `.claude/orch/${pf}`;
                break;
            }
        }
        const entry = {
            id, event: 'end', ts: orch_date('c'), epoch: t, session: sess || null, mode: start.mode, level: levelOpt ?? start.level ?? null,
            task: start.task, seconds: t - Number(start.epoch), verdict, rounds, categories: cats, models, efforts, skills,
            summary: orch_cut(optStr(opts, 'summary').trim(), 300, '…'),
            open: ['none', '-'].includes(openRaw.toLowerCase()) ? '' : orch_cut(openRaw, 500, '…'), plan,
            tokens: { calls: sum.calls, in: sum.in + sum.cw5 + sum.cw1h + sum.cread, out: sum.out },
            usd: Math.round(sum.usd * 10000) / 10000,
        };
        orch_append_jsonl(log, entry);

        const icon = verdict === 'APPROVED' ? '✅' : verdict === 'ABORTED' ? '⛔' : '⚠️';
        let text = orch_t('%s [%s] orch:%s hotovo – %s\n%s, %d kol review, %s, ~$%.2f', '%s [%s] orch:%s done – %s\n%s, %d review rounds, %s, ~$%.2f',
            icon, basename(project), start.mode, start.task, verdict, rounds, orch_fmt_duration(entry.seconds), entry.usd);
        if (entry.summary !== '') text += '\n' + entry.summary;
        queueNotification(sess, text);
        out(fmt('run %s: %s, %d rounds, %s, %s tokens in / %s out, ~$%.2f\n', id, verdict, rounds, orch_fmt_duration(entry.seconds),
            orch_fmt_tokens(entry.tokens.in), orch_fmt_tokens(entry.tokens.out), entry.usd));
        break;
    }

    case 'last': {
        let last = null;
        for (const r of orch_read_jsonl(log)) {
            if (r.event === 'end' && (session === '' || (r.session ?? '') === session)) last = r;
        }
        if (last === null) {
            err('no finished run\n');
            exit(1);
        }
        const o = {
            id: String(last.id), verdict: String(last.verdict ?? ''), mode: String(last.mode ?? ''), task: String(last.task ?? ''),
            open: String(last.open ?? ''), plan: String(last.plan ?? ''), ts: String(last.ts ?? ''),
        };
        if (has(opts, 'json')) {
            out(JSON.stringify(o, null, 4) + '\n');
        } else {
            out(`run ${o.id} ${o.verdict} mode=${o.mode}\ntask: ${o.task}\nopen: ${o.open || 'none'}\nplan: ${o.plan || 'none'}\n`);
        }
        break;
    }

    case 'notify':
        queueNotification(session, optStr(opts, 'text', 'orch: test'));
        out(orch_t('Notifikace připravena, odešle se po dokončení odpovědi (Stop hook).\n', 'Notification queued, it is sent when the reply finishes (Stop hook).\n'));
        break;

    default:
        err('usage: run-log.mjs start|end|last|notify [options]\n');
        exit(1);
}
exit(0);
