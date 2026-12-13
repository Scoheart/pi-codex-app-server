import { randomUUID } from "node:crypto";

import type {
  AgentSession,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";

import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";
import type { ActiveTurn } from "./live-turn.js";

// Only the client initiating the SDK turn can answer. A disconnect, deadline,
// cancellation or malformed reply cancels the prompt; never infer consent.
export const bindRemoteDialogs = (
  session: AgentSession,
  active: ActiveTurn,
  connection: JsonRpcConnection,
  signal: AbortSignal
): (() => void) | undefined => {
  const runner = session.extensionRunner;
  if (!runner) {
    return;
  }
  let pending = 0;
  const status = () =>
    active.connection.notify("thread/status/changed", {
      status: {
        activeFlags: pending ? ["waitingOnUserInput"] : [],
        type: "active",
      },
      threadId: active.threadId,
    });
  const ask = async (
    header: string,
    question: string,
    options?: string[],
    opts?: { signal?: AbortSignal; timeout?: number }
  ) => {
    const timeout = AbortSignal.timeout(
      Math.min(600_000, Math.max(0, Math.trunc(opts?.timeout ?? 120_000)))
    );
    const cancel = AbortSignal.any(
      opts?.signal ? [signal, timeout, opts.signal] : [signal, timeout]
    );
    pending += 1;
    status();
    try {
      const answer = await connection.requestUserInput(
        {
          autoResolutionMs: null,
          isBlocking: true,
          itemId: [...active.toolItems.keys()].at(-1) ?? randomUUID(),
          questions: [
            {
              header,
              id: "pi",
              isOther: !options,
              isSecret: /(?:password|token|secret|api key|密码|密钥)/iu.test(
                header
              ),
              options:
                options?.map((label) => ({ description: label, label })) ??
                null,
              question: question || header,
            },
          ],
          threadId: active.threadId,
          turnId: active.turn.id,
        },
        cancel
      );
      return answer && options && !options.includes(answer)
        ? undefined
        : answer;
    } finally {
      pending -= 1;
      if (active.turn.status === "inProgress") {
        status();
      }
    }
  };
  const ui: ExtensionUIContext = {
    ...runner.getUIContext(),
    confirm: async (title, message, opts) =>
      (await ask(title, message, ["Yes", "No"], opts)) === "Yes",
    editor: (title, prefill) => ask(title, prefill ?? title),
    input: (title, placeholder, opts) =>
      ask(title, placeholder ?? title, undefined, opts),
    notify: (message, level) => {
      if (level === "error" || level === "warning") {
        active.connection.notify("warning", {
          message,
          threadId: active.threadId,
        });
      }
    },
    select: (title, options, opts) => ask(title, title, options, opts),
  };
  runner.setUIContext(ui, "rpc");
  return () => runner.setUIContext();
};
