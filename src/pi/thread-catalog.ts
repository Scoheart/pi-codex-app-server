import { setImmediate } from "node:timers/promises";

import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import { orderBy } from "es-toolkit";
import { z } from "zod";

import type { Thread } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Thread.js";
import type { ThreadListParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadListParams.js";
import type { ThreadListResponse } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadListResponse.js";
import type { ThreadSearchParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadSearchParams.js";
import type { ThreadSearchResult } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadSearchResult.js";
import type { MetadataDatabase } from "../storage/metadata-database.js";
import type { ThreadMetadata } from "../storage/metadata-records.js";
import { projectPiConversation } from "./conversation-projector.js";
import { paginateHistory } from "./history-pagination.js";
import { readRemoteMetadata } from "./remote-metadata.js";
import type { PiSessionPublication } from "./session-publication.js";
import type {
  CatalogSession,
  PiSessionRepository,
} from "./session-repository.js";
import { matchSnippet, searchQuery, searchScope } from "./thread-discovery.js";
import { PiThreadSections } from "./thread-sections.js";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
const CURSOR_PREFIX = "pi-threads:";
const cursorSchema = z
  .string()
  .regex(/^pi-threads:\d+$/u)
  .transform((cursor) =>
    Math.trunc(Number(cursor.slice(CURSOR_PREFIX.length)))
  );

const epochSeconds = (date: Date): number => Math.floor(date.getTime() / 1000);

const requestedWorkingDirectories = (
  cwd: ThreadListParams["cwd"]
): ReadonlySet<string> | undefined => {
  if (!cwd) {
    return undefined;
  }
  return new Set(Array.isArray(cwd) ? cwd : [cwd]);
};

const sortTimestamp = (
  thread: Thread,
  sortKey: ThreadListParams["sortKey"]
): number => {
  if (sortKey === "created_at") {
    return thread.createdAt;
  }
  return thread.updatedAt;
};

const projectThread = (
  session: CatalogSession,
  metadata?: ThreadMetadata,
  modelProvider = session.modelProvider ?? "pi"
): Thread => {
  const createdAt = epochSeconds(session.created);
  const updatedAt = epochSeconds(session.modified);
  return {
    agentNickname: null,
    agentRole: null,
    attachedToThreadId: null,
    canAcceptDirectInput: null,
    cliVersion: `pi-${PI_VERSION}`,
    createdAt,
    cwd: session.cwd,
    daybreakEnabled: null,
    daybreakProgramPropagationEnrolled: null,
    environments: null,
    ephemeral: false,
    extra: null,
    forkedFromId: null,
    gitInfo: null,
    historyMode: "legacy",
    id: session.id,
    model: session.modelKey ?? null,
    modelProvider,
    name: session.name ?? null,
    originator: null,
    parentThreadId: null,
    path: session.path,
    preview:
      session.firstMessage.length > 320
        ? `${session.firstMessage.slice(0, 319).toWellFormed()}…`
        : session.firstMessage,
    projectId: metadata?.projectId ?? null,
    reasoningEffort: session.effort ?? null,
    recencyAt: updatedAt,
    section: null,
    sectionEnteredAt: null,
    sessionId: session.id,
    source: { custom: "pi" },
    status: { type: "notLoaded" },
    threadSource: "pi",
    turns: [],
    updatedAt,
  };
};

const acceptsPi = (params: ThreadListParams): boolean => {
  if (params.originators?.length) {
    throw new Error("Originator filters require hosted threads");
  }
  if (params.parentThreadId && params.ancestorThreadId) {
    throw new Error("Conflicting thread ancestry filters");
  }
  if (params.parentThreadId || params.ancestorThreadId) {
    return false;
  }
  return (
    !params.sourceKinds?.length ||
    params.sourceKinds.some((kind) =>
      ["appServer", "cli", "unknown"].includes(kind)
    )
  );
};

const ids = (values?: string[] | null) => {
  if (!values) {
    return;
  }
  if (values.length > 100 || values.some((value) => !value.trim())) {
    throw new Error("Expected at most 100 nonempty thread IDs");
  }
  return new Set(values);
};

export class PiThreadCatalog {
  readonly #database: MetadataDatabase;
  readonly #sessionRepository: PiSessionRepository;
  readonly sections: PiThreadSections;
  readonly publication?: PiSessionPublication;

  constructor(options: {
    readonly database: MetadataDatabase;
    readonly sessionRepository: PiSessionRepository;
    readonly publication?: PiSessionPublication;
  }) {
    this.#database = options.database;
    this.#sessionRepository = options.sessionRepository;
    this.sections = new PiThreadSections(options.database);
    this.publication = options.publication;
  }

  async publishedId(file: string) {
    const sessions = await this.published();
    return sessions.find((session) => session.path === file)?.id;
  }
  async published(): Promise<readonly CatalogSession[]> {
    const all = await this.#sessionRepository.list();
    return this.publication ? await this.publication.select(all) : all;
  }

  async search(
    params: ThreadSearchParams,
    signal?: AbortSignal,
    partial?: (hit: ThreadSearchResult) => void
  ) {
    const query = searchQuery(params.searchTerm);
    const sessions = acceptsPi(params) ? await this.published() : [];
    const matches: ThreadSearchResult[] = [];
    for (const [index, session] of sessions.entries()) {
      if (signal && index % 32 === 0) {
        // eslint-disable-next-line no-await-in-loop -- Yield between batches so the same client can cancel.
        await setImmediate();
        signal.throwIfAborted();
      }
      if (
        (this.#database.getThread(session.id)?.archived ?? false) !==
        (params.archived === true)
      ) {
        continue;
      }
      const hit =
        matchSnippet(session.name ?? "", query) ??
        matchSnippet(session.allMessagesText, query);
      if (hit) {
        const result = { snippet: hit.snippet, thread: this.describe(session) };
        matches.push(result);
        if (matches.length <= 5) {
          partial?.(result);
        }
      }
    }
    const sorted = orderBy(
      matches,
      [
        (entry) => sortTimestamp(entry.thread, params.sortKey ?? "created_at"),
        (entry) => entry.thread.id,
      ],
      ["asc", "asc"]
    );
    return paginateHistory(sorted, {
      cursor: params.cursor,
      direction: params.sortDirection ?? "desc",
      key: (entry) => entry.thread.id,
      limit: params.limit,
      scope: `search:${searchScope(JSON.stringify([query, params.archived ?? false, params.sortKey, params.sourceKinds]))}`,
    });
  }

  async list(params: ThreadListParams): Promise<ThreadListResponse> {
    const included = ids(params.includedThreadIds);
    const excluded = ids(params.excludedThreadIds);
    const all =
      params.useStateDbOnly && !included
        ? this.#sessionRepository.cachedList()
        : await this.#sessionRepository.list();
    const sessions: readonly CatalogSession[] = this.publication
      ? await this.publication.select(all)
      : all;
    const requestedCwds = requestedWorkingDirectories(params.cwd);
    const requestedArchived = params.archived === true;
    const normalizedSearch = params.searchTerm?.trim().toLocaleLowerCase();
    const allowed = acceptsPi(params) && !params.attachedToThreadId;
    const threads = sessions
      .filter(
        (session) =>
          allowed &&
          (!included || included.has(session.id)) &&
          !excluded?.has(session.id) &&
          (!params.modelProviders?.length ||
            params.modelProviders.includes(session.modelProvider ?? "pi"))
      )
      .filter((session) => {
        const metadata = this.#database.getThread(session.id);
        const archived = metadata?.archived ?? false;
        const cwdMatches = !requestedCwds || requestedCwds.has(session.cwd);
        const archiveMatches = archived === requestedArchived;
        const sectionMatches =
          params.sectionId === undefined ||
          this.sections.get(session.id).section?.id === params.sectionId ||
          (params.sectionId === null &&
            this.sections.get(session.id).section === null);
        const searchMatches =
          !normalizedSearch ||
          session.name?.toLocaleLowerCase().includes(normalizedSearch) ||
          session.firstMessage.toLocaleLowerCase().includes(normalizedSearch);
        const projectMatches =
          params.projectId === undefined ||
          (metadata?.projectId ?? null) === params.projectId;
        return (
          cwdMatches &&
          archiveMatches &&
          searchMatches &&
          sectionMatches &&
          projectMatches
        );
      })
      .map((session) => this.describe(session));
    const direction = params.sortDirection ?? "desc";
    const sorted = orderBy(
      threads,
      [
        (thread) => {
          if (params.sortKey !== "section_position") {
            return sortTimestamp(thread, params.sortKey);
          }
          return this.sections.get(thread.id).sortPosition;
        },
        "id",
      ],
      [direction, direction]
    );
    const offset = params.cursor ? cursorSchema.parse(params.cursor) : 0;
    const pageSize = Math.min(
      Math.max(params.limit ?? DEFAULT_PAGE_SIZE, 1),
      MAX_PAGE_SIZE
    );
    const page = sorted.slice(offset, offset + pageSize);
    const nextOffset = offset + page.length;
    return {
      backwardsCursor: page.length > 0 ? `${CURSOR_PREFIX}${offset}` : null,
      data: page,
      nextCursor:
        nextOffset < sorted.length ? `${CURSOR_PREFIX}${nextOffset}` : null,
      readStates: null,
    };
  }

  describe(session: SessionInfo): Thread {
    const {
      position: _position,
      sortPosition: _sortPosition,
      ...section
    } = this.sections.get(session.id);
    return {
      ...projectThread(session, this.#database.getThread(session.id)),
      historyMode: this.#historyMode(session.id),
      ...readRemoteMetadata(this.#database, session.id),
      ...section,
    };
  }

  #historyMode(id: string) {
    return this.#database.getRemoteState(`pi-history-mode:${id}`) ===
      "paginated"
      ? ("paginated" as const)
      : ("legacy" as const);
  }
  async read(
    threadId: string,
    includeTurns = false,
    snapshot?: NonNullable<Awaited<ReturnType<PiSessionRepository["read"]>>>
  ): Promise<Thread | undefined> {
    const loaded = snapshot ?? (await this.#sessionRepository.read(threadId));
    if (!loaded) {
      return undefined;
    }
    const { info: session, manager: sessionManager } = loaded;
    const published = this.publication
      ? await this.publication.select(
          [session],
          includeTurns ? session.id : undefined
        )
      : [session];
    if (published.length === 0) {
      return undefined;
    }
    const sessionContext = sessionManager?.buildSessionContext();
    const thread = projectThread(
      session,
      this.#database.getThread(threadId),
      sessionContext?.model?.provider
    );
    const {
      position: _position,
      sortPosition: _sortPosition,
      ...section
    } = this.sections.get(threadId);
    Object.assign(
      thread,
      section,
      readRemoteMetadata(this.#database, threadId)
    );
    thread.historyMode = this.#historyMode(threadId);
    thread.model = sessionContext?.model
      ? `${encodeURIComponent(sessionContext.model.provider)}/${encodeURIComponent(sessionContext.model.modelId)}`
      : null;
    thread.reasoningEffort = sessionContext?.thinkingLevel ?? null;
    thread.forkedFromId = session.parentSessionPath
      ? (this.#database
          .listThreads()
          .find(
            (metadata) => metadata.sessionFile === session.parentSessionPath
          )?.threadId ?? null)
      : null;
    if (includeTurns && sessionManager) {
      thread.turns = [
        ...projectPiConversation(
          sessionManager.getBranch(),
          sessionManager.getCwd()
        ),
      ];
    }
    return thread;
  }
}
