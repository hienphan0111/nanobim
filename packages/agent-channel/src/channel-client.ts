import type { Duplex } from "node:stream";
import { validate } from "@mach-bim/contracts";
import { FrameDecoder, FrameError, encodeFrame } from "./frame-codec.js";

export const MAX_REQUEST_TIMEOUT_MS = 60_000;
export const MAX_OUTSTANDING_REQUESTS = 32;

export type ChannelErrorCode = "DEADLINE_EXCEEDED" | "BACKPRESSURE" | "CHANNEL_CLOSED";

export class AgentChannelError extends Error {
  readonly code: ChannelErrorCode;
  /** Wire correlation id, when one was assigned (for logging). */
  readonly requestId: number | undefined;
  constructor(code: ChannelErrorCode, message: string, requestId?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AgentChannelError";
    this.code = code;
    this.requestId = requestId;
  }
}

export interface ChannelClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: ChannelClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface ChannelNotification {
  kind: "notification";
  type: string;
  payload: unknown;
}

export type NotificationHandler = (notification: ChannelNotification) => void;

export interface ChannelReply {
  requestId: number;
  reply: unknown;
}

interface Pending {
  resolve: (value: ChannelReply) => void;
  reject: (error: unknown) => void;
  timer: unknown;
  /** Set while the frame is still waiting to be written. */
  frame: Buffer | undefined;
}

/**
 * Request/reply client over a framed duplex stream. The client owns the wire
 * `requestId`: a per-instance counter starting at 1 that is never reused, so a
 * late reply can never be mistaken for a newer request.
 */
export class AgentChannelClient {
  readonly #stream: Duplex;
  readonly #clock: ChannelClock;
  readonly #decoder = new FrameDecoder();
  readonly #pending = new Map<number, Pending>();
  readonly #queue: number[] = [];
  #nextId = 1;
  #closed = false;
  #closeCause: Error | undefined;
  #waitingForDrain = false;

  readonly #onNotification: NotificationHandler | undefined;

  constructor(
    stream: Duplex,
    clock: ChannelClock = systemClock,
    onNotification?: NotificationHandler,
  ) {
    this.#stream = stream;
    this.#clock = clock;
    this.#onNotification = onNotification;
    stream.on("data", (chunk: Buffer) => this.#onData(chunk));
    stream.on("error", (err: Error) => this.#fail(err));
    stream.on("close", () => this.#fail());
    stream.on("end", () => this.#fail());
  }

  /** Number of unsettled requests (queued or written). */
  get pendingCount(): number {
    return this.#pending.size;
  }

  /** Number of requests waiting for the writer to drain. */
  get queuedCount(): number {
    return this.#queue.length;
  }

  request<T extends object>(
    message: T & { requestId?: never },
    timeoutMs: number,
  ): Promise<ChannelReply> {
    if (this.#closed) {
      return Promise.reject(new AgentChannelError("CHANNEL_CLOSED", "channel is closed", undefined, this.#closeCause));
    }
    if (typeof timeoutMs !== "number" || Number.isNaN(timeoutMs)) {
      return Promise.reject(new TypeError("timeoutMs must be a number"));
    }
    if (this.#pending.size >= MAX_OUTSTANDING_REQUESTS) {
      return Promise.reject(
        new AgentChannelError(
          "BACKPRESSURE",
          `more than ${MAX_OUTSTANDING_REQUESTS} outstanding requests`,
        ),
      );
    }
    const requestId = this.#nextId++;
    let frame: Buffer;
    try {
      const wireMessage = { ...message, requestId };
      // JSON.stringify invokes this hook before encoding the assigned id.
      if ("toJSON" in wireMessage && typeof wireMessage.toJSON === "function") {
        throw new TypeError("message must not define a toJSON serialization hook");
      }
      frame = encodeFrame(wireMessage);
    } catch (err) {
      return Promise.reject(err);
    }
    const deadline = Math.min(Math.max(timeoutMs, 0), MAX_REQUEST_TIMEOUT_MS);
    return new Promise<ChannelReply>((resolve, reject) => {
      const timer = this.#clock.setTimeout(() => {
        // Forget the id; if the frame is still queued it is never written.
        this.#pending.delete(requestId);
        const at = this.#queue.indexOf(requestId);
        if (at >= 0) this.#queue.splice(at, 1);
        reject(
          new AgentChannelError(
            "DEADLINE_EXCEEDED",
            `request ${requestId} exceeded ${deadline} ms`,
            requestId,
          ),
        );
      }, deadline);
      this.#pending.set(requestId, { resolve, reject, timer, frame });
      this.#queue.push(requestId);
      this.#pump();
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#fail();
    this.#stream.end();
  }

  #pump(): void {
    while (!this.#closed && !this.#waitingForDrain) {
      const id = this.#queue.shift();
      if (id === undefined) return;
      const entry = this.#pending.get(id);
      if (entry?.frame === undefined) continue;
      const frame = entry.frame;
      entry.frame = undefined;
      if (!this.#stream.write(frame)) {
        this.#waitingForDrain = true;
        this.#stream.once("drain", () => {
          this.#waitingForDrain = false;
          this.#pump();
        });
      }
    }
  }

  #onData(chunk: Buffer): void {
    if (this.#closed) return;
    let messages: unknown[];
    try {
      messages = this.#decoder.push(chunk);
    } catch (err) {
      this.#destroy(err instanceof FrameError ? err : undefined);
      return;
    }
    for (const message of messages) {
      if (this.#closed) return;
      this.#dispatch(message);
    }
  }

  #dispatch(message: unknown): void {
    if (
      typeof message === "object" &&
      message !== null &&
      "kind" in message &&
      message.kind === "notification"
    ) {
      if (!isNotification(message)) {
        this.#destroy(new FrameError("INVALID_JSON", "invalid notification frame"));
        return;
      }
      this.#onNotification?.(message);
      return;
    }
    const id =
      typeof message === "object" && message !== null && !Array.isArray(message)
        ? (message as { requestId?: unknown }).requestId
        : undefined;
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id >= this.#nextId) {
      this.#destroy(new FrameError("INVALID_JSON", "reply has an unknown requestId"));
      return;
    }
    const entry = this.#pending.get(id);
    if (entry === undefined) return; // late reply to a settled request
    this.#pending.delete(id);
    const at = this.#queue.indexOf(id);
    if (at >= 0) this.#queue.splice(at, 1);
    this.#clock.clearTimeout(entry.timer);
    entry.resolve({ requestId: id, reply: message });
  }

  #destroy(cause?: Error): void {
    this.#fail(cause);
    // Preserve protocol failures for observers even when no request is pending.
    this.#stream.destroy(cause);
  }

  #fail(cause?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeCause = cause;
    this.#queue.length = 0;
    const pending = [...this.#pending];
    this.#pending.clear();
    for (const [id, entry] of pending) {
      this.#clock.clearTimeout(entry.timer);
      entry.reject(new AgentChannelError("CHANNEL_CLOSED", "channel closed", id, cause));
    }
  }
}

function isNotification(message: unknown): message is ChannelNotification {
  return validate("agent-channel-hello-ack#/$defs/notificationFrame", message).ok;
}
