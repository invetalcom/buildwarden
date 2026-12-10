import type { RunListItem } from "@buildwarden/shared";

/**
 * When a run last changed: its end once it has one. Every list shows this time, so they agree. A run
 * that works again keeps the end of its previous turn, which says nothing about now.
 */
export const runActivityTime = (run: Pick<RunListItem, "status" | "finishedAt" | "updatedAt">): string => {
  const live = run.status === "queued" || run.status === "preparing" || run.status === "running";
  return live ? run.updatedAt : run.finishedAt ?? run.updatedAt;
};

export const formatRunRelativeTime = (dateString: string | null) => {
  if (!dateString) return "just now";
  const diffMinutes = Math.max(0, Math.floor((Date.now() - new Date(dateString).getTime()) / 60000));
  if (diffMinutes < 1) return "just now";
  if (diffMinutes < 60) return `${String(diffMinutes)}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${String(diffHours)}h ago`;
  return `${String(Math.floor(diffHours / 24))}d ago`;
};

export const formatRunDuration = (run: RunListItem) => {
  const start = new Date(run.startedAt ?? run.createdAt).getTime();
  const end = new Date(run.finishedAt ?? run.updatedAt).getTime();
  const totalSeconds = Math.max(0, Math.floor((end - start) / 1000));
  if (totalSeconds < 5) return "< 5s";
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${String(hours)}h ${String(minutes)}m`;
  if (minutes > 0) return `${String(minutes)}m ${String(seconds)}s`;
  return `${String(seconds)}s`;
};

/** First non-empty prompt line, used as a compact detail-page title. */
export const promptTitle = (prompt: string, fallback: string) =>
  prompt.trim().split("\n")[0]?.trim() || fallback;
