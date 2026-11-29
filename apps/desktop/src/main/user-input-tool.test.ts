import { describe, expect, it, vi } from "vitest";
import { startCursorOrchestrationMcp } from "@buildwarden/provider-cursor-agent";
import type { RunUserInputAnswers } from "@buildwarden/shared";
import { createUserInputToolContext } from "./user-input-tool";

const questions = ["format", "version", "depth", "samples"].map((id) => ({
  id, header: id, question: `Choose ${id}`, options: [{ label: "First", description: "First choice" }, { label: "Second", description: "Second choice" }],
  multiSelect: false, allowCustomAnswer: true,
}));

describe("host-backed question tools", () => {
  it("exposes a four-question tool to Cursor over MCP and waits for the selected answers", async () => {
    let answer!: (value: RunUserInputAnswers) => void;
    const requestUserInput = vi.fn(() => new Promise<RunUserInputAnswers>((resolve) => { answer = resolve; }));
    const bridge = await startCursorOrchestrationMcp(createUserInputToolContext(requestUserInput));
    if (!bridge) throw Error("Missing Cursor MCP bridge");
    const rpc = async (method: string, params = {}) => {
      const response = await fetch(bridge.config.url, { method: "POST",
        headers: Object.fromEntries(bridge.config.headers.map(({ name, value }) => [name, value])),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return response.json();
    };
    try {
      expect(await rpc("tools/list")).toMatchObject({ result: { tools: [{ name: "buildwarden_ask_user",
        inputSchema: { properties: { questions: { maxItems: 4 } } },
      }] } });
      const completed = vi.fn();
      const result = rpc("tools/call", { name: "buildwarden_ask_user", arguments: { questions } }).then(completed);
      await vi.waitFor(() => expect(requestUserInput).toHaveBeenCalledOnce());
      expect(requestUserInput).toHaveBeenCalledWith(expect.objectContaining({ questions }));
      expect(completed).not.toHaveBeenCalled();
      const answers = { format: "First", version: "Second", depth: "First", samples: "Second" };
      answer(answers);
      await result;
      expect(completed).toHaveBeenCalledWith(expect.objectContaining({ result: {
        content: [{ type: "text", text: JSON.stringify({ answers }) }], isError: false,
      } }));
    } finally {
      answer?.({});
      await bridge.close();
    }
  });

  it("rejects invalid batches before opening the UI", async () => {
    const requestUserInput = vi.fn();
    const context = createUserInputToolContext(requestUserInput);
    for (const invalid of [[], [...questions, { ...questions[0], id: "extra" }], [questions[0], questions[0]]]) {
      await expect(context.executeTool({ id: "call", name: "buildwarden_ask_user", arguments: { questions: invalid } })).rejects.toThrow();
    }
    expect(requestUserInput).not.toHaveBeenCalled();
  });
});
