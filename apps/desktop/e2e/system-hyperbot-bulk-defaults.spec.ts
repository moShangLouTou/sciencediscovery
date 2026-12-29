// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-08 real Control API + real Hyperbot sidecar bulk skill toggles
 *   (/api/jiuwenswarm/skills-batch), MCP enabled vs useByDefault isolation on real
 *   Hyperbot tool assembly, validation boundaries, partial results, concurrent writes,
 *   dead-port resilience in UI bulk MCP toggle, 401 auth guards, and cold restartApi()
 *   persistence.
 * Cases: E2E-M12-08-15, E2E-M12-08-16, E2E-M12-08-17, E2E-M12-08-18, E2E-M12-08-19,
 *   E2E-M12-08-20, E2E-M12-08-21, E2E-M12-08-22, E2E-M12-08-23, E2E-M12-08-24,
 *   E2E-M12-08-25, E2E-M12-08-26.
 * Steps:
 *   1. Bulk-toggle two managed skills via PUT /api/jiuwenswarm/skills-batch and verify state.
 *   2. Enable a custom STDIO Echo MCP without adding to enabledConnectorIds; verify new
 *      Hyperbot session omits its tools.
 *   3. Add the enabled Echo MCP to global enabledConnectorIds; verify new session mounts
 *      and invokes echo tool through Hyperbot.
 *   4. Disable server.enabled while keeping ID in enabledConnectorIds; verify tools are
 *      withheld and re-enabling restores them.
 *   5. Test skills-batch validation boundaries (invalid enabled, empty target, >1000 targets).
 *   6. Test mixed valid + missing targets in skills-batch returning per-row ok/error.
 *   7. Confirm POST /api/mcp/servers ignores useByDefault: true.
 *   8. Fire concurrent opposite skills-batch calls and confirm skills-state.json stays valid.
 *   9. Fire concurrent PUT /api/mcp/servers/:id calls for two distinct servers without lost updates.
 *   10. Toggle healthy and dead-port custom MCP servers via UI BulkToggles.
 *   11. Verify unauthenticated skills-batch and PUT /api/settings return 401 without mutation.
 *   12. Cold-restart API and verify skills, specialists, MCP enabled, and enabledConnectorIds persist.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and local STDIO MCP Echo fixture.
 * Type: mocked
 * LLM: Deterministic local loopback OpenAI-compatible wire stub only.
 * WebSearch: none
 * PaperSources: none
 * MCP: Local SDK STDIO Echo fixture (test/fixtures/mcp-echo.mjs) and loopback dead port.
 * OtherExternal: none
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated temporary dataDir and loopback servers; all created entities removed in finally.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import type { SessionRun, Specialist } from "@sciencediscovery/schema";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }); }, { scope: "worker" }],
});

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"];
const ECHO_SCRIPT = resolve("test/fixtures/mcp-echo.mjs");

interface WireCall {
  toolNames: string[];
  toolResults: string[];
  hasToolResult: boolean;
}

interface WireStub {
  baseUrl: string;
  model: string;
  apiToken: string;
  calls: WireCall[];
  handler?: (call: WireCall) => { text: string } | { toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> };
  close: () => Promise<void>;
}

