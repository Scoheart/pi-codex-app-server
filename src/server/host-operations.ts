import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ProcessSpawnParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ProcessSpawnParams.js";
import { appServerLogger } from "../logging/app-server-logger.js";
import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";
import { registerCommandExec } from "./command-exec.js";
import { startCommandProcess } from "./command-process.js";
import type { CommandProcess } from "./command-process.js";
import { registerFileSearch } from "./file-search.js";
import { createUniqueDirectory } from "./unique-directory.js";

interface ProcessOutput {
  buffers: Buffer[];
  count: number;
  reached: boolean;
}
const createOutput = (): ProcessOutput => ({
  buffers: [],
  count: 0,
  reached: false,
});

const absolutePath = (value: string): string => {
  if (!path.isAbsolute(value)) {
    throw new Error("Expected an absolute host path");
  }
  return path.resolve(value);
};

// Remote uses /tmp even when macOS gives the daemon a per-user TMPDIR.
const temporaryRoots =
  process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"];

const writeAttachment = async (
  file: string,
  data: string,
  roots: readonly string[],
  signal: AbortSignal
) => {
  const directory = await realpath(path.dirname(file));
  const allowed = await Promise.all(
    roots.map(
      async (root) =>
        path.join(await realpath(root), "codex-remote-attachments") + path.sep
    )
  );
  if (!allowed.some((root) => directory.startsWith(root))) {
    throw new Error("Expected a Remote attachment directory");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) {
    throw new Error("Invalid base64 file content");
  }
  // Publish complete uploads only. A retry replaces the entry without following a file symlink.
  const temporary = path.join(directory, `.pi-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes, { signal });
    } finally {
      await handle.close();
    }
    await rename(temporary, path.join(directory, path.basename(file)));
  } finally {
    await rm(temporary, { force: true });
  }
};

const startTerminal = (
  connection: JsonRpcConnection,
  terminals: Map<string, CommandProcess>,
  params: ProcessSpawnParams,
  context: { signal: AbortSignal }
) => {
  const { processHandle } = params;
  const cap =
    params.outputBytesCap === null
      ? Number.POSITIVE_INFINITY
      : (params.outputBytesCap ?? 1024 * 1024);
  let sent = 0;
  let capped = false;
  const child = startCommandProcess(
    {
      ...params,
      cwd: absolutePath(params.cwd),
      streamStdin: true,
      streamStdoutStderr: true,
    },
    (stream, data) => {
      if (capped || context.signal.aborted) {
        return;
      }
      const bytes = data.subarray(0, Math.max(0, cap - sent));
      capped = data.length > bytes.length;
      sent += bytes.length;
      connection.notify("process/outputDelta", {
        capReached: capped,
        deltaBase64: bytes.toString("base64"),
        processHandle,
        stream,
      });
    }
  );
  terminals.set(processHandle, child);
  const abort = () => child.kill();
  context.signal.addEventListener("abort", abort, { once: true });
  const timer =
    params.timeoutMs === null
      ? undefined
      : setTimeout(abort, params.timeoutMs ?? 30_000);
  timer?.unref();
  const finish = async () => {
    let exitCode = -1;
    try {
      exitCode = await child.completion;
    } catch {
      child.kill();
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", abort);
      terminals.delete(processHandle);
    }
    if (!context.signal.aborted) {
      connection.notify("process/exited", {
        exitCode,
        processHandle,
        stderr: "",
        stderrCapReached: false,
        stdout: "",
        stdoutCapReached: capped,
      });
    }
  };
  void finish();
};
export const registerHostOperations = (
  connection: JsonRpcConnection,
  roots: readonly string[] = temporaryRoots
): void => {
  registerCommandExec(connection);
  registerFileSearch(connection);
  const terminals = new Map<string, CommandProcess>();
  const processes = new Map<string, ChildProcessWithoutNullStreams>();
  const watches = new Map<string, FSWatcher>();
  let watchingConnection = false;
  connection.registerRequest("fs/watch", async (params, context) => {
    const file = absolutePath(params.path);
    let target = file;
    let directory = false;
    try {
      const info = await stat(file);
      directory = info.isDirectory();
      target = await realpath(file);
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      ) {
        throw error;
      }
    }
    const watched = directory ? target : path.dirname(target);
    const watcher = watch(
      watched,
      { recursive: directory },
      (_event, filename) => {
        const changed = filename
          ? path.resolve(watched, filename.toString())
          : target;
        if (
          watches.get(params.watchId) !== watcher ||
          (!directory && changed !== target)
        ) {
          return;
        }
        connection.notify("fs/changed", {
          changedPaths: [changed],
          watchId: params.watchId,
        });
      }
    );
    watcher.on("error", (error) => {
      watcher.close();
      if (watches.get(params.watchId) === watcher) {
        watches.delete(params.watchId);
      }
      appServerLogger.warn(error, { watchId: params.watchId });
    });
    if (context.signal.aborted) {
      watcher.close();
      throw new Error("Filesystem watch connection is closed");
    }
    watches.get(params.watchId)?.close();
    watches.set(params.watchId, watcher);
    if (!watchingConnection) {
      watchingConnection = true;
      context.signal.addEventListener(
        "abort",
        () => {
          for (const current of watches.values()) {
            current.close();
          }
          watches.clear();
        },
        { once: true }
      );
    }
    return { path: target };
  });
  connection.registerRequest("fs/unwatch", (params) => {
    watches.get(params.watchId)?.close();
    watches.delete(params.watchId);
    return {};
  });
  connection.registerRequest("fs/createUniqueDirectory", createUniqueDirectory);
  connection.registerRequest("fs/createDirectory", async (params) => {
    await mkdir(absolutePath(params.path), {
      recursive: params.recursive ?? true,
    });
    return {};
  });
  connection.registerRequest("fs/getMetadata", async (params) => {
    const file = absolutePath(params.path);
    const link = await lstat(file);
    const target = link.isSymbolicLink() ? await stat(file) : link;
    return {
      createdAtMs: Math.trunc(target.birthtimeMs),
      isDirectory: target.isDirectory(),
      isFile: target.isFile(),
      isSymlink: link.isSymbolicLink(),
      modifiedAtMs: Math.trunc(target.mtimeMs),
    };
  });
  connection.registerRequest("fs/readFile", async (params) => {
    const bytes = await readFile(absolutePath(params.path));
    return { dataBase64: bytes.toString("base64") };
  });
  connection.registerRequest("fs/writeFile", async (params, context) => {
    await writeAttachment(
      absolutePath(params.path),
      params.dataBase64,
      roots,
      context.signal
    );
    return {};
  });
  connection.registerRequest("fs/copy", async (params, context) => {
    // Match fs/writeFile's upload boundary, including on retries.
    const source = absolutePath(params.sourcePath);
    const destination = absolutePath(params.destinationPath);
    const info = await lstat(source);
    if (!info.isFile() || info.size > 64 * 1024 * 1024) {
      throw new Error(
        "Only regular attachment files up to 64 MiB can be copied"
      );
    }
    const data = await readFile(source, { signal: context.signal });
    await writeAttachment(
      destination,
      data.toString("base64"),
      roots,
      context.signal
    );
    return {};
  });
  connection.registerRequest("fs/readDirectory", async (params) => {
    const directory = await readdir(absolutePath(params.path), {
      withFileTypes: true,
    });
    return {
      entries: await Promise.all(
        directory.map(async (entry) => {
          let target: Pick<typeof entry, "isDirectory" | "isFile"> = entry;
          if (entry.isSymbolicLink()) {
            try {
              target = await stat(path.join(params.path, entry.name));
            } catch (error) {
              if (
                !(
                  error instanceof Error &&
                  "code" in error &&
                  error.code === "ENOENT"
                )
              ) {
                throw error;
              }
            }
          }
          return {
            fileName: entry.name,
            isDirectory: target.isDirectory(),
            isFile: target.isFile(),
          };
        })
      ),
    };
  });
  connection.registerRequest("fs/remove", async (params) => {
    const file = absolutePath(params.path);
    if (path.parse(file).root === file) {
      throw new Error("Cannot remove a filesystem root");
    }
    await rm(file, {
      force: params.force ?? true,
      recursive: params.recursive ?? true,
    });
    return {};
  });
  connection.registerRequest("process/spawn", async (params, context) => {
    if (params.size && !params.tty) {
      throw new Error("Terminal size requires tty mode");
    }
    if (
      !params.command.length ||
      processes.has(params.processHandle) ||
      terminals.has(params.processHandle)
    ) {
      throw new Error("Expected a command and an unused process handle");
    }
    context.signal.throwIfAborted();
    if (params.tty) {
      startTerminal(connection, terminals, params, context);
      return {};
    }
    const env = { ...process.env };
    for (const [key, value] of Object.entries(params.env ?? {})) {
      if (value === null) {
        Reflect.deleteProperty(env, key);
      } else if (value !== undefined) {
        env[key] = value;
      }
    }
    const child = spawn(params.command[0] ?? "", params.command.slice(1), {
      cwd: absolutePath(params.cwd),
      env,
      stdio: "pipe",
      windowsHide: true,
    });
    child.stdin.on("error", () => child.stdin.destroy());
    let started = false;
    child.once("spawn", () => {
      started = true;
    });
    processes.set(params.processHandle, child);
    const cap =
      params.outputBytesCap === null
        ? Number.POSITIVE_INFINITY
        : (params.outputBytesCap ?? 1024 * 1024);
    const outputs = {
      stderr: createOutput(),
      stdout: createOutput(),
    };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (data: Buffer) => {
        const output = outputs[stream];
        const remaining = Math.max(0, cap - output.count);
        const bytes = data.subarray(0, remaining);
        output.count += bytes.length;
        const capped = data.length > remaining;
        if (params.streamStdoutStderr) {
          if (bytes.length || (capped && !output.reached)) {
            connection.notify("process/outputDelta", {
              capReached: capped,
              deltaBase64: bytes.toString("base64"),
              processHandle: params.processHandle,
              stream,
            });
          }
        } else if (bytes.length) {
          output.buffers.push(bytes);
        }
        output.reached ||= capped;
      });
    }
    const abort = (): void => {
      child.kill();
    };
    context.signal.addEventListener("abort", abort, { once: true });
    const timeout =
      params.timeoutMs === null
        ? undefined
        : setTimeout(abort, params.timeoutMs ?? 30_000);
    timeout?.unref();
    child.once("close", (code) => {
      clearTimeout(timeout);
      context.signal.removeEventListener("abort", abort);
      if (processes.get(params.processHandle) === child) {
        processes.delete(params.processHandle);
      }
      if (started && !context.signal.aborted) {
        connection.notify("process/exited", {
          exitCode: code ?? -1,
          processHandle: params.processHandle,
          stderr: Buffer.concat(outputs.stderr.buffers).toString("utf-8"),
          stderrCapReached: outputs.stderr.reached,
          stdout: Buffer.concat(outputs.stdout.buffers).toString("utf-8"),
          stdoutCapReached: outputs.stdout.reached,
        });
      }
    });
    try {
      await once(child, "spawn");
    } catch (error) {
      processes.delete(params.processHandle);
      clearTimeout(timeout);
      context.signal.removeEventListener("abort", abort);
      throw error;
    }
    if (!params.streamStdin) {
      child.stdin.end();
    }
    return {};
  });
  connection.registerRequest("process/resizePty", ({ processHandle, size }) => {
    const terminal = terminals.get(processHandle);
    if (!terminal) {
      throw new Error("Unknown terminal process handle");
    }
    terminal.resize(size);
    return {};
  });
  connection.registerRequest("process/kill", (params) => {
    const child =
      processes.get(params.processHandle) ??
      terminals.get(params.processHandle);
    if (!child) {
      throw new Error("Unknown process handle");
    }
    child.kill();
    return {};
  });
  connection.registerRequest("process/writeStdin", async (params) => {
    const terminal = terminals.get(params.processHandle);
    if (terminal) {
      if (params.deltaBase64) {
        await terminal.write(Buffer.from(params.deltaBase64, "base64"));
      }
      if (params.closeStdin) {
        terminal.closeStdin();
      }
      return {};
    }
    const child = processes.get(params.processHandle);
    if (!child || child.stdin.writableEnded) {
      throw new Error("Process stdin is closed");
    }
    if (params.deltaBase64) {
      const bytes = Buffer.from(params.deltaBase64, "base64");
      const write = Promise.withResolvers<undefined>();
      // eslint-disable-next-line promise/prefer-await-to-callbacks -- Node's writable callback reports completion and write errors for these bytes.
      child.stdin.write(bytes, (error) => {
        if (error) {
          write.reject(error);
        } else {
          write.resolve();
        }
      });
      await write.promise;
    }
    if (params.closeStdin) {
      child.stdin.end();
    }
    return {};
  });
};
