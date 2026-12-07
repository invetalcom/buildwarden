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

  it("keeps the host's port observation open while mounted and stops when unmounted", () => {
    const getOwnedProcesses = vi.fn(async () => ({ owner: { kind: "run" as const, id: "run-1" }, processes: [] }));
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
    expect(getOwnedProcesses).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(20_000));
    expect(getOwnedProcesses).toHaveBeenCalledTimes(2);

    act(() => root.render(<BuildWardenClientProvider client={client}>{null}</BuildWardenClientProvider>));
    act(() => vi.advanceTimersByTime(60_000));
    expect(getOwnedProcesses).toHaveBeenCalledTimes(2);
  });
});
