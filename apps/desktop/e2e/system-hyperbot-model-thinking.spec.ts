// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-02 session model routing, thinking mode/effort wire fields, mid-run
 *   snapshot isolation, invalid PATCH validation, upstream 500 recovery, vision enforcement,
 *   and API-restart persistence through the real Control API and Hyperbot model gateway.
 * Cases: E2E-M15-02-13, E2E-M15-02-14, E2E-M15-02-15, E2E-M15-02-16, E2E-M15-02-17,
 *   E2E-M15-02-18, E2E-M15-02-19a, E2E-M15-02-19b, E2E-M15-02-20.
 * Steps:
 *   1. Launch the real Control API, real Hyperbot sidecar, and Desktop UI in isolated dataDir.
 *   2. Point test models at an in-spec loopback OpenAI stub that records full request bodies.
 *   3. Exercise switching, thinking settings, mid-run hold, invalid PATCH, 500 recovery,
 *      vision checks (ink/read + Hyperbot read_file image injection), and restartApi() reload.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and isolated Store.
 * Type: mocked
 * LLM: Deterministic local loopback HTTP stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated dataDir, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({});

test.use({
  productEnvironment: { SCIENCE_AGENT_EXECUTOR: "hyperbot" },
});

const tags = [
  "@category:st",
  "@isolation:global",
  "@os:windows",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:mock",
  "@mocked",
];

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

type RecordedChatRequest = {
  body: Record<string, unknown>;
  model: string;
  at: number;
};

