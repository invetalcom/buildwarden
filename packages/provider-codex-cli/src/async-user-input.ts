import type { RunUserInputAnswers, RunUserInputRequest } from "@buildwarden/shared";

/** An async question has no RPC to reply to; its answer becomes input to the next turn. */
export const answerCodexAsyncQuestion = async (
  request: RunUserInputRequest,
  requestUserInput: (request: RunUserInputRequest) => Promise<RunUserInputAnswers>,
  signal: AbortSignal,
): Promise<string> => {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Run cancelled."));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const answers = await Promise.race([requestUserInput(request), cancelled]);
    signal.throwIfAborted();
    return JSON.stringify({
      itemId: request.requestId,
      answers: request.questions.map((question) => ({ question: question.question, answer: answers[question.id] })),
    });
  } finally {
    signal.removeEventListener("abort", abort);
  }
};
