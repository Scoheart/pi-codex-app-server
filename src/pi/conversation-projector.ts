import type {
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";

import type { Turn } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Turn.js";
import type { UserInput } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/UserInput.js";
import {
  completeToolItem,
  createToolItem,
  commandOutput,
  interruptToolItem,
  toolArguments,
  toolResult,
} from "./tool-item.js";
import type { ToolItem } from "./tool-item.js";
import { messagePhase } from "./turn-progress.js";
import { readTurnReceipts } from "./turn-receipt.js";
import type { UserReceipt } from "./turn-receipt.js";

type PiMessage = SessionMessageEntry["message"];
type PiUserMessage = Extract<PiMessage, { readonly role: "user" }>;
type PiAssistantMessage = Extract<PiMessage, { readonly role: "assistant" }>;
type PiToolResultMessage = Extract<PiMessage, { readonly role: "toolResult" }>;
type PiBashMessage = Extract<PiMessage, { readonly role: "bashExecution" }>;
type PiCustomMessage = Extract<PiMessage, { readonly role: "custom" }>;

interface MutableTurnState {
  readonly toolCalls: Map<string, ToolItem>;
  readonly turn: Turn;
}

const timestampSeconds = (timestamp: string): number =>
  Math.floor(Date.parse(timestamp) / 1000);

const userContent = (message: PiUserMessage): readonly UserInput[] => {
  if (!Array.isArray(message.content)) {
    return [{ text: message.content, text_elements: [], type: "text" }];
  }
  return message.content.map((content): UserInput => {
    if (content.type === "text") {
      return { text: content.text, text_elements: [], type: "text" };
    }
    return {
      type: "image",
      url: `data:${content.mimeType};base64,${content.data}`,
    };
  });
};

const customMessageText = (message: PiCustomMessage): string =>
  Array.isArray(message.content)
    ? message.content
        .filter((content) => content.type === "text")
        .map(({ text }) => text)
        .join("\n")
    : message.content;

const createTurn = (entry: SessionEntry): MutableTurnState => {
  const startedAt = timestampSeconds(entry.timestamp);
  return {
    toolCalls: new Map(),
    turn: {
      clientTurnId: null,
      completedAt: null,
      durationMs: null,
      error: null,
      id: entry.id,
      items: [],
      itemsView: "full",
      rootTurnId: null,
      startedAt,
      status: "inProgress",
    },
  };
};

const appendAssistantMessage = (
  state: MutableTurnState,
  entry: SessionMessageEntry,
  message: PiAssistantMessage,
  cwd: string
): void => {
  for (const [index, content] of message.content.entries()) {
    const id = `${entry.id}:${index}`;
    if (content.type === "text") {
      state.turn.items.push({
        delivery: null,
        id,
        memoryCitation: null,
        moderation: null,
        phase: messagePhase(message),
        questions: null,
        text: content.text,
        type: "agentMessage",
      });
    } else if (content.type === "thinking") {
      state.turn.items.push({
        content: [content.thinking],
        id,
        summary: [],
        type: "reasoning",
      });
    } else {
      const item = createToolItem(
        content.id,
        content.name,
        toolArguments.safeParse(content.arguments).data ?? null,
        cwd
      );
      state.toolCalls.set(content.id, item);
      state.turn.items.push(item);
    }
  }

  // Match live recovery. A retry can succeed or be interrupted after an error.
  state.turn.error = null;
  if (message.stopReason === "aborted") {
    state.turn.status = "interrupted";
  } else if (message.stopReason === "error") {
    state.turn.error = {
      additionalDetails: null,
      codexErrorInfo: null,
      message: message.errorMessage ?? "Pi model request failed",
      misalignment: null,
    };
    state.turn.status = "failed";
  } else {
    state.turn.status =
      message.stopReason === "toolUse" ? "inProgress" : "completed";
  }
};

const appendToolResult = (
  state: MutableTurnState,
  message: PiToolResultMessage,
  cwd: string
): void => {
  const existing = state.toolCalls.get(message.toolCallId);
  const item =
    existing ?? createToolItem(message.toolCallId, message.toolName, null, cwd);
  completeToolItem(
    item,
    toolResult.parse(message),
    message.isError,
    message.durationMs,
    message.toolName
  );
  if (!existing) {
    state.turn.items.push(item);
  }
};

const appendBashMessage = (
  state: MutableTurnState,
  entry: SessionMessageEntry,
  message: PiBashMessage,
  cwd: string
): void => {
  state.turn.items.push({
    aggregatedOutput: commandOutput(toolResult.parse(message.output)),
    command: commandOutput(toolResult.parse(message.command)),
    commandActions: [],
    cwd,
    durationMs: null,
    exitCode: message.exitCode ?? null,
    id: entry.id,
    pluginId: null,
    processId: null,
    scriptPath: null,
    source: "userShell",
    status:
      message.cancelled || message.exitCode !== 0 ? "failed" : "completed",
    type: "commandExecution",
  });
  state.turn.status = message.cancelled ? "interrupted" : "completed";
};

const appendMessage = (
  state: MutableTurnState,
  entry: SessionMessageEntry,
  cwd: string,
  receipt?: UserReceipt
): void => {
  const { message } = entry;
  if (message.role === "system") {
    return;
  }
  switch (message.role) {
    case "user": {
      state.turn.items.push({
        clientId: receipt?.clientId ?? null,
        content: [...userContent(message)],
        id: receipt?.itemId ?? entry.id,
        type: "userMessage",
      });
      return;
    }
    case "assistant": {
      appendAssistantMessage(state, entry, message, cwd);
      return;
    }
    case "toolResult": {
      appendToolResult(state, message, cwd);
      return;
    }
    case "bashExecution": {
      appendBashMessage(state, entry, message, cwd);
      return;
    }
    case "custom": {
      state.turn.items.push({
        delivery: null,
        id: entry.id,
        memoryCitation: null,
        moderation: null,
        phase: null,
        questions: null,
        text: customMessageText(message),
        type: "agentMessage",
      });
      return;
    }
    case "branchSummary":
    case "compactionSummary": {
      state.turn.items.push({
        delivery: null,
        id: entry.id,
        memoryCitation: null,
        moderation: null,
        phase: null,
        questions: null,
        text: message.summary,
        type: "agentMessage",
      });
      return;
    }
    default: {
      const exhaustive: never = message;
      throw new Error(`Unsupported Pi message: ${String(exhaustive)}`);
    }
  }
};

const completeTurnTiming = (
  state: MutableTurnState,
  entry: SessionEntry
): void => {
  const completedAt = timestampSeconds(entry.timestamp);
  state.turn.completedAt = completedAt;
  state.turn.durationMs = state.turn.startedAt
    ? (completedAt - state.turn.startedAt) * 1000
    : null;
};

const isSystemEntry = (entry: SessionEntry): boolean => {
  // Historical JSONL can contain roles absent from the current Pi types.
  const role: string | undefined =
    entry.type === "message" ? entry.message.role : undefined;
  return role === "system";
};

const closeSnapshot = (state: MutableTurnState): Turn => {
  // A persisted snapshot is not evidence of a running agent. The live manager
  // overlays the active turn, including any genuinely in-progress tools.
  for (const tool of state.toolCalls.values()) {
    if ("status" in tool && tool.status === "inProgress") {
      interruptToolItem(tool);
    }
  }
  if (state.turn.status === "inProgress") {
    state.turn.status = "interrupted";
  }
  return state.turn;
};

const startsNewTurn = (entry: SessionEntry) =>
  entry.type === "message" &&
  (entry.message.role === "user" || entry.message.role === "bashExecution");
export const projectPiConversation = (
  entries: readonly SessionEntry[],
  cwd: string
): readonly Turn[] => {
  const turns: Turn[] = [];
  const receipts = readTurnReceipts(entries);
  let state: MutableTurnState | undefined;
  for (const entry of entries) {
    if (isSystemEntry(entry)) {
      continue;
    }
    const renderableEntry =
      entry.type === "message" ||
      entry.type === "compaction" ||
      entry.type === "branch_summary";
    if (!renderableEntry) {
      continue;
    }
    const startsTurn = startsNewTurn(entry);
    const receipt = receipts.get(entry.id);
    if (startsTurn && state && state.turn.id !== receipt?.turnId) {
      if (state.turn.items.length > 0) {
        turns.push(closeSnapshot(state));
      }
      state = undefined;
    }
    state ??= createTurn(entry);
    if (startsTurn && receipt) {
      state.turn.id = receipt.turnId;
      state.turn.rootTurnId = receipt.rootTurnId;
    }

    if (entry.type === "message") {
      appendMessage(state, entry, cwd, receipt);
    } else if (entry.type === "compaction") {
      // A compaction does not override the assistant's final outcome.
      if (!state.turn.items.length) {
        state.turn.status = "completed";
      }
      state.turn.items.push({ id: entry.id, type: "contextCompaction" });
    } else if (entry.type === "branch_summary") {
      state.turn.items.push({
        delivery: null,
        id: entry.id,
        memoryCitation: null,
        moderation: null,
        phase: null,
        questions: null,
        text: entry.summary,
        type: "agentMessage",
      });
      state.turn.status = "completed";
    }
    completeTurnTiming(state, entry);
  }
  if (state && state.turn.items.length > 0) {
    turns.push(closeSnapshot(state));
  }
  return turns;
};
