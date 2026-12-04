// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import { assertWebEgressAllowed, type ExternalWebResult, type WebBroker, type WebCallContext } from "./broker.js";
import { assertPublicUrl } from "./native/url-guard.js";

export function createWebWorkspaceTools(options: {
  broker: WebBroker;
  context: Omit<WebCallContext, "toolCallId">;
  permission: AgentPermissionRuntime;
}) {
  return {
    authorizeWebCall: async (toolCallId: string, operation: "search" | "fetch", value: string, signal?: AbortSignal) => {
      if (!value.trim() || value.length > (operation === "search" ? 2000 : 8192)) throw new Error("Invalid web request");
      const disclosure = await assertWebEgressAllowed(operation, value, { context: { ...options.context, toolCallId }, permission: options.permission, signal });
      if (operation === "fetch") await assertPublicUrl(value);
      signal?.throwIfAborted();
      const resource = operation === "search" ? "web:search" : new URL(value).hostname;
      const preview = disclosure?.redacted ?? (operation === "search" ? value.slice(0, 120) : resource);
      const hostname = disclosure ? "[redacted-host]" : resource;
      await options.permission.requirePrivilege({
        action: operation === "search" ? "connector" : "host", resource, signal,
        executionId: options.context.turnId, toolCallId,
        summary: operation === "search" ? `Search the public web for “${preview}”` : `Fetch public web content from ${hostname}`,
        description: operation === "search" ? { kind: "web", operation, query: preview } : { kind: "web", operation, hostname },
      });
    },
    webFetch: (toolCallId: string, url: string, signal?: AbortSignal) =>
      options.broker.fetch(url, { ...options.context, toolCallId }, options.permission, signal),
    webSearch: (toolCallId: string, query: string, signal?: AbortSignal) =>
      options.broker.search(query, { ...options.context, toolCallId }, options.permission, signal),
    /** A search or fetch another runtime ran for this turn (JiuwenSwarm's own), recorded like ours. */
    recordWebResult: (toolCallId: string, result: ExternalWebResult) =>
      options.broker.recordExternalResult(result, { ...options.context, forceRefresh: false, toolCallId }),
  };
}
