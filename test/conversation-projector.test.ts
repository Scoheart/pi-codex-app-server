import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";

import { projectPiConversation } from "../src/pi/conversation-projector.js";

const usage = {
  cacheRead: 0,
  cacheWrite: 0,
  cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
  input: 10,
  output: 5,
  totalTokens: 15,
};

const historicalMessage = (role: string): SessionEntry =>
  // SAFETY: The entry has the persisted message shape; its deliberately untyped
  // role exercises historical JSONL values absent from the current Pi types.
  ({
    id: `${role}-1`,
    message: { content: "Internal instructions", role, timestamp: 0 },
    parentId: null,
    timestamp: "2026-01-01T00:00:10.000Z",
    type: "message",
  }) as SessionEntry;

const ordinaryEntries = [
  {
    id: "user-1",
    message: { content: "Hello", role: "user", timestamp: 1000 },
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    type: "message",
  },
  {
    id: "assistant-1",
    message: {
      api: "openai-responses",
      content: [{ text: "Hi", type: "text" }],
      model: "gpt-test",
      provider: "openai",
      role: "assistant",
      stopReason: "stop",
      timestamp: 2000,
      usage,
    },
    parentId: "user-1",
    timestamp: "2026-01-01T00:00:02.000Z",
    type: "message",
  },
  {
    id: "user-2",
    message: { content: "Continue", role: "user", timestamp: 3000 },
    parentId: "assistant-1",
    timestamp: "2026-01-01T00:00:03.000Z",
    type: "message",
  },
] satisfies SessionEntry[];

