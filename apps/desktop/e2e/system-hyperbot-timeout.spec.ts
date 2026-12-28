// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-05 timeout settings contract, default values, real Hyperbot
 *   gateway_idle and gateway_turn enforcement, unlimited mode execution, recovery
 *   after timeout, timeout_notice persistence and RunFailureCard navigation, API
 *   boundary validation (including unknown field status), concurrency, auth
 *   isolation, and cold Control API restart persistence.
 * Cases: E2E-M15-05-14, E2E-M15-05-15, E2E-M15-05-16, E2E-M15-05-17, E2E-M15-05-18,
 *   E2E-M15-05-19, E2E-M15-05-20, E2E-M15-05-21, E2E-M15-05-22, E2E-M15-05-23,
 *   E2E-M15-05-24, E2E-M15-05-25.
 * Steps:
 *   1. Launch real Control API, real Hyperbot sidecar, and Desktop UI in isolated dataDir.
 *   2. Point test model profiles at owned loopback OpenAI stubs supporting stalled,
 *      slow-streaming, delayed, and normal SSE responses.
 *   3. Exercise real timeout triggers, unlimited mode, recovery, API boundaries,
 *      concurrency, auth rejection, and product.restartApi() persistence with full cleanup.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and isolated Store.
 * Type: mocked
 * LLM: Deterministic local loopback HTTP stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None (all model traffic targets owned loopback stubs).
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated dataDir, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { createServer as createHttpServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChatMessage, SessionRun, SystemTimeoutSettings } from "@sciencediscovery/schema";
import { expect, type Locator, type Page } from "@playwright/test";
import { test as systemBase, type Product } from "./system-fixture.js";

const test = systemBase;

test.use({
  desktopLanguage: "zh-CN",
  productEnvironment: { SCIENCE_AGENT_EXECUTOR: "hyperbot" },
});

const tags = [
  "@category:st",
  "@isolation:global",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:mock",
  "@mocked",
];

const LABELS = {
  gatewayIdle: "网关空闲超时",
  gatewayTurn: "单轮超时",
  kernelIdle: "内核空闲超时",
  permissionWait: "授权等待超时",
  runnerExec: "执行超时",
} as const;

const ENDPOINT = "/api/timeout-settings";
const DEFAULTS: SystemTimeoutSettings = {
  gatewayIdleTimeoutMs: 900_000,
  gatewayTurnTimeoutMs: 0,
  kernelIdleTimeoutMs: 0,
  permissionWaitTimeoutMs: 0,
  runnerExecTimeoutMs: 0,
};

type StubMode =
  | { kind: "stall" }
  | { kind: "trickle"; intervalMs: number; totalChunks: number; text: string }
  | { kind: "delay"; delayMs: number; text: string }
  | { kind: "ok"; text: string };

async function startModeStub(initial: StubMode): Promise<{
  baseUrl: string;
  setMode: (mode: StubMode) => void;
  hits: number;
  close: () => Promise<void>;
}> {
  let mode = initial;
  const openResponses = new Set<ServerResponse>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  const state = {
    baseUrl: "",
    hits: 0,
    setMode: (next: StubMode) => { mode = next; },
    close: async () => undefined,
  };

  const server: Server = createHttpServer(async (request, response) => {
    state.hits += 1;
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "hb-timeout-test" }] }));
      return;
    }
    for await (const _chunk of request) { /* drain */ }

    const active = mode;
    if (active.kind === "stall") {
      openResponses.add(response);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.flushHeaders();
      response.on("close", () => openResponses.delete(response));
      return;
    }

    if (active.kind === "trickle") {
      openResponses.add(response);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.flushHeaders();
      let sent = 0;
      const timer = setInterval(() => {
        if (response.destroyed || response.writableEnded) {
          clearInterval(timer);
          timers.delete(timer);
          return;
        }
        sent += 1;
        response.write(`data: ${JSON.stringify({ id: "to-trickle", choices: [{ index: 0, delta: { content: `${active.text}-${sent} ` }, finish_reason: null }] })}\n\n`);
        if (sent >= active.totalChunks) {
          clearInterval(timer);
          timers.delete(timer);
          response.end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: sent, total_tokens: 4 + sent } })}\n\n`
            + "data: [DONE]\n\n",
          );
        }
      }, active.intervalMs);
      timers.add(timer);
      response.on("close", () => {
        clearInterval(timer);
        timers.delete(timer);
        openResponses.delete(response);
      });
      return;
    }

    if (active.kind === "delay") {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, active.delayMs);
        response.on("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ id: "to-delay", choices: [{ index: 0, delta: { role: "assistant", content: active.text }, finish_reason: null }] })}\n\n`
        + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } })}\n\n`
        + "data: [DONE]\n\n",
      );
      return;
    }

    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ id: "to-ok", choices: [{ index: 0, delta: { role: "assistant", content: active.text }, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } })}\n\n`
      + "data: [DONE]\n\n",
    );
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  state.close = async () => {
    for (const t of timers) clearInterval(t);
    for (const res of openResponses) res.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return state;
}

