// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-01 provider/model CRUD, real Hyperbot model-gateway first-turn routing,
 *   model switching, primary-model deletion (replacement and leave unset), API boundary
 *   validation, concurrent deletion serialization, connectivity probe error classification,
 *   end-to-end API key non-echo and dual-provider isolation, provider-field lock enforcement,
 *   and cold API restart persistence.
 * Cases: E2E-M15-01-14, E2E-M15-01-15, E2E-M15-01-16, E2E-M15-01-17, E2E-M15-01-18,
 *   E2E-M15-01-19, E2E-M15-01-20, E2E-M15-01-21, E2E-M15-01-22, E2E-M15-01-23,
 *   E2E-M15-01-24.
 * Steps:
 *   1. Launch the real Control API, real Hyperbot sidecar, and Desktop UI in isolated dataDir.
 *   2. Start owned loopback OpenAI-compatible wire stubs recording full auth headers and bodies.
 *   3. Exercise UI + API CRUD, Hyperbot turns, deletion, fault classification, secret isolation,
 *      and product.restartApi() cold-restart verification with strict cleanup in finally.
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
import type { Locator, Page } from "@playwright/test";
import type { ModelProfile, ModelProvider, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({});

test.use({
  productEnvironment: { SCIENCE_AGENT_EXECUTOR: "hyperbot" },
});

const tags = [
  "@category:st",
  "@isolation:global",
  "@os:linux",
  "@os:windows",
  "@arch:amd64",
  "@arch:arm64",
  "@model:mock",
  "@mocked",
];

type RecordedRequest = {
  authorization?: string;
  model: string;
  stream: boolean;
  path: string;
};

type StubServer = {
  baseUrl: string;
  origin: string;
  requests: RecordedRequest[];
  listing: Array<{ id: string }>;
  nextChatStatus: number | undefined;
  chatDelayMs: number;
  expectedKey: string | undefined;
  replyText: string;
  reset: () => void;
  close: () => Promise<void>;
};

async function startStub(options: {
  listing?: Array<{ id: string }>;
  expectedKey?: string;
  replyText?: string;
} = {}): Promise<StubServer> {
  const state: StubServer = {
    baseUrl: "",
    origin: "",
    requests: [],
    listing: options.listing ?? [
      { id: "hb-alpha" },
      { id: "hb-beta" },
      { id: "hb-switched" },
    ],
    nextChatStatus: undefined,
    chatDelayMs: 0,
    expectedKey: options.expectedKey,
    replyText: options.replyText ?? "Hyperbot gateway reply OK.",
    reset: () => {
      state.requests.length = 0;
      state.nextChatStatus = undefined;
      state.chatDelayMs = 0;
    },
    close: async () => undefined,
  };

  const server: Server = createServer(async (request, response) => {
    const reqUrl = request.url ?? "/";
    if (request.method === "GET" && reqUrl.endsWith("/models")) {
      state.requests.push({ authorization: request.headers.authorization, model: "", stream: false, path: reqUrl });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: state.listing }));
      return;
    }

    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as { model?: string; stream?: boolean }) : {};
    state.requests.push({
      authorization: request.headers.authorization,
      model: String(body.model ?? ""),
      stream: body.stream === true,
      path: reqUrl,
    });

    if (state.chatDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, state.chatDelayMs));
      if (response.destroyed) return;
    }
    if (state.nextChatStatus !== undefined) {
      const code = state.nextChatStatus;
      response.writeHead(code, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `Stub error ${code}` } }));
      return;
    }
    if (state.expectedKey && request.headers.authorization !== `Bearer ${state.expectedKey}`) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Stub rejected unauthorized key" } }));
      return;
    }

    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: `probe-${randomUUID().slice(0, 6)}`,
        object: "chat.completion",
        model: body.model ?? "unknown",
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      }));
      return;
    }

    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.write(`data: ${JSON.stringify({
      id: `hb-${randomUUID().slice(0, 6)}`,
      object: "chat.completion.chunk",
      model: body.model ?? "unknown",
      choices: [{ index: 0, delta: { role: "assistant", content: state.replyText }, finish_reason: null }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      id: `hb-end-${randomUUID().slice(0, 6)}`,
      object: "chat.completion.chunk",
      model: body.model ?? "unknown",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    })}\n\n`);
    response.end("data: [DONE]\n\n");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  state.origin = `http://127.0.0.1:${port}`;
  state.baseUrl = `${state.origin}/v1`;
  state.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}

