/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BuildWardenClientProvider } from "../../lib/buildwarden-client";
import type { BuildWardenClient } from "../../lib/buildwarden-client-core";
import { useOwnedProcesses } from "./use-owned-processes";

const Probe = ({ kind, runId }: { kind: "run" | "chat"; runId: string }) => {
  useOwnedProcesses(kind, runId);
  return null;
};

describe("useOwnedProcesses", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const renderWith = async (
    processes: Array<{ status: "running" | "exited"; role?: "agent" | "command" }>,
    kind: "run" | "chat" = "run",
  ) => {
    const getOwnedProcesses = vi.fn(async () => ({
      owner: { kind, id: "run-1" }, supported: true, updatedAt: "2026-12-07T10:00:00.000Z", processes,
    }));
    const client = {
      capabilities: { processInspection: true, runMutations: true, chatMutations: true },
      getOwnedProcesses,
      onOwnedProcessesChanged: () => () => undefined,
    } as unknown as BuildWardenClient;
    act(() => root.render(
      <BuildWardenClientProvider client={client}>
        <Probe kind={kind} runId="run-1" />
      </BuildWardenClientProvider>,
    ));
    // Lets the initial read settle, so the snapshot holds the processes.
    await act(async () => { await Promise.resolve(); });
    return { client, getOwnedProcesses };
  };

  it("keeps the host port observation open while a process runs and stops when unmounted", async () => {
    const { client, getOwnedProcesses } = await renderWith([{ status: "running" }]);
    expect(getOwnedProcesses).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(20_000));
    expect(getOwnedProcesses).toHaveBeenCalledTimes(2);

    act(() => root.render(<BuildWardenClientProvider client={client}>{null}</BuildWardenClientProvider>));
    act(() => vi.advanceTimersByTime(60_000));
    expect(getOwnedProcesses).toHaveBeenCalledTimes(2);
  });

  it("does not keep the shared observation open for a view without live processes", async () => {
    const { getOwnedProcesses } = await renderWith([{ status: "exited" }]);
    act(() => vi.advanceTimersByTime(60_000));
    expect(getOwnedProcesses).toHaveBeenCalledTimes(1);
  });

  it("does not keep the observation open for a chat whose only live process is its hidden agent", async () => {
    const { getOwnedProcesses } = await renderWith([{ status: "running", role: "agent" }], "chat");
    act(() => vi.advanceTimersByTime(60_000));
    expect(getOwnedProcesses).toHaveBeenCalledTimes(1);
  });

  it("keeps the observation open for a chat with a visible live process", async () => {
    const { getOwnedProcesses } = await renderWith([{ status: "running", role: "agent" }, { status: "running", role: "command" }], "chat");
    act(() => vi.advanceTimersByTime(20_000));
    expect(getOwnedProcesses).toHaveBeenCalledTimes(2);
  });
});
