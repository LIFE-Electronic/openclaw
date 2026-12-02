import { createHash } from "node:crypto";

/** The identity travels with the exact user message all the way to transcript persistence. */
type SteerMarker = { runId: string; clientMessageId: string };
type SteerMessage = {
  role: "user";
  content: [{ type: "text"; text: string }];
  timestamp: number;
  __openclaw: { runId: string; steerId: string; steerDigest: string };
};

export function readSteerMarker(message: unknown): SteerMarker | undefined {
  if (
    !message ||
    typeof message !== "object" ||
    !("role" in message) ||
    message.role !== "user" ||
    !("__openclaw" in message)
  )
    return;
  const meta = message.__openclaw;
  if (
    !meta ||
    typeof meta !== "object" ||
    !("steerId" in meta) ||
    typeof meta.steerId !== "string" ||
    !("runId" in meta) ||
    typeof meta.runId !== "string"
  )
    return;
  return { runId: meta.runId, clientMessageId: meta.steerId };
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function committedSteer(message: unknown, runId: string, id: string, text: string) {
  const marker = readSteerMarker(message);
  if (marker?.runId !== runId || marker.clientMessageId !== id) return;
  const meta = (message as SteerMessage).__openclaw;
  return meta.steerDigest === digest(text) ? "delivered" : "conflict";
}

export function createIdentifiedSteering(
  runId: string,
  enqueue: (message: SteerMessage) => void,
  history: () => unknown[] = () => [],
) {
  const inputs = new Map<string, { text: string; delivered: boolean }>();
  const steerIds: string[] = [];
  // A new provider attempt can continue an already steered transcript branch.
  for (const previous of history()) {
    const marker = readSteerMarker(previous);
    if (marker?.runId === runId) steerIds.push(marker.clientMessageId);
  }
  return {
    runId,
    get afterSteerId() {
      return steerIds.at(-1);
    },
    get steerIds() {
      return [...steerIds];
    },
    submit(clientMessageId: string, text: string): "pending" | "delivered" | "conflict" {
      const prior = inputs.get(clientMessageId);
      if (prior)
        return prior.text !== text ? "conflict" : prior.delivered ? "delivered" : "pending";
      // A provider retry can create another attempt for the same foreground run.
      for (const previous of history()) {
        const status = committedSteer(previous, runId, clientMessageId, text);
        if (status) return status;
      }
      enqueue({
        role: "user",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
        __openclaw: { runId, steerId: clientMessageId, steerDigest: digest(text) },
      });
      inputs.set(clientMessageId, { text, delivered: false });
      return "pending";
    },
    persisted(message: unknown) {
      const marker = readSteerMarker(message);
      if (marker?.runId !== runId) return;
      const input = inputs.get(marker.clientMessageId);
      if (!input || input.delivered) return;
      input.delivered = true;
      steerIds.push(marker.clientMessageId);
      return {
        clientMessageId: marker.clientMessageId,
        message: input.text,
        ...(steerIds.length > 1 ? { steerIds: [...steerIds] } : {}),
      };
    },
  };
}
