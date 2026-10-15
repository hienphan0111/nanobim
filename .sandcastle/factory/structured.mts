import type { z } from "zod";

/**
 * Tag extraction for runs inside `createSandbox()`, which does not accept the
 * `output` option. Mirrors Sandcastle's own extractor: last `<tag>…</tag>` in
 * the combined stdout, optional ``` fences stripped, JSON parsed, schema checked.
 */
export class TagOutputError extends Error {
  constructor(
    message: string,
    readonly tag: string,
    readonly raw?: string,
  ) {
    super(message);
    this.name = "TagOutputError";
  }
}

export function findLastTagContent(text: string, tag: string): string | undefined {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const end = text.lastIndexOf(close);
  if (end === -1) return undefined;
  const start = text.lastIndexOf(open, end);
  if (start === -1) return undefined;
  return text.slice(start + open.length, end);
}

const unwrapFences = (value: string): string => {
  const match = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(value);
  return match?.[1] ?? value;
};

export function parseTagged<T>(text: string, tag: string, schema: z.ZodType<T>): T {
  const raw = findLastTagContent(text, tag);
  if (raw === undefined) {
    throw new TagOutputError(`<${tag}> block not found in agent output`, tag);
  }
  let json: unknown;
  try {
    json = JSON.parse(unwrapFences(raw.trim()));
  } catch (cause) {
    throw new TagOutputError(
      `<${tag}> block is not valid JSON: ${(cause as Error).message}`,
      tag,
      raw,
    );
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new TagOutputError(
      `<${tag}> block failed schema validation: ${parsed.error.message}`,
      tag,
      raw,
    );
  }
  return parsed.data;
}
