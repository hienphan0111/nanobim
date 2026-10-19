/**
 * Squirrel/NuGet package id. `forge.config.ts` passes it to the Squirrel maker and the updater uses it to name
 * the staged `.nupkg`, so the two cannot drift. Kept outside `forge.config.ts` so the main bundle does not
 * pull in the Forge tooling.
 */
export const SQUIRREL_PACKAGE_NAME = "MachBIM";
