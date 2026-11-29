import { useEffect, useState } from "react";
import {
  type AutomationStartedNotificationPayload,
  type AppWarning,
  type ProjectForgeRequestNotificationPayload,
  type ProviderCliUpdateProviderType,
  type ProviderCliUpdateStatus,
  type RunListItem,
  type ShellApprovalDecision,
} from "@buildwarden/shared";
import { AlertTriangle, CalendarClock, ChevronRight, GitPullRequest, PackageCheck, ShieldCheck, SquareTerminal } from "lucide-react";
import { Spinner } from "../ui/motion";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { ErrorNotification } from "./ErrorNotification";
import { NotificationDismissButton, NotificationIcon, NotificationStack } from "./notification-parts";
import { notificationCardClassName } from "./notification-styles";
import { useInstanceContext } from "../../lib/instance-context";

export interface ShellApprovalRequestState {
  runId: string;
  requestId: string;
  command: string;
  requestedAt: number;
  /** Set for MCP and ACP tool approvals; "always allow" then stores the tool, not a shell pattern. */
  toolApproval?: boolean;
  /** The action has nothing specific to remember, so only "Allow once" and "Deny" are offered. */
  onceOnly?: boolean;
}

export type ProjectForgeRequestToast = ProjectForgeRequestNotificationPayload & {
  id: string;
};

type ShellApprovalTarget = {
  run: Pick<RunListItem, "prompt">;
} | null;

interface AppNotificationsProps {
  /** Approvals whose decision is on its way; only their own buttons wait. */
  submittingShellApprovalIds?: ReadonlySet<string>;
  pendingDeleteRunCount: number;
  visibleShellApprovals: ShellApprovalRequestState[];
  shellApprovalQueueLength: number;
  queuedShellApprovalCount: number;
  visibleShellApprovalStartedAtById: Partial<Record<string, number>>;
  getShellApprovalTarget: (request: ShellApprovalRequestState) => ShellApprovalTarget;
  onOpenShellApprovalRun: (request: ShellApprovalRequestState) => void;
  onRespondToShellApproval: (request: ShellApprovalRequestState, decision: ShellApprovalDecision) => void;
  error: string | null;
  selectedProjectName: string | null;
  detachedCheckoutBranch: string;
  availableRunBranches: string[];
  projectCheckoutBusy: boolean;
  onDetachedCheckoutBranchChange: (branch: string) => void;
  onSubmitCheckoutDetachedProjectBranch: () => void;
  onDismissError: () => void;
  appWarning: AppWarning | null;
  onDismissAppWarning: () => void;
  automationStartedToasts: AutomationStartedNotificationPayload[];
  onDismissAutomationStartedToast: (runId: string) => void;
  projectForgeRequestToasts: ProjectForgeRequestToast[];
  onOpenProjectForgeRequest: (toast: ProjectForgeRequestToast) => void;
  onDismissProjectForgeRequestToast: (id: string) => void;
  providerCliUpdateToasts?: ProviderCliUpdateStatus[];
  providerCliUpdatingType?: ProviderCliUpdateProviderType | null;
  onUpdateProviderCli?: (providerType: ProviderCliUpdateProviderType) => void;
  onDismissProviderCliUpdateToast?: (providerType: ProviderCliUpdateProviderType) => void;
}

type ShellApprovalNotificationsProps = Pick<AppNotificationsProps,
  | "submittingShellApprovalIds"
  | "visibleShellApprovals"
  | "shellApprovalQueueLength"
  | "queuedShellApprovalCount"
  | "visibleShellApprovalStartedAtById"
  | "getShellApprovalTarget"
  | "onOpenShellApprovalRun"
  | "onRespondToShellApproval"
> & { now: number };

const noSubmittingApprovals: ReadonlySet<string> = new Set();

