import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

import type { ThreadGoal } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadGoal.js";
import type { ThreadGoalSetParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadGoalSetParams.js";

// pi-goal owns both execution and persistence. Never synthesize a competing
// goal loop or write a shadow objective into the adapter database.
const state = z.object({
  goal: z
    .object({
      createdAt: z.int(),
      objective: z.string(),
      status: z.enum(["active", "paused", "budget_limited", "complete"]),
      timeUsedSeconds: z.int().nonnegative(),
      tokenBudget: z.int().positive().nullable(),
      tokensUsed: z.int().nonnegative(),
      updatedAt: z.int(),
      version: z.literal(1),
    })
    .nullable(),
});
export const readGoal = (
  threadId: string,
  entries: readonly SessionEntry[]
): ThreadGoal | null => {
  const entry = entries.findLast(
    (candidate) =>
      candidate.type === "custom" && candidate.customType === "pi-goal"
  );
  if (entry?.type !== "custom") {
    return null;
  }
  const { goal } = state.parse(entry.data);
  if (!goal) {
    return null;
  }
  const { createdAt, status, updatedAt, version: _version, ...details } = goal;
  return {
    ...details,
    createdAt: Math.floor(createdAt / 1000),
    status: status === "budget_limited" ? "budgetLimited" : status,
    threadId,
    updatedAt: Math.floor(updatedAt / 1000),
  };
};

const reserved =
  /^(?:(?:pause|resume|clear|status)|statusbar(?:\s.*)?|--tokens(?:\s.*)?)$/iu;
const newGoalCommand = (
  params: ThreadGoalSetParams,
  current: ThreadGoal | null,
  objective: string
): string => {
  if (current && current.status !== "complete") {
    throw new Error("Clear the previous Pi goal before replacing it");
  }
  if (
    reserved.test(objective) ||
    (params.status && params.status !== "active")
  ) {
    throw new Error("Invalid initial Pi goal");
  }
  if (
    params.tokenBudget !== null &&
    params.tokenBudget !== undefined &&
    (!Number.isSafeInteger(params.tokenBudget) || params.tokenBudget <= 0)
  ) {
    throw new Error("Expected a positive token budget");
  }
  return params.tokenBudget
    ? `--tokens ${params.tokenBudget} ${objective}`
    : objective;
};
export const goalCommand = (
  params: ThreadGoalSetParams,
  current: ThreadGoal | null
): string => {
  if (params.origin !== "user") {
    throw new Error("Goal changes require explicit user origin");
  }
  const objective = params.objective?.trim();
  if (
    params.objective !== null &&
    params.objective !== undefined &&
    !objective
  ) {
    throw new Error("Empty goal objective");
  }
  if (objective && objective !== current?.objective) {
    return newGoalCommand(params, current, objective);
  }
  if (!current) {
    throw new Error("No current Pi goal");
  }
  if (
    params.tokenBudget !== undefined &&
    params.tokenBudget !== current.tokenBudget
  ) {
    throw new Error("Set a new Pi goal to change the budget");
  }
  if (!params.status || params.status === current.status) {
    return "";
  }
  if (params.status === "paused" && current.status === "active") {
    return "pause";
  }
  if (params.status === "active" && current.status === "paused") {
    return "resume";
  }
  throw new Error("Unsupported Pi goal transition");
};
