/** @vitest-environment happy-dom */

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppNotifications } from "./AppNotifications";
import { InstanceContextProvider, type InstanceContextValue } from "../../lib/instance-context";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("application automation notifications", () => {
  it("shows and dismisses an automation-started notification", async () => {
    const onDismiss = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(
      <AppNotifications
        pendingDeleteRunCount={0}
        visibleShellApprovals={[]}
        shellApprovalQueueLength={0}
        queuedShellApprovalCount={0}
        visibleShellApprovalStartedAtById={{}}
        getShellApprovalTarget={() => null}
        onOpenShellApprovalRun={vi.fn()}
        onRespondToShellApproval={vi.fn()}
        error={null}
        selectedProjectName={null}
        detachedCheckoutBranch=""
        availableRunBranches={[]}
        projectCheckoutBusy={false}
        onDetachedCheckoutBranchChange={vi.fn()}
        onSubmitCheckoutDetachedProjectBranch={vi.fn()}
        onDismissError={vi.fn()}
        appWarning={null}
        onDismissAppWarning={vi.fn()}
        automationStartedToasts={[{
          automationId: "automation-1",
          automationName: "Daily review",
          projectId: "project-1",
          projectName: "BuildWarden",
          runId: "run-1",
          startedAt: "2026-08-19T09:00:00.000Z",
        }]}
        onDismissAutomationStartedToast={onDismiss}
        projectForgeRequestToasts={[]}
        onOpenProjectForgeRequest={vi.fn()}
        onDismissProjectForgeRequestToast={vi.fn()}
      />,
    ));

    expect(container.textContent).toContain("Automation started");
    expect(container.textContent).toContain("Daily review");
    const dismiss = container.querySelector<HTMLButtonElement>('[aria-label="Dismiss Daily review automation notification"]');
    await act(async () => dismiss?.click());
    expect(onDismiss).toHaveBeenCalledWith("run-1");
  });
});

const notificationProps = (): ComponentProps<typeof AppNotifications> => ({
  pendingDeleteRunCount: 0, visibleShellApprovals: [], shellApprovalQueueLength: 0,
  queuedShellApprovalCount: 0, visibleShellApprovalStartedAtById: {}, getShellApprovalTarget: () => null,
  onOpenShellApprovalRun: vi.fn(), onRespondToShellApproval: vi.fn(), error: null, selectedProjectName: null,
  detachedCheckoutBranch: "", availableRunBranches: [], projectCheckoutBusy: false,
  onDetachedCheckoutBranchChange: vi.fn(), onSubmitCheckoutDetachedProjectBranch: vi.fn(), onDismissError: vi.fn(),
  appWarning: null, onDismissAppWarning: vi.fn(), automationStartedToasts: [], onDismissAutomationStartedToast: vi.fn(),
  projectForgeRequestToasts: [], onOpenProjectForgeRequest: vi.fn(), onDismissProjectForgeRequestToast: vi.fn(),
});

it("uses the existing error notification for connection failures without covering an application error", async () => {
  const dismiss = vi.fn(); const manage = vi.fn();
  const context = { connectionError: { message: "Laptop is offline", onDismiss: dismiss }, manageInstances: manage } as unknown as InstanceContextValue;
  const props = notificationProps();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  const render = async (error: string | null) => {
    await act(async () => root?.render(<InstanceContextProvider value={context}><AppNotifications {...props} error={error} /></InstanceContextProvider>));
  };
  await render("A run failed");
  expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(container.textContent).toContain("A run failed");
  expect(container.textContent).not.toContain("Laptop is offline");
  await act(async () => container?.querySelector<HTMLButtonElement>('[aria-label="Dismiss error notification"]')?.click());
  expect(props.onDismissError).toHaveBeenCalledOnce();
  expect(dismiss).not.toHaveBeenCalled();
  await render(null);
  expect(container.textContent).toContain("Laptop is offline");
  await act(async () => Array.from(container?.querySelectorAll("button") ?? []).find((button) => button.textContent === "Manage instances")?.click());
  expect(dismiss).toHaveBeenCalledOnce();
  expect(manage).toHaveBeenCalledOnce();
});

