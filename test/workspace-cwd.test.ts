import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, test } from "vitest";

import { workspaceCwd } from "../src/config/workspace-cwd.js";

describe("Pi workspace", () => {
  test("pins default, explicit, and legacy session locations to the configured root", () => {
    const temp = mkdtempSync(path.join(tmpdir(), "pi-workspace-"));
    try {
      const root = path.join(temp, "ai");
      const nested = path.join(root, "registry");
      const other = path.join(temp, "ai-other");
      mkdirSync(nested, { recursive: true });
      mkdirSync(other);
      symlinkSync(other, path.join(root, "external"), "junction");
      const requested = [
        undefined,
        "registry",
        nested,
        other,
        path.join(root, "external"),
      ];
      expect(
        new Set(requested.map((cwd) => workspaceCwd(cwd, other, root)))
      ).toStrictEqual(new Set([realpathSync(root)]));
      expect(workspaceCwd(undefined, other)).toBe(other);
      expect(workspaceCwd(nested, other)).toBe(nested);
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  });
});
