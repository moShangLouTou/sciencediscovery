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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  McpGovernanceBroker,
  McpSourceCatalog,
  type McpTransportClient,
} from "@sciencediscovery/data-source";
import { createBuiltinMcpSourceRegistry } from "@sciencediscovery/mcp-sources";
import type { McpCatalog, McpInvokeResponse, PermissionAuthorization } from "@sciencediscovery/schema";

import { SessionStore } from "../store.js";
import { startPtcBridge, type PtcBridgeEndpoint, type PtcCallOutcome } from "./ptc-bridge.js";

function sendRequest(
  endpoint: PtcBridgeEndpoint,
  method: "GET" | "POST",
  path: string,
  options: { body?: string; token?: string } = {},
): Promise<{ body: string; status: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string | number> = {};
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(options.body);
    }
    const req = httpRequest(
      {
        headers,
        method,
        path,
        ...(endpoint.kind === "unix"
          ? { socketPath: endpoint.socketPath }
          : { hostname: "127.0.0.1", port: endpoint.port }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolvePromise({ body: Buffer.concat(chunks).toString("utf8"), status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", rejectPromise);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function createFixture(context: { after: (fn: () => Promise<void>) => void }) {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-ptc-"));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("PTC bridge test");
  const session = await store.createSession(project.id, "PTC session", {}, {}, { allowUnconfiguredModel: true });
  await store.updateSession(session.id, { enabledConnectorIds: ["pubmed", "pdb", "uniprot"] });
  const registry = createBuiltinMcpSourceRegistry();
  const pubmedSearch = registry.get("pubmed").manifest.tools.search!;
  const pdbLookup = registry.get("pdb").manifest.tools.lookup_structure!;
  const catalog: McpCatalog = {
    loadedAt: new Date().toISOString(),
    revision: "catalog-ptc-bridge",
    servers: [
      {
        enabled: true,
        id: "biomed",
        tools: [
          { description: "pubmed search", inputSchema: pubmedSearch.inputSchema, name: pubmedSearch.mcpToolName!, schemaHash: "pm" },
          { description: "pdb lookup", inputSchema: pdbLookup.inputSchema, name: pdbLookup.mcpToolName!, schemaHash: "pdb" },
        ],
      },
    ],
  };
  let invokeDelayMs = 0;
  const invokeCalls: Array<{ toolName: string; args: unknown }> = [];
  const gateway: McpTransportClient = {
    catalog: async () => catalog,
    reload: async () => catalog,
    invoke: async (req, signal) => {
      invokeCalls.push({ toolName: req.toolName, args: req.arguments });
      if (invokeDelayMs > 0) {
        await new Promise<void>((resolveDelay, rejectDelay) => {
          const timer = setTimeout(resolveDelay, invokeDelayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            rejectDelay(new Error("aborted"));
          }, { once: true });
        });
      }
      const response: McpInvokeResponse = {
        attempts: [{ attempt: 1, durationMs: 1, finishedAt: new Date().toISOString(), startedAt: new Date().toISOString(), status: "succeeded" }],
        content: [{ type: "text", text: JSON.stringify({ ok: true, toolName: req.toolName }) }],
        durationMs: 1,
        isError: false,
        requestId: req.requestId,
        serverId: req.serverId,
        toolName: req.toolName,
      };
      return response;
    },
  };
  for (const [sourceId, toolId] of [["pubmed", "search"], ["pdb", "lookup_structure"]] as const) {
    const base = registry.get(sourceId);
    registry.upsert({
      ...base,
      normalizeResult: async () => ({
        attribution: sourceId,
        license: sourceId,
        records: [{
          authors: [],
          contentScope: "metadata",
          crossReferences: [],
          fullTextRetrieved: false,
          identifier: `${sourceId}-${toolId}`,
          identifierType: "id",
          peerReviewStatus: "unknown",
          primaryCitation: { label: "test", markdown: "test", url: "https://example.org/test" },
          source: sourceId,
          structuredData: {},
          title: "Record",
          url: "https://example.org/test",
          warnings: [],
        }],
        retrievedAt: new Date().toISOString(),
        sourceId,
        toolId,
        untrusted: true,
        warnings: [],
      }),
    });
  }
  const graphEmissions: unknown[] = [];
  const broker = new McpGovernanceBroker(
    dataDir,
    store,
    registry,
    new McpSourceCatalog(registry, gateway),
    gateway,
    { observeToolCall: (payload) => { graphEmissions.push(payload); } },
  );
  const authorization: PermissionAuthorization = {
    action: "connector",
    createdAt: new Date().toISOString(),
    id: "auth-ptc-1",
    resource: "ptc:read-only",
    scope: "request",
    sessionId: session.id,
    source: "user",
    summary: "Allow read-only PTC batch",
  };
  context.after(async () => {
    broker.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    authorization,
    broker,
    dataDir,
    graphEmissions,
    invokeCalls,
    project,
    registry,
    session,
    setInvokeDelayMs: (ms: number) => { invokeDelayMs = ms; },
    store,
  };
}

for (const transportKind of ["unix", "tcp"] as const) {
  test(`PTC bridge (${transportKind}) executes >=12 batched read-only calls with audit links and suppressed graph mirroring`, async (context) => {
    const fixture = await createFixture(context);
    const bridge = await startPtcBridge({
      authorization: fixture.authorization,
      broker: fixture.broker,
      enabledSourceIds: ["pubmed", "pdb"],
      limits: { maxCalls: 20, maxConcurrency: 4 },
      parentToolCallId: "shell-call-batch",
      projectId: fixture.project.id,
      registry: fixture.registry,
      sessionId: fixture.session.id,
      transport: transportKind === "unix"
        ? { kind: "unix", socketDir: join(fixture.dataDir, "ptc") }
        : { kind: "tcp" },
      turnId: "turn-batch",
    });
    context.after(() => bridge.close());

    const toolsRes = await sendRequest(bridge.endpoint, "GET", "/v1/tools", { token: bridge.token });
    assert.equal(toolsRes.status, 200);
    const toolsJson = JSON.parse(toolsRes.body) as { tools: Array<{ sourceId: string; toolId: string }> };
    assert.deepEqual(
      toolsJson.tools.map((item) => `${item.sourceId}:${item.toolId}`),
      ["pdb:lookup_structure", "pdb:search_structures", "pubmed:search"],
      "must exclude artifact-plan and unenabled sources",
    );

    const calls = Array.from({ length: 12 }, (_, index) => ({
      arguments: { query: `gene-${index}` },
      sourceId: "pubmed",
      toolId: "search",
    }));
    const batchRes = await sendRequest(bridge.endpoint, "POST", "/v1/batch", {
      body: JSON.stringify({ calls }),
      token: bridge.token,
    });
    assert.equal(batchRes.status, 200);
    const batchJson = JSON.parse(batchRes.body) as { ok: boolean; results: PtcCallOutcome[] };
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.results.length, 12);
    assert.ok(batchJson.results.every((item) => item.ok));
    assert.equal(fixture.graphEmissions.length, 0, "PTC must suppress Memory Graph mirroring by default");

    const stored = await fixture.store.listMcpInvocations(fixture.session.id);
    assert.equal(stored.length, 12);
    assert.ok(stored.every((item) => item.parentToolCallId === "shell-call-batch"));
    assert.ok(stored.every((item) => item.ptcExecutionId === bridge.ptcExecutionId));
    assert.equal(new Set(stored.map((item) => item.toolCallId)).size, 12, "each nested call gets a unique synthetic toolCallId");

    await bridge.close();
    if (bridge.endpoint.kind === "unix") {
      await assert.rejects(() => access(bridge.endpoint.socketPath), /ENOENT/);
    }
  });
}

test("PTC bridge enforces bearer auth, allowlist, grants, input validation, and budgets", async (context) => {
  const fixture = await createFixture(context);
  const bridge = await startPtcBridge({
    authorization: fixture.authorization,
    broker: fixture.broker,
    enabledSourceIds: ["pubmed", "pdb"],
    grantedToolKeys: ["pubmed:search"],
    limits: { maxBatchSize: 2, maxCalls: 1, maxRequestBodyBytes: 512, maxTotalResponseBytes: 100_000 },
    parentToolCallId: "shell-guard",
    projectId: fixture.project.id,
    registry: fixture.registry,
    sessionId: fixture.session.id,
    transport: { kind: "tcp" },
    turnId: "turn-guard",
  });
  context.after(() => bridge.close());

  // Missing and wrong bearer tokens.
  assert.equal((await sendRequest(bridge.endpoint, "GET", "/v1/tools")).status, 401);
  assert.equal((await sendRequest(bridge.endpoint, "GET", "/v1/tools", { token: "wrong-token" })).status, 401);

  // artifact-plan, custom MCP, and ungranted built-in tools are denied.
  for (const [sourceId, toolId] of [
    ["pubmed", "prepare_paper_download"],
    ["custom-mcp", "run"],
    ["pdb", "lookup_structure"],
  ]) {
    const res = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
      body: JSON.stringify({ arguments: {}, sourceId, toolId }),
      token: bridge.token,
    });
    assert.equal(res.status, 403, `${sourceId}:${toolId} must be denied`);
    assert.equal((JSON.parse(res.body) as { error: { code: string } }).error.code, "TOOL_NOT_ALLOWED");
  }

  // Invalid JSON and oversized body.
  const badJson = await sendRequest(bridge.endpoint, "POST", "/v1/call", { body: "{bad", token: bridge.token });
  assert.equal(badJson.status, 400);
  const tooLarge = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "x".repeat(1024) }, sourceId: "pubmed", toolId: "search" }),
    token: bridge.token,
  });
  assert.equal(tooLarge.status, 413);

  // Oversized batch rejected before execution.
  const bigBatch = await sendRequest(bridge.endpoint, "POST", "/v1/batch", {
    body: JSON.stringify({
      calls: [
        { arguments: { query: "a" }, sourceId: "pubmed", toolId: "search" },
        { arguments: { query: "b" }, sourceId: "pubmed", toolId: "search" },
        { arguments: { query: "c" }, sourceId: "pubmed", toolId: "search" },
      ],
    }),
    token: bridge.token,
  });
  assert.equal(bigBatch.status, 400);

  // First call consumes maxCalls=1; second fails with CALL_BUDGET_EXCEEDED.
  const ok = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "allowed" }, sourceId: "pubmed", toolId: "search" }),
    token: bridge.token,
  });
  assert.equal(ok.status, 200);
  const over = await sendRequest(bridge.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "blocked" }, sourceId: "pubmed", toolId: "search" }),
    token: bridge.token,
  });
  assert.equal(over.status, 429);
  assert.equal((JSON.parse(over.body) as { error: { code: string } }).error.code, "CALL_BUDGET_EXCEEDED");
});