describe("Pi conversation projection", () => {
  test("does not advertise an unfinished historical turn as a running model", () => {
    expect(
      projectPiConversation(ordinaryEntries, "/workspace").map(
        (turn) => turn.status
      )
    ).toStrictEqual(["completed", "interrupted"]);
  });

  test.each([0, 1, 2, 3])(
    "ignores a system message at index %i without changing turns or timing",
    (index) => {
      const entries: SessionEntry[] = [...ordinaryEntries];
      entries.splice(index, 0, historicalMessage("system"));
      const original = structuredClone(entries);

      expect(projectPiConversation(entries, "/workspace")).toStrictEqual(
        projectPiConversation(ordinaryEntries, "/workspace")
      );
      expect(entries).toStrictEqual(original);
    }
  );

  test("clears transient failures after a retry without losing genuine failures", () => {
    const [user, success] = ordinaryEntries;
    if (!user || !success || success.message.role !== "assistant") {
      throw new Error("expected assistant fixture");
    }
    const failed = {
      ...success,
      id: "error",
      message: {
        ...success.message,
        content: [],
        errorMessage: "temporary",
        stopReason: "error" as const,
      },
    };
    expect(
      projectPiConversation([user, failed], "/workspace")[0]
    ).toMatchObject({
      error: { message: "temporary" },
      status: "failed",
    });
    expect(
      projectPiConversation([user, failed, success], "/workspace")[0]
    ).toMatchObject({ error: null, status: "completed" });
    expect(
      projectPiConversation(
        [
          user,
          failed,
          {
            ...success,
            message: { ...success.message, stopReason: "aborted" },
          },
        ],
        "/workspace"
      )[0]
    ).toMatchObject({ error: null, status: "interrupted" });
  });

  test("does not create a turn for system-only history", () => {
    expect(
      projectPiConversation([historicalMessage("system")], "/workspace")
    ).toStrictEqual([]);
  });

  test("still rejects unknown message roles", () => {
    expect(() =>
      projectPiConversation([historicalMessage("unknown")], "/workspace")
    ).toThrow("Unsupported Pi message");
  });

  test("keeps interrupted operations, agent labels and image results distinct on replay", () => {
    const turns = projectPiConversation(
      [
        {
          id: "call",
          message: {
            api: "openai-responses",
            content: [
              {
                arguments: { command: "check" },
                id: "one",
                name: "bash",
                type: "toolCall",
              },
              {
                arguments: { path: "src", pattern: "needle" },
                id: "two",
                name: "grep",
                type: "toolCall",
              },
              { arguments: {}, id: "three", name: "ls", type: "toolCall" },
              {
                arguments: { agent: "reviewer", task: "not part of the title" },
                id: "four",
                name: "subagent",
                type: "toolCall",
              },
              {
                arguments: { path: "example.PNG" },
                id: "five",
                name: "read",
                type: "toolCall",
              },
              {
                arguments: { path: 42 },
                id: "six",
                name: "read",
                type: "toolCall",
              },
            ],
            model: "gpt-test",
            provider: "openai",
            role: "assistant",
            stopReason: "toolUse",
            timestamp: 1,
            usage,
          },
          parentId: null,
          timestamp: "2026-01-01T00:00:01.000Z",
          type: "message",
        },
        {
          id: "result",
          message: {
            content: [{ data: "YWJj", mimeType: "image/png", type: "image" }],
            isError: false,
            role: "toolResult",
            timestamp: 2,
            toolCallId: "five",
            toolName: "read",
          },
          parentId: "call",
          timestamp: "2026-01-01T00:00:02.000Z",
          type: "message",
        },
      ],
      "/workspace"
    );
    expect(turns[0]?.status).toBe("interrupted");
    expect(turns[0]?.items).toMatchObject([
      {
        command: "check",
        exitCode: null,
        status: "failed",
        type: "commandExecution",
      },
      {
        commandActions: [{ path: "src", query: "needle", type: "search" }],
        status: "failed",
      },
      { commandActions: [{ path: null, type: "listFiles" }], status: "failed" },
      {
        status: "failed",
        success: false,
        tool: "subagent: reviewer",
        type: "dynamicToolCall",
      },
      {
        contentItems: [
          { imageUrl: "data:image/png;base64,YWJj", type: "inputImage" },
        ],
        status: "completed",
        type: "dynamicToolCall",
      },
      {
        arguments: { path: 42 },
        status: "failed",
        tool: "read",
        type: "dynamicToolCall",
      },
    ]);
  });

  test("groups messages into turns and joins tool calls with their results", () => {
    const entries = [
      {
        id: "user-1",
        message: {
          content: "Inspect the project",
          role: "user",
          timestamp: 1000,
        },
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        type: "message",
      },
      {
        id: "assistant-1",
        message: {
          api: "openai-responses",
          content: [
            { thinking: "I should list files", type: "thinking" },
            {
              arguments: { depth: 2 },
              id: "tool-1",
              name: "list_files",
              type: "toolCall",
            },
          ],
          model: "gpt-test",
          provider: "openai",
          role: "assistant",
          stopReason: "toolUse",
          timestamp: 1100,
          usage,
        },
        parentId: "user-1",
        timestamp: "2026-01-01T00:00:01.000Z",
        type: "message",
      },
      {
        id: "result-1",
        message: {
          content: [{ text: "src/index.ts", type: "text" }],
          isError: false,
          role: "toolResult",
          timestamp: 1200,
          toolCallId: "tool-1",
          toolName: "list_files",
        },
        parentId: "assistant-1",
        timestamp: "2026-01-01T00:00:02.000Z",
        type: "message",
      },
      {
        id: "assistant-2",
        message: {
          api: "openai-responses",
          content: [{ text: "Found the entry point.", type: "text" }],
          model: "gpt-test",
          provider: "openai",
          role: "assistant",
          stopReason: "stop",
          timestamp: 1300,
          usage,
        },
        parentId: "result-1",
        timestamp: "2026-01-01T00:00:03.000Z",
        type: "message",
      },
    ] satisfies SessionEntry[];

    const turns = projectPiConversation(entries, "/workspace");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.status).toBe("completed");
    expect(turns[0]?.items).toContainEqual({
      arguments: { depth: 2 },
      contentItems: [{ text: "src/index.ts", type: "inputText" }],
      durationMs: null,
      id: "tool-1",
      namespace: null,
      status: "completed",
      success: true,
      tool: "list_files",
      type: "dynamicToolCall",
    });
    expect(turns[0]?.items).toContainEqual({
      delivery: null,
      id: "assistant-2:0",
      memoryCitation: null,
      moderation: null,
      phase: "final_answer",
      questions: null,
      text: "Found the entry point.",
      type: "agentMessage",
    });
  });
});
