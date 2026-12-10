import { branchSelectOptions } from "../../lib/branch-options";
import { GIT_PROJECT_NOT_ON_NAMED_BRANCH_MESSAGE, isDetachedHeadProjectErrorMessage } from "@buildwarden/shared";
import { AlertTriangle } from "lucide-react";
import { Spinner } from "../ui/motion";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Select } from "../ui/select";
import { NotificationDismissButton, NotificationIcon } from "./notification-parts";
import { NOTIFICATION_WIDTH, notificationCardClassName } from "./notification-styles";

export interface ErrorNotificationProps {
  error: string | null;
  onDismissError: () => void;
  action?: { label: string; onClick: () => void };
  selectedProjectName?: string | null;
  detachedCheckoutBranch?: string;
  availableRunBranches?: string[];
  projectCheckoutBusy?: boolean;
  onDetachedCheckoutBranchChange?: (branch: string) => void;
  onSubmitCheckoutDetachedProjectBranch?: () => void;
  /** Placed by a parent stack instead of pinning itself to the top-right corner. */
  stacked?: boolean;
}

export const ErrorNotification = ({ error, selectedProjectName = null, detachedCheckoutBranch = "", availableRunBranches = [], projectCheckoutBusy = false, onDetachedCheckoutBranchChange = () => {}, onSubmitCheckoutDetachedProjectBranch = () => {}, onDismissError, action, stacked = false }: ErrorNotificationProps) => {
  if (!error) {
    return null;
  }
  const detachedHead = isDetachedHeadProjectErrorMessage(error);
  return (
    <div className={stacked ? "w-full" : `fixed right-4 top-12 z-[20050] ${NOTIFICATION_WIDTH}`} role="alert">
      <Card data-ui="notification" className={notificationCardClassName("danger")}>
        <div className="flex items-start gap-2.5">
          <NotificationIcon tone="danger" icon={AlertTriangle} />
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-semibold text-[var(--ec-danger)]">Error</p>
            {detachedHead && selectedProjectName && <p className="mt-0.5 truncate text-[13px] font-medium text-[var(--ec-text)]" title={selectedProjectName}>Project: {selectedProjectName}</p>}
            <p className="app-scrollbar mt-0.5 max-h-24 overflow-auto whitespace-pre-wrap break-words text-xs leading-snug text-[var(--ec-danger)]">{detachedHead ? GIT_PROJECT_NOT_ON_NAMED_BRANCH_MESSAGE : error}</p>
            {action && <Button type="button" variant="secondary" size="xs" className="mt-1.5" onClick={action.onClick}>{action.label}</Button>}
            {detachedHead && (
              <div className="mt-1.5 flex flex-col gap-1.5 sm:flex-row sm:items-stretch">
                <label className="sr-only" htmlFor="error-detached-branch">Branch to check out</label>
                <Select
                  id="error-detached-branch"
                  className="min-w-0 flex-1"
                  triggerClassName="border-[var(--ec-danger-ring)] bg-[var(--ec-danger-soft)] text-[var(--ec-danger)] hover:border-[var(--ec-danger-ring)]"
                  menuClassName="border-[var(--ec-danger-ring)] ring-[var(--ec-danger-ring)]"
                  value={detachedCheckoutBranch}
                  onValueChange={onDetachedCheckoutBranchChange}
                  disabled={projectCheckoutBusy || availableRunBranches.length === 0}
                  options={branchSelectOptions(availableRunBranches, detachedCheckoutBranch)}
                  searchable
                  searchPlaceholder="Filter branches"
                  maxMenuHeightPx={280}
                />
                <Button type="button" variant="secondary" size="sm" className="shrink-0 border-[var(--ec-danger-ring)] bg-[var(--ec-danger-soft)] text-[var(--ec-danger)] hover:bg-[var(--ec-danger-soft)]" disabled={projectCheckoutBusy || !detachedCheckoutBranch.trim()} onClick={onSubmitCheckoutDetachedProjectBranch}>
                  {projectCheckoutBusy ? <><Spinner className="mr-2 h-4 w-4" aria-hidden />Checking out...</> : "Check out branch"}
                </Button>
              </div>
            )}
          </div>
          <NotificationDismissButton label="Dismiss error notification" onClick={onDismissError} />
        </div>
      </Card>
    </div>
  );
};
