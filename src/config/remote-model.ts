import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { ConfigBatchWriteParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ConfigBatchWriteParams.js";
import type { ConfigWriteResponse } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ConfigWriteResponse.js";

const effort = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const modelKey = z.string().min(1).max(1024).nullable();
const preferenceEffort = effort.nullable();
const choice = z.strictObject({ effort: preferenceEffort, model: modelKey });
const remoteModels = z.record(z.string().min(1), z.string().trim().min(1));
export type RemoteModel = z.infer<typeof choice>;

const version = (value: RemoteModel): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Remote Control can share a Pi agent directory with unrelated CLI sessions.
// Only store the remote picker's two preferences, never a client-supplied path.
export class RemoteModelPreferences {
  readonly file: string;
  readonly models?: ReadonlyMap<string, string>;
  #value: RemoteModel;

  constructor(home: string) {
    // Only the host configures the catalog. Picker writes update the selection separately.
    const catalog = path.resolve(home, "remote-models.json");
    if (existsSync(catalog)) {
      const entries = remoteModels.parse(
        JSON.parse(readFileSync(catalog, "utf-8"))
      );
      this.models = new Map(Object.entries(entries));
    }
    this.file = path.resolve(home, "remote-model.json");
    this.#value = existsSync(this.file)
      ? choice.parse(JSON.parse(readFileSync(this.file, "utf-8")))
      : { effort: null, model: null };
  }

  get current(): Readonly<RemoteModel> {
    return this.#value;
  }

  write(
    params: ConfigBatchWriteParams,
    validate: (candidate: RemoteModel, provider: string | null) => RemoteModel
  ): ConfigWriteResponse {
    if ((params.filePath ?? this.file) !== this.file) {
      throw new Error(
        "Pi only supports the Remote Control model preferences file"
      );
    }
    if (
      params.expectedVersion !== undefined &&
      params.expectedVersion !== null &&
      params.expectedVersion !== version(this.#value)
    ) {
      throw new Error(
        "Remote model preferences have changed. Reload before saving."
      );
    }
    const next = { ...this.#value };
    let provider: string | null = null;
    let effortEdited = false;
    for (const { keyPath, value } of params.edits) {
      switch (keyPath) {
        case "model": {
          next.model = modelKey.parse(value);
          break;
        }
        case "model_provider": {
          provider = z.string().min(1).nullable().parse(value);
          break;
        }
        case "model_reasoning_effort": {
          next.effort = preferenceEffort.parse(
            value === "none" ? "off" : value
          );
          effortEdited = true;
          break;
        }
        case "service_tier": {
          if (value !== null) {
            throw new Error("Pi does not support service tiers");
          }
          break;
        }
        default: {
          throw new Error(
            "Only model preferences can be changed from Remote Control"
          );
        }
      }
    }
    if (!effortEdited && next.model !== this.#value.model) {
      next.effort = null;
    }
    const updated = validate(next, provider);
    // No yield between the version check and atomic replacement across clients.
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(updated)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      renameSync(temp, this.file);
    } finally {
      rmSync(temp, { force: true });
    }
    this.#value = updated;
    return {
      filePath: this.file,
      overriddenMetadata: null,
      status: "ok",
      version: version(updated),
    };
  }
}
