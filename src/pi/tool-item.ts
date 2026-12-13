import path from "node:path";

import { z } from "zod";

import type { CommandAction } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/CommandAction.js";
import type { ThreadItem } from "../../vendor/openai-codex-app-server-protocol/typescript/v2/ThreadItem.js";
import type { JsonValue } from "../protocol/validation.js";

export type ToolItem = Extract<
  ThreadItem,
  { type: "commandExecution" | "fileChange" | "dynamicToolCall" | "webSearch" }
>;

export const toolArguments = z.json();
const text = z.string().min(1);
const file = z.object({ path: text });
const shell = z.object({ command: text });
const read = file.extend({
  limit: z.int().positive().optional(),
  offset: z.int().positive().optional(),
});
const directory = z.object({ path: text.optional() });
const search = directory.extend({ pattern: text });
const agentName = z.string().regex(/^[\w.-]{1,64}$/u);
const agent = z.object({ agent: agentName });
const delegation = z.object({
  agent: agentName.optional(),
  chain: z.array(agent).optional(),
  tasks: z.array(agent).optional(),
});
const webProviders = new Set([
  "web_search",
  "websearch",
  "search_exa",
  "search_you",
  "search_searxng",
  "search_ddgs",
  "search_wigolo",
  "search_yacy",
  "search_marginalia",
  "search_langsearch",
  "search_exa_api",
  "search_tavily",
  "search_serper",
  "search_tinyfish",
  "search_brave",
  "search_firecrawl",
  "search_github",
  "search_crossref",
  "search_wikipedia",
  "search_hacker_news",
]);
const webQuery = z.object({ query: text });
const imagePath = /\.(?:jpe?g|gif|png|webp|bmp)$/iu;
// Native clients may show this text directly in the timeline, not only in
// expanded tool details. Never promote common inline credentials to a title.
const sensitive =
  /(?:\b(?:authorization|cookie)\s*:|\bbearer\s+|(?:api[_-]?key|token|password|secret)\b["']?\s*[:=]|--(?:api-key|token|password|secret)\s|:\/\/[^/\s]+:[^/\s]+@|\b(?:sk-|ghp_)[\w-]{12,}|-----BEGIN [^\n]*PRIVATE KEY-----)/iu;
const display = (value: string): string =>
  sensitive.test(value) ? "[redacted]" : value;

const toolLabel = (name: string, args: JsonValue): string => {
  if (name !== "subagent") {
    return name;
  }
  // Pi agents aren't addressable Codex threads. Label the display-only tool
  // without inventing a receiver thread or copying task prompts into titles.
  const { data } = delegation.safeParse(args);
  const names = data?.agent
    ? [data.agent]
    : (data?.tasks ?? data?.chain ?? []).map((task) => task.agent);
  return names.length > 0 ? `${name}: ${names.slice(0, 3).join(", ")}` : name;
};

// These describe Pi's tools for display only. Never run a synthesized command
// or read the current filesystem to reconstruct an earlier tool invocation.
const commandAction = (
  name: string,
  args: JsonValue
): CommandAction | undefined => {
  switch (name) {
    case "bash":
    case "powershell": {
      const { data } = shell.safeParse(args);
      return data && { command: display(data.command), type: "unknown" };
    }
    case "read": {
      const { data } = read.safeParse(args);
      // A commandExecution cannot carry an inputImage.
      if (!data || imagePath.test(data.path)) {
        return;
      }
      const offset = data.offset ? ` --offset ${data.offset}` : "";
      const limit = data.limit ? ` --limit ${data.limit}` : "";
      return {
        command: `read ${JSON.stringify(data.path)}${offset}${limit}`,
        name: path.basename(data.path),
        path: data.path,
        type: "read",
      };
    }
    case "ls": {
      const { data } = directory.safeParse(args);
      return (
        data && {
          command: data.path ? `ls ${JSON.stringify(data.path)}` : "ls",
          path: data.path ?? null,
          type: "listFiles",
        }
      );
    }
    case "find":
    case "grep": {
      const { data } = search.safeParse(args);
      if (!data) {
        return;
      }
      const query = display(data.pattern);
      return {
        command: `${name} ${JSON.stringify(query)} ${JSON.stringify(data.path ?? ".")}`,
        path: data.path ?? null,
        query,
        type: "search",
      };
    }
    default: {
      return undefined;
    }
  }
};

export const createToolItem = (
  id: string,
  name: string,
  args: JsonValue,
  cwd: string
): ToolItem => {
  if (webProviders.has(name)) {
    const { data } = webQuery.safeParse(args);
    if (data) {
      const query = display(data.query);
      return {
        action: { queries: [query], query, type: "search" },
        id,
        query,
        results: null,
        type: "webSearch",
      };
    }
  }
  const action = commandAction(name, args);
  if (action) {
    return {
      aggregatedOutput: null,
      command: action.command,
      commandActions: [action],
      cwd,
      durationMs: null,
      exitCode: null,
      id,
      pluginId: null,
      processId: null,
      scriptPath: null,
      source: "agent",
      status: "inProgress",
      type: "commandExecution",
    };
  }
  if (name === "edit" || name === "write") {
    const { data } = file.safeParse(args);
    if (data) {
      // write can overwrite a file. Pi records neither its previous existence
      // nor its old contents, so don't claim an addition or fabricate a diff.
      return {
        changes: [
          {
            diff: "",
            kind: { move_path: null, type: "update" },
            path: data.path,
          },
        ],
        id,
        status: "inProgress",
        type: "fileChange",
      };
    }
  }
  return {
    arguments: args,
    contentItems: null,
    durationMs: null,
    id,
    namespace: null,
    status: "inProgress",
    success: null,
    tool: toolLabel(name, args),
    type: "dynamicToolCall",
  };
};

const content = z.array(
  z.discriminatedUnion("type", [
    z.object({ text: z.string(), type: z.literal("text") }),
    z.object({
      data: z.string(),
      mimeType: z.string(),
      type: z.literal("image"),
    }),
  ])
);
const patch = z.object({ patch: z.string() });
const shellResult = z.object({ exit_code: z.int32() });
const resultBlocks = z.object({
  content,
  details: z.unknown().optional(),
  structuredContent: z.unknown().optional(),
});
const fallbackText = z.union([
  z.string(),
  z.json().transform((value) => JSON.stringify(value)),
]);
// The live SDK event can contain arbitrary extension results. For normal Pi
// tools use only model-facing content and the metadata needed by Codex.
export const toolResult = z.unknown().transform((value) => {
  const { data } = resultBlocks.safeParse(value);
  return {
    content: data?.content ?? [
      {
        text:
          fallbackText.safeParse(value).data ?? "[Unserializable tool result]",
        type: "text" as const,
      },
    ],
    exitCode: data?.structuredContent
      ? shellResult.safeParse(data.structuredContent).data?.exit_code
      : undefined,
    patch: data?.details
      ? patch.safeParse(data.details).data?.patch
      : undefined,
  };
});

type ToolResult = z.infer<typeof toolResult>;
const errorCode = /(?:^|\n)Command exited with code (?<code>\d{1,3})\s*$/u;

export const commandOutput = (result: ToolResult): string =>
  display(
    result.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n")
  );

const completeCommand = (
  item: Extract<ToolItem, { type: "commandExecution" }>,
  result: ToolResult,
  isError: boolean
) => {
  item.aggregatedOutput = commandOutput(result);
  if (item.commandActions[0]?.type === "unknown") {
    // Pi persists the status suffix but not structuredContent in JSONL.
    const suffix =
      isError && errorCode.exec(item.aggregatedOutput)?.groups?.code;
    const failedCode = suffix ? Number(suffix) : null;
    item.exitCode = result.exitCode ?? (isError ? failedCode : 0);
    if (item.exitCode !== null && item.exitCode !== 0) {
      item.status = "failed";
    }
  }
};

export const completeToolItem = (
  item: ToolItem,
  result: ToolResult,
  isError: boolean,
  durationMs?: number,
  provider?: string
): void => {
  if (item.type === "webSearch") {
    const output = commandOutput(result);
    item.results = output
      ? [{ isError, provider: provider ?? null, text: output }]
      : [];
    return;
  }
  item.status = isError ? "failed" : "completed";
  if (item.type === "fileChange") {
    const [change] = item.changes;
    const diff = result.patch;
    if (change && !isError && diff && !sensitive.test(diff)) {
      change.diff = diff;
    }
    return;
  }
  item.durationMs = durationMs ?? null;
  if (item.type === "dynamicToolCall") {
    item.success = !isError;
    item.contentItems = result.content.map((block) =>
      block.type === "text"
        ? { text: block.text, type: "inputText" }
        : {
            imageUrl: `data:${block.mimeType};base64,${block.data}`,
            type: "inputImage",
          }
    );
    return;
  }
  completeCommand(item, result, isError);
};

export const interruptToolItem = (item: ToolItem): void => {
  if (item.type === "webSearch") {
    return;
  }
  item.status = "failed";
  if (item.type === "dynamicToolCall") {
    item.success = false;
  }
};
