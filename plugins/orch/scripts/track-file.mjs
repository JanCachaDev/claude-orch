// PostToolUse(Write) hook: logs every file an agent writes into .claude/orch/files.log (JSONL).
import { orch_read_input, orch_project_dir, orch_relative, orch_append_jsonl, orch_state_dir, orch_date, exit } from './common.mjs';

try {
    const input = orch_read_input();
    const p = input.tool_input?.file_path;
    if (typeof p === 'string' && p !== '') {
        const project = orch_project_dir(input);
        const rel = orch_relative(p, project);
        if (rel !== null && !rel.toLowerCase().startsWith('.claude/orch/')) {
            orch_append_jsonl(`${orch_state_dir(project)}/files.log`, {
                ts: orch_date('c'), session: input.session_id ?? null, agent: input.agent_type ?? 'main', file: rel,
            });
        }
    }
} catch {
    // never break a session
}
exit(0);
