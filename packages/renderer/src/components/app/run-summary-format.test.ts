import { expect, it } from "vitest";
import { runActivityTime } from "./run-summary-format";

it("takes a run's end as its time, unless the run works again", () => {
  const finishedAt = "2026-01-01T10:00:00.000Z";
  const updatedAt = "2026-01-02T10:00:00.000Z";
  for (const status of ["completed", "failed", "cancelled"] as const) {
    expect(runActivityTime({ status, finishedAt, updatedAt })).toBe(finishedAt);
  }
  for (const status of ["queued", "preparing", "running"] as const) {
    expect(runActivityTime({ status, finishedAt, updatedAt })).toBe(updatedAt);
  }
  expect(runActivityTime({ status: "cancelled", finishedAt: null, updatedAt })).toBe(updatedAt);
});
