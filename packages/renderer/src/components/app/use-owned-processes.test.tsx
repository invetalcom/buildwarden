/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BuildWardenClientProvider } from "../../lib/buildwarden-client";
import type { BuildWardenClient } from "../../lib/buildwarden-client-core";
import { useOwnedProcesses } from "./use-owned-processes";

const Probe = ({ runId }: { runId: string }) => {
  useOwnedProcesses("run", runId);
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

  const renderWith = async (processes: Array<{ status: "running" | "exited" }>) => {
    const getOwnedProcesses = vi.fn(async () => ({
      owner: { kind: "run" as const, id: "run-1" }, supported: true, updatedAt: "2026-12-07T10:00:00.000Z", processes,
    }));
    const client = {
      capabilities: { processInspection: true, runMutations: true, chatMutations: true },
      getOwnedProcesses,
      onOwnedProcessesChanged: () => () => undefined,
    } as unknown as BuildWardenClient;
    act(() => root.render(
      <BuildWardenClientProvider client={client}>
        <Probe runId="run-1" />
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
});
