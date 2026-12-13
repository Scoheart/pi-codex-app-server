import { randomUUID } from "node:crypto";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

import type { ThreadItem } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadItem.js";
import type { ThreadTokenUsage } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadTokenUsage.js";
import type { Turn } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Turn.js";
import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";
import {
  commandOutput,
  completeToolItem,
  createToolItem,
  interruptToolItem,
  toolArguments,
  toolResult,
} from "./tool-item.js";
import type { ToolItem } from "./tool-item.js";
import {
  messagePhase,
  reportToolProgress,
  reportUsage,
} from "./turn-progress.js";

export interface ActiveTurn {
  readonly cwd: string;
  readonly tokenUsage: ThreadTokenUsage;
  compaction?: Extract<ThreadItem, { type: "contextCompaction" }>;
  readonly historyEntryId: string | null;
  readonly historyTurnCount: number;
  interrupted: boolean;
  failure?: Error;
  readonly agentItems: Map<
    number,
    Extract<ThreadItem, { type: "agentMessage" }>
  >;
  connection: Pick<JsonRpcConnection, "notify">;
  readonly reasoningItems: Map<
    number,
    Extract<ThreadItem, { type: "reasoning" }>
  >;
  readonly startedAtMs: number;
  readonly threadId: string;
  readonly toolItems: Map<string, ToolItem>;
  readonly turn: Turn;
  unsubscribe?: () => void;
}

export const emptyTurn = (rootTurnId?: string | null): Turn => {
  const startedAt = Date.now();
  const id = randomUUID();
  return {
    clientTurnId: null,
    completedAt: null,
    durationMs: null,
    error: null,
    id,
    items: [],
    itemsView: "full",
    rootTurnId: rootTurnId ?? id,
    startedAt: Math.floor(startedAt / 1000),
    status: "inProgress",
  };
};

export const notifyItemStarted = (
  active: ActiveTurn,
  item: ThreadItem
): void => {
  active.turn.items.push(item);
  active.connection.notify("item/started", {
    item,
    startedAtMs: Date.now(),
    threadId: active.threadId,
    turnId: active.turn.id,
  });
};

export const notifyItemCompleted = (
  active: ActiveTurn,
  item: ThreadItem
): void => {
  active.connection.notify("item/completed", {
    completedAtMs: Date.now(),
    item,
    threadId: active.threadId,
    turnId: active.turn.id,
  });
};

const handleMessageUpdate = (
  active: ActiveTurn,
  event: Extract<AgentSessionEvent, { type: "message_update" }>
): void => {
  const update = event.assistantMessageEvent;
  if (update.type === "text_start") {
    const item = {
      delivery: null,
      id: randomUUID(),
      memoryCitation: null,
      moderation: null,
      phase: null,
      questions: null,
      text: "",
      type: "agentMessage" as const,
    };
    active.agentItems.set(update.contentIndex, item);
    notifyItemStarted(active, item);
  } else if (update.type === "text_delta") {
    const item = active.agentItems.get(update.contentIndex);
    if (item) {
      item.text += update.delta;
      active.connection.notify("item/agentMessage/delta", {
        delta: update.delta,
        itemId: item.id,
        threadId: active.threadId,
        turnId: active.turn.id,
      });
    }
  } else if (update.type === "text_end") {
    const item = active.agentItems.get(update.contentIndex);
    if (item) {
      item.text = update.content;
      // Delay completion until message_end supplies the actual stop reason.
    }
  } else if (update.type === "thinking_start") {
    const item = {
      content: [""],
      id: randomUUID(),
      summary: [],
      type: "reasoning" as const,
    };
    active.reasoningItems.set(update.contentIndex, item);
    notifyItemStarted(active, item);
  } else if (update.type === "thinking_delta") {
    const item = active.reasoningItems.get(update.contentIndex);
    if (item) {
      item.content[0] += update.delta;
      active.connection.notify("item/reasoning/textDelta", {
        contentIndex: 0,
        delta: update.delta,
        itemId: item.id,
        threadId: active.threadId,
        turnId: active.turn.id,
      });
    }
  } else if (update.type === "thinking_end") {
    const item = active.reasoningItems.get(update.contentIndex);
    if (item) {
      item.content[0] = update.content;
    }
  }
};

