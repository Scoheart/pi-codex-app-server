import { z } from "zod";

import type { ThreadMetadataUpdateParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadMetadataUpdateParams.js";
import type { MetadataDatabase } from "../storage/metadata-database.js";

const gitField = z.string().trim().min(1).max(2048).nullable();
const gitInfo = z.object({
  branch: gitField,
  originUrl: gitField,
  sha: gitField,
});
const fields = z.object({
  daybreakEnabled: z.boolean().nullable(),
  gitInfo: gitInfo.nullable(),
});
const key = (id: string) => `pi-thread-metadata:${id}`;
export const readRemoteMetadata = (database: MetadataDatabase, id: string) =>
  fields.parse(
    database.getRemoteState(key(id)) ?? { daybreakEnabled: null, gitInfo: null }
  );
export const patchRemoteMetadata = (
  database: MetadataDatabase,
  params: ThreadMetadataUpdateParams
) => {
  const value = readRemoteMetadata(database, params.threadId);
  if (params.gitInfo) {
    const current = value.gitInfo ?? {
      branch: null,
      originUrl: null,
      sha: null,
    };
    const next = gitInfo.parse({ ...current, ...params.gitInfo });
    if (next.originUrl && /:\/\/[^/]+@|[?#]/u.test(next.originUrl)) {
      throw new Error("Use a credential-free Git origin URL");
    }
    value.gitInfo = next;
  }
  value.daybreakEnabled = params.daybreakEnabled ?? value.daybreakEnabled;
  return () => database.setRemoteState(key(params.threadId), value);
};
