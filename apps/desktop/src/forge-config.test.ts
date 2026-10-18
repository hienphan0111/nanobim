import { FuseV1Options } from "@electron/fuses";
import { REQUIRED_FUSES, verifyFuses } from "@mach-bim/desktop-policy";
import { describe, expect, it } from "vitest";
import forgeConfig, { buildForgeConfig } from "../forge.config";

function fuseNames(config: ReturnType<typeof buildForgeConfig>): Record<string, boolean> {
  const plugin = config.plugins?.[0];
  if (plugin === undefined || typeof plugin !== "object" || !("fusesConfig" in plugin)) {
    throw new Error("fuses plugin missing");
  }
  const options = plugin.fusesConfig as unknown as Record<string, unknown>;
  const names: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(options)) {
    const name = FuseV1Options[Number(key)];
    if (name !== undefined && typeof value === "boolean") names[name] = value;
  }
  return names;
}

function squirrelConfig(config: ReturnType<typeof buildForgeConfig>): Record<string, unknown> {
  return (config.makers?.[0] as unknown as { config: Record<string, unknown> }).config;
}

describe("forge config", () => {
  it("applies exactly the required fuses", () => {
    const names = fuseNames(forgeConfig);
    expect(Object.keys(names).sort()).toEqual(Object.keys(REQUIRED_FUSES).sort());
    expect(verifyFuses(names)).toEqual([]);
    for (const key of Object.keys(names)) {
      expect(verifyFuses({ ...names, [key]: !names[key] })).not.toEqual([]);
    }
  });

  it("packages with asar, out dir and a single win32 Squirrel maker", () => {
    expect(forgeConfig.packagerConfig?.asar).toBeTruthy();
    expect(forgeConfig.outDir).toBe("out");
    expect(forgeConfig.makers).toHaveLength(1);
    const maker = forgeConfig.makers?.[0] as unknown as { name: string; platforms: string[] };
    expect(maker.name).toBe("@electron-forge/maker-squirrel");
    expect(maker.platforms).toEqual(["win32"]);
  });

  it("ships only dist/ and package.json", () => {
    const ignore = forgeConfig.packagerConfig?.ignore as (path: string) => boolean;
    expect(ignore("/dist/main/index.js")).toBe(false);
    expect(ignore("/package.json")).toBe(false);
    expect(ignore("/src/main/index.ts")).toBe(true);
    expect(ignore("/node_modules/react/index.js")).toBe(true);
    expect(ignore("/out/make")).toBe(true);
  });

  it("builds unsigned without signing variables", () => {
    const config = squirrelConfig(buildForgeConfig({}));
    expect(config).not.toHaveProperty("certificateFile");
    expect(config).not.toHaveProperty("certificatePassword");
  });

  it("passes the certificate through when both variables are set", () => {
    const config = squirrelConfig(
      buildForgeConfig({ MACH_BIM_SIGN_CERT_FILE: "c:/cert.pfx", MACH_BIM_SIGN_CERT_PASSWORD: "pw" }),
    );
    expect(config).toMatchObject({ certificateFile: "c:/cert.pfx", certificatePassword: "pw" });
  });

  it("throws when only one signing variable is set", () => {
    expect(() => buildForgeConfig({ MACH_BIM_SIGN_CERT_FILE: "c:/cert.pfx" })).toThrow();
    expect(() => buildForgeConfig({ MACH_BIM_SIGN_CERT_PASSWORD: "pw" })).toThrow();
  });
});
