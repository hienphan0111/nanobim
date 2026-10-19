import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import type { MakerSquirrelConfig } from "@electron-forge/maker-squirrel";
import type { ForgeConfig } from "@electron-forge/shared-types";
import { REQUIRED_FUSES } from "@mach-bim/desktop-policy";
import { SQUIRREL_PACKAGE_NAME } from "./src/main/squirrel-package";

export { SQUIRREL_PACKAGE_NAME };

export const SIGN_CERT_FILE_ENV = "MACH_BIM_SIGN_CERT_FILE";
export const SIGN_CERT_PASSWORD_ENV = "MACH_BIM_SIGN_CERT_PASSWORD";

type Env = Readonly<Record<string, string | undefined>>;

/** Maps each `REQUIRED_FUSES` name onto `FuseV1Options`; an unknown name fails closed at load time. */
export function buildFuseOptions(required: Readonly<Record<string, boolean>> = REQUIRED_FUSES) {
  const options: { version: FuseVersion.V1 } & Partial<Record<FuseV1Options, boolean>> = {
    version: FuseVersion.V1,
  };
  for (const [name, enabled] of Object.entries(required)) {
    const option = FuseV1Options[name as keyof typeof FuseV1Options];
    if (typeof option !== "number") {
      throw new Error(`Unknown fuse in REQUIRED_FUSES: ${name}`);
    }
    options[option] = enabled;
  }
  return options;
}

/** Signing is optional: both variables enable it, neither builds unsigned, exactly one throws. */
export function buildSigningOptions(env: Env): Pick<MakerSquirrelConfig, "certificateFile" | "certificatePassword"> {
  const certificateFile = env[SIGN_CERT_FILE_ENV];
  const certificatePassword = env[SIGN_CERT_PASSWORD_ENV];
  const hasFile = certificateFile !== undefined && certificateFile !== "";
  const hasPassword = certificatePassword !== undefined && certificatePassword !== "";
  if (hasFile && hasPassword) return { certificateFile, certificatePassword };
  if (hasFile || hasPassword) {
    throw new Error(`${SIGN_CERT_FILE_ENV} and ${SIGN_CERT_PASSWORD_ENV} must be set together`);
  }
  return {};
}

// Keep only dist/ and package.json in the app; paths are relative to the app dir with a leading slash.
function ignoreFromApp(path: string): boolean {
  if (path === "" || path === "/package.json" || path === "/dist" || path.startsWith("/dist/")) return false;
  return true;
}

export function buildForgeConfig(env: Env): ForgeConfig {
  return {
    outDir: "out",
    packagerConfig: { name: SQUIRREL_PACKAGE_NAME, asar: true, ignore: ignoreFromApp },
    makers: [
      {
        name: "@electron-forge/maker-squirrel",
        platforms: ["win32"],
        config: {
          // The scoped npm workspace name is not a valid NuGet package ID.
          name: SQUIRREL_PACKAGE_NAME,
          authors: "Mach BIM",
          description: "Mach BIM desktop application",
          ...buildSigningOptions(env),
        } satisfies MakerSquirrelConfig,
      },
    ],
    plugins: [new FusesPlugin(buildFuseOptions())],
  };
}

export default buildForgeConfig(process.env);
