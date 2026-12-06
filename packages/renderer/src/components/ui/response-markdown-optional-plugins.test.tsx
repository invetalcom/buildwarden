/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it } from "vitest";
import { ResponseMarkdownBlock } from "./response-markdown-body";

beforeAll(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });

const settle = async (done: () => boolean) => {
  for (let attempt = 0; attempt < 100 && !done(); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
};

describe("optional Markdown plugins", () => {
  it("renders raw HTML and shortcodes once their plugins have loaded on first use", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<ResponseMarkdownBlock content={"Press <kbd>K</kbd> to :rocket:"} components={{}} />));
    await settle(() => Boolean(container.querySelector("kbd")) && Boolean(container.textContent?.includes("🚀")));
    expect(container.querySelector("kbd")?.textContent).toBe("K");
    expect(container.textContent).toContain("🚀");
    expect(container.textContent).not.toContain(":rocket:");
    await act(async () => root.unmount());
    container.remove();
  });
});
