import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import type { ThreadReadState } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadReadState.js";
import type { MetadataDatabase } from "../storage/metadata-database.js";

const mark = z.object({
  activity: z.number(),
  nonce: z.string(),
  unread: z.boolean(),
});
const key = (id: string) => `pi-local-read-state:${id}`;

// A receipt belongs to this host, not to the Pi transcript. No conversation content is persisted.
export const localReadState = (
  db: MetadataDatabase,
  id: string
): ThreadReadState | null => {
  const thread = db.getThread(id);
  if (!thread) {
    return null;
  }
  const stored = mark.nullish().parse(db.getRemoteState(key(id)));
  const revision = createHash("sha256")
    .update(JSON.stringify([id, thread.updatedAt, stored?.nonce]))
    .digest("hex");
  const unread =
    stored && (stored.unread || stored.activity !== thread.updatedAt);
  return { firstUnread: unread ? { type: "threadStart" } : null, revision };
};
export const updateReadState = (
  db: MetadataDatabase,
  id: string,
  expected: string,
  unread: boolean
) => {
  const thread = db.getThread(id);
  if (!thread || localReadState(db, id)?.revision !== expected) {
    throw new Error("Thread changed. Refresh before changing read state.");
  }
  db.setRemoteState(key(id), {
    activity: thread.updatedAt,
    nonce: randomUUID(),
    unread,
  });
  const result = localReadState(db, id);
  if (!result) {
    throw new Error("Thread no longer exists");
  }
  return result;
};
export const forgetReadState = (db: MetadataDatabase, id: string) => {
  db.deleteRemoteState(key(id));
};
