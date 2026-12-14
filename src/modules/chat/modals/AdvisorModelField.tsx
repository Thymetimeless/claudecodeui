import { useEffect, useMemo, useState } from 'react';

import { api } from '@/shared/api';
import type { ProviderModelOption } from '@/shared/types';

const CUSTOM = '__custom__';
// Catalog entries that are not a single model, and 1M-context variants.
const NOT_AN_ADVISOR = /^(default|best|opusplan)$|\[1m\]$/;

/**
 * The model of Claude Code's advisor tool (`advisorModel` in the user's Claude
 * settings.json, the key the CLI's /advisor writes). "Off" removes the key and
 * "Custom model ID…" takes any ID. Hidden when the server has no advisor route.
 */
export default function AdvisorModelField({ options }: { options: ProviderModelOption[] }) {
  const [model, setModel] = useState<string | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    api.providers.claudeAdvisor()
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { data?: { model?: string | null } } | null) => {
        if (!cancelled) setModel(body?.data ? body.data.model ?? null : undefined);
      })
      .catch(() => { if (!cancelled) setModel(undefined); });
    return () => { cancelled = true; };
  }, []);

  const choices = useMemo(() => {
    const seen = new Set<string>();
    const list: { value: string; label: string }[] = [];
    for (const option of options) {
      const id = option.cliModel || option.value;
      if (NOT_AN_ADVISOR.test(id) || seen.has(id)) continue;
      seen.add(id);
      const label = option.label || id;
      list.push({ value: id, label: label === id ? id : `${label} · ${id}` });
    }
    if (model && !seen.has(model)) list.push({ value: model, label: model });
    return list;
  }, [options, model]);

  if (model === undefined) return null;

  const save = async (next: string | null) => {
    setSaving(true);
    setError('');
    try {
      const response = await api.providers.setClaudeAdvisor(next);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setModel(next);
    } catch (caught) {
      setError(`Could not save: ${caught instanceof Error ? caught.message : String(caught)}`);
    } finally {
      setSaving(false);
    }
  };

  const onChange = (value: string) => {
    if (value === CUSTOM) {
      const typed = window.prompt('Advisor model ID (for example opus, sonnet or claude-opus-5-5)', model || '');
      if (typed?.trim()) void save(typed.trim());
      return;
    }
    void save(value || null);
  };

  return (
    <div className="shrink-0">
      <label htmlFor="advisor-model" className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
        Advisor
      </label>
      <select
        id="advisor-model"
        value={model ?? ''}
        disabled={saving}
        onChange={(event) => onChange(event.target.value)}
        className="min-h-11 w-full rounded-2xl border border-border/70 bg-background/80 px-3 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
      >
        <option value="">Off</option>
        {choices.map((choice) => (
          <option key={choice.value} value={choice.value}>{choice.label}</option>
        ))}
        <option value={CUSTOM}>Custom model ID…</option>
      </select>
      {/* Phones keep the model list tall: the hint shows from sm up, an error always. */}
      <p className={error ? 'mt-1.5 text-[11px] leading-4 text-red-500' : 'mt-1.5 hidden text-[11px] leading-4 text-muted-foreground sm:block'}>
        {error || 'Saved in the Claude settings.json, so every chat and the terminal use it from the next message.'}
      </p>
    </div>
  );
}
