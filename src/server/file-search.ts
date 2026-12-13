import { readdir } from "node:fs/promises";
import path from "node:path";

import type { FuzzyFileSearchResult } from "../../vendor/openai-codex-app-server-protocol/typescript/FuzzyFileSearchResult.js";
import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";

const skip = new Set([
  ".git",
  "node_modules",
  ".cache",
  ".env",
  ".ssh",
  ".gnupg",
]);
const match = (relative: string, query: string): number[] | undefined => {
  const indices: number[] = [];
  let next = 0;
  for (const char of query) {
    const index = relative.indexOf(char, next);
    if (index === -1) {
      return;
    }
    indices.push(index);
    next = index + char.length;
  }
  return indices;
};

export const searchFiles = async (
  roots: string[],
  term: string,
  signal: AbortSignal
): Promise<FuzzyFileSearchResult[]> => {
  if (
    roots.length > 32 ||
    term.length > 256 ||
    roots.some((root) => !path.isAbsolute(root))
  ) {
    throw new Error(
      "Expected up to 32 absolute search roots and a short query"
    );
  }
  const query = term.toLowerCase();
  const pending = [...new Set(roots)].map((root) => ({ dir: root, root }));
  const hits: FuzzyFileSearchResult[] = [];
  let remaining = 25_000;
  // Bounded breadth-first walk; never follow directory symlinks.
  for (let i = 0; i < pending.length && remaining > 0; i += 1) {
    signal.throwIfAborted();
    const entry = pending[i];
    if (!entry) {
      break;
    }
    const { dir, root } = entry;
    let files;
    try {
      // eslint-disable-next-line no-await-in-loop -- Don't fan out thousands of filesystem operations.
      files = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      remaining -= 1;
      if (remaining < 0) {
        break;
      }
      if (skip.has(file.name) || (!file.isFile() && !file.isDirectory())) {
        continue;
      }
      const full = path.join(dir, file.name);
      if (file.isDirectory()) {
        pending.push({ dir: full, root });
      }
      const relative = path.relative(root, full);
      const indices = match(relative.toLowerCase(), query);
      if (!indices) {
        continue;
      }
      const score = Math.max(
        0,
        10_000 -
          relative.length -
          (indices.at(-1) ?? 0) +
          (file.name.toLowerCase().startsWith(query) ? 2000 : 0)
      );
      hits.push({
        file_name: file.name,
        indices,
        match_type: file.isDirectory() ? "directory" : "file",
        path: relative,
        root,
        score,
      });
    }
  }
  signal.throwIfAborted();
  return hits
    .toSorted((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, 100);
};

export const registerFileSearch = (connection: JsonRpcConnection): void => {
  const sessions = new Map<
    string,
    { roots: string[]; current?: AbortController }
  >();
  const requests = new Map<string, AbortController>();
  connection.registerRequest(
    "fuzzyFileSearch",
    async ({ roots, query, cancellationToken }) => {
      const task = new AbortController();
      if (cancellationToken) {
        requests.get(cancellationToken)?.abort();
        requests.set(cancellationToken, task);
      }
      try {
        const files = await searchFiles(
          roots,
          query,
          AbortSignal.any([task.signal, connection.signal])
        );
        return { files };
      } finally {
        if (cancellationToken && requests.get(cancellationToken) === task) {
          requests.delete(cancellationToken);
        }
      }
    }
  );
  connection.registerRequest(
    "fuzzyFileSearch/sessionStart",
    ({ sessionId, roots }) => {
      sessions.get(sessionId)?.current?.abort();
      sessions.set(sessionId, { roots });
      return {};
    }
  );
  connection.registerRequest(
    "fuzzyFileSearch/sessionUpdate",
    ({ sessionId, query }) => {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error("Unknown file search session");
      }
      session.current?.abort();
      const current = new AbortController();
      session.current = current;
      const signal = AbortSignal.any([current.signal, connection.signal]);
      const run = async () => {
        try {
          const files = await searchFiles(session.roots, query, signal);
          if (!signal.aborted) {
            connection.notify("fuzzyFileSearch/sessionUpdated", {
              files,
              query,
              sessionId,
            });
          }
        } catch {
          if (!signal.aborted) {
            connection.notify("warning", {
              message: "File search failed",
              threadId: null,
            });
          }
        } finally {
          if (!signal.aborted) {
            connection.notify("fuzzyFileSearch/sessionCompleted", {
              sessionId,
            });
          }
        }
      };
      void run();
      return {};
    }
  );
  connection.registerRequest("fuzzyFileSearch/sessionStop", ({ sessionId }) => {
    sessions.get(sessionId)?.current?.abort();
    sessions.delete(sessionId);
    return {};
  });
};
