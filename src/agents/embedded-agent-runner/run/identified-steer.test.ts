import { describe, expect, it, vi } from "vitest";
import { createIdentifiedSteering, readSteerMarker } from "./identified-steer.js";

describe("identified foreground steering", () => {
  it("recovers committed input when the runner changes attempts", () => {
    const enqueue = vi.fn();
    const first = createIdentifiedSteering("run", enqueue);
    first.submit("one", "original");
    const persisted = enqueue.mock.calls[0][0];
    expect(first.afterSteerId).toBeUndefined();
    first.persisted(persisted);
    expect(first.afterSteerId).toBe("one");
    const retry = createIdentifiedSteering("run", enqueue, () => [persisted]);
    expect(retry.afterSteerId).toBe("one");
    expect(retry.submit("one", "original")).toBe("delivered");
    expect(retry.submit("one", "changed")).toBe("conflict");
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("injects each client ID once and acknowledges only its persisted message", () => {
    const enqueue = vi.fn();
    const steering = createIdentifiedSteering("run", enqueue);
    expect(steering.submit("a", "same")).toBe("pending");
    expect(steering.submit("a", "same")).toBe("pending");
    expect(steering.submit("b", "same")).toBe("pending");
    expect(steering.submit("a", "different")).toBe("conflict");
    const messages = enqueue.mock.calls.map(([message]) => message);
    expect(messages.map(readSteerMarker)).toEqual([
      { runId: "run", clientMessageId: "a" },
      { runId: "run", clientMessageId: "b" },
    ]);
    expect(steering.persisted(messages[0])).toEqual({ clientMessageId: "a", message: "same" });
    expect(steering.submit("a", "same")).toBe("delivered");
    expect(steering.submit("b", "same")).toBe("pending");
    expect(steering.persisted(messages[1])?.steerIds).toEqual(["a", "b"]);
    expect(steering.steerIds).toEqual(["a", "b"]);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });
});
