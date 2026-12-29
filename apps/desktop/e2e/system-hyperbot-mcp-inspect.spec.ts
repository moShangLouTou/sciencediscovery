// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-05 real Control API + real Hyperbot sidecar MCP connection test,
 *   tool catalog discovery, explicit inspector invocation, UI Try it execution,
 *   enabled AND selected double-condition intersection, timeout/disconnect/oversized-output
 *   degradation & recovery, in-session configuration request card loop, inspector isolation,
 *   catalog reload, and cold restartApi() invocation persistence.
 * Cases: E2E-M12-05-12, E2E-M12-05-13, E2E-M12-05-14, E2E-M12-05-15, E2E-M12-05-16,
 *   E2E-M12-05-17, E2E-M12-05-18, E2E-M12-05-19, E2E-M12-05-20, E2E-M12-05-21a,
 *   E2E-M12-05-21b, E2E-M12-05-22, E2E-M12-05-23, E2E-M12-05-24, E2E-M12-05-25,
 *   E2E-M12-05-26.
 * Steps:
 *   1. Launch real Control API and real Hyperbot sidecar against an isolated dataDir.
 *   2. Verify /api/mcp/sources/* catalog & /test match discovered Echo tools and /inspect
 *      invokes tools while persisting invocation records.
 *   3. Verify UI Try it and all 3 double-condition combinations (enabled AND selected)
 *      against live Hyperbot tool discovery.
 *   4. Inject timeout, socket disconnect, and >5MB oversized output and verify typed errors
 *      and recovery without crashing the API.
 *   5. Drive in-session connector.enable configuration request card (Cancel & Confirm)
 *      through the real Desktop UI and verify Hyperbot gains access only after Confirm.
 *   6. Verify /inspect does not mutate enabledConnectorIds, /sources/reload keeps readiness,
 *      and invocation records survive cold restartApi().
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and local MCP fixtures.
 * Type: mocked
 * LLM: Deterministic local loopback OpenAI-compatible wire stub only.
 * WebSearch: none
 * PaperSources: none
 * MCP: Local SDK STDIO Echo and owned loopback Streamable HTTP fault fixtures.
 * OtherExternal: none
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated temporary dataDir and loopback servers; all created entities cleaned up in finally.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { ConfigurationRequestView } from "@sciencediscovery/schema";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }); }, { scope: "worker" }],
});

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"];
const ECHO_SCRIPT = resolve("test/fixtures/mcp-echo.mjs");

interface ServerRow {
  id: string;
  name: string;
  enabled: boolean;
  status: string;
  error?: string;
  tools: Array<{ name: string; description?: string }>;
}

function echoToolName(serverId: string): string {
  const hash = createHash("sha256").update("echo").digest("hex").slice(0, 8);
  return `mcp__${serverId.replace(/[^A-Za-z0-9_-]/g, "_")}__echo_${hash}`;
}

async function rawApi(product: Product, path: string, method = "GET", body?: unknown, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${product.token}`, ...extraHeaders };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${product.origin}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text };
}

async function deleteServerSafe(product: Product, id?: string) {
  if (!id) return;
  await rawApi(product, `/api/mcp/servers/${id}`, "DELETE").catch(() => undefined);
}

async function waitForTools(product: Product, serverId: string, count: number) {
  await expect.poll(async () => {
    const list = (await product.api("/api/mcp/servers")) as ServerRow[];
    const tools = list.find((s) => s.id === serverId)?.tools.length ?? -1;
    const status = (await product.api(`/api/mcp/sources/${serverId}/status`)) as { status: string };
    return tools === count && status.status === "ready";
  }, { timeout: 30_000 }).toBe(true);
}

type FaultMcpServer = {
  url: string;
  mode: "ok" | "slow" | "drop" | "huge";
  calls: number;
  close: () => Promise<void>;
};

async function startFaultMcpServer(): Promise<FaultMcpServer> {
  const state: FaultMcpServer = { url: "", mode: "ok", calls: 0, close: async () => undefined };
  const server: Server = createServer(async (req, res) => {
    if (req.method === "DELETE") { res.writeHead(200).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const { id, method, params } = JSON.parse(raw) as { id?: unknown; method: string; params?: Record<string, unknown> };
    if (id === undefined) { res.writeHead(202).end(); return; }

    if (method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fault-mcp", version: "1.0.0" } },
      }));
      return;
    }
    if (method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [{ name: "ping_fault", description: "Controlled fault injection tool", inputSchema: { type: "object", properties: { tag: { type: "string" } } } }],
        },
      }));
      return;
    }
    if (method === "tools/call") {
      state.calls += 1;
      if (state.mode === "slow") {
        await new Promise((r) => setTimeout(r, 2_800));
      } else if (state.mode === "drop") {
        req.socket.destroy();
        return;
      } else if (state.mode === "huge") {
        const big = "X".repeat(5_200_000);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: big }] },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `PONG:${String((params?.arguments as Record<string, unknown> | undefined)?.tag ?? "ok")}` }] },
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" },
    }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  state.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return state;
}

type ToolWireStub = {
  baseUrl: string;
  offeredTools: Set<string>;
  toolMessages: string[];
  plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  reset: () => void;
  close: () => Promise<void>;
};

async function startToolWireStub(): Promise<ToolWireStub> {
  const offeredTools = new Set<string>();
  const toolMessages: string[] = [];
  const plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "m12-05-wire" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (Array.isArray(body.tools)) {
      for (const tool of body.tools as Array<{ function?: { name?: string } }>) {
        if (tool.function?.name) offeredTools.add(tool.function.name);
      }
    }
    const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
    for (const msg of messages) {
      if (msg.role === "tool") toolMessages.push(typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content));
    }
    if (body.stream) {
      const planned = plannedToolCalls[0];
      if (planned) {
        try {
          if (replyWithDiscovery(body, [planned.name], response)) return;
        } catch {
          plannedToolCalls.shift();
          response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          response.write(`data: ${JSON.stringify({
            id: "m12-05-missing",
            object: "chat.completion.chunk",
            model: "m12-05-wire",
            choices: [{ index: 0, delta: { role: "assistant", content: "TOOL_UNAVAILABLE" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
          })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const tool = plannedToolCalls.shift();
      if (tool) {
        response.write(`data: ${JSON.stringify({
          id: `call-${randomUUID().slice(0, 6)}`,
          object: "chat.completion.chunk",
          model: "m12-05-wire",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: `tc-${randomUUID().slice(0, 6)}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      response.write(`data: ${JSON.stringify({
        id: "m12-05-done",
        object: "chat.completion.chunk",
        model: "m12-05-wire",
        choices: [{ index: 0, delta: { role: "assistant", content: "WIRE_DONE" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "m12-05-nonstream",
      choices: [{ message: { role: "assistant", content: "READY" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    offeredTools,
    toolMessages,
    plannedToolCalls,
    reset: () => { offeredTools.clear(); toolMessages.length = 0; plannedToolCalls.length = 0; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function createWireSession(product: Product, stub: ToolWireStub, connectorIds: string[], label: string) {
  const model = (await product.api("/api/models", {
    name: `M12-05 ${label} ${randomUUID().slice(0, 6)}`,
    apiProtocol: "openai-chat-completions",
    apiVariant: "openai",
    apiToken: "m12-05-wire-token",
    baseUrl: stub.baseUrl,
    model: "m12-05-wire",
  })) as { id: string };
  const project = (await product.api("/api/projects", { name: `M12-05-${label}-${randomUUID().slice(0, 6)}` })) as {
    project: { id: string };
    firstSession: { id: string };
  };
  const sessionId = project.firstSession.id;
  await product.api(`/api/sessions/${sessionId}`, {
    title: `M12-05-${label}-${randomUUID().slice(0, 6)}`,
    modelId: model.id,
    enabledConnectorIds: connectorIds,
  }, "PATCH");
  await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");
  return { modelId: model.id, projectId: project.project.id, sessionId, title: label };
}

async function runTurn(product: Product, sessionId: string, content: string): Promise<string> {
  const run = (await product.api(`/api/sessions/${sessionId}/runs`, { content })) as { id: string };
  let status = "";
  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as Array<{ id: string; status: string }>;
    status = runs.find((r) => r.id === run.id)?.status ?? "";
    return status;
  }, { timeout: 60_000 }).toMatch(/^(completed|failed|cancelled)$/);
  return status;
}

async function cleanupSession(product: Product, ref?: { modelId: string; projectId: string }) {
  if (!ref) return;
  await rawApi(product, `/api/projects/${ref.projectId}`, "DELETE", { confirmationId: ref.projectId }).catch(() => undefined);
  await rawApi(product, `/api/models/${ref.modelId}`, "DELETE").catch(() => undefined);
}

test.describe("M12-05 real Control API & Hyperbot MCP test, inspect, faults & config cards", { tag }, () => {
  test.describe.configure({ mode: "serial" });

  test("E2E-M12-05-12 /api/mcp/sources/* catalog endpoints align with POST /test discovered tools", async ({ product }) => {
    let serverId: string | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `CatEcho ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      const tested = (await product.api(`/api/mcp/servers/${serverId}/test`, {}, "POST")) as ServerRow;
      expect(tested.status).toBe("ready");
      expect(tested.tools.map((t) => t.name).sort()).toEqual(["add_numbers", "echo"]);

      const sources = (await product.api("/api/mcp/sources")) as Array<{ manifest: { id: string }; status: { status: string } }>;
      expect(sources.some((s) => s.manifest.id === serverId)).toBe(true);
      const sourceDetail = (await product.api(`/api/mcp/sources/${serverId}`)) as { manifest: { id: string }; status: { status: string } };
      expect(sourceDetail.manifest.id).toBe(serverId);
      await expect.poll(async () => {
        const status = (await product.api(`/api/mcp/sources/${serverId}/status`)) as { status: string };
        return status.status;
      }, { timeout: 20_000 }).toBe("ready");
      const tools = (await product.api(`/api/mcp/sources/${serverId}/tools`)) as Array<{ mcpToolName: string }>;
      expect(tools.map((t) => t.mcpToolName).sort()).toEqual(["add_numbers", "echo"]);
    } finally {
      await deleteServerSafe(product, serverId);
    }
  });

  test("E2E-M12-05-13 POST /inspect invokes echo and add_numbers and persists invocation records", async ({ product }) => {
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `InspectEcho ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);
      ref = await createWireSession(product, stub, [], "inspect");

      const echoRes = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "echo", input: { text: "inspecthello" },
      });
      expect(echoRes.status).toBe(200);
      expect(echoRes.body.ok).toBe(true);
      expect(JSON.stringify(echoRes.body.result)).toContain("INSPECTHELLO");

      const addRes = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "add_numbers", input: { a: 17, b: 25 },
      });
      expect(addRes.status).toBe(200);
      expect(addRes.body.ok).toBe(true);
      expect(JSON.stringify(addRes.body.result)).toContain("42");

      const invocations = (await product.api(`/api/sessions/${ref.sessionId}/mcp/invocations`)) as Array<{ id: string; mcpToolName: string; status: string }>;
      expect(invocations.some((i) => i.id === echoRes.body.invocationId && i.mcpToolName === "echo" && i.status === "succeeded")).toBe(true);
      expect(invocations.some((i) => i.id === addRes.body.invocationId && i.mcpToolName === "add_numbers" && i.status === "succeeded")).toBe(true);
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-05-14 UI Try it opens a fresh bound session and executes live Hyperbot echo", async ({ page, product, openSettings }) => {
    test.setTimeout(120_000);
    const name = `TryLive ${randomUUID().slice(0, 6)}`;
    const marker = `trylive${randomUUID().slice(0, 6)}`;
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let modelId: string | undefined;
    let createdSession: { id: string; projectId: string } | undefined;
    try {
      const model = (await product.api("/api/models", {
        name: `M12-05 try ${randomUUID().slice(0, 6)}`,
        apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "t",
        baseUrl: stub.baseUrl, model: "m12-05-wire",
      })) as { id: string };
      modelId = model.id;
      const before = (await product.api("/api/settings")) as { overrides: Record<string, unknown> };
      await product.api("/api/settings", { ...before.overrides, modelId }, "PUT");

      const created = (await product.api("/api/mcp/servers", {
        name, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);

      const dialog = await openSettings("MCP servers");
      const card = dialog.locator(".mcp-server-card").filter({ hasText: name });
      const createdPromise = page.waitForResponse((res) => res.request().method() === "POST" && /\/api\/projects\/[^/]+\/sessions$/.test(new URL(res.url()).pathname));
      await card.getByRole("button", { name: `More actions for ${name}`, exact: true }).click();
      await card.getByRole("menuitem", { name: "Try it", exact: true }).click();
      createdSession = (await (await createdPromise).json()) as { id: string; projectId: string };
      await expect(dialog).toBeHidden();

      await product.api(`/api/sessions/${createdSession.id}`, { title: `Try-${marker}`, modelId }, "PATCH");
      await product.api(`/api/sessions/${createdSession.id}`, { approvalMode: "always_allow" }, "PATCH");

      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: marker } });
      const status = await runTurn(product, createdSession.id, `Echo ${marker}`);
      expect(status).toBe("completed");
      expect(stub.toolMessages.join("\n")).toContain(marker.toUpperCase());
    } finally {
      if (createdSession) await rawApi(product, `/api/sessions/${createdSession.id}`, "DELETE", { confirmationId: createdSession.id }).catch(() => undefined);
      if (modelId) await rawApi(product, `/api/models/${modelId}`, "DELETE").catch(() => undefined);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-05-15 double-condition: enabled=true AND selected=false blocks Hyperbot tool call", async ({ product }) => {
    test.setTimeout(90_000);
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `EnNoSel ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);

      ref = await createWireSession(product, stub, [], "en-nosel");
      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: "mustnotrun1" } });
      await runTurn(product, ref.sessionId, "Try unselected enabled server");
      expect(stub.offeredTools.has(echoToolName(serverId))).toBe(false);
      expect(stub.toolMessages.join("\n")).not.toContain("MUSTNOTRUN1");
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-05-16 double-condition: enabled=false AND selected=true blocks Hyperbot tool call", async ({ product }) => {
    test.setTimeout(90_000);
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `DisSel ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: false, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;

      ref = await createWireSession(product, stub, [serverId], "dis-sel");
      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: "mustnotrun2" } });
      await runTurn(product, ref.sessionId, "Try selected disabled server");
      expect(stub.offeredTools.has(echoToolName(serverId))).toBe(false);
      expect(stub.toolMessages.join("\n")).not.toContain("MUSTNOTRUN2");
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-05-17 double-condition: enabled=true AND selected=true allows Hyperbot tool call", async ({ product }) => {
    test.setTimeout(90_000);
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `EnSel ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);

      const marker = `bothon${randomUUID().slice(0, 6)}`;
      ref = await createWireSession(product, stub, [serverId], "en-sel");
      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: marker } });
      const status = await runTurn(product, ref.sessionId, `Call echo with ${marker}`);
      expect(status).toBe("completed");
      expect(stub.toolMessages.join("\n")).toContain(marker.toUpperCase());
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-05-18 inspect and source endpoints reject disabled, unknown, and missing targets", async ({ product }) => {
    const stub = await startToolWireStub();
    let disabledId: string | undefined;
    let enabledId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const dis = (await product.api("/api/mcp/servers", {
        name: `DisInsp ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: false, timeoutSeconds: 10,
      })) as ServerRow;
      const en = (await product.api("/api/mcp/servers", {
        name: `EnInsp ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 10,
      })) as ServerRow;
      disabledId = dis.id;
      enabledId = en.id;
      await waitForTools(product, enabledId, 2);
      ref = await createWireSession(product, stub, [], "insp-err");

      expect((await rawApi(product, `/api/mcp/servers/${disabledId}/inspect`, "POST", { sessionId: ref.sessionId, toolName: "echo", input: { text: "x" } })).status).toBe(400);
      expect((await rawApi(product, `/api/mcp/servers/${enabledId}/inspect`, "POST", { sessionId: ref.sessionId, toolName: "no_such_tool", input: {} })).status).toBe(400);
      expect((await rawApi(product, `/api/mcp/servers/${enabledId}/inspect`, "POST", { sessionId: "no-such-session", toolName: "echo", input: {} })).status).toBe(400);
      expect((await rawApi(product, `/api/mcp/servers/custom-000000000000/inspect`, "POST", { sessionId: ref.sessionId, toolName: "echo", input: {} })).status).toBe(404);
      expect((await rawApi(product, "/api/mcp/sources/no-such-source")).status).toBe(404);
      expect((await rawApi(product, "/api/mcp/sources/no-such-source/tools")).status).toBe(404);
      expect((await rawApi(product, "/api/mcp/sources/no-such-source/status")).status).toBe(404);
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, disabledId);
      await deleteServerSafe(product, enabledId);
      await stub.close();
    }
  });

  test("E2E-M12-05-19 inspect preserves isError tool failure and records failed invocation", async ({ product }) => {
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `ErrInsp ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 10,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);
      ref = await createWireSession(product, stub, [], "insp-tool-err");

      const res = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "echo", input: { text: "error" },
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toContain("Requested fixture error");

      const invocations = (await product.api(`/api/sessions/${ref.sessionId}/mcp/invocations`)) as Array<{ id: string; status: string }>;
      const record = invocations.find((i) => i.id === res.body.invocationId);
      expect(record).toBeDefined();
      expect(record!.status).not.toBe("succeeded");
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-05-20 concurrent POST /test calls serialize cleanly and return consistent tools", async ({ product }) => {
    let serverId: string | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `ConcTest ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: false, timeoutSeconds: 10,
      })) as ServerRow;
      serverId = created.id;
      const results = await Promise.all([1, 2].map(() => rawApi(product, `/api/mcp/servers/${serverId}/test`, "POST", {})));
      for (const r of results) {
        expect(r.status).toBe(200);
        expect(r.body.tools.map((t: { name: string }) => t.name).sort()).toEqual(["add_numbers", "echo"]);
      }
    } finally {
      await deleteServerSafe(product, serverId);
    }
  });

  test("E2E-M12-05-21a timeout degradation fails cleanly and next fast call recovers", async ({ product }) => {
    test.setTimeout(90_000);
    const fault = await startFaultMcpServer();
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `SlowMCP ${randomUUID().slice(0, 6)}`, transport: "http", url: fault.url,
        enabled: true, timeoutSeconds: 1,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 1);
      await rawApi(product, "/api/mcp/sources/reload", "POST", {});
      // Let any queued background refresh from preceding mutations drain before asserting timeout class.
      await new Promise((r) => setTimeout(r, 800));
      ref = await createWireSession(product, stub, [], "timeout");

      fault.mode = "slow";
      const slowRes = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "ping_fault", input: { tag: "slow" },
      });
      expect(slowRes.status).toBe(200);
      expect(slowRes.body.ok).toBe(false);
      expect(String(slowRes.body.error)).toMatch(/timeout|timed out|deadline/i);

      fault.mode = "ok";
      const fastRes = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "ping_fault", input: { tag: "recovered" },
      });
      expect(fastRes.status).toBe(200);
      expect(fastRes.body.ok).toBe(true);
      expect(JSON.stringify(fastRes.body.result)).toContain("PONG:recovered");
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await fault.close();
      await stub.close();
    }
  });

  test("E2E-M12-05-21b mutating an unrelated MCP server does not abort an in-flight call on a healthy server", async ({ product }) => {
    test.fail(true, "Known bug #3015: McpNodeClient.reload() calls closeAll('catalog_reload'), aborting unrelated in-flight MCP calls");
    test.setTimeout(90_000);
    const fault = await startFaultMcpServer();
    const stub = await startToolWireStub();
    let serverAId: string | undefined;
    let serverBId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const a = (await product.api("/api/mcp/servers", {
        name: `HealthyA ${randomUUID().slice(0, 6)}`, transport: "http", url: fault.url,
        enabled: true, timeoutSeconds: 10,
      })) as ServerRow;
      serverAId = a.id;
      await waitForTools(product, serverAId, 1);
      ref = await createWireSession(product, stub, [], "reload-abort");

      fault.mode = "slow";
      const inFlight = rawApi(product, `/api/mcp/servers/${serverAId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "ping_fault", input: { tag: "survives" },
      });
      // Give the slow tool call time to enter flight, then mutate an unrelated MCP server.
      await new Promise((r) => setTimeout(r, 400));
      const b = (await product.api("/api/mcp/servers", {
        name: `UnrelatedB ${randomUUID().slice(0, 6)}`, transport: "http", url: "http://127.0.0.1:1/unused",
        enabled: false, timeoutSeconds: 3,
      })) as ServerRow;
      serverBId = b.id;
      await deleteServerSafe(product, serverBId);
      serverBId = undefined;

      const settled = await inFlight;
      expect(settled.status).toBe(200);
      expect(settled.body.ok, `in-flight error: ${String(settled.body.error)}`).toBe(true);
      expect(JSON.stringify(settled.body.result)).toContain("PONG:survives");
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverBId);
      await deleteServerSafe(product, serverAId);
      await fault.close();
      await stub.close();
    }
  });

  test("E2E-M12-05-22 mid-call socket disconnect fails cleanly and recovers once server responds", async ({ product }) => {
    test.setTimeout(90_000);
    const fault = await startFaultMcpServer();
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `DropMCP ${randomUUID().slice(0, 6)}`, transport: "http", url: fault.url,
        enabled: true, timeoutSeconds: 5,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 1);
      ref = await createWireSession(product, stub, [], "disconnect");

      fault.mode = "drop";
      const dropRes = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "ping_fault", input: { tag: "drop" },
      });
      expect(dropRes.status).toBe(200);
      expect(dropRes.body.ok).toBe(false);
      expect(String(dropRes.body.error).length).toBeGreaterThan(0);

      fault.mode = "ok";
      const okRes = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "ping_fault", input: { tag: "afterdrop" },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.body.ok).toBe(true);
      expect(JSON.stringify(okRes.body.result)).toContain("PONG:afterdrop");
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await fault.close();
      await stub.close();
    }
  });

  test("E2E-M12-05-23 oversized (>5MB) MCP output rejects with RESPONSE_TOO_LARGE without crashing API", async ({ product }) => {
    test.setTimeout(90_000);
    const fault = await startFaultMcpServer();
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `HugeMCP ${randomUUID().slice(0, 6)}`, transport: "http", url: fault.url,
        enabled: true, timeoutSeconds: 10,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 1);
      ref = await createWireSession(product, stub, [], "oversized");

      fault.mode = "huge";
      const hugeRes = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "ping_fault", input: { tag: "huge" },
      });
      expect(hugeRes.status).toBe(200);
      expect(hugeRes.body.ok).toBe(false);
      expect(String(hugeRes.body.error)).toContain("RESPONSE_TOO_LARGE");

      fault.mode = "ok";
      const smallRes = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "ping_fault", input: { tag: "small" },
      });
      expect(smallRes.status).toBe(200);
      expect(smallRes.body.ok).toBe(true);
      expect(JSON.stringify(smallRes.body.result)).toContain("PONG:small");
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await fault.close();
      await stub.close();
    }
  });

  test("E2E-M12-05-24 in-session connector.enable configuration card cancels then confirms and unlocks Hyperbot call", async ({ page, product, workspace }) => {
    test.setTimeout(120_000);
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    try {
      const name = `CfgCard ${randomUUID().slice(0, 6)}`;
      const created = (await product.api("/api/mcp/servers", {
        name, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);

      const model = (await product.api("/api/models", {
        name: `M12-05 cfg ${randomUUID().slice(0, 6)}`,
        apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "m12-05-wire-token",
        baseUrl: stub.baseUrl, model: "m12-05-wire",
      })) as { id: string };
      const sessionId = workspace.sessionId;
      const sessionTitle = `CfgCardSession-${randomUUID().slice(0, 6)}`;
      await product.api(`/api/sessions/${sessionId}`, { title: sessionTitle, modelId: model.id, enabledConnectorIds: [] }, "PATCH");
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");

      try {
        // Propose connector.enable via real API, then cancel in Desktop UI.
        const first = await rawApi(product, `/api/sessions/${sessionId}/configuration-requests`, "POST", {
          protocolVersion: 3, capabilityId: "connector.enable", values: { connectorId: serverId },
        }, { "Idempotency-Key": randomUUID() });
        expect([200, 201]).toContain(first.status);
        const firstReq = first.body as ConfigurationRequestView;

        await page.reload();
        await page.locator(".side-session-name").filter({ hasText: sessionTitle }).click();
        const card = page.locator(".desktop-configuration .conversation-configuration-card");
        await expect(card).toBeVisible({ timeout: 20_000 });
        await card.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(card).toHaveCount(0);

        const afterCancel = (await product.api(`/api/sessions/${sessionId}/settings`)) as { effective: { enabledConnectorIds: string[] } };
        expect(afterCancel.effective.enabledConnectorIds).not.toContain(serverId);
        const firstState = (await product.api(`/api/sessions/${sessionId}/configuration-requests/${firstReq.id}`)) as ConfigurationRequestView;
        expect(firstState.state).toBe("dismissed");

        // Propose again and Confirm in Desktop UI.
        const second = await rawApi(product, `/api/sessions/${sessionId}/configuration-requests`, "POST", {
          protocolVersion: 3, capabilityId: "connector.enable", values: { connectorId: serverId },
        }, { "Idempotency-Key": randomUUID() });
        expect([200, 201]).toContain(second.status);

        await page.reload();
        await page.locator(".side-session-name").filter({ hasText: sessionTitle }).click();
        await expect(card).toBeVisible({ timeout: 20_000 });
        await card.getByRole("button", { name: "Confirm", exact: true }).click();
        await expect(card).toHaveCount(0);

        const afterConfirm = (await product.api(`/api/sessions/${sessionId}/settings`)) as { effective: { enabledConnectorIds: string[] } };
        expect(afterConfirm.effective.enabledConnectorIds).toContain(serverId);

        // Now Hyperbot can invoke the connector!
        const marker = `cfgok${randomUUID().slice(0, 6)}`;
        stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: marker } });
        const status = await runTurn(product, sessionId, `Call echo with ${marker}`);
        expect(status).toBe("completed");
        expect(stub.toolMessages.join("\n")).toContain(marker.toUpperCase());
      } finally {
        await rawApi(product, `/api/models/${model.id}`, "DELETE").catch(() => undefined);
      }
    } finally {
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-05-25 explicit /inspect does not mutate session enabledConnectorIds", async ({ product }) => {
    test.setTimeout(90_000);
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `NoMutate ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);
      ref = await createWireSession(product, stub, [], "no-mutate");

      const insp = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "echo", input: { text: "manualok" },
      });
      expect(insp.body.ok).toBe(true);

      const settings = (await product.api(`/api/sessions/${ref.sessionId}/settings`)) as { effective: { enabledConnectorIds: string[] } };
      expect(settings.effective.enabledConnectorIds).not.toContain(serverId);

      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: "agentshouldnot" } });
      await runTurn(product, ref.sessionId, "Agent should not see unselected inspected server");
      expect(stub.offeredTools.has(echoToolName(serverId))).toBe(false);
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-05-26 /sources/reload preserves readiness and invocations persist across cold restartApi()", async ({ product }) => {
    test.setTimeout(120_000);
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let ref: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `ReloadInv ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);
      ref = await createWireSession(product, stub, [], "reload-inv");

      const insp = await rawApi(product, `/api/mcp/servers/${serverId}/inspect`, "POST", {
        sessionId: ref.sessionId, toolName: "echo", input: { text: "persistinv" },
      });
      expect(insp.body.ok).toBe(true);
      const invocationId = insp.body.invocationId as string;

      const reloaded = await rawApi(product, "/api/mcp/sources/reload", "POST", {});
      expect(reloaded.status).toBe(200);
      const statusAfterReload = (await product.api(`/api/mcp/sources/${serverId}/status`)) as { status: string };
      expect(statusAfterReload.status).toBe("ready");

      await product.restartApi();

      const invocations = (await product.api(`/api/sessions/${ref.sessionId}/mcp/invocations`)) as Array<{ id: string; status: string }>;
      expect(invocations.some((i) => i.id === invocationId && i.status === "succeeded")).toBe(true);
    } finally {
      await cleanupSession(product, ref);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });
});
