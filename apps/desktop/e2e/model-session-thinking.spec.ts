// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-02 session model selection, thinking control states, effort stops,
 *   mismatch reset, concurrency/stale-response guards, fault recovery, and vision gating.
 * Cases: E2E-M15-02-01, E2E-M15-02-02, E2E-M15-02-03, E2E-M15-02-04, E2E-M15-02-05,
 *   E2E-M15-02-06, E2E-M15-02-07, E2E-M15-02-08, E2E-M15-02-09, E2E-M15-02-10,
 *   E2E-M15-02-11, E2E-M15-02-12.
 * Steps:
 *   1. Open the Desktop Vite app against isolated per-page mocked API endpoints.
 *   2. Exercise composer model menu, running lock, thinking slider, mismatch reset,
 *      vision checkbox, and sketchpad vision gate across edge, race, and fault conditions.
 *   3. Assert exact UI states, request payloads, interception counts, and cross-session isolation.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; responses are deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: isolated browser records only
 */
import { expect, test, type Page } from "@playwright/test";

import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, type ModelRecord } from "./fixtures.js";

const DEEPSEEK_MODEL: ModelRecord = {
  apiProtocol: "openai-chat-completions",
  apiVariant: "deepseek",
  baseUrl: "https://api.example.test/v1",
  id: "model-deepseek",
  model: "deepseek-chat",
  name: "DeepSeek Chat",
  providerId: "provider-1",
} as ModelRecord;

const SECOND_MODEL: ModelRecord = {
  apiProtocol: "openai-chat-completions",
  apiVariant: "deepseek",
  baseUrl: "https://api.example.test/v1",
  id: "model-second",
  model: "deepseek-reasoner",
  name: "DeepSeek Reasoner",
  providerId: "provider-1",
} as ModelRecord;

async function openModelSettings(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await dialog.getByTitle("模型档案与服务商凭据").click();
  return dialog;
}

async function openSessionByTitle(page: Page, title: string) {
  await page.locator(".side-session-name", { hasText: title }).first().click();
}

