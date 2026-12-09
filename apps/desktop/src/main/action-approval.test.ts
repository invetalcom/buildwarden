import { requestOneTimeApproval } from "@buildwarden/shared";
import { describe, expect, it, vi } from "vitest";

describe("one-time action approvals", () => {
  it.each([
    { answer: "Allow once", expected: true },
    { answer: ["Allow once"], expected: true },
    { answer: "Deny", expected: false },
    { answer: "yes", expected: false },
    { answer: "Allow always", expected: false },
    { answer: ["Allow once", "Deny"], expected: false },
    { answer: [], expected: false },
  ])("requires an explicit single approval: $answer", async ({ answer, expected }) => {
    await expect(requestOneTimeApproval(async () => ({ approval: answer }), { title: "Approval", details: "Fetch reference" })).resolves.toBe(expected);
  });

  it("denies missing, failed or cancelled question bridges", async () => {
    const request = { title: "Approval", details: "Fetch reference" };
    await expect(requestOneTimeApproval(undefined, request)).resolves.toBe(false);
    await expect(requestOneTimeApproval(async () => { throw new Error("Disconnected"); }, request)).resolves.toBe(false);
    const controller = new AbortController();
    const prompt = vi.fn(async () => {
      controller.abort();
      return { approval: "Allow once" };
    });
    await expect(requestOneTimeApproval(prompt, request, controller.signal)).resolves.toBe(false);
    await expect(requestOneTimeApproval(prompt, request, controller.signal)).resolves.toBe(false);
    expect(prompt).toHaveBeenCalledOnce();
  });
});
