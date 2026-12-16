import type { ChildProcess } from "node:child_process";

export const MAX_CAPTURE_CHARS = 1_000_000;
export const TERMINATE_GRACE_MS = 2_000;

export function appendCaptured(current: string, chunk: string, limit = MAX_CAPTURE_CHARS): string {
  const marker = "\n[truncated]";
  if (chunk.length === 0 || current.endsWith(marker)) return current;
  if (current.length >= limit) return `${current.slice(0, limit)}${marker}`;
  const next = current + chunk;
  return next.length > limit ? `${next.slice(0, limit)}${marker}` : next;
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

export function scheduleKillEscalation(
  child: ChildProcess,
  graceMs = TERMINATE_GRACE_MS,
  onAbandon?: () => void,
): NodeJS.Timeout {
  const timer = setTimeout(() => {
    if (isRunning(child)) child.kill("SIGKILL");
    if (onAbandon !== undefined) {
      const abandonTimer = setTimeout(onAbandon, graceMs);
      abandonTimer.unref?.();
    }
  }, graceMs);
  timer.unref?.();
  return timer;
}
