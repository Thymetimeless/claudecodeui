import { describe, expect, it } from 'vitest';

import { liveStatusText, liveStatusTitle, type LiveStatus } from '@/modules/chat/composer/LiveStatusPill';
import { formatAge, taskStatusLine } from '@/modules/chat/composer/BackgroundTaskViewer';
import { backgroundTaskLabel, describeBackgroundTask } from '@/modules/chat/utils/backgroundTasks';

const status = (over: Partial<LiveStatus>): LiveStatus => ({ live: true, busy: false, expiresAt: null, tasks: [], ...over });

describe('live status pill', () => {
  it('names the process state and its background work', () => {
    expect(liveStatusText(null)).toBe('Sleeping');
    expect(liveStatusText(status({ live: false }))).toBe('Sleeping');
    expect(liveStatusText(status({}))).toBe('Live');
    expect(liveStatusText(status({ tasks: [{ label: 'Shell' }] }))).toBe('Live · 1 shell');
    expect(liveStatusText(status({ tasks: [{ label: 'Shell' }, { label: 'Shell' }, { label: 'Subagent' }] })))
      .toBe('Live · 2 shells · 1 subagent');
  });

  it('says when an idle process closes', () => {
    const now = 1_000_000;
    expect(liveStatusTitle(status({ live: false }), now)).toBe('No live process: the next message starts one');
    expect(liveStatusTitle(status({ busy: true }), now)).toBe('Live process: working');
    expect(liveStatusTitle(status({ tasks: [{ taskType: 'local_bash' }] }), now)).toBe('Live process: background work running');
    expect(liveStatusTitle(status({ expiresAt: now + 29 * 60_000 }), now)).toBe('Live process: closes after 29 min idle');
  });
});

describe('background task labels and viewer text', () => {
  it('names tasks the way Claude Code does', () => {
    expect(backgroundTaskLabel('local_bash')).toBe('Shell');
    expect(backgroundTaskLabel('local_bash', 'Monitor')).toBe('Monitor');
    expect(backgroundTaskLabel('monitor_mcp')).toBe('Monitor');
    expect(backgroundTaskLabel('local_agent')).toBe('Subagent');
    expect(backgroundTaskLabel('local_workflow')).toBe('Workflow');
    expect(backgroundTaskLabel('mcp_task')).toBe('MCP task');
    expect(backgroundTaskLabel('remote_agent')).toBe('Cloud session');
    expect(describeBackgroundTask({ taskId: 'b1', taskType: 'local_bash', description: 'npm test', startedAt: 1 } as never)).toBe('Shell npm test');
  });

  it('builds the viewer status line', () => {
    const now = 10_000_000;
    expect(formatAge(now - 42_000, now)).toBe('42s');
    expect(formatAge(now - 3_900_000, now)).toBe('1h 5m');
    expect(taskStatusLine(null, 'b1')).toBe('Loading… · b1');
    expect(taskStatusLine({ running: true, startedAt: now - 180_000, toolName: 'Bash' } as never, 'b1', now))
      .toBe('Running · started 3m ago · Bash tool · b1');
  });
});
