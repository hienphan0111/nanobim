import { FuseV1Options } from "@electron/fuses";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import { REQUIRED_FUSES, verifyFuses } from "@mach-bim/desktop-policy";
import { afterEach, describe, expect, it, vi } from "vitest";
import forgeConfig, { buildForgeConfig, buildFuseOptions } from "../forge.config";

function fuseNames(config: ReturnType<typeof buildForgeConfig>): Record<string, boolean> {
  const plugin = config.plugins?.[0];
  if (!(plugin instanceof FusesPlugin)) {
    throw new Error("fuses plugin missing");
  }
  const names: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(plugin.fusesConfig)) {
    const name = FuseV1Options[Number(key)];
    if (name !== undefined && typeof value === "boolean") names[name] = value;
  }
  return names;
}

function squirrelMaker(config: ReturnType<typeof buildForgeConfig>) {
  const maker = config.makers?.[0];
  if (!maker || !("name" in maker)) throw new Error("Squirrel maker missing");
  return maker;
}

function squirrelConfig(config: ReturnType<typeof buildForgeConfig>) {
  const options: unknown = squirrelMaker(config).config;
  if (!options || typeof options !== "object") throw new Error("Squirrel config missing");
  return options;
}

async function loadWithSigningEnv(file?: string, password?: string) {
  vi.stubEnv("MACH_BIM_SIGN_CERT_FILE", file);
  vi.stubEnv("MACH_BIM_SIGN_CERT_PASSWORD", password);
  vi.resetModules();
  return (await import("../forge.config")).default;
}

describe("forge config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("applies exactly the required fuses", () => {
    const names = fuseNames(forgeConfig);
    expect(Object.keys(names).sort()).toEqual(Object.keys(REQUIRED_FUSES).sort());
    expect(verifyFuses(names)).toEqual([]);
    for (const key of Object.keys(names)) {
      expect(verifyFuses({ ...names, [key]: !names[key] })).not.toEqual([]);
    }
  });

  it("rejects unknown required fuses", () => {
    expect(() => buildFuseOptions({ UnknownFuse: true })).toThrow("Unknown fuse");
  });

  it("packages with asar, out dir and a single win32 Squirrel maker", () => {
    expect(forgeConfig.packagerConfig?.asar).toBeTruthy();
    expect(forgeConfig.outDir).toBe("out");
    expect(forgeConfig.makers).toHaveLength(1);
    const maker = squirrelMaker(forgeConfig);
    expect(maker.name).toBe("@electron-forge/maker-squirrel");
    expect(maker.platforms).toEqual(["win32"]);
  });

  it("supplies a valid installer identity and required NuGet metadata", () => {
    expect(forgeConfig.packagerConfig?.name).toBe("MachBIM");
    expect(squirrelConfig(forgeConfig)).toMatchObject({
      name: expect.stringMatching(/^[A-Za-z0-9_]+$/),
      authors: expect.stringMatching(/\S/),
      description: expect.stringMatching(/\S/),
    });
  });

  it("ships only dist/ and package.json", () => {
    const ignore = forgeConfig.packagerConfig?.ignore;
    if (typeof ignore !== "function") throw new Error("App ignore function missing");
    expect(ignore("")).toBe(false);
    expect(ignore("/dist")).toBe(false);
    expect(ignore("/dist/main/index.js")).toBe(false);
    expect(ignore("/package.json")).toBe(false);
    expect(ignore("/src/main/index.ts")).toBe(true);
    expect(ignore("/node_modules/react/index.js")).toBe(true);
    expect(ignore("/out/make")).toBe(true);
  });

  it("loads unsigned without signing variables", async () => {
    const config = squirrelConfig(await loadWithSigningEnv());
    expect(config).not.toHaveProperty("certificateFile");
    expect(config).not.toHaveProperty("certificatePassword");
  });

  it("loads the certificate when both variables are set", async () => {
    const config = squirrelConfig(await loadWithSigningEnv("c:/cert.pfx", "pw"));
    expect(config).toMatchObject({ certificateFile: "c:/cert.pfx", certificatePassword: "pw" });
  });

  it.each([
    ["c:/cert.pfx", undefined],
    [undefined, "pw"],
    ["c:/cert.pfx", ""],
    ["", "pw"],
  ])("rejects partial signing configuration at load time (%s, %s)", async (file, password) => {
    await expect(loadWithSigningEnv(file, password)).rejects.toThrow("must be set together");
  });
});
