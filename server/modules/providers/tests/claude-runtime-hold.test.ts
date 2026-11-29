import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  getClaudeSDKLiveStatus,
  getClaudeSDKTaskDetail,
  releaseClaudeSDKSession,
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
  stopClaudeSDKTask,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * The runtime keeps the CLI's stdin open after a turn's `result` while the
 * turn's background work is outstanding, and afterwards keeps the process for
 * the session's next message (keepalive) until it has been idle for
 * CLOUDCLI_CLAUDE_KEEPALIVE_MS. These drive `queryClaudeSDK` with a scripted SDK stream — the
 * seam is `context.createQuery` — and watch the held prompt stream: the CLI
 * exits when it ends, so "released" is the whole outcome.
 */

const SESSION_ID = 'app-hold-session';
const NATIVE_ID = 'native-hold-session';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  stopped: string[];
  /** Every message the CLI read from its stdin. */
  prompts: Array<Record<string, unknown>>;
};

/** A stand-in for the SDK query: yields what the test emits, and reads the held prompt to notice its release. */
function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  const stopped: string[] = [];
  const prompts: Array<Record<string, unknown>> = [];

  const script: Scripted = {
    emit: (message) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    stopped,
    prompts,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const message of prompt) { prompts.push(message as Record<string, unknown>); }
      released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => { stopped.push(taskId); },
    });
  };

  return { createQuery, script };
}

async function withRun(
  runTest: (context: { script: Scripted; sent: NormalizedMessage[]; done: Promise<unknown> }) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };

  try {
    const done = queryClaudeSDK('hello', { sessionId: SESSION_ID, cwd }, writer as never, context);
    await runTest({ script, sent, done });
    script.end();
    await done;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

// A fixed settle can be too short on a loaded machine; the supersede tests
// wait for the run to have actually processed its turn instead.
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const ack = (id: string, text: string, toolUseResult: Record<string, unknown>) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  tool_use_result: toolUseResult,
});
const taskStarted = (taskId: string, toolUseId: string, taskType: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, description: `Task ${taskId}`, task_type: taskType,
});
const taskNotification = (taskId: string, toolUseId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, status, summary: `Task ${taskId} ${status}`, output_file: '',
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'launched', duration_ms: 1, num_turns: 1 });

test('stopping the last outstanding task leaves the process idle for the next message', async () => {
  await withRun(async ({ script, sent, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));

    // The turn is over for the client, the process is held for the workflow.
    assert.ok(sent.some((message) => message.kind === 'complete'));
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => [entry.sessionId, entry.tasks.map((task) => task.taskId)]), [[SESSION_ID, ['wf1']]]);
    assert.equal(script.released(), false, 'stdin stays open while the workflow runs');

    // The user stops it. The CLI answers with a `stopped` notification and
    // pushes no follow-up turn, so nothing else would ever end the hold.
    assert.equal(await stopClaudeSDKTask(SESSION_ID, 'wf1'), true);
    assert.deepEqual(script.stopped, ['wf1']);
    script.emit(taskNotification('wf1', 'toolu_wf', 'stopped'));
    await settle();

    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
    assert.equal(script.released(), false, 'nothing is outstanding: the process waits for the next message');
    const status = getClaudeSDKLiveStatus(SESSION_ID);
    assert.equal(status.live, true);
    assert.equal(status.busy, false);
    assert.ok(status.expiresAt && status.expiresAt > Date.now(), 'an idle process has a close time');
    void done;
  });
});

test('a task that reported completed keeps the hold for the turn that relays its result', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
    script.emit(result());
    await settle();

    // Completed, unlike stopped, is followed by a turn the CLI pushes to relay
    // the result; closing stdin at the notification would cut it short.
    script.emit(taskNotification('wf1', 'toolu_wf', 'completed'));
    await settle();
    assert.equal(script.released(), false);

    script.emit(result());
    await settle();
    assert.equal(script.released(), false, 'after the follow-up turn the process waits for the next message');
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  });
});

test('an agent that ran in the foreground and settled before the result holds nothing in the background', async () => {
  await withRun(async ({ script }) => {
    // An Agent call without `run_in_background` is scored as background by
    // the static rule, but the CLI ran it in the foreground: its task started
    // and settled before the turn ended. The task events know that.
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'Return the word FOUR', subagent_type: 'general-purpose' }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(ack('toolu_agent', 'FOUR', { status: 'completed', agentId: 'a1' }));
    script.emit(result());
    await settle();

    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
    assert.equal(getClaudeSDKLiveStatus(SESSION_ID).tasks.length, 0, 'nothing is outstanding');
    assert.equal(script.released(), false, 'the idle process is kept for the next message');
  });
});

