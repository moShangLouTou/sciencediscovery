// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-04 real Control API + real Hyperbot sidecar custom MCP server
 *   CRUD, JSON import normalization, live enable/disable/delete tool visibility in Hyperbot,
 *   validation & duplicate rejection, concurrency race, fault isolation, error diagnostic
 *   redaction, encrypted secret retention/rotation, auth boundaries, cross-session isolation,
 *   and cold restartApi() persistence.
 * Cases: E2E-M12-04-15, E2E-M12-04-16, E2E-M12-04-17, E2E-M12-04-18, E2E-M12-04-19,
 *   E2E-M12-04-20, E2E-M12-04-21, E2E-M12-04-22, E2E-M12-04-23, E2E-M12-04-24,
 *   E2E-M12-04-25, E2E-M12-04-26, E2E-M12-04-27, E2E-M12-04-28.
 * Steps:
 *   1. Launch real Control API and real Hyperbot sidecar against an isolated dataDir.
 *   2. Exercise UI manual STDIO creation, test, enable, default selection, and live Hyperbot echo.
 *   3. Disable/re-enable and delete servers verifying live Hyperbot tool visibility updates.
 *   4. Verify import normalization, duplicate/validation 400s, ID 404/405, concurrent create race,
 *      fault isolation, secret redaction in diagnostics and encrypted disk storage, 401 auth,
 *      cross-session isolation, and cold restartApi() persistence.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and local MCP Echo fixtures.
 * Type: mocked
 * LLM: Deterministic local loopback OpenAI-compatible wire stub only.
 * WebSearch: none
 * PaperSources: none
 * MCP: Local SDK STDIO and loopback HTTP fault fixtures.
 * OtherExternal: none
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated temporary dataDir and loopback servers; all created entities deleted in finally.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { readStoredMcpSecrets } from "../../../test/helpers/mcp-secrets.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }); }, { scope: "worker" }],
});

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"];
const ECHO_SCRIPT = resolve("test/fixtures/mcp-echo.mjs");

interface ServerRow {
  id: string;
  name: string;
  description: string;
  transport: string;
  command: string;
  args: string[];
  cwd: string;
  url: string;
  enabled: boolean;
  timeoutSeconds: number;
  status: string;
  error?: string;
  env: Record<string, null>;
  headers: Record<string, null>;
  tools: Array<{ name: string }>;
}

function echoToolName(serverId: string): string {
  const hash = createHash("sha256").update("echo").digest("hex").slice(0, 8);
  return `mcp__${serverId.replace(/[^A-Za-z0-9_-]/g, "_")}__echo_${hash}`;
}

async function rawMcp(product: Product, path: string, method = "GET", body?: unknown, token: string | null = product.token) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${product.origin}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text };
}

