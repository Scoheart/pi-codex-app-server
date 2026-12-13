import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { AppServerConfig } from "../src/config/app-server-config.js";
import { appServerLogger } from "../src/logging/app-server-logger.js";
import { JsonRpcConnection } from "../src/protocol/json-rpc-connection.js";
import type { AppServer } from "../src/server/app-server.js";
import { createAppServer } from "../src/server/create-app-server.js";
import type { MessageTransport } from "../src/transports/message-transport.js";

const CONFIGURED_PROVIDER = "000-configured-test-provider";
const UNCONFIGURED_PROVIDER = "001-unconfigured-test-provider";
const temporaryDirectories: string[] = [];
const modelListResponseSchema = z.object({
  id: z.number().int().min(2).max(4),
  result: z.object({
    data: z.array(
      z.object({ displayName: z.string(), id: z.string() }).passthrough()
    ),
  }),
});

const modelConfiguration = {
  providers: {
    [CONFIGURED_PROVIDER]: {
      api: "openai-completions",
      baseUrl: "https://configured.example.invalid/v1",
      models: [{ id: "configured-model" }],
      name: "Configured Test Provider",
    },
    [UNCONFIGURED_PROVIDER]: {
      api: "openai-completions",
      baseUrl: "https://unconfigured.example.invalid/v1",
      models: [{ id: "unconfigured-model" }],
    },
  },
};

const oneModelListExchange =
  async function* oneModelListExchange(): AsyncIterable<string> {
    yield '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"model-list-test","title":null,"version":"1"},"capabilities":null}}';
    yield '{"method":"initialized"}';
    yield '{"id":2,"method":"model/list","params":{"limit":500}}';
    yield '{"id":3,"method":"model/list","params":{"cursor":"pi-models:500","limit":500}}';
    yield '{"id":4,"method":"model/list","params":{"cursor":"pi-models:1000","limit":500}}';
  };

const createTestConfig = async (): Promise<AppServerConfig> => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-codex-models-"));
  temporaryDirectories.push(directory);
  const piAgentDir = path.join(directory, "agent");
  const appServerHome = path.join(directory, "app-server");
  await Promise.all([
    mkdir(piAgentDir, { recursive: true }),
    mkdir(appServerHome, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      path.join(piAgentDir, "auth.json"),
      JSON.stringify({
        [CONFIGURED_PROVIDER]: { key: "test-key", type: "api_key" },
      })
    ),
    writeFile(
      path.join(piAgentDir, "models.json"),
      JSON.stringify(modelConfiguration)
    ),
  ]);
  return {
    autoStart: true,
    hostName: "model-list-test",
    listenUrl: new URL("ws://127.0.0.1:0"),
    paths: {
      database: path.join(appServerHome, "state.sqlite"),
      endpoint: path.join(appServerHome, "endpoint.json"),
      home: appServerHome,
      logs: path.join(appServerHome, "logs"),
    },
    piAgentDir,
    remoteControl: {
      baseUrl: new URL("http://127.0.0.1:3000/backend-api/"),
      enabled: false,
    },
  };
};

const requestModels = async (
  appServer: AppServer,
  clientId: string
): Promise<
  readonly { readonly displayName: string; readonly id: string }[]
> => {
  const sent: string[] = [];
  const transport: MessageTransport = {
    close: () => {},
    read: oneModelListExchange,
    send: (message) => {
      sent.push(message);
      return Promise.resolve();
    },
  };
  const connection = new JsonRpcConnection({
    clientId,
    logger: appServerLogger,
    transport,
  });
  appServer.register(connection);
  await connection.run();
  return sent
    .map((message) => modelListResponseSchema.safeParse(JSON.parse(message)))
    .filter((result) => result.success)
    .flatMap(({ data }) => data.result.data);
};

const editPreference = (keyPath: string, value: string | null) => ({
  keyPath,
  mergeStrategy: "replace",
  value,
});

