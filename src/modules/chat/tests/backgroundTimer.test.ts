import { describe, expect, it } from 'vitest';

import { backgroundTimerText, describeBackgroundTask } from '@/modules/chat/utils/backgroundTasks';

const START = new Date(2026, 0, 1, 6, 0, 0).getTime();

describe('backgroundTimerText', () => {
  it('reads a leading sleep of a minute or more as a timer with its end time and time left', () => {
    expect(backgroundTimerText('sleep 3700; cd art && agy -p hi', START, START)).toMatch(/^runs .*01.* \(in 1h 2m\)$/);
    expect(backgroundTimerText('sleep 1800 && echo done', START, START)).toMatch(/\(in 30m\)$/);
    expect(backgroundTimerText('  sleep 2m; ls', START, START)).toMatch(/\(in 2m\)$/);
    expect(backgroundTimerText('sleep 1.5h\nls', START, START)).toMatch(/\(in 1h 30m\)$/);
  });

  it('drops the countdown once the end time has passed', () => {
    expect(backgroundTimerText('sleep 600; ls', START, START + 11 * 60_000)).toMatch(/^runs [^(]+$/);
  });

  it('is not a timer for short sleeps, other commands or a sleep later in the line', () => {
    expect(backgroundTimerText('sleep 5; grep x', START, START)).toBeNull();
    expect(backgroundTimerText('ping -n 20 127.0.0.1', START, START)).toBeNull();
    expect(backgroundTimerText('echo; sleep 900', START, START)).toBeNull();
    expect(backgroundTimerText('sleep 3700foo', START, START)).toBeNull();
    expect(backgroundTimerText(undefined, START, START)).toBeNull();
  });

  it('labels a timer task as Timer instead of Shell', () => {
    const task = { taskId: 'b1', toolUseId: 't1', taskType: 'local_bash', description: 'Generate art', startedAt: Date.now(), command: 'sleep 900; gen' };
    expect(describeBackgroundTask(task)).toMatch(/^Timer runs .* · Generate art$/);
    expect(describeBackgroundTask({ ...task, command: 'npm test' })).toBe('Shell Generate art');
  });
});