async function deleteServerSafe(product: Product, id: string | undefined) {
  if (!id) return;
  await rawMcp(product, `/api/mcp/servers/${id}`, "DELETE").catch(() => undefined);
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
      response.end(JSON.stringify({ data: [{ id: "m12-04-wire" }] }));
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
      if (msg.role === "tool") {
        toolMessages.push(typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content));
      }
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
            id: "m12-04-missing-tool",
            object: "chat.completion.chunk",
            model: "m12-04-wire",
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
          model: "m12-04-wire",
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
        id: "m12-04-done",
        object: "chat.completion.chunk",
        model: "m12-04-wire",
        choices: [{ index: 0, delta: { role: "assistant", content: "WIRE_DONE" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "m12-04-nonstream",
      choices: [{ message: { role: "assistant", content: "READY" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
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
    name: `M12-04 ${label} ${randomUUID().slice(0, 6)}`,
    apiProtocol: "openai-chat-completions",
    apiVariant: "openai",
    apiToken: "m12-04-wire-token",
    baseUrl: stub.baseUrl,
    model: "m12-04-wire",
  })) as { id: string };
  const project = (await product.api("/api/projects", { name: `M12-04-${label}-${randomUUID().slice(0, 6)}` })) as {
    project: { id: string };
    firstSession: { id: string };
  };
  const sessionId = project.firstSession.id;
  await product.api(`/api/sessions/${sessionId}`, {
    title: `M12-04-${label}-${randomUUID().slice(0, 6)}`,
    modelId: model.id,
    enabledConnectorIds: connectorIds,
  }, "PATCH");
  await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");
  return { modelId: model.id, projectId: project.project.id, sessionId };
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

async function waitForTools(product: Product, serverId: string, count: number) {
  await expect.poll(async () => {
    const list = (await product.api("/api/mcp/servers")) as ServerRow[];
    return list.find((s) => s.id === serverId)?.tools.length ?? -1;
  }, { timeout: 30_000 }).toBe(count);
}

async function cleanupSession(product: Product, ref?: { modelId: string; projectId: string; sessionId: string }) {
  if (!ref) return;
  await rawMcp(product, `/api/projects/${ref.projectId}`, "DELETE", { confirmationId: ref.projectId }).catch(() => undefined);
  await rawMcp(product, `/api/models/${ref.modelId}`, "DELETE").catch(() => undefined);
}

test.describe("M12-04 real Control API & Hyperbot MCP CRUD", { tag }, () => {
  test.describe.configure({ mode: "serial" });

  test("E2E-M12-04-15 creates STDIO server via UI, tests, enables, and calls echo via live Hyperbot", async ({ page, product, openSettings }) => {
    test.setTimeout(120_000);
    const name = `UI Echo ${randomUUID().slice(0, 6)}`;
    const marker = `m1204live${randomUUID().slice(0, 6)}`;
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let sessionRef: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const dialog = await openSettings("MCP servers");
      await dialog.getByRole("button", { name: "Add MCP server", exact: true }).click();
      await dialog.getByRole("menuitem", { name: "Manual entry", exact: true }).click();
      const form = page.getByRole("dialog", { name: "New MCP server", exact: true });
      await form.getByLabel("Name", { exact: true }).fill(name);
      await form.getByLabel("Transport", { exact: true }).selectOption("stdio");
      await form.getByLabel("Command", { exact: true }).fill(process.execPath);
      await form.getByLabel("Arguments", { exact: true }).fill(ECHO_SCRIPT);
      await form.getByRole("button", { name: "Confirm add", exact: true }).click();
      await expect(form).toBeHidden();

      const card = dialog.locator(".mcp-server-card").filter({ hasText: name });
      await expect(card).toBeVisible();
      const created = ((await product.api("/api/mcp/servers")) as ServerRow[]).find((s) => s.name === name)!;
      expect(created.enabled).toBe(false);
      serverId = created.id;

      await card.getByRole("button", { name: "Test", exact: true }).click();
      await expect(card.getByText("2 tools", { exact: true })).toBeVisible({ timeout: 20_000 });

      await card.getByRole("switch", { name: `${name} · Enable service`, exact: true }).click();
      await expect(card.getByRole("switch", { name: `${name} · Enable service`, exact: true })).toBeChecked();
      await waitForTools(product, serverId, 2);

      sessionRef = await createWireSession(product, stub, [serverId], "ui-echo");
      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: marker } });
      const status = await runTurn(product, sessionRef.sessionId, `Call echo with ${marker}`);
      expect(status).toBe("completed");
      expect(stub.toolMessages.join("\n")).toContain(marker.toUpperCase());
    } finally {
      await cleanupSession(product, sessionRef);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-04-16 POST /api/mcp/servers/import normalizes transport/timeout and forces enabled=false", async ({ product }) => {
    const httpName = `Imp HTTP ${randomUUID().slice(0, 6)}`;
    const stdioName = `Imp STDIO ${randomUUID().slice(0, 6)}`;
    const ids: string[] = [];
    try {
      const res = await rawMcp(product, "/api/mcp/servers/import", "POST", {
        mcpServers: {
          [httpName]: { type: "streamable_http", url: "http://127.0.0.1:1/mcp", enabled: true, tool_call_timeout: 42 },
          [stdioName]: { command: process.execPath, args: [ECHO_SCRIPT], enabled: true, timeoutSeconds: 15 },
        },
      });
      expect(res.status).toBe(201);
      const list = res.body as ServerRow[];
      const httpRow = list.find((s) => s.name === httpName)!;
      const stdioRow = list.find((s) => s.name === stdioName)!;
      expect(httpRow).toMatchObject({ transport: "http", enabled: false, timeoutSeconds: 42, status: "disabled" });
      expect(stdioRow).toMatchObject({ transport: "stdio", enabled: false, timeoutSeconds: 15, status: "disabled" });
      ids.push(httpRow.id, stdioRow.id);
    } finally {
      for (const id of ids) await deleteServerSafe(product, id);
    }
  });

  test("E2E-M12-04-17 disabling an enabled MCP blocks Hyperbot calls and re-enabling restores without restart", async ({ page, product, openSettings }) => {
    test.setTimeout(120_000);
    const name = `Toggle Live ${randomUUID().slice(0, 6)}`;
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let sessionRef: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        cwd: "", url: "", description: "", env: {}, headers: {}, enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);

      const dialog = await openSettings("MCP servers");
      const toggle = dialog.locator(".mcp-server-card").filter({ hasText: name })
        .getByRole("switch", { name: `${name} · Enable service`, exact: true });
      await expect(toggle).toBeChecked();
      await toggle.click();
      await expect(toggle).not.toBeChecked();

      sessionRef = await createWireSession(product, stub, [serverId], "toggle-off");
      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: "blockedcheck" } });
      await runTurn(product, sessionRef.sessionId, "Try echo when disabled");
      expect(stub.toolMessages.join("\n")).not.toContain("BLOCKEDCHECK");
      expect(stub.offeredTools.has(echoToolName(serverId))).toBe(false);

      stub.reset();
      await toggle.click();
      await expect(toggle).toBeChecked();
      await waitForTools(product, serverId, 2);

      const marker = `restored${randomUUID().slice(0, 6)}`;
      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: marker } });
      const status = await runTurn(product, sessionRef.sessionId, `Call echo with ${marker}`);
      expect(status).toBe("completed");
      expect(stub.toolMessages.join("\n")).toContain(marker.toUpperCase());
    } finally {
      await cleanupSession(product, sessionRef);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-04-18 deleting an enabled default server cleans global enabledConnectorIds and Hyperbot discovery", async ({ product }) => {
    test.setTimeout(90_000);
    const name = `Del Clean ${randomUUID().slice(0, 6)}`;
    const stub = await startToolWireStub();
    let serverId: string | undefined;
    let sessionRef: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        cwd: "", url: "", description: "", env: {}, headers: {}, enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      serverId = created.id;
      await waitForTools(product, serverId, 2);

      const beforeSettings = (await product.api("/api/settings")) as { overrides: Record<string, unknown>; effective: { enabledConnectorIds: string[] } };
      await product.api("/api/settings", {
        ...beforeSettings.overrides,
        enabledConnectorIds: [...beforeSettings.effective.enabledConnectorIds, serverId],
      }, "PUT");

      sessionRef = await createWireSession(product, stub, [serverId], "del-clean");
      const delRes = await rawMcp(product, `/api/mcp/servers/${serverId}`, "DELETE");
      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ deleted: true });

      const afterSettings = (await product.api("/api/settings")) as { effective: { enabledConnectorIds: string[] } };
      expect(afterSettings.effective.enabledConnectorIds).not.toContain(serverId);
      expect(((await product.api("/api/mcp/servers")) as ServerRow[]).some((s) => s.id === serverId)).toBe(false);

      stub.plannedToolCalls.push({ name: echoToolName(serverId), arguments: { text: "afterdelete" } });
      await runTurn(product, sessionRef.sessionId, "Try echo after delete");
      expect(stub.toolMessages.join("\n")).not.toContain("AFTERDELETE");
      serverId = undefined;
    } finally {
      await cleanupSession(product, sessionRef);
      await deleteServerSafe(product, serverId);
      await stub.close();
    }
  });

  test("E2E-M12-04-19 rejects case-insensitive duplicate names on POST, PUT, and import", async ({ product }) => {
    const baseName = `DupBase ${randomUUID().slice(0, 6)}`;
    const otherName = `DupOther ${randomUUID().slice(0, 6)}`;
    const ids: string[] = [];
    try {
      const a = await rawMcp(product, "/api/mcp/servers", "POST", {
        name: baseName, transport: "http", url: "http://127.0.0.1:1/a", enabled: false, timeoutSeconds: 10,
      });
      const b = await rawMcp(product, "/api/mcp/servers", "POST", {
        name: otherName, transport: "http", url: "http://127.0.0.1:1/b", enabled: false, timeoutSeconds: 10,
      });
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      ids.push(a.body.id, b.body.id);

      const postDup = await rawMcp(product, "/api/mcp/servers", "POST", {
        name: baseName.toUpperCase(), transport: "http", url: "http://127.0.0.1:1/c", enabled: false, timeoutSeconds: 10,
      });
      expect(postDup.status).toBe(400);
      expect(postDup.text).toMatch(/already exists/i);

      const putDup = await rawMcp(product, `/api/mcp/servers/${b.body.id}`, "PUT", {
        name: baseName.toLowerCase(), transport: "http", url: "http://127.0.0.1:1/b", enabled: false, timeoutSeconds: 10,
      });
      expect(putDup.status).toBe(400);

      const impDup = await rawMcp(product, "/api/mcp/servers/import", "POST", {
        mcpServers: { [baseName.toLowerCase()]: { url: "http://127.0.0.1:1/d" } },
      });
      expect(impDup.status).toBe(400);

      const after = (await product.api("/api/mcp/servers")) as ServerRow[];
      expect(after.find((s) => s.id === b.body.id)?.name).toBe(otherName);
    } finally {
      for (const id of ids) await deleteServerSafe(product, id);
    }
  });

  test("E2E-M12-04-20 rejects missing/invalid required fields with HTTP 400", async ({ product }) => {
    const payloads: Array<[string, unknown]> = [
      ["empty name", { name: "   ", transport: "http", url: "http://127.0.0.1:1/mcp" }],
      ["stdio missing command", { name: "NoCmd", transport: "stdio" }],
      ["http invalid url", { name: "BadUrl", transport: "http", url: "ftp://example.test/mcp" }],
      ["url with creds", { name: "CredUrl", transport: "http", url: "https://user:pass@example.test/mcp" }],
      ["url with fragment", { name: "FragUrl", transport: "http", url: "https://example.test/mcp#frag" }],
      ["timeout 0", { name: "T0", transport: "http", url: "http://127.0.0.1:1/mcp", timeoutSeconds: 0 }],
      ["timeout 601", { name: "T601", transport: "http", url: "http://127.0.0.1:1/mcp", timeoutSeconds: 601 }],
      ["timeout float", { name: "TF", transport: "http", url: "http://127.0.0.1:1/mcp", timeoutSeconds: 1.5 }],
      ["bad transport", { name: "BadTr", transport: "grpc", url: "http://127.0.0.1:1/mcp" }],
      ["bad authMode", { name: "BadAuth", transport: "http", url: "http://127.0.0.1:1/mcp", authMode: "basic" }],
    ];
    for (const [label, body] of payloads) {
      const res = await rawMcp(product, "/api/mcp/servers", "POST", body);
      expect(res.status, label).toBe(400);
    }
    const emptyImp = await rawMcp(product, "/api/mcp/servers/import", "POST", { mcpServers: {} });
    expect(emptyImp.status).toBe(400);
    const overImp = await rawMcp(product, "/api/mcp/servers/import", "POST", {
      mcpServers: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`Over${i}-${randomUUID().slice(0, 4)}`, { command: "node" }])),
    });
    expect(overImp.status).toBe(400);
  });

  test("E2E-M12-04-21 returns 404/405 for missing, malformed, and single-GET MCP server endpoints", async ({ product }) => {
    const missingId = "custom-000000000000";
    expect((await rawMcp(product, `/api/mcp/servers/${missingId}`, "PUT", { name: "X", transport: "stdio", command: "node" })).status).toBe(404);
    expect((await rawMcp(product, `/api/mcp/servers/${missingId}`, "DELETE")).status).toBe(404);
    expect((await rawMcp(product, `/api/mcp/servers/${missingId}/test`, "POST")).status).toBe(404);
    expect((await rawMcp(product, `/api/mcp/servers/${missingId}`, "GET")).status).toBe(405);
    expect((await rawMcp(product, "/api/mcp/servers/web", "DELETE")).status).toBe(404);
    expect((await rawMcp(product, "/api/mcp/servers/not-valid-id", "PUT", {})).status).toBe(404);
  });

  test("E2E-M12-04-22 serializes concurrent duplicate-name creates so exactly one succeeds", async ({ product }) => {
    const name = `Race ${randomUUID().slice(0, 6)}`;
    let createdId: string | undefined;
    try {
      const results = await Promise.all([1, 2].map(() =>
        rawMcp(product, "/api/mcp/servers", "POST", {
          name, transport: "http", url: "http://127.0.0.1:1/race", enabled: false, timeoutSeconds: 10,
        }),
      ));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 400]);
      createdId = results.find((r) => r.status === 201)?.body.id;
      const list = (await product.api("/api/mcp/servers")) as ServerRow[];
      expect(list.filter((s) => s.name === name)).toHaveLength(1);
    } finally {
      await deleteServerSafe(product, createdId);
    }
  });

  test("E2E-M12-04-23 isolates unreachable HTTP and exiting STDIO faults from healthy sibling MCP", async ({ product }) => {
    const ids: string[] = [];
    try {
      const badHttp = (await product.api("/api/mcp/servers", {
        name: `Unreach ${randomUUID().slice(0, 6)}`, transport: "http", url: "http://127.0.0.1:1/dead",
        enabled: false, timeoutSeconds: 3,
      })) as ServerRow;
      const badStdio = (await product.api("/api/mcp/servers", {
        name: `CrashStdio ${randomUUID().slice(0, 6)}`, transport: "stdio",
        command: process.execPath, args: ["-e", "process.exit(1)"], enabled: false, timeoutSeconds: 5,
      })) as ServerRow;
      const good = (await product.api("/api/mcp/servers", {
        name: `Healthy ${randomUUID().slice(0, 6)}`, transport: "stdio",
        command: process.execPath, args: [ECHO_SCRIPT], enabled: false, timeoutSeconds: 10,
      })) as ServerRow;
      ids.push(badHttp.id, badStdio.id, good.id);

      const tHttp = (await product.api(`/api/mcp/servers/${badHttp.id}/test`, {}, "POST")) as ServerRow;
      const tStdio = (await product.api(`/api/mcp/servers/${badStdio.id}/test`, {}, "POST")) as ServerRow;
      const tGood = (await product.api(`/api/mcp/servers/${good.id}/test`, {}, "POST")) as ServerRow;
      expect(tHttp.error).toBeTruthy();
      expect(tStdio.error).toBeTruthy();
      expect(tGood.error).toBeUndefined();
      expect(tGood.tools).toHaveLength(2);
    } finally {
      for (const id of ids) await deleteServerSafe(product, id);
    }
  });

  test("E2E-M12-04-24 redacts echoed header and env secrets in diagnostic errors and UI details", async ({ page, product, openSettings }) => {
    const headerSecret = `hdr_sec_${randomUUID().replace(/-/g, "")}`;
    const envSecret = `env_sec_${randomUUID().replace(/-/g, "")}`;
    const leakyServer = createServer((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`upstream failed with token=${headerSecret}`);
    });
    await new Promise<void>((done) => leakyServer.listen(0, "127.0.0.1", done));
    const { port } = leakyServer.address() as AddressInfo;
    const ids: string[] = [];
    try {
      const httpName = `LeakyHTTP ${randomUUID().slice(0, 6)}`;
      const httpRow = (await product.api("/api/mcp/servers", {
        name: httpName, transport: "http", url: `http://127.0.0.1:${port}/mcp`,
        headers: { "X-Secret": headerSecret }, enabled: false, timeoutSeconds: 5,
      })) as ServerRow;
      const stdioRow = (await product.api("/api/mcp/servers", {
        name: `LeakySTDIO ${randomUUID().slice(0, 6)}`, transport: "stdio",
        command: process.execPath, args: ["-e", `console.error("stderr secret=" + process.env.MY_SECRET); process.exit(1);`],
        env: { MY_SECRET: envSecret }, enabled: false, timeoutSeconds: 5,
      })) as ServerRow;
      ids.push(httpRow.id, stdioRow.id);

      const testedHttp = await rawMcp(product, `/api/mcp/servers/${httpRow.id}/test`, "POST");
      const testedStdio = await rawMcp(product, `/api/mcp/servers/${stdioRow.id}/test`, "POST");
      expect(testedHttp.body.error).toBeTruthy();
      expect(testedStdio.body.error).toBeTruthy();
      expect(testedHttp.text).not.toContain(headerSecret);
      expect(testedStdio.text).not.toContain(envSecret);

      const listRaw = await rawMcp(product, "/api/mcp/servers");
      expect(listRaw.text).not.toContain(headerSecret);
      expect(listRaw.text).not.toContain(envSecret);

      const dialog = await openSettings("MCP servers");
      await dialog.getByRole("button", { name: `View ${httpName} details`, exact: true }).click();
      const details = page.getByRole("dialog", { name: "Server details", exact: true });
      await expect(details).toBeVisible();
      await expect(details).not.toContainText(headerSecret);
    } finally {
      for (const id of ids) await deleteServerSafe(product, id);
      leakyServer.closeAllConnections();
      await new Promise<void>((done) => leakyServer.close(() => done()));
    }
  });

  test("E2E-M12-04-25 preserves, rotates, and removes secrets cleanly and never writes plaintext to disk", async ({ product }) => {
    const keepSecret = `keep_secret_${randomUUID().slice(0, 8)}`;
    const newSecret = `new_secret_${randomUUID().slice(0, 8)}`;
    const dropSecret = `drop_secret_${randomUUID().slice(0, 8)}`;
    let serverId: string | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name: `SecretEnc ${randomUUID().slice(0, 6)}`, transport: "http", url: "http://127.0.0.1:1/sec",
        headers: { "X-Keep": keepSecret, "X-Drop": dropSecret }, enabled: false, timeoutSeconds: 10,
      })) as ServerRow;
      serverId = created.id;

      const diskBytes = await readFile(resolve(product.data, "custom-mcp-servers.enc"), "utf8");
      expect(diskBytes).not.toContain(keepSecret);
      expect(diskBytes).not.toContain(dropSecret);

      // Update name while sending null for X-Keep and rotating X-Drop -> omitted removes X-Drop.
      await product.api(`/api/mcp/servers/${serverId}`, {
        name: `${created.name} v2`, transport: "http", url: "http://127.0.0.1:1/sec",
        headers: { "X-Keep": null, "X-Added": newSecret }, enabled: false, timeoutSeconds: 10,
      }, "PUT");
      const stored = await readStoredMcpSecrets(product.data, serverId);
      expect(stored.headers).toEqual({ "X-Keep": keepSecret, "X-Added": newSecret });

      // Renaming a key without a value must fail 400.
      const renamedBad = await rawMcp(product, `/api/mcp/servers/${serverId}`, "PUT", {
        name: `${created.name} v2`, transport: "http", url: "http://127.0.0.1:1/sec",
        headers: { "X-Renamed": null }, enabled: false, timeoutSeconds: 10,
      });
      expect(renamedBad.status).toBe(400);
      expect((await readStoredMcpSecrets(product.data, serverId)).headers).toEqual({ "X-Keep": keepSecret, "X-Added": newSecret });
    } finally {
      await deleteServerSafe(product, serverId);
    }
  });

  test("E2E-M12-04-26 enforces HTTP 401 on unauthenticated MCP CRUD requests", async ({ product }) => {
    expect((await rawMcp(product, "/api/mcp/servers", "GET", undefined, null)).status).toBe(401);
    expect((await rawMcp(product, "/api/mcp/servers", "POST", { name: "Anon" }, null)).status).toBe(401);
    expect((await rawMcp(product, "/api/mcp/servers/import", "POST", { mcpServers: {} }, null)).status).toBe(401);
    expect((await rawMcp(product, "/api/mcp/servers/custom-000000000000", "PUT", {}, null)).status).toBe(401);
    expect((await rawMcp(product, "/api/mcp/servers/custom-000000000000", "DELETE", undefined, null)).status).toBe(401);
    expect((await rawMcp(product, "/api/mcp/servers", "GET", undefined, "wrong-token")).status).toBe(401);
  });

  test("E2E-M12-04-27 isolates custom MCP server selection across sessions", async ({ product }) => {
    test.setTimeout(120_000);
    const stub = await startToolWireStub();
    let idA: string | undefined;
    let idB: string | undefined;
    let sessA: Awaited<ReturnType<typeof createWireSession>> | undefined;
    let sessB: Awaited<ReturnType<typeof createWireSession>> | undefined;
    try {
      const a = (await product.api("/api/mcp/servers", {
        name: `IsoA ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      const b = (await product.api("/api/mcp/servers", {
        name: `IsoB ${randomUUID().slice(0, 6)}`, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT],
        enabled: true, timeoutSeconds: 15,
      })) as ServerRow;
      idA = a.id;
      idB = b.id;
      await waitForTools(product, idA, 2);
      await waitForTools(product, idB, 2);

      sessA = await createWireSession(product, stub, [idA], "iso-a");
      sessB = await createWireSession(product, stub, [idB], "iso-b");

      stub.plannedToolCalls.push({ name: echoToolName(idB), arguments: { text: "crossleak" } });
      await runTurn(product, sessA.sessionId, "Attempt to call server B from session A");
      expect(stub.offeredTools.has(echoToolName(idB))).toBe(false);
      expect(stub.toolMessages.join("\n")).not.toContain("CROSSLEAK");

      stub.reset();
      const markerB = `allowedb${randomUUID().slice(0, 6)}`;
      stub.plannedToolCalls.push({ name: echoToolName(idB), arguments: { text: markerB } });
      const statusB = await runTurn(product, sessB.sessionId, `Call server B with ${markerB}`);
      expect(statusB).toBe("completed");
      expect(stub.toolMessages.join("\n")).toContain(markerB.toUpperCase());
    } finally {
      await cleanupSession(product, sessA);
      await cleanupSession(product, sessB);
      await deleteServerSafe(product, idA);
      await deleteServerSafe(product, idB);
      await stub.close();
    }
  });

  test("E2E-M12-04-28 persists config, exact args, enabled state, and encrypted secrets across cold restartApi()", async ({ product }) => {
    test.setTimeout(120_000);
    const name = `Persist ${randomUUID().slice(0, 6)}`;
    const secret = `persist_env_${randomUUID().slice(0, 8)}`;
    const args = [ECHO_SCRIPT, "", "arg with spaces"];
    let serverId: string | undefined;
    try {
      const created = (await product.api("/api/mcp/servers", {
        name, description: "Survives restart", transport: "stdio", command: process.execPath, args,
        cwd: product.data, url: "", env: { KEEP_AFTER_RESTART: secret }, headers: {}, enabled: true, timeoutSeconds: 33,
      })) as ServerRow;
      serverId = created.id;

      await product.restartApi();

      const after = ((await product.api("/api/mcp/servers")) as ServerRow[]).find((s) => s.id === serverId)!;
      expect(after).toMatchObject({
        name, description: "Survives restart", transport: "stdio", command: process.execPath, args,
        cwd: product.data, enabled: true, timeoutSeconds: 33, env: { KEEP_AFTER_RESTART: null },
      });
      const stored = await readStoredMcpSecrets(product.data, serverId);
      expect(stored.env).toEqual({ KEEP_AFTER_RESTART: secret });

      const tested = (await product.api(`/api/mcp/servers/${serverId}/test`, {}, "POST")) as ServerRow;
      expect(tested.error).toBeUndefined();
      expect(tested.tools).toHaveLength(2);
    } finally {
      await deleteServerSafe(product, serverId);
    }
  });
});
