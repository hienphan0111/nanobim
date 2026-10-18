import { win32 } from "node:path";
import { DEFAULT_FILE_HANDLE_TTL_MS } from "@mach-bim/bridge-core";
import type { BridgeHandler, FileHandleRegistry } from "@mach-bim/bridge-core";

const MAX_NAME_CHARS = 200;
const FALLBACK_MIME = "application/octet-stream";

// Fixed map by extension; the type is never sniffed from content.
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  rvt: "application/octet-stream",
  dwg: "application/acad",
  dxf: "image/vnd.dxf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
};

export interface PickedFileStats {
  size: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface AssetsPickOptions<W> {
  showOpenDialog: (
    window: W | undefined,
    options: { properties: ["openFile"] },
  ) => Promise<{ canceled: boolean; filePaths: string[] }>;
  /** Must not follow symlinks (`fs.lstat`). */
  lstat: (path: string) => Promise<PickedFileStats>;
  registry: FileHandleRegistry;
  getWindow: () => W | undefined;
}

const CANCELLED = { ok: true, statusCode: 200, result: { cancelled: true, file: null } } as const;

const mimeTypeFor = (name: string): string => {
  const ext = win32.extname(name).slice(1).toLowerCase();
  return Object.hasOwn(MIME_BY_EXTENSION, ext) ? (MIME_BY_EXTENSION[ext] ?? FALLBACK_MIME) : FALLBACK_MIME;
};

const isUncPath = (p: string): boolean => p.startsWith("\\\\") || p.startsWith("//");

// Counts code points like the schema's maxLength; keeps the extension so the name still matches its type.
const truncateName = (name: string): string => {
  const chars = Array.from(name);
  if (chars.length <= MAX_NAME_CHARS) return name;
  const ext = Array.from(win32.extname(name));
  if (ext.length >= MAX_NAME_CHARS) return chars.slice(0, MAX_NAME_CHARS).join("");
  return [...chars.slice(0, MAX_NAME_CHARS - ext.length), ...ext].join("");
};

/**
 * Single-file picker. The absolute path stays in main behind a short-lived handle;
 * rejected selections (UNC, symlink, non-regular) look like a cancel. One dialog per session.
 */
export function createAssetsPickHandler<W>(options: AssetsPickOptions<W>): BridgeHandler {
  const busySessions = new Set<string>();
  return async (command) => {
    const session = command.rendererSessionId;
    if (busySessions.has(session)) {
      return {
        ok: false,
        statusCode: 429,
        error: { code: "IPC_LIMIT_EXCEEDED", message: "A file dialog is already open", retryable: true },
      };
    }
    busySessions.add(session);
    try {
      const picked = await options.showOpenDialog(options.getWindow(), { properties: ["openFile"] });
      const path = picked.filePaths[0];
      if (picked.canceled || path === undefined || isUncPath(path)) return CANCELLED;
      const stats = await options.lstat(path);
      if (stats.isSymbolicLink() || !stats.isFile()) return CANCELLED;
      const fullName = win32.basename(path);
      const name = truncateName(fullName);
      const mimeType = mimeTypeFor(fullName);
      const info = options.registry.register({
        absolutePath: path,
        filename: name,
        mimeType,
        sizeBytes: stats.size,
        rendererSessionId: session,
        ttlMs: DEFAULT_FILE_HANDLE_TTL_MS,
      });
      return {
        ok: true,
        statusCode: 200,
        result: {
          cancelled: false,
          file: { handleId: info.handleId, name: info.filename, mimeType, sizeBytes: stats.size },
        },
      };
    } catch {
      return CANCELLED;
    } finally {
      busySessions.delete(session);
    }
  };
}
