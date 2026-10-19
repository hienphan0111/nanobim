import { describe, expect, it } from "vitest";
import { squirrelVersion } from "./squirrel-package.js";

describe("squirrelVersion", () => {
  // Expected values follow electron-winstaller's convertVersion, which names the maker's .nupkg.
  it.each([
    ["1.2.3", "1.2.3"],
    ["1.2.3+build.7", "1.2.3"],
    ["1.2.3-beta.1", "1.2.3-beta1"],
    ["1.2.3-rc.1-hotfix.2+sha.9", "1.2.3-rc1-hotfix2"],
  ])("converts %s to %s", (version, expected) => {
    expect(squirrelVersion(version)).toBe(expected);
  });
});