test("PTC bridge enforces response byte budget and aborts cleanly on parent signal", async (context) => {
  const fixture = await createFixture(context);
  const tinyBudget = await startPtcBridge({
    authorization: fixture.authorization,
    broker: fixture.broker,
    enabledSourceIds: ["pubmed"],
    limits: { maxTotalResponseBytes: 50 },
    parentToolCallId: "shell-bytes",
    projectId: fixture.project.id,
    registry: fixture.registry,
    sessionId: fixture.session.id,
    transport: { kind: "tcp" },
    turnId: "turn-bytes",
  });
  context.after(() => tinyBudget.close());

  const overBytes = await sendRequest(tinyBudget.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "tiny" }, sourceId: "pubmed", toolId: "search" }),
    token: tinyBudget.token,
  });
  assert.equal(overBytes.status, 413);
  assert.equal((JSON.parse(overBytes.body) as { error: { code: string } }).error.code, "RESPONSE_BUDGET_EXCEEDED");

  // Cancellation propagation on parent AbortSignal + Unix socket cleanup.
  fixture.setInvokeDelayMs(5_000);
  const controller = new AbortController();
  const cancellable = await startPtcBridge({
    authorization: fixture.authorization,
    broker: fixture.broker,
    enabledSourceIds: ["pubmed"],
    parentToolCallId: "shell-cancel",
    projectId: fixture.project.id,
    registry: fixture.registry,
    sessionId: fixture.session.id,
    signal: controller.signal,
    transport: { kind: "unix", socketDir: join(fixture.dataDir, "ptc-c") },
    turnId: "turn-cancel",
  });
  const pending = sendRequest(cancellable.endpoint, "POST", "/v1/call", {
    body: JSON.stringify({ arguments: { query: "slow" }, sourceId: "pubmed", toolId: "search" }),
    token: cancellable.token,
  }).catch(() => ({ body: "", status: 0 }));
  await new Promise((r) => setTimeout(r, 80));
  controller.abort(new Error("parent cancelled"));
  await pending;
  await cancellable.close();
  assert.equal(cancellable.stats().closed, true);
  if (cancellable.endpoint.kind === "unix") {
    await assert.rejects(() => access(cancellable.endpoint.socketPath), /ENOENT/);
  }
});

test("PTC bridge rejects Unix socket paths exceeding sun_path limit", async (context) => {
  const fixture = await createFixture(context);
  await assert.rejects(
    () => startPtcBridge({
      authorization: fixture.authorization,
      broker: fixture.broker,
      enabledSourceIds: ["pubmed"],
      parentToolCallId: "shell-long",
      projectId: fixture.project.id,
      registry: fixture.registry,
      sessionId: fixture.session.id,
      transport: { kind: "unix", socketDir: join(fixture.dataDir, "a".repeat(120)) },
      turnId: "turn-long",
    }),
    /exceeds 100 bytes/,
  );
});