async function rawApi(product: Product, path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${product.origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${product.token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

async function cleanupByBaseUrl(product: Product, baseUrl: string, fallbackModelId?: string) {
  if (fallbackModelId) {
    await product.api("/api/settings", { modelId: fallbackModelId }, "PUT").catch(() => undefined);
  }
  const catalog = (await product.api("/api/providers").catch(() => ({ providers: [] }))) as { providers: ModelProvider[] };
  for (const provider of catalog.providers.filter((p) => p.baseUrl === baseUrl)) {
    await product.api(`/api/providers/${provider.id}`, { replacementModelId: fallbackModelId ?? null }, "DELETE").catch(() => undefined);
  }
  const models = (await product.api("/api/models").catch(() => [])) as ModelProfile[];
  for (const model of models.filter((m) => m.baseUrl === baseUrl)) {
    await product.api(`/api/models/${model.id}`, { replacementModelId: fallbackModelId ?? null }, "DELETE").catch(() => undefined);
  }
}

async function runHyperbotTurn(product: Product, sessionId: string, prompt: string, expectedText: string): Promise<SessionRun> {
  const started = await rawApi(product, `/api/sessions/${sessionId}/runs`, "POST", { content: prompt });
  expect(started.status, `run create failed: ${started.text}`).toBeGreaterThanOrEqual(200);
  expect(started.status).toBeLessThan(300);

  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as SessionRun[];
    return runs.find((row) => row.prompt === prompt)?.status;
  }, { timeout: 60_000 }).toBe("completed");

  const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as SessionRun[];
  const run = runs.find((row) => row.prompt === prompt)!;
  const detail = (await product.api(`/api/sessions/${sessionId}`)) as SessionDetail;
  const assistant = detail.messages.find((m) => m.id === run.assistantMessageId);
  expect(assistant?.content).toContain(expectedText);
  return run;
}

async function fillAddModelForm(page: Page, settings: Locator, baseUrl: string, apiKey: string, modelId: string) {
  await settings.getByRole("button", { name: "Add model", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "Add model", exact: true });
  await modal.getByLabel("Base URL", { exact: true }).fill(baseUrl);
  await modal.getByPlaceholder("Enter an API key", { exact: true }).fill(apiKey);
  await modal.getByPlaceholder("e.g. deepseek-chat", { exact: true }).fill(modelId);
  return modal;
}

test.describe("M15-01 real Hyperbot provider/model CRUD", { tag: tags }, () => {
  test("E2E-M15-01-14 UI draft probe saves on submit and completes first turn through Hyperbot model gateway", async ({ page, product, openSettings, workspace }) => {
    const key = `sk-hb-first-${randomUUID().replaceAll("-", "")}`;
    const replyText = `HB-first-${randomUUID().slice(0, 6)}`;
    const stub = await startStub({ expectedKey: key, replyText });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const settings = await openSettings("Models");
      const modal = await fillAddModelForm(page, settings, stub.baseUrl, key, "hb-alpha");

      await modal.getByRole("button", { name: "Test connection", exact: true }).click();
      await expect(modal.locator(".test-result.is-ok")).toBeVisible({ timeout: 15_000 });
      expect(((await product.api("/api/models")) as ModelProfile[]).filter((m) => m.baseUrl === stub.baseUrl)).toEqual([]);

      await modal.getByRole("button", { name: "Save", exact: true }).click();
      await expect(modal).toBeHidden({ timeout: 15_000 });

      const added = ((await product.api("/api/models")) as ModelProfile[]).find((m) => m.baseUrl === stub.baseUrl);
      expect(added?.model).toBe("hb-alpha");
      expect(((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId).toBe(added!.id);

      const session = (await product.api(`/api/projects/${workspace.id}/sessions`, { title: `HB first ${randomUUID().slice(0, 6)}` })) as { id: string };
      const run = await runHyperbotTurn(product, session.id, "Confirm Hyperbot gateway route.", replyText);
      expect(run.settingsSnapshot.modelId).toBe(added!.id);
      const streamed = stub.requests.filter((r) => r.stream);
      expect(streamed.length).toBeGreaterThanOrEqual(1);
      expect(streamed.every((r) => r.model === "hb-alpha" && r.authorization === `Bearer ${key}`)).toBe(true);
    } finally {
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });

  test("E2E-M15-01-15 setting primary, editing timeout, and switching provider model routes new Hyperbot turn to switched ID", async ({ page, product, openSettings, workspace }) => {
    const key = `sk-hb-switch-${randomUUID().replaceAll("-", "")}`;
    const replyText = `HB-switch-${randomUUID().slice(0, 6)}`;
    const stub = await startStub({ expectedKey: key, replyText });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const provider = (await product.api("/api/providers", {
        name: `Switch Provider ${randomUUID().slice(0, 6)}`,
        baseUrl: stub.baseUrl,
        apiVariant: "openai",
        apiToken: key,
      })) as ModelProvider;
      const profile = (await product.api(`/api/providers/${provider.id}/models`, {
        model: "hb-alpha",
        setGlobalDefault: false,
      })) as ModelProfile;

      await page.reload();
      const settings = await openSettings("Models");
      const card = settings.getByRole("region", { name: provider.name, exact: true });
      const row = card.locator(".model-row").filter({ hasText: "hb-alpha" });
      await row.getByRole("button", { name: "Set as primary", exact: true }).click();
      await expect(row).toContainText("Primary");

      await row.locator(".model-row-main").click();
      const timeoutInput = row.getByLabel("Test timeout (seconds)", { exact: true });
      await timeoutInput.fill("17");
      await timeoutInput.press("Enter");
      await expect.poll(async () => ((await product.api("/api/models")) as ModelProfile[]).find((m) => m.id === profile.id)?.connectivityTimeoutMs).toBe(17_000);

      const picker = row.locator(".list-select-trigger");
      await expect(picker).toBeEnabled();
      await picker.click();
      await page.getByRole("option", { name: "hb-switched", exact: true }).click();
      await expect.poll(async () => ((await product.api("/api/models")) as ModelProfile[]).find((m) => m.id === profile.id)?.model).toBe("hb-switched");

      const session = (await product.api(`/api/projects/${workspace.id}/sessions`, { title: `HB switch ${randomUUID().slice(0, 6)}` })) as { id: string };
      await runHyperbotTurn(product, session.id, "Use the switched model id.", replyText);
      const streamed = stub.requests.filter((r) => r.stream);
      expect(streamed.length).toBeGreaterThanOrEqual(1);
      expect(streamed.at(-1)?.model).toBe("hb-switched");
      expect(streamed.at(-1)?.authorization).toBe(`Bearer ${key}`);
    } finally {
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });

  test("E2E-M15-01-16 deleting non-primary preserves primary; deleting primary atomically switches to chosen replacement", async ({ page, product, openSettings, workspace }) => {
    const key = `sk-hb-del-${randomUUID().replaceAll("-", "")}`;
    const replyText = `HB-repl-${randomUUID().slice(0, 6)}`;
    const stub = await startStub({ expectedKey: key, replyText });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const modelA = (await product.api("/api/models", {
        name: `Primary A ${randomUUID().slice(0, 5)}`,
        model: "hb-alpha",
        baseUrl: stub.baseUrl,
        apiVariant: "openai",
        apiToken: key,
      })) as ModelProfile;
      const modelB = (await product.api("/api/models", {
        name: `Secondary B ${randomUUID().slice(0, 5)}`,
        model: "hb-beta",
        baseUrl: stub.baseUrl,
        apiVariant: "openai",
        apiToken: key,
      })) as ModelProfile;
      await product.api("/api/settings", { modelId: modelA.id }, "PUT");

      await page.reload();
      const settings = await openSettings("Models");
      const rowB = settings.locator(".model-row").filter({ hasText: modelB.name });
      await rowB.getByRole("button", { name: "Delete", exact: true }).click();
      await page.locator(".confirm-dialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(rowB).toHaveCount(0);
      expect(((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId).toBe(modelA.id);

      const rowA = settings.locator(".model-row").filter({ hasText: modelA.name });
      await rowA.getByRole("button", { name: "Delete", exact: true }).click();
      await page.locator(".confirm-dialog select").selectOption(product.model.id);
      await page.locator(".confirm-dialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(rowA).toHaveCount(0);
      expect(((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId).toBe(product.model.id);

      const session = (await product.api(`/api/projects/${workspace.id}/sessions`, { title: `HB after repl ${randomUUID().slice(0, 6)}` })) as { id: string };
      await runHyperbotTurn(product, session.id, "Confirm default fallback works.", "Owned partial answer. Owned final answer.");
    } finally {
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });

  test("E2E-M15-01-17 deleting primary with leave unset clears global default and explicit session returns SESSION_MODEL_UNAVAILABLE", async ({ page, product, openSettings, workspace }) => {
    const key = `sk-hb-unset-${randomUUID().replaceAll("-", "")}`;
    const stub = await startStub({ expectedKey: key });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const target = (await product.api("/api/models", {
        name: `Unset Target ${randomUUID().slice(0, 5)}`,
        model: "hb-alpha",
        baseUrl: stub.baseUrl,
        apiVariant: "openai",
        apiToken: key,
      })) as ModelProfile;
      await product.api("/api/settings", { modelId: target.id }, "PUT");
      const pinned = (await product.api(`/api/projects/${workspace.id}/sessions`, {
        title: `Pinned deleted ${randomUUID().slice(0, 5)}`,
        modelId: target.id,
      })) as { id: string };
      await product.api(`/api/sessions/${pinned.id}`, { modelId: target.id }, "PATCH");

      await page.reload();
      const settings = await openSettings("Models");
      const row = settings.locator(".model-row").filter({ hasText: target.name });
      await row.getByRole("button", { name: "Delete", exact: true }).click();
      const confirm = page.locator(".confirm-dialog");
      await confirm.locator("select").selectOption("");
      await confirm.getByRole("button", { name: "Delete", exact: true }).click();
      await expect(row).toHaveCount(0);

      expect(((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId).toBeUndefined();
      const runAttempt = await rawApi(product, `/api/sessions/${pinned.id}/runs`, "POST", { content: "Should fail." });
      expect(runAttempt.status).toBe(400);
      expect((runAttempt.json as { code?: string })?.code).toBe("SESSION_MODEL_UNAVAILABLE");
    } finally {
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });

  test("E2E-M15-01-18 API boundary rejects invalid replacementModelId, missing IDs, overlong model ID, and invalid baseUrl", async ({ product }) => {
    const stub = await startStub({ expectedKey: "sk-hb-bound" });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    let modelId = "";
    try {
      const created = (await product.api("/api/models", {
        name: `Boundary ${randomUUID().slice(0, 5)}`,
        model: "hb-alpha",
        baseUrl: stub.baseUrl,
        apiVariant: "openai",
        apiToken: "sk-hb-bound",
      })) as ModelProfile;
      modelId = created.id;

      // Invalid replacementModelId cases must return 400 and leave the model intact.
      for (const bad of [{ replacementModelId: "nonexistent-model-id" }, { replacementModelId: modelId }, { replacementModelId: 123 }]) {
        const res = await rawApi(product, `/api/models/${modelId}`, "DELETE", bad);
        expect(res.status, `expected 400 for ${JSON.stringify(bad)}, got ${res.status}: ${res.text}`).toBe(400);
      }
      expect(((await product.api("/api/models")) as ModelProfile[]).some((m) => m.id === modelId)).toBe(true);

      // Missing model/provider returns 404.
      expect((await rawApi(product, `/api/models/missing-${randomUUID()}`, "DELETE")).status).toBe(404);
      expect((await rawApi(product, `/api/providers/missing-${randomUUID()}`, "DELETE")).status).toBe(404);

      // Delete once succeeds (200), repeat delete returns 404.
      expect((await rawApi(product, `/api/models/${modelId}`, "DELETE", { replacementModelId: null })).status).toBe(200);
      expect((await rawApi(product, `/api/models/${modelId}`, "DELETE")).status).toBe(404);
      modelId = "";

      // Invalid baseUrl & overlong model ID must return 400 (never 500).
      const badUrl = await rawApi(product, "/api/providers", "POST", { name: "Bad URL", baseUrl: "ftp://invalid.example/v1" });
      expect(badUrl.status, `invalid baseUrl got ${badUrl.status}: ${badUrl.text}`).toBe(400);

      const provider = (await product.api("/api/providers", { name: "Long Check", baseUrl: stub.baseUrl, apiVariant: "openai", apiToken: "sk-hb-bound" })) as ModelProvider;
      const longModel = await rawApi(product, `/api/providers/${provider.id}/models`, "POST", { model: "a".repeat(513) });
      expect(longModel.status, `overlong model got ${longModel.status}: ${longModel.text}`).toBe(400);
    } finally {
      if (modelId) await rawApi(product, `/api/models/${modelId}`, "DELETE", { replacementModelId: origDefault });
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });

  test("E2E-M15-01-19 draft test-connection endpoint rejects missing consent, empty/overlong model, and malformed types with 400", async ({ product }) => {
    const baseUrl = `http://127.0.0.1:9/v1`;
    const beforeProviders = ((await product.api("/api/providers")) as { providers: ModelProvider[] }).providers.length;
    const beforeModels = ((await product.api("/api/models")) as ModelProfile[]).length;

    const cases = [
      { baseUrl, model: "m", apiToken: "sk-x" }, // missing consent
      { consent: true, baseUrl, model: "   ", apiToken: "sk-x" },
      { consent: true, baseUrl, model: "x".repeat(513), apiToken: "sk-x" },
      { consent: true, baseUrl, model: 123, apiToken: "sk-x" },
      { consent: true, baseUrl, model: "m", name: 999, apiToken: "sk-x" },
      { consent: true, baseUrl, model: "m", connectivityTimeoutMs: "abc", apiToken: "sk-x" },
    ];
    for (const payload of cases) {
      const res = await rawApi(product, "/api/providers/test-connection", "POST", payload);
      expect(res.status, `expected 400 for ${JSON.stringify(payload)}, got ${res.status}: ${res.text}`).toBe(400);
    }

    expect(((await product.api("/api/providers")) as { providers: ModelProvider[] }).providers).toHaveLength(beforeProviders);
    expect(((await product.api("/api/models")) as ModelProfile[])).toHaveLength(beforeModels);
  });

  test("E2E-M15-01-20 concurrent DELETE /api/models/:id serializes to exactly one 200 and one 404", async ({ product }) => {
    const stub = await startStub({ expectedKey: "sk-hb-race" });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const target = (await product.api("/api/models", {
        name: `Race ${randomUUID().slice(0, 5)}`,
        model: "hb-alpha",
        baseUrl: stub.baseUrl,
        apiVariant: "openai",
        apiToken: "sk-hb-race",
      })) as ModelProfile;
      const [r1, r2] = await Promise.all([
        rawApi(product, `/api/models/${target.id}`, "DELETE", { replacementModelId: null }),
        rawApi(product, `/api/models/${target.id}`, "DELETE", { replacementModelId: null }),
      ]);
      expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 404]);
      expect(((await product.api("/api/models")) as ModelProfile[]).some((m) => m.id === target.id)).toBe(false);
    } finally {
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });

  test("E2E-M15-01-21 connectivity probe classifies 401/404/500/timeout accurately and recovers on 200", async ({ product }) => {
    const key = `sk-hb-fault-${randomUUID().slice(0, 8)}`;
    const stub = await startStub({ expectedKey: key });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const provider = (await product.api("/api/providers", {
        name: `Fault Provider ${randomUUID().slice(0, 5)}`,
        baseUrl: stub.baseUrl,
        apiVariant: "openai",
        apiToken: key,
      })) as ModelProvider;
      const profile = (await product.api(`/api/providers/${provider.id}/models`, {
        model: "hb-alpha",
        setGlobalDefault: false,
      })) as ModelProfile;

      const cases: Array<{ status?: number; delayMs?: number; timeoutMs?: number; expected: string }> = [
        { status: 401, expected: "authorization" },
        { status: 404, expected: "not_found" },
        { status: 500, expected: "provider_error" },
        { delayMs: 400, timeoutMs: 100, expected: "timeout" },
      ];
      for (const c of cases) {
        stub.reset();
        stub.nextChatStatus = c.status;
        stub.chatDelayMs = c.delayMs ?? 0;
        const tested = await rawApi(product, `/api/models/${profile.id}/test`, "POST", {
          consent: true,
          ...(c.timeoutMs !== undefined ? { connectivityTimeoutMs: c.timeoutMs } : {}),
        });
        expect(tested.status).toBe(200);
        expect((tested.json as { ok: boolean; category: string })).toMatchObject({ ok: false, category: c.expected });
        const stored = ((await product.api("/api/models")) as ModelProfile[]).find((m) => m.id === profile.id);
        expect(stored?.lastConnectivityTest?.category).toBe(c.expected);
        expect(stored?.lastConnectivityTest?.ok).toBe(false);
      }

      stub.reset();
      const recovered = await rawApi(product, `/api/models/${profile.id}/test`, "POST", { consent: true });
      expect(recovered.status).toBe(200);
      expect((recovered.json as { ok: boolean })).toMatchObject({ ok: true });
    } finally {
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });

  test("E2E-M15-01-22 API keys never echo in responses, DOM, or diagnostics and dual providers stay strictly isolated", async ({ page, product, openSettings, workspace }) => {
    const key1 = `sk-iso-one-${randomUUID().replaceAll("-", "")}`;
    const key2 = `sk-iso-two-${randomUUID().replaceAll("-", "")}`;
    const stub1 = await startStub({ expectedKey: key1, listing: [{ id: "iso-one" }], replyText: "ISO-ONE-OK" });
    const stub2 = await startStub({ expectedKey: key2, listing: [{ id: "iso-two" }], replyText: "ISO-TWO-OK" });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const p1 = await rawApi(product, "/api/providers", "POST", { name: `Iso One ${randomUUID().slice(0, 5)}`, baseUrl: stub1.baseUrl, apiVariant: "openai", apiToken: key1 });
      const p2 = await rawApi(product, "/api/providers", "POST", { name: `Iso Two ${randomUUID().slice(0, 5)}`, baseUrl: stub2.baseUrl, apiVariant: "openai", apiToken: key2 });
      expect(p1.status).toBe(201);
      expect(p2.status).toBe(201);
      expect(p1.text).not.toContain(key1);
      expect(p2.text).not.toContain(key2);

      const m1 = (await product.api(`/api/providers/${(p1.json as ModelProvider).id}/models`, { model: "iso-one", setGlobalDefault: false })) as ModelProfile;
      const m2 = (await product.api(`/api/providers/${(p2.json as ModelProvider).id}/models`, { model: "iso-two", setGlobalDefault: false })) as ModelProfile;

      const test1 = await rawApi(product, `/api/models/${m1.id}/test`, "POST", { consent: true });
      expect(test1.text).not.toContain(key1);
      expect(JSON.stringify(await product.api("/api/providers"))).not.toContain(key1);
      expect(JSON.stringify(await product.api("/api/providers"))).not.toContain(key2);
      expect(JSON.stringify(await product.api("/api/models"))).not.toContain(key1);
      expect(JSON.stringify(await product.api("/api/models"))).not.toContain(key2);

      // Copy diagnostics via UI and verify no plaintext keys leak.
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: async (text: string) => { (window as unknown as { __diag?: string }).__diag = text; } },
        });
      });
      await page.reload();
      const settings = await openSettings("Models");
      const domText = await settings.innerText();
      expect(domText).not.toContain(key1);
      expect(domText).not.toContain(key2);
      const row1 = settings.locator(".model-row").filter({ hasText: "iso-one" });
      await row1.locator(".model-row-main").click();
      await row1.getByRole("button", { name: "Copy diagnostics", exact: true }).click();
      await expect(row1.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
      const diag = await page.evaluate(() => (window as unknown as { __diag?: string }).__diag ?? "");
      expect(diag).not.toContain(key1);
      expect(diag).not.toContain(key2);

      // Run turns on both models and prove zero cross-provider key leakage.
      stub1.reset();
      stub2.reset();
      const s1 = (await product.api(`/api/projects/${workspace.id}/sessions`, { title: `Iso s1 ${randomUUID().slice(0, 5)}`, modelId: m1.id })) as { id: string };
      await product.api(`/api/sessions/${s1.id}`, { modelId: m1.id }, "PATCH");
      await runHyperbotTurn(product, s1.id, "Call provider 1.", "ISO-ONE-OK");

      const s2 = (await product.api(`/api/projects/${workspace.id}/sessions`, { title: `Iso s2 ${randomUUID().slice(0, 5)}`, modelId: m2.id })) as { id: string };
      await product.api(`/api/sessions/${s2.id}`, { modelId: m2.id }, "PATCH");
      await runHyperbotTurn(product, s2.id, "Call provider 2.", "ISO-TWO-OK");

      expect(stub1.requests.filter((r) => r.stream).every((r) => r.authorization === `Bearer ${key1}`)).toBe(true);
      expect(stub2.requests.filter((r) => r.stream).every((r) => r.authorization === `Bearer ${key2}`)).toBe(true);
      expect(stub1.requests.some((r) => r.authorization === `Bearer ${key2}`)).toBe(false);
      expect(stub2.requests.some((r) => r.authorization === `Bearer ${key1}`)).toBe(false);
    } finally {
      await cleanupByBaseUrl(product, stub1.baseUrl, origDefault);
      await cleanupByBaseUrl(product, stub2.baseUrl, origDefault);
      await stub1.close();
      await stub2.close();
    }
  });

  test("E2E-M15-01-23 provider-backed model rejects PUT /api/models/:id changes to baseUrl or apiProtocol", async ({ product }) => {
    const stub = await startStub({ expectedKey: "sk-hb-lock" });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const provider = (await product.api("/api/providers", {
        name: `Lock Provider ${randomUUID().slice(0, 5)}`,
        baseUrl: stub.baseUrl,
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        apiToken: "sk-hb-lock",
      })) as ModelProvider;
      const profile = (await product.api(`/api/providers/${provider.id}/models`, {
        model: "hb-alpha",
        setGlobalDefault: false,
      })) as ModelProfile;

      const changeUrl = await rawApi(product, `/api/models/${profile.id}`, "PUT", {
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://hijacked.example/v1",
        model: profile.model,
        name: profile.name,
      });
      expect(changeUrl.status).toBe(400);

      const changeProto = await rawApi(product, `/api/models/${profile.id}`, "PUT", {
        apiProtocol: "anthropic-messages",
        apiVariant: "anthropic-legacy",
        baseUrl: stub.baseUrl,
        model: profile.model,
        name: profile.name,
      });
      expect(changeProto.status).toBe(400);

      const after = ((await product.api("/api/models")) as ModelProfile[]).find((m) => m.id === profile.id);
      expect(after?.baseUrl).toBe(stub.baseUrl);
      expect(after?.apiProtocol).toBe("openai-chat-completions");
    } finally {
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });

  test("E2E-M15-01-24 model records, timeout, probe result, replacement default, and cleared result persist across cold API restarts", async ({ page, product, openSettings, workspace }) => {
    const key = `sk-hb-persist-${randomUUID().replaceAll("-", "")}`;
    const replyText = `HB-restart-${randomUUID().slice(0, 6)}`;
    const stub = await startStub({ expectedKey: key, replyText });
    const origDefault = ((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId ?? product.model.id;
    try {
      const provider = (await product.api("/api/providers", {
        name: `Persist Provider ${randomUUID().slice(0, 5)}`,
        baseUrl: stub.baseUrl,
        apiVariant: "openai",
        apiToken: key,
      })) as ModelProvider;
      const keepModel = (await product.api(`/api/providers/${provider.id}/models`, {
        model: "hb-alpha",
        connectivityTimeoutMs: 22_000,
        setGlobalDefault: false,
      })) as ModelProfile;
      const dropModel = (await product.api(`/api/providers/${provider.id}/models`, {
        model: "hb-beta",
        setGlobalDefault: false,
      })) as ModelProfile;

      await product.api("/api/settings", { modelId: dropModel.id }, "PUT");
      const probed = await rawApi(product, `/api/models/${keepModel.id}/test`, "POST", { consent: true });
      expect(probed.status).toBe(200);
      expect((probed.json as { ok: boolean }).ok).toBe(true);

      // Delete primary dropModel and atomically replace with keepModel.
      expect((await rawApi(product, `/api/models/${dropModel.id}`, "DELETE", { replacementModelId: keepModel.id })).status).toBe(200);

      // Cold restart #1.
      await product.restartApi();
      const modelsAfter1 = (await product.api("/api/models")) as ModelProfile[];
      expect(modelsAfter1.some((m) => m.id === dropModel.id)).toBe(false);
      const reloadedKeep = modelsAfter1.find((m) => m.id === keepModel.id);
      expect(reloadedKeep?.connectivityTimeoutMs).toBe(22_000);
      expect(reloadedKeep?.lastConnectivityTest?.ok).toBe(true);
      expect(((await product.api("/api/settings")) as { overrides: { modelId?: string } }).overrides.modelId).toBe(keepModel.id);

      // Encrypted key still works for a real Hyperbot turn after restart.
      const session = (await product.api(`/api/projects/${workspace.id}/sessions`, { title: `HB persist ${randomUUID().slice(0, 5)}` })) as { id: string };
      await runHyperbotTurn(product, session.id, "Post-restart Hyperbot check.", replyText);

      // UI reflects persisted state, then dismiss probe result and cold restart #2.
      await page.reload();
      const settings = await openSettings("Models");
      const row = settings.locator(".model-row").filter({ hasText: "hb-alpha" });
      await expect(row).toContainText("Primary");
      await row.locator(".model-row-main").click();
      await expect(row.locator(".model-test-record")).toBeVisible();
      await row.getByRole("button", { name: "Dismiss result", exact: true }).click();
      await expect(row.locator(".model-test-record")).toHaveCount(0);

      await product.restartApi();
      const afterClear = ((await product.api("/api/models")) as ModelProfile[]).find((m) => m.id === keepModel.id);
      expect(afterClear?.lastConnectivityTest).toBeUndefined();
    } finally {
      await cleanupByBaseUrl(product, stub.baseUrl, origDefault);
      await stub.close();
    }
  });
});
