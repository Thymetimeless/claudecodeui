import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const provider = new ClaudeSessionsProvider();
const assistantRow = (uuid: string, content: unknown[]) => ({
  uuid,
  timestamp: '2026-12-15T10:00:00.000Z',
  message: { role: 'assistant', content },
});

test('the advisor call and its answer become a tool call named Advisor and its result', () => {
  const call = provider.normalizeMessage(
    assistantRow('row-1', [{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'advisor', input: {} }]),
    'session-1',
  );
  assert.equal(call.length, 1);
  assert.equal(call[0].kind, 'tool_use');
  assert.equal(call[0].toolName, 'Advisor');
  assert.equal(call[0].toolId, 'srvtoolu_1');

  const redacted = provider.normalizeMessage(
    assistantRow('row-2', [{
      type: 'advisor_tool_result',
      tool_use_id: 'srvtoolu_1',
      content: { type: 'advisor_redacted_result', encrypted_content: 'AAAA' },
    }]),
    'session-1',
  );
  assert.equal(redacted[0].kind, 'tool_result');
  assert.equal(redacted[0].toolId, 'srvtoolu_1');
  assert.match(String(redacted[0].content), /encrypted/);
  assert.equal(redacted[0].isError, false);

  const failed = provider.normalizeMessage(
    assistantRow('row-3', [{
      type: 'advisor_tool_result',
      tool_use_id: 'srvtoolu_2',
      content: { type: 'advisor_tool_result_error', error_code: 'overloaded' },
    }]),
    'session-1',
  );
  assert.equal(failed[0].isError, true);
  assert.match(String(failed[0].content), /overloaded/);
});

test('other server tools are left alone', () => {
  const rows = provider.normalizeMessage(
    assistantRow('row-4', [{ type: 'server_tool_use', id: 'srvtoolu_3', name: 'web_search', input: { query: 'x' } }]),
    'session-1',
  );
  assert.equal(rows.length, 0);
});
