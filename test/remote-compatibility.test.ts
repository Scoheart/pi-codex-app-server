import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { appServerLogger } from "../src/logging/app-server-logger.js";
import { goalCommand, readGoal } from "../src/pi/thread-goal.js";
import { TURN_RECEIPT_TYPE } from "../src/pi/turn-receipt.js";
import { CodexClientMethodNames } from "../src/protocol/generated/codex-methods.js";
import { JsonRpcConnection } from "../src/protocol/json-rpc-connection.js";
import type { JsonValue } from "../src/protocol/validation.js";
import {
  parseCodexWireMessage,
  parseServerRequest,
  parseServerNotification,
} from "../src/protocol/validation.js";
import { unavailable } from "../src/server/capability-boundaries.js";
import { createAppServer } from "../src/server/create-app-server.js";
import { AsyncMessageQueue } from "../src/transports/async-message-queue.js";

const cleanup: (() => Promise<void>)[] = [];
const threadId = "synthetic";
const text = (value: string) => [
  { text: value, text_elements: [], type: "text" },
];
const timestamp = "2026-01-01T00:00:00Z";
const history = (home: string) =>
  `${[
    { cwd: home, id: threadId, timestamp, type: "session", version: 3 },
    {
      id: "a",
      message: { content: "first", role: "user", timestamp: 1 },
      parentId: null,
      timestamp,
      type: "message",
    },
    {
      id: "b",
      message: {
        content: [{ text: "🐳真实.a+", type: "text" }],
        model: "test",
        provider: "test",
        role: "assistant",
        stopReason: "stop",
        timestamp: 2,
      },
      parentId: "a",
      timestamp,
      type: "message",
    },
    {
      id: "c",
      message: { content: "tail 真实.a+", role: "user", timestamp: 3 },
      parentId: "b",
      timestamp,
      type: "message",
    },
    {
      customType: TURN_RECEIPT_TYPE,
      data: {
        rootTurnId: null,
        turnId: "remote",
        users: [{ clientId: "accepted", entryId: "c", itemId: "input-c" }],
      },
      id: "d",
      parentId: "c",
      timestamp,
      type: "custom",
    },
    {
      id: "e",
      message: {
        content: [{ text: "not searchable", type: "text" }],
        isError: false,
        role: "toolResult",
        timestamp: 4,
        toolCallId: "missing",
        toolName: "extension",
      },
      parentId: "d",
      timestamp,
      type: "message",
    },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n")}\n`;

const fixture = async () => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-remote-contract-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", home);
  const dir = path.join(home, "sessions", "test");
  const file = path.join(dir, "synthetic.jsonl");
  await mkdir(dir, { recursive: true });
  await writeFile(file, history(home));
  await writeFile(
    path.join(home, "settings.json"),
    JSON.stringify({
      codexAppServer: { sessionExport: { unassigned: { mode: "all" } } },
    })
  );
  const server = await createAppServer({
    autoStart: false,
    hostName: "test",
    listenUrl: new URL("ws://127.0.0.1:0"),
    paths: {
      database: ":memory:",
      endpoint: path.join(home, "endpoint"),
      home,
      logs: home,
    },
    piAgentDir: home,
    remoteControl: {
      baseUrl: new URL("https://example.invalid"),
      enabled: false,
    },
  });
  const input = new AsyncMessageQueue();
  const events: ReturnType<typeof parseCodexWireMessage>[] = [];
  const connection = new JsonRpcConnection({
    clientId: "test",
    logger: appServerLogger,
    transport: {
      close: () => input.close(),
      read: () => input,
      send: (message) => {
        events.push(parseCodexWireMessage(message));
        return Promise.resolve();
      },
    },
  });
  const register = vi.spyOn(connection, "registerRequest");
  server.register(connection);
  const methods = register.mock.calls.map(([method]) => method);
  const running = connection.run();
  cleanup.push(async () => {
    connection.close();
    await running;
    server.close();
    await rm(home, { force: true, recursive: true });
  });
  let id = 0;
  const send = async (
    method: string,
    params: Record<string, JsonValue | undefined> = {}
  ) => {
    id += 1;
    const requestId = id;
    input.push(JSON.stringify({ id: requestId, method, params }));
    return await vi.waitUntil(
      () => events.find((event) => event.id === requestId),
      { interval: 5, timeout: 4000 }
    );
  };
  const call = async (
    method: string,
    params: Record<string, JsonValue | undefined> = {}
  ) => {
    const response = await send(method, params);
    if (response.error) {
      throw new Error(`${method}: ${response.error.message}`);
    }
    return response.result;
  };
  await call("initialize", { clientInfo: { name: "fixture", version: "1" } });
  return { call, connection, events, file, home, input, methods, send, server };
};

