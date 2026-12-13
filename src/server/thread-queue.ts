import { randomUUID } from "node:crypto";

import type { QueuedSubmission } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/QueuedSubmission.js";
import type { Turn } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Turn.js";
import type { TurnStartParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/TurnStartParams.js";
import { paginateHistory } from "../pi/history-pagination.js";
import { assertSupportedPiInput } from "../pi/user-input-support.js";
import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";

// Pending composer text is neither conversation history nor SQLite metadata.
// Share across reconnects to this daemon, never launch it automatically.
export class ThreadQueue {
  readonly #queues = new Map<string, QueuedSubmission[]>();
  readonly #busy = new Set<string>();
  readonly #observers = new Map<string, Set<JsonRpcConnection>>();

  forget(id: string): void {
    this.#queues.delete(id);
    this.#observers.delete(id);
  }
  #changed(id: string): void {
    for (const observer of this.#observers.get(id) ?? []) {
      observer.notify("thread/queue/changed", { threadId: id });
    }
  }
  #mutable(id: string): QueuedSubmission[] {
    if (this.#busy.has(id)) {
      throw new Error("Queue submission in progress");
    }
    return this.#queues.get(id) ?? [];
  }
  register(
    connection: JsonRpcConnection,
    authorize: (id: string) => Promise<void>,
    start: (params: TurnStartParams) => Promise<{ turn: Turn }>
  ): void {
    const observe = async (id: string) => {
      await authorize(id);
      connection.signal.throwIfAborted();
      const listeners = this.#observers.get(id) ?? new Set<JsonRpcConnection>();
      listeners.add(connection);
      this.#observers.set(id, listeners);
    };
    connection.signal.addEventListener(
      "abort",
      () => {
        for (const [id, listeners] of this.#observers) {
          listeners.delete(connection);
          if (!listeners.size) {
            this.#observers.delete(id);
          }
        }
      },
      { once: true }
    );
    connection.registerRequest(
      "thread/queue/list",
      async ({ threadId, cursor, limit }) => {
        await observe(threadId);
        const { data, nextCursor } = paginateHistory(
          this.#queues.get(threadId) ?? [],
          {
            cursor,
            direction: "asc",
            key: (item) => item.id,
            limit,
            scope: `queue:${threadId}`,
          }
        );
        return { data, nextCursor };
      }
    );
    connection.registerRequest(
      "thread/queue/add",
      async ({
        threadId,
        clientUserMessageId,
        input,
        responsesapiClientMetadata,
      }) => {
        await observe(threadId);
        if (!clientUserMessageId.trim()) {
          throw new Error("Missing client message ID");
        }
        assertSupportedPiInput(input);
        const queue = this.#mutable(threadId);
        const existing = queue.find(
          (item) => item.clientUserMessageId === clientUserMessageId
        );
        if (existing) {
          return { queuedSubmission: existing };
        }
        const queuedSubmission = {
          clientUserMessageId,
          id: randomUUID(),
          input,
          responsesapiClientMetadata: responsesapiClientMetadata ?? null,
        };
        queue.push(queuedSubmission);
        this.#queues.set(threadId, queue);
        this.#changed(threadId);
        return { queuedSubmission };
      }
    );
    connection.registerRequest(
      "thread/queue/update",
      async ({ threadId, queuedSubmissionId, input }) => {
        await observe(threadId);
        assertSupportedPiInput(input);
        const queuedSubmission = this.#mutable(threadId).find(
          (item) => item.id === queuedSubmissionId
        );
        if (!queuedSubmission) {
          throw new Error("Unknown queued submission");
        }
        queuedSubmission.input = input;
        this.#changed(threadId);
        return { queuedSubmission };
      }
    );
    connection.registerRequest(
      "thread/queue/delete",
      async ({ threadId, queuedSubmissionId }) => {
        await observe(threadId);
        const queue = this.#mutable(threadId);
        const index = queue.findIndex((item) => item.id === queuedSubmissionId);
        if (index === -1) {
          return { deleted: false };
        }
        queue.splice(index, 1);
        this.#changed(threadId);
        return { deleted: true };
      }
    );
    connection.registerRequest(
      "thread/queue/reorder",
      async ({ threadId, queuedSubmissionIds: ids }) => {
        await observe(threadId);
        const current = this.#mutable(threadId);
        const entries = new Map(current.map((item) => [item.id, item]));
        if (
          ids.length !== current.length ||
          new Set(ids).size !== current.length
        ) {
          throw new Error("Expected all queued submissions exactly once");
        }
        this.#queues.set(
          threadId,
          ids.map((id) => {
            const item = entries.get(id);
            if (!item) {
              throw new Error("Unknown queued submission");
            }
            return item;
          })
        );
        this.#changed(threadId);
        return {};
      }
    );
    connection.registerRequest(
      "thread/queue/start",
      async ({ threadId, queuedSubmissionId }) => {
        await observe(threadId);
        const queue = this.#mutable(threadId);
        const index =
          queuedSubmissionId === null || queuedSubmissionId === undefined
            ? 0
            : queue.findIndex((item) => item.id === queuedSubmissionId);
        const selected = queue[index];
        if (!selected) {
          throw new Error("Unknown queued submission");
        }
        this.#busy.add(threadId);
        try {
          const response = await start({
            clientUserMessageId: selected.clientUserMessageId,
            input: selected.input,
            threadId,
          });
          queue.splice(index, 1);
          this.#changed(threadId);
          return response;
        } finally {
          this.#busy.delete(threadId);
        }
      }
    );
  }
}
