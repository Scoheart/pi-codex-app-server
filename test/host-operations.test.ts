import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, test, vi } from "vitest";

import { appServerLogger } from "../src/logging/app-server-logger.js";
import { images } from "../src/pi/live-session-manager.js";
import { JsonRpcConnection } from "../src/protocol/json-rpc-connection.js";
import { parseCodexWireMessage } from "../src/protocol/validation.js";
import { registerHostOperations } from "../src/server/host-operations.js";
import { AsyncMessageQueue } from "../src/transports/async-message-queue.js";

const exchange = async (
  home: string,
  requests: { method: string; params: object }[]
) => {
  const messages: ReturnType<typeof parseCodexWireMessage>[] = [];
  const connection = new JsonRpcConnection({
    clientId: "attachment-test",
    logger: appServerLogger,
    transport: {
      close: () => {},
      async *read() {
        yield '{"id":0,"method":"initialize","params":{"clientInfo":{"name":"mobile","version":"1"}}}';
        yield '{"method":"initialized"}';
        for (const [index, request] of requests.entries()) {
          yield JSON.stringify({ id: index + 1, ...request });
        }
      },
      send(message) {
        messages.push(parseCodexWireMessage(message));
        return Promise.resolve();
      },
    },
  });
  connection.registerCompatibilityFallbacks();
  connection.registerRequest("initialize", () => ({
    codexHome: home,
    platformFamily: "unix",
    platformOs: "macos",
    userAgent: "test",
  }));
  registerHostOperations(connection, [home]);
  await connection.run();
  return messages.slice(1);
};

describe("Remote attachments", () => {
  test("writes a binary photo, handles retry, and delivers the same image to Pi", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pi-photo-"));
    const directory = path.join(
      home,
      "codex-remote-attachments",
      "thread",
      "upload"
    );
    const file = path.join(directory, "Photo 1.jpg");
    const dataBase64 = Buffer.from([
      255, 216, 255, 224, 0, 251, 255, 217,
    ]).toString("base64");
    const upload = {
      method: "fs/writeFile",
      params: { dataBase64, path: file },
    };
    try {
      await expect(
        exchange(home, [
          { method: "fs/createDirectory", params: { path: directory } },
          upload,
          upload,
          { method: "fs/readFile", params: { path: file } },
        ])
      ).resolves.toStrictEqual([
        { id: 1, result: {} },
        { id: 2, result: {} },
        { id: 3, result: {} },
        { id: 4, result: { dataBase64 } },
      ]);
      await expect(
        images([{ path: file, type: "localImage" }])
      ).resolves.toStrictEqual([
        { data: dataBase64, mimeType: "image/jpeg", type: "image" },
      ]);
      await expect(readdir(directory)).resolves.toStrictEqual(["Photo 1.jpg"]);
      const info = await stat(file);
      expect(
        process.platform === "win32" || info.mode % 0o100 === 0
      ).toBeTruthy();
    } finally {
      await rm(home, { force: true, recursive: true });
    }
  });

  test("rejects corrupt bytes and relative paths without damaging the previous upload", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pi-invalid-"));
    const directory = path.join(home, "codex-remote-attachments", "thread");
    const file = path.join(directory, "photo.jpg");
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(file, "original");
      const replies = await exchange(home, [
        { method: "fs/writeFile", params: { dataBase64: "YQ==!", path: file } },
        {
          method: "fs/writeFile",
          params: { dataBase64: "YQ==", path: "relative/photo.jpg" },
        },
        {
          method: "fs/writeFile",
          params: { dataBase64: "YQ==", path: path.join(home, "outside.jpg") },
        },
      ]);
      expect(replies).toMatchObject([
        { error: { message: expect.stringMatching(/base64/iu) }, id: 1 },
        { error: { message: expect.stringMatching(/absolute/iu) }, id: 2 },
        {
          error: { message: expect.stringMatching(/attachment directory/iu) },
          id: 3,
        },
      ]);
      await expect(readFile(file, "utf-8")).resolves.toBe("original");
    } finally {
      await rm(home, { force: true, recursive: true });
    }
  });

  test("prevents upload directory symlinks from redirecting a write", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pi-link-"));
    const directory = path.join(home, "codex-remote-attachments", "thread");
    try {
      await mkdir(directory, { recursive: true });
      await symlink(home, path.join(directory, "escape"), "junction");
      const file = path.join(directory, "escape", "outside.jpg");
      await expect(
        exchange(home, [
          {
            method: "fs/writeFile",
            params: { dataBase64: "YQ==", path: file },
          },
        ])
      ).resolves.toMatchObject([
        {
          error: { message: expect.stringMatching(/attachment directory/iu) },
          id: 1,
        },
      ]);
      await expect(readdir(home)).resolves.toStrictEqual([
        "codex-remote-attachments",
      ]);
    } finally {
      await rm(home, { force: true, recursive: true });
    }
  });
});

