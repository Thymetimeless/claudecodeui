import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { claudeAdvisorService, isValidAdvisorModel } from '@/modules/providers/list/claude/claude-advisor.js';

async function withConfigDir(run: (file: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-advisor-test-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    await run(path.join(dir, 'settings.json'));
  } finally {
    if (previous === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = previous;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('advisor model is read from and written to settings.json, keeping the other keys', async () => {
  await withConfigDir(async (file) => {
    assert.equal(await claudeAdvisorService.getModel(), null);
    fs.writeFileSync(file, '﻿{\n  "model": "haiku",\n  "advisorModel": "opus"\n}\n');
    assert.equal(await claudeAdvisorService.getModel(), 'opus');
    await claudeAdvisorService.setModel('claude-sonnet-5-5');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'haiku', advisorModel: 'claude-sonnet-5-5' });
    await claudeAdvisorService.setModel(null);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'haiku' });
  });
});

test('a settings file that does not parse is never overwritten', async () => {
  await withConfigDir(async (file) => {
    fs.writeFileSync(file, '{ "broken": ');
    await assert.rejects(claudeAdvisorService.setModel('opus'));
    assert.equal(fs.readFileSync(file, 'utf8'), '{ "broken": ');
  });
});

test('advisor model IDs are checked', () => {
  for (const ok of ['opus', 'claude-opus-5-5', 'opus[1m]', 'us.anthropic.claude-opus-5-5']) {
    assert.equal(isValidAdvisorModel(ok), true, ok);
  }
  for (const bad of ['', ' opus', 'op us', 'x"; rm', 42, null]) {
    assert.equal(isValidAdvisorModel(bad), false, String(bad));
  }
});
