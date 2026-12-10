/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunUserInputAnswers, RunUserInputQuestion } from "@buildwarden/shared";
import { scopedId } from "../../lib/instance-identity";
import { readUserInputAnswers } from "./run-activity-model";
import { RunUserInputRequestCard } from "./RunUserInputRequestCard";

let root: Root | null = null;
let container: HTMLDivElement;
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
const unmount = async () => { if (root) await act(() => root!.unmount()); root = null; container?.remove(); };
afterEach(unmount);

const layout: RunUserInputQuestion = {
  id: "layout", header: "Layout", question: "Which layout should the page use?",
  options: [{ label: "Compact", description: "Fits more on screen" }, { label: "Roomy", description: "Easier to scan" }],
};
const colors: RunUserInputQuestion = { id: "colors", header: "Colors", question: "Which colors?", multiSelect: true, options: [{ label: "Blue" }, { label: "Green" }, { label: "Red" }] };

const render = async (requestId: string, questions: RunUserInputQuestion[], answers: RunUserInputAnswers | null, closed = false) => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(() => root!.render(<RunUserInputRequestCard runId="run" requestId={requestId} title="" content="" timestamp="16:23"
    questions={questions} answers={answers} resolved={answers !== null} closed={closed} />));
};
const toggle = () => act(() => container.querySelector("button")!.click());
const chosen = () => [...container.querySelectorAll("li")].filter((entry) => entry.textContent?.includes("(chosen)")).map((entry) => entry.querySelector("span span")?.textContent);

describe("answered questions", () => {
  it("shows the decision alone until it is opened, then every option", async () => {
    await render("one", [layout], { layout: "Compact" });
    expect(container.textContent).toContain("You answeredLayoutCompact");
    expect(container.textContent).not.toContain("Roomy");
    expect(container.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");

    await toggle();
    expect(container.textContent).toContain("Which layout should the page use?");
    expect(container.textContent).toContain("Easier to scan");
    expect(chosen()).toEqual(["Compact"]);

    // Scrolled out of view and back: the timeline unmounts the row in between.
    await unmount();
    await render("one", [layout], { layout: "Compact" });
    expect(container.textContent).toContain("Roomy");
    await toggle();
    expect(container.textContent).not.toContain("Roomy");
  });

  it("lists each of several decisions, and marks several choices and an own answer", async () => {
    await render("two", [layout, colors], { layout: "Two columns", colors: ["Blue", "Red"] });
    expect(container.textContent).toContain("You answered 2 questions");
    expect(container.textContent).toContain("LayoutTwo columnsColorsBlue, Red");

    await toggle();
    expect(chosen()).toEqual(["Two columns", "Blue", "Red"]);
    expect(container.textContent).toContain("Own answer");
  });

  it("finds the answers an older web version stored under the instance's name", async () => {
    await render("legacy", [layout], readUserInputAnswers({ userInputAnswers: { [scopedId("cookie:http://host", "layout")]: "Roomy" } }));
    expect(container.textContent).toContain("You answeredLayoutRoomy");
  });

  it("keeps the options of a question that was never answered readable", async () => {
    await render("three", [layout], null, true);
    expect(container.textContent).toContain("Not answered");
    expect(container.textContent).not.toContain("Submit answer");
    await toggle();
    expect(container.textContent).toContain("Roomy");
    expect(chosen()).toEqual([]);
  });
});
