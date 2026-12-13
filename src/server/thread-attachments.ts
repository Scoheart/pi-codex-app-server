import { randomUUID } from "node:crypto";

import { z } from "zod";

import { paginateHistory } from "../pi/history-pagination.js";
import type { PiThreadCatalog } from "../pi/thread-catalog.js";
import { searchScope } from "../pi/thread-discovery.js";
import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";
import type { MetadataDatabase } from "../storage/metadata-database.js";

const schema = z.array(
  z.object({
    attachmentType: z.string(),
    createdAt: z.int(),
    id: z.string(),
    identityKey: z.string(),
    payload: z.json(),
  })
);
const key = (id: string) => `pi-thread-attachments:${id}`;
interface Identity {
  attachmentType: string;
  identityKey: string;
}
const matches = (identity: Identity) => (candidate: Identity) =>
  candidate.attachmentType === identity.attachmentType &&
  candidate.identityKey === identity.identityKey;
export const registerAttachments = (
  connection: JsonRpcConnection,
  database: MetadataDatabase,
  catalog: PiThreadCatalog
) => {
  const load = (id: string) =>
    schema.parse(database.getRemoteState(key(id)) ?? []);
  const authorized = async (id: string) => {
    if (!(await catalog.read(id))) {
      throw new Error("Persistent thread not published");
    }
    return load(id);
  };
  connection.registerRequest("thread/attachment/add", async (params) => {
    const { attachmentType, identityKey, payload, threadId } = params;
    const entries = await authorized(threadId);
    const existing = entries.find(matches(params));
    if (existing) {
      return { attachment: existing, outcome: "existing" as const };
    }
    const attachment = {
      attachmentType,
      createdAt: Math.floor(Date.now() / 1000),
      id: randomUUID(),
      identityKey,
      payload,
    };
    entries.push(schema.element.parse(attachment));
    database.setRemoteState(key(threadId), entries);
    connection.notify("thread/attachment/updated", {
      attachmentId: attachment.id,
      attachmentType,
      identityKey,
      operation: "created",
      threadId,
    });
    return { attachment, outcome: "created" as const };
  });
  connection.registerRequest("thread/attachment/list", async (params) => {
    const entries = await authorized(params.threadId);
    const { data, nextCursor } = paginateHistory(entries, {
      cursor: params.cursor,
      direction: "asc",
      key: (item) => item.id,
      limit: params.limit,
      scope: `attachments:${params.threadId}`,
    });
    return { data, nextCursor };
  });
  connection.registerRequest("thread/attachment/remove", async (params) => {
    const { attachmentType, identityKey, threadId } = params;
    const entries = await authorized(threadId);
    const existing = entries.find(matches(params));
    if (existing) {
      database.setRemoteState(
        key(threadId),
        entries.filter((item) => item.id !== existing.id)
      );
      connection.notify("thread/attachment/updated", {
        attachmentId: existing.id,
        attachmentType,
        identityKey,
        operation: "deleted",
        threadId,
      });
    }
    return {};
  });
  connection.registerRequest("thread/attachmentOwner/list", async (params) => {
    const sessions = await catalog.published();
    const owners = sessions.flatMap(({ id }) => {
      const archived = database.getThread(id)?.archived ?? false;
      if (
        params.archived !== null &&
        params.archived !== undefined &&
        params.archived !== archived
      ) {
        return [];
      }
      return load(id).some(matches(params)) ? [{ archived, threadId: id }] : [];
    });
    const { data, nextCursor } = paginateHistory(owners, {
      cursor: params.cursor,
      direction: "asc",
      key: (owner) => owner.threadId,
      limit: params.limit,
      scope: `attachment-owners:${searchScope(JSON.stringify([params.attachmentType, params.identityKey, params.archived]))}`,
    });
    return { data, nextCursor };
  });
};
