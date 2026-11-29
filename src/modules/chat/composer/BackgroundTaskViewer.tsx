import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import { authenticatedFetch } from '@/shared/api';

export type TaskDetail = {
  taskId: string;
  running: boolean;
  taskType: string | null;
  toolName: string | null;
  label: string;
  description: string | null;
  command: string | null;
  prompt: string | null;
  startedAt: number | null;
  output: string | null;
  truncated: boolean;
};

export type TaskViewerRequest = { sessionId: string; taskId: string; reveal?: () => void };

const POLL_MS = 2_000;
const openers = new Set<(request: TaskViewerRequest) => void>();

/**
 * Opens the background task viewer of the composer's live status pill. Returns false when no pill
 * is mounted (another provider, or no session), so the caller can fall back to its own action.
 */
export function openBackgroundTaskViewer(request: TaskViewerRequest): boolean {
  openers.forEach((open) => open(request));
  return openers.size > 0;
}

/** Lets a host (the live status pill) receive open requests from anywhere in the chat. */
export function useTaskViewerHost(): [TaskViewerRequest | null, () => void] {
  const [request, setRequest] = useState<TaskViewerRequest | null>(null);
  useEffect(() => {
    openers.add(setRequest);
    return () => {
      openers.delete(setRequest);
    };
  }, []);
  return [request, () => setRequest(null)];
}

/** "42s", "3m", "1h 5m". */
export function formatAge(startedAt: number | null, now = Date.now()): string {
  if (!startedAt) return '';
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/** The status line under the title: "Running · started 42s ago · Bash tool · b1a2c3". */
export function taskStatusLine(detail: TaskDetail | null, taskId: string, now = Date.now()): string {
  if (!detail) return `Loading… · ${taskId}`;
  return [
    detail.running ? 'Running' : 'Finished',
    detail.startedAt ? `started ${formatAge(detail.startedAt, now)} ago` : '',
    detail.toolName ? `${detail.toolName} tool` : '',
    taskId,
  ].filter(Boolean).join(' · ');
}

/**
 * What a background task is and its output so far: the command (shell, monitor) or prompt
 * (subagent), the tail of the CLI's output file (refreshed every 2 s), Stop and Show in chat.
 */
export function BackgroundTaskViewer({ sessionId, taskId, reveal, onClose }: TaskViewerRequest & { onClose: () => void }) {
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const outputRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await authenticatedFetch(
          `/api/providers/claude/task?sessionId=${encodeURIComponent(sessionId)}&taskId=${encodeURIComponent(taskId)}`,
        );
        const data = response.ok ? (await response.json())?.data ?? null : null;
        if (!active) return;
        if (data) setDetail(data);
        setError(response.ok ? null : 'Could not load this task.');
      } catch {
        if (active) setError('Could not load this task.');
      }
    };
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('keydown', onKey);
    };
  }, [sessionId, taskId, onClose]);

  useEffect(() => {
    const box = outputRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [detail?.output]);

  const stop = async () => {
    setStopping(true);
    try {
      await authenticatedFetch('/api/providers/claude/stop-task', { method: 'POST', body: JSON.stringify({ sessionId, taskId }) });
    } catch {
      // the next refresh shows whether it stopped
    }
    setStopping(false);
  };
  const code = detail?.command || detail?.prompt;

  return createPortal(
    <div
      role="presentation"
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, zIndex: 120, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Background task"
        onClick={(event) => event.stopPropagation()}
        style={{ width: '100%', maxWidth: 720, maxHeight: '85vh' }}
        className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl"
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="rounded-md border border-border px-2 py-0.5 text-xs font-semibold">{detail?.label || 'Task'}</span>
          <span className="min-w-0 flex-1 truncate text-sm font-medium" title={detail?.description || ''}>{detail?.description || taskId}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            title="Close (Esc)"
            className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-3 py-2 text-xs">
          <p className="text-muted-foreground">{taskStatusLine(detail, taskId)}</p>
          {error && <p className="mt-1 text-destructive">{error}</p>}
          {code && (
            <>
              <p className="mt-2 font-semibold uppercase tracking-wide text-muted-foreground">{detail?.command ? 'Command' : 'Prompt'}</p>
              <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-background p-2 font-mono">{code}</pre>
            </>
          )}
          <p className="mt-2 font-semibold uppercase tracking-wide text-muted-foreground">{detail?.truncated ? 'Output (last 32 KB)' : 'Output'}</p>
          <pre
            ref={outputRef}
            style={{ maxHeight: '45vh' }}
            className="mt-1 min-h-0 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-background p-2 font-mono"
          >
            {detail?.output || (detail ? 'No output yet.' : '…')}
          </pre>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border px-3 py-2">
          {reveal && (
            <button
              type="button"
              onClick={() => {
                onClose();
                reveal();
              }}
              className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted"
            >
              Show in chat
            </button>
          )}
          {detail?.running && (
            <button
              type="button"
              disabled={stopping}
              onClick={() => void stop()}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-destructive hover:bg-muted"
            >
              {stopping ? 'Stopping…' : 'Stop task'}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