const ShellApprovalNotifications = ({ submittingShellApprovalIds = noSubmittingApprovals, visibleShellApprovals, shellApprovalQueueLength, queuedShellApprovalCount, visibleShellApprovalStartedAtById, getShellApprovalTarget, onOpenShellApprovalRun, onRespondToShellApproval, now }: ShellApprovalNotificationsProps) => {
  if (visibleShellApprovals.length === 0) {
    return null;
  }
  return (
    <NotificationStack edge="bottom" role="region" aria-live="assertive" aria-label="Shell command approvals">
      {visibleShellApprovals.map((request, index) => {
        const target = getShellApprovalTarget(request);
        const visibleStartedAt = visibleShellApprovalStartedAtById[request.requestId] ?? now;
        const secondsRemaining = Math.max(0, Math.ceil((visibleStartedAt + 30_000 - now) / 1000));
        const submitting = submittingShellApprovalIds.has(request.requestId);
        return (
          <Card key={request.requestId} data-ui="notification" className={notificationCardClassName("warning")}>
            <div className="flex items-start gap-2.5">
              <NotificationIcon tone="warning" icon={SquareTerminal} />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5 text-[11px]" title="Outside the safe allowlist. Auto-denies if no decision is made.">
                  <p className="truncate font-semibold text-[var(--ec-warning)]">{request.toolApproval ? "Tool approval needed" : "Shell approval needed"}</p>
                  <span className="shrink-0 tabular-nums text-[var(--ec-warning)]">· auto-deny in {secondsRemaining}s</span>
                  {visibleShellApprovals.length > 1 && <span className="ml-auto shrink-0 tabular-nums text-[var(--ec-muted)]">{index + 1}/{shellApprovalQueueLength}</span>}
                </div>
                <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                  <p className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--ec-text)]" title={target?.run.prompt ?? undefined}>{target?.run.prompt ?? "Agent run is waiting for a command decision"}</p>
                  <Button type="button" variant="ghost" size="xs" className="-my-1 h-6 shrink-0 gap-0.5 px-1.5 text-[var(--ec-accent)]" onClick={() => onOpenShellApprovalRun(request)}>Go to run<ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden /></Button>
                </div>
              </div>
            </div>
            <pre className="app-scrollbar mt-1.5 max-h-16 overflow-auto rounded-md bg-[var(--ec-control)] px-2 py-1 text-[11px] leading-snug text-[var(--ec-text)]">{request.command}</pre>
            <div className="mt-1.5 flex flex-wrap items-center justify-end gap-1">
              <Button type="button" variant="ghost" size="xs" onClick={() => onRespondToShellApproval(request, "deny")} disabled={submitting}>Deny</Button>
              <Button type="button" variant="secondary" size="xs" onClick={() => onRespondToShellApproval(request, "allow-once")} disabled={submitting}>Allow once</Button>
              {!request.onceOnly && <>
                <Button type="button" variant="secondary" size="xs" onClick={() => onRespondToShellApproval(request, "allow-for-run")} disabled={submitting} title="Remember this exact command until the run ends">For this run</Button>
                <Button type="button" size="xs" className="gap-1" onClick={() => onRespondToShellApproval(request, "allow-always")} disabled={submitting} title={request.toolApproval ? "Always allow this action in this project" : "Adds an exact-match regex for this command to Settings"}><ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />Always allow</Button>
              </>}
            </div>
          </Card>
        );
      })}
      {queuedShellApprovalCount > 0 && (
        <div className="self-end rounded-full bg-[var(--ec-panel)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ec-warning)] shadow-lg backdrop-blur">
          {queuedShellApprovalCount} more approval{queuedShellApprovalCount === 1 ? "" : "s"} queued
        </div>
      )}
    </NotificationStack>
  );
};

