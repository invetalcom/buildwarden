import { describe, expect, it, vi } from "vitest";
import { HostEventBus } from "./host-events";

describe("HostEventBus", () => {
  it("fans events out to independent transport subscribers and supports disposal", () => {
    const events = new HostEventBus();
    const ipcSubscriber = vi.fn();
    const websocketSubscriber = vi.fn();
    const disposeIpc = events.subscribe("task", ipcSubscriber);
    events.subscribe("task", websocketSubscriber);

    const payload = { projectId: "project-1", taskId: "task-1", status: "in_progress" as const };
    events.publish("task", payload);
    disposeIpc();
    events.publish("task", { ...payload, status: "done" });

    expect(ipcSubscriber).toHaveBeenCalledTimes(1);
    expect(ipcSubscriber).toHaveBeenCalledWith(payload);
    expect(websocketSubscriber).toHaveBeenCalledTimes(2);
  });

  it("delivers an event past a listener that throws, without failing the publisher", () => {
    const events = new HostEventBus();
    const reached = vi.fn();
    events.subscribe("task", () => { throw new Error("client gone"); });
    events.subscribe("task", reached);

    const payload = { projectId: "project-1", taskId: "task-1", status: "done" as const };
    expect(() => events.publish("task", payload)).not.toThrow();

    expect(reached).toHaveBeenCalledWith(payload);
  });
});
