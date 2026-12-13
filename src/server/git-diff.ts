import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { z } from "zod";

const execute = promisify(execFile);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
// Read only local Git objects. No fetch, credential helpers or external diff
// drivers; an absent tracking ref is not the same as an empty diff.
export const diffToRemote = async (cwd: string, signal: AbortSignal) => {
  if (!path.isAbsolute(cwd)) {
    throw new Error("Expected an absolute working directory");
  }
  const run = async (...args: string[]) => {
    try {
      const result = await execute(
        "git",
        ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
        {
          cwd,
          env: {
            ...process.env,
            GIT_NO_LAZY_FETCH: "1",
            GIT_TERMINAL_PROMPT: "0",
          },
          maxBuffer: 8 * 1024 * 1024,
          signal,
          timeout: 10_000,
          windowsHide: true,
        }
      );
      return result.stdout;
    } catch {
      throw new Error(
        "A local Git checkout with a tracking branch and a diff below 8 MiB is required"
      );
    }
  };
  const base = await run("merge-base", "HEAD", "@{upstream}");
  const sha = commit.parse(base.trim());
  const diff = await run(
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    sha,
    "--"
  );
  return { diff, sha };
};
