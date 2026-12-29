// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-06 real Control API + real Hyperbot sidecar specialist CRUD,
 *   UI Try it draft flow, capability combination (all/specific/empty-specific),
 *   built-in read-only & toggle, validation boundaries, runtime config preservation,
 *   concurrent duplicate creation, mid-run snapshot isolation, degraded recovery
 *   after removed skill/MCP, auth/binding guards, promptExamples isolation, and
 *   cold restartApi() persistence.
 * Cases: E2E-M12-06-15, E2E-M12-06-16, E2E-M12-06-17, E2E-M12-06-18, E2E-M12-06-19,
 *   E2E-M12-06-20, E2E-M12-06-21, E2E-M12-06-22, E2E-M12-06-23, E2E-M12-06-24,
 *   E2E-M12-06-25, E2E-M12-06-26, E2E-M12-06-27, E2E-M12-06-28, E2E-M12-06-29.
 * Steps:
 *   1. Create specialist via Desktop UI, click Try it on prompt example, verify bound
 *      Inbox session with editable draft (no auto-run) and Hyperbot receives instructions.
 *   2. Verify capabilityAccess all (union), specific (narrowing & clears pinned libs),
 *      and specific-empty (none, survives cold restart).
 *   3. Verify built-in read-only core edit/delete 400 and enabled toggle removes/restores
 *      from Hyperbot task specialist list.
 *   4. Exercise API validation boundaries, invalid capabilityAccess enum, runtime
 *      preservation & fail-closed validation, and concurrent duplicate create.
 *   5. Hold an in-flight Hyperbot run in wire stub, mutate specialist mid-run, verify
 *      snapshot & instructions remain unpolluted while the next run picks up changes.
 *   6. Delete referenced skill and custom MCP, verify flag-only toggle & degraded run
 *      succeed and repair works.
 *   7. Verify 401 auth, binding delete protection, 409 SPECIALIST_DISABLED, promptExamples
 *      excluded from wire prompt, and cold restartApi() persistence.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and local MCP Echo fixture.
 * Type: mocked
 * LLM: Deterministic local loopback OpenAI-compatible wire stub only.
 * WebSearch: none
 * PaperSources: none
 * MCP: Local SDK STDIO Echo fixture for removed-MCP recovery tests.
 * OtherExternal: none
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated temporary dataDir and loopback servers; all created entities removed in finally.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { Session, SessionRun, Specialist } from "@sciencediscovery/schema";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }); }, { scope: "worker" }],
});

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"];
const ECHO_SCRIPT = resolve("test/fixtures/mcp-echo.mjs");

interface CapturedWire {
  systemPrompts: string[];
  rawBodies: string[];
  toolDescriptions: string[];
  allText: string;
}

interface WireStub {
  baseUrl: string;
  model: string;
  apiToken: string;
  captures: CapturedWire[];
  holdNext: boolean;
  onHeld?: () => void;
  release: () => void;
  reset: () => void;
  close: () => Promise<void>;
}

