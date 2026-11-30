import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readActivityTimestamps } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';

test('session activity is the newest message, not rows a live CLI appends later', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-activity-'));
  const file = path.join(dir, 's.jsonl');
  try {
    await writeFile(file, [
      JSON.stringify({ type: 'user', timestamp: '2026-11-20T10:00:00.000Z', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-20T10:00:05.000Z', message: { role: 'assistant', content: [] } }),
      JSON.stringify({ type: 'attachment', timestamp: '2026-11-30T07:00:00.000Z', attachment: { type: 'hook_success' } }),
      JSON.stringify({ type: 'last-prompt' }),
      JSON.stringify({ type: 'cost-state' }),
      '',
    ].join('\n'));
    await utimes(file, new Date('2026-11-30T07:07:00Z'), new Date('2026-11-30T07:07:00Z'));
    assert.equal((await readActivityTimestamps(file)).updatedAt, '2026-11-20T10:00:05.000Z');

    await writeFile(file, JSON.stringify({ type: 'cost-state' }) + '\n');
    await utimes(file, new Date('2026-11-30T07:07:00Z'), new Date('2026-11-30T07:07:00Z'));
    assert.equal((await readActivityTimestamps(file)).updatedAt, '2026-11-30T07:07:00.000Z', 'no message: the file time');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
