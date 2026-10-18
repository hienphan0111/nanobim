import { randomUUID } from "node:crypto";
import { RendererSessionRegistry } from "@mach-bim/bridge-core";

/**
 * The session id has to be on the command line before the BrowserWindow (and so its
 * webContents id) exists. `reserve` allocates it, `registry.open` then binds it.
 */
export function createSessionIssuer(newId: () => string = randomUUID) {
  let reserved: string | undefined;
  const registry = new RendererSessionRegistry(() => {
    if (reserved === undefined) throw new Error("no renderer session id reserved");
    const id = reserved;
    reserved = undefined;
    return id;
  });
  return {
    registry,
    reserve(): string {
      reserved = newId();
      return reserved;
    },
  };
}
