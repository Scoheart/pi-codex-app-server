import type { JsonRpcConnection } from "../protocol/json-rpc-connection.js";

export const registerNeutralCompatibilityResponses = (
  connection: JsonRpcConnection
): void => {
  connection.registerRequest("accountSession/list", () => ({
    activeSessionId: null,
    sessions: [],
  }));
  connection.registerRequest("account/securitySetup/read", () => ({
    notice: null,
  }));
  connection.registerRequest("account/voiceSettings/read", () => ({
    selected: "",
    voices: [],
  }));
  connection.registerRequest("thread/memory/read", () => ({ summary: null }));
  connection.registerRequest("thread/realtime/list", () => ({
    coverage: "unsupported" as const,
    data: [],
    nextCursor: null,
    projectedThroughItemIndex: 0,
    snapshotEnd: 0,
  }));
  connection.registerRequest("configRequirements/read", () => ({
    requirements: null,
    supportsIndependentSpeedModes: false,
  }));
  connection.registerRequest("plugin/installed", () => ({
    marketplaceLoadErrors: [],
    marketplaces: [],
  }));
  connection.registerRequest("plugin/list", () => ({
    featuredPluginIds: [],
    marketplaceLoadErrors: [],
    marketplaces: [],
  }));
  connection.registerRequest("app/list", () => ({
    data: [],
    nextCursor: null,
  }));
  connection.registerRequest("app/installed", () => ({ apps: [] }));
  connection.registerRequest("collaborationMode/list", () => ({ data: [] }));
  connection.registerRequest("permissionProfile/list", () => ({
    data: [],
    nextCursor: null,
  }));
  connection.registerRequest("experimentalFeature/list", () => ({
    data: [],
    nextCursor: null,
  }));
  connection.registerRequest("hooks/list", () => ({ data: [] }));
  connection.registerRequest("mcpServerStatus/list", () => ({
    data: [],
    nextCursor: null,
  }));
  // No delegated Codex control plane. Only absence/unknown/not-started
  // responses; never fabricate an installation, remote account or approval.
  connection.registerRequest("userVerification/status", () => ({
    credentialId: null,
    unavailableMessage: "Pi has no Codex biometric verification provider",
    unavailableReason: "providerUnavailable" as const,
  }));
  connection.registerRequest("memory/status", () => ({
    v2ConsolidatedThreads: 0,
    v2Ready: false,
  }));
  connection.registerRequest("app/read", ({ appIds }) => ({
    apps: [],
    missingAppIds: [...new Set(appIds)],
  }));
  connection.registerRequest("plugin/search", () => ({
    data: [],
    nextCursor: null,
  }));
  connection.registerRequest("plugin/share/list", () => ({ data: [] }));
  connection.registerRequest("plugin/skill/read", () => ({ contents: null }));
  connection.registerRequest("plugin/reconcile", () => ({
    changedPlugins: [],
    failedMaterializationRemotePluginIds: [],
    failedRemotePluginIds: [],
  }));
  connection.registerRequest("externalAgentConfig/detect", () => ({
    connectors: [],
    items: [],
  }));
  connection.registerRequest(
    "externalAgentConfig/import/readHistories",
    () => ({ connectors: [], data: [] })
  );
  connection.registerRequest("windowsSandbox/readiness", () => ({
    status: "notConfigured" as const,
  }));
  connection.registerRequest("windowsSandbox/setupStart", () => ({
    started: false,
  }));
  connection.registerRequest("account/login/cancel", () => ({
    status: "notFound" as const,
  }));
  connection.registerRequest("account/workspaceMessages/read", () => ({
    featureEnabled: false,
    messages: [],
  }));
  connection.registerRequest("account/bedrock/discover", () => ({
    environmentCredentials: [],
    profiles: [],
  }));
  connection.registerRequest("account/rateLimits/read", () => ({
    accountId: null,
    ordinaryUsageAllowed: null,
    rateLimitResetCredits: null,
    rateLimitUpsell: null,
    rateLimits: {
      credits: null,
      individualLimit: null,
      limitId: null,
      limitName: null,
      normalModelSlug: null,
      planType: null,
      primary: null,
      rateLimitReachedType: null,
      secondary: null,
      spendControlReached: null,
    },
    rateLimitsByLimitId: null,
  }));
  connection.registerRequest("account/usage/read", () => ({
    dailyUsageBuckets: null,
    summary: {
      currentStreakDays: null,
      lifetimeTokens: null,
      longestRunningTurnSec: null,
      longestStreakDays: null,
      peakDailyTokens: null,
    },
    threadUsage: null,
  }));
  connection.registerRequest(
    "thread/prediction/request",
    ({ threadId, sourceTurnId }) => {
      connection.notify("thread/prediction/updated", {
        result: { text: null, type: "completed" },
        sourceTurnId,
        threadId,
      });
      return {};
    }
  );
  connection.registerRequest("thread/backgroundTerminals/clean", () => ({}));
  connection.registerRequest("thread/backgroundTerminals/terminate", () => ({
    terminated: false,
  }));
};
