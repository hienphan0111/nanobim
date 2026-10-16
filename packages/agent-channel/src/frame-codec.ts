export const MAX_FRAME_BYTES = 1_048_576;
const HEADER_BYTES = 4;

export type FrameErrorCode =
  | "FRAME_TOO_LARGE"
  | "INVALID_UTF8"
  | "INVALID_JSON"
  | "DECODER_FAILED";

export class FrameError extends Error {
  readonly code: FrameErrorCode;
  constructor(code: FrameErrorCode, message: string) {
    super(message);
    this.name = "FrameError";
    this.code = code;
  }
}

export function encodeFrame(obj: unknown): Buffer {
  const json = JSON.stringify(obj);
  if (json === undefined) throw new FrameError("INVALID_JSON", "value is not JSON-serializable");
  const payload = Buffer.from(json, "utf8");
  if (payload.length > MAX_FRAME_BYTES) {
    throw new FrameError("FRAME_TOO_LARGE", `payload ${payload.length} exceeds ${MAX_FRAME_BYTES}`);
  }
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

export class FrameDecoder {
  #state: "ready" | "error" = "ready";
  #error: FrameError | undefined;
  #header = Buffer.alloc(HEADER_BYTES);
  #headerFill = 0;
  #payload: Buffer | undefined;
  #payloadFill = 0;
  readonly #utf8 = new TextDecoder("utf-8", { fatal: true });

  get state(): "ready" | "error" {
    return this.#state;
  }

  get error(): FrameError | undefined {
    return this.#error;
  }

  push(chunk: Uint8Array): unknown[] {
    if (this.#state === "error") {
      throw new FrameError("DECODER_FAILED", `decoder is in error state: ${this.#error?.message}`);
    }
    const messages: unknown[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (this.#payload === undefined) {
        const take = Math.min(HEADER_BYTES - this.#headerFill, chunk.length - offset);
        this.#header.set(chunk.subarray(offset, offset + take), this.#headerFill);
        this.#headerFill += take;
        offset += take;
        if (this.#headerFill < HEADER_BYTES) break;
        const length = this.#header.readUInt32LE(0);
        if (length > MAX_FRAME_BYTES) {
          throw this.#fail("FRAME_TOO_LARGE", `frame length ${length} exceeds ${MAX_FRAME_BYTES}`);
        }
        this.#headerFill = 0;
        this.#payload = Buffer.alloc(length);
        this.#payloadFill = 0;
      }
      const payload = this.#payload;
      const take = Math.min(payload.length - this.#payloadFill, chunk.length - offset);
      payload.set(chunk.subarray(offset, offset + take), this.#payloadFill);
      this.#payloadFill += take;
      offset += take;
      if (this.#payloadFill < payload.length) break;
      this.#payload = undefined;
      messages.push(this.#parse(payload));
    }
    return messages;
  }

  #parse(payload: Buffer): unknown {
    let text: string;
    try {
      text = this.#utf8.decode(payload);
    } catch {
      throw this.#fail("INVALID_UTF8", "frame payload is not valid UTF-8");
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw this.#fail("INVALID_JSON", "frame payload is not valid JSON");
    }
  }

  #fail(code: FrameErrorCode, message: string): FrameError {
    this.#state = "error";
    this.#error = new FrameError(code, message);
    this.#payload = undefined;
    return this.#error;
  }
}