test.describe("M15-02 session model, vision, and thinking UI contracts (L2 mocked)", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(
      ([localeKey, locale, tokenKey, token]) => {
        localStorage.setItem(localeKey, locale);
        localStorage.setItem(tokenKey, token);
      },
      [LOCALE_STORAGE_KEY, "zh-CN", TOKEN_STORAGE_KEY, TOKEN] as const,
    );
  });

  test("E2E-M15-02-01 model pill stays locked while a run is active", async ({ page }) => {
    const session = makeSession({
      id: "session-running",
      modelId: DEEPSEEK_MODEL.id,
      title: "运行中锁定会话",
      messages: [
        { content: "历史消息", createdAt: CREATED_AT, id: "msg-u", role: "user" },
        { content: "历史回复", createdAt: CREATED_AT, id: "msg-a", role: "assistant" },
      ],
    });
    let sessionPatches = 0;
    let releaseStream: (() => void) | undefined;
    await installMockApi(page, {
      models: [DEEPSEEK_MODEL, SECOND_MODEL],
      sessions: [session],
    });
    const streamStarted = new Promise<void>((resolve) => {
      page.route(`**/api/sessions/${session.id}/messages`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        resolve();
        await new Promise<void>((done) => { releaseStream = done; });
        await route.abort("aborted").catch(() => undefined);
      });
    });
    await page.route(`**/api/sessions/${session.id}`, async (route) => {
      if (route.request().method() === "PATCH") sessionPatches += 1;
      await route.fallback();
    });

    try {
      await page.goto("/");
      await openSessionByTitle(page, "运行中锁定会话");
      await page.locator("#composer-textarea").fill("运行中请求");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await streamStarted;

      const pill = page.locator(".composer-model-pill");
      await expect(pill).toHaveAttribute("title", "这一轮跑完才能切换模型");
      await expect(pill).toHaveAttribute("aria-expanded", "false");
      await pill.click();
      await expect(pill).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator(".composer-dropdown.is-models")).toHaveCount(0);
      expect(sessionPatches).toBe(0);
    } finally {
      releaseStream?.();
      await page.unroute(`**/api/sessions/${session.id}/messages`);
      await page.unroute(`**/api/sessions/${session.id}`);
    }
  });

  test("E2E-M15-02-02 model menu displays session, settings, model, and provider thinking sources", async ({ page }) => {
    const modelDefault: ModelRecord = {
      ...DEEPSEEK_MODEL,
      id: "model-with-default",
      name: "Model Default",
      thinkingMode: "enabled",
      thinkingEffort: "low",
    } as ModelRecord;
    const modelPlain: ModelRecord = {
      ...DEEPSEEK_MODEL,
      id: "model-provider-default",
      name: "Provider Default",
    } as ModelRecord;

    const sSession = makeSession({
      id: "s-session",
      modelId: modelDefault.id,
      title: "来源-会话设置",
      settingsOverrides: { thinkingMode: "disabled" },
      thinkingMode: "disabled",
    } as Parameters<typeof makeSession>[0]);
    const sSettings = makeSession({
      id: "s-settings",
      modelId: modelDefault.id,
      title: "来源-项目或全局",
      settingsOverrides: {},
      thinkingMode: "disabled",
    } as Parameters<typeof makeSession>[0]);
    const sModel = makeSession({
      id: "s-model",
      modelId: modelDefault.id,
      title: "来源-模型默认",
      settingsOverrides: {},
    } as Parameters<typeof makeSession>[0]);
    const sProvider = makeSession({
      id: "s-provider",
      modelId: modelPlain.id,
      title: "来源-服务商默认",
      settingsOverrides: {},
    } as Parameters<typeof makeSession>[0]);

    await installMockApi(page, {
      models: [modelDefault, modelPlain],
      sessions: [sSession, sSettings, sModel, sProvider],
    });

    await page.goto("/");

    const cases = [
      { title: "来源-会话设置", modelId: modelDefault.id, expected: "思考：关闭（会话设置）" },
      { title: "来源-项目或全局", modelId: modelDefault.id, expected: "思考：关闭（项目或全局设置）" },
      { title: "来源-模型默认", modelId: modelDefault.id, expected: "思考：开启 · low（模型默认）" },
      { title: "来源-服务商默认", modelId: modelPlain.id, expected: "思考：跟随服务商默认（服务商默认）" },
    ];
    for (const item of cases) {
      await openSessionByTitle(page, item.title);
      await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", item.modelId);
      await page.locator(".composer-model-pill").click();
      await expect(page.locator(".model-menu-thinking")).toHaveText(item.expected);
      await page.getByRole("navigation", { name: "ScienceDiscovery", exact: true }).click({ position: { x: 10, y: 400 } });
      await expect(page.locator(".composer-dropdown.is-models")).toHaveCount(0);
    }
  });

  test("E2E-M15-02-03 thinking slider transitions through disabled, low, high, and auto", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: [{ ...DEEPSEEK_MODEL }],
      sessions: [makeSession({ modelId: DEEPSEEK_MODEL.id })],
    });
    const writes: Array<Record<string, unknown>> = [];
    await page.route(`**/api/models/${DEEPSEEK_MODEL.id}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const body = route.request().postDataJSON() as Record<string, unknown>;
      writes.push(body);
      const stored = mock.state.models.find((m) => m.id === DEEPSEEK_MODEL.id);
      if (!stored) return route.fulfill({ contentType: "application/json", status: 404, json: { error: "not found" } });
      Object.assign(stored, body);
      return route.fulfill({ contentType: "application/json", status: 200, json: stored });
    });

    await page.goto("/");
    const dialog = await openModelSettings(page);
    const row = dialog.locator(".model-row").first();
    await row.locator(".model-row-main").click();
    const slider = row.getByRole("slider", { name: "思考强度", exact: true });

    const steps = [
      { button: "关闭", mode: "disabled", effort: undefined, valueText: "关闭" },
      { button: "low", mode: "enabled", effort: "low", valueText: "low" },
      { button: "high", mode: "enabled", effort: "high", valueText: "high" },
      { button: "默认", mode: "auto", effort: undefined, valueText: "跟随服务商默认" },
    ] as const;

    for (const step of steps) {
      await row.getByRole("button", { name: step.button, exact: true }).click();
      await expect.poll(() => mock.state.models[0]?.thinkingMode).toBe(step.mode);
      if (step.effort !== undefined) {
        await expect.poll(() => mock.state.models[0]?.thinkingEffort).toBe(step.effort);
      }
      await expect(row.getByRole("button", { name: step.button, exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(slider).toHaveAttribute("aria-valuetext", step.valueText);
    }

    expect(writes).toHaveLength(4);
    expect(writes[0]?.thinkingMode).toBe("disabled");
    expect(writes[1]).toMatchObject({ thinkingMode: "enabled", thinkingEffort: "low" });
    expect(writes[2]).toMatchObject({ thinkingMode: "enabled", thinkingEffort: "high" });
    expect(writes[3]?.thinkingMode).toBe("auto");
  });

  test("E2E-M15-02-04 qwen variant exposes only default, off, and on without effort stops", async ({ page }) => {
    const qwenModel: ModelRecord = {
      apiProtocol: "openai-chat-completions",
      apiVariant: "qwen",
      baseUrl: "https://dashscope.example.test/v1",
      id: "model-qwen",
      model: "qwen-max",
      name: "Qwen Max",
      providerId: "provider-1",
    } as ModelRecord;
    const mock = await installMockApi(page, {
      models: [qwenModel],
      overrides: { modelId: qwenModel.id },
      sessions: [makeSession({ modelId: qwenModel.id })],
    });
    await page.route(`**/api/models/${qwenModel.id}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const body = route.request().postDataJSON() as Record<string, unknown>;
      Object.assign(mock.state.models[0]!, body);
      return route.fulfill({ contentType: "application/json", status: 200, json: mock.state.models[0] });
    });
    await page.route("**/api/sessions/*/settings", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({
        contentType: "application/json",
        status: 200,
        json: {
          effective: { enabledConnectorIds: ["web"], modelId: qwenModel.id },
          overrides: {},
          sources: {},
        },
      });
    });

    await page.goto("/");
    const dialog = await openModelSettings(page);
    const row = dialog.locator(".model-row").first();
    await row.locator(".model-row-main").click();
    const stops = row.locator(".idea-intensity-stops button");
    await expect(stops).toHaveText(["默认", "关闭", "开启"]);
    await row.getByRole("button", { name: "开启", exact: true }).click();
    await expect.poll(() => mock.state.models[0]?.thinkingMode).toBe("enabled");
    await expect(row.getByRole("button", { name: "开启", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");

    await page.locator(".side-session-name").first().click();
    await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", qwenModel.id);
    await page.locator(".composer-model-pill").click();
    const line = page.locator(".model-menu-thinking");
    await expect(line).toHaveText("思考：开启（模型默认）");
  });

  test("E2E-M15-02-05 incompatible saved effort shows mismatch warning and reset restores auto", async ({ page }) => {
    const narrowModel: ModelRecord = {
      ...DEEPSEEK_MODEL,
      id: "model-narrow",
      name: "Narrow Effort Model",
      thinkingMode: "enabled",
      thinkingEffort: "max",
      facts: { thinkingEfforts: ["low", "medium"] },
    } as ModelRecord;
    const mock = await installMockApi(page, {
      models: [narrowModel],
      sessions: [makeSession({ modelId: narrowModel.id })],
    });
    const writes: Array<Record<string, unknown>> = [];
    await page.route(`**/api/models/${narrowModel.id}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const body = route.request().postDataJSON() as Record<string, unknown>;
      writes.push(body);
      Object.assign(mock.state.models[0]!, body);
      return route.fulfill({ contentType: "application/json", status: 200, json: mock.state.models[0] });
    });

    await page.goto("/");
    const dialog = await openModelSettings(page);
    const row = dialog.locator(".model-row").first();
    await row.locator(".model-row-main").click();
    const mismatch = row.locator(".model-thinking-mismatch");
    await expect(mismatch).toBeVisible();
    await expect(mismatch).toContainText("max");

    await mismatch.getByRole("button", { name: "改为跟随服务商默认", exact: true }).click();
    await expect.poll(() => mock.state.models[0]?.thinkingMode).toBe("auto");
    await expect(mismatch).toHaveCount(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.thinkingMode).toBe("auto");
    expect(["low", "medium"]).toContain(writes[0]?.thinkingEffort);
  });

  test("E2E-M15-02-06 model missing both apiProtocol and baseUrl degrades without crashing", async ({ page }) => {
    const brokenModel: ModelRecord = {
      id: "model-no-endpoint",
      model: "legacy-model",
      name: "Legacy No Endpoint",
      providerId: "provider-missing",
    } as ModelRecord;
    await installMockApi(page, {
      models: [brokenModel],
      sessions: [makeSession({ modelId: brokenModel.id })],
    });

    await page.goto("/");
    const dialog = await openModelSettings(page);
    const row = dialog.locator(".model-row").first();
    await row.locator(".model-row-main").click();
    const thinking = row.locator(".model-thinking");
    await expect(thinking).toContainText("当前api不支持");
    await expect(thinking.getByRole("slider")).toHaveCount(0);
    await expect(thinking.locator("button")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await page.locator(".side-session-name").first().click();
    await page.locator(".composer-model-pill").click();
    await expect(page.locator(".composer-dropdown.is-models")).toBeVisible();
    await expect(page.locator(".model-menu-thinking")).toHaveCount(0);
  });

  test("E2E-M15-02-07 concurrent thinking save disables stops and emits a single PUT", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: [{ ...DEEPSEEK_MODEL }],
      sessions: [makeSession({ modelId: DEEPSEEK_MODEL.id })],
    });
    let putCount = 0;
    let releasePut: (() => void) | undefined;
    const putStarted = new Promise<void>((resolve) => {
      page.route(`**/api/models/${DEEPSEEK_MODEL.id}`, async (route) => {
        if (route.request().method() !== "PUT") return route.fallback();
        putCount += 1;
        const body = route.request().postDataJSON() as Record<string, unknown>;
        resolve();
        await new Promise<void>((done) => { releasePut = done; });
        Object.assign(mock.state.models[0]!, body);
        return route.fulfill({ contentType: "application/json", status: 200, json: mock.state.models[0] });
      });
    });

    try {
      await page.goto("/");
      const dialog = await openModelSettings(page);
      const row = dialog.locator(".model-row").first();
      await row.locator(".model-row-main").click();
      const lowBtn = row.getByRole("button", { name: "low", exact: true });
      const highBtn = row.getByRole("button", { name: "high", exact: true });
      await lowBtn.click();
      await putStarted;
      await expect(lowBtn).toBeDisabled();
      await expect(highBtn).toBeDisabled();
      await expect(row.getByRole("slider", { name: "思考强度", exact: true })).toBeDisabled();
      await highBtn.click({ force: true });
      releasePut?.();
      await expect.poll(() => mock.state.models[0]?.thinkingEffort).toBe("low");
      await expect(lowBtn).toBeEnabled();
      expect(putCount).toBe(1);
    } finally {
      releasePut?.();
      await page.unroute(`**/api/models/${DEEPSEEK_MODEL.id}`);
    }
  });

  test("E2E-M15-02-08 rapid session model switches keep the final selection", async ({ page }) => {
    const modelC: ModelRecord = {
      ...SECOND_MODEL,
      id: "model-third",
      model: "deepseek-third",
      name: "DeepSeek Third",
    } as ModelRecord;
    const session = makeSession({ id: "s-race", modelId: DEEPSEEK_MODEL.id, title: "模型竞态会话" });
    const mock = await installMockApi(page, {
      models: [DEEPSEEK_MODEL, SECOND_MODEL, modelC],
      sessions: [session],
    });
    const patchOrder: string[] = [];
    let releaseFirst: (() => void) | undefined;
    await page.route(`**/api/sessions/${session.id}`, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      const body = route.request().postDataJSON() as { modelId?: string };
      if (!body.modelId) return route.fallback();
      patchOrder.push(body.modelId);
      const stored = mock.state.sessions.find((s) => s.id === session.id)!;
      if (body.modelId === SECOND_MODEL.id) {
        await new Promise<void>((done) => { releaseFirst = done; });
      }
      stored.modelId = body.modelId;
      stored.updatedAt = new Date(Date.now() + patchOrder.length * 1000).toISOString();
      return route.fulfill({ contentType: "application/json", status: 200, json: stored });
    });

    try {
      await page.goto("/");
      await openSessionByTitle(page, "模型竞态会话");
      const pill = page.locator(".composer-model-pill");

      await pill.click();
      await page.locator(`.model-option[data-model-id="${SECOND_MODEL.id}"]`).click();
      await expect.poll(() => patchOrder.length).toBe(1);

      // Select C while PATCH for B is still in flight; queue serializes B then C
      // and epoch check ignores B's response.
      await pill.click();
      await page.locator(`.model-option[data-model-id="${modelC.id}"]`).click();
      await page.waitForTimeout(150);
      releaseFirst?.();

      await expect.poll(() => patchOrder).toEqual([SECOND_MODEL.id, modelC.id]);
      await expect(pill).toHaveAttribute("data-model-id", modelC.id);
      await expect(pill).toContainText("DeepSeek Third");
      await pill.click();
      await expect(page.locator(`.model-option[data-model-id="${modelC.id}"]`)).toHaveAttribute("aria-current", "true");
    } finally {
      releaseFirst?.();
      await page.unroute(`**/api/sessions/${session.id}`);
    }
  });

  test("E2E-M15-02-09 failed thinking and vision PUTs show errors without mutating state and recover on retry", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: [{ ...DEEPSEEK_MODEL, vision: false }],
      sessions: [makeSession({ modelId: DEEPSEEK_MODEL.id })],
    });
    let failWrites = true;
    let intercepted = 0;
    await page.route(`**/api/models/${DEEPSEEK_MODEL.id}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      intercepted += 1;
      if (failWrites) {
        return route.fulfill({
          contentType: "application/json",
          status: 500,
          json: { error: "Simulated model write failure" },
        });
      }
      const body = route.request().postDataJSON() as Record<string, unknown>;
      Object.assign(mock.state.models[0]!, body);
      return route.fulfill({ contentType: "application/json", status: 200, json: mock.state.models[0] });
    });

    try {
      await page.goto("/");
      const dialog = await openModelSettings(page);
      const row = dialog.locator(".model-row").first();
      await row.locator(".model-row-main").click();

      await row.getByRole("button", { name: "high", exact: true }).click();
      await expect(row.locator(".model-thinking .row-note.is-error")).toContainText("Simulated model write failure");
      expect(mock.state.models[0]?.thinkingMode).toBeUndefined();

      const visionBox = row.getByRole("checkbox", { name: "可读取图像", exact: true });
      await visionBox.click();
      await expect(row.locator(".model-vision .row-note.is-error")).toContainText("Simulated model write failure");
      await expect(visionBox).not.toBeChecked();
      expect(mock.state.models[0]?.vision).toBe(false);
      expect(intercepted).toBeGreaterThanOrEqual(2);

      failWrites = false;
      await row.getByRole("button", { name: "high", exact: true }).click();
      await expect.poll(() => mock.state.models[0]?.thinkingEffort).toBe("high");
      await expect(row.locator(".model-thinking .row-note.is-error")).toHaveCount(0);

      await visionBox.click();
      await expect.poll(() => mock.state.models[0]?.vision).toBe(true);
      await expect(visionBox).toBeChecked();
      await expect(row.locator(".model-vision .row-note.is-error")).toHaveCount(0);
    } finally {
      await page.unroute(`**/api/models/${DEEPSEEK_MODEL.id}`);
    }
  });

  test("E2E-M15-02-10 failed session model PATCH keeps the previous model selected", async ({ page }) => {
    const session = makeSession({ id: "s-patch-fail", modelId: DEEPSEEK_MODEL.id, title: "切换失败会话" });
    const mock = await installMockApi(page, {
      models: [DEEPSEEK_MODEL, SECOND_MODEL],
      sessions: [session],
    });
    let intercepted = 0;
    await page.route(`**/api/sessions/${session.id}`, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      intercepted += 1;
      return route.fulfill({
        contentType: "application/json",
        status: 500,
        json: { error: "Simulated session model switch failure" },
      });
    });

    try {
      await page.goto("/");
      await openSessionByTitle(page, "切换失败会话");
      const pill = page.locator(".composer-model-pill");
      await expect(pill).toHaveAttribute("data-model-id", DEEPSEEK_MODEL.id);
      await pill.click();
      await page.locator(`.model-option[data-model-id="${SECOND_MODEL.id}"]`).click();

      await expect.poll(() => intercepted).toBe(1);
      await expect(page.getByText("Simulated session model switch failure")).toBeVisible();
      await expect(pill).toHaveAttribute("data-model-id", DEEPSEEK_MODEL.id);
      expect(mock.state.sessions[0]?.modelId).toBe(DEEPSEEK_MODEL.id);
    } finally {
      await page.unroute(`**/api/sessions/${session.id}`);
    }
  });

  test("E2E-M15-02-11 text-only model blocks sketchpad reading and failed vision enable does not bypass gate", async ({ page }) => {
    let inkReadCalls = 0;
    let visionPutCalls = 0;
    await installMockApi(page, {
      models: [{ ...DEEPSEEK_MODEL, vision: false }],
      sessions: [makeSession({ modelId: DEEPSEEK_MODEL.id })],
    });
    await page.route("**/api/ink", (route) => route.fulfill({
      contentType: "application/json",
      status: 200,
      json: { available: true, profiles: [{ id: "mathematics", label: "数学" }] },
    }));
    await page.route("**/api/sessions/*/ink/read", (route) => {
      inkReadCalls += 1;
      return route.fulfill({ contentType: "application/json", status: 500, json: { error: "should not be called" } });
    });
    await page.route(`**/api/models/${DEEPSEEK_MODEL.id}`, (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      visionPutCalls += 1;
      return route.fulfill({ contentType: "application/json", status: 500, json: { error: "vision save failed" } });
    });

    try {
      await page.goto("/");
      const dialog = await openModelSettings(page);
      const row = dialog.locator(".model-row").first();
      await row.locator(".model-row-main").click();
      await row.getByRole("checkbox", { name: "可读取图像", exact: true }).click();
      await expect.poll(() => visionPutCalls).toBe(1);
      await expect(row.locator(".model-vision .row-note.is-error")).toContainText("vision save failed");
      await page.keyboard.press("Escape");

      await page.locator(".side-session-name").first().click();
      await page.getByRole("button", { name: "手写或草图" }).click();
      const pad = page.getByRole("dialog", { name: "手写或草图" });
      await expect(pad.getByRole("alert")).toContainText("没有已配置的模型能读取图像");
      await expect(pad.getByRole("button", { name: "识别", exact: true })).toBeDisabled();
      expect(inkReadCalls).toBe(0);
    } finally {
      await page.unroute("**/api/ink");
      await page.unroute("**/api/sessions/*/ink/read");
      await page.unroute(`**/api/models/${DEEPSEEK_MODEL.id}`);
    }
  });

  test("E2E-M15-02-12 switching session A model does not leak into session B", async ({ page }) => {
    const modelA: ModelRecord = {
      ...DEEPSEEK_MODEL,
      thinkingMode: "enabled",
      thinkingEffort: "low",
    } as ModelRecord;
    const modelB: ModelRecord = {
      ...SECOND_MODEL,
      thinkingMode: "disabled",
    } as ModelRecord;
    const sA = makeSession({ id: "s-iso-a", modelId: modelA.id, title: "隔离会话A" });
    const sB = makeSession({ id: "s-iso-b", modelId: modelA.id, title: "隔离会话B" });
    await installMockApi(page, {
      models: [modelA, modelB],
      sessions: [sA, sB],
    });

    await page.goto("/");
    await openSessionByTitle(page, "隔离会话A");
    await page.locator(".composer-model-pill").click();
    await page.locator(`.model-option[data-model-id="${modelB.id}"]`).click();
    await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", modelB.id);
    await page.locator(".composer-model-pill").click();
    await expect(page.locator(".model-menu-thinking")).toHaveText("思考：关闭（模型默认）");
    await page.keyboard.press("Escape");

    await openSessionByTitle(page, "隔离会话B");
    await expect(page.locator(".composer-model-pill")).toHaveAttribute("data-model-id", modelA.id);
    await page.locator(".composer-model-pill").click();
    await expect(page.locator(".model-menu-thinking")).toHaveText("思考：开启 · low（模型默认）");
  });
});
