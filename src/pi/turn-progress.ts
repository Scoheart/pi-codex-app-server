import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

import type { ThreadTokenUsage } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadTokenUsage.js";
import type { TokenUsageBreakdown } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/TokenUsageBreakdown.js";
import type { ActiveTurn } from "./live-turn.js";
import type { ToolItem } from "./tool-item.js";

export const messagePhase = (message: AssistantMessage) => {
  if (
    message.stopReason === "toolUse" ||
    message.content.some((block) => block.type === "toolCall")
  ) {
    return "commentary" as const;
  }
  return message.stopReason === "stop" ? ("final_answer" as const) : null;
};
const zero = (): TokenUsageBreakdown => ({
  cacheWriteInputTokens: 0,
  cachedInputTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
});
const count = (value?: number): number =>
  value && Number.isSafeInteger(value) && value > 0 ? value : 0;
const add = (total: TokenUsageBreakdown, usage: Usage) => {
  const cached = count(usage.cacheRead);
  const written = count(usage.cacheWrite);
  const input = count(usage.input) + cached + written;
  const output = count(usage.output);
  total.inputTokens += input;
  total.cachedInputTokens += cached;
  total.cacheWriteInputTokens += written;
  total.outputTokens += output;
  total.reasoningOutputTokens += count(usage.reasoning);
  total.totalTokens += count(usage.totalTokens) || input + output;
};
export const usageSnapshot = (
  entries: readonly SessionEntry[],
  window?: number
): ThreadTokenUsage => {
  const total = zero();
  for (const entry of entries) {
    if (
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      entry.message.usage
    ) {
      add(total, entry.message.usage);
    }
  }
  return { last: zero(), modelContextWindow: window ?? null, total };
};
export const reportUsage = (
  active: ActiveTurn,
  message: AssistantMessage
): void => {
  if (!message.usage) {
    return;
  }
  const last = zero();
  add(last, message.usage);
  if (!last.totalTokens) {
    return;
  }
  const { tokenUsage } = active;
  add(tokenUsage.total, message.usage);
  tokenUsage.last = last;
  active.connection.notify("thread/tokenUsage/updated", {
    threadId: active.threadId,
    tokenUsage,
    turnId: active.turn.id,
  });
};

const plan = z.object({
  explanation: z.string().nullish(),
  plan: z.array(
    z.object({
      status: z.enum(["pending", "in_progress", "inProgress", "completed"]),
      step: z.string(),
    })
  ),
});
export const reportToolProgress = (
  active: ActiveTurn,
  item: ToolItem
): void => {
  const ids = { threadId: active.threadId, turnId: active.turn.id };
  if (
    item.type === "dynamicToolCall" &&
    item.tool === "update_plan" &&
    item.success
  ) {
    const { data } = plan.safeParse(item.arguments);
    if (data) {
      active.connection.notify("turn/plan/updated", {
        ...ids,
        explanation: data.explanation ?? null,
        plan: data.plan.map(({ status, step }) => ({
          status: status === "in_progress" ? "inProgress" : status,
          step,
        })),
      });
    }
  }
  if (item.type !== "fileChange" || item.status !== "completed") {
    return;
  }
  active.connection.notify("item/fileChange/patchUpdated", {
    ...ids,
    changes: item.changes,
    itemId: item.id,
  });
  // Only advertise an aggregate when every edit has a real patch and the
  // patches are independent. Repeated edits aren't a single base-to-tip diff.
  const changes = active.turn.items.flatMap((entry) =>
    entry.type === "fileChange" && entry.status === "completed"
      ? entry.changes
      : []
  );
  const complete =
    changes.every((change) => change.diff) &&
    new Set(changes.map((change) => change.path)).size === changes.length;
  active.connection.notify("turn/diff/updated", {
    ...ids,
    diff: complete ? changes.map((change) => change.diff).join("\n") : "",
  });
};