const settingsExchange = async (
  server: AppServer,
  requests: readonly { method: string; params: object }[]
) => {
  const messages = new Map<number, unknown>();
  const connection = new JsonRpcConnection({
    clientId: "mobile-picker",
    logger: appServerLogger,
    transport: {
      close: () => {},
      async *read() {
        yield '{"id":0,"method":"initialize","params":{"clientInfo":{"name":"picker","version":"1"}}}';
        yield '{"method":"initialized"}';
        for (const [index, request] of requests.entries()) {
          yield JSON.stringify({ id: index + 1, ...request });
        }
      },
      send(message) {
        const parsed = z
          .object({ id: z.number() })
          .passthrough()
          .safeParse(JSON.parse(message));
        if (parsed.success) {
          messages.set(parsed.data.id, parsed.data);
        }
        return Promise.resolve();
      },
    },
  });
  server.register(connection);
  await connection.run();
  return requests.map((_, index) => messages.get(index + 1));
};

const requestModelIds = async (
  appServer: AppServer,
  clientId: string
): Promise<string[]> => {
  const models = await requestModels(appServer, clientId);
  return models.map(({ id }) => id);
};

describe("model/list", () => {
  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { force: true, recursive: true }))
    );
  });

  it("keeps provider labels for other providers and omits the Codex prefix", async () => {
    const original = ModelRuntime.prototype.getAvailableSnapshot;
    const snapshot = vi
      .spyOn(ModelRuntime.prototype, "getAvailableSnapshot")
      .mockImplementation(function available(this: ModelRuntime) {
        const models = [...original.call(this)];
        const base = models.find(
          (model) => model.provider === CONFIGURED_PROVIDER
        );
        if (!base) {
          throw new Error("Missing synthetic configured model");
        }
        return [
          ...models,
          {
            ...base,
            id: "codex-display-test",
            name: "GPT Display Test",
            provider: "openai-codex",
          },
        ];
      });
    const appServer = await createAppServer(await createTestConfig());
    let models: readonly {
      readonly displayName: string;
      readonly id: string;
    }[];
    try {
      models = await requestModels(appServer, "model-display-name-test");
    } finally {
      appServer.close();
      snapshot.mockRestore();
    }
    expect(models).toContainEqual(
      expect.objectContaining({
        displayName: "[Configured Test Provider] configured-model",
        id: `${CONFIGURED_PROVIDER}/configured-model`,
      })
    );
    expect(models).toContainEqual(
      expect.objectContaining({
        displayName: "GPT Display Test",
        id: "openai-codex/codex-display-test",
      })
    );
  });

  it("limits the mobile picker to the host catalog and changes only labels and selection", async () => {
    const config = await createTestConfig();
    const provider = modelConfiguration.providers[CONFIGURED_PROVIDER];
    await writeFile(
      path.join(config.piAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          [CONFIGURED_PROVIDER]: {
            ...provider,
            models: [
              ...provider.models,
              {
                id: "nested/example",
                name: "Long example name",
                reasoning: true,
              },
            ],
          },
        },
      })
    );
    const id = `${CONFIGURED_PROVIDER}/nested%2Fexample`;
    const read = async () => {
      const server = await createAppServer(config);
      try {
        return await requestModels(server, "mobile-model-labels");
      } finally {
        server.close();
      }
    };
    const original = await read();
    expect(original.map((model) => model.id)).toContain(id);
    await writeFile(
      path.join(config.paths.home, "remote-models.json"),
      JSON.stringify({ [id]: "Short", "missing/model": "Unused" })
    );
    await expect(read()).resolves.toStrictEqual(
      original
        .filter((model) => model.id === id)
        .map((model) => ({ ...model, displayName: "Short", isDefault: true }))
    );
    const server = await createAppServer(config);
    vi.stubEnv("PI_CODING_AGENT_DIR", config.piAgentDir);
    const hidden = `${CONFIGURED_PROVIDER}/configured-model`;
    try {
      const responses = await settingsExchange(server, [
        {
          method: "config/value/write",
          params: editPreference("model", hidden),
        },
        { method: "thread/start", params: { ephemeral: true, model: hidden } },
        { method: "config/read", params: {} },
        { method: "modelProvider/list", params: {} },
        {
          method: "thread/start",
          params: {
            ephemeral: true,
            historyMode: "paginated",
            model: "nested/example",
          },
        },
      ]);
      expect(responses).toMatchObject([
        { error: { message: expect.stringContaining("Unknown Pi model") } },
        { error: { message: expect.stringContaining("Unknown Pi model") } },
        { result: { config: { model: id } } },
        {
          result: {
            data: [{ canEdit: false, id: CONFIGURED_PROVIDER }],
            defaultProviderId: CONFIGURED_PROVIDER,
          },
        },
        { result: { model: id, thread: { historyMode: "paginated" } } },
      ]);
    } finally {
      server.close();
    }
  });

  it("returns the selected model on read and resume before the first prompt", async () => {
    const config = await createTestConfig();
    vi.stubEnv("PI_CODING_AGENT_DIR", config.piAgentDir);
    const provider = modelConfiguration.providers[CONFIGURED_PROVIDER];
    await writeFile(
      path.join(config.piAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          [CONFIGURED_PROVIDER]: {
            ...provider,
            models: [...provider.models, { id: "other", reasoning: true }],
          },
        },
      })
    );
    const server = await createAppServer(config);
    try {
      const [started] = await settingsExchange(server, [
        {
          method: "thread/start",
          params: {
            cwd: config.piAgentDir,
            ephemeral: true,
            model: `${CONFIGURED_PROVIDER}/configured-model`,
          },
        },
      ]);
      const {
        result: {
          thread: { id: threadId },
        },
      } = z
        .object({
          result: z.object({ thread: z.object({ id: z.string() }) }),
        })
        .parse(started);
      const model = `${CONFIGURED_PROVIDER}/other`;
      const selected = {
        model,
        modelProvider: CONFIGURED_PROVIDER,
        reasoningEffort: "high",
      };
      const replies = await settingsExchange(server, [
        {
          method: "thread/settings/update",
          params: { effort: "high", model, threadId },
        },
        { method: "thread/read", params: { threadId } },
        { method: "thread/resume", params: { threadId } },
      ]);
      expect(replies).toMatchObject([
        { result: {} },
        { result: { thread: selected } },
        { result: { ...selected, thread: selected } },
      ]);
    } finally {
      server.close();
      vi.unstubAllEnvs();
    }
  });

  it("returns only models from providers available to Pi", async () => {
    const appServer = await createAppServer(await createTestConfig());
    let modelIds: string[];
    try {
      modelIds = await requestModelIds(appServer, "model-list-test");
    } finally {
      appServer.close();
    }
    expect(modelIds).toContain(`${CONFIGURED_PROVIDER}/configured-model`);
    expect(modelIds).not.toContain(
      `${UNCONFIGURED_PROVIDER}/unconfigured-model`
    );
  });

  it("uses Pi settings for the default model", async () => {
    const config = await createTestConfig();
    await writeFile(
      path.join(config.piAgentDir, "settings.json"),
      JSON.stringify({
        defaultModel: "configured-model",
        defaultProvider: CONFIGURED_PROVIDER,
      })
    );
    const appServer = await createAppServer(config);
    try {
      const models = await requestModels(appServer, "default-model-test");
      expect(models).toContainEqual(
        expect.objectContaining({
          id: `${CONFIGURED_PROVIDER}/configured-model`,
          isDefault: true,
        })
      );
    } finally {
      appServer.close();
    }
  });

  it("saves the remote picker across reconnection and daemon restart without changing the Pi CLI", async () => {
    const config = await createTestConfig();
    vi.stubEnv("PI_CODING_AGENT_DIR", config.piAgentDir);
    const settingsFile = path.join(config.piAgentDir, "settings.json");
    const settings = JSON.stringify({
      defaultModel: "configured-model",
      defaultProvider: CONFIGURED_PROVIDER,
    });
    await writeFile(settingsFile, settings);
    const original = modelConfiguration.providers[CONFIGURED_PROVIDER];
    await writeFile(
      path.join(config.piAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          [CONFIGURED_PROVIDER]: {
            ...original,
            models: [
              ...original.models,
              { id: "native/second", reasoning: true },
            ],
          },
        },
      })
    );
    const selected = `${CONFIGURED_PROVIDER}/native%2Fsecond`;
    const read = { method: "config/read", params: {} };
    const change = {
      method: "config/batchWrite",
      params: {
        edits: [
          editPreference("model", selected),
          editPreference("model_reasoning_effort", "high"),
          editPreference("service_tier", null),
        ],
        reloadUserConfig: true,
      },
    };
    let server = await createAppServer(config);
    try {
      const [response, after] = await settingsExchange(server, [change, read]);
      expect(response).toMatchObject({
        result: {
          filePath: expect.any(String),
          overriddenMetadata: null,
          status: "ok",
          version: expect.any(String),
        },
      });
      expect(after).toMatchObject({
        result: {
          config: {
            model: selected,
            model_provider: CONFIGURED_PROVIDER,
            model_reasoning_effort: "high",
          },
        },
      });
      await expect(
        requestModels(server, "reconnected")
      ).resolves.toContainEqual(
        expect.objectContaining({ id: selected, isDefault: true })
      );
      server.close();
      server = await createAppServer(config);
      const [restored, started, switched] = await settingsExchange(server, [
        read,
        {
          method: "thread/start",
          params: { cwd: config.piAgentDir, ephemeral: true },
        },
        {
          method: "config/value/write",
          params: editPreference(
            "model",
            `${CONFIGURED_PROVIDER}/configured-model`
          ),
        },
      ]);
      expect([restored, started, switched]).toMatchObject([
        { result: { config: { model: selected } } },
        { result: { model: selected, reasoningEffort: "high" } },
        { result: { status: "ok" } },
      ]);
      await expect(readFile(settingsFile, "utf-8")).resolves.toBe(settings);
    } finally {
      server.close();
      vi.unstubAllEnvs();
    }
  });

  it("rejects unsupported edits, paths and stale writes without changing any model preference", async () => {
    const config = await createTestConfig();
    const server = await createAppServer(config);
    const model = `${CONFIGURED_PROVIDER}/configured-model`;
    const edit = { keyPath: "model", mergeStrategy: "upsert", value: model };
    const write = (params: {
      edits?: (typeof edit)[];
      filePath?: string;
      expectedVersion?: string;
    }) => ({
      method: "config/batchWrite",
      params: { edits: [edit], ...params },
    });
    try {
      const [invalid, wrongPath, unavailable, stale, valid] =
        await settingsExchange(server, [
          write({
            edits: [
              edit,
              { ...edit, keyPath: "approval_policy", value: "never" },
            ],
          }),
          write({ filePath: path.join(config.piAgentDir, "settings.json") }),
          write({ edits: [{ ...edit, value: "unavailable/missing" }] }),
          write({ expectedVersion: "stale" }),
          write({}),
        ]);
      for (const result of [invalid, wrongPath, unavailable, stale]) {
        expect(result).toHaveProperty("error");
      }
      expect(valid).toMatchObject({ result: { status: "ok" } });
    } finally {
      server.close();
    }
  });

  it("excludes image catalogs from chat model listing", async () => {
    const original = ModelRuntime.prototype.getAvailableSnapshot;
    const image = {
      api: "openrouter-images",
      id: "image-generator",
      input: ["text"],
      name: "Image Generator",
      provider: CONFIGURED_PROVIDER,
      type: "image",
    };
    vi.spyOn(ModelRuntime.prototype, "getAvailableSnapshot").mockImplementation(
      function snapshot(this: ModelRuntime) {
        const models = [...original.call(this)];
        return Object.assign(models, { [models.length]: image });
      }
    );
    const appServer = await createAppServer(await createTestConfig());
    try {
      const models = await requestModels(appServer, "image-catalog-test");
      expect(models).toContainEqual(
        expect.objectContaining({
          id: `${CONFIGURED_PROVIDER}/configured-model`,
        })
      );
      expect(models.map(({ id }) => id)).not.toContain(
        `${CONFIGURED_PROVIDER}/image-generator`
      );
    } finally {
      appServer.close();
      vi.restoreAllMocks();
    }
  });

  it("reloads provider additions and removals without restarting", async () => {
    const config = await createTestConfig();
    const appServer = await createAppServer(config);
    try {
      const before = await requestModelIds(appServer, "before-auth-change");
      expect(before).toContain(`${CONFIGURED_PROVIDER}/configured-model`);
      expect(before).not.toContain(
        `${UNCONFIGURED_PROVIDER}/unconfigured-model`
      );

      await writeFile(
        path.join(config.piAgentDir, "auth.json"),
        JSON.stringify({
          [UNCONFIGURED_PROVIDER]: { key: "test-key", type: "api_key" },
        })
      );

      const after = await requestModelIds(appServer, "after-auth-change");
      expect(after).not.toContain(`${CONFIGURED_PROVIDER}/configured-model`);
      expect(after).toContain(`${UNCONFIGURED_PROVIDER}/unconfigured-model`);
    } finally {
      appServer.close();
    }
  });
});
