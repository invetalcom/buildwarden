import type { RunUserInputAnswers, RunUserInputRequest } from "./index";

/** Ask through the run/chat question bridge without creating a lasting permission. */
export async function requestOneTimeApproval(
  requestUserInput: ((request: RunUserInputRequest) => Promise<RunUserInputAnswers>) | undefined,
  request: Pick<RunUserInputRequest, "title" | "metadata"> & { details: string },
  signal?: AbortSignal,
): Promise<boolean> {
  if (!requestUserInput || signal?.aborted) return false;
  try {
    const answers = await requestUserInput({
      title: request.title,
      questions: [{
        id: "approval", header: "Approval",
        question: `Allow this action once?\n\n${request.details}`,
        options: [{ label: "Deny" }, { label: "Allow once" }],
        multiSelect: false, allowCustomAnswer: false,
      }],
      metadata: { ...request.metadata, requestKind: "approval" },
    });
    const answer = answers.approval;
    return !signal?.aborted && (answer === "Allow once" || (Array.isArray(answer) && answer.length === 1 && answer[0] === "Allow once"));
  } catch {
    return false;
  }
}
