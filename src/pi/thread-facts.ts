import type { Thread } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Thread.js";
import type { ThreadMetadataEntry } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadMetadataEntry.js";
import type { ThreadMetadataListParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadMetadataListParams.js";
import type { Turn } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Turn.js";
import { paginateHistory } from "./history-pagination.js";

const facts = (turn: Turn): ThreadMetadataEntry[] => {
  const entries: ThreadMetadataEntry[] = [];
  let userSeen = false;
  for (const [index, item] of turn.items.entries()) {
    const source = {
      firstSeenOrdinal: index,
      sourceItemId: item.id,
      turnId: turn.id,
    };
    if (item.type === "userMessage") {
      if (!userSeen) {
        userSeen = true;
        continue;
      }
      for (const [contentIndex, input] of item.content.entries()) {
        const data =
          !contentIndex && item.clientId
            ? { clientId: item.clientId, contentIndex }
            : { contentIndex };
        entries.push({
          ...source,
          record:
            input.type === "image" || input.type === "localImage"
              ? { ...data, type: "steerInlineImage" }
              : { ...data, input, type: "steer" },
        });
      }
    } else if (item.type === "webSearch") {
      entries.push({
        ...source,
        record: {
          links: [],
          queries: [],
          query: item.query,
          type: "webSearch",
          viewedUrl: null,
        },
      });
    }
  }
  return entries;
};

export const metadataPage = (
  turns: readonly Turn[],
  params: ThreadMetadataListParams
) => {
  const { threadId, turnId } = params;
  const selected = turnId
    ? turns.filter((t) => t.id === turnId)
    : turns.toReversed();
  if (turnId && !selected.length) {
    throw new Error("Unknown metadata turn");
  }
  const { data, nextCursor } = paginateHistory(selected.flatMap(facts), {
    cursor: params.cursor,
    direction: "asc",
    key: (entry) =>
      JSON.stringify([
        entry.turnId,
        entry.sourceItemId,
        "contentIndex" in entry.record ? entry.record.contentIndex : null,
      ]),
    limit: Math.min(128, params.limit ?? 128),
    scope: JSON.stringify(["metadata", threadId, turnId ?? null]),
  });
  return { data, nextCursor, unavailableTurnIds: [] };
};

export const readSavedItems = (
  thread: Thread,
  turnId: string,
  itemIds: string[]
) => {
  if (!itemIds.length || itemIds.length > 100 || itemIds.some((id) => !id)) {
    throw new Error("Expected 1 to 100 item IDs");
  }
  const turn = thread.turns.find((t) => t.id === turnId);
  if (!turn) {
    throw new Error("Unknown item turn");
  }
  const wanted = new Set(itemIds);
  return {
    data: turn.items
      .filter((i) => wanted.has(i.id))
      .map((item) => ({
        completedAtMs: item.completedAtMs ?? null,
        item,
        startedAtMs: item.startedAtMs ?? null,
        turnId,
      })),
  };
};
