import type { HTMLAttributes, ReactNode } from "react";
import { X, type LucideIcon } from "lucide-react";
import { cn } from "../../lib/cn";
import { notificationToneTextClassName, type NotificationTone } from "./notification-styles";

export const NotificationIcon = ({ tone, icon: Icon }: { tone: NotificationTone; icon: LucideIcon }) => (
  <div className={cn(
    "shrink-0 rounded-md p-1.5",
    tone === "accent" && "bg-[var(--ec-accent-soft)]",
    tone === "warning" && "bg-[var(--ec-warning-soft)]",
    tone === "danger" && "bg-[var(--ec-danger-soft)]",
    notificationToneTextClassName(tone),
  )}>
    <Icon className="h-3.5 w-3.5" aria-hidden />
  </div>
);

export const NotificationDismissButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button
    type="button"
    className="-mr-1 -mt-1 shrink-0 rounded-md p-1 text-[var(--ec-muted)] transition hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
    onClick={onClick}
    aria-label={label}
  >
    <X className="h-3.5 w-3.5" />
  </button>
);

type NotificationStackProps = HTMLAttributes<HTMLDivElement> & {
  edge: "top" | "bottom";
  children: ReactNode;
};

/**
 * A column of notifications pinned to the top or bottom right corner. Each stack takes at most 30%
 * of the window height and scrolls beyond that, so the top and bottom stacks never reach each
 * other. The stack itself lets clicks through; only its cards take them. The scrollbar's gutter is
 * always kept, so cards keep their width when a stack starts to scroll.
 */
export const NotificationStack = ({ edge, className, children, ...props }: NotificationStackProps) => (
  <div
    {...props}
    data-notification-stack={edge}
    className={cn(
      "app-scrollbar pointer-events-none fixed right-0 flex max-h-[30dvh] w-screen max-w-[30rem] flex-col gap-1.5 overflow-y-auto px-4 py-2 [scrollbar-gutter:stable] *:pointer-events-auto *:shrink-0",
      edge === "top" ? "top-10 z-[20050]" : "bottom-6 z-[20040]",
      className,
    )}
  >
    {children}
  </div>
);