test('a new turn that needs a new process stops the held tasks before letting it go', async () => {
  // Two runs on one session, each with its own scripted CLI: the first is
  // held for a background agent, the second is the user's next message. The
  // scripted query cannot switch a live process (no setModel), so the second
  // message needs a new process.
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const first = createScriptedQuery();
  const second = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: Omit<ProviderRuntimeContext, 'createQuery'> = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };

  try {
    const firstRun = queryClaudeSDK('start an agent', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: first.createQuery });
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
    first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    first.script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
    first.script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    assert.equal(first.script.released(), false, 'the first process is held for its agent');

    // Closing stdin alone would leave the CLI waiting for the agent, so the
    // superseded process would live on next to the new one for as long as
    // the agent runs. The stop has to reach it before stdin ends, because the
    // SDK drops control requests written to an ended stdin.
    const secondRun = queryClaudeSDK('Continue', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: second.createQuery });
    await waitFor(() => first.script.released());
    assert.deepEqual(first.script.stopped, ['a1'], 'the held process is told to stop its agent');
    assert.equal(first.script.released(), true, 'and is then let go');
    assert.deepEqual(second.script.stopped, [], 'the new process is untouched');

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    first.script.end();
    await firstRun;
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a held process is still let go when stopping its tasks throws', async () => {
  // Stopping is best effort; a stop that throws on the spot must not keep the
  // held process alive or take the new turn down with it.
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const first = createScriptedQuery();
  const second = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: Omit<ProviderRuntimeContext, 'createQuery'> = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };
  const throwingStop: NonNullable<ProviderRuntimeContext['createQuery']> = (options) =>
    Object.assign(first.createQuery(options), {
      stopTask: () => { throw new Error('stop failed'); },
    });

  try {
    const firstRun = queryClaudeSDK('start an agent', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: throwingStop });
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
    first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    first.script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
    first.script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    assert.equal(first.script.released(), false, 'the first process is held for its agent');

    const secondRun = queryClaudeSDK('Continue', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: second.createQuery });
    await waitFor(() => first.script.released());
    assert.equal(first.script.released(), true, 'the held process is let go anyway');

    first.script.end();
    await firstRun;
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    await waitFor(() => second.script.released());
    assert.equal(second.script.released(), true, 'the new turn ran to completion');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a turn whose tool emits no task events still holds on the static rule', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
    script.emit(ack('toolu_monitor', 'Monitor started', {}));
    script.emit(result());
    await settle();

    assert.equal(script.released(), false, 'Monitor reports no task, so the launch rule decides');
  });
});

