/**
 * Squirrel/NuGet package id. `forge.config.ts` passes it to the Squirrel maker and the updater uses it to name
 * the staged `.nupkg`, so the two cannot drift. Kept outside `forge.config.ts` so the main bundle does not
 * pull in the Forge tooling.
 */
export const SQUIRREL_PACKAGE_NAME = "MachBIM";

/**
 * NuGet v1 form of a semver, as the Squirrel maker (electron-winstaller `convertVersion`) writes it into the
 * `.nupkg` name and nuspec: build metadata is dropped and dots are removed from the prerelease.
 */
export function squirrelVersion(version: string): string {
  const [core = "", ...prerelease] = (version.split("+")[0] ?? version).split("-");
  return prerelease.length > 0 ? `${core}-${prerelease.join("-").replace(/\./g, "")}` : core;
}