async function startWireStub(): Promise<WireStub> {
  const stub: WireStub = {
    baseUrl: "",
    model: "m12-08-wire",
    apiToken: `tok-${randomUUID().slice(0, 8)}`,
    calls: [],
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
  const server: Server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: stub.model }] }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ function?: { name?: string } }>) : [];
    const toolResults = messages.filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    const call: WireCall = {
      toolNames: tools.map((t) => t.function?.name ?? "").filter(Boolean),
      toolResults,
      hasToolResult: toolResults.length > 0,
    };
    stub.calls.push(call);
    const reply = stub.handler ? stub.handler(call) : { text: "OK" };
    const id = `call-${randomUUID().slice(0, 6)}`;
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if ("toolCalls" in reply) {
        res.write(`data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          model: stub.model,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: reply.toolCalls.map((tc, index) => ({
                index,
                id: `tc-${randomUUID().slice(0, 8)}`,
                type: "function",
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
              })),
            },
            finish_reason: "tool_calls",
          }],
          usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
        })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          model: stub.model,
          choices: [{ index: 0, delta: { role: "assistant", content: reply.text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
        })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id,
      object: "chat.completion",
      model: stub.model,
      choices: [{ index: 0, message: { role: "assistant", content: "text" in reply ? reply.text : "" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  stub.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return stub;
}

async function rawApi(product: Product, path: string, method = "GET", body?: unknown, token: string | null = product.token) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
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

async function deleteSafe(product: Product, path: string, body?: unknown) {
  await rawApi(product, path, "DELETE", body).catch(() => undefined);
}

async function registerModel(product: Product, stub: WireStub, label: string): Promise<string> {
  const created = await rawApi(product, "/api/models", "POST", {
    name: `${label}-${randomUUID().slice(0, 6)}`,
    apiProtocol: "openai-chat-completions",
    apiVariant: "openai",
    baseUrl: stub.baseUrl,
    model: stub.model,
    apiToken: stub.apiToken,
  });
  expect(created.status, created.text).toBe(201);
  return created.body.id as string;
}

async function createEchoMcp(product: Product, name: string, enabled = true, extra: Record<string, unknown> = {}) {
  const res = await rawApi(product, "/api/mcp/servers", "POST", {
    name,
    transport: "stdio",
    command: process.execPath,
    args: [ECHO_SCRIPT],
    enabled,
    ...extra,
  });
  expect(res.status, res.text).toBe(201);
  return res.body as { id: string; name: string; enabled: boolean };
}

async function createSkill(product: Product, name: string) {
  const res = await rawApi(product, "/api/skills", "POST", {
    name,
    description: `Bulk test skill ${name}`,
    instructions: `# ${name}\nBody.\n`,
  });
  expect(res.status, res.text).toBe(201);
  return res.body as { id: string; name: string };
}

async function createSession(product: Product, modelId: string, title: string) {
  const project = await rawApi(product, "/api/projects", "POST", { name: `${title}-${randomUUID().slice(0, 6)}` });
  expect(project.status, project.text).toBe(201);
  const projectId = (project.body.project?.id ?? project.body.id) as string;
  const sessionId = project.body.firstSession.id as string;
  await rawApi(product, `/api/sessions/${sessionId}`, "PATCH", { modelId, title });
  await rawApi(product, `/api/sessions/${sessionId}`, "PATCH", { approvalMode: "always_allow" });
  return { projectId, sessionId };
}

async function runAndWait(product: Product, sessionId: string, content: string): Promise<SessionRun> {
  const started = await rawApi(product, `/api/sessions/${sessionId}/runs`, "POST", { content });
  expect(started.status, started.text).toBe(201);
  const runId = started.body.id as string;
  let last: SessionRun = started.body as SessionRun;
  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as SessionRun[];
    const found = runs.find((r) => r.id === runId);
    if (found) last = found;
    return found ? ["completed", "failed", "cancelled"].includes(found.status) : false;
  }, { timeout: 120_000 }).toBe(true);
  return last;
}

async function globalConnectorIds(product: Product): Promise<{ overrides: Record<string, unknown>; ids: string[] }> {
  const settings = (await product.api("/api/settings")) as { overrides: Record<string, unknown>; effective: { enabledConnectorIds?: string[] } };
  return { overrides: settings.overrides ?? {}, ids: settings.effective?.enabledConnectorIds ?? [] };
}

async function setGlobalConnectorIds(product: Product, overrides: Record<string, unknown>, ids: string[]) {
  const res = await rawApi(product, "/api/settings", "PUT", { ...overrides, enabledConnectorIds: ids });
  expect(res.status, res.text).toBe(200);
}