describe("Host processes", () => {
  test("watches a missing file through creation and releases the connection-scoped watch", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pi-fs-watch-"));
    const file = path.join(home, "config.toml");
    const queue = new AsyncMessageQueue();
    const messages: ReturnType<typeof parseCodexWireMessage>[] = [];
    const connection = new JsonRpcConnection({
      clientId: "watch-test",
      logger: appServerLogger,
      transport: {
        close: () => queue.close(),
        read: () => queue,
        send: (message) => {
          messages.push(parseCodexWireMessage(message));
          return Promise.resolve();
        },
      },
    });
    connection.registerRequest("initialize", () => ({
      codexHome: home,
      platformFamily: "windows",
      platformOs: "windows",
      userAgent: "test",
    }));
    registerHostOperations(connection);
    const run = connection.run();
    try {
      const requests = [
        {
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "test", version: "1" } },
        },
        {
          id: 2,
          method: "fs/watch",
          params: { path: file, watchId: "config" },
        },
      ];
      for (const request of requests) {
        queue.push(JSON.stringify(request));
      }
      await vi.waitFor(() =>
        expect(messages).toContainEqual({ id: 2, result: { path: file } })
      );
      await writeFile(file, "enabled = true\n");
      await vi.waitFor(() =>
        expect(messages).toContainEqual({
          method: "fs/changed",
          params: { changedPaths: [file], watchId: "config" },
        })
      );
      queue.push(
        JSON.stringify({
          id: 3,
          method: "fs/unwatch",
          params: { watchId: "config" },
        })
      );
      await vi.waitFor(() =>
        expect(messages).toContainEqual({ id: 3, result: {} })
      );
    } finally {
      connection.close();
      await run;
      await rm(home, { force: true, recursive: true });
    }
  });

  test.each([false, true])(
    "delivers process completion and capped output with streaming=%s",
    async (streaming) => {
      const queue = new AsyncMessageQueue();
      const messages: ReturnType<typeof parseCodexWireMessage>[] = [];
      const connection = new JsonRpcConnection({
        clientId: "host-test",
        logger: appServerLogger,
        transport: {
          close: () => queue.close(),
          read: () => queue,
          send: (message) => {
            messages.push(parseCodexWireMessage(message));
            return Promise.resolve();
          },
        },
      });
      connection.registerCompatibilityFallbacks();
      connection.registerRequest("initialize", () => ({
        codexHome: process.cwd(),
        platformFamily: "windows",
        platformOs: "windows",
        userAgent: "test",
      }));
      registerHostOperations(connection);
      const run = connection.run();
      const requests = [
        {
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "host-test", version: "1" } },
        },
        {
          id: 2,
          method: "process/spawn",
          params: {
            command: [
              process.execPath,
              "-e",
              "process.stdout.write('abcdef');process.stderr.write('oops');process.exitCode=7",
            ],
            cwd: process.cwd(),
            outputBytesCap: 3,
            processHandle: "probe",
            streamStdoutStderr: streaming,
          },
        },
        {
          id: 3,
          method: "fs/getMetadata",
          params: { path: path.join(process.cwd(), "package.json") },
        },
      ];
      for (const request of requests) {
        queue.push(JSON.stringify(request));
      }
      try {
        await vi.waitFor(() =>
          expect(messages).toContainEqual({
            method: "process/exited",
            params: {
              exitCode: 7,
              processHandle: "probe",
              stderr: streaming ? "" : "oop",
              stderrCapReached: true,
              stdout: streaming ? "" : "abc",
              stdoutCapReached: true,
            },
          })
        );
        expect(messages).toContainEqual({ id: 2, result: {} });
        expect(messages).toContainEqual(
          expect.objectContaining({
            id: 3,
            result: expect.objectContaining({
              isDirectory: false,
              isFile: true,
            }),
          })
        );
        expect(
          messages.filter(
            (message) =>
              "method" in message && message.method === "process/outputDelta"
          )
        ).toHaveLength(streaming ? 2 : 0);
      } finally {
        connection.close();
        await run;
      }
    }
  );
});
