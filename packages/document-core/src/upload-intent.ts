import { validate } from "@mach-bim/contracts";
import type { FieldError } from "@mach-bim/contracts";

/** Injected limits; defaults are pending DEC2-06, so none are hard-coded here. */
export interface UploadPolicy {
  maxBytes: number;
  allowedMimeTypes: readonly string[];
}

/**
 * Validates the `upload-intent` schema first; policy limits are only applied
 * to a schema-valid intent. Returns field errors (empty when acceptable).
 */
export function checkUploadIntent(file: unknown, policy: UploadPolicy): FieldError[] {
  const schema = validate("upload-intent", file);
  if (!schema.ok) return schema.errors;
  const intent = file as { sizeBytes: number; mimeType: string };
  const errors: FieldError[] = [];
  if (intent.sizeBytes > policy.maxBytes) {
    errors.push({
      path: "/sizeBytes",
      code: "maxBytes",
      message: `must not exceed ${policy.maxBytes} bytes`,
    });
  }
  if (!policy.allowedMimeTypes.includes(intent.mimeType)) {
    errors.push({ path: "/mimeType", code: "allowedMimeTypes", message: "MIME type is not allowed" });
  }
  return errors;
}
