import type {
  SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

import { projectPiConversation } from "./conversation-projector.js";
import { readTurnReceipts } from "./turn-receipt.js";

export const selectForkEntries = (
  source: SessionManager,
  lastTurnId?: string | null,
  beforeTurnId?: string | null
): SessionEntry[] => {
  if (lastTurnId && beforeTurnId) {
    throw new Error("Cannot combine lastTurnId and beforeTurnId");
  }
  const entries = source.getBranch();
  const boundary = beforeTurnId ?? lastTurnId;
  if (!boundary) {
    return entries;
  }
  const turns = projectPiConversation(entries, source.getCwd());
  const index = turns.findIndex((turn) => turn.id === boundary);
  const selected = turns[index];
  if (!selected || (!beforeTurnId && selected.status === "inProgress")) {
    throw new Error(`Cannot fork at unfinished or unknown turn: ${boundary}`);
  }
  const cutoff = beforeTurnId ? boundary : turns[index + 1]?.id;
  if (!cutoff) {
    return entries;
  }
  // Remote turn IDs come from receipts, not necessarily the user JSONL entry.
  const receipts = readTurnReceipts(entries);
  const offset = entries.findIndex(
    (entry) => (receipts.get(entry.id)?.turnId ?? entry.id) === cutoff
  );
  if (offset === -1) {
    throw new Error("Missing Pi history boundary");
  }
  return entries.slice(0, offset);
};
