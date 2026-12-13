import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
} from "@earendil-works/pi-ai";
import type { Model as PiModel } from "@earendil-works/pi-ai";
import { z } from "zod";

import type { ConfigBatchWriteParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ConfigBatchWriteParams.js";
import type { Model as CodexModel } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Model.js";
import type { ModelListParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ModelListParams.js";
import type { ModelListResponse } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ModelListResponse.js";
import type { ReasoningEffortOption } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ReasoningEffortOption.js";
import { RemoteModelPreferences } from "../config/remote-model.js";
import type { PiModelRuntime } from "./pi-model-runtime.js";
import { OPENAI_CODEX_PROVIDER } from "./pi-model-runtime.js";

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
const CURSOR_PREFIX = "pi-models:";
const cursorSchema = z
  .string()
  .regex(/^pi-models:\d+$/u)
  .transform((cursor) =>
    Math.trunc(Number(cursor.slice(CURSOR_PREFIX.length)))
  );

const modelKey = (model: PiModel<string>): string =>
  `${encodeURIComponent(model.provider)}/${encodeURIComponent(model.id)}`;

const isChatModel = (model: PiModel<string>): boolean =>
  !("type" in model) || model.type === "chat";

const decodeModelKey = (
  key: string
): { readonly modelId: string; readonly provider: string } | undefined => {
  const separator = key.indexOf("/");
  if (separator < 1 || separator === key.length - 1) {
    return undefined;
  }
  try {
    return {
      modelId: decodeURIComponent(key.slice(separator + 1)),
      provider: decodeURIComponent(key.slice(0, separator)),
    };
  } catch {
    return undefined;
  }
};

const reasoningDescription = (effort: string): string =>
  effort === "off" ? "Disable model reasoning" : `Use ${effort} reasoning`;

const reasoningOptions = (
  model: PiModel<string>
): readonly ReasoningEffortOption[] =>
  getSupportedThinkingLevels(model).map((reasoningEffort) => ({
    description: reasoningDescription(reasoningEffort),
    reasoningEffort,
  }));

const defaultReasoningEffort = (
  options: readonly ReasoningEffortOption[]
): string => {
  const medium = options.find(
    ({ reasoningEffort }) => reasoningEffort === "medium"
  );
  if (medium) {
    return medium.reasoningEffort;
  }
  const disabled = options.find(
    ({ reasoningEffort }) => reasoningEffort === "off"
  );
  return disabled?.reasoningEffort ?? options.at(0)?.reasoningEffort ?? "off";
};

const toCodexModel = (
  model: PiModel<string>,
  providerDisplayName: string,
  defaultKey?: string,
  labels?: ReadonlyMap<string, string>
): CodexModel => {
  const key = modelKey(model);
  const efforts = reasoningOptions(model);
  return {
    additionalSpeedTiers: [],
    availabilityNux: null,
    availableAccessPrograms: {
      cyber: [],
      daybreakAvailability: "unavailableForModel",
    },
    defaultReasoningEffort: defaultReasoningEffort(efforts),
    defaultServiceTier: null,
    description: `${model.provider} · ${model.api} · ${model.contextWindow.toLocaleString()} token context`,
    displayName:
      labels?.get(key) ??
      (model.provider === OPENAI_CODEX_PROVIDER
        ? model.name
        : `[${providerDisplayName}] ${model.name}`),
    hidden: false,
    id: key,
    inputModalities: model.input,
    isDefault: key === defaultKey,
    model: key,
    modelSpecialty: null,
    multiAgentVersion: null,
    serviceTiers: [],
    supportedReasoningEfforts: [...efforts],
    supportsPersonality: false,
    upgrade: null,
    upgradeInfo: null,
  };
};

export class PiModelCatalog {
  readonly #modelRuntime: PiModelRuntime;
  readonly #preferences?: RemoteModelPreferences;

  constructor(modelRuntime: PiModelRuntime, home?: string) {
    this.#modelRuntime = modelRuntime;
    if (home) {
      this.#preferences = new RemoteModelPreferences(home);
    }
  }

  allows(key: string): boolean {
    return this.#preferences?.models?.has(key) ?? true;
  }

  #available(): PiModel<string>[] {
    return this.#modelRuntime.modelRegistry
      .getAvailable()
      .filter((model) => isChatModel(model) && this.allows(modelKey(model)));
  }

  async writePreferences(params: ConfigBatchWriteParams, signal: AbortSignal) {
    if (!this.#preferences) {
      throw new Error("Remote model preferences unavailable");
    }
    await this.#modelRuntime.refreshModels(signal);
    const available = this.#available();
    return this.#preferences.write(params, (next, provider) => {
      const selected = next.model
        ? this.resolve(next.model)
        : this.#piDefault(available);
      if (
        !selected ||
        !available.some((model) => modelKey(model) === modelKey(selected))
      ) {
        throw new Error("Unknown Pi model or unavailable provider");
      }
      if (provider && provider !== selected.provider) {
        throw new Error("Selected Pi model and provider do not match");
      }
      return {
        effort: next.effort ? clampThinkingLevel(selected, next.effort) : null,
        model: next.model ? modelKey(selected) : null,
      };
    });
  }

  preferredEffort(model: PiModel<string> | undefined) {
    const current = this.#preferences?.current;
    if (
      !model ||
      !current?.effort ||
      (current.model && current.model !== modelKey(model))
    ) {
      return;
    }
    return clampThinkingLevel(model, current.effort);
  }

  #defaultModel(
    models: readonly PiModel<string>[]
  ): PiModel<string> | undefined {
    const key = this.#preferences?.current.model;
    return (
      (key && models.find((model) => modelKey(model) === key)) ||
      this.#piDefault(models)
    );
  }

  #piDefault(models: readonly PiModel<string>[]): PiModel<string> | undefined {
    const provider = this.#modelRuntime.settings.getDefaultProvider();
    const id = this.#modelRuntime.settings.getDefaultModel();
    return (
      models.find((model) => model.provider === provider && model.id === id) ??
      models.at(0)
    );
  }

  providers() {
    const available = this.#available();
    const primary = this.#defaultModel(available);
    if (!primary) {
      throw new Error("No configured Pi provider");
    }
    return {
      canChangeDefault: false,
      data: [...new Set(available.map((m) => m.provider))].map((id) => ({
        baseUrl: null,
        canEdit: false,
        id,
        name: this.#modelRuntime.modelRegistry.getProviderDisplayName(id) ?? id,
        settings:
          id === "openai" || id === OPENAI_CODEX_PROVIDER
            ? { type: "openai" as const }
            : {
                auth: { envKey: null, mode: "externallyConfigured" as const },
                type: "customGateway" as const,
              },
      })),
      defaultProviderId: primary.provider,
    };
  }
  async list(
    params: ModelListParams,
    signal?: AbortSignal
  ): Promise<ModelListResponse> {
    await this.#modelRuntime.refreshModels(signal);
    const offset = params.cursor ? cursorSchema.parse(params.cursor) : 0;
    const pageSize = Math.min(
      Math.max(params.limit ?? DEFAULT_PAGE_SIZE, 1),
      MAX_PAGE_SIZE
    );
    const models = this.#available();
    const defaultModel = this.#defaultModel(models);
    const defaultKey = defaultModel ? modelKey(defaultModel) : undefined;
    const page = models.slice(offset, offset + pageSize);
    const nextOffset = offset + page.length;
    return {
      data: page.map((model) =>
        toCodexModel(
          model,
          this.#modelRuntime.modelRegistry.getProviderDisplayName(
            model.provider
          ),
          defaultKey,
          this.#preferences?.models
        )
      ),
      nextCursor:
        nextOffset < models.length ? `${CURSOR_PREFIX}${nextOffset}` : null,
    };
  }

  resolve(key?: string | null): PiModel<string> | undefined {
    if (!key) {
      return this.#defaultModel(this.#available());
    }
    // Some Remote clients send the decoded upstream ID on a new thread.
    // Only resolve exact, unambiguous IDs from the host's explicit allowlist.
    if (!this.allows(key)) {
      const matching = this.#available().filter(
        (model) => model.id === key || `${model.provider}/${model.id}` === key
      );
      return matching.length === 1 ? matching[0] : undefined;
    }
    const identity = decodeModelKey(key);
    const model = identity
      ? this.#modelRuntime.modelRuntime.getModel(
          identity.provider,
          identity.modelId
        )
      : undefined;
    return model && isChatModel(model) ? model : undefined;
  }

  static key(model: PiModel<string>): string {
    return modelKey(model);
  }
}
