import type { TFunction } from 'i18next';

import type { BackgroundTaskStatus, BackgroundTaskSummary, ChatMessage, WorkflowAgentProgress } from '@/shared/types';

/**
 * Settles one background task's status from its two sources.
 *
 * The backend's word comes from the history load and settles the task for
 * good once it says anything but `running`: a notification it folded, or a
 * launch whose process is gone. Short of that the live stream is fresher — a
 * `task_notification` lands there before the next history refresh — and the
 * backend's `running` is only what stands when no live event has arrived.
 * Reading the live word first instead let a task the backend knew was
 * orphaned keep spinning on a stale `running` from a run that had ended.
 */
export function resolveBackgroundTaskStatus(
  serverStatus: BackgroundTaskStatus | undefined,
  liveStatus: BackgroundTaskStatus | undefined,
): BackgroundTaskStatus | undefined {
  if (serverStatus && serverStatus !== 'running') {
    return serverStatus;
  }
  return liveStatus ?? serverStatus;
}

/**
 * The status of the background task a transcript row launched, for rows that
 * launched one: a workflow (via `workflow`), an agent (via `subagent`) or any
 * call the live stream reported on (via `taskStatus`). Undefined for a row
 * that launched nothing.
 */
export function readBackgroundTaskStatus(message: ChatMessage): BackgroundTaskStatus | undefined {
  return resolveBackgroundTaskStatus(message.workflow?.status ?? message.subagent?.status, message.taskStatus?.status);
}

/**
 * The id a row's background task can be addressed by: what the live stream
 * named it, else what the launch acknowledgement reported — `taskId` for an
 * agent or workflow, the shell's `backgroundTaskId` for a backgrounded
 * command. Undefined when neither has named it.
 */
export function readBackgroundTaskId(message: ChatMessage): string | undefined {
  if (message.taskStatus?.taskId) {
    return message.taskStatus.taskId;
  }
  // A workflow's acknowledgement names its task; a backgrounded command's
  // names it `backgroundTaskId`; a background agent's carries only `agentId`,
  // which is the same id the SDK's task events use for it.
  const acknowledgement = message.toolResult?.toolUseResult as { taskId?: unknown; backgroundTaskId?: unknown; agentId?: unknown } | undefined;
  const acknowledged = acknowledgement?.taskId ?? acknowledgement?.backgroundTaskId ?? acknowledgement?.agentId;
  return typeof acknowledged === 'string' && acknowledged ? acknowledged : undefined;
}

/** A tool call that launched a background task; its id is what the task's events are keyed by. */
type BackgroundLaunchRow = ChatMessage & { toolId: string };

/** The tool calls in a transcript whose background task is still running, in transcript order. */
export function listRunningBackgroundLaunches(messages: ChatMessage[]): BackgroundLaunchRow[] {
  return messages.filter(
    (message): message is BackgroundLaunchRow =>
      Boolean(message.isToolUse && message.toolId) && readBackgroundTaskStatus(message) === 'running',
  );
}

/** The SDK's task type for what a tool launched, when no live event has said. */
const TASK_TYPE_BY_TOOL: Record<string, string> = { Workflow: 'local_workflow', Bash: 'local_bash' };

/**
 * The background tasks a transcript still has running, in the shape the
 * activity map holds them: what a session shows as background work once its
 * turn ends, until the running-sessions poll reports on it. The rows are the
 * ones the strip lists, minus any whose task nothing has named — those the
 * poll alone can report, and nothing here could stop.
 */
export function collectRunningBackgroundTasks(messages: ChatMessage[]): BackgroundTaskSummary[] {
  const tasks: BackgroundTaskSummary[] = [];
  for (const message of listRunningBackgroundLaunches(messages)) {
    const taskId = readBackgroundTaskId(message);
    if (!taskId) {
      continue;
    }
    const live = message.taskStatus;
    const workflowName = live?.workflowName ?? message.workflow?.name;
    tasks.push({
      taskId,
      toolUseId: message.toolId,
      taskType: live?.taskType ?? TASK_TYPE_BY_TOOL[message.toolName ?? ''] ?? 'local_agent',
      description: live?.description ?? message.subagent?.description ?? '',
      ...(workflowName ? { workflowName } : {}),
      // The call is the launch: the SDK's start event follows it within the
      // same second.
      startedAt: new Date(message.timestamp).getTime(),
      ...(message.toolName === 'Bash' ? { command: readBashCommand(message) } : {}),
    });
  }
  return tasks;
}

