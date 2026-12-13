import { realpathSync } from "node:fs";
import path from "node:path";

export const workspaceCwd = (
  requested: string | undefined,
  fallback: string,
  workspaceRoot?: string
): string =>
  workspaceRoot
    ? realpathSync(workspaceRoot)
    : path.resolve(requested ?? fallback);
