import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, test, expect } from "vitest";

import { createUniqueDirectory } from "../src/server/unique-directory.js";

describe("Unique directories", () => {
  test("claims unique directory names without overwrites or child traversal", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "pi-unique-"))
    );
    try {
      const params = {
        path: path.join(root, "nested", "files"),
        subdirectories: ["images"],
      };
      const claims = await Promise.all([
        createUniqueDirectory(params),
        createUniqueDirectory(params),
      ]);
      expect(claims.map((x) => x.path).toSorted()).toStrictEqual([
        params.path,
        `${params.path}-2`,
      ]);
      expect(claims.every((x) => x.subdirectoriesCreated)).toBeTruthy();
      await expect(
        createUniqueDirectory({ ...params, subdirectories: ["../outside"] })
      ).rejects.toThrow(/directory/iu);
      const via = path.join(root, "alias");
      await symlink(root, via, "junction");
      await expect(
        createUniqueDirectory({ path: path.join(via, "x") })
      ).rejects.toThrow(/directory/iu);
      await expect(
        createUniqueDirectory({
          path: path.join(via, "x"),
          resolveSymlinksThrough: via,
        })
      ).resolves.toMatchObject({ path: path.join(root, "x") });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
