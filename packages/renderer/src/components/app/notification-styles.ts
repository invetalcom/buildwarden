import { cn } from "../../lib/cn";

export type NotificationTone = "accent" | "warning" | "danger";

/**
 * One width for every notification, so cards in a stack line up. A stack is 2rem wider than
 * this because of its side padding.
 */
export const NOTIFICATION_WIDTH = "w-[calc(100vw-2rem)] max-w-[28rem]";

/** The shared look of a notification card; the tone only colors its ring and icon. */
export const notificationCardClassName = (tone: NotificationTone) => cn(
  "bg-[var(--ec-panel)] p-2.5 shadow-lg backdrop-blur",
  tone === "accent" && "border-[var(--ec-accent-ring)]",
  tone === "warning" && "border-[var(--ec-warning-ring)]",
  tone === "danger" && "border-[var(--ec-danger-ring)]",
);

export const notificationToneTextClassName = (tone: NotificationTone) => (
  tone === "accent" ? "text-[var(--ec-accent)]" : tone === "warning" ? "text-[var(--ec-warning)]" : "text-[var(--ec-danger)]"
);