async function apiRaw(
  product: Product,
  path: string,
  options: { method?: string; body?: unknown; token?: string | null; rawBody?: string } = {},
): Promise<{ status: number; text: string; json: unknown }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers.Authorization = `Bearer ${options.token ?? product.token}`;
  if (options.rawBody !== undefined || options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${product.origin}${path}`, {
    method: options.method ?? (options.body !== undefined || options.rawBody !== undefined ? "POST" : "GET"),
    headers,
    ...(options.rawBody !== undefined
      ? { body: options.rawBody }
      : options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
  });
  const text = await response.text();
  let json: unknown = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

async function readTimeouts(product: Product): Promise<SystemTimeoutSettings> {
  return (await product.api(ENDPOINT)) as SystemTimeoutSettings;
}

async function createStubModel(product: Product, baseUrl: string): Promise<{ providerId: string; modelId: string }> {
  const suffix = randomUUID().slice(0, 6);
  const provider = (await product.api(
    "/api/providers",
    {
      name: `to-prov-${suffix}`,
      apiProtocol: "openai-chat-completions",
      apiVariant: "openai",
      baseUrl,
      apiKey: `sk-test-${suffix}`,
    },
    "POST",
  )) as { id: string };
  const model = (await product.api(
    `/api/providers/${provider.id}/models`,
    {
      name: `to-model-${suffix}`,
      model: "hb-timeout-test",
      thinkingMode: "disabled",
      vision: false,
    },
    "POST",
  )) as { id: string };
  return { providerId: provider.id, modelId: model.id };
}

async function createSessionWithModel(product: Product, modelId: string, title: string): Promise<{ projectId: string; sessionId: string }> {
  const project = (await product.api("/api/projects", { name: `to-proj-${randomUUID().slice(0, 6)}` }, "POST")) as {
    id: string;
    firstSession: { id: string };
  };
  const sessionId = project.firstSession.id;
  await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
  await product.api(`/api/sessions/${sessionId}/settings`, { modelId }, "PUT");
  return { projectId: project.id, sessionId };
}

async function sendRunAndWait(product: Product, sessionId: string, content: string): Promise<{ run: SessionRun; messages: ChatMessage[] }> {
  const created = (await product.api(`/api/sessions/${sessionId}/runs`, { content }, "POST")) as { runId?: string; id?: string };
  const runId = created.runId ?? created.id;
  expect(runId).toBeTruthy();

  let settled: SessionRun | undefined;
  await expect.poll(
    async () => {
      const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as SessionRun[];
      const match = runs.find((candidate) => candidate.id === runId);
      if (match && match.status !== "queued" && match.status !== "running" && match.status !== "blocked") {
        settled = match;
        return match.status;
      }
      return match?.status ?? "missing";
    },
    { timeout: 30_000, intervals: [150] },
  ).not.toMatch(/^(queued|running|blocked|missing)$/);

  const detail = (await product.api(`/api/sessions/${sessionId}`)) as { messages: ChatMessage[] };
  return { run: settled!, messages: detail.messages };
}

async function openTimeoutsPageZh(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "超时", exact: true }).click();
  await expect(dialog.getByRole("spinbutton", { name: LABELS.gatewayIdle, exact: true })).toBeVisible();
  return dialog;
}

const fieldInput = (pane: Locator, label: string) => pane.getByRole("spinbutton", { name: label, exact: true });

test.describe("M15-05 timeout contract and real Hyperbot enforcement", { tag: tags }, () => {
  test("E2E-M15-05-14 reports shipped defaults and persists zh-CN UI edits to Control API", async ({ product, page, workspace }) => {
    void workspace;
    const before = await readTimeouts(product);
    try {
      expect(before).toEqual(DEFAULTS);
      const pane = await openTimeoutsPageZh(page);
      await expect(fieldInput(pane, LABELS.gatewayIdle)).toHaveValue("900");
      await expect(fieldInput(pane, LABELS.gatewayTurn)).toBeDisabled();

      const execSwitch = pane.getByRole("switch", { name: `${LABELS.runnerExec} · 不限`, exact: true });
      await expect(execSwitch).toBeChecked();
      await execSwitch.click();
      await expect.poll(() => readTimeouts(product)).toEqual({
        ...DEFAULTS,
        runnerExecTimeoutMs: 60_000,
      });

      const execBox = fieldInput(pane, LABELS.runnerExec);
      await execBox.fill("12.5");
      await execBox.press("Enter");
      await expect.poll(() => readTimeouts(product)).toEqual({
        ...DEFAULTS,
        runnerExecTimeoutMs: 12_500,
      });

      const kernelSwitch = pane.getByRole("switch", { name: `${LABELS.kernelIdle} · 不限`, exact: true });
      await expect(kernelSwitch).toBeChecked();
      await kernelSwitch.click();
      await expect.poll(() => readTimeouts(product)).toEqual({
        ...DEFAULTS,
        runnerExecTimeoutMs: 12_500,
        kernelIdleTimeoutMs: 60_000,
      });

      const kernelBox = fieldInput(pane, LABELS.kernelIdle);
      await kernelBox.fill("8");
      await kernelBox.press("Enter");
      await expect.poll(() => readTimeouts(product)).toEqual({
        ...DEFAULTS,
        runnerExecTimeoutMs: 12_500,
        kernelIdleTimeoutMs: 8_000,
      });
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
    }
  });

  test("E2E-M15-05-15 real Hyperbot run hits gateway_idle timeout and persists timeout_notice", async ({ product, page, workspace }) => {
    void workspace;
    const before = await readTimeouts(product);
    const stub = await startModeStub({ kind: "stall" });
    let providerId = "";
    let projectId = "";
    try {
      const model = await createStubModel(product, stub.baseUrl);
      providerId = model.providerId;
      const title = `hb-idle-${randomUUID().slice(0, 6)}`;
      const session = await createSessionWithModel(product, model.modelId, title);
      projectId = session.projectId;

      await product.api(ENDPOINT, { ...DEFAULTS, gatewayIdleTimeoutMs: 500, gatewayTurnTimeoutMs: 0 }, "PUT");
      const { run, messages } = await sendRunAndWait(product, session.sessionId, "Trigger idle stall");

      expect(stub.hits).toBeGreaterThanOrEqual(1);
      expect(run.status).toBe("failed");
      const notice = messages.find((m) => m.kind === "timeout_notice");
      expect(notice).toBeDefined();
      expect(notice?.role).toBe("assistant");
      expect(notice?.timeout).toMatchObject({ kind: "gateway_idle", timeoutMs: 500 });

      await page.reload();
      await page.getByText(title, { exact: true }).click();
      const card = page.locator("section.run-failure");
      await expect(card).toBeVisible();
      await expect(card).toContainText("500");
      await expect(card.getByRole("button", { name: "去设置 › 超时", exact: true })).toBeVisible();
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
      if (projectId) await product.api(`/api/projects/${projectId}`, undefined, "DELETE").catch(() => undefined);
      if (providerId) await product.api(`/api/providers/${providerId}`, undefined, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-05-16 real Hyperbot run hits gateway_turn timeout while trickle stream keeps idle alive", async ({ product, workspace }) => {
    void workspace;
    const before = await readTimeouts(product);
    const stub = await startModeStub({ kind: "trickle", intervalMs: 200, totalChunks: 40, text: "tick" });
    let providerId = "";
    let projectId = "";
    try {
      const model = await createStubModel(product, stub.baseUrl);
      providerId = model.providerId;
      const session = await createSessionWithModel(product, model.modelId, `hb-turn-${randomUUID().slice(0, 6)}`);
      projectId = session.projectId;

      await product.api(ENDPOINT, { ...DEFAULTS, gatewayIdleTimeoutMs: 1_200, gatewayTurnTimeoutMs: 1_500 }, "PUT");
      const { run, messages } = await sendRunAndWait(product, session.sessionId, "Trigger turn ceiling");

      expect(stub.hits).toBeGreaterThanOrEqual(1);
      expect(run.status).toBe("failed");
      const notice = messages.find((m) => m.kind === "timeout_notice");
      expect(notice).toBeDefined();
      expect(notice?.timeout).toMatchObject({ kind: "gateway_turn", timeoutMs: 1_500 });
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
      if (projectId) await product.api(`/api/projects/${projectId}`, undefined, "DELETE").catch(() => undefined);
      if (providerId) await product.api(`/api/providers/${providerId}`, undefined, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-05-17 unlimited mode (idle=0, turn=0) lets a delayed Hyperbot reply succeed", async ({ product, workspace }) => {
    void workspace;
    const before = await readTimeouts(product);
    const replyMarker = `UNLIM_OK_${randomUUID().slice(0, 6)}`;
    const stub = await startModeStub({ kind: "delay", delayMs: 900, text: replyMarker });
    let providerId = "";
    let projectId = "";
    try {
      const model = await createStubModel(product, stub.baseUrl);
      providerId = model.providerId;
      const session = await createSessionWithModel(product, model.modelId, `hb-unlim-${randomUUID().slice(0, 6)}`);
      projectId = session.projectId;

      await product.api(ENDPOINT, { ...DEFAULTS, gatewayIdleTimeoutMs: 0, gatewayTurnTimeoutMs: 0 }, "PUT");
      const { run, messages } = await sendRunAndWait(product, session.sessionId, "Wait slowly");

      expect(run.status).toBe("completed");
      expect(messages.some((m) => m.kind === "timeout_notice")).toBe(false);
      expect(messages.some((m) => m.role === "assistant" && m.content.includes(replyMarker))).toBe(true);
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
      if (projectId) await product.api(`/api/projects/${projectId}`, undefined, "DELETE").catch(() => undefined);
      if (providerId) await product.api(`/api/providers/${providerId}`, undefined, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-05-18 timeout_notice card survives restartApi() and links directly to Timeouts tab", async ({ product, page, workspace }) => {
    void workspace;
    const before = await readTimeouts(product);
    const stub = await startModeStub({ kind: "stall" });
    let providerId = "";
    let projectId = "";
    try {
      const model = await createStubModel(product, stub.baseUrl);
      providerId = model.providerId;
      const title = `hb-persist-${randomUUID().slice(0, 6)}`;
      const session = await createSessionWithModel(product, model.modelId, title);
      projectId = session.projectId;

      await product.api(ENDPOINT, { ...DEFAULTS, gatewayIdleTimeoutMs: 450, gatewayTurnTimeoutMs: 0 }, "PUT");
      const { run, messages } = await sendRunAndWait(product, session.sessionId, "Stall then restart");
      expect(run.status).toBe("failed");
      expect(messages.find((m) => m.kind === "timeout_notice")?.timeout).toMatchObject({ kind: "gateway_idle", timeoutMs: 450 });

      await product.restartApi();
      await page.reload();
      await page.getByText(title, { exact: true }).click();
      const card = page.locator("section.run-failure");
      await expect(card).toBeVisible();
      await expect(card).toContainText("450");
      await card.getByRole("button", { name: "去设置 › 超时", exact: true }).click();
      await expect(fieldInput(page.getByRole("dialog"), LABELS.gatewayIdle)).toHaveValue("0.45");
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
      if (projectId) await product.api(`/api/projects/${projectId}`, undefined, "DELETE").catch(() => undefined);
      if (providerId) await product.api(`/api/providers/${providerId}`, undefined, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-05-19 PUT /api/timeout-settings rejects invalid types, negatives, floats, missing fields, and turn < idle with 400", async ({ product }) => {
    const before = await readTimeouts(product);
    const valid: SystemTimeoutSettings = {
      gatewayIdleTimeoutMs: 10_000,
      gatewayTurnTimeoutMs: 20_000,
      kernelIdleTimeoutMs: 5_000,
      permissionWaitTimeoutMs: 6_000,
      runnerExecTimeoutMs: 7_000,
    };
    try {
      await product.api(ENDPOINT, valid, "PUT");
      const invalidPayloads: unknown[] = [
        { ...valid, gatewayIdleTimeoutMs: -1 },
        { ...valid, runnerExecTimeoutMs: 1.5 },
        { ...valid, kernelIdleTimeoutMs: "5000" },
        { ...valid, permissionWaitTimeoutMs: undefined },
        { ...valid, gatewayIdleTimeoutMs: 20_000, gatewayTurnTimeoutMs: 10_000 },
        [],
      ];
      for (const payload of invalidPayloads) {
        const res = await apiRaw(product, ENDPOINT, { method: "PUT", body: payload });
        expect(res.status, `payload=${JSON.stringify(payload)} body=${res.text}`).toBe(400);
        expect(await readTimeouts(product)).toEqual(valid);
      }
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
    }
  });

  test("E2E-M15-05-20 PUT /api/timeout-settings rejects unknown fields with HTTP 400", async ({ product }) => {
    test.fail(true, "Known bug #2989: PUT /api/timeout-settings returns HTTP 500 instead of 400 for unknown fields");
    const before = await readTimeouts(product);
    try {
      const res = await apiRaw(product, ENDPOINT, {
        method: "PUT",
        body: { ...before, unknownExtraTimeoutMs: 1234 },
      });
      expect(await readTimeouts(product)).toEqual(before);
      expect(res.status, `body=${res.text}`).toBe(400);
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
    }
  });

  test("E2E-M15-05-21 concurrent valid PUTs preserve one whole configuration without tearing", async ({ product }) => {
    const before = await readTimeouts(product);
    const candidates: SystemTimeoutSettings[] = Array.from({ length: 6 }, (_, index) => ({
      gatewayIdleTimeoutMs: (index + 1) * 10_000,
      gatewayTurnTimeoutMs: (index + 1) * 20_000,
      kernelIdleTimeoutMs: (index + 1) * 1_000,
      permissionWaitTimeoutMs: (index + 1) * 2_000,
      runnerExecTimeoutMs: (index + 1) * 3_000,
    }));
    try {
      const results = await Promise.all(
        candidates.map((body) => apiRaw(product, ENDPOINT, { method: "PUT", body })),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      const finalValue = await readTimeouts(product);
      expect(candidates).toContainEqual(finalValue);
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
    }
  });

  test("E2E-M15-05-22 subsequent Hyperbot run succeeds after a gateway_idle timeout while retaining prior notice", async ({ product, workspace }) => {
    void workspace;
    const before = await readTimeouts(product);
    const recoveryMarker = `RECOVERED_${randomUUID().slice(0, 6)}`;
    const stub = await startModeStub({ kind: "stall" });
    let providerId = "";
    let projectId = "";
    try {
      const model = await createStubModel(product, stub.baseUrl);
      providerId = model.providerId;
      const session = await createSessionWithModel(product, model.modelId, `hb-recover-${randomUUID().slice(0, 6)}`);
      projectId = session.projectId;

      await product.api(ENDPOINT, { ...DEFAULTS, gatewayIdleTimeoutMs: 450, gatewayTurnTimeoutMs: 0 }, "PUT");
      const first = await sendRunAndWait(product, session.sessionId, "First stalled turn");
      expect(first.run.status).toBe("failed");
      expect(first.messages.some((m) => m.kind === "timeout_notice")).toBe(true);

      stub.setMode({ kind: "ok", text: recoveryMarker });
      await product.api(ENDPOINT, { ...DEFAULTS, gatewayIdleTimeoutMs: 30_000, gatewayTurnTimeoutMs: 0 }, "PUT");
      const second = await sendRunAndWait(product, session.sessionId, "Retry after recovery");
      expect(second.run.status).toBe("completed");
      expect(second.messages.some((m) => m.kind === "timeout_notice")).toBe(true);
      expect(second.messages.some((m) => m.role === "assistant" && m.content.includes(recoveryMarker))).toBe(true);
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
      if (projectId) await product.api(`/api/projects/${projectId}`, undefined, "DELETE").catch(() => undefined);
      if (providerId) await product.api(`/api/providers/${providerId}`, undefined, "DELETE").catch(() => undefined);
      await stub.close();
    }
  });

  test("E2E-M15-05-23 unauthenticated and wrong-token requests to /api/timeout-settings return 401 without leaking values", async ({ product }) => {
    const before = await readTimeouts(product);
    const sentinel: SystemTimeoutSettings = {
      gatewayIdleTimeoutMs: 123_456,
      gatewayTurnTimeoutMs: 234_567,
      kernelIdleTimeoutMs: 345_678,
      permissionWaitTimeoutMs: 456_789,
      runnerExecTimeoutMs: 567_890,
    };
    try {
      await product.api(ENDPOINT, sentinel, "PUT");
      const unauthGet = await apiRaw(product, ENDPOINT, { token: null });
      const badGet = await apiRaw(product, ENDPOINT, { token: "wrong-token-value" });
      const unauthPut = await apiRaw(product, ENDPOINT, { method: "PUT", token: null, body: DEFAULTS });
      expect(unauthGet.status).toBe(401);
      expect(badGet.status).toBe(401);
      expect(unauthPut.status).toBe(401);
      expect(unauthGet.text).not.toContain("123456");
      expect(badGet.text).not.toContain("234567");
      expect(await readTimeouts(product)).toEqual(sentinel);
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
    }
  });

  test("E2E-M15-05-24 all five values including 1ms and 0 survive restartApi() and page reload", async ({ product, page, workspace }) => {
    void workspace;
    const before = await readTimeouts(product);
    const mixed: SystemTimeoutSettings = {
      gatewayIdleTimeoutMs: 1,
      gatewayTurnTimeoutMs: 1_000,
      kernelIdleTimeoutMs: 0,
      permissionWaitTimeoutMs: 5_500,
      runnerExecTimeoutMs: 0,
    };
    try {
      await product.api(ENDPOINT, mixed, "PUT");
      await product.restartApi();
      await page.reload();
      expect(await readTimeouts(product)).toEqual(mixed);

      const pane = await openTimeoutsPageZh(page);
      await expect(fieldInput(pane, LABELS.gatewayIdle)).toHaveValue("0.001");
      await expect(fieldInput(pane, LABELS.gatewayTurn)).toHaveValue("1");
      await expect(fieldInput(pane, LABELS.kernelIdle)).toBeDisabled();
      await expect(fieldInput(pane, LABELS.permissionWait)).toHaveValue("5.5");
      await expect(fieldInput(pane, LABELS.runnerExec)).toBeDisabled();
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
    }
  });

  test("E2E-M15-05-25 unsupported methods and malformed JSON on /api/timeout-settings leave stored values intact", async ({ product }) => {
    const before = await readTimeouts(product);
    const postRes = await apiRaw(product, ENDPOINT, { method: "POST", body: DEFAULTS });
    const delRes = await apiRaw(product, ENDPOINT, { method: "DELETE" });
    const badJson = await apiRaw(product, ENDPOINT, { method: "PUT", rawBody: "{not-json" });

    expect([404, 405]).toContain(postRes.status);
    expect([404, 405]).toContain(delRes.status);
    expect(badJson.status).toBe(400);
    expect(await readTimeouts(product)).toEqual(before);
  });
});
