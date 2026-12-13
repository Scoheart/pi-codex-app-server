import type { Thread } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/Thread.js";
import type { ThreadSearchParams } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadSearchParams.js";
import type { PiThreadCatalog } from "../pi/thread-catalog.js";
import type {
  JsonRpcConnection,
  JsonRpcRequestContext,
} from "../protocol/json-rpc-connection.js";

const key = (stream: boolean, id: string | number) =>
  JSON.stringify([stream, id]);

export const registerThreadSearch = (
  connection: JsonRpcConnection,
  catalog: PiThreadCatalog,
  decorate: (thread: Thread) => Thread
) => {
  const searches = new Map<string, AbortController>();
  const search =
    (stream: boolean) =>
    async (params: ThreadSearchParams, ctx: JsonRpcRequestContext) => {
      const id = ctx.requestId;
      if (id === undefined) {
        throw new Error("Missing search request ID");
      }
      const token = key(stream, id);
      const controller = new AbortController();
      searches.set(token, controller);
      const signal = AbortSignal.any([ctx.signal, controller.signal]);
      try {
        const page = await catalog.search(
          params,
          signal,
          stream
            ? (hit) => {
                connection.notify("thread/search/partial", {
                  data: [{ ...hit, thread: decorate(hit.thread) }],
                  requestId: id,
                });
              }
            : undefined
        );
        signal.throwIfAborted();
        return {
          ...page,
          data: page.data.map((hit) => ({
            ...hit,
            thread: decorate(hit.thread),
          })),
        };
      } finally {
        searches.delete(token);
      }
    };
  connection.registerRequest("thread/search", search(false));
  connection.registerRequest("thread/search/stream", search(true));
  connection.registerRequest("thread/search/stream/cancel", ({ requestId }) => {
    searches.get(key(true, requestId))?.abort();
    return {};
  });
  connection.registerRequest("thread/search/cancel", ({ requestId }) => {
    searches.get(key(false, requestId))?.abort();
    return {};
  });
};