test('the next message runs in the live process and keeps its background work', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const first = createScriptedQuery();
  const switched: string[] = [];
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    // A CLI that can switch model, permission mode and effort in place.
    createQuery: (options) => Object.assign(first.createQuery(options), {
      setModel: async (model?: string) => { switched.push(`model:${model}`); },
      setPermissionMode: async (mode: string) => { switched.push(`mode:${mode}`); },
      applyFlagSettings: async (settings: Record<string, unknown>) => { switched.push(`effort:${String(settings.effortLevel)}`); },
    }),
  };
  const noNewProcess: NonNullable<ProviderRuntimeContext['createQuery']> = () => { throw new Error('a new process was started'); };

  try {
    const firstRun = queryClaudeSDK('start a shell', { sessionId: SESSION_ID, cwd }, writer as never, context);
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_bash', 'Bash', { command: 'sleep 60', run_in_background: true }));
    first.script.emit(taskStarted('b1', 'toolu_bash', 'local_bash'));
    first.script.emit(ack('toolu_bash', 'Command running in background', { backgroundTaskId: 'b1' }));
    first.script.emit(result());
    await waitFor(() => sent.filter((message) => message.kind === 'complete').length === 1);
    assert.deepEqual(getClaudeSDKLiveStatus(SESSION_ID).tasks.map((task) => task.taskType), ['local_bash']);

    const secondRun = queryClaudeSDK('next', { sessionId: SESSION_ID, cwd, model: 'opus', permissionMode: 'acceptEdits' }, writer as never, { ...context, createQuery: noNewProcess });
    await waitFor(() => first.script.prompts.length === 2);
    assert.deepEqual(first.script.stopped, [], 'the shell keeps running');
    assert.equal(first.script.released(), false);
    assert.ok(switched.includes('mode:acceptEdits'), 'the permission mode is switched in place');
    assert.ok(switched.some((entry) => entry.startsWith('model:')), 'the model is switched in place');
    assert.equal(getClaudeSDKLiveStatus(SESSION_ID).busy, true);

    first.script.emit(init());
    first.script.emit(result());
    await secondRun;
    assert.equal(sent.filter((message) => message.kind === 'complete').length, 2, 'the continued turn reports its own end');
    assert.equal(getClaudeSDKLiveStatus(SESSION_ID).busy, false);

    first.script.emit(taskNotification('b1', 'toolu_bash', 'stopped'));
    first.script.end();
    await firstRun;
    assert.equal(getClaudeSDKLiveStatus(SESSION_ID).live, false, 'no process, no live status');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

/** A scripted CLI that can also switch model, permission mode and effort in place. */
function switchableContext(first: ReturnType<typeof createScriptedQuery>, sent: NormalizedMessage[]): ProviderRuntimeContext {
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  void sent;
  return {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery: (options) => Object.assign(first.createQuery(options), {
      setModel: async () => {},
      setPermissionMode: async () => {},
      applyFlagSettings: async () => {},
    }),
  };
}
const noNewProcess: NonNullable<ProviderRuntimeContext['createQuery']> = () => { throw new Error('a new process was started'); };
const silentWriter = { send: () => {}, setSessionId: () => {}, userId: null };

test('prewarm: an opened chat gets its process before the first message, which goes into it', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const first = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const context = switchableContext(first, sent);
  try {
    const warmRun = queryClaudeSDK('', { sessionId: SESSION_ID, cwd, prewarm: true }, silentWriter as never, context);
    await waitFor(() => getClaudeSDKLiveStatus(SESSION_ID).live);
    assert.equal(getClaudeSDKLiveStatus(SESSION_ID).busy, false, 'a warm process is idle');
    assert.equal(first.script.prompts.length, 0, 'nothing was sent to the CLI yet');

    // Opening the chat again does not start another process.
    await queryClaudeSDK('', { sessionId: SESSION_ID, cwd, prewarm: true }, silentWriter as never, { ...context, createQuery: noNewProcess });

    const sendRun = queryClaudeSDK('hi', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: noNewProcess });
    await waitFor(() => first.script.prompts.length === 1);
    first.script.emit(init());
    first.script.emit(result());
    await sendRun;
    assert.equal(sent.filter((message) => message.kind === 'complete').length, 1, 'the first message reports its end');

    first.script.end();
    await warmRun;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('prewarm: a new chat takes the spare process with its first message', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const spare = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const context = switchableContext(spare, sent);
  const NEW_ID = 'app-new-chat';
  try {
    const spareRun = queryClaudeSDK('', { cwd, prewarm: true }, silentWriter as never, context);
    await waitFor(() => spare.script.released() === false && spare.script.prompts.length === 0);
    await settle();
    // The CLI announces its session id while it starts (its SessionStart hooks); the spare must not
    // register under it.
    spare.script.emit({ type: 'system', subtype: 'hook_started', session_id: NATIVE_ID, hook_event: 'SessionStart' });
    await settle();
    assert.equal(getClaudeSDKLiveStatus(NATIVE_ID).live, false, 'a spare is not a session of its own');

    const sendRun = queryClaudeSDK('hello', { sessionId: NEW_ID, cwd }, writer as never, { ...context, createQuery: noNewProcess });
    await waitFor(() => spare.script.prompts.length === 1);
    assert.equal(getClaudeSDKLiveStatus(NEW_ID).live, true, 'the new chat owns the spare now');
    spare.script.emit(init());
    spare.script.emit(result());
    await sendRun;
    assert.equal(sent.filter((message) => message.kind === 'complete').length, 1);

    spare.script.end();
    await spareRun;
    assert.equal(getClaudeSDKLiveStatus(NEW_ID).live, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('task viewer: a background shell shows its label and command; Close process releases the idle process', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const first = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const context = switchableContext(first, sent);
  try {
    const run = queryClaudeSDK('start a shell', { sessionId: SESSION_ID, cwd }, writer as never, context);
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_bash', 'Bash', { command: 'npm test', description: 'Run the tests', run_in_background: true }));
    first.script.emit(taskStarted('b1', 'toolu_bash', 'local_bash'));
    first.script.emit(ack('toolu_bash', 'Command running in background', { backgroundTaskId: 'b1' }));
    first.script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));

    const status = getClaudeSDKLiveStatus(SESSION_ID);
    assert.deepEqual(status.tasks.map((task) => [task.taskId, task.label]), [['b1', 'Shell']]);
    const detail = await getClaudeSDKTaskDetail(SESSION_ID, 'b1');
    assert.equal(detail.label, 'Shell');
    assert.equal(detail.command, 'npm test');
    assert.equal(detail.toolName, 'Bash');
    assert.equal(detail.running, true);

    const released = releaseClaudeSDKSession(SESSION_ID);
    assert.deepEqual(released, { released: true, stoppedTasks: 1 });
    assert.deepEqual(first.script.stopped, ['b1'], 'its background task is stopped');
    await waitFor(() => first.script.released());
    first.script.end();
    await run;
    assert.equal(releaseClaudeSDKSession(SESSION_ID).reason, 'not-live');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
