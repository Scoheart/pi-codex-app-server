import { existsSync } from "node:fs";
import { platform } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { InitializeParams } from "../../vendor/openai-codex-app-server-protocol/typescript/InitializeParams.js";
import type { InitializeResponse } from "../../vendor/openai-codex-app-server-protocol/typescript/InitializeResponse.js";
import type { GetAccountResponse } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/GetAccountResponse.js";
import type { ModelProviderCapabilitiesReadResponse } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ModelProviderCapabilitiesReadResponse.js";
import type { RemoteControlConnectionStatus } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/RemoteControlConnectionStatus.js";
import type { ReviewTarget } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ReviewTarget.js";
import type { Thread } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Thread.js";
import type { ThreadResumeParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadResumeParams.js";
import type { ThreadStartParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadStartResponse.js";
import type { TurnInterruptParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/TurnInterruptParams.js";
import type { TurnStartParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/TurnStartParams.js";
import { codexAppServerUserAgent } from "../codex-app-server-identity.js";
import type { AppServerConfig } from "../config/app-server-config.js";
import { workspaceCwd } from "../config/workspace-cwd.js";
import { appServerLogger } from "../logging/app-server-logger.js";
import { selectForkEntries } from "../pi/fork-entries.js";
import { paginateHistory } from "../pi/history-pagination.js";
import type { PiLiveSessionManager } from "../pi/live-session-manager.js";
import { PiModelCatalog } from "../pi/model-catalog.js";
import type { PiModelRuntime } from "../pi/pi-model-runtime.js";
import { patchRemoteMetadata } from "../pi/remote-metadata.js";
import type { PiSessionRepository } from "../pi/session-repository.js";
import { listPiSkills } from "../pi/skill-catalog.js";
import type { PiThreadCatalog } from "../pi/thread-catalog.js";
import { occurrences, timeline } from "../pi/thread-discovery.js";
import { metadataPage, readSavedItems } from "../pi/thread-facts.js";
import {
  pageThreadTurns,
  resumeThreadHistory,
} from "../pi/thread-history-view.js";
import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";
import { getOrCreateInstallationId } from "../remote/enrollment.js";
import type { MetadataDatabase } from "../storage/metadata-database.js";
import { registerBoundaries } from "./capability-boundaries.js";
import { diffToRemote } from "./git-diff.js";
import { registerHostOperations } from "./host-operations.js";
import { registerNeutralCompatibilityResponses } from "./neutral-compatibility-responses.js";
import { registerAttachments } from "./thread-attachments.js";
import { ThreadQueue } from "./thread-queue.js";
import {
  localReadState,
  updateReadState,
  forgetReadState,
} from "./thread-read-state.js";
import { registerThreadSearch } from "./thread-search.js";

const readModelProviderCapabilities =
  (): ModelProviderCapabilitiesReadResponse => ({
    imageGeneration: false,
    webSearch: false,
  });

const platformOs = (): string => {
  const current = platform();
  if (current === "darwin") {
    return "macos";
  }
  if (current === "win32") {
    return "windows";
  }
  return current;
};

const publicationDetails = (thread: Thread): string => {
  const {
    name: _name,
    preview: _preview,
    recencyAt: _recencyAt,
    updatedAt: _updatedAt,
    ...details
  } = thread;
  return JSON.stringify(details);
};

const reviewPrompt = (target: ReviewTarget): string => {
  const preface =
    "Review only; do not change any files. Report actionable findings with file and line references, ordered by severity. ";
  switch (target.type) {
    case "custom": {
      return preface + target.instructions;
    }
    case "baseBranch": {
      return `${preface}Review changes against the merge base of branch ${JSON.stringify(target.branch)}.`;
    }
    case "commit": {
      return `${preface}Review commit ${JSON.stringify(target.sha)}.`;
    }
    case "uncommittedChanges": {
      return `${preface}Review staged, unstaged and untracked changes.`;
    }
    default: {
      throw new Error("Unknown review target");
    }
  }
};

export class AppServer {
  readonly #queue = new ThreadQueue();
  #relayStatus: RemoteControlConnectionStatus = "disabled";
  #environmentId: string | null = null;
  readonly #clients = new Set<JsonRpcConnection>();
  #remoteStatus() {
    return {
      environmentId: this.#environmentId,
      installationId: getOrCreateInstallationId(this.#database),
      serverName: this.#config.hostName,
      status: this.#relayStatus,
    };
  }
  relayStatus(status: RemoteControlConnectionStatus, id?: string): void {
    if (
      this.#closed ||
      (this.#relayStatus === status && (!id || id === this.#environmentId))
    ) {
      return;
    }
    this.#relayStatus = status;
    if (id) {
      this.#environmentId = id;
    }
    for (const client of this.#clients) {
      client.notify("remoteControl/status/changed", this.#remoteStatus());
    }
  }
  #projectChanged(
    projectId: string,
    changeType: "created" | "updated" | "deleted"
  ): void {
    for (const client of this.#clients) {
      client.notify("project/changed", { changeType, projectId });
    }
  }
  readonly #config: AppServerConfig;
  readonly #database: MetadataDatabase;
  readonly #modelCatalog: PiModelCatalog;
  readonly #liveSessionManager: PiLiveSessionManager;
  readonly #modelRuntime: PiModelRuntime;
  readonly #sessionRepository: PiSessionRepository;
  readonly #threadCatalog: PiThreadCatalog;
  readonly #publicationClients = new Map<
    JsonRpcConnection,
    Map<string, Thread | null>
  >();
  readonly #newThreads = new Map<string, ThreadStartResponse>();
  #publicationTimer?: ReturnType<typeof setInterval>;
  #refreshing = false;
  #refreshRequested = false;
  #closed = false;

  constructor(options: {
    readonly config: AppServerConfig;
    readonly database: MetadataDatabase;
    readonly modelCatalog: PiModelCatalog;
    readonly liveSessionManager: PiLiveSessionManager;
    readonly modelRuntime: PiModelRuntime;
    readonly sessionRepository: PiSessionRepository;
    readonly threadCatalog: PiThreadCatalog;
  }) {
    this.#config = options.config;
    this.#database = options.database;
    this.#modelCatalog = options.modelCatalog;
    this.#liveSessionManager = options.liveSessionManager;
    this.#modelRuntime = options.modelRuntime;
    this.#sessionRepository = options.sessionRepository;
    this.#threadCatalog = options.threadCatalog;
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#publicationTimer);
    this.#publicationClients.clear();
    this.#clients.clear();
    this.#newThreads.clear();
    this.#liveSessionManager.close();
    this.#database.close();
  }

  get database(): MetadataDatabase {
    return this.#database;
  }

  get modelRuntime(): PiModelRuntime {
    return this.#modelRuntime;
  }

  register(connection: JsonRpcConnection): void {
    const resolveCwd = (cwd?: string | null) =>
      workspaceCwd(cwd ?? undefined, process.cwd(), this.#config.workspaceRoot);
    let currentCwd = resolveCwd();
    let extraRoots: string[] = [];
    if (this.#threadCatalog.publication) {
      connection.registerInitialized(async ({ signal }) => {
        this.#trackPublication(connection, signal);
        await this.#refreshPublication();
      });
    }
    connection.registerCompatibilityFallbacks();
    registerBoundaries(connection);
    registerNeutralCompatibilityResponses(connection);
    registerHostOperations(connection);
    registerAttachments(connection, this.#database, this.#threadCatalog);
    connection.registerRequest("skills/list", (params) =>
      listPiSkills(this.#config.piAgentDir, params, currentCwd, extraRoots)
    );
    connection.registerRequest("skills/extraRoots/set", (params) => {
      if (params.extraRoots.some((root) => !path.isAbsolute(root))) {
        throw new Error("Skill roots must be absolute paths");
      }
      extraRoots = [...new Set(params.extraRoots)];
      connection.notify("skills/changed", {});
      return {};
    });
    connection.registerRequest("server/diagnostics", () => ({
      gauges: [
        { name: "clients", value: this.#clients.size },
        {
          name: "loaded_threads",
          value: this.#liveSessionManager.loadedList({}).data.length,
        },
      ],
      process: {
        id: process.pid,
        physicalFootprintBytes: null,
        residentMemoryBytes: process.memoryUsage.rss(),
      },
    }));
    connection.registerRequest("mock/experimentalMethod", (params) => ({
      echoed: params.value ?? null,
    }));
    connection.registerRequest("remoteControl/status/read", () =>
      this.#remoteStatus()
    );
    connection.registerRequest("environment/status", ({ environmentId }) => {
      if (environmentId === "local") {
        return { status: "ready" as const };
      }
      if (environmentId !== this.#environmentId) {
        return { status: "unknown" as const };
      }
      return {
        status:
          this.#relayStatus === "connected"
            ? ("ready" as const)
            : ("disconnected" as const),
      };
    });
    connection.registerRequest("environment/info", ({ environmentId }) => {
      if (environmentId !== "local" && environmentId !== this.#environmentId) {
        throw new Error("Unknown Pi environment");
      }
      const shell = process.env.SHELL ?? process.env.ComSpec ?? "/bin/sh";
      return {
        cwd: pathToFileURL(currentCwd).href,
        shell: { name: path.basename(shell), path: shell },
      };
    });
    connection.registerRequest("gitDiffToRemote", ({ cwd }, context) =>
      diffToRemote(resolveCwd(cwd), context.signal)
    );
    const { sections } = this.#threadCatalog;
    connection.registerRequest("threadSection/list", (params) =>
      sections.list(params)
    );
    connection.registerRequest("threadSection/create", (params) =>
      sections.create(params)
    );
    connection.registerRequest("threadSection/update", (params) =>
      sections.update(params)
    );
    connection.registerRequest("threadSection/delete", (params) =>
      sections.delete(params.sectionId)
    );
    connection.registerRequest("thread/section/move", async (params) => {
      await this.#sessionRepository.list();
      return sections.move(params);
    });

    const { projects } = this.#sessionRepository;
    connection.registerRequest("project/list", async (params) => {
      await this.#sessionRepository.list();
      return projects.list(params);
    });
    connection.registerRequest("project/read", (params) =>
      projects.read(params.projectId)
    );
    connection.registerRequest("project/create", (params) => {
      const result = projects.create(params);
      this.#projectChanged(result.project.id, "created");
      return result;
    });
    connection.registerRequest("project/import", async (params) => {
      await this.#sessionRepository.list();
      const result = projects.import(params);
      this.#projectChanged(result.project.id, "created");
      return result;
    });
    connection.registerRequest("project/update", (params) => {
      const result = projects.update(params);
      this.#projectChanged(params.projectId, "updated");
      return result;
    });
    connection.registerRequest("project/delete", (params) => {
      const result = projects.delete(params.projectId);
      this.#projectChanged(params.projectId, "deleted");
      return result;
    });
    connection.registerRequest("project/move", (params) => {
      const result = projects.move(params);
      this.#projectChanged(params.projectId, "updated");
      return result;
    });
    connection.registerRequest("thread/metadata/update", async (params) => {
      await this.#sessionRepository.list();
      if (!(await this.#threadCatalog.read(params.threadId))) {
        throw new Error("Thread not published");
      }
      const writeMetadata = patchRemoteMetadata(this.#database, params);
      if (params.projectId !== undefined && params.projectId !== null) {
        projects.assign(params.threadId, params.projectId || null);
        connection.notify("thread/project/updated", {
          projectId: params.projectId || null,
          threadId: params.threadId,
        });
      }
      writeMetadata();
      const thread = await this.#threadCatalog.read(params.threadId);
      if (!thread) {
        throw new Error(`Thread not found: ${params.threadId}`);
      }
      return { thread };
    });

    const initialize = (
      _params: InitializeParams,
      context: { signal: AbortSignal }
    ): InitializeResponse => {
      this.#trackPublication(connection, context.signal);
      this.#clients.add(connection);
      context.signal.addEventListener(
        "abort",
        () => this.#clients.delete(connection),
        { once: true }
      );
      const response: InitializeResponse = {
        codexHome: this.#config.paths.home,
        platformFamily: platform() === "win32" ? "windows" : "unix",
        platformOs: platformOs(),
        userAgent: codexAppServerUserAgent(),
      };
      return response;
    };
    connection.registerRequest("initialize", initialize);

    const listModels = (
      params: Parameters<PiModelCatalog["list"]>[0],
      context: { readonly signal: AbortSignal }
    ) => this.#modelCatalog.list(params, context.signal);
    connection.registerRequest("modelProvider/list", () =>
      this.#modelCatalog.providers()
    );
    connection.registerRequest("model/list", listModels);
    connection.registerRequest("config/batchWrite", (params, context) =>
      this.#modelCatalog.writePreferences(params, context.signal)
    );
    connection.registerRequest("config/value/write", (params, context) => {
      const { filePath, expectedVersion, ...edit } = params;
      return this.#modelCatalog.writePreferences(
        { edits: [edit], expectedVersion, filePath },
        context.signal
      );
    });
    connection.registerRequest("config/read", () => {
      const model = this.#modelCatalog.resolve();
      return {
        config: {
          analytics: null,
          approval_policy: "never" as const,
          approvals_reviewer: "user" as const,
          apps: null,
          browser_use: null,
          compact_prompt: null,
          computer_use: null,
          desktop: null,
          developer_instructions: null,
          forced_chatgpt_workspace_id: null,
          forced_login_method: null,
          instructions: null,
          model: model ? PiModelCatalog.key(model) : null,
          model_auto_compact_token_limit: null,
          model_auto_compact_token_limit_scope: null,
          model_context_window: model?.contextWindow ?? null,
          model_provider: model?.provider ?? null,
          model_reasoning_effort:
            this.#modelCatalog.preferredEffort(model) ?? null,
          model_reasoning_summary: null,
          model_verbosity: null,
          review_model: null,
          sandbox_mode: "danger-full-access" as const,
          sandbox_workspace_write: null,
          service_tier: null,
          tools: null,
          web_search: null,
        },
        layers: null,
        origins: {},
      };
    });

    connection.registerRequest(
      "modelProvider/capabilities/read",
      readModelProviderCapabilities
    );

    const readAccount = (): GetAccountResponse => ({
      account: this.#modelRuntime.hasOpenAiAuthentication()
        ? {
            email: null,
            planType: "unknown",
            type: "chatgpt",
            workspaceName: null,
          }
        : null,
      requiresOpenaiAuth: false,
      userId: null,
      workspaceRouting: null,
    });
    connection.registerRequest("account/read", readAccount);
    connection.registerRequest("getAuthStatus", (params, context) =>
      this.#modelRuntime.readAuthStatus(params, context.signal)
    );

    const logout = async (
      _params: undefined,
      context: { readonly signal: AbortSignal }
    ): Promise<Record<string, never>> => {
      await this.#modelRuntime.logoutOpenAi(context.signal);
      return {};
    };
    connection.registerRequest("account/logout", logout);

    const listThreads = async (
      params: Parameters<PiThreadCatalog["list"]>[0]
    ) => {
      const result = await this.#threadCatalog.list(params);
      return {
        ...result,
        data: result.data.map((thread) =>
          this.#liveSessionManager.withRuntimeStatus(thread)
        ),
        readStates: Object.fromEntries(
          result.data.flatMap((t) => {
            const state = localReadState(this.#database, t.id);
            return state ? [[t.id, state]] : [];
          })
        ),
      };
    };
    connection.registerRequest("thread/list", listThreads);
    registerThreadSearch(connection, this.#threadCatalog, (thread) =>
      this.#liveSessionManager.withRuntimeStatus(thread)
    );
    connection.registerRequest("getConversationSummary", async (params) => {
      const id =
        "conversationId" in params
          ? params.conversationId
          : await this.#threadCatalog.publishedId(
              path.resolve(params.rolloutPath)
            );
      const thread = id ? await this.#threadCatalog.read(id) : undefined;
      if (!thread?.path) {
        throw new Error("Conversation not published");
      }
      const { branch, originUrl, sha } = thread.gitInfo ?? {
        branch: null,
        originUrl: null,
        sha: null,
      };
      return {
        summary: {
          cliVersion: thread.cliVersion,
          conversationId: thread.id,
          cwd: thread.cwd,
          gitInfo: thread.gitInfo
            ? { branch, origin_url: originUrl, sha }
            : null,
          modelProvider: thread.modelProvider,
          path: thread.path,
          preview: thread.preview,
          source: { custom: "pi" },
          timestamp: new Date(thread.createdAt * 1000).toISOString(),
          updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
        },
      };
    });

    const readThread = async (
      params: {
        readonly includeTurns?: boolean;
        readonly threadId: string;
      },
      context: { signal: AbortSignal }
    ) => {
      const pending = await this.#unpersistedThread(params.threadId);
      const stored = pending
        ? undefined
        : await this.#threadCatalog.read(params.threadId, params.includeTurns);
      const thread = stored ?? pending?.thread;
      if (!thread) {
        throw new Error(`Thread not found: ${params.threadId}`);
      }
      if (params.includeTurns) {
        this.#liveSessionManager.rebindConnection(params.threadId, connection);
        await this.#liveSessionManager.attachOwner(params.threadId);
        this.#threadCatalog.publication?.retain(
          params.threadId,
          context.signal
        );
      }
      return {
        readState: pending ? null : localReadState(this.#database, thread.id),
        thread: params.includeTurns
          ? this.#liveSessionManager.withActiveTurn(thread)
          : this.#liveSessionManager.withRuntimeStatus({
              ...thread,
              turns: [],
            }),
      };
    };
    connection.registerRequest("thread/read", readThread);
    connection.registerRequest(
      "thread/readState/update",
      async (params, context) => {
        const { threadId, expectedRevision, operation } = params;
        const current = await readThread({ threadId }, context);
        if (!current.readState) {
          throw new Error("Read state unavailable");
        }
        const readState = updateReadState(
          this.#database,
          threadId,
          expectedRevision,
          operation.type === "unread"
        );
        for (const peer of this.#clients) {
          peer.notify("thread/readState/changed", { readState, threadId });
        }
        return { readState };
      }
    );
    // Track only this connection's external prompts. There is no Codex timeout
    // budget in Pi, so never claim that one was paused.
    const elicitations = new Map<string, number>();
    const adjustElicitation = async (threadId: string, delta: number) => {
      await readThread({ threadId }, connection);
      const count = Math.max(0, (elicitations.get(threadId) ?? 0) + delta);
      if (count) {
        elicitations.set(threadId, count);
      } else {
        elicitations.delete(threadId);
      }
      return { count, paused: false };
    };
    connection.registerRequest("thread/increment_elicitation", ({ threadId }) =>
      adjustElicitation(threadId, 1)
    );
    connection.registerRequest("thread/decrement_elicitation", ({ threadId }) =>
      adjustElicitation(threadId, -1)
    );
    connection.registerRequest(
      "experimentalFeature/enablement/set",
      ({ enablement }) => {
        if (Object.values(enablement).some(Boolean)) {
          throw new Error("No Codex experimental features available on Pi");
        }
        return { enablement };
      }
    );
    connection.registerRequest("thread/revert", async (params, context) => {
      await readThread({ threadId: params.threadId }, context);
      await this.#liveSessionManager.revert(
        params.threadId,
        params.beforeTurnId
      );
      const { thread } = await readThread(
        { includeTurns: true, threadId: params.threadId },
        context
      );
      connection.notify("thread/reverted", { threadId: params.threadId });
      return { itemsBackwardsCursor: null, thread, turnsBackwardsCursor: null };
    });
    connection.registerRequest(
      "thread/goal/get",
      async ({ threadId }, context) => {
        await readThread({ threadId }, context);
        return { goal: await this.#liveSessionManager.currentGoal(threadId) };
      }
    );
    connection.registerRequest("thread/goal/set", async (params, context) => {
      await readThread({ threadId: params.threadId }, context);
      const goal = await this.#liveSessionManager.changeGoal(
        params,
        false,
        connection
      );
      if (!goal) {
        throw new Error("Pi did not set the goal");
      }
      return { goal };
    });
    connection.registerRequest("thread/goal/clear", async (params, context) => {
      await readThread({ threadId: params.threadId }, context);
      const goal = await this.#liveSessionManager.currentGoal(params.threadId);
      if (goal) {
        await this.#liveSessionManager.changeGoal(params, true, connection);
      }
      return { cleared: !!goal };
    });
    connection.registerRequest(
      "thread/shellCommand",
      async (params, context) => {
        await readThread({ threadId: params.threadId }, context);
        await this.#liveSessionManager.shellCommand(params, connection);
        return {};
      }
    );
    connection.registerRequest(
      "turn/settings/update",
      async (params, context) => {
        const { thread } = await readThread(
          { includeTurns: true, threadId: params.threadId },
          context
        );
        const target = thread.turns.find(
          (turn) => turn.id === params.turnId && turn.status === "inProgress"
        );
        if (!target) {
          return { status: "targetUnavailable" as const };
        }
        // Remote sends the same optional summary hint here and on thread/settings/update.
        // It does not change the model or the effort of an in-flight Pi request.
        if (
          (params.model && params.model !== thread.model) ||
          (params.effort && params.effort !== thread.reasoningEffort) ||
          params.serviceTier ||
          (params.approvalsReviewer && params.approvalsReviewer !== "user")
        ) {
          throw new Error(
            "Pi freezes running turn settings. Use thread/settings/update for the next turn."
          );
        }
        return { status: "applied" as const };
      }
    );
    connection.registerRequest(
      "thread/timeline/list",
      async (params, context) => {
        const { thread } = await readThread(
          { includeTurns: true, threadId: params.threadId },
          context
        );
        return timeline(thread, params);
      }
    );
    connection.registerRequest(
      "thread/searchOccurrences",
      async (params, context) => {
        const { thread } = await readThread(
          { includeTurns: true, threadId: params.threadId },
          context
        );
        return occurrences(thread, params);
      }
    );
    connection.registerRequest("thread/turns/list", async (params, context) => {
      const { thread } = await readThread(
        { includeTurns: true, threadId: params.threadId },
        context
      );
      return pageThreadTurns(thread, params);
    });
    connection.registerRequest(
      "thread/metadata/list",
      async (params, context) => {
        const { thread } = await readThread(
          { includeTurns: true, threadId: params.threadId },
          context
        );
        return metadataPage(thread.turns, params);
      }
    );
    connection.registerRequest("thread/items/read", async (params, context) => {
      const { thread } = await readThread(
        { includeTurns: true, threadId: params.threadId },
        context
      );
      return readSavedItems(thread, params.turnId, params.itemIds);
    });
    connection.registerRequest("thread/items/list", async (params, context) => {
      const { thread } = await readThread(
        { includeTurns: true, threadId: params.threadId },
        context
      );
      if (
        params.turnId &&
        !thread.turns.some((turn) => turn.id === params.turnId)
      ) {
        throw new Error(`Turn not found: ${params.turnId}`);
      }
      const entries = thread.turns
        .filter((turn) => !params.turnId || turn.id === params.turnId)
        .flatMap((turn) =>
          turn.items.map((item) => {
            const entry = {
              completedAtMs: item.completedAtMs ?? null,
              item,
              startedAtMs: item.startedAtMs ?? null,
              turnId: turn.id,
            };
            if (
              params.turnId &&
              params.deferOutput?.commandExecution &&
              item.type === "commandExecution" &&
              item.status === "completed" &&
              item.aggregatedOutput
            ) {
              return {
                ...entry,
                item: { ...item, aggregatedOutput: null },
                outputDeferred: true,
              };
            }
            return entry;
          })
        );
      // oxlint-disable anti-slop/no-runtime-typeof -- The official request schema has already validated this string-or-anchor union.
      const anchor =
        typeof params.cursor === "object" && params.cursor !== null
          ? params.cursor
          : undefined;
      if (anchor && !params.turnId) {
        throw new Error("An item anchor requires a nonempty turnId");
      }
      return paginateHistory(entries, {
        anchor: anchor ? `${params.turnId}:${anchor.itemId}` : undefined,
        cursor: typeof params.cursor === "string" ? params.cursor : null,
        direction: params.sortDirection ?? "asc",
        key: (entry) => `${entry.turnId}:${entry.item.id}`,
        limit: params.limit,
        scope: `items:${params.threadId}:${params.turnId ?? "all"}`,
      });
      // oxlint-enable anti-slop/no-runtime-typeof
    });

    const startThread = async (
      params: ThreadStartParams,
      context: { signal: AbortSignal }
    ) => {
      const cwd = resolveCwd(params.cwd);
      await this.#threadCatalog.publication?.assertCanStart(cwd);
      const threadStartResponse = await this.#liveSessionManager.start({
        ...params,
        cwd,
      });
      if (params.historyMode === "paginated") {
        threadStartResponse.thread.historyMode = "paginated";
        if (!threadStartResponse.thread.ephemeral) {
          this.#database.setRemoteState(
            `pi-history-mode:${threadStartResponse.thread.id}`,
            "paginated"
          );
        }
      }
      currentCwd = threadStartResponse.cwd;
      this.#newThreads.set(threadStartResponse.thread.id, threadStartResponse);
      this.#threadCatalog.publication?.retain(
        threadStartResponse.thread.id,
        context.signal
      );
      connection.notify("thread/started", {
        thread: threadStartResponse.thread,
      });
      return threadStartResponse;
    };
    connection.registerRequest("thread/start", startThread);

    const resumeThread = async (
      params: ThreadResumeParams,
      context: { signal: AbortSignal }
    ) => {
      this.#liveSessionManager.rebindConnection(params.threadId, connection);
      await this.#liveSessionManager.attachOwner(params.threadId);
      const pending = await this.#unpersistedThread(params.threadId);
      if (pending) {
        currentCwd = pending.cwd;
        this.#threadCatalog.publication?.retain(
          params.threadId,
          context.signal
        );
        this.#liveSessionManager.rebindConnection(params.threadId, connection);
        return {
          ...pending,
          collaborationMode: null,
          ...resumeThreadHistory(
            this.#liveSessionManager.withActiveTurn(pending.thread),
            params
          ),
        };
      }
      const restored = await this.#sessionRepository.read(params.threadId);
      const sessionManager = restored?.manager;
      const thread =
        restored &&
        (await this.#threadCatalog.read(
          params.threadId,
          !params.excludeTurns || !!params.initialTurnsPage,
          restored
        ));
      if (!(sessionManager && thread)) {
        throw new Error(`Thread not found: ${params.threadId}`);
      }
      this.#threadCatalog.publication?.retain(params.threadId, context.signal);
      this.#liveSessionManager.rebindConnection(params.threadId, connection);
      currentCwd = resolveCwd(sessionManager.getCwd());
      const settings = this.#liveSessionManager.executionSettings(
        params.threadId,
        sessionManager
      );
      if (!settings) {
        throw new Error(`Thread settings not found: ${params.threadId}`);
      }
      return {
        activePermissionProfile: null,
        approvalPolicy: "never" as const,
        approvalsReviewer: "user" as const,
        collaborationMode: null,
        cwd: currentCwd,
        disabledPluginIds: [],
        instructionSources: [],
        model: settings.model,
        modelProvider: settings.modelProvider,
        multiAgentMode: "explicitRequestOnly" as const,
        reasoningEffort: settings.reasoningEffort,
        runtimeWorkspaceRoots: [currentCwd],
        sandbox: { type: "dangerFullAccess" as const },
        serviceTier: null,
        ...resumeThreadHistory(
          this.#liveSessionManager.withActiveTurn(thread),
          params
        ),
      };
    };
    connection.registerRequest("thread/resume", resumeThread);
    connection.registerRequest(
      "thread/settings/update",
      async (params, context) => {
        const { thread } = await readThread(
          { threadId: params.threadId },
          context
        );
        await this.#liveSessionManager.updateSettings(params);
        const settings = await this.#liveSessionManager.activeSettings(
          params.threadId
        );
        if (settings) {
          const { model, modelProvider, reasoningEffort: effort } = settings;
          connection.notify("thread/settings/updated", {
            threadId: params.threadId,
            threadSettings: {
              activePermissionProfile: null,
              approvalPolicy: "never",
              approvalsReviewer: "user",
              collaborationMode: {
                mode: "default",
                settings: {
                  developer_instructions: null,
                  model,
                  reasoning_effort: effort,
                },
              },
              cwd: resolveCwd(thread.cwd),
              disabledPluginIds: [],
              effort,
              environments: null,
              model,
              modelProvider,
              multiAgentMode: "explicitRequestOnly",
              personality: null,
              sandboxPolicy: { type: "dangerFullAccess" },
              serviceTier: null,
              summary: null,
            },
          });
        }
        return {};
      }
    );
    connection.registerRequest(
      "thread/backgroundTerminals/list",
      async (params, context) => {
        await readThread({ threadId: params.threadId }, context);
        // Pi bash calls belong to their live turn; Pi has no detached terminal registry.
        return { data: [], nextCursor: null };
      }
    );

    connection.registerRequest("thread/fork", async (params, context) => {
      const original = await this.#forkSource(params);
      const source = original.manager;
      if (
        !params.beforeTurnId &&
        !params.lastTurnId &&
        this.#liveSessionManager.isWorking(source.getSessionId())
      ) {
        throw new Error("Cannot fork a Pi thread while its turn is running");
      }
      const entries = selectForkEntries(
        source,
        params.lastTurnId,
        params.beforeTurnId
      );
      const cwd = resolveCwd(params.cwd ?? source.getCwd());
      await this.#threadCatalog.publication?.assertCanStart(cwd);
      if (params.model && !this.#modelCatalog.resolve(params.model)) {
        throw new Error(`Unknown Pi model: ${params.model}`);
      }
      if (params.ephemeral) {
        const inherited = this.#liveSessionManager.executionSettings(
          source.getSessionId(),
          source
        )?.model;
        const result = await this.#liveSessionManager.start(
          {
            cwd,
            ephemeral: true,
            model:
              params.model ?? (inherited === "pi/unknown" ? null : inherited),
            threadSource: params.threadSource,
          },
          entries
        );
        result.thread.forkedFromId = source.getSessionId();
        this.#newThreads.set(result.thread.id, result);
        this.#liveSessionManager.rebindConnection(result.thread.id, connection);
        currentCwd = cwd;
        const thread = params.excludeTurns
          ? { ...result.thread, turns: [] }
          : result.thread;
        connection.notify("thread/started", { thread });
        return { ...result, thread };
      }
      const threadId = await this.#sessionRepository.fork(
        source,
        entries,
        cwd,
        undefined,
        original.info.path
      );
      const manager = await this.#sessionRepository.load(threadId);
      if (params.model && manager) {
        const model = this.#modelCatalog.resolve(params.model);
        if (model) {
          manager.appendModelChange(model.provider, model.id);
        }
      }
      const response = await resumeThread({ threadId }, context);
      response.thread.forkedFromId = source.getSessionId();
      if (params.excludeTurns) {
        response.thread.turns = [];
      }
      connection.notify("thread/started", { thread: response.thread });
      return response;
    });

    connection.registerRequest("thread/loaded/list", (params) =>
      this.#liveSessionManager.loadedList(params)
    );

    const setThreadName = async (params: {
      readonly name: string;
      readonly threadId: string;
    }): Promise<Record<string, never>> => {
      this.#liveSessionManager.rebindConnection(params.threadId, connection);
      await this.#liveSessionManager.setName(params.threadId, params.name);
      return {};
    };
    connection.registerRequest("thread/name/set", setThreadName);

    const compactThread = async (params: {
      readonly threadId: string;
    }): Promise<Record<string, never>> => {
      await this.#liveSessionManager.compact(params.threadId);
      return {};
    };
    connection.registerRequest("thread/compact/start", compactThread);

    connection.registerRequest("thread/unsubscribe", (params, context) => {
      const detached = this.#liveSessionManager.detach(
        params.threadId,
        connection
      );
      const released = this.#threadCatalog.publication?.release(
        params.threadId,
        context.signal
      );
      return {
        status: detached || released ? "unsubscribed" : "notSubscribed",
      };
    });

    const startTurn = async (
      params: TurnStartParams,
      context: { signal: AbortSignal }
    ) => {
      if (
        !(await this.#unpersistedThread(params.threadId)) &&
        !(await this.#threadCatalog.read(params.threadId))
      ) {
        throw new Error(`Thread not published: ${params.threadId}`);
      }
      this.#threadCatalog.publication?.retain(params.threadId, context.signal);
      return {
        turn: await this.#liveSessionManager.startTurn(params, connection),
      };
    };
    connection.registerRequest("turn/start", startTurn);
    this.#queue.register(
      connection,
      async (threadId) => {
        await readThread({ threadId }, connection);
      },
      (params) => startTurn(params, connection)
    );
    connection.registerRequest("review/start", async (params, context) => {
      const { thread } = await readThread(
        { threadId: params.threadId },
        context
      );
      const reviewThreadId = thread.id;
      const { turn } = await startTurn(
        {
          input: [
            {
              text: reviewPrompt(params.target),
              text_elements: [],
              type: "text",
            },
          ],
          threadId: reviewThreadId,
        },
        context
      );
      return { reviewThreadId, turn };
    });

    const steerTurn = this.#liveSessionManager.steer.bind(
      this.#liveSessionManager
    );
    connection.registerRequest("turn/steer", steerTurn);

    const interruptTurn = async (params: TurnInterruptParams) => {
      await this.#liveSessionManager.interrupt(params.threadId, params.turnId);
      return {};
    };
    connection.registerRequest("turn/interrupt", interruptTurn);

    const archiveThread = (params: { readonly threadId: string }) => {
      if (!this.#database.setThreadArchived(params.threadId, true)) {
        throw new Error(`Thread not found: ${params.threadId}`);
      }
      connection.notify("thread/archived", { threadId: params.threadId });
      return {};
    };
    connection.registerRequest("thread/archive", archiveThread);

    const unarchiveThread = async (params: { readonly threadId: string }) => {
      if (!this.#database.setThreadArchived(params.threadId, false)) {
        throw new Error(`Thread not found: ${params.threadId}`);
      }
      const thread = await this.#threadCatalog.read(params.threadId);
      if (!thread) {
        throw new Error(`Thread not found after unarchive: ${params.threadId}`);
      }
      connection.notify("thread/unarchived", { threadId: params.threadId });
      return { thread };
    };
    connection.registerRequest("thread/unarchive", unarchiveThread);

    const deleteThread = async (params: {
      readonly threadId: string;
    }): Promise<Record<string, never>> => {
      const release = await this.#liveSessionManager.deletionLease(
        params.threadId
      );
      try {
        if (
          !(await this.#unpersistedThread(params.threadId)) &&
          !(await this.#sessionRepository.delete(params.threadId))
        ) {
          throw new Error(`Thread not found: ${params.threadId}`);
        }
        this.#liveSessionManager.unload(params.threadId);
        this.#newThreads.delete(params.threadId);
        this.#database.deleteRemoteState(`pi-history-mode:${params.threadId}`);
        this.#queue.forget(params.threadId);
        forgetReadState(this.#database, params.threadId);
        connection.notify("thread/deleted", { threadId: params.threadId });
        return {};
      } finally {
        await release();
      }
    };
    connection.registerRequest("thread/delete", deleteThread);
  }

  async #forkSource(params: { threadId: string; path?: string | null }) {
    const requestedId = params.path
      ? await this.#threadCatalog.publishedId(path.resolve(params.path))
      : params.threadId;
    if (!requestedId || !(await this.#threadCatalog.read(requestedId, true))) {
      throw new Error("Unknown fork source");
    }
    const original = await this.#sessionRepository.read(requestedId);
    if (!original) {
      throw new Error("Unknown fork source");
    }
    return original;
  }

  async #unpersistedThread(
    id: string
  ): Promise<ThreadStartResponse | undefined> {
    const pending = this.#newThreads.get(id);
    if (!pending) {
      return undefined;
    }
    if (
      pending.thread.path &&
      (existsSync(pending.thread.path) || this.#database.getThread(id))
    ) {
      this.#newThreads.delete(id);
      return undefined;
    }
    await this.#threadCatalog.publication?.assertCanStart(pending.cwd);
    const settings = this.#liveSessionManager.executionSettings(id);
    return {
      ...pending,
      ...settings,
      thread: { ...pending.thread, ...settings },
    };
  }

  #trackPublication(connection: JsonRpcConnection, signal: AbortSignal): void {
    if (
      !this.#threadCatalog.publication ||
      signal.aborted ||
      this.#publicationClients.has(connection)
    ) {
      return;
    }
    this.#publicationClients.set(
      connection,
      new Map(
        this.#database.listThreads().map(({ threadId }) => [threadId, null])
      )
    );
    signal.addEventListener(
      "abort",
      () => {
        this.#publicationClients.delete(connection);
        this.#liveSessionManager.detachConnection(connection);
        if (this.#publicationClients.size === 0) {
          clearInterval(this.#publicationTimer);
          this.#publicationTimer = undefined;
        }
      },
      { once: true }
    );
    this.#publicationTimer ??= setInterval(async () => {
      try {
        await this.#refreshPublication();
      } catch (error) {
        appServerLogger.warn(
          error instanceof Error
            ? error
            : new Error("Session publication refresh failed")
        );
      }
    }, 5000);
    this.#publicationTimer.unref();
  }

  #publishDescription(
    connection: JsonRpcConnection,
    before: Thread | null | undefined,
    thread: Thread
  ): void {
    if (JSON.stringify(before) === JSON.stringify(thread)) {
      return;
    }
    const runtime = this.#liveSessionManager.withRuntimeStatus(thread);
    if (
      before &&
      runtime.status.type !== "notLoaded" &&
      publicationDetails(before) === publicationDetails(thread)
    ) {
      // Live turn events already update recency. A repeated started event
      // makes Desktop broadcast competing ownership snapshots.
      if (before.name !== thread.name && thread.name) {
        connection.notify("thread/name/updated", {
          threadId: thread.id,
          threadName: thread.name,
        });
      }
      return;
    }
    connection.notify("thread/started", { thread: runtime });
    if (this.#database.getThread(thread.id)?.archived) {
      connection.notify("thread/archived", { threadId: thread.id });
    }
  }

  async #refreshPublication(): Promise<void> {
    if (this.#closed) {
      return;
    }
    if (this.#refreshing) {
      this.#refreshRequested = true;
      return;
    }
    this.#refreshing = true;
    try {
      do {
        this.#refreshRequested = false;
        // eslint-disable-next-line no-await-in-loop -- Coalesce refresh requests and read a fresh catalog on each pass.
        const all = await this.#sessionRepository.list();
        let visible = all;
        try {
          // eslint-disable-next-line no-await-in-loop -- Publication policy must use the catalog from this pass.
          visible = (await this.#threadCatalog.publication?.select(all)) ?? all;
        } catch (error) {
          appServerLogger.warn(
            error instanceof Error
              ? error
              : new Error("Invalid session publication settings")
          );
          visible = [];
        }
        if (this.#closed) {
          return;
        }
        const current = new Set(visible.map(({ id }) => id));
        const descriptions = visible.map((session) =>
          this.#threadCatalog.describe(session)
        );
        const revisions = new Map(
          descriptions.map((thread) => [thread.id, thread])
        );
        for (const [connection, previous] of this.#publicationClients) {
          for (const threadId of previous.keys()) {
            if (!current.has(threadId)) {
              connection.notify("thread/deleted", { threadId });
            }
          }
          for (const thread of descriptions) {
            this.#publishDescription(
              connection,
              previous.get(thread.id),
              thread
            );
          }
          this.#publicationClients.set(connection, revisions);
          // eslint-disable-next-line no-await-in-loop -- Publish each client catalog before attaching its runtime observers.
          await this.#liveSessionManager.observeRuntime(connection, current);
        }
      } while (this.#refreshRequested && !this.#closed);
    } finally {
      this.#refreshing = false;
    }
  }
}
