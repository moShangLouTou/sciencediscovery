// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-07 global model usage and period statistics against the
 *   real Control API and real Hyperbot sidecar: single-turn and multi-turn
 *   tool-call token reconciliation without double counting, cross-profile
 *   switching and descending order, session deletion cleanup, missing usage
 *   reporting, reversed-date/missing-session/invalid-export boundaries,
 *   real-backend rapid range-switch race protection, unauthenticated 401 and
 *   API key non-leakage, CSV formula-injection escaping and JSON export parity,
 *   and cold API restart persistence.
 * Cases: E2E-M15-07-13, E2E-M15-07-14, E2E-M15-07-15, E2E-M15-07-16,
 *   E2E-M15-07-17, E2E-M15-07-18, E2E-M15-07-19, E2E-M15-07-20, E2E-M15-07-21,
 *   E2E-M15-07-22.
 * Steps:
 *   1. Launch real Control API, real Hyperbot sidecar, and Desktop UI in an
 *      isolated dataDir with owned loopback OpenAI-compatible wire stubs.
 *   2. Execute Hyperbot single-turn, multi-turn tool-call, cross-profile, and
 *      unreported-usage turns returning deterministic usage objects.
 *   3. Cross-check /api/sessions/:id/usage, /api/usage/models,
 *      /api/usage/analytics, /api/usage/analytics/export, UI Model usage pane,
 *      session deletion, auth/export security, and product.restartApi().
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
import type {
  GlobalModelUsageSummary,
  ModelProfile,
  ModelUsageAnalyticsSummary,
  SessionDetail,
  SessionRun,
  SessionUsageSummary,
} from "@sciencediscovery/schema";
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

type UsagePayload = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
};

type StubTurn = {
  replyText?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  usage?: UsagePayload | null;
};

type UsageStub = {
  baseUrl: string;
  origin: string;
  calls: Array<{ model: string; stream: boolean; hasToolResult: boolean; toolNames: string[] }>;
  queue: StubTurn[];
  defaultUsage: UsagePayload | null;
  defaultReply: string;
  close: () => Promise<void>;
};

