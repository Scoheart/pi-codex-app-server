import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";

import type { FsCreateUniqueDirectoryParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/FsCreateUniqueDirectoryParams.js";

const create = async (directory: string) => {
  try {
    await mkdir(directory, { mode: 0o700 });
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
};
const component = (name: string) =>
  name.length > 0 &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\\") &&
  !name.includes("\0");
const resolveParent = async (parent: string, through?: string | null) => {
  const root = through ?? path.parse(parent).root;
  const relative = path.relative(root, parent);
  if (
    !path.isAbsolute(root) ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Expected an absolute ancestor");
  }
  let directory = await realpath(root);
  // Walk below the trusted prefix without using recursive mkdir through symlinks.
  for (const child of relative.split(path.sep).filter(Boolean)) {
    directory = path.join(directory, child);
    // eslint-disable-next-line no-await-in-loop -- Validate every component before entering it.
    if (await create(directory)) {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- Reject non-directories before descending.
    const info = await lstat(directory);
    if (!info.isDirectory()) {
      throw new Error("Expected a directory without symlinks");
    }
  }
  return directory;
};
export const createUniqueDirectory = async (
  params: FsCreateUniqueDirectoryParams
) => {
  const name = path.basename(params.path);
  const children = params.subdirectories ?? [];
  if (
    !path.isAbsolute(params.path) ||
    !component(name) ||
    Buffer.byteLength(name) > 218 ||
    children.length > 16 ||
    children.length !== new Set(children).size ||
    !children.every(component)
  ) {
    throw new Error("Invalid directory name or children");
  }
  const parent = await resolveParent(
    path.dirname(path.resolve(params.path)),
    params.resolveSymlinksThrough
  );
  for (let attempt = 1; attempt <= 104; attempt += 1) {
    const suffix = attempt > 100 ? randomUUID() : String(attempt);
    const candidate = path.join(
      parent,
      attempt === 1 ? name : `${name}-${suffix}`
    );
    // eslint-disable-next-line no-await-in-loop -- mkdir is the atomic name claim.
    if (await create(candidate)) {
      // eslint-disable-next-line no-await-in-loop -- Only populate the directory we claimed.
      const results = await Promise.allSettled(
        children.map((child) =>
          mkdir(path.join(candidate, child), { mode: 0o700 })
        )
      );
      return {
        path: candidate,
        subdirectoriesCreated: results.every((r) => r.status === "fulfilled"),
      };
    }
  }
  throw new Error("Cannot claim a unique directory");
};