/** `1m 5s`, the way the CLI prints a task's elapsed time. */
export function formatTaskDuration(durationMs: number): string {
  const seconds = Math.round(durationMs / 1_000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/**
 * The agent a running workflow is on: the running one it spawned last, by
 * the SDK's start time. Undefined between agents and before the first.
 */
export function findCurrentWorkflowAgent(agents: WorkflowAgentProgress[] | undefined): WorkflowAgentProgress | undefined {
  let current: WorkflowAgentProgress | undefined;
  for (const agent of agents ?? []) {
    if (agent.state === 'running' && (!current || (agent.startedAt ?? 0) >= (current.startedAt ?? 0))) {
      current = agent;
    }
  }
  return current;
}

/**
 * What to call a workflow agent: the label the script gave it, else the head
 * of its prompt, else its id — and for a queued slot with none of those, its
 * place in the run.
 */
export function describeWorkflowAgent(agent: Pick<WorkflowAgentProgress, 'index' | 'label' | 'agentId' | 'promptPreview'>): string {
  if (agent.label) {
    return agent.label;
  }
  const promptHead = agent.promptPreview?.split('\n', 1)[0]?.trim();
  if (promptHead) {
    return promptHead.length > 80 ? `${promptHead.slice(0, 79)}…` : promptHead;
  }
  return agent.agentId ?? `#${agent.index + 1}`;
}

/**
 * The tasks a session runs for itself. A workflow agent's own backgrounded
 * commands are listed too (so they can be stopped), but they are that agent's
 * business; the session's work is the workflow. Only when nothing but nested
 * tasks remain are they what is running.
 */
export function ownBackgroundTasks(allTasks: BackgroundTaskSummary[]): BackgroundTaskSummary[] {
  const own = allTasks.filter((task) => !task.nested);
  return own.length > 0 ? own : allTasks;
}

const TASK_LABELS: Record<string, string> = {
  local_bash: 'Shell', monitor_mcp: 'Monitor', monitor_ws: 'Monitor', local_agent: 'Subagent',
  local_workflow: 'Workflow', mcp_task: 'MCP task', in_process_teammate: 'Teammate', remote_agent: 'Cloud session',
  dream: 'Dream', auto_mode_scan: 'Auto-mode scan', post_turn_memory: 'Memory save',
};

/**
 * Claude Code's name for a background task: Shell, Monitor, Subagent, Workflow, MCP task, ... A Monitor
 * tool call runs as a `local_bash` task, so the tool name, when known, tells it apart from a shell.
 */
export function backgroundTaskLabel(taskType?: string | null, toolName?: string | null): string {
  if (toolName === 'Monitor' || taskType === 'monitor_mcp' || taskType === 'monitor_ws') return 'Monitor';
  if (toolName === 'Bash') return 'Shell';
  if (toolName === 'Workflow') return 'Workflow';
  return (taskType && TASK_LABELS[taskType]) || 'Subagent';
}

/** The command a Bash launch row ran, or undefined. */
function readBashCommand(message: ChatMessage): string | undefined {
  let input: unknown = message.toolInput;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { return undefined; }
  }
  const command = input && typeof input === 'object' ? (input as { command?: unknown }).command : undefined;
  return typeof command === 'string' ? command : undefined;
}

/**
 * A background command that starts with `sleep N` (at least a minute) is a timer, not work: Claude
 * waiting for a quota reset, say. Returns "runs 07:15 (in 52m)" for one, null for anything else.
 */
export function backgroundTimerText(command: string | undefined, startedAt: number | undefined, now = Date.now()): string | null {
  const match = typeof command === 'string' ? /^\s*sleep\s+(\d+(?:\.\d+)?)([smh]?)\s*(?:;|&&|\n|$)/.exec(command) : null;
  if (!match || !startedAt) return null;
  const seconds = Number.parseFloat(match[1]) * (match[2] === 'h' ? 3600 : match[2] === 'm' ? 60 : 1);
  if (seconds < 60) return null;
  const at = startedAt + seconds * 1000;
  const left = Math.ceil((at - now) / 60_000);
  const time = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `runs ${time}${left > 0 ? ` (in ${left < 60 ? `${left}m` : `${Math.floor(left / 60)}h ${left % 60}m`})` : ''}`;
}

/** One background task by kind and name: "Workflow audit", "Subagent Survey the repo", "Shell npm test". */
export function describeBackgroundTask(task: BackgroundTaskSummary, _t?: TFunction): string {
  const timer = backgroundTimerText(task.command, task.startedAt);
  if (timer) return `Timer ${timer} · ${task.description}`;
  const name = task.taskType === 'local_workflow' ? task.workflowName ?? task.description : task.description;
  return [backgroundTaskLabel(task.taskType), name].filter(Boolean).join(' ');
}
