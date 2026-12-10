import { AlertTriangle, X } from "lucide-react";

/** Why the last submission failed, above the composer's footer row. The draft stays in the composer. */
export function ComposerErrorNotice({ message, onDismiss }: { message: string | null; onDismiss: () => void }) {
  if (!message) return null;
  return (
    <div role="alert" className="mx-2 mb-1 flex items-start gap-1.5 rounded-md bg-[var(--ec-danger-soft)] px-2 py-1 text-xs leading-5 text-[var(--ec-danger)]">
      <AlertTriangle className="mt-[3px] size-3.5 shrink-0" aria-hidden />
      <span className="app-scrollbar max-h-20 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words">{message}</span>
      <button type="button" onClick={onDismiss} aria-label="Dismiss error" title="Dismiss"
        className="-mr-1 shrink-0 rounded p-1 hover:bg-[var(--ec-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ec-ring)]">
        <X className="size-3" aria-hidden />
      </button>
    </div>
  );
}