async function startWireStub(): Promise<WireStub> {
  let releaseFn: (() => void) | undefined;
  const stub: WireStub = {
    baseUrl: "",
    model: "m12-06-wire",
    apiToken: `tok-${randomUUID().slice(0, 8)}`,
    captures: [],
    holdNext: false,
    release: () => {
      const fn = releaseFn;
      releaseFn = undefined;
      fn?.();
    },
    reset: () => {
      stub.captures.length = 0;
      stub.holdNext = false;
      stub.onHeld = undefined;
      stub.release();
    },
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
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ function?: { name?: string; description?: string; parameters?: unknown } }>) : [];
    const systemPrompts = messages
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    const toolDescriptions = tools.map((t) => JSON.stringify(t.function ?? {}));
    stub.captures.push({
      systemPrompts,
      rawBodies: [raw],
      toolDescriptions,
      allText: raw,
    });

    if (stub.holdNext) {
      stub.holdNext = false;
      const held = new Promise<void>((r) => { releaseFn = r; });
      stub.onHeld?.();
      await held;
    }

    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({
        id: `call-${randomUUID().slice(0, 6)}`,
        object: "chat.completion.chunk",
        model: stub.model,
        choices: [{ index: 0, delta: { role: "assistant", content: "SPECIALIST_OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
      })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: "done-nonstream",
      object: "chat.completion",
      model: stub.model,
      choices: [{ index: 0, message: { role: "assistant", content: "SPECIALIST_OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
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

async function createBoundSession(product: Product, modelId: string, label: string, specialistId?: string) {
  const project = await rawApi(product, "/api/projects", "POST", { name: `${label}-${randomUUID().slice(0, 6)}` });
  expect(project.status, project.text).toBe(201);
  const projectId = (project.body.project?.id ?? project.body.id) as string;
  const sessionId = project.body.firstSession.id as string;
  const patched = await rawApi(product, `/api/sessions/${sessionId}`, "PATCH", {
    modelId,
    title: label,
    ...(specialistId ? { specialistId } : {}),
  });
  expect(patched.status, patched.text).toBe(200);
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

async function deleteSafe(product: Product, path: string, body?: unknown) {
  await rawApi(product, path, "DELETE", body).catch(() => undefined);
}

test.describe("M12-06 real API + real Hyperbot specialists", { tag }, () => {
  test("E2E-M12-06-15 UI creates specialist, Try it opens bound Inbox session without auto-run, and Hyperbot receives instructions", async ({ page, product, openSettings }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const name = `UIHB-${randomUUID().slice(0, 6)}`;
    const marker = `HB_INSTR_${randomUUID().slice(0, 8)}`;
    const starter = `Try starter ${randomUUID().slice(0, 6)}`;
    let modelId: string | undefined;
    let specialistId: string | undefined;
    let createdSessionId: string | undefined;
    let createdProjectId: string | undefined;

    try {
      modelId = await registerModel(product, stub, "try-model");
      await openSettings("Specialists");
      const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
      await dialog.getByRole("button", { name: "Add specialist", exact: true }).click();
      const form = page.getByRole("region", { name: "Add specialist", exact: true });
      await form.getByLabel("Name", { exact: true }).fill(name);
      await form.getByLabel("Description", { exact: true }).fill("Hyperbot UI trial specialist");
      await form.getByLabel("Instructions", { exact: true }).fill(`Always include marker ${marker}.`);
      await form.getByRole("button", { name: /Add prompt example/u }).click();
      await form.getByLabel("Prompt example 1", { exact: true }).fill(starter);
      await form.getByRole("button", { name: "Save", exact: true }).click();

      const detail = page.getByRole("region", { name: "Specialist details", exact: true });
      await expect(detail).toContainText(name);
      const list = (await product.api("/api/specialists")) as Specialist[];
      specialistId = list.find((s) => s.name === name)?.id;
      expect(specialistId).toBeTruthy();

      // Click the prompt example to launch a trial session.
      await detail.getByRole("button", { name: new RegExp(starter) }).click();
      await expect(dialog).toHaveCount(0);
      const main = page.locator("main.main-area");
      await expect.poll(async () => await main.getAttribute("data-session-id"), { timeout: 30_000 }).toBeTruthy();
      createdSessionId = (await main.getAttribute("data-session-id"))!;
      const session = (await product.api(`/api/sessions/${createdSessionId}`)) as Session;
      createdProjectId = session.projectId;
      expect(session.specialistId).toBe(specialistId);

      // Try must seed editable draft without auto-starting a run.
      const composer = page.locator("#composer-textarea");
      await expect(composer).toHaveValue(starter);
      const runsBefore = (await product.api(`/api/sessions/${createdSessionId}/runs`)) as SessionRun[];
      expect(runsBefore).toHaveLength(0);

      // Bind our deterministic wire model and send the seeded draft.
      await rawApi(product, `/api/sessions/${createdSessionId}`, "PATCH", { modelId, title: name });
      await rawApi(product, `/api/sessions/${createdSessionId}`, "PATCH", { approvalMode: "always_allow" });
      await composer.press("Enter");

      await expect.poll(async () => {
        const runs = (await product.api(`/api/sessions/${createdSessionId}/runs`)) as SessionRun[];
        return runs[0]?.status;
      }, { timeout: 120_000 }).toBe("completed");
      expect(stub.captures.length).toBeGreaterThan(0);
      expect(stub.captures.some((c) => c.allText.includes(marker))).toBe(true);
    } finally {
      if (createdSessionId) await deleteSafe(product, `/api/sessions/${createdSessionId}`);
      if (createdProjectId) await deleteSafe(product, `/api/projects/${createdProjectId}`, { confirmationId: createdProjectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-16 all-mode specialist unions its own skill and MCP with session selections", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let projectId: string | undefined;
    let specialistId: string | undefined;
    let skillA: string | undefined;
    let skillB: string | undefined;

    try {
      modelId = await registerModel(product, stub, "union-model");
      const sA = await rawApi(product, "/api/skills", "POST", { name: `sk-a-${randomUUID().slice(0, 6)}`, description: "Skill A", instructions: "A" });
      const sB = await rawApi(product, "/api/skills", "POST", { name: `sk-b-${randomUUID().slice(0, 6)}`, description: "Skill B", instructions: "B" });
      expect(sA.status).toBe(201);
      expect(sB.status).toBe(201);
      skillA = sA.body.id;
      skillB = sB.body.id;

      const spec = await rawApi(product, "/api/specialists", "POST", {
        name: `Union-${randomUUID().slice(0, 6)}`,
        description: "All capability union",
        instructions: "MARKER_UNION_SPEC",
        capabilityAccess: "all",
        enabledSkillIds: [skillA],
        connectorIds: ["pubmed"],
      });
      expect(spec.status, spec.text).toBe(201);
      specialistId = spec.body.id;

      const ctx = await createBoundSession(product, modelId, "union-session", specialistId);
      projectId = ctx.projectId;
      await rawApi(product, `/api/sessions/${ctx.sessionId}`, "PATCH", {
        skillSelectionMode: "selected",
        enabledSkillIds: [skillB],
        enabledConnectorIds: ["arxiv"],
      });

      const run = await runAndWait(product, ctx.sessionId, "Check union capabilities");
      expect(run.status, run.error).toBe("completed");
      expect(new Set(run.settingsSnapshot.enabledSkillIds)).toEqual(new Set([skillA!, skillB!]));
      expect(new Set(run.settingsSnapshot.enabledConnectorIds)).toEqual(new Set(["pubmed", "arxiv"]));
      expect(stub.captures.some((c) => c.allText.includes("MARKER_UNION_SPEC"))).toBe(true);
    } finally {
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (skillA) await deleteSafe(product, `/api/skills/${encodeURIComponent(skillA)}`);
      if (skillB) await deleteSafe(product, `/api/skills/${encodeURIComponent(skillB)}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-17 specific-mode specialist narrows run capabilities without overwriting session defaults", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let projectId: string | undefined;
    let specialistId: string | undefined;
    let skillA: string | undefined;
    let skillB: string | undefined;

    try {
      modelId = await registerModel(product, stub, "narrow-model");
      const sA = await rawApi(product, "/api/skills", "POST", { name: `sk-na-${randomUUID().slice(0, 6)}`, description: "A", instructions: "A" });
      const sB = await rawApi(product, "/api/skills", "POST", { name: `sk-nb-${randomUUID().slice(0, 6)}`, description: "B", instructions: "B" });
      skillA = sA.body.id;
      skillB = sB.body.id;

      const spec = await rawApi(product, "/api/specialists", "POST", {
        name: `Narrow-${randomUUID().slice(0, 6)}`,
        description: "Specific capability narrowing",
        instructions: "MARKER_NARROW",
        capabilityAccess: "specific",
        enabledSkillIds: [skillA],
        connectorIds: [],
      });
      expect(spec.status, spec.text).toBe(201);
      specialistId = spec.body.id;

      const ctx = await createBoundSession(product, modelId, "narrow-session", specialistId);
      projectId = ctx.projectId;
      await rawApi(product, `/api/sessions/${ctx.sessionId}`, "PATCH", {
        skillSelectionMode: "selected",
        enabledSkillIds: [skillB],
        enabledConnectorIds: ["arxiv"],
      });

      const bounded = await runAndWait(product, ctx.sessionId, "Check narrow snapshot");
      expect(bounded.status, bounded.error).toBe("completed");
      expect(bounded.settingsSnapshot.enabledSkillIds).toEqual([skillA!]);
      expect(bounded.settingsSnapshot.enabledConnectorIds).toEqual([]);
      expect(bounded.settingsSnapshot.enabledSkillLibraries ?? []).toEqual([]);

      // Unbind and confirm session defaults return intact.
      await rawApi(product, `/api/sessions/${ctx.sessionId}`, "PATCH", { specialistId: null });
      const restored = await runAndWait(product, ctx.sessionId, "Check restored snapshot");
      expect(restored.status, restored.error).toBe("completed");
      expect(restored.settingsSnapshot.enabledSkillIds).toEqual([skillB!]);
      expect(restored.settingsSnapshot.enabledConnectorIds).toEqual(["arxiv"]);
    } finally {
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (skillA) await deleteSafe(product, `/api/skills/${encodeURIComponent(skillA)}`);
      if (skillB) await deleteSafe(product, `/api/skills/${encodeURIComponent(skillB)}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-18 specific-empty specialist stays empty across cold restart and blocks inherited capabilities", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let projectId: string | undefined;
    let specialistId: string | undefined;

    try {
      modelId = await registerModel(product, stub, "empty-model");
      const spec = await rawApi(product, "/api/specialists", "POST", {
        name: `EmptySpec-${randomUUID().slice(0, 6)}`,
        description: "No capabilities allowed",
        instructions: "Text only",
        capabilityAccess: "specific",
        enabledSkillIds: [],
        connectorIds: [],
      });
      expect(spec.status, spec.text).toBe(201);
      specialistId = spec.body.id;

      await product.restartApi();
      const reloaded = ((await product.api("/api/specialists")) as Specialist[]).find((s) => s.id === specialistId);
      expect(reloaded?.capabilityAccess).toBe("specific");
      expect(reloaded?.enabledSkillIds).toEqual([]);
      expect(reloaded?.connectorIds).toEqual([]);

      const ctx = await createBoundSession(product, modelId, "empty-session", specialistId);
      projectId = ctx.projectId;
      await rawApi(product, `/api/sessions/${ctx.sessionId}`, "PATCH", { enabledConnectorIds: ["arxiv"] });
      const run = await runAndWait(product, ctx.sessionId, "Run with no capabilities");
      expect(run.status, run.error).toBe("completed");
      expect(run.settingsSnapshot.enabledSkillIds).toEqual([]);
      expect(run.settingsSnapshot.enabledConnectorIds).toEqual([]);
    } finally {
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-19 built-in specialist rejects core edits/delete and toggle hides/restores from Hyperbot task schema", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const targetId = "builtin-assessment-screener";
    let modelId: string | undefined;
    let projectId: string | undefined;

    try {
      const editCore = await rawApi(product, `/api/specialists/${targetId}`, "PUT", { name: "Tampered" });
      expect(editCore.status).toBe(400);
      expect(editCore.body.error).toMatch(/read-only/i);

      const del = await rawApi(product, `/api/specialists/${targetId}`, "DELETE");
      expect(del.status).toBe(400);
      expect(del.body.error).toMatch(/cannot be deleted/i);

      modelId = await registerModel(product, stub, "builtin-toggle-model");
      const ctx = await createBoundSession(product, modelId, "builtin-toggle-session");
      projectId = ctx.projectId;

      const off = await rawApi(product, `/api/specialists/${targetId}`, "PUT", { enabled: false });
      expect(off.status).toBe(200);
      expect(off.body.enabled).toBe(false);

      stub.reset();
      const runOff = await runAndWait(product, ctx.sessionId, "Check disabled specialist");
      expect(runOff.status, runOff.error).toBe("completed");
      expect(stub.captures.some((c) => c.toolDescriptions.some((d) => d.includes(targetId)))).toBe(false);

      const on = await rawApi(product, `/api/specialists/${targetId}`, "PUT", { enabled: true });
      expect(on.status).toBe(200);
      expect(on.body.enabled).toBe(true);

      stub.reset();
      const runOn = await runAndWait(product, ctx.sessionId, "Check re-enabled specialist");
      expect(runOn.status, runOn.error).toBe("completed");
      expect(stub.captures.some((c) => c.toolDescriptions.some((d) => d.includes(targetId)))).toBe(true);
    } finally {
      await rawApi(product, `/api/specialists/${targetId}`, "PUT", { enabled: true }).catch(() => undefined);
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-20 API validation rejects malformed fields with 400 and unknown ids with 404", async ({ product }) => {
    const baseName = `Val-${randomUUID().slice(0, 6)}`;
    let createdId: string | undefined;
    try {
      const ok = await rawApi(product, "/api/specialists", "POST", { name: baseName, description: "d", instructions: "i" });
      expect(ok.status).toBe(201);
      createdId = ok.body.id;

      const cases: Array<[string, string, unknown, number]> = [
        ["POST", "/api/specialists", { name: baseName.toUpperCase(), description: "d", instructions: "i" }, 400],
        ["POST", "/api/specialists", { description: "d", instructions: "i" }, 400],
        ["POST", "/api/specialists", { name: `${baseName}-desc`, description: "x".repeat(501), instructions: "i" }, 400],
        ["POST", "/api/specialists", { name: `${baseName}-inst`, description: "d", instructions: "x".repeat(20_001) }, 400],
        ["POST", "/api/specialists", { name: `${baseName}-sk`, description: "d", instructions: "i", enabledSkillIds: ["no-such-skill"] }, 400],
        ["POST", "/api/specialists", { name: `${baseName}-mcp`, description: "d", instructions: "i", connectorIds: ["no-such-mcp"] }, 400],
        ["POST", "/api/specialists", { name: `${baseName}-ex`, description: "d", instructions: "i", promptExamples: ["   "] }, 400],
        ["POST", "/api/specialists", { name: `${baseName}-tools`, description: "d", instructions: "i", runtime: { kind: "codex" }, allowedTools: ["read_file"] }, 400],
        ["PUT", `/api/specialists/${createdId}`, { enabled: "yes" }, 400],
        ["POST", "/api/specialists", null, 400],
        ["POST", "/api/specialists", [], 400],
        ["PUT", "/api/specialists/does-not-exist", { name: "x" }, 404],
        ["DELETE", "/api/specialists/does-not-exist", undefined, 404],
      ];
      for (const [method, path, body, status] of cases) {
        const res = await rawApi(product, path, method, body);
        expect(res.status, `${method} ${path} ${JSON.stringify(body)} -> ${res.text}`).toBe(status);
      }
    } finally {
      if (createdId) await deleteSafe(product, `/api/specialists/${createdId}`);
    }
  });

  test("E2E-M12-06-21 invalid capabilityAccess enum returns HTTP 400 instead of 500", async ({ product }) => {
    test.fail(true, "Known bug #3018: SPECIALIST_REJECTIONS omits invalid capabilityAccess message, returning HTTP 500 instead of 400");
    const name = `BadAccess-${randomUUID().slice(0, 6)}`;
    const res = await rawApi(product, "/api/specialists", "POST", {
      name,
      description: "d",
      instructions: "i",
      capabilityAccess: "invalid-mode",
    });
    const list = (await product.api("/api/specialists")) as Specialist[];
    expect(list.some((s) => s.name === name), "rejected request must not persist a dirty specialist").toBe(false);
    expect(res.status, res.text).toBe(400);
    expect(res.text).toMatch(/capabilityAccess/i);
  });

  test("E2E-M12-06-22 external runtime preserves advanced options on unrelated PUT and rejects invalid runtime options", async ({ product }) => {
    let specialistId: string | undefined;
    try {
      const runtime = {
        kind: "codex",
        model: "gpt-5.5",
        fallback: false,
        timeoutSeconds: 120,
        reasoningEffort: "high",
        execution: "direct",
      };
      const created = await rawApi(product, "/api/specialists", "POST", {
        name: `Rt-${randomUUID().slice(0, 6)}`,
        description: "runtime test",
        instructions: "run",
        runtime,
      });
      expect(created.status, created.text).toBe(201);
      specialistId = created.body.id;

      const updated = await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { description: "renamed desc" });
      expect(updated.status).toBe(200);
      expect(updated.body.runtime).toEqual(runtime);

      for (const bad of [
        { kind: "unknown" },
        { kind: "codex", apiKey: "secret-leak" },
        { kind: "codex", timeoutSeconds: 0 },
        { kind: "codex", reasoningEffort: "ultra" },
      ]) {
        const refused = await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { runtime: bad });
        expect(refused.status, JSON.stringify(bad)).toBe(400);
        expect(refused.text).not.toContain("secret-leak");
      }
    } finally {
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
    }
  });

  test("E2E-M12-06-23 concurrent duplicate-name POSTs yield exactly one 201 and one 400", async ({ product }) => {
    const base = `Race-${randomUUID().slice(0, 6)}`;
    let createdId: string | undefined;
    try {
      const [a, b] = await Promise.all([
        rawApi(product, "/api/specialists", "POST", { name: base, description: "d1", instructions: "i1" }),
        rawApi(product, "/api/specialists", "POST", { name: base.toUpperCase(), description: "d2", instructions: "i2" }),
      ]);
      const statuses = [a.status, b.status].sort((x, y) => x - y);
      expect(statuses).toEqual([201, 400]);
      createdId = a.status === 201 ? a.body.id : b.body.id;
      const matches = ((await product.api("/api/specialists")) as Specialist[]).filter(
        (s) => s.name.toLocaleLowerCase() === base.toLocaleLowerCase(),
      );
      expect(matches).toHaveLength(1);
    } finally {
      if (createdId) await deleteSafe(product, `/api/specialists/${createdId}`);
    }
  });

  test("E2E-M12-06-24 editing specialist mid-run does not pollute active run snapshot or instructions", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let projectId: string | undefined;
    let specialistId: string | undefined;
    let skillA: string | undefined;
    let skillB: string | undefined;

    try {
      modelId = await registerModel(product, stub, "snap-model");
      const sA = await rawApi(product, "/api/skills", "POST", { name: `sk-s1-${randomUUID().slice(0, 6)}`, description: "S1", instructions: "S1" });
      const sB = await rawApi(product, "/api/skills", "POST", { name: `sk-s2-${randomUUID().slice(0, 6)}`, description: "S2", instructions: "S2" });
      skillA = sA.body.id;
      skillB = sB.body.id;

      const markerV1 = `SNAP_V1_${randomUUID().slice(0, 6)}`;
      const markerV2 = `SNAP_V2_${randomUUID().slice(0, 6)}`;
      const spec = await rawApi(product, "/api/specialists", "POST", {
        name: `Snap-${randomUUID().slice(0, 6)}`,
        description: "snapshot isolation",
        instructions: markerV1,
        capabilityAccess: "specific",
        enabledSkillIds: [skillA],
        connectorIds: [],
      });
      specialistId = spec.body.id;

      const ctx = await createBoundSession(product, modelId, "snap-session", specialistId);
      projectId = ctx.projectId;

      let heldReached: () => void;
      const heldPromise = new Promise<void>((r) => { heldReached = r; });
      stub.holdNext = true;
      stub.onHeld = () => heldReached();

      const started = await rawApi(product, `/api/sessions/${ctx.sessionId}/runs`, "POST", { content: "Turn 1" });
      expect(started.status).toBe(201);
      const run1Id = started.body.id as string;
      await heldPromise;

      // Mutate specialist while run 1 is actively suspended in Hyperbot wire call.
      const mutated = await rawApi(product, `/api/specialists/${specialistId}`, "PUT", {
        instructions: markerV2,
        enabledSkillIds: [skillB],
      });
      expect(mutated.status).toBe(200);
      stub.release();

      let run1: SessionRun | undefined;
      await expect.poll(async () => {
        const runs = (await product.api(`/api/sessions/${ctx.sessionId}/runs`)) as SessionRun[];
        run1 = runs.find((r) => r.id === run1Id);
        return run1?.status;
      }, { timeout: 120_000 }).toBe("completed");

      expect(run1!.settingsSnapshot.enabledSkillIds).toEqual([skillA!]);
      expect(stub.captures[0]!.allText).toContain(markerV1);
      expect(stub.captures[0]!.allText).not.toContain(markerV2);

      // Next run receives the updated instructions & capabilities.
      stub.reset();
      const run2 = await runAndWait(product, ctx.sessionId, "Turn 2");
      expect(run2.status, run2.error).toBe("completed");
      expect(run2.settingsSnapshot.enabledSkillIds).toEqual([skillB!]);
      expect(stub.captures.some((c) => c.allText.includes(markerV2))).toBe(true);
    } finally {
      stub.release();
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (skillA) await deleteSafe(product, `/api/skills/${encodeURIComponent(skillA)}`);
      if (skillB) await deleteSafe(product, `/api/skills/${encodeURIComponent(skillB)}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-25 removed skill allows flag toggle, blocks stale core PUT, degrades Hyperbot run cleanly, and repairs", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let projectId: string | undefined;
    let specialistId: string | undefined;

    try {
      modelId = await registerModel(product, stub, "rm-skill-model");
      const sk = await rawApi(product, "/api/skills", "POST", { name: `temp-sk-${randomUUID().slice(0, 6)}`, description: "temp", instructions: "temp" });
      expect(sk.status).toBe(201);
      const skillId = sk.body.id as string;

      const spec = await rawApi(product, "/api/specialists", "POST", {
        name: `RmSkill-${randomUUID().slice(0, 6)}`,
        description: "removed skill test",
        instructions: "Continue gracefully",
        capabilityAccess: "specific",
        enabledSkillIds: [skillId],
        connectorIds: [],
      });
      specialistId = spec.body.id;

      // Delete the referenced skill.
      expect((await rawApi(product, `/api/skills/${encodeURIComponent(skillId)}`, "DELETE")).status).toBe(200);

      // Flag-only toggle still succeeds.
      expect((await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { enabled: false })).status).toBe(200);
      expect((await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { enabled: true })).status).toBe(200);

      // Core edit keeping stale skill is rejected with 400.
      const staleEdit = await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { description: "new desc" });
      expect(staleEdit.status).toBe(400);
      expect(staleEdit.body.error).toContain(skillId);

      // Bound Hyperbot run degrades cleanly omitting the removed skill.
      const ctx = await createBoundSession(product, modelId, "rm-skill-session", specialistId);
      projectId = ctx.projectId;
      const run = await runAndWait(product, ctx.sessionId, "Run with removed skill");
      expect(run.status, run.error).toBe("completed");
      expect(run.settingsSnapshot.enabledSkillIds).toEqual([]);

      // Repair removes the dead reference.
      const repaired = await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { enabledSkillIds: [] });
      expect(repaired.status).toBe(200);
      expect(repaired.body.enabledSkillIds).toEqual([]);
    } finally {
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-26 removed custom MCP degrades Hyperbot run cleanly and repairs", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let projectId: string | undefined;
    let specialistId: string | undefined;

    try {
      modelId = await registerModel(product, stub, "rm-mcp-model");
      const mcp = await rawApi(product, "/api/mcp/servers", "POST", {
        name: `TempMcp-${randomUUID().slice(0, 6)}`,
        transport: "stdio",
        command: process.execPath,
        args: [ECHO_SCRIPT],
        enabled: true,
      });
      expect(mcp.status, mcp.text).toBe(201);
      const mcpId = mcp.body.id as string;

      const spec = await rawApi(product, "/api/specialists", "POST", {
        name: `RmMcp-${randomUUID().slice(0, 6)}`,
        description: "removed mcp test",
        instructions: "Continue gracefully without MCP",
        capabilityAccess: "specific",
        enabledSkillIds: [],
        connectorIds: [mcpId],
      });
      expect(spec.status, spec.text).toBe(201);
      specialistId = spec.body.id;

      // Remove the custom MCP server.
      expect((await rawApi(product, `/api/mcp/servers/${mcpId}`, "DELETE")).status).toBe(200);

      // Flag toggle still works.
      expect((await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { enabled: false })).status).toBe(200);
      expect((await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { enabled: true })).status).toBe(200);

      const ctx = await createBoundSession(product, modelId, "rm-mcp-session", specialistId);
      projectId = ctx.projectId;
      const run = await runAndWait(product, ctx.sessionId, "Run with removed MCP");
      expect(run.status, run.error).toBe("completed");
      expect(run.settingsSnapshot.enabledConnectorIds).toEqual([]);

      const repaired = await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { connectorIds: [] });
      expect(repaired.status).toBe(200);
      expect(repaired.body.connectorIds).toEqual([]);
    } finally {
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-27 unauthenticated calls get 401, active binding blocks deletion, and disabled specialist returns 409 on new session", async ({ product }) => {
    let projectId: string | undefined;
    let specialistId: string | undefined;
    try {
      expect((await rawApi(product, "/api/specialists", "GET", undefined, null)).status).toBe(401);
      expect((await rawApi(product, "/api/specialists", "POST", { name: "x", description: "d", instructions: "i" }, null)).status).toBe(401);

      const spec = await rawApi(product, "/api/specialists", "POST", {
        name: `Guard-${randomUUID().slice(0, 6)}`,
        description: "guard test",
        instructions: "guard",
      });
      specialistId = spec.body.id;

      const proj = await rawApi(product, "/api/projects", "POST", { name: `GuardProj-${randomUUID().slice(0, 6)}` });
      projectId = (proj.body.project?.id ?? proj.body.id) as string;
      const firstSessionId = proj.body.firstSession.id as string;
      await rawApi(product, `/api/sessions/${firstSessionId}`, "PATCH", { specialistId });

      // Bound session blocks deletion.
      const refusedDel = await rawApi(product, `/api/specialists/${specialistId}`, "DELETE");
      expect(refusedDel.status).toBe(400);
      expect(refusedDel.body.error).toMatch(/referenced by a Session/i);

      // Disabling blocks creating a NEW session bound to it with 409 SPECIALIST_DISABLED.
      expect((await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { enabled: false })).status).toBe(200);
      const refusedSession = await rawApi(product, `/api/projects/${projectId}/sessions`, "POST", {
        title: "Should fail",
        specialistId,
      });
      expect(refusedSession.status).toBe(409);
      expect(refusedSession.body.code).toBe("SPECIALIST_DISABLED");

      // Unbinding allows deletion.
      await rawApi(product, `/api/sessions/${firstSessionId}`, "PATCH", { specialistId: null });
      expect((await rawApi(product, `/api/specialists/${specialistId}`, "DELETE")).status).toBe(200);
      specialistId = undefined;
    } finally {
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
    }
  });

  test("E2E-M12-06-28 promptExamples stay strictly out of Hyperbot wire system prompt", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const instrMarker = `INSTR_ONLY_${randomUUID().slice(0, 6)}`;
    const exMarker = `EXAMPLE_NEVER_IN_PROMPT_${randomUUID().slice(0, 6)}`;
    let modelId: string | undefined;
    let projectId: string | undefined;
    let specialistId: string | undefined;

    try {
      modelId = await registerModel(product, stub, "example-iso-model");
      const spec = await rawApi(product, "/api/specialists", "POST", {
        name: `ExIso-${randomUUID().slice(0, 6)}`,
        description: "example isolation",
        instructions: instrMarker,
        promptExamples: [exMarker],
      });
      specialistId = spec.body.id;

      const ctx = await createBoundSession(product, modelId, "ex-iso-session", specialistId);
      projectId = ctx.projectId;
      const run = await runAndWait(product, ctx.sessionId, "Check prompt isolation");
      expect(run.status, run.error).toBe("completed");
      expect(stub.captures.some((c) => c.allText.includes(instrMarker))).toBe(true);
      expect(stub.captures.some((c) => c.allText.includes(exMarker))).toBe(false);
    } finally {
      if (projectId) await deleteSafe(product, `/api/projects/${projectId}`, { confirmationId: projectId });
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-06-29 specialist configuration persists identically across cold restartApi()", async ({ product }) => {
    let specialistId: string | undefined;
    let skillId: string | undefined;
    try {
      const sk = await rawApi(product, "/api/skills", "POST", { name: `persist-sk-${randomUUID().slice(0, 6)}`, description: "p", instructions: "p" });
      skillId = sk.body.id;

      const created = await rawApi(product, "/api/specialists", "POST", {
        name: `Persist-${randomUUID().slice(0, 6)}`,
        description: "persist test",
        instructions: "Persist everything",
        capabilityAccess: "specific",
        enabledSkillIds: [skillId],
        connectorIds: ["pubmed"],
        promptExamples: ["Sample starter"],
        allowedTools: ["read_file"],
      });
      expect(created.status, created.text).toBe(201);
      specialistId = created.body.id;
      expect((await rawApi(product, `/api/specialists/${specialistId}`, "PUT", { enabled: false })).status).toBe(200);

      await product.restartApi();
      const loaded = ((await product.api("/api/specialists")) as Specialist[]).find((s) => s.id === specialistId);
      expect(loaded).toMatchObject({
        id: specialistId,
        capabilityAccess: "specific",
        enabledSkillIds: [skillId],
        connectorIds: ["pubmed"],
        promptExamples: ["Sample starter"],
        allowedTools: ["read_file"],
        enabled: false,
      });
    } finally {
      if (specialistId) await deleteSafe(product, `/api/specialists/${specialistId}`);
      if (skillId) await deleteSafe(product, `/api/skills/${encodeURIComponent(skillId)}`);
    }
  });
});
