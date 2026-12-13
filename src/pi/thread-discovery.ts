import { createHash } from "node:crypto";

import type { Thread } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Thread.js";
import type { ThreadItem } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadItem.js";
import type { ThreadSearchOccurrence } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadSearchOccurrence.js";
import type { ThreadSearchOccurrencesParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadSearchOccurrencesParams.js";
import type { ThreadTimelineEntry } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadTimelineEntry.js";
import type { ThreadTimelineListParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadTimelineListParams.js";
import { inclusiveCursor, paginateHistory } from "./history-pagination.js";

const visibleMessage = (item: ThreadItem): string => {
  if (item.type === "agentMessage") {
    return item.text;
  }
  if (item.type !== "userMessage") {
    return "";
  }
  return item.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
};

export const matchSnippet = (text: string, query: string) => {
  // A literal Unicode match returns offsets in UTF-16, as required by Codex.
  const match = new RegExp(
    query.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
    "iu"
  ).exec(text);
  if (!match) {
    return;
  }
  const start = Math.max(0, match.index - 70);
  const end = match.index + match[0].length;
  return {
    snippet: text.slice(start, end + 100).toWellFormed(),
    snippetMatchRange: { end: end - start, start: match.index - start },
  };
};

export const searchQuery = (value: string): string => {
  const query = value.trim();
  if (!query || query.length > 1024) {
    throw new Error("Expected a search term of 1 to 1024 characters");
  }
  return query;
};
export const searchScope = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

export const occurrences = (
  thread: Thread,
  params: ThreadSearchOccurrencesParams
) => {
  const query = searchQuery(params.searchTerm);
  const matches: ThreadSearchOccurrence[] = [];
  for (const turn of thread.turns) {
    for (const item of turn.items) {
      const snippet = matchSnippet(visibleMessage(item), query);
      if (snippet) {
        matches.push({
          ...snippet,
          itemId: item.id,
          turnCursor: inclusiveCursor(`turns:${thread.id}`, turn.id),
          turnId: turn.id,
        });
      }
    }
  }
  const { data, nextCursor } = paginateHistory(matches, {
    cursor: params.cursor,
    direction: "asc",
    key: (entry) => JSON.stringify([entry.turnId, entry.itemId]),
    limit: params.limit,
    scope: `hits:${thread.id}:${searchScope(query)}`,
  });
  return { data, nextCursor };
};

export const timeline = (thread: Thread, params: ThreadTimelineListParams) => {
  const entries: Exclude<ThreadTimelineEntry, { type: "realtime" }>[] = [];
  for (const turn of thread.turns) {
    const {
      completedAt,
      durationMs,
      error,
      id: turnId,
      startedAt,
      status,
    } = turn;
    entries.push({
      position: entries.length,
      startedAt,
      turnId,
      type: "turnStarted",
    });
    for (const item of turn.items) {
      entries.push({ item, position: entries.length, turnId, type: "item" });
    }
    if (status !== "inProgress") {
      entries.push({
        completedAt,
        durationMs,
        error,
        position: entries.length,
        startedAt,
        status,
        turnId,
        type: "turnCompleted",
      });
    }
  }
  const { data, nextCursor } = paginateHistory(entries, {
    cursor: params.cursor,
    direction: "asc",
    key: (entry) =>
      JSON.stringify([
        entry.turnId,
        entry.type,
        entry.type === "item" ? entry.item.id : null,
      ]),
    limit: params.limit,
    scope: `timeline:${thread.id}`,
  });
  // The pinned timeline schema uses snake_case for turn boundaries, but
  // ts-rs clients read camelCase. Item records already agree on turnId.
  const wire = data.map((entry) => {
    if (entry.type === "item") {
      return entry;
    }
    const boundary = {
      ...entry,
      started_at: entry.startedAt,
      turn_id: entry.turnId,
    };
    return entry.type === "turnCompleted"
      ? {
          ...boundary,
          completed_at: entry.completedAt,
          duration_ms: entry.durationMs,
        }
      : boundary;
  });
  return { activeRealtimeSessionAtPageStart: null, data: wire, nextCursor };
};
