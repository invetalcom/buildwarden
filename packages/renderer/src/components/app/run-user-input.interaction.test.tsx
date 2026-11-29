/** @vitest-environment happy-dom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DesktopApi } from "@buildwarden/shared";
import { BuildWardenClientProvider } from "../../lib/buildwarden-client";
import { createElectronBuildWardenClient } from "../../lib/buildwarden-client-core";
import { RunUserInputRequestCard } from "./RunUserInputRequestCard";
import { readUserInputQuestions } from "./run-activity-model";

let root: Root;
let container: HTMLDivElement;
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { if (root) await act(() => root.unmount()); container?.remove(); });

describe("run question choices", () => {
  it("displays four questions with option descriptions and submits all selections through the run bridge", async () => {
    const reply = vi.fn(async () => {});
    const client = createElectronBuildWardenClient({ respondToRunUserInput: reply } as unknown as DesktopApi);
    const labels = ["Markdown", "Angular 18", "Detailed", "Include samples"];
    const questions = readUserInputQuestions({ userInputQuestions: labels.map((label, index) => ({
      id: `question_${index + 1}`, header: `Question ${index + 1}`, question: `Choose preference ${index + 1}`,
      options: [{ label, description: `Description for ${label}` }, { label: "Alternative" }], allowCustomAnswer: true,
    })) });
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    await act(() => root.render(<BuildWardenClientProvider client={client}>
      <RunUserInputRequestCard runId="run-1" requestId="question-request" title="Question" content="" timestamp="16:23"
        questions={questions} resolved={false} />
    </BuildWardenClientProvider>));
    const buttons = () => [...container.querySelectorAll("button")];
    const submit = buttons().find((button) => button.textContent?.trim() === "Submit answer");
    if (!submit) throw Error("Missing submit button");
    for (const label of labels) {
      expect(submit.disabled).toBe(true);
      expect(container.textContent).toContain(`Description for ${label}`);
      const option = buttons().find((button) => button.textContent?.includes(`Description for ${label}`));
      if (!option) throw Error(`Missing option: ${label}`);
      await act(() => option.click());
      expect(option.getAttribute("aria-pressed")).toBe("true");
    }
    expect(submit.disabled).toBe(false);
    await act(() => submit.click());
    expect(reply).toHaveBeenCalledExactlyOnceWith("run-1", "question-request", {
      question_1: "Markdown", question_2: "Angular 18", question_3: "Detailed", question_4: "Include samples",
    });
  });
});
