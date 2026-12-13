import { JSONRPCErrorException } from "json-rpc-2.0";

import type { CodexClientMethods } from "../protocol/generated/codex-methods.js";
import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";

// A client must distinguish an unavailable capability from a missing RPC
// version. Never acknowledge a mutation or a security decision we cannot make.
export const unavailable = {
  "Manage Pi extensions and skills locally; no Codex marketplace or import service is installed":
    [
      "marketplace/add",
      "marketplace/remove",
      "marketplace/upgrade",
      "plugin/read",
      "plugin/share/save",
      "plugin/share/updateTargets",
      "plugin/share/checkout",
      "plugin/share/delete",
      "skills/config/write",
      "plugin/install",
      "plugin/uninstall",
      "externalAgentConfig/import",
      "externalAgentConfig/import/recordHistory",
    ],
  "Manage pairing, enrolled clients and host settings on the Pi host": [
    "remoteControl/enable",
    "remoteControl/disable",
    "remoteControl/pairing/start",
    "remoteControl/pairing/status",
    "remoteControl/client/list",
    "remoteControl/client/revoke",
    "environment/add",
  ],
  "Pi cannot perform Codex-managed sampling, guardian reviews or plan approval":
    [
      "thread/sample",
      "thread/sample/cancel",
      "thread/guardianReview",
      "thread/prepareApprovedPlan",
      "thread/environment/attach",
    ],
  "Pi does not implement the Codex realtime voice transport; send a text or image turn":
    [
      "thread/realtime/start",
      "thread/realtime/appendAudio",
      "thread/realtime/appendText",
      "thread/realtime/appendSpeech",
      "thread/realtime/stop",
      "thread/realtime/listVoices",
    ],
  "Pi history is not a Codex rollout or memory store": [
    "thread/memoryMode/set",
    "memory/reset",
    "rollout/compress",
    "thread/inject_items",
  ],
  "Pi owns tool configuration; no Codex MCP management connection is available":
    [
      "mcpServer/oauth/login",
      "config/mcpServer/reload",
      "mcpServer/resource/read",
      "mcpServer/event/stream/start",
      "mcpServer/event/stream/stop",
      "mcpServer/tool/call",
    ],
  "Use Pi's local provider configuration for account and billing operations": [
    "account/login/start",
    "account/gatewayOAuth/read",
    "account/gatewayOAuth/login",
    "account/gatewayOAuth/cancel",
    "account/bedrock/setup",
    "account/bedrock/checkGovCloudRequirements",
    "account/rateLimitResetCredit/consume",
    "account/sendAddCreditsNudgeEmail",
    "feedback/upload",
  ],
  "Use the Pi host for provider and account administration": [
    "account/gcp/setup",
    "accountSession/switch",
    "account/voiceSettings/write",
    "modelProvider/config/write",
    "modelProvider/default/set",
    "feedback/save",
  ],
  "Verification and guardian decisions require Codex's trusted host": [
    "userVerification/enroll",
    "userVerification/delete",
    "userVerification/verify",
    "userVerification/cancel",
    "thread/approveGuardianDeniedAction",
  ],
} as const satisfies Record<string, readonly (keyof CodexClientMethods)[]>;

export const registerBoundaries = (connection: JsonRpcConnection): void => {
  for (const [reason, methods] of Object.entries(unavailable)) {
    for (const method of methods) {
      connection.registerRequest(method, () => {
        throw new JSONRPCErrorException(`${method}: ${reason}`, -32_004);
      });
    }
  }
};