it("offers only allow once and deny for an action with nothing specific to remember", async () => {
  const props = notificationProps();
  const request = { runId: "run-1", requestId: "r1", command: "Edit note", requestedAt: Date.now(), toolApproval: true };
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  const render = async (onceOnly: boolean) => {
    const shown = onceOnly ? { ...request, onceOnly: true } : request;
    await act(async () => root?.render(
      <AppNotifications {...props} visibleShellApprovals={[shown]} shellApprovalQueueLength={1} visibleShellApprovalStartedAtById={{ r1: Date.now() }} />,
    ));
  };
  const labels = () => Array.from(container?.querySelectorAll("button") ?? []).map((button) => button.textContent);
  await render(false);
  expect(labels()).toEqual(expect.arrayContaining(["Allow once", "For this run", "Always allow"]));
  await render(true);
  expect(labels()).toEqual(expect.arrayContaining(["Deny", "Allow once"]));
  expect(labels()).not.toContain("For this run");
  expect(labels()).not.toContain("Always allow");
});

it("disables only the approval whose decision is on its way", async () => {
  const props = notificationProps();
  const requests = ["r1", "r2"].map((requestId) => ({ runId: "run-1", requestId, command: `cmd ${requestId}`, requestedAt: Date.now() }));
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root?.render(
    <AppNotifications {...props} visibleShellApprovals={requests} shellApprovalQueueLength={2} submittingShellApprovalIds={new Set(["r1"])} />,
  ));
  const cards = Array.from(container.querySelectorAll('[role="region"][aria-label="Shell command approvals"] [data-ui="notification"]'));
  const denyIn = (card: Element | undefined) => Array.from(card?.querySelectorAll("button") ?? []).find((button) => button.textContent === "Deny");
  expect(denyIn(cards[0])?.disabled).toBe(true);
  expect(denyIn(cards[1])?.disabled).toBe(false);
});

it("stacks an error, a warning and toasts instead of placing them on top of each other", async () => {
  const props = notificationProps();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root?.render(
    <AppNotifications
      {...props}
      error="A run failed"
      appWarning={{ title: "Low disk space", message: "Free some space." }}
      automationStartedToasts={[{ automationId: "a1", automationName: "Daily review", projectId: "p1", projectName: "BuildWarden", runId: "run-1", startedAt: "2026-08-19T09:00:00.000Z" }]}
    />,
  ));
  const error = container.querySelector('[role="alert"]');
  const warning = Array.from(container.querySelectorAll("p")).find((p) => p.textContent === "Low disk space");
  const toasts = container.querySelector('[aria-label="Application notifications"]');
  const stack = error?.parentElement;
  expect(stack?.className).toContain("fixed");
  // A stack takes at most 30% of the window and scrolls beyond that, so it never reaches the
  // approvals stacked from the bottom.
  expect(stack?.className).toContain("overflow-y-auto");
  expect(stack?.className).toContain("max-h-[30dvh]");
  expect(error?.className).not.toContain("fixed");
  expect(stack?.contains(warning ?? null)).toBe(true);
  expect(toasts?.parentElement).toBe(stack);
  expect(toasts?.className).not.toContain("fixed");
});

it("gives the top and bottom stacks the same width and the same 30% height limit", async () => {
  const props = notificationProps();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root?.render(
    <AppNotifications
      {...props}
      error="A run failed"
      visibleShellApprovals={[{ runId: "run-1", requestId: "r1", command: "rm -rf dist", requestedAt: Date.now() }]}
      shellApprovalQueueLength={1}
    />,
  ));
  const top = container.querySelector('[data-notification-stack="top"]');
  const bottom = container.querySelector('[data-notification-stack="bottom"]');
  const widthAndHeight = (element: Element | null) => (element?.className ?? "").split(/\s+/).filter((name) => /^(max-w|w|max-h|px)-/.test(name)).sort();
  expect(widthAndHeight(top)).toContain("max-h-[30dvh]");
  expect(widthAndHeight(bottom)).toEqual(widthAndHeight(top));
});