test.describe("M12-08 real API + real Hyperbot bulk toggles and MCP defaults", { tag }, () => {
  test("E2E-M12-08-15 PUT /api/jiuwenswarm/skills-batch toggles multiple skills on Hyperbot backend", async ({ product }) => {
    const s1 = await createSkill(product, `bulk-a-${randomUUID().slice(0, 6)}`);
    const s2 = await createSkill(product, `bulk-b-${randomUUID().slice(0, 6)}`);
    try {
      const off = await rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", {
        enabled: false,
        targets: [{ skillId: s1.id }, { skillId: s2.id }],
      });
      expect(off.status, off.text).toBe(200);
      expect(off.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);

      const stateOff = (await product.api("/api/jiuwenswarm/skills")) as { skills: Array<{ skillId?: string; name: string; enabled: boolean }> };
      expect(stateOff.skills.find((s) => s.skillId === s1.id)?.enabled).toBe(false);
      expect(stateOff.skills.find((s) => s.skillId === s2.id)?.enabled).toBe(false);

      const on = await rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", {
        enabled: true,
        targets: [{ skillId: s1.id }, { skillId: s2.id }],
      });
      expect(on.status, on.text).toBe(200);
      expect(on.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);

      const stateOn = (await product.api("/api/jiuwenswarm/skills")) as { skills: Array<{ skillId?: string; name: string; enabled: boolean }> };
      expect(stateOn.skills.find((s) => s.skillId === s1.id)?.enabled).toBe(true);
      expect(stateOn.skills.find((s) => s.skillId === s2.id)?.enabled).toBe(true);
    } finally {
      await deleteSafe(product, `/api/skills/${s1.id}`);
      await deleteSafe(product, `/api/skills/${s2.id}`);
    }
  });

  test("E2E-M12-08-16 enabled custom MCP without useByDefault is excluded from new Hyperbot sessions", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let server: { id: string } | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "mcp-no-default");
      server = await createEchoMcp(product, `NoDef-${randomUUID().slice(0, 6)}`, true);
      const testRes = await rawApi(product, `/api/mcp/servers/${server.id}/test`, "POST");
      expect(testRes.status).toBe(200);
      session = await createSession(product, modelId, "NoDefSession");

      const detail = (await product.api(`/api/sessions/${session.sessionId}`)) as { enabledConnectorIds?: string[] };
      expect(detail.enabledConnectorIds ?? []).not.toContain(server.id);
      const run = await runAndWait(product, session.sessionId, "Check available tools.");
      expect(run.status, run.error).toBe("completed");
      expect(stub.calls.some((c) => c.toolNames.some((n) => n.startsWith(`mcp__${server!.id}__`)))).toBe(false);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (server) await deleteSafe(product, `/api/mcp/servers/${server.id}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-08-17 enabled custom MCP with useByDefault mounts automatically in new Hyperbot session and executes echo", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const marker = `DEF_ECHO_${randomUUID().slice(0, 6)}`;
    const prev = await globalConnectorIds(product);
    let modelId: string | undefined;
    let server: { id: string } | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "mcp-default-on");
      server = await createEchoMcp(product, `DefOn-${randomUUID().slice(0, 6)}`, true);
      await rawApi(product, `/api/mcp/servers/${server.id}/test`, "POST");
      await expect.poll(async () => {
        const status = (await product.api(`/api/mcp/sources/${server!.id}/status`)) as { status?: string };
        return status.status;
      }, { timeout: 30_000 }).toBe("ready");

      await setGlobalConnectorIds(product, prev.overrides, [...new Set([...prev.ids, server.id])]);
      session = await createSession(product, modelId, "DefOnSession");

      let called = false;
      stub.handler = (call) => {
        const echoTool = call.toolNames.find((n) => n.startsWith(`mcp__${server!.id}__echo`));
        if (!called && echoTool && !call.hasToolResult) {
          called = true;
          return { toolCalls: [{ name: echoTool, arguments: { text: marker } }] };
        }
        return { text: "ECHO_DONE" };
      };
      const run = await runAndWait(product, session.sessionId, "Call default echo MCP.");
      expect(run.status, run.error).toBe("completed");
      expect(called).toBe(true);
      expect(stub.calls.some((c) => c.toolResults.join("\n").includes(marker.toUpperCase()))).toBe(true);
    } finally {
      await setGlobalConnectorIds(product, prev.overrides, prev.ids).catch(() => undefined);
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (server) await deleteSafe(product, `/api/mcp/servers/${server.id}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-08-18 disabling server.enabled keeps useByDefault ID yet blocks Hyperbot tool exposure until re-enabled", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const prev = await globalConnectorIds(product);
    let modelId: string | undefined;
    let server: { id: string; name: string } | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "mcp-decouple");
      server = await createEchoMcp(product, `Decouple-${randomUUID().slice(0, 6)}`, true);
      await rawApi(product, `/api/mcp/servers/${server.id}/test`, "POST");
      await setGlobalConnectorIds(product, prev.overrides, [...new Set([...prev.ids, server.id])]);

      const disabled = await rawApi(product, `/api/mcp/servers/${server.id}`, "PUT", {
        name: server.name,
        transport: "stdio",
        command: process.execPath,
        args: [ECHO_SCRIPT],
        enabled: false,
      });
      expect(disabled.status, disabled.text).toBe(200);
      expect((await globalConnectorIds(product)).ids).toContain(server.id);

      session = await createSession(product, modelId, "DecoupleSession");
      const run1 = await runAndWait(product, session.sessionId, "Check disabled default MCP.");
      expect(run1.status, run1.error).toBe("completed");
      expect(stub.calls.some((c) => c.toolNames.some((n) => n.startsWith(`mcp__${server!.id}__echo`)))).toBe(false);

      const reenabled = await rawApi(product, `/api/mcp/servers/${server.id}`, "PUT", {
        name: server.name,
        transport: "stdio",
        command: process.execPath,
        args: [ECHO_SCRIPT],
        enabled: true,
      });
      expect(reenabled.status, reenabled.text).toBe(200);
      await expect.poll(async () => {
        const status = (await product.api(`/api/mcp/sources/${server!.id}/status`)) as { status?: string };
        return status.status;
      }, { timeout: 30_000 }).toBe("ready");

      stub.calls.length = 0;
      const run2 = await runAndWait(product, session.sessionId, "Check re-enabled default MCP.");
      expect(run2.status, run2.error).toBe("completed");
      expect(stub.calls.some((c) => c.toolNames.some((n) => n.startsWith(`mcp__${server!.id}__echo`)))).toBe(true);
    } finally {
      await setGlobalConnectorIds(product, prev.overrides, prev.ids).catch(() => undefined);
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (server) await deleteSafe(product, `/api/mcp/servers/${server.id}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-08-19 PUT /api/jiuwenswarm/skills-batch rejects invalid enabled, empty target, and >1000 targets with 400", async ({ product }) => {
    const badEnabled = await rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", { enabled: "yes", targets: [] });
    expect(badEnabled.status).toBe(400);
    const emptyTarget = await rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", { enabled: true, targets: [{}] });
    expect(emptyTarget.status).toBe(400);
    const tooMany = await rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", {
      enabled: true,
      targets: Array.from({ length: 1001 }, (_, i) => ({ skillId: `s-${i}` })),
    });
    expect(tooMany.status).toBe(400);
  });

  test("E2E-M12-08-20 skills-batch reports per-target ok and error for mixed valid and missing targets", async ({ product }) => {
    const valid = await createSkill(product, `mix-ok-${randomUUID().slice(0, 6)}`);
    try {
      const res = await rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", {
        enabled: false,
        targets: [{ skillId: valid.id }, { skillId: `missing-${randomUUID().slice(0, 6)}` }],
      });
      expect(res.status, res.text).toBe(200);
      expect(res.body.results).toHaveLength(2);
      expect(res.body.results[0].ok).toBe(true);
      expect(res.body.results[1].ok).toBe(false);
      expect(String(res.body.results[1].error ?? "")).not.toBe("");
    } finally {
      await deleteSafe(product, `/api/skills/${valid.id}`);
    }
  });

  test("E2E-M12-08-21 POST /api/mcp/servers ignores useByDefault: true", async ({ product }) => {
    const prev = await globalConnectorIds(product);
    let server: { id: string } | undefined;
    try {
      server = await createEchoMcp(product, `IgnoreDef-${randomUUID().slice(0, 6)}`, true, { useByDefault: true });
      const after = await globalConnectorIds(product);
      expect(after.ids).not.toContain(server.id);
      expect(after.ids).toEqual(prev.ids);
    } finally {
      if (server) await deleteSafe(product, `/api/mcp/servers/${server.id}`);
    }
  });

  test("E2E-M12-08-22 concurrent opposite skills-batch calls keep skills-state.json valid and consistent", async ({ product }) => {
    const s1 = await createSkill(product, `conc-s1-${randomUUID().slice(0, 6)}`);
    const s2 = await createSkill(product, `conc-s2-${randomUUID().slice(0, 6)}`);
    try {
      const [a, b] = await Promise.all([
        rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", { enabled: false, targets: [{ skillId: s1.id }, { skillId: s2.id }] }),
        rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", { enabled: true, targets: [{ skillId: s1.id }, { skillId: s2.id }] }),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);

      const statePath = join(product.data, "hyperbot", "skills-state.json");
      const rawState = await readFile(statePath, "utf8");
      const parsed = JSON.parse(rawState) as Record<string, unknown>;
      expect(parsed).toBeTruthy();

      const listed = (await product.api("/api/jiuwenswarm/skills")) as { skills: Array<{ skillId?: string; enabled: boolean }> };
      const e1 = listed.skills.find((s) => s.skillId === s1.id)?.enabled;
      const e2 = listed.skills.find((s) => s.skillId === s2.id)?.enabled;
      expect(typeof e1).toBe("boolean");
      expect(e1).toBe(e2);
    } finally {
      await deleteSafe(product, `/api/skills/${s1.id}`);
      await deleteSafe(product, `/api/skills/${s2.id}`);
    }
  });

  test("E2E-M12-08-23 concurrent PUT /api/mcp/servers/:id for distinct servers preserves both updates", async ({ product }) => {
    const a = await createEchoMcp(product, `ConcMcpA-${randomUUID().slice(0, 6)}`, true);
    const b = await createEchoMcp(product, `ConcMcpB-${randomUUID().slice(0, 6)}`, true);
    try {
      const [resA, resB] = await Promise.all([
        rawApi(product, `/api/mcp/servers/${a.id}`, "PUT", { name: a.name, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT], enabled: false }),
        rawApi(product, `/api/mcp/servers/${b.id}`, "PUT", { name: b.name, transport: "stdio", command: process.execPath, args: [ECHO_SCRIPT], enabled: false }),
      ]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      const servers = (await product.api("/api/mcp/servers")) as Array<{ id: string; enabled: boolean }>;
      expect(servers.find((s) => s.id === a.id)?.enabled).toBe(false);
      expect(servers.find((s) => s.id === b.id)?.enabled).toBe(false);
    } finally {
      await deleteSafe(product, `/api/mcp/servers/${a.id}`);
      await deleteSafe(product, `/api/mcp/servers/${b.id}`);
    }
  });

  test("E2E-M12-08-24 UI bulk MCP toggle updates both healthy and dead-port servers without stalling", async ({ page, product }) => {
    const healthy = await createEchoMcp(product, `BulkOk-${randomUUID().slice(0, 6)}`, true);
    const deadRes = await rawApi(product, "/api/mcp/servers", "POST", {
      name: `BulkDead-${randomUUID().slice(0, 6)}`,
      transport: "http",
      url: "http://127.0.0.1:1/mcp",
      enabled: true,
    });
    expect(deadRes.status, deadRes.text).toBe(201);
    const dead = deadRes.body as { id: string; name: string };
    try {
      await page.addInitScript((entries) => {
        for (const [k, v] of entries) window.localStorage.setItem(k, v);
      }, [
        [TOKEN_STORAGE_KEY, product.token],
        [GUIDE_STORAGE_KEY, "1"],
        [LOCALE_STORAGE_KEY, "en"],
      ] as const);
      await page.goto(product.desktop);
      await page.locator('.rail-item[data-guide="settings"]').click();
      const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
      await expect(dialog).toBeVisible();
      await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
      await dialog.getByRole("tab", { name: /^My MCP/ }).click();
      await dialog.getByRole("button", { name: "Disable all", exact: true }).click();
      await expect.poll(async () => {
        const list = (await product.api("/api/mcp/servers")) as Array<{ id: string; enabled: boolean }>;
        return [list.find((s) => s.id === healthy.id)?.enabled, list.find((s) => s.id === dead.id)?.enabled];
      }, { timeout: 30_000 }).toEqual([false, false]);

      await dialog.getByRole("button", { name: "Enable all", exact: true }).click();
      await expect.poll(async () => {
        const list = (await product.api("/api/mcp/servers")) as Array<{ id: string; enabled: boolean }>;
        return [list.find((s) => s.id === healthy.id)?.enabled, list.find((s) => s.id === dead.id)?.enabled];
      }, { timeout: 30_000 }).toEqual([true, true]);
    } finally {
      await deleteSafe(product, `/api/mcp/servers/${healthy.id}`);
      await deleteSafe(product, `/api/mcp/servers/${dead.id}`);
    }
  });

  test("E2E-M12-08-25 unauthenticated skills-batch and PUT /api/settings return 401 without mutating state", async ({ product }) => {
    const before = await globalConnectorIds(product);
    const r1 = await rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", { enabled: false, targets: [] }, null);
    expect(r1.status).toBe(401);
    const r2 = await rawApi(product, "/api/settings", "PUT", { enabledConnectorIds: [] }, null);
    expect(r2.status).toBe(401);
    expect((await globalConnectorIds(product)).ids).toEqual(before.ids);
  });

  test("E2E-M12-08-26 bulk skills, specialist toggle, MCP enabled, and useByDefault persist across restartApi()", async ({ product }) => {
    const prev = await globalConnectorIds(product);
    const skill = await createSkill(product, `persist-bulk-${randomUUID().slice(0, 6)}`);
    const mcp = await createEchoMcp(product, `PersistMcp-${randomUUID().slice(0, 6)}`, false);
    const specRes = await rawApi(product, "/api/specialists", "POST", {
      name: `PersistSpec-${randomUUID().slice(0, 6)}`,
      description: "Persist toggle",
      instructions: "Check restart persistence.",
    });
    expect(specRes.status).toBe(201);
    const spec = specRes.body as Specialist;
    try {
      expect((await rawApi(product, "/api/jiuwenswarm/skills-batch", "PUT", { enabled: false, targets: [{ skillId: skill.id }] })).status).toBe(200);
      expect((await rawApi(product, `/api/specialists/${spec.id}`, "PUT", { enabled: false })).status).toBe(200);
      await setGlobalConnectorIds(product, prev.overrides, [...new Set([...prev.ids, mcp.id])]);

      await product.restartApi();

      const skillsAfter = (await product.api("/api/jiuwenswarm/skills")) as { skills: Array<{ skillId?: string; enabled: boolean }> };
      expect(skillsAfter.skills.find((s) => s.skillId === skill.id)?.enabled).toBe(false);
      const specsAfter = (await product.api("/api/specialists")) as Specialist[];
      expect(specsAfter.find((s) => s.id === spec.id)?.enabled).toBe(false);
      const mcpsAfter = (await product.api("/api/mcp/servers")) as Array<{ id: string; enabled: boolean }>;
      expect(mcpsAfter.find((m) => m.id === mcp.id)?.enabled).toBe(false);
      expect((await globalConnectorIds(product)).ids).toContain(mcp.id);
    } finally {
      await setGlobalConnectorIds(product, prev.overrides, prev.ids).catch(() => undefined);
      await deleteSafe(product, `/api/skills/${skill.id}`);
      await deleteSafe(product, `/api/mcp/servers/${mcp.id}`);
      await deleteSafe(product, `/api/specialists/${spec.id}`);
    }
  });
});