const handleToolEvent = (
  active: ActiveTurn,
  event: AgentSessionEvent
): void => {
  if (event.type === "tool_execution_start") {
    const item = createToolItem(
      event.toolCallId,
      event.toolName,
      toolArguments.safeParse(event.args).data ?? null,
      active.cwd
    );
    active.toolItems.set(event.toolCallId, item);
    notifyItemStarted(active, item);
  } else if (event.type === "tool_execution_update") {
    const item = active.toolItems.get(event.toolCallId);
    if (item?.type !== "commandExecution") {
      return;
    }
    // Pi streams cumulative snapshots, not deltas. A truncated sliding
    // window cannot be appended; item/completed carries the final text.
    const previous = item.aggregatedOutput ?? "";
    const output = commandOutput(toolResult.parse(event.partialResult));
    if (output.length > previous.length && output.startsWith(previous)) {
      item.aggregatedOutput = output;
      active.connection.notify("item/commandExecution/outputDelta", {
        delta: output.slice(previous.length),
        itemId: item.id,
        threadId: active.threadId,
        turnId: active.turn.id,
      });
    }
  } else if (event.type === "tool_execution_end") {
    const item = active.toolItems.get(event.toolCallId);
    if (item) {
      active.toolItems.delete(item.id);
      completeToolItem(
        item,
        toolResult.parse(event.result),
        event.isError,
        event.durationMs,
        event.toolName
      );
      reportToolProgress(active, item);
      notifyItemCompleted(active, item);
    }
  }
};

const finishMessage = (active: ActiveTurn, message?: AssistantMessage) => {
  for (const [index, block] of message?.content.entries() ?? []) {
    if (block.type === "text") {
      let item = active.agentItems.get(index);
      if (!item) {
        item = {
          delivery: null,
          id: randomUUID(),
          memoryCitation: null,
          moderation: null,
          phase: null,
          questions: null,
          text: block.text,
          type: "agentMessage",
        };
        active.agentItems.set(index, item);
        notifyItemStarted(active, item);
      }
      item.text = block.text;
    } else if (block.type === "thinking") {
      let item = active.reasoningItems.get(index);
      if (!item) {
        item = {
          content: [block.thinking],
          id: randomUUID(),
          summary: [],
          type: "reasoning",
        };
        active.reasoningItems.set(index, item);
        notifyItemStarted(active, item);
      }
      item.content = [block.thinking];
    }
  }
  for (const item of active.reasoningItems.values()) {
    notifyItemCompleted(active, item);
  }
  for (const item of active.agentItems.values()) {
    item.phase = message ? messagePhase(message) : null;
    notifyItemCompleted(active, item);
  }
  active.reasoningItems.clear();
  active.agentItems.clear();
};

export const closePendingTools = (active: ActiveTurn): void => {
  finishMessage(active);
  if (active.compaction) {
    notifyItemCompleted(active, active.compaction);
    active.compaction = undefined;
  }
  for (const item of active.toolItems.values()) {
    interruptToolItem(item);
    notifyItemCompleted(active, item);
  }
  active.toolItems.clear();
};

export const handleEvent = (
  active: ActiveTurn,
  event: AgentSessionEvent
): void => {
  if (event.type === "message_end" && event.message.role === "assistant") {
    finishMessage(active, event.message);
    reportUsage(active, event.message);
    if (event.message.stopReason === "aborted") {
      active.interrupted = true;
    } else if (event.message.stopReason === "error") {
      active.failure = new Error(
        event.message.errorMessage ?? "Pi model request failed"
      );
    } else {
      active.failure = undefined;
    }
  }
  if (event.type === "compaction_start" && !active.compaction) {
    active.compaction = { id: randomUUID(), type: "contextCompaction" };
    notifyItemStarted(active, active.compaction);
  } else if (event.type === "compaction_end" && active.compaction) {
    notifyItemCompleted(active, active.compaction);
    active.compaction = undefined;
    if (event.aborted || event.errorMessage) {
      active.connection.notify("warning", {
        message: "Pi context compaction did not finish",
        threadId: active.threadId,
      });
    }
  } else if (event.type === "auto_retry_start") {
    active.connection.notify("warning", {
      message: `Pi retry ${event.attempt}/${event.maxAttempts} in ${Math.ceil(event.delayMs / 1000)}s`,
      threadId: active.threadId,
    });
  }
  if (event.type === "message_update") {
    handleMessageUpdate(active, event);
  } else {
    handleToolEvent(active, event);
  }
};

export const finishTurn = (active: ActiveTurn): void => {
  closePendingTools(active);
  active.turn.status = "completed";
  if (active.failure) {
    active.turn.status = "failed";
  }
  if (active.interrupted) {
    active.turn.status = "interrupted";
  }
  if (active.failure && !active.interrupted) {
    active.turn.error = {
      additionalDetails: null,
      codexErrorInfo: null,
      message: active.failure.message,
      misalignment: null,
    };
  }
  active.turn.completedAt = Math.floor(Date.now() / 1000);
  active.turn.durationMs = Date.now() - active.startedAtMs;
  active.connection.notify("turn/completed", {
    threadId: active.threadId,
    turn: active.turn,
  });
  active.connection.notify("thread/status/changed", {
    status: { type: "idle" },
    threadId: active.threadId,
  });
};