type WireStub = {
  baseUrl: string;
  requests: RecordedChatRequest[];
  hold: boolean;
  heldCount: number;
  failModels: Set<string>;
  plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  reset: () => void;
  release: () => void;
  waitForHeld: (count?: number, timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
};

async function startWireStub(): Promise<WireStub> {
  const pending = new Set<() => void>();
  const holdWaiters: Array<{ target: number; resolve: () => void }> = [];
  const requests: RecordedChatRequest[] = [];
  const failModels = new Set<string>();
  const plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  let hold = false;
  let heldCount = 0;

  const notifyWaiters = () => {
    for (let i = holdWaiters.length - 1; i >= 0; i -= 1) {
      if (heldCount >= holdWaiters[i]!.target) {
        holdWaiters.splice(i, 1)[0]!.resolve();
      }
    }
  };

  const server: Server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        data: [
          { id: "model-alpha" },
          { id: "model-beta" },
          { id: "deepseek-wire" },
          { id: "openai-plain" },
          { id: "vision-off-wire" },
        ],
      }));
      return;
    }

    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const modelName = String(body.model ?? "");
    requests.push({ body, model: modelName, at: Date.now() });

    if (failModels.has(modelName)) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `Stub 500 for ${modelName}` } }));
      return;
    }

    if (body.stream) {
      const planned = plannedToolCalls[0];
      if (planned && replyWithDiscovery(body, [planned.name], response)) return;

      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const tool = plannedToolCalls.shift();
      if (tool) {
        response.write(`data: ${JSON.stringify({
          id: `tool-${randomUUID().slice(0, 6)}`,
          object: "chat.completion.chunk",
          model: modelName,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: `call_${randomUUID().slice(0, 8)}`,
                type: "function",
                function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }

      response.write(`data: ${JSON.stringify({
        id: "wire-stream",
        object: "chat.completion.chunk",
        model: modelName,
        choices: [{ index: 0, delta: { role: "assistant", content: `partial:${modelName} ` }, finish_reason: null }],
      })}\n\n`);

      if (hold) {
        heldCount += 1;
        notifyWaiters();
        await new Promise<void>((done) => {
          pending.add(done);
          response.once("close", () => {
            pending.delete(done);
            done();
          });
        });
      }
      if (!response.destroyed) {
        response.write(`data: ${JSON.stringify({
          id: "wire-stream",
          object: "chat.completion.chunk",
          model: modelName,
          choices: [{ index: 0, delta: { content: `done:${modelName}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })}\n\n`);
        response.end("data: [DONE]\n\n");
      }
      return;
    }

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "wire-completion",
      choices: [{ message: { role: "assistant", content: `nonstream:${modelName}` }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    get hold() { return hold; },
    set hold(value: boolean) { hold = value; },
    get heldCount() { return heldCount; },
    failModels,
    plannedToolCalls,
    reset: () => {
      requests.length = 0;
      failModels.clear();
      plannedToolCalls.length = 0;
      hold = false;
      heldCount = 0;
    },
    release: () => {
      hold = false;
      for (const done of pending) done();
      pending.clear();
    },
    waitForHeld: (target = 1, timeoutMs = 30_000) => {
      if (heldCount >= target) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${target} held model call(s)`)), timeoutMs);
        holdWaiters.push({ target, resolve: () => { clearTimeout(timer); resolve(); } });
      });
    },
    close: async () => {
      hold = false;
      for (const done of pending) done();
      pending.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function createWireModel(
  product: Product,
  stub: WireStub,
  opts: {
    name: string;
    model: string;
    apiVariant?: string;
    thinkingMode?: "auto" | "enabled" | "disabled";
    thinkingEffort?: "low" | "medium" | "high" | "xhigh" | "max";
    vision?: boolean;
  },
): Promise<{ id: string; name: string; model: string }> {
  return product.api("/api/models", {
    apiProtocol: "openai-chat-completions",
    apiToken: "canary-wire-model-token",
    apiVariant: opts.apiVariant ?? "openai",
    baseUrl: stub.baseUrl,
    model: opts.model,
    name: opts.name,
    ...(opts.thinkingMode !== undefined ? { thinkingMode: opts.thinkingMode } : {}),
    ...(opts.thinkingEffort !== undefined ? { thinkingEffort: opts.thinkingEffort } : {}),
    ...(opts.vision !== undefined ? { vision: opts.vision } : {}),
  }) as Promise<{ id: string; name: string; model: string }>;
}

async function updateWireModel(
  product: Product,
  stub: WireStub,
  modelId: string,
  opts: {
    name: string;
    model: string;
    apiVariant?: string;
    thinkingMode?: "auto" | "enabled" | "disabled";
    thinkingEffort?: "low" | "medium" | "high" | "xhigh" | "max";
    vision?: boolean;
  },
) {
  return product.api(`/api/models/${modelId}`, {
    apiProtocol: "openai-chat-completions",
    apiVariant: opts.apiVariant ?? "deepseek",
    baseUrl: stub.baseUrl,
    model: opts.model,
    name: opts.name,
    ...(opts.thinkingMode !== undefined ? { thinkingMode: opts.thinkingMode } : {}),
    ...(opts.thinkingEffort !== undefined ? { thinkingEffort: opts.thinkingEffort } : {}),
    ...(opts.vision !== undefined ? { vision: opts.vision } : {}),
  }, "PUT");
}

async function openWorkspaceSession(page: import("@playwright/test").Page, sessionId: string, title?: string) {
  const main = page.locator("main.main-area");
  if ((await main.getAttribute("data-session-id")) === sessionId) return;
  const heading = page.locator(".task-head-title");
  const row = title
    ? page.locator(".side-session").filter({ hasText: title }).first()
    : page.locator(".side-session").first();
  await expect.poll(async () => (title ? (await heading.isVisible() && (await heading.textContent()) === title) : false) || await row.isVisible(), {
    timeout: 30_000,
  }).toBe(true);
  if (await row.isVisible() && (await main.getAttribute("data-session-id")) !== sessionId) {
    await row.click();
  }
  await expect(main).toHaveAttribute("data-session-id", sessionId, { timeout: 30_000 });
}

async function deleteModelSafe(product: Product, modelId: string | undefined) {
  if (!modelId) return;
  await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
}

async function createIsolatedSession(product: Product, title: string, modelId: string): Promise<{ projectId: string; sessionId: string }> {
  const created = await product.api("/api/projects", { name: `Proj-${title}-${randomUUID().slice(0, 6)}` }) as {
    project: { id: string };
    firstSession: { id: string };
  };
  await product.api(`/api/sessions/${created.firstSession.id}`, { modelId, title }, "PATCH");
  return { projectId: created.project.id, sessionId: created.firstSession.id };
}

async function deleteProjectSafe(product: Product, projectId: string | undefined) {
  if (!projectId) return;
  await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
}

async function waitForRunTerminal(product: Product, sessionId: string, minCount = 1, timeoutMs = 45_000) {
  let lastRuns: Array<{ id: string; status: string }> = [];
  await expect.poll(async () => {
    lastRuns = (await product.api(`/api/sessions/${sessionId}/runs`)) as Array<{ id: string; status: string }>;
    if (lastRuns.length < minCount) return "waiting";
    return lastRuns[lastRuns.length - 1]!.status;
  }, { timeout: timeoutMs }).toMatch(/^(completed|failed|cancelled)$/);
  return lastRuns[lastRuns.length - 1]!;
}

async function sendTurnViaApi(product: Product, sessionId: string, content: string) {
  const url = `${product.origin}/api/sessions/${sessionId}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${product.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ content }),
  });
  await res.text();
  return res.status;
}

function hasImagePart(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((msg) => {
    if (!msg || typeof msg !== "object") return false;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) return false;
    return content.some((part) => {
      if (!part || typeof part !== "object") return false;
      const t = (part as { type?: string }).type;
      return t === "image_url" || t === "image";
    });
  });
}

test.describe("M15-02 Hyperbot model gateway, thinking, vision, and persistence", { tag: tags }, () => {
  let stub: WireStub;

  test.beforeAll(async () => {
    stub = await startWireStub();
  });

  test.afterAll(async () => {
    await stub?.close();
  });

  test.beforeEach(() => {
    stub.reset();
  });

  test("E2E-M15-02-13 switching session model via UI routes the next Hyperbot turn to the new model", async ({ product, page, workspace }) => {
    const suffix = randomUUID().slice(0, 6);
    const alpha = await createWireModel(product, stub, { name: `Alpha ${suffix}`, model: "model-alpha" });
    const beta = await createWireModel(product, stub, { name: `Beta ${suffix}`, model: "model-beta" });
    try {
      const title = `Switch-${suffix}`;
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: alpha.id, title }, "PATCH");
      await page.reload();
      await openWorkspaceSession(page, workspace.sessionId, title);
      await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", alpha.id);

      await page.locator("#composer-textarea").fill("First turn on alpha");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const firstRun = await waitForRunTerminal(product, workspace.sessionId, 1);
      expect(firstRun.status).toBe("completed");
      expect(stub.requests.some((r) => r.model === "model-alpha")).toBe(true);

      const betaStart = stub.requests.length;
      await page.locator(".composer-model-pill").click();
      await page.locator(`.model-option[data-model-id="${beta.id}"]`).click();
      await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", beta.id);

      await page.locator("#composer-textarea").fill("Second turn on beta");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const secondRun = await waitForRunTerminal(product, workspace.sessionId, 2);
      expect(secondRun.status).toBe("completed");
      expect(stub.requests.slice(betaStart).some((r) => r.model === "model-beta")).toBe(true);
      expect(stub.requests.slice(betaStart).some((r) => r.model === "model-alpha")).toBe(false);
    } finally {
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: product.model.id }, "PATCH").catch(() => undefined);
      await deleteModelSafe(product, alpha.id);
      await deleteModelSafe(product, beta.id);
    }
  });

  test("E2E-M15-02-14 Hyperbot gateway forwards exact deepseek thinking fields for enabled, disabled, and auto", async ({ product }) => {
    const suffix = randomUUID().slice(0, 6);
    const ds = await createWireModel(product, stub, {
      name: `DeepSeek Wire ${suffix}`,
      model: "deepseek-wire",
      apiVariant: "deepseek",
      thinkingMode: "enabled",
      thinkingEffort: "high",
    });
    const session = await createIsolatedSession(product, `thinking-wire-${suffix}`, ds.id);
    try {
      // 1. enabled + high
      await sendTurnViaApi(product, session.sessionId, "Check enabled high");
      const r1 = await waitForRunTerminal(product, session.sessionId, 1);
      expect(r1.status).toBe("completed");
      const enabledReq = stub.requests.find((r) => r.model === "deepseek-wire");
      expect(enabledReq).toBeDefined();
      expect(enabledReq!.body.thinking).toEqual({ type: "enabled" });
      expect(enabledReq!.body.reasoning_effort).toBe("high");

      // 2. disabled
      await updateWireModel(product, stub, ds.id, { name: ds.name, model: ds.model, thinkingMode: "disabled" });
      const mark2 = stub.requests.length;
      await sendTurnViaApi(product, session.sessionId, "Check disabled");
      const r2 = await waitForRunTerminal(product, session.sessionId, 2);
      expect(r2.status).toBe("completed");
      const disabledReq = stub.requests.slice(mark2).find((r) => r.model === "deepseek-wire");
      expect(disabledReq).toBeDefined();
      expect(disabledReq!.body.thinking).toEqual({ type: "disabled" });
      expect(disabledReq!.body.reasoning_effort).toBeUndefined();

      // 3. auto
      await updateWireModel(product, stub, ds.id, { name: ds.name, model: ds.model, thinkingMode: "auto" });
      const mark3 = stub.requests.length;
      await sendTurnViaApi(product, session.sessionId, "Check auto");
      const r3 = await waitForRunTerminal(product, session.sessionId, 3);
      expect(r3.status).toBe("completed");
      const autoReq = stub.requests.slice(mark3).find((r) => r.model === "deepseek-wire");
      expect(autoReq).toBeDefined();
      expect(autoReq!.body.thinking).toBeUndefined();
      expect(autoReq!.body.reasoning_effort).toBeUndefined();
    } finally {
      await deleteProjectSafe(product, session.projectId);
      await deleteModelSafe(product, ds.id);
    }
  });

  test("E2E-M15-02-15 mid-run model and thinking changes do not contaminate the active turn", async ({ product }) => {
    const suffix = randomUUID().slice(0, 6);
    const alpha = await createWireModel(product, stub, {
      name: `Hold Alpha ${suffix}`,
      model: "model-alpha",
      apiVariant: "deepseek",
      thinkingMode: "enabled",
      thinkingEffort: "low",
    });
    const beta = await createWireModel(product, stub, {
      name: `Hold Beta ${suffix}`,
      model: "model-beta",
      apiVariant: "deepseek",
      thinkingMode: "disabled",
    });
    const session = await createIsolatedSession(product, `midrun-${suffix}`, alpha.id);
    try {
      stub.hold = true;
      const turn1Promise = sendTurnViaApi(product, session.sessionId, "Long running turn");
      await stub.waitForHeld(1);

      // Change session model and original model thinking while turn 1 is in flight.
      await product.api(`/api/sessions/${session.sessionId}`, { modelId: beta.id }, "PATCH");
      await updateWireModel(product, stub, alpha.id, { name: alpha.name, model: alpha.model, thinkingMode: "disabled" });

      const duringHold = stub.requests.length;
      stub.release();
      await turn1Promise;
      const r1 = await waitForRunTerminal(product, session.sessionId, 1);
      expect(r1.status).toBe("completed");
      const turn1Reqs = stub.requests.slice(0, duringHold);
      expect(turn1Reqs.every((r) => r.model === "model-alpha")).toBe(true);
      expect(turn1Reqs[0]!.body.thinking).toEqual({ type: "enabled" });
      expect(turn1Reqs[0]!.body.reasoning_effort).toBe("low");

      // Next turn picks up beta + disabled cleanly.
      const mark2 = stub.requests.length;
      await sendTurnViaApi(product, session.sessionId, "Next turn after change");
      const r2 = await waitForRunTerminal(product, session.sessionId, 2);
      expect(r2.status).toBe("completed");
      const turn2Reqs = stub.requests.slice(mark2);
      expect(turn2Reqs.some((r) => r.model === "model-beta")).toBe(true);
      expect(turn2Reqs.find((r) => r.model === "model-beta")!.body.thinking).toEqual({ type: "disabled" });
    } finally {
      stub.release();
      await deleteProjectSafe(product, session.projectId);
      await deleteModelSafe(product, alpha.id);
      await deleteModelSafe(product, beta.id);
    }
  });

  test("E2E-M15-02-16 invalid session PATCH thinkingMode and mixed approvalMode are rejected with 400", async ({ product }) => {
    const suffix = randomUUID().slice(0, 6);
    const alpha = await createWireModel(product, stub, { name: `Patch Guard ${suffix}`, model: "model-alpha" });
    const session = await createIsolatedSession(product, `patch-guard-${suffix}`, alpha.id);
    try {
      const before = await product.api(`/api/sessions/${session.sessionId}`) as { modelId: string; thinkingMode?: string };
      const badThinking = await fetch(`${product.origin}/api/sessions/${session.sessionId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ thinkingMode: "off" }),
      });
      expect(badThinking.status).toBe(400);

      const mixed = await fetch(`${product.origin}/api/sessions/${session.sessionId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ approvalMode: "always_allow", modelId: product.model.id }),
      });
      expect(mixed.status).toBe(400);

      const after = await product.api(`/api/sessions/${session.sessionId}`) as { modelId: string; thinkingMode?: string };
      expect(after.modelId).toBe(before.modelId);
      expect(after.thinkingMode).toBe(before.thinkingMode);
    } finally {
      await deleteProjectSafe(product, session.projectId);
      await deleteModelSafe(product, alpha.id);
    }
  });

  test("E2E-M15-02-17 openai variant with no thinking control strips legacy thinking fields before upstream call", async ({ product }) => {
    const suffix = randomUUID().slice(0, 6);
    const plain = await createWireModel(product, stub, {
      name: `Plain OpenAI ${suffix}`,
      model: "openai-plain",
      apiVariant: "openai",
      thinkingMode: "enabled",
      thinkingEffort: "high",
    });
    const session = await createIsolatedSession(product, `plain-strip-${suffix}`, plain.id);
    try {
      await sendTurnViaApi(product, session.sessionId, "Check stripped thinking");
      const run = await waitForRunTerminal(product, session.sessionId, 1);
      expect(run.status).toBe("completed");
      const req = stub.requests.find((r) => r.model === "openai-plain");
      expect(req).toBeDefined();
      expect(req!.body.thinking).toBeUndefined();
      expect(req!.body.reasoning_effort).toBeUndefined();
    } finally {
      await deleteProjectSafe(product, session.projectId);
      await deleteModelSafe(product, plain.id);
    }
  });

  test("E2E-M15-02-18 upstream 500 surfaces failure card and switching back recovers next turn", async ({ product, page, workspace }) => {
    const suffix = randomUUID().slice(0, 6);
    const alpha = await createWireModel(product, stub, { name: `Ok Alpha ${suffix}`, model: "model-alpha" });
    const beta = await createWireModel(product, stub, { name: `Fail Beta ${suffix}`, model: "model-beta" });
    try {
      const title = `Fail500-${suffix}`;
      stub.failModels.add("model-beta");
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: beta.id, title }, "PATCH");
      await page.reload();
      await openWorkspaceSession(page, workspace.sessionId, title);
      await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", beta.id);
      await page.locator("#composer-textarea").fill("Prompt that hits 500");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const failedRun = await waitForRunTerminal(product, workspace.sessionId, 1);
      expect(failedRun.status).toBe("failed");
      await expect(page.locator("section.run-failure")).toBeVisible();
      await expect(page.getByText("Prompt that hits 500")).toBeVisible();

      // Switch back to working model and send again.
      await page.locator(".composer-model-pill").click();
      await page.locator(`.model-option[data-model-id="${alpha.id}"]`).click();
      await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", alpha.id);
      await page.locator("#composer-textarea").fill("Recovery prompt on alpha");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const okRun = await waitForRunTerminal(product, workspace.sessionId, 2);
      expect(okRun.status).toBe("completed");
      expect(stub.requests.some((r) => r.model === "model-alpha")).toBe(true);
    } finally {
      stub.failModels.clear();
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: product.model.id }, "PATCH").catch(() => undefined);
      await deleteModelSafe(product, alpha.id);
      await deleteModelSafe(product, beta.id);
    }
  });

  test("E2E-M15-02-19a ink read API rejects vision-disabled models with 409 INK_MODEL_NOT_VISION", async ({ product }) => {
    const suffix = randomUUID().slice(0, 6);
    const textOnly = await createWireModel(product, stub, {
      name: `Text Only Ink ${suffix}`,
      model: "vision-off-wire",
      vision: false,
    });
    const session = await createIsolatedSession(product, `ink-reject-${suffix}`, textOnly.id);
    try {
      const res = await fetch(`${product.origin}/api/sessions/${session.sessionId}/ink/read`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          modelId: textOnly.id,
          source: {
            kind: "strokes",
            strokes: [{
              id: "s1",
              t0: 0,
              pointerId: 1,
              pointerType: "mouse",
              points: [[1, 1, 0.5, 0, 0, 0], [20, 20, 0.5, 0, 0, 10]],
            }],
          },
        }),
      });
      expect(res.status).toBe(409);
      const body = await res.json() as { code?: string };
      expect(body.code).toBe("INK_MODEL_NOT_VISION");
      expect(stub.requests).toHaveLength(0);
    } finally {
      await deleteProjectSafe(product, session.projectId);
      await deleteModelSafe(product, textOnly.id);
    }
  });

  test("E2E-M15-02-19b Hyperbot gateway must not forward image blocks to a model marked vision: false", async ({ product }) => {
    test.fail(true, "Known bug #2974: Hyperbot model gateway unconditionally injects image blocks even when model.vision is false");
    const suffix = randomUUID().slice(0, 6);
    const textOnly = await createWireModel(product, stub, {
      name: `No Vision Wire ${suffix}`,
      model: "vision-off-wire",
      vision: false,
    });
    const session = await createIsolatedSession(product, `hb-vision-${suffix}`, textOnly.id);
    try {
      // Upload a 1x1 PNG into the session workspace.
      const form = new FormData();
      form.append("file", new Blob([TINY_PNG], { type: "image/png" }), "tiny.png");
      const uploadRes = await fetch(`${product.origin}/api/sessions/${session.sessionId}/workspace/upload?conflict=rename`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}` },
        body: form,
      });
      expect(uploadRes.ok).toBe(true);

      // Ask the stub to read tiny.png via read_file on turn 1 so workspace registers an sd-vision-image marker.
      stub.plannedToolCalls.push({ name: "read_file", arguments: { path: "tiny.png" } });
      await sendTurnViaApi(product, session.sessionId, "Inspect tiny.png and describe it");
      const run = await waitForRunTerminal(product, session.sessionId, 1);
      expect(run.status).toBe("completed");
      // Guard against false-pass if the tool call never ran before completion.
      expect(stub.requests.length, "stub must serve both the read_file tool call and the follow-up turn").toBeGreaterThanOrEqual(2);

      const forwardedWithImage = stub.requests.some((r) => hasImagePart(r.body.messages));
      expect(forwardedWithImage, "Hyperbot gateway must not inject image blocks when model.vision is false").toBe(false);
    } finally {
      await deleteProjectSafe(product, session.projectId);
      await deleteModelSafe(product, textOnly.id);
    }
  });

  test("E2E-M15-02-20 session model, vision flag, and thinking defaults persist across API restart", async ({ product, page, workspace }) => {
    const suffix = randomUUID().slice(0, 6);
    const ds = await createWireModel(product, stub, {
      name: `Persist DS ${suffix}`,
      model: "deepseek-wire",
      apiVariant: "deepseek",
      vision: false,
    });
    try {
      const title = `Persist-${suffix}`;
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: ds.id, title }, "PATCH");
      await updateWireModel(product, stub, ds.id, {
        name: ds.name,
        model: ds.model,
        thinkingMode: "enabled",
        thinkingEffort: "medium",
        vision: true,
      });

      await product.restartApi();
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible();
      await openWorkspaceSession(page, workspace.sessionId, title);
      await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", ds.id);

      await page.locator(".composer-model-pill").click();
      await expect(page.locator(".model-menu-thinking")).toContainText("medium");
      await page.keyboard.press("Escape");

      const models = (await product.api("/api/models")) as Array<{
        id: string;
        thinkingMode?: string;
        thinkingEffort?: string;
        vision?: boolean;
      }>;
      expect(models.find((m) => m.id === ds.id)).toMatchObject({
        thinkingMode: "enabled",
        thinkingEffort: "medium",
        vision: true,
      });
      const detail = (await product.api(`/api/sessions/${workspace.sessionId}`)) as { modelId: string };
      expect(detail.modelId).toBe(ds.id);
    } finally {
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: product.model.id }, "PATCH").catch(() => undefined);
      await deleteModelSafe(product, ds.id);
    }
  });
});
