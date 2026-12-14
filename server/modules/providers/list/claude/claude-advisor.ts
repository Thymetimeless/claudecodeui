import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * The model of Claude Code's advisor tool: `advisorModel` in the user's Claude
 * settings file (`$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json`),
 * the same key the CLI's `/advisor` command writes. Chats started from the UI
 * load that file, so the value applies to them from their next message.
 */
const settingsPath = (): string =>
  path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'), 'settings.json');

// Aliases (`opus`), full IDs (`claude-opus-5-5`), a `[1m]` suffix or a provider path; no spaces or quotes.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,119}$/;

export const isValidAdvisorModel = (value: unknown): value is string =>
  typeof value === 'string' && MODEL_ID.test(value);

async function readSettings(file: string): Promise<Record<string, unknown>> {
  let text = '';
  try {
    text = (await fs.readFile(file, 'utf8')).replace(/^﻿/, '');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  // A file that does not parse throws here, so it is never overwritten.
  const settings: unknown = text.trim() ? JSON.parse(text) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error(`${file} is not a JSON object.`);
  }
  return settings as Record<string, unknown>;
}

export const claudeAdvisorService = {
  async getModel(): Promise<string | null> {
    const value = (await readSettings(settingsPath())).advisorModel;
    return typeof value === 'string' && value ? value : null;
  },

  /** `null` removes the key (advisor off). The file is rewritten in place, so a symlinked settings.json stays linked. */
  async setModel(model: string | null): Promise<string | null> {
    const file = settingsPath();
    const settings = await readSettings(file);
    if (model === null) {
      delete settings.advisorModel;
    } else {
      settings.advisorModel = model;
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    return model;
  },
};
