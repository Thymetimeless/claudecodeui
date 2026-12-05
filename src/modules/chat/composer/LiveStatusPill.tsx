import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { authenticatedFetch } from '@/shared/api';
import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';
import {
  ComposerMenuHeading,
  ComposerMenuItem,
  ComposerMenuSurface,
} from '@/modules/chat/composer/ComposerMenuPrimitives';
import { BackgroundTaskViewer, formatAge, useTaskViewerHost } from '@/modules/chat/composer/BackgroundTaskViewer';
import { backgroundTimerText } from '@/modules/chat/utils/backgroundTasks';

type LiveTask = { taskId?: string; taskType?: string; label?: string; description?: string; startedAt?: number | null; command?: string };
export type LiveStatus = { live: boolean; busy: boolean; expiresAt: number | null; tasks: LiveTask[] };

const POLL_MS = 5_000;

/** "Live", "Live · 1 shell · 2 subagents" or "Sleeping". */
export function liveStatusText(status: LiveStatus | null): string {
  if (!status?.live) return 'Sleeping';
  const counts = new Map<string, number>();
  for (const task of status.tasks || []) {
    const label = (backgroundTimerText(task.command, task.startedAt ?? undefined) ? 'timer' : task.label || 'Task').toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return 'Live' + [...counts].map(([label, count]) => ` · ${count} ${label}${count > 1 ? 's' : ''}`).join('');
}

/** Tooltip: what the process is doing, or when an idle one closes. */
export function liveStatusTitle(status: LiveStatus, now = Date.now()): string {
  if (!status.live) return 'No live process: the next message starts one';
  if (status.busy) return 'Live process: working';
  if (status.tasks.length) return 'Live process: background work running';
  const minutes = Math.max(1, Math.round(((status.expiresAt || now) - now) / 60_000));
  return `Live process: closes after ${minutes} min idle`;
}

/**
 * Whether the chat's Claude CLI process is still up (it is kept between turns, so the next message
 * starts at once and background work keeps running). Click: a menu with the process state, its
 * background tasks (each opens the task viewer) and Close process. Dot only on phones.
 */
export function LiveStatusPill({ sessionId }: { sessionId: string | null }) {
  const [status, setStatus] = useState<LiveStatus | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [viewer, closeViewer] = useTaskViewerHost();
  const [openTask, setOpenTask] = useState<{ sessionId: string; taskId: string } | null>(null);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close);

  const load = useCallback(async () => {
    if (!sessionId) {
      setStatus(null);
      return;
    }
    try {
      const response = await authenticatedFetch(`/api/providers/claude/live?sessionId=${encodeURIComponent(sessionId)}`);
      setStatus(response.ok ? (await response.json())?.data ?? null : null);
    } catch {
      setStatus(null);
    }
  }, [sessionId]);

  useEffect(() => {
    setStatus(null);
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const closeProcess = async () => {
    const count = status?.tasks?.length ?? 0;
    close();
    if (count && !window.confirm(`Close this chat's Claude process? This also stops ${count} background task${count > 1 ? 's' : ''}.`)) return;
    try {
      const response = await authenticatedFetch('/api/providers/claude/release', { method: 'POST', body: JSON.stringify({ sessionId }) });
      const data = response.ok ? (await response.json())?.data : null;
      if (data && !data.released && data.reason === 'busy') window.alert('Claude is working on a turn. Use Stop to end it first.');
    } catch {
      // the next refresh shows the state
    }
    void load();
  };

  const shown = viewer ?? openTask;
  const viewerNode = shown && (
    <BackgroundTaskViewer
      {...shown}
      onClose={() => {
        closeViewer();
        setOpenTask(null);
      }}
    />
  );
  if (!status) return viewerNode || null;
  const title = liveStatusTitle(status);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          void load();
          setIsOpen((open) => !open);
        }}
        title={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        className={`flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border/60 bg-muted/40 px-2 text-xs font-medium transition-colors hover:bg-muted ${status.live ? 'text-emerald-500' : 'text-muted-foreground'}`}
      >
        {'●'}
        <span className="hidden sm:inline">{liveStatusText(status)}</span>
      </button>
      {isOpen && anchor && createPortal(
        <ComposerMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel="Claude process">
          <ComposerMenuHeading>Claude process</ComposerMenuHeading>
          <ComposerMenuItem
            label={status.live ? (status.busy ? 'Working' : 'Live') : 'Sleeping'}
            description={title}
            isSelected={false}
            role="menuitem"
            onSelect={close}
          />
          {(status.tasks || []).map((task) => (
            <ComposerMenuItem
              key={task.taskId}
              label={backgroundTimerText(task.command, task.startedAt ?? undefined)
                ? `Timer · ${backgroundTimerText(task.command, task.startedAt ?? undefined)}`
                : `${task.label || 'Task'}${task.startedAt ? ` · ${formatAge(task.startedAt)}` : ''}`}
              description={task.description || ''}
              isSelected={false}
              role="menuitem"
              onSelect={() => {
                close();
                if (sessionId && task.taskId) setOpenTask({ sessionId, taskId: task.taskId });
              }}
            />
          ))}
          {status.live && (
            <ComposerMenuItem
              label="Close process"
              description={status.tasks?.length ? 'Also stops the background tasks' : 'Frees its memory; the next message starts a new one'}
              isSelected={false}
              role="menuitem"
              destructive
              onSelect={() => void closeProcess()}
            />
          )}
        </ComposerMenuSurface>,
        document.body,
      )}
      {viewerNode}
    </>
  );
}
