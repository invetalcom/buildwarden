import {
  parseUserInputQuestions,
  USER_INPUT_TOOL_SCHEMA,
  type HarnessToolContext,
  type RunUserInputAnswers,
  type RunUserInputRequest,
} from "@buildwarden/shared";

/** Shared by runs and chats so every native provider has a host-backed question tool. */
export const createUserInputToolContext = (
  requestUserInput: (request: RunUserInputRequest) => Promise<RunUserInputAnswers>,
): HarnessToolContext => ({
  tools: [{
    name: "buildwarden_ask_user",
    description: "Ask one to four questions with clickable choices or free text, and wait for the user's answers.",
    inputSchema: USER_INPUT_TOOL_SCHEMA,
  }],
  executeTool: async (call) => {
    if (call.name !== "buildwarden_ask_user") throw new Error("Unknown user-input tool.");
    const questions = parseUserInputQuestions(call.arguments.questions);
    // Let the worker allocate a request ID; provider call IDs may be reused.
    const answers = await requestUserInput({ questions, title: "Question" });
    return { toolCallId: call.id, name: call.name, ok: true, content: JSON.stringify({ answers }) };
  },
});