export const AppNotifications = ({
  submittingShellApprovalIds,
  pendingDeleteRunCount,
  visibleShellApprovals,
  shellApprovalQueueLength,
  queuedShellApprovalCount,
  visibleShellApprovalStartedAtById,
  getShellApprovalTarget,
  onOpenShellApprovalRun,
  onRespondToShellApproval,
  error,
  selectedProjectName,
  detachedCheckoutBranch,
  availableRunBranches,
  projectCheckoutBusy,
  onDetachedCheckoutBranchChange,
  onSubmitCheckoutDetachedProjectBranch,
  onDismissError,
  appWarning,
  onDismissAppWarning,
  automationStartedToasts,
  onDismissAutomationStartedToast,
  projectForgeRequestToasts,
  onOpenProjectForgeRequest,
  onDismissProjectForgeRequestToast,
  providerCliUpdateToasts = [],
  providerCliUpdatingType = null,
  onUpdateProviderCli,
  onDismissProviderCliUpdateToast,
}: AppNotificationsProps) => {
  const instanceContext = useInstanceContext();
  const connectionError = instanceContext?.connectionError;
  // 1Hz countdown ticker scoped here so it does not re-render the whole app;
  // it only runs while shell-approval toasts are actually visible.
  const [shellApprovalNow, setShellApprovalNow] = useState(() => Date.now());
  const approvalsVisible = visibleShellApprovals.length > 0;
  const toastsVisible = automationStartedToasts.length > 0 || projectForgeRequestToasts.length > 0 || providerCliUpdateToasts.length > 0;
  const topNotificationsVisible = Boolean(error ?? connectionError?.message) || Boolean(appWarning) || toastsVisible;
  useEffect(() => {
    if (!approvalsVisible) {
      return;
    }
    setShellApprovalNow(Date.now());
    const intervalId = window.setInterval(() => setShellApprovalNow(Date.now()), 1000);
    return () => window.clearInterval(intervalId);
  }, [approvalsVisible]);

  return (
  <>
    {pendingDeleteRunCount > 0 ? (
      <div
        className="fixed bottom-6 left-1/2 z-[65] flex max-w-[min(90vw,24rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-[var(--ec-accent-ring)] bg-[var(--ec-panel)] px-4 py-2 text-sm text-[var(--ec-accent)] shadow-lg backdrop-blur"
        role="status"
        aria-live="polite"
      >
        <Spinner className="h-4 w-4 shrink-0 text-[var(--ec-accent)]" aria-hidden />
        <span>{pendingDeleteRunCount === 1 ? "Deleting run..." : `Deleting ${pendingDeleteRunCount} runs...`}</span>
      </div>
    ) : null}

    <ShellApprovalNotifications
      submittingShellApprovalIds={submittingShellApprovalIds}
      visibleShellApprovals={visibleShellApprovals}
      shellApprovalQueueLength={shellApprovalQueueLength}
      queuedShellApprovalCount={queuedShellApprovalCount}
      visibleShellApprovalStartedAtById={visibleShellApprovalStartedAtById}
      getShellApprovalTarget={getShellApprovalTarget}
      onOpenShellApprovalRun={onOpenShellApprovalRun}
      onRespondToShellApproval={onRespondToShellApproval}
      now={shellApprovalNow}
    />

    {topNotificationsVisible ? (
    <NotificationStack edge="top">
      <ErrorNotification
        stacked
        error={error ?? connectionError?.message ?? null}
        selectedProjectName={selectedProjectName}
        detachedCheckoutBranch={detachedCheckoutBranch}
        availableRunBranches={availableRunBranches}
        projectCheckoutBusy={projectCheckoutBusy}
        onDetachedCheckoutBranchChange={onDetachedCheckoutBranchChange}
        onSubmitCheckoutDetachedProjectBranch={onSubmitCheckoutDetachedProjectBranch}
        onDismissError={error ? onDismissError : connectionError?.onDismiss ?? onDismissError}
        action={!error && connectionError && instanceContext ? { label: "Manage instances", onClick: () => {
          connectionError.onDismiss(); instanceContext.manageInstances();
        } } : undefined}
      />

      {appWarning ? (
        <Card data-ui="notification" className={notificationCardClassName("warning")}>
          <div className="flex items-start gap-2.5">
            <NotificationIcon tone="warning" icon={AlertTriangle} />
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-semibold text-[var(--ec-warning)]">Warning</p>
              <p className="mt-0.5 text-[13px] font-medium text-[var(--ec-text)]">{appWarning.title}</p>
              <p className="mt-0.5 text-xs leading-snug text-[var(--ec-warning)]">{appWarning.message}</p>
              {appWarning.detail ? (
                <pre className="app-scrollbar mt-1.5 max-h-16 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--ec-control)] px-2 py-1 text-[11px] leading-snug text-[var(--ec-warning)]">
                  {appWarning.detail}
                </pre>
              ) : null}
            </div>
            <NotificationDismissButton label="Dismiss warning notification" onClick={onDismissAppWarning} />
          </div>
        </Card>
      ) : null}

      {toastsVisible ? (
        <div
          className="flex flex-col gap-1.5"
          role="region"
          aria-live="polite"
          aria-label="Application notifications"
        >
          {automationStartedToasts.map((toast) => (
            <Card key={toast.runId} data-ui="notification" className={notificationCardClassName("accent")}>
              <div className="flex items-start gap-2.5">
                <NotificationIcon tone="accent" icon={CalendarClock} />
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-semibold text-[var(--ec-accent)]">Automation started</p>
                  <p className="mt-0.5 truncate text-[13px] font-medium text-[var(--ec-text)]" title={toast.automationName}>{toast.automationName}</p>
                  <p className="mt-0.5 truncate text-xs text-[var(--ec-muted)]">{toast.projectName} · Agent run is active</p>
                </div>
                <NotificationDismissButton label={`Dismiss ${toast.automationName} automation notification`} onClick={() => onDismissAutomationStartedToast(toast.runId)} />
              </div>
            </Card>
          ))}
          {projectForgeRequestToasts.map((toast) => (
            <Card key={toast.id} data-ui="notification" className={notificationCardClassName("accent")}>
              <div className="flex items-start gap-2.5">
                <NotificationIcon tone="accent" icon={GitPullRequest} />
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-semibold text-[var(--ec-accent)]">
                    {toast.headline ?? `New ${toast.providerLabel}`}
                  </p>
                  <p className="mt-0.5 truncate text-[13px] font-medium text-[var(--ec-text)]" title={toast.title}>
                    {toast.title}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-[var(--ec-muted)]">
                    {toast.projectName}
                    {toast.author ? ` by ${toast.author}` : ""} - <span className="font-mono">{toast.repoLabel}</span>
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    <Button type="button" size="xs" onClick={() => onOpenProjectForgeRequest(toast)}>
                      Open project and {toast.providerLabel === "Issue" ? "issue" : toast.providerLabel}
                    </Button>
                    <Button type="button" size="xs" variant="ghost" onClick={() => onDismissProjectForgeRequestToast(toast.id)}>
                      Dismiss
                    </Button>
                  </div>
                </div>
                <NotificationDismissButton
                  label={toast.providerLabel === "Issue" ? "Dismiss issue notification" : "Dismiss pull request notification"}
                  onClick={() => onDismissProjectForgeRequestToast(toast.id)}
                />
              </div>
            </Card>
          ))}
          {providerCliUpdateToasts.map((toast) => {
            // The update may have been started elsewhere: the inbox, Settings, or another client.
            const updating = providerCliUpdatingType === toast.providerType || toast.state === "updating";
            return (
              <Card key={toast.providerType} data-ui="notification" className={notificationCardClassName("accent")}>
                <div className="flex items-start gap-2.5">
                  <NotificationIcon tone="accent" icon={PackageCheck} />
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] font-semibold text-[var(--ec-accent)]">CLI update available</p>
                    <p className="mt-0.5 truncate text-[13px] font-medium text-[var(--ec-text)]">
                      {toast.label} {toast.installedVersion ? `v${toast.installedVersion} → ` : ""}v{toast.latestVersion ?? "?"}
                    </p>
                    <p className="mt-0.5 text-xs leading-snug text-[var(--ec-muted)]">
                      {toast.state === "updating"
                        ? "Update in progress…"
                        : !toast.canAutoUpdate
                          ? toast.manualReason ?? "Update it manually on the host."
                          : toast.inUse
                            ? "In use by an active run or chat. Update once they finish."
                            : "Update now, or later from the attention inbox or Settings › Network."}
                    </p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1">
                      {toast.canAutoUpdate && onUpdateProviderCli ? (
                        <Button type="button" size="xs" disabled={updating || providerCliUpdatingType !== null || toast.inUse} onClick={() => onUpdateProviderCli(toast.providerType)}>
                          {updating ? <Spinner className="mr-1.5 h-3.5 w-3.5" aria-hidden /> : null}
                          {updating ? "Updating…" : "Update"}
                        </Button>
                      ) : null}
                      <Button type="button" size="xs" variant="ghost" disabled={updating} onClick={() => onDismissProviderCliUpdateToast?.(toast.providerType)}>
                        Dismiss
                      </Button>
                    </div>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      ) : null}
    </NotificationStack>
    ) : null}
  </>
  );
};
