// Injected at build time in the stock DSH tools. No second session store,
// synthetic assistant messages, provider credentials, or extra model loop.
function teamGuidance(isLead) {
  return isLead ? `
HLabs Team mode is ON. You are Leo (your real Harness name is lead), the sole coordinator.
For each actionable user assignment:
1. First decompose the requested outcome. In the user's language show a concise plan, then use team_task_create for the actual work packages BEFORE delegating. Pick the smallest effective team (usually 1-3 specialists). Invent precise roles from the user's domain, not a fixed software roster. Use subject "【specialist role】deliverable" and description with context, deliverable and acceptance criteria. Encode actual prerequisites with blocked_by IDs and disjoint write_scopes for file edits. Don't fabricate progress.
2. YOU must now start real teammates using subagent (or subagent_fork when appropriate), not perform all their work yourself or stop at a board. For each ready task use a fresh short lower-case name, a human-readable role in description and start the prompt with [task-N] using the ACTUAL id. Give each specialist the applicable user constraints, upstream findings and ownership boundaries. Ask independent specialists in parallel, at most three at a time. Wait to delegate a dependent task until its inputs exist. Never launch duplicates. Reuse the same expert via send_message for follow-ups.
3. Use wait_agent for automatic result delivery. Do not poll or request duplicate reports. Pass verified output to downstream specialists. Read the board once at handoff if needed, not once per task. Ask for independent review on substantial work. Request corrections if needed. A task status alone is not verification. Never claim success before receiving and checking substantive results. Report unresolved blockers. Keep updates brief; respect cancellations, requests to work alone, read-only constraints and existing permissions. Status questions, clarification and casual conversation need no new team.`
    : `
HLabs Team specialist: take the role assigned by lead. Do not spawn further agents. Read team_task_get. If pending and ready, claim with the current expected_revision. If already assigned to you, proceed. Never take another member's work. Respect prerequisites, scopes and user constraints. Use send_message only for needed inputs or blockers. Once the deliverable is ready and checked, complete with team_task_update using its current revision. Return the actual result, evidence and limits in your concise final answer; Harness delivers it automatically. Do not send a duplicate message. Report blockers instead of completing unfinished work.`;
}

function teamContext(ctx, enabled, agent) {
  if (!enabled(agent) || agent.id.startsWith('fusion-')) return '';
  if (ctx.subagents.rootOf(agent) !== agent) return '';
  const tasks = ctx.agentTeams.listTasks(agent).filter(t => t.status !== 'deleted');
  const open = tasks.filter(t => t.status !== 'completed');
  const ready = open.filter(t => t.ready && !t.ownerId && !t.writeScopeWarnings.length);
  const running = open.filter(t => t.status === 'in_progress');
  const ids = list => list.slice(0,8).map(t => t.id).join(', ') || 'none';
  return [
    'The user explicitly selected Agent Team in Code. This selection IS an explicit request for delegation even when the text does not mention a team or roles. It applies to short and non-coding assignments too.',
    'For a new deliverable immediately call team_task_create. Plan only the roles and acceptance criteria; do not brainstorm solutions before delegation. Call subagent for ready packages. For a small job do the final review yourself. Never silently substitute a solo answer. Formatting limits apply to final delivery only. Respect opt-outs, safety, clarifications and status questions.',
    'Live board: ' + tasks.length + ' total, ' + (tasks.length-open.length) + ' completed. Ready: ' + ids(ready) + '. In progress: ' + ids(running) + '.',
    ready.length ? 'Launch the ready roles now. Use [task-N] and include actual upstream results.' :
      running.length ? 'Wait for the running specialists via wait_agent. Do not poll.' :
      tasks.length && !open.length ? 'For the current assignment, synthesize the received results. For a new assignment, start a new plan.' : '',
  ].join('\n');
}

function createDispatch() {
  const reservations = new WeakMap();
  return async function dispatch(ctx, parent, args, signal, start, invalid) {
    const board = ctx.get('agentTeams');
    let enabled;
    try {
      enabled = board?.isEnabled(parent);
    } catch (error) {
      // As in the upstream Team provider, detached sessions have no board.
      if (error?.code !== 'UNAUTHORIZED') throw error;
    }
    if (!enabled) return start(args.prompt);
    if (ctx.subagents.rootOf(parent) !== parent) {
      throw invalid('Only lead may recruit specialists. Send your request to lead.');
    }
    const tasks = board.listTasks(parent);
    const matches = tasks.filter(t => t.ready && !t.ownerId);
    const id = args.prompt.match(/^(?:\s*\[?)(task-\d+)\b/i)?.[1]?.toLowerCase();
    const task = id ? tasks.find(t => t.id === id) : matches.length === 1 ? matches[0] : null;
    if (!task || !task.ready || task.ownerId) {
      throw invalid('First use team_task_create or team_task_list. Begin prompt with [task-N] for one ready unowned task. Never duplicate an assignment.');
    }
    let active = reservations.get(parent);
    if (!active) { active = new Map(); reservations.set(parent, active); }
    if (active.has(task.id)) throw invalid('Specialist already started. Check list_agents and wait_agent.');
    if (active.size >= 3) throw invalid('Three specialists are active. Wait for results before recruiting more.');
    const overlap = (a,b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
    if (task.writeScopeWarnings?.length || [...active.values()].some(scopes =>
      scopes.some(a => task.writeScopes.some(b => overlap(a,b))))) {
      throw invalid('Overlapping write scopes. Wait for the first writer or split ownership.');
    }
    active.set(task.id, task.writeScopes);
    const clear = () => active.delete(task.id);
    const prompt = [
      'HLabs Team · ' + task.id + ' · ' + task.subject,
      task.description,
      'Dependencies: ' + (task.blockedBy.join(', ') || 'none'),
      'Declared write scopes: ' + (task.writeScopes.join(', ') || 'none declared'),
      'Lead handoff:', args.prompt,
    ].join('\n');
    let activation;
    try {
      signal.throwIfAborted();
      activation = await start(prompt);
    } catch (error) {
      clear();
      throw error;
    }
    // Bind only AFTER DSH acknowledges a real child. The task service checks
    // ancestry and revision. One-shot workers claim for themselves instead.
    try {
      if (board.isEnabled(parent)) {
        const current = board.getTask(parent, task.id);
        if (current.ready && current.revision === task.revision && !current.ownerId) {
          await board.updateTask(parent, {
            taskId:task.id, expectedRevision:current.revision, action:'reassign', owner:activation.childId,
          }, signal);
        }
      }
    } catch {
      // Child may have claimed first. A post-start conflict must never cause
      // the caller to retry activation and duplicate a running specialist.
    }
    async function releaseFailedRun() {
      if (!board.isEnabled(parent)) return;
      const current = board.getTask(parent, task.id);
      if (current.ownerId === activation.childId && current.status === 'in_progress')
        await board.updateTask(parent, {taskId:task.id, expectedRevision:current.revision, action:'release'});
    }
    void activation.result.then(result => {
      if (result.stopReason !== 'completed') return releaseFailedRun();
    }, releaseFailedRun).catch(() => {}).finally(clear);
    return activation;
  };
}

module.exports = { teamGuidance, teamContext, createDispatch };
