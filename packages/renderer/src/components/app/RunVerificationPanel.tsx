import { APP_LOCALE } from "@buildwarden/shared";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronRight, TriangleAlert } from "lucide-react";
import type { RunListItem, RunVerificationState, WorkspaceRevision } from "@buildwarden/shared";
import type { BuildWardenClient } from "../../lib/buildwarden-client-core";
import { Button } from "../ui/button";
import { setVisibleInterval } from "../../lib/visible-interval";

const VERIFICATION_RUNNING_POLL_MS = 15_000;
const VERIFICATION_SETTLED_POLL_MS = 60_000;

export const RunVerificationPanel = ({ client, run, reviewedRevision, displayedRevision }: {
  client: BuildWardenClient; run: RunListItem; reviewedRevision?: WorkspaceRevision; displayedRevision?: WorkspaceRevision | null;
}) => {
  const [state, setState] = useState<RunVerificationState | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const active = ["queued", "preparing", "running"].includes(run.status);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++sequence.current;
    try { const next = await client.getRunVerification(run.id); if (id === sequence.current) { setState(next); setError(""); } }
    catch (e) { if (id === sequence.current) { setState(null); setError(String(e)); } }
  }, [client, run.id]);
  useEffect(() => {
    setState(null);
    if (active) { ++sequence.current; return; }
    void refresh();
    const focus = () => { if (!document.hidden) void refresh(); };
    window.addEventListener("focus", focus);
    const unsubscribe = client.onRunEvent((event) => { if (event.runId === run.id && event.type === "status") void refresh(); });
    return () => { window.removeEventListener("focus", focus); unsubscribe(); };
  }, [client, run.id, run.status, active, refresh]);
  // A running check is followed closely. A settled result only changes when the worktree does
  // (it turns stale), so it is checked less often.
  const settled = state !== null && state.status !== "running";
  useEffect(() => {
    if (active) return;
    return setVisibleInterval(() => void refresh(), settled ? VERIFICATION_SETTLED_POLL_MS : VERIFICATION_RUNNING_POLL_MS);
  }, [active, refresh, settled]);
  const verify = async () => {
    setBusy(true); setError("");
    try { await client.verifyRunRevision(run.id); await refresh(); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const running = busy || state?.status === "running";
  const diffChanged = displayedRevision && state?.currentRevision && (displayedRevision.fingerprint !== state.currentRevision.fingerprint || displayedRevision.head !== state.currentRevision.head);
  const reviewChanged = reviewedRevision && state?.currentRevision && (reviewedRevision.fingerprint !== state.currentRevision.fingerprint || reviewedRevision.head !== state.currentRevision.head);
  // Wait for configuration before showing the panel, so disabled gates never flash a status.
  if (active || (!state && !error) || (state && state.commands.length === 0)) return null;
  const evidenceSummary = state?.record ? `Evidence · ${state.record.finishedAt ? new Date(state.record.finishedAt).toLocaleString(APP_LOCALE) : "in progress"} · ${state.record.revision?.fingerprint.slice(0, 20) ?? "revision unavailable"}` : "";
  return <div className="rounded-md border border-[var(--ec-border)] bg-[var(--ec-panel)] text-xs">
    <div className="flex flex-wrap items-center gap-x-2 pr-2 sm:flex-nowrap">
      <Button variant="ghost" size="sm" className="h-9 min-w-0 flex-1 basis-56 justify-start px-3 text-xs text-[var(--ec-text)] sm:basis-auto" aria-label="Verification details" aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded((value) => !value)}>
        <ChevronRight aria-hidden="true" className={`size-3 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`} />
        <span className="shrink-0 font-semibold">Verification</span>
        <span className={`shrink-0 ${state?.status === "passed" && !running ? "text-[var(--ec-success)]" : "text-[var(--ec-warning)]"}`}>{running ? "running" : state?.status ?? "checking"}</span>
        {error ? <span role="alert" className="truncate text-[var(--ec-danger)]" title={error}>{error}</span>
          : <span className="truncate font-normal text-[var(--ec-muted)]" title={evidenceSummary}>{evidenceSummary}</span>}
        {(diffChanged || reviewChanged || displayedRevision === null) && <span className="shrink-0 text-[var(--ec-warning)]" title="Review needs refresh"><TriangleAlert aria-label="Review needs refresh" className="size-3" /></span>}
      </Button>
      <div className="ml-auto flex shrink-0 gap-2 py-1">
        <Button size="xs" variant="secondary" onClick={() => void refresh()}>Refresh</Button>
        {client.capabilities.runMutations && (running
          ? <Button size="xs" variant="secondary" onClick={() => void client.cancelRunVerification(run.id).then(refresh).catch((e) => setError(String(e)))}>Cancel check</Button>
          : <Button size="xs" variant="secondary" disabled={active || !state?.commands.length} onClick={() => void verify()}>Run verification</Button>)}
      </div>
    </div>
    <div id={contentId} hidden={!expanded} className="border-t border-[var(--ec-border)] px-3 py-2">
    {state?.requiredBeforePublish && <p className="text-[var(--ec-muted)]">Required before commit or publish</p>}
    {error && <p className="mt-1 text-[var(--ec-danger)]">{error}</p>}
    {state?.reason && <p className="mt-1 text-[var(--ec-muted)]">{state.reason}</p>}
    {displayedRevision === null && <p className="mt-1 text-[var(--ec-warning)]">The displayed diff has no stable revision. Refresh it before reviewing.</p>}
    {diffChanged && <p className="mt-1 text-[var(--ec-warning)]">The displayed diff is stale. Refresh the diff to review the current verification revision.</p>}
    {reviewedRevision && <p className={reviewChanged ? "mt-1 text-[var(--ec-warning)]" : "mt-1 text-[var(--ec-muted)]"}>{reviewChanged ? "Review is stale: workspace contents changed." : "Reviewed contents"} · {reviewedRevision.fingerprint.slice(0, 20)}</p>}
    {state?.record && <div className="mt-1 text-[var(--ec-muted)]">
      <p className="mt-1 break-all">Verified revision: {state.record.revision?.fingerprint ?? "unavailable"}{state.record.revision?.head ? ` · HEAD ${state.record.revision.head}` : ""}</p>
      {state.record.results.map((result, index) => <details key={index} className="mt-1">
        <summary className="cursor-pointer font-mono">{result.ok ? "Passed" : "Failed"} · {result.command} · {result.durationMs} ms · exit {result.exitCode ?? "—"}{result.timedOut ? " · timed out" : ""}</summary>
        <pre className="app-scrollbar max-h-48 overflow-auto whitespace-pre-wrap break-words p-2">{result.output}</pre>
      </details>)}
    </div>}
    </div>
  </div>;
};