async function startUsageStub(options: { defaultUsage?: UsagePayload | null; defaultReply?: string } = {}): Promise<UsageStub> {
  const stub: UsageStub = {
    baseUrl: "",
    origin: "",
    calls: [],
    queue: [],
    defaultUsage: options.defaultUsage === undefined
      ? { prompt_tokens: 13, completion_tokens: 19, total_tokens: 32, prompt_tokens_details: { cached_tokens: 5 } }
      : options.defaultUsage,
    defaultReply: options.defaultReply ?? "Usage stub reply OK.",
    close: async () => undefined,
  };

  const server: Server = createServer(async (request, response) => {
    const reqUrl = request.url ?? "/";
    if (request.method === "GET" && reqUrl.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "usage-stub-model" }] }));
      return;
    }

    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw
      ? (JSON.parse(raw) as {
        model?: string;
        stream?: boolean;
        messages?: Array<{ role?: string }>;
        tools?: Array<{ function?: { name?: string } }>;
      })
      : {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const hasToolResult = messages.some((m) => m.role === "tool");
    const toolNames = (body.tools ?? []).map((t) => t.function?.name).filter((n): n is string => Boolean(n));
    const model = String(body.model ?? "usage-stub-model");
    stub.calls.push({ model, stream: body.stream === true, hasToolResult, toolNames });

    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: `sync-${randomUUID().slice(0, 6)}`,
        object: "chat.completion",
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        ...(stub.defaultUsage ? { usage: stub.defaultUsage } : {}),
      }));
      return;
    }

    const step = stub.queue.shift();
    const usage = step && "usage" in step ? step.usage : stub.defaultUsage;
    const reply = step?.replyText ?? stub.defaultReply;

    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    if (step?.toolName) {
      const chosenTool = step.toolName === "__AUTO_READ__"
        ? (toolNames.find((n) => n === "search_skills")
          ?? toolNames.find((n) => n === "list_dir")
          ?? toolNames.find((n) => /list|search|read/i.test(n))
          ?? toolNames[0]
          ?? "")
        : step.toolName;
      const args = step.toolName === "__AUTO_READ__" && chosenTool === "search_skills"
        ? { query: "usage" }
        : (step.toolArgs ?? {});
      response.write(`data: ${JSON.stringify({
        id: `tc-${randomUUID().slice(0, 6)}`,
        object: "chat.completion.chunk",
        model,
        choices: [{
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{
              index: 0,
              id: `call_${randomUUID().slice(0, 8)}`,
              type: "function",
              function: { name: chosenTool, arguments: JSON.stringify(args) },
            }],
          },
          finish_reason: null,
        }],
      })}\n\n`);
      response.write(`data: ${JSON.stringify({
        id: `tc-end-${randomUUID().slice(0, 6)}`,
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        ...(usage ? { usage } : {}),
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }

    response.write(`data: ${JSON.stringify({
      id: `txt-${randomUUID().slice(0, 6)}`,
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      id: `txt-end-${randomUUID().slice(0, 6)}`,
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(usage ? { usage } : {}),
    })}\n\n`);
    response.end("data: [DONE]\n\n");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  stub.origin = `http://127.0.0.1:${port}`;
  stub.baseUrl = `${stub.origin}/v1`;
  stub.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return stub;
}

async function rawFetch(origin: string, path: string, options: { token?: string; method?: string; body?: unknown } = {}) {
  const response = await fetch(`${origin}${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

async function createModel(product: Product, name: string, baseUrl: string, apiToken: string): Promise<ModelProfile> {
  return (await product.api("/api/models", {
    name,
    model: "usage-stub-model",
    apiToken,
    apiProtocol: "openai-chat-completions",
    apiVariant: "openai",
    baseUrl,
  })) as ModelProfile;
}

async function runHyperbotTurn(product: Product, sessionId: string, prompt: string, expectedText: string): Promise<SessionRun> {
  const started = await rawFetch(product.origin, `/api/sessions/${sessionId}/runs`, {
    token: product.token,
    method: "POST",
    body: { content: prompt },
  });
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

test.describe("M15-07 model usage and period statistics (real Hyperbot)", { tag: tags }, () => {
  test("E2E-M15-07-13 single Hyperbot turn reconciles exact tokens across session, global, analytics APIs, and UI without double counting", async ({ product, workspace, openSettings }) => {
    const stub = await startUsageStub({
      defaultUsage: { prompt_tokens: 13, completion_tokens: 19, total_tokens: 32, prompt_tokens_details: { cached_tokens: 5 } },
      defaultReply: "Single turn usage verified.",
    });
    const secret = `sk-usage-13-${randomUUID().replaceAll("-", "")}`;
    let modelId = "";
    try {
      const profile = await createModel(product, `HB Single ${randomUUID().slice(0, 6)}`, stub.baseUrl, secret);
      modelId = profile.id;
      await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Exact single usage" }, "PATCH");
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: profile.id }, "PATCH");

      await runHyperbotTurn(product, workspace.sessionId, "Report single turn usage", "Single turn usage verified.");
      expect(stub.calls.filter((c) => c.stream)).toHaveLength(1);

      const sessionUsage = (await product.api(`/api/sessions/${workspace.sessionId}/usage`)) as SessionUsageSummary;
      const taskInvocations = sessionUsage.invocations.filter((i) => i.invocationKind === "task");
      expect(taskInvocations).toHaveLength(1);
      expect(taskInvocations[0]).toMatchObject({
        modelProfileId: profile.id,
        inputTokens: 13,
        outputTokens: 19,
        totalTokens: 32,
        cacheReadTokens: 5,
        usageStatus: "reported",
      });
      expect(sessionUsage.totals).toMatchObject({ inputTokens: 13, outputTokens: 19, totalTokens: 32, cacheReadTokens: 5 });

      const globalUsage = (await product.api("/api/usage/models")) as GlobalModelUsageSummary;
      const globalProfile = globalUsage.byModel.find((m) => m.modelProfileId === profile.id);
      expect(globalProfile?.bucket).toMatchObject({ inputTokens: 13, outputTokens: 19, totalTokens: 32, cacheReadTokens: 5 });

      const analytics = (await product.api("/api/usage/analytics?includeExchangeRates=false")) as ModelUsageAnalyticsSummary;
      expect(analytics.overview).toMatchObject({ inputTokens: 13, outputTokens: 19, totalTokens: 32, cacheReadTokens: 5 });

      const dialog = await openSettings("Model usage");
      const metrics = dialog.locator(".usage-settings-metric dd");
      await expect(metrics.nth(0)).toHaveAttribute("title", "32");
      await expect(metrics.nth(1)).toHaveAttribute("title", "13");
      await expect(metrics.nth(2)).toHaveAttribute("title", "19");
      const row = dialog.locator(".usage-settings-table tbody tr").filter({ hasText: profile.name });
      await expect(row).toHaveCount(1);
      await expect(row.getByRole("cell")).toHaveText(["13", "19", "32"]);
    } finally {
      if (modelId) await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-07-14 multi-turn Hyperbot tool-call run sums both model calls exactly without double counting the summary event", async ({ product, workspace }) => {
    const stub = await startUsageStub({
      defaultUsage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    const secret = `sk-usage-14-${randomUUID().replaceAll("-", "")}`;
    let modelId = "";
    try {
      const profile = await createModel(product, `HB Multi ${randomUUID().slice(0, 6)}`, stub.baseUrl, secret);
      modelId = profile.id;
      await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Multi-turn usage" }, "PATCH");
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: profile.id }, "PATCH");

      stub.queue.push(
        { toolName: "__AUTO_READ__", usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
        { replyText: "Multi-turn usage complete.", usage: { prompt_tokens: 23, completion_tokens: 9, total_tokens: 32 } },
      );

      await runHyperbotTurn(product, workspace.sessionId, "Use a read tool then reply", "Multi-turn usage complete.");
      expect(stub.calls.filter((c) => c.stream).length).toBeGreaterThanOrEqual(2);
      expect(stub.calls.some((c) => c.hasToolResult)).toBe(true);

      const sessionUsage = (await product.api(`/api/sessions/${workspace.sessionId}/usage`)) as SessionUsageSummary;
      expect(sessionUsage.totals).toMatchObject({ inputTokens: 34, outputTokens: 16, totalTokens: 50 });

      const analytics = (await product.api("/api/usage/analytics?includeExchangeRates=false")) as ModelUsageAnalyticsSummary;
      expect(analytics.overview).toMatchObject({ inputTokens: 34, outputTokens: 16, totalTokens: 50 });
    } finally {
      if (modelId) await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-07-15 switching model profiles in a session separates both rows and orders descending by total tokens", async ({ product, workspace, openSettings }) => {
    const stub = await startUsageStub({ defaultReply: "Profile switch OK." });
    let modelAId = "";
    let modelBId = "";
    try {
      const profileA = await createModel(product, `Low Profile ${randomUUID().slice(0, 6)}`, stub.baseUrl, `sk-a-${randomUUID().replaceAll("-", "")}`);
      const profileB = await createModel(product, `High Profile ${randomUUID().slice(0, 6)}`, stub.baseUrl, `sk-b-${randomUUID().replaceAll("-", "")}`);
      modelAId = profileA.id;
      modelBId = profileB.id;

      await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Cross-profile session" }, "PATCH");

      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: profileA.id }, "PATCH");
      stub.queue.push({ replyText: "From A", usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } });
      await runHyperbotTurn(product, workspace.sessionId, "First turn on A", "From A");

      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: profileB.id }, "PATCH");
      stub.queue.push({ replyText: "From B", usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 } });
      await runHyperbotTurn(product, workspace.sessionId, "Second turn on B", "From B");

      const dialog = await openSettings("Model usage");
      const rows = dialog.locator(".usage-settings-table tbody tr");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0).getByRole("rowheader")).toContainText(profileB.name);
      await expect(rows.nth(0).getByRole("cell")).toHaveText(["40", "60", "100"]);
      await expect(rows.nth(1).getByRole("rowheader")).toContainText(profileA.name);
      await expect(rows.nth(1).getByRole("cell")).toHaveText(["4", "6", "10"]);
      await expect(dialog.locator(".usage-settings-metric dd").nth(0)).toHaveAttribute("title", "110");
    } finally {
      if (modelAId) await product.api(`/api/models/${modelAId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      if (modelBId) await product.api(`/api/models/${modelBId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-07-16 deleting a session removes its tokens from global analytics while preserving other sessions", async ({ product, workspace }) => {
    const other = await product.api(`/api/projects/${workspace.id}/sessions`, { title: "Keep usage session" });
    await product.migrateOfflineStore(`
      await store.appendModelInvocationUsage({
        id: ${JSON.stringify(randomUUID())}, invocationId: ${JSON.stringify(randomUUID())}, attemptIndex: 0, invocationKind: "task",
        projectId: ${JSON.stringify(workspace.id)}, sessionId: ${JSON.stringify(workspace.sessionId)},
        model: "round2-local", modelProfileId: ${JSON.stringify(product.model.id)}, modelProfileName: "Round2 local model",
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
        inputTokens: 15, outputTokens: 25, totalTokens: 40, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, usageStatus: "reported"
      });
      await store.appendModelInvocationUsage({
        id: ${JSON.stringify(randomUUID())}, invocationId: ${JSON.stringify(randomUUID())}, attemptIndex: 0, invocationKind: "task",
        projectId: ${JSON.stringify(workspace.id)}, sessionId: ${JSON.stringify(other.id)},
        model: "round2-local", modelProfileId: ${JSON.stringify(product.model.id)}, modelProfileName: "Round2 local model",
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
        inputTokens: 7, outputTokens: 3, totalTokens: 10, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, usageStatus: "reported"
      });
    `);

    const before = (await product.api("/api/usage/analytics?includeExchangeRates=false")) as ModelUsageAnalyticsSummary;
    expect(before.overview.totalTokens).toBe(50);

    await product.api(`/api/sessions/${workspace.sessionId}`, { confirmationId: workspace.sessionId }, "DELETE");

    const afterAnalytics = (await product.api("/api/usage/analytics?includeExchangeRates=false")) as ModelUsageAnalyticsSummary;
    expect(afterAnalytics.overview).toMatchObject({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
    const afterGlobal = (await product.api("/api/usage/models")) as GlobalModelUsageSummary;
    expect(afterGlobal.totals.totalTokens).toBe(10);
  });

  test("E2E-M15-07-17 Hyperbot turn with omitted usage records provider-not-reported and UI displays dashes with incomplete notice", async ({ product, workspace, openSettings }) => {
    const stub = await startUsageStub({ defaultUsage: null, defaultReply: "No usage returned." });
    let modelId = "";
    try {
      const profile = await createModel(product, `HB NoUsage ${randomUUID().slice(0, 6)}`, stub.baseUrl, `sk-nou-${randomUUID().replaceAll("-", "")}`);
      modelId = profile.id;
      await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Unreported usage" }, "PATCH");
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: profile.id }, "PATCH");

      await runHyperbotTurn(product, workspace.sessionId, "Reply without usage", "No usage returned.");

      const sessionUsage = (await product.api(`/api/sessions/${workspace.sessionId}/usage`)) as SessionUsageSummary;
      expect(sessionUsage.totals.unreportedInvocationCount).toBe(1);
      expect(sessionUsage.totals.reportedInvocationCount).toBe(0);
      expect(sessionUsage.totals.totalTokens).toBeNull();

      const dialog = await openSettings("Model usage");
      const metrics = dialog.locator(".usage-settings-metric dd");
      for (const index of [0, 1, 2]) {
        await expect(metrics.nth(index)).toHaveText("—");
        await expect(metrics.nth(index)).toHaveAttribute("title", "Not reported");
      }
      await expect(dialog.getByRole("status")).toContainText("Only reported usage");
    } finally {
      if (modelId) await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-07-18 reversed date range, invalid timeZone, missing session usage, and unknown export format return safe responses", async ({ product }) => {
    const reversed = await rawFetch(product.origin, "/api/usage/analytics?from=2026-12-31&to=2026-01-01&includeExchangeRates=false", { token: product.token });
    expect(reversed.status).toBe(200);
    const reversedJson = JSON.parse(reversed.text) as ModelUsageAnalyticsSummary;
    expect(reversedJson.dailyByModel).toHaveLength(0);
    expect(reversedJson.overview.totalTokens).toBe(0);

    const badTz = await rawFetch(product.origin, "/api/usage/analytics?timeZone=Invalid/Zone&includeExchangeRates=false", { token: product.token });
    expect(badTz.status).toBe(200);
    const badTzJson = JSON.parse(badTz.text) as ModelUsageAnalyticsSummary;
    expect(badTzJson.filters.timeZone).toBe("Asia/Shanghai");

    const missingSession = await rawFetch(product.origin, `/api/sessions/missing-${randomUUID().slice(0, 8)}/usage`, { token: product.token });
    expect(missingSession.status).toBe(404);

    const badFormat = await rawFetch(product.origin, "/api/usage/analytics/export?format=xml", { token: product.token });
    expect(badFormat.status).toBe(400);
  });

  test("E2E-M15-07-19 real-backend rapid week to today switch ignores late week response and does not poison week cache", async ({ page, product, workspace, openSettings }) => {
    const now = new Date();
    const yesterday = new Date(now.getTime() - 86_400_000);
    await product.migrateOfflineStore(`
      await store.appendModelInvocationUsage({
        id: ${JSON.stringify(randomUUID())}, invocationId: ${JSON.stringify(randomUUID())}, attemptIndex: 0, invocationKind: "task",
        projectId: ${JSON.stringify(workspace.id)}, sessionId: ${JSON.stringify(workspace.sessionId)},
        model: "round2-local", modelProfileId: ${JSON.stringify(product.model.id)}, modelProfileName: "Round2 local model",
        startedAt: ${JSON.stringify(now.toISOString())}, finishedAt: ${JSON.stringify(now.toISOString())},
        inputTokens: 3, outputTokens: 4, totalTokens: 7, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, usageStatus: "reported"
      });
      await store.appendModelInvocationUsage({
        id: ${JSON.stringify(randomUUID())}, invocationId: ${JSON.stringify(randomUUID())}, attemptIndex: 0, invocationKind: "task",
        projectId: ${JSON.stringify(workspace.id)}, sessionId: ${JSON.stringify(workspace.sessionId)},
        model: "round2-local", modelProfileId: ${JSON.stringify(product.model.id)}, modelProfileName: "Round2 local model",
        startedAt: ${JSON.stringify(yesterday.toISOString())}, finishedAt: ${JSON.stringify(yesterday.toISOString())},
        inputTokens: 10, outputTokens: 20, totalTokens: 30, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, usageStatus: "reported"
      });
    `);

    let releaseWeek!: () => void;
    const weekGate = new Promise<void>((done) => { releaseWeek = done; });
    let weekHeld = false;
    let weekDelivered = false;
    let count = 0;

    await page.route("**/api/usage/analytics?*", async (route) => {
      count += 1;
      const callIndex = count;
      const actual = await route.fetch();
      if (callIndex === 1) {
        weekHeld = true;
        await weekGate;
      }
      await route.fulfill({ response: actual }).catch(() => undefined);
      if (callIndex === 1) weekDelivered = true;
    });
    try {
      const dialog = await openSettings("Model usage");
      await expect.poll(() => weekHeld).toBe(true);
      await dialog.getByRole("button", { name: "Today", exact: true }).click();
      const total = dialog.locator(".usage-settings-metric dd").nth(0);
      await expect(total).toHaveAttribute("title", "7");

      releaseWeek();
      await expect.poll(() => weekDelivered).toBe(true);
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      await expect(total).toHaveAttribute("title", "7");

      await dialog.getByRole("button", { name: "Last 7 days", exact: true }).click();
      await expect(total).toHaveAttribute("title", "37");
    } finally {
      releaseWeek();
      await page.unroute("**/api/usage/analytics?*");
    }
  });

  test("E2E-M15-07-20 usage endpoints reject unauthenticated requests with 401 and never leak model API keys", async ({ product, workspace }) => {
    const secret = `sk-usage-secret-${randomUUID().replaceAll("-", "")}`;
    const stub = await startUsageStub();
    let modelId = "";
    try {
      const profile = await createModel(product, `Secret Guard ${randomUUID().slice(0, 6)}`, stub.baseUrl, secret);
      modelId = profile.id;
      await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Secret isolation" }, "PATCH");
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: profile.id }, "PATCH");
      await runHyperbotTurn(product, workspace.sessionId, "Check secret isolation", "Usage stub reply OK.");

      for (const endpoint of ["/api/usage/analytics", "/api/usage/models", "/api/usage/analytics/export?format=json", "/api/usage/analytics/export?format=csv"]) {
        const noAuth = await rawFetch(product.origin, endpoint);
        expect(noAuth.status, `missing auth on ${endpoint}`).toBe(401);
        const badAuth = await rawFetch(product.origin, endpoint, { token: "wrong-token" });
        expect(badAuth.status, `bad auth on ${endpoint}`).toBe(401);

        const authed = await rawFetch(product.origin, endpoint, { token: product.token });
        expect(authed.status).toBe(200);
        expect(authed.text).not.toContain(secret);
      }
    } finally {
      if (modelId) await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-07-21 CSV export neutralizes formula-injection profile names and JSON export matches analytics summary", async ({ product, workspace }) => {
    const formulaName = "=CMD|'/C calc'!A0";
    await product.migrateOfflineStore(`
      await store.appendModelInvocationUsage({
        id: ${JSON.stringify(randomUUID())}, invocationId: ${JSON.stringify(randomUUID())}, attemptIndex: 0, invocationKind: "task",
        projectId: ${JSON.stringify(workspace.id)}, sessionId: ${JSON.stringify(workspace.sessionId)},
        model: "safe-model", modelProfileId: "formula-prof", modelProfileName: ${JSON.stringify(formulaName)},
        startedAt: "2026-07-15T10:00:00.000Z", finishedAt: "2026-07-15T10:00:01.000Z",
        inputTokens: 9, outputTokens: 6, totalTokens: 15, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, usageStatus: "reported"
      });
    `);

    const query = "from=2026-07-15&to=2026-07-15&timeZone=UTC&includeExchangeRates=false";
    const analytics = (await product.api(`/api/usage/analytics?${query}`)) as ModelUsageAnalyticsSummary;
    const jsonExport = await rawFetch(product.origin, `/api/usage/analytics/export?format=json&${query}`, { token: product.token });
    expect(jsonExport.status).toBe(200);
    const exported = JSON.parse(jsonExport.text) as ModelUsageAnalyticsSummary;
    const { generatedAt: _a, ...analyticsBody } = analytics;
    const { generatedAt: _b, ...exportedBody } = exported;
    expect(exportedBody).toEqual(analyticsBody);

    const csvExport = await rawFetch(product.origin, `/api/usage/analytics/export?format=csv&${query}`, { token: product.token });
    expect(csvExport.status).toBe(200);
    expect(csvExport.headers.get("content-type") ?? "").toContain("text/csv");
    expect(csvExport.text).toContain(`"'=CMD|'/C calc'!A0"`);
    expect(csvExport.text).not.toContain(`"${formulaName}"`);
  });

  test("E2E-M15-07-22 Hyperbot usage persists accurately across cold API restart in both API and UI", async ({ page, product, workspace, openSettings }) => {
    const stub = await startUsageStub({
      defaultUsage: { prompt_tokens: 21, completion_tokens: 14, total_tokens: 35, prompt_tokens_details: { cached_tokens: 7 } },
      defaultReply: "Persist across restart.",
    });
    let modelId = "";
    try {
      const profile = await createModel(product, `HB Persist ${randomUUID().slice(0, 6)}`, stub.baseUrl, `sk-per-${randomUUID().replaceAll("-", "")}`);
      modelId = profile.id;
      await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Restart persist usage" }, "PATCH");
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId: profile.id }, "PATCH");

      await runHyperbotTurn(product, workspace.sessionId, "Record before restart", "Persist across restart.");

      const beforeAnalytics = (await product.api("/api/usage/analytics?includeExchangeRates=false")) as ModelUsageAnalyticsSummary;
      expect(beforeAnalytics.overview).toMatchObject({ inputTokens: 21, outputTokens: 14, totalTokens: 35, cacheReadTokens: 7 });

      await product.restartApi();

      const afterAnalytics = (await product.api("/api/usage/analytics?includeExchangeRates=false")) as ModelUsageAnalyticsSummary;
      expect(afterAnalytics.overview).toMatchObject({ inputTokens: 21, outputTokens: 14, totalTokens: 35, cacheReadTokens: 7 });
      const afterGlobal = (await product.api("/api/usage/models")) as GlobalModelUsageSummary;
      expect(afterGlobal.totals).toMatchObject({ inputTokens: 21, outputTokens: 14, totalTokens: 35, cacheReadTokens: 7 });

      await page.reload();
      const dialog = await openSettings("Model usage");
      const metrics = dialog.locator(".usage-settings-metric dd");
      await expect(metrics.nth(0)).toHaveAttribute("title", "35");
      await expect(metrics.nth(1)).toHaveAttribute("title", "21");
      await expect(metrics.nth(2)).toHaveAttribute("title", "14");
      await expect(dialog.locator(".usage-settings-table tbody tr").filter({ hasText: profile.name })).toHaveCount(1);
    } finally {
      if (modelId) await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });
});
