/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BuildWardenClient } from "@buildwarden/renderer";
import { MobileAppProvider, type MobileAppValue } from "../../data/mobile-app-context";
import { RunFilesPanel } from "./RunFilesPanel";

let root: Root | undefined;
let container: HTMLDivElement;
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { await act(async () => root?.unmount()); container?.remove(); });

const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";

describe("mobile run files", () => {
  it("lists the files a large diff left out after the files it shows, and opens them", async () => {
    const getRunWorkspaceFile = vi.fn(async () => ({ path: "pnpm-lock.yaml", content: "lockfileVersion: 9", truncated: false }));
    const value = { client: { getRunWorkspaceFile } as unknown as BuildWardenClient } as unknown as MobileAppValue;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(
      <MobileAppProvider value={value}>
        <RunFilesPanel runId="run" diff={diff} omittedFiles={["pnpm-lock.yaml", "src/a.ts"]} />
      </MobileAppProvider>,
    ));
    const rows = [...container.querySelectorAll("button")];
    expect(rows.map((row) => row.textContent)).toEqual(["a.tssrc", "pnpm-lock.yaml"]);
    await act(async () => rows[1]!.click());
    expect(getRunWorkspaceFile).toHaveBeenCalledWith({ runId: "run", path: "pnpm-lock.yaml" });
  });
});
