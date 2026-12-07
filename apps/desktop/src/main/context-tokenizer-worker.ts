import { parentPort } from "node:worker_threads";

type TokenCountRequest = { type: "count"; requestId: number; prompt: string; history: string };

const port = parentPort;
if (!port) {
  throw new Error("context-tokenizer-worker requires parentPort.");
}

let tokenizerPromise: Promise<(text: string) => number> | null = null;

const loadCountTokens = (): Promise<(text: string) => number> => {
  tokenizerPromise ??= import("gpt-tokenizer")
    .then((mod) => (text: string) => mod.countTokens(text))
    .catch((error) => {
      tokenizerPromise = null;
      throw error;
    });
  return tokenizerPromise;
};

port.on("message", (message: TokenCountRequest) => {
  if (message.type !== "count") return;
  void loadCountTokens()
    .then((count) => {
      const prompt = message.prompt.trim() ? count(message.prompt) : 0;
      const history = message.history.trim() ? count(message.history) : 0;
      port.postMessage({ type: "ok", requestId: message.requestId, prompt, history });
    })
    .catch(() => {
      port.postMessage({ type: "error", requestId: message.requestId });
    });
});
