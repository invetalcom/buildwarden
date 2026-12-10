import { APP_LOCALE } from "@buildwarden/shared";
import type { RunNoteRecord, RunNoteStatus } from "@buildwarden/shared";
import { Check, Pencil, Plus, StickyNote, Trash2, X } from "lucide-react";
import { Spinner } from "../ui/motion";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { cn } from "../../lib/cn";

function RunNoteCard({
  note,
  busy,
  editing,
  editDraft,
  onEditDraftChange,
  onStartEditing,
  onCancelEditing,
  onSave,
  onStatusChange,
  onDelete,
}: Readonly<{
  note: RunNoteRecord;
  busy: boolean;
  editing: boolean;
  editDraft: string;
  onEditDraftChange: (value: string) => void;
  onStartEditing: (note: RunNoteRecord) => void;
  onCancelEditing: () => void;
  onSave: (note: RunNoteRecord) => void | Promise<void>;
  onStatusChange: (note: RunNoteRecord, status: RunNoteStatus) => void | Promise<void>;
  onDelete: (noteId: string) => void | Promise<void>;
}>) {
  const isClosed = note.status === "closed";
  const trimmedEditDraft = editDraft.trim();
  const createdLabel = new Date(note.createdAt).toLocaleString(APP_LOCALE);
  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2.5",
        isClosed ? "border-[var(--ec-border)] bg-[var(--ec-panel)]" : "border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)]",
        isClosed && !editing ? "opacity-75" : "",
      )}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Badge tone={isClosed ? "neutral" : "completed"} className="px-1.5 py-0 text-[9px]">
              {note.status}
            </Badge>
            <span className="truncate text-[10px] text-[var(--ec-muted)]">{createdLabel}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {editing ? (
            <>
              <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-[var(--ec-accent)] hover:bg-[var(--ec-accent-soft)] hover:text-[var(--ec-accent-strong)]" disabled={busy || !trimmedEditDraft} onClick={() => void onSave(note)}>
                {busy ? <Spinner className="mr-1 h-3 w-3" aria-hidden /> : <Check className="mr-1 h-3 w-3" aria-hidden />}
                Save
              </Button>
              <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-[var(--ec-muted)] hover:text-[var(--ec-text)]" disabled={busy} onClick={onCancelEditing}>
                <X className="mr-1 h-3 w-3" aria-hidden />
                Cancel
              </Button>
            </>
          ) : (
            <>
              <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-[var(--ec-muted)] hover:text-[var(--ec-text)]" disabled={busy} onClick={() => onStartEditing(note)} title="Edit note" aria-label="Edit note">
                <Pencil className="h-3 w-3" aria-hidden />
              </Button>
              <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-[var(--ec-muted)] hover:text-[var(--ec-text)]" disabled={busy} onClick={() => void onStatusChange(note, isClosed ? "open" : "closed")}>
                <Check className="mr-1 h-3 w-3" aria-hidden />
                {isClosed ? "Reopen" : "Close"}
              </Button>
              <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-[var(--ec-danger)] hover:bg-[var(--ec-danger-soft)] hover:text-[var(--ec-danger-strong)]" disabled={busy} onClick={() => void onDelete(note.id)} title="Delete note">
                <Trash2 className="h-3 w-3" aria-hidden />
              </Button>
            </>
          )}
        </div>
      </div>
      {editing ? (
        <Textarea value={editDraft} onChange={(event) => onEditDraftChange(event.target.value)} className="min-h-24 resize-y leading-relaxed" autoFocus />
      ) : (
        <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--ec-text)]">{note.content}</p>
      )}
    </div>
  );
}

export function RunNotesPanel({
  notes,
  openNotes,
  closedNotes,
  draft,
  editDraft,
  busyNoteId,
  editingNoteId,
  onDraftChange,
  onEditDraftChange,
  onAdd,
  onStartEditing,
  onCancelEditing,
  onSave,
  onStatusChange,
  onDelete,
}: Readonly<{
  notes: RunNoteRecord[];
  openNotes: RunNoteRecord[];
  closedNotes: RunNoteRecord[];
  draft: string;
  editDraft: string;
  busyNoteId: string | null;
  editingNoteId: string | null;
  onDraftChange: (value: string) => void;
  onEditDraftChange: (value: string) => void;
  onAdd: (content: string) => void | Promise<void>;
  onStartEditing: (note: RunNoteRecord) => void;
  onCancelEditing: () => void;
  onSave: (note: RunNoteRecord) => void | Promise<void>;
  onStatusChange: (note: RunNoteRecord, status: RunNoteStatus) => void | Promise<void>;
  onDelete: (noteId: string) => void | Promise<void>;
}>) {
  const renderNote = (note: RunNoteRecord) => (
    <RunNoteCard
      key={note.id}
      note={note}
      busy={busyNoteId === note.id}
      editing={editingNoteId === note.id}
      editDraft={editDraft}
      onEditDraftChange={onEditDraftChange}
      onStartEditing={onStartEditing}
      onCancelEditing={onCancelEditing}
      onSave={onSave}
      onStatusChange={onStatusChange}
      onDelete={onDelete}
    />
  );
  return (
    <div className="app-scrollbar flex h-full min-h-0 flex-col overflow-y-auto px-3 py-3">
      <div className="mb-3 rounded-lg border border-[var(--ec-border)] bg-[var(--ec-panel)] p-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-[var(--ec-text)]">Run notes</p>
            <p className="text-[11px] text-[var(--ec-muted)]">{openNotes.length} open, {closedNotes.length} closed</p>
          </div>
          <StickyNote className="h-4 w-4 shrink-0 text-[var(--ec-accent)]" aria-hidden />
        </div>
        <Textarea value={draft} onChange={(event) => onDraftChange(event.target.value)} className="min-h-20 resize-y" placeholder="Add a note for this run" />
        <div className="mt-2 flex justify-end">
          <Button type="button" size="sm" className="h-8 px-3 text-xs" disabled={!draft.trim()} onClick={() => void onAdd(draft)}>
            <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Add note
          </Button>
        </div>
      </div>
      {notes.length === 0 ? (
        <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-[var(--ec-border)] px-4 py-8 text-center text-sm text-[var(--ec-muted)]">
          Select text in the activity log, right-click, and add it to notes.
        </div>
      ) : (
        <div className="space-y-3">
          {openNotes.length > 0 ? <div className="space-y-2">{openNotes.map(renderNote)}</div> : null}
          {closedNotes.length > 0 ? (
            <div className="space-y-2">
              <p className="px-1 text-[10px] font-semibold text-[var(--ec-faint)]">Closed</p>
              {closedNotes.map(renderNote)}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