describe("Remote method and wire contracts", () => {
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((close) => close()));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("registers every pinned method exactly once and refuses unsupported actions", async () => {
    const f = await fixture();
    expect(f.methods.toSorted()).toStrictEqual(
      [...CodexClientMethodNames].toSorted()
    );
    expect(Object.values(unavailable).flat()).not.toContain(
      "thread/queue/start"
    );
    await expect(f.send("memory/reset")).resolves.toMatchObject({
      error: { code: -32_004 },
    });
    await expect(f.call("server/diagnostics")).resolves.toMatchObject({
      process: { id: process.pid },
    });
    await expect(f.call("remoteControl/status/read")).resolves.toMatchObject({
      status: "disabled",
    });
  });

  test("reports relay and environment state without inferring account quotas", async () => {
    const f = await fixture();
    f.server.relayStatus("connected", "host");
    await expect(
      f.call("environment/status", { environmentId: "host" })
    ).resolves.toStrictEqual({ status: "ready" });
    await expect(
      f.call("environment/info", { environmentId: "host" })
    ).resolves.toMatchObject({ cwd: expect.stringMatching(/^file:/u) });
    await expect(
      f.call("thread/increment_elicitation", { threadId })
    ).resolves.toMatchObject({ count: 1, paused: false });
    await expect(
      f.call("thread/decrement_elicitation", { threadId })
    ).resolves.toMatchObject({ count: 0 });
  });

  test("does not conflate account totals with local usage", async () => {
    const f = await fixture();
    await expect(f.call("account/rateLimits/read")).resolves.toMatchObject({
      ordinaryUsageAllowed: null,
    });
    await expect(f.call("account/usage/read")).resolves.toMatchObject({
      summary: { lifetimeTokens: null },
    });
  });

  test("searches visible text with UTF-16 offsets, paginates inclusively, and limits scopes", async () => {
    const { call } = await fixture();
    const searchTerm = "真实.a+";
    await expect(call("thread/search", { searchTerm })).resolves.toMatchObject({
      data: [{ thread: { id: threadId, model: "test/test" } }],
    });
    await expect(
      call("thread/search", { searchTerm: "not searchable" })
    ).resolves.toMatchObject({ data: [] });
    await expect(
      call("thread/list", { modelProviders: ["other"] })
    ).resolves.toMatchObject({ data: [] });
  });

  test("applies ID filters before paging", async () => {
    const { call, send } = await fixture();
    await expect(
      call("thread/list", { includedThreadIds: [] })
    ).resolves.toMatchObject({ data: [] });
    await expect(
      call("thread/list", {
        excludedThreadIds: [threadId],
        includedThreadIds: [threadId],
      })
    ).resolves.toMatchObject({ data: [] });
    await expect(
      call("thread/list", { includedThreadIds: [threadId] })
    ).resolves.toMatchObject({ data: [{ id: threadId }] });
    await expect(
      send("thread/list", {
        excludedThreadIds: Array.from({ length: 101 }, (_, i) => String(i)),
      })
    ).resolves.toHaveProperty("error");
  });

  test("streams verified matching rows and tolerates late cancellation", async () => {
    const { call, events } = await fixture();
    await expect(
      call("thread/search/stream", { searchTerm: "tail" })
    ).resolves.toMatchObject({ data: [{ thread: { id: threadId } }] });
    expect(events).toContainEqual(
      expect.objectContaining({ method: "thread/search/partial" })
    );
    await expect(
      call("thread/search/stream/cancel", { requestId: 1000 })
    ).resolves.toStrictEqual({});
  });

  test("updates durable read state with conflict detection", async () => {
    const { call, send } = await fixture();
    const state = z.object({ readState: z.object({ revision: z.string() }) });
    const rev = state.parse(await call("thread/read", { threadId })).readState
      .revision;
    const params = {
      expectedRevision: rev,
      operation: { type: "unread" },
      threadId,
    };
    await expect(
      call("thread/readState/update", params)
    ).resolves.toMatchObject({
      readState: { firstUnread: { type: "threadStart" } },
    });
    await expect(
      send("thread/readState/update", params)
    ).resolves.toHaveProperty("error");
    await expect(call("thread/list", {})).resolves.toMatchObject({
      readStates: { [threadId]: { firstUnread: { type: "threadStart" } } },
    });
  });

  test("reads a bounded selection of items in storage order", async () => {
    const { call, send } = await fixture();
    await expect(
      call("thread/items/read", {
        itemIds: ["b:0", "a"],
        threadId,
        turnId: "a",
      })
    ).resolves.toMatchObject({
      data: [{ item: { id: "a" } }, { item: { id: "b:0" } }],
    });
    await expect(
      send("thread/items/read", { itemIds: [], threadId, turnId: "a" })
    ).resolves.toHaveProperty("error");
    await expect(
      call("thread/metadata/list", { threadId, turnId: "a" })
    ).resolves.toMatchObject({ data: [], nextCursor: null });
  });

  test("keeps steers in summary metadata and loads deferred command output on demand", async () => {
    const { call, file, home } = await fixture();
    const rows = [
      {
        id: "f",
        message: { content: "follow-up", role: "user", timestamp: 5 },
        parentId: "e",
        timestamp,
        type: "message",
      },
      {
        customType: TURN_RECEIPT_TYPE,
        data: {
          rootTurnId: null,
          turnId: "remote",
          users: [{ clientId: "steer", entryId: "f", itemId: "input-f" }],
        },
        id: "g",
        parentId: "f",
        timestamp,
        type: "custom",
      },
      {
        id: "h",
        message: {
          content: [
            {
              arguments: { command: "echo demo" },
              id: "cmd",
              name: "bash",
              type: "toolCall",
            },
          ],
          role: "assistant",
          stopReason: "toolUse",
          timestamp: 6,
        },
        parentId: "g",
        timestamp,
        type: "message",
      },
      {
        id: "i",
        message: {
          content: [{ text: "demo", type: "text" }],
          isError: false,
          role: "toolResult",
          timestamp: 7,
          toolCallId: "cmd",
          toolName: "bash",
        },
        parentId: "h",
        timestamp,
        type: "message",
      },
    ];
    await writeFile(
      file,
      `${history(home) + rows.map((row) => JSON.stringify(row)).join("\n")}\n`
    );
    const scope = { threadId, turnId: "remote" };
    const metadata = {
      data: [
        {
          record: {
            clientId: "steer",
            input: { text: "follow-up" },
            type: "steer",
          },
          sourceItemId: "input-f",
        },
      ],
    };
    await expect(
      call("thread/turns/list", { limit: 1, threadId })
    ).resolves.toMatchObject({ data: [{ metadata }] });
    await expect(call("thread/metadata/list", scope)).resolves.toMatchObject(
      metadata
    );
    await expect(
      call("thread/items/list", {
        ...scope,
        deferOutput: { commandExecution: true },
      })
    ).resolves.toMatchObject({
      data: expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining({ aggregatedOutput: null, id: "cmd" }),
          outputDeferred: true,
        }),
      ]),
    });
    await expect(
      call("thread/items/read", { ...scope, itemIds: ["cmd"] })
    ).resolves.toMatchObject({
      data: [{ item: { aggregatedOutput: "demo" } }],
    });
  });

  test("navigates a search result using a scoped UTF-16 cursor", async () => {
    const { call, send } = await fixture();
    const searchTerm = "真实.a+";
    const page = await call("thread/searchOccurrences", {
      limit: 1,
      searchTerm,
      threadId,
    });
    expect(page).toMatchObject({
      data: [
        { itemId: "b:0", snippetMatchRange: { end: 7, start: 2 }, turnId: "a" },
      ],
    });
    const { data, nextCursor } = z
      .object({
        data: z.array(z.object({ turnCursor: z.string() })),
        nextCursor: z.string(),
      })
      .parse(page);
    await expect(
      call("thread/turns/list", {
        cursor: data[0]?.turnCursor,
        limit: 1,
        threadId,
      })
    ).resolves.toMatchObject({ data: [{ id: "a" }] });
    await expect(
      call("thread/searchOccurrences", {
        cursor: nextCursor,
        searchTerm,
        threadId,
      })
    ).resolves.toMatchObject({
      data: [{ itemId: "input-c", turnId: "remote" }],
    });
    await expect(
      send("thread/searchOccurrences", {
        cursor: nextCursor,
        searchTerm: "first",
        threadId,
      })
    ).resolves.toHaveProperty("error");
  });

  test("serializes timeline boundaries and legacy summaries without writing JSONL", async () => {
    const { call, send, file, home } = await fixture();
    await expect(
      call("thread/timeline/list", { limit: 2, threadId })
    ).resolves.toMatchObject({
      data: [
        { position: 0, turnId: "a", turn_id: "a", type: "turnStarted" },
        { position: 1, type: "item" },
      ],
      nextCursor: expect.any(String),
    });
    await expect(
      call("getConversationSummary", { rolloutPath: file })
    ).resolves.toMatchObject({
      summary: { conversationId: threadId, cwd: home },
    });
    await expect(
      send("getConversationSummary", {
        conversationId: threadId,
        rolloutPath: file,
      })
    ).resolves.toMatchObject({ error: { code: -32_602 } });
    await expect(readFile(file, "utf-8")).resolves.toBe(history(home));
  });

  test("protects a queue on duplicate, invalid reorder, update and rejected start", async () => {
    const { call, send } = await fixture();
    const input = text("one");
    const submission = { clientUserMessageId: "accepted", input, threadId };
    const first = await call("thread/queue/add", submission);
    const queuedSubmissionId = z
      .object({ queuedSubmission: z.object({ id: z.string() }) })
      .parse(first).queuedSubmission.id;
    await expect(call("thread/queue/add", submission)).resolves.toStrictEqual(
      first
    );
    await expect(
      send("thread/queue/reorder", { queuedSubmissionIds: [], threadId })
    ).resolves.toHaveProperty("error");
    await call("thread/queue/reorder", {
      queuedSubmissionIds: [queuedSubmissionId],
      threadId,
    });
    await call("thread/queue/update", {
      input: text("two"),
      queuedSubmissionId,
      threadId,
    });
    await expect(
      send("thread/queue/start", { queuedSubmissionId: "missing", threadId })
    ).resolves.toHaveProperty("error");
    await expect(
      call("thread/queue/list", { threadId })
    ).resolves.toMatchObject({ data: [{ input: text("two") }] });
  });

  test("reconciles accepted queue items without executing a duplicate turn", async () => {
    const { call, events } = await fixture();
    const first = await call("thread/queue/add", {
      clientUserMessageId: "accepted",
      input: text("tail 真实.a+"),
      threadId,
    });
    const queuedSubmissionId = z
      .object({ queuedSubmission: z.object({ id: z.string() }) })
      .parse(first).queuedSubmission.id;
    await expect(
      call("thread/queue/start", { queuedSubmissionId, threadId })
    ).resolves.toMatchObject({ turn: { id: "remote" } });
    await expect(
      call("thread/queue/list", { threadId })
    ).resolves.toMatchObject({ data: [] });
    await expect(
      call("thread/queue/delete", { queuedSubmissionId, threadId })
    ).resolves.toStrictEqual({ deleted: false });
    expect(events.some((event) => event.method === "turn/started")).toBeFalsy();
  });

  test("keeps attachment identity, project metadata and archive visibility coherent", async () => {
    const { call } = await fixture();
    const identity = { attachmentType: "issue", identityKey: "fixture" };
    const params = { ...identity, payload: { number: 1 }, threadId };
    await expect(call("thread/attachment/add", params)).resolves.toMatchObject({
      outcome: "created",
    });
    await expect(
      call("thread/attachment/add", { ...params, payload: null })
    ).resolves.toMatchObject({
      attachment: { payload: { number: 1 } },
      outcome: "existing",
    });
    await expect(
      call("thread/attachment/list", { threadId })
    ).resolves.toMatchObject({ data: [identity] });
    await expect(
      call("thread/attachmentOwner/list", identity)
    ).resolves.toMatchObject({ data: [{ archived: false, threadId }] });
  });

  test("filters archived attachment owners and removes associations", async () => {
    const { call } = await fixture();
    const identity = { attachmentType: "issue", identityKey: "fixture" };
    await call("thread/attachment/add", {
      ...identity,
      payload: { number: 1 },
      threadId,
    });
    await call("thread/archive", { threadId });
    await expect(
      call("thread/attachmentOwner/list", { ...identity, archived: false })
    ).resolves.toMatchObject({ data: [] });
    await call("thread/unarchive", { threadId });
    await call("thread/attachment/remove", { ...identity, threadId });
    await expect(
      call("thread/attachment/list", { threadId })
    ).resolves.toMatchObject({ data: [] });
  });

  test("patches metadata without embedding credential-bearing URLs or rewriting Pi history", async () => {
    const { call, send, file, home } = await fixture();
    await call("thread/metadata/update", {
      gitInfo: { branch: "main" },
      threadId,
    });
    await expect(
      call("thread/metadata/update", { gitInfo: { sha: "test" }, threadId })
    ).resolves.toMatchObject({
      thread: { gitInfo: { branch: "main", sha: "test" } },
    });
    await expect(
      send("thread/metadata/update", {
        gitInfo: { originUrl: "https://test@example.invalid/" },
        threadId,
      })
    ).resolves.toHaveProperty("error");
    await expect(readFile(file, "utf-8")).resolves.toBe(history(home));
  });

  test("routes an extension answer to its initiating connection and cancels on abort", async () => {
    const f = await fixture();
    const params = {
      autoResolutionMs: null,
      isBlocking: true,
      itemId: "tool",
      questions: [
        {
          header: "Test",
          id: "pi",
          isOther: true,
          isSecret: false,
          options: null,
          question: "Choose",
        },
      ],
      threadId,
      turnId: "a",
    };
    const controller = new AbortController();
    const pending = f.connection.requestUserInput(params, controller.signal);
    const request = await vi.waitUntil(() =>
      f.events.find((event) => event.method === "item/tool/requestUserInput")
    );
    expect(parseServerRequest(request).params).toMatchObject(params);
    f.input.push(
      JSON.stringify({
        id: request.id,
        result: { answers: { pi: { answers: ["ok"] } } },
      })
    );
    await expect(pending).resolves.toBe("ok");
    const next = f.connection.requestUserInput(params, controller.signal);
    controller.abort();
    await expect(next).resolves.toBeUndefined();
    expect(
      f.events.filter((event) => event.method === "serverRequest/resolved")
    ).toHaveLength(2);
  });

  test("requires explicit provenance for goals and uses the Pi clock and status", async () => {
    const { call, send } = await fixture();
    await expect(call("thread/goal/get", { threadId })).resolves.toStrictEqual({
      goal: null,
    });
    await expect(
      send("thread/goal/set", {
        objective: "test",
        origin: "automatic",
        threadId,
      })
    ).resolves.toHaveProperty("error");
    expect(
      goalCommand(
        { objective: "test", origin: "user", threadId, tokenBudget: 90 },
        null
      )
    ).toBe("--tokens 90 test");
    expect(
      readGoal(threadId, [
        {
          customType: "pi-goal",
          data: {
            goal: {
              createdAt: 5000,
              objective: "test",
              status: "budget_limited",
              timeUsedSeconds: 3,
              tokenBudget: 90,
              tokensUsed: 91,
              updatedAt: 8100,
              version: 1,
            },
          },
          id: "goal",
          parentId: null,
          timestamp,
          type: "custom",
        },
      ])
    ).toMatchObject({
      createdAt: 5,
      status: "budgetLimited",
      tokensUsed: 91,
      updatedAt: 8,
    });
  });

  test("reverts at a receipt-defined turn without truncating the original JSONL", async () => {
    const { call, send, file, home } = await fixture();
    await expect(
      send("thread/revert", { beforeTurnId: "missing", threadId })
    ).resolves.toHaveProperty("error");
    const result = await call("thread/revert", {
      beforeTurnId: "remote",
      threadId,
    });
    expect(result).toMatchObject({ thread: { turns: [{ id: "a" }] } });
    const after = await readFile(file, "utf-8");
    expect(after.startsWith(history(home))).toBeTruthy();
    await expect(
      call("thread/search", { searchTerm: "tail" })
    ).resolves.toMatchObject({ data: [] });
  });

  test("resolves standalone and session file searches, scoped attachment copies", async () => {
    const { call, events, home, send } = await fixture();
    const sourcePath = path.join(home, "sample.md");
    await writeFile(sourcePath, "test");
    const roots = [home];
    const sessionId = "search";
    await expect(
      call("fuzzyFileSearch", {
        cancellationToken: null,
        query: "smpmd",
        roots,
      })
    ).resolves.toMatchObject({
      files: [{ file_name: "sample.md", match_type: "file" }],
    });
    await call("fuzzyFileSearch/sessionStart", { roots, sessionId });
    await call("fuzzyFileSearch/sessionUpdate", { query: "sample", sessionId });
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ method: "fuzzyFileSearch/sessionCompleted" })
      )
    );
    await call("fuzzyFileSearch/sessionStop", { sessionId });
    await expect(
      send("fs/copy", { destinationPath: path.join(home, "other"), sourcePath })
    ).resolves.toHaveProperty("error");
    const dest = path.join(
      tmpdir(),
      "codex-remote-attachments",
      path.basename(home)
    );
    await mkdir(dest, { recursive: true });
    cleanup.push(() => rm(dest, { force: true, recursive: true }));
    const destinationPath = path.join(dest, "out.md");
    await call("fs/copy", { destinationPath, sourcePath });
    await expect(readFile(destinationPath, "utf-8")).resolves.toBe("test");
  });

  test("supports process PTY resizing and streamed stdin without duplicated output", async () => {
    const { call, events, home } = await fixture();
    const processHandle = "test-tty";
    await call("process/spawn", {
      command: [
        process.execPath,
        "-e",
        "process.stdin.once('data',()=>{console.log('SIZE'+process.stdout.columns);process.exit(0)})",
      ],
      cwd: home,
      processHandle,
      timeoutMs: 4000,
      tty: true,
    });
    await call("process/resizePty", {
      processHandle,
      size: { cols: 101, rows: 24 },
    });
    await call("process/writeStdin", {
      deltaBase64: Buffer.from("go\n").toString("base64"),
      processHandle,
    });
    const exited = await vi.waitUntil(
      () => events.find((event) => event.method === "process/exited"),
      { timeout: 3500 }
    );
    expect(parseServerNotification(exited).params).toMatchObject({
      exitCode: 0,
      processHandle,
      stdout: "",
    });
    const output = events
      .filter((event) => event.method === "process/outputDelta")
      .map((event) =>
        Buffer.from(
          z
            .object({ deltaBase64: z.string() })
            .parse(parseServerNotification(event).params).deltaBase64,
          "base64"
        ).toString()
      )
      .join("");
    expect(output).toContain("SIZE101");
  });
});
