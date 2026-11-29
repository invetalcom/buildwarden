/** @vitest-environment happy-dom */

import { act, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { appendChatAttachmentFiles, type DesktopApi } from "@buildwarden/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BuildWardenClientProvider } from "../../lib/buildwarden-client";
import { createElectronBuildWardenClient } from "../../lib/buildwarden-client-core";
import { readFilesAsChatPayloads } from "../../lib/read-chat-attachments";
import { ChatAttachmentPicker } from "./ChatAttachmentPicker";
import { RunComposer } from "./RunComposer";

let root: Root | null = null;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = null;
});

const transfer = (files: File[], itemsOnly = false) => ({
  types: ["Files", "text/uri-list"],
  files: itemsOnly ? [] : files,
  items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
  dropEffect: "none",
});

const dispatchDrag = async (target: Element, type: "dragover" | "drop", data: ReturnType<typeof transfer>) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: data });
  await act(() => target.dispatchEvent(event));
  return event;
};

const renderComposer = async (props: Partial<ComponentProps<typeof RunComposer>> = {}) => {
  const addedFiles = vi.fn<(files: File[]) => void>();
  const paneDrop = vi.fn();
  const paneDragOver = vi.fn();
  const onPromptChange = vi.fn();
  const client = createElectronBuildWardenClient({} as DesktopApi);
  const existing = new File(["existing"], "context.txt", { type: "text/plain" });
  const Harness = () => {
    const [files, setFiles] = useState([existing]);
    return <BuildWardenClientProvider client={client}>
      <div onDrop={paneDrop} onDragOver={paneDragOver}>
        <RunComposer
          prompt="Draft" onPromptChange={onPromptChange} selectedMode="code" onModeChange={vi.fn()}
          selectedModelId="model" onModelChange={vi.fn()} modelOptions={[{ value: "model", label: "Model" }]}
          busy={false} onSubmit={vi.fn()} showContextBadge={false}
          attachments={<ChatAttachmentPicker variant="footer" files={files} onChange={setFiles} />}
          onAddAttachmentFiles={(incoming) => {
            addedFiles(incoming);
            setFiles((current) => appendChatAttachmentFiles(current, incoming));
          }}
          {...props}
        />
      </div>
    </BuildWardenClientProvider>;
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(() => root?.render(<Harness />));
  return { addedFiles, paneDrop, paneDragOver, onPromptChange };
};

describe("RunComposer file drops", () => {
  it.each(["default", "chat", "launch", "chat-launch"] as const)("attaches files throughout the %s composer", async (variant) => {
    const { addedFiles, paneDrop, paneDragOver, onPromptChange } = await renderComposer({ variant });
    const image = new File(["image bytes"], "image.png", { type: "image/png" });
    const note = new File(["note"], "note.txt", { type: "text/plain" });
    const textarea = container.querySelector("textarea")!;
    // Chromium exposes the Files type, but no files, while hovering over the input.
    const hoverData = transfer([]);
    expect((await dispatchDrag(textarea, "dragover", hoverData)).defaultPrevented).toBe(true);
    expect(hoverData.dropEffect).toBe("copy");
    expect((await dispatchDrag(textarea, "drop", transfer([image, note]))).defaultPrevented).toBe(true);
    expect(addedFiles).toHaveBeenCalledExactlyOnceWith([image, note]);
    expect(paneDragOver).not.toHaveBeenCalled();
    expect(paneDrop).not.toHaveBeenCalled();
    expect(onPromptChange).not.toHaveBeenCalled();
    expect(textarea.value).toBe("Draft");
    expect(document.activeElement).toBe(textarea);
    expect(container.textContent).toContain("context.txt");
    expect(container.textContent).toContain("image.png");
    expect(container.textContent).toContain("note.txt");
    expect(await readFilesAsChatPayloads(addedFiles.mock.calls[0]![0])).toEqual([
      { fileName: "image.png", mimeType: "image/png", dataBase64: btoa("image bytes") },
      { fileName: "note.txt", mimeType: "text/plain", dataBase64: btoa("note") },
    ]);

    // The toolbar accepts drops too, including transfers exposing files only as items.
    const attachButton = container.querySelector('button[aria-label="Attach files"]')!;
    const extra = new File(["extra"], "extra.txt", { type: "text/plain" });
    expect((await dispatchDrag(attachButton, "drop", transfer([extra], true))).defaultPrevented).toBe(true);
    expect(addedFiles).toHaveBeenLastCalledWith([extra]);
    expect(container.textContent).toContain("extra.txt");
    expect(container.querySelectorAll('button[aria-label="Remove image.png"]')).toHaveLength(1);
  });

  it.each([
    { busy: true },
    { readOnly: true },
    { attachmentInputDisabled: true },
    { isRunActive: true },
    { onAddAttachmentFiles: undefined },
  ])("blocks file drops without navigating when unavailable: %j", async (props) => {
    const { addedFiles, paneDrop } = await renderComposer(props);
    const composer = container.querySelector('[data-ui="composer"]')!;
    const data = transfer([new File(["image"], "image.png")]);
    expect((await dispatchDrag(composer, "dragover", data)).defaultPrevented).toBe(true);
    expect(data.dropEffect).toBe("none");
    expect((await dispatchDrag(composer, "drop", data)).defaultPrevented).toBe(true);
    expect(addedFiles).not.toHaveBeenCalled();
    expect(paneDrop).not.toHaveBeenCalled();
  });

  it("accepts attachments while an active run allows follow-ups", async () => {
    const { addedFiles } = await renderComposer({ isRunActive: true, allowInputWhileActive: true });
    const image = new File(["image"], "image.png");
    await dispatchDrag(container.querySelector("textarea")!, "drop", transfer([image]));
    expect(addedFiles).toHaveBeenCalledExactlyOnceWith([image]);
  });

  it.each(["text/plain", "application/x-buildwarden-run"])("leaves non-file %s drags alone", async (type) => {
    const { addedFiles, paneDrop, paneDragOver } = await renderComposer();
    const data = { ...transfer([]), types: [type] };
    const textarea = container.querySelector("textarea")!;
    expect((await dispatchDrag(textarea, "dragover", data)).defaultPrevented).toBe(false);
    expect((await dispatchDrag(textarea, "drop", data)).defaultPrevented).toBe(false);
    expect(addedFiles).not.toHaveBeenCalled();
    expect(paneDragOver).toHaveBeenCalledOnce();
    expect(paneDrop).toHaveBeenCalledOnce();
  });
});
