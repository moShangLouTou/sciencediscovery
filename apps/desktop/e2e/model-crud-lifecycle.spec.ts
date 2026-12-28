// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-01 provider/model CRUD UI contracts, custom protocol and tokenOptional
 *   presets, API key reveal and card metadata, connectivity diagnostics copy/dismiss and
 *   destination-change warnings, primary-model deletion with unset replacement, credits-model
 *   protection states, timeout and blank-input validation, double-click concurrency guard,
 *   and partial-save/settings-mismatch/diagnostics failure handling.
 * Cases: E2E-M15-01-01, E2E-M15-01-02, E2E-M15-01-03, E2E-M15-01-04, E2E-M15-01-05,
 *   E2E-M15-01-06, E2E-M15-01-07, E2E-M15-01-08, E2E-M15-01-09, E2E-M15-01-10,
 *   E2E-M15-01-11, E2E-M15-01-12, E2E-M15-01-13.
 * Steps:
 *   1. Open 设置 › 模型 against deterministic in-browser /api/** mocks in zh-CN locale.
 *   2. Exercise each atomic CRUD, validation, protection, concurrency, and failure contract.
 *   3. Assert exact request bodies, interception counts, secret non-echo, and visible UI feedback.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks (zh-CN).
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { TOKEN, TOKEN_STORAGE_KEY, installMockApi } from "./fixtures.js";

const SESSION_STORAGE_KEY = "sciencediscovery-session";
const ACCOUNTS_GATEWAY = "http://127.0.0.1:4175/accounts/v1";
const TESTED_AT = "2026-12-28T08:00:00.000Z";

function storedAccountSession() {
  return {
    userId: 1,
    openId: "openid-e2e",
    displayName: "E2E Researcher",
    accessToken: "fake-account-access-token",
    refreshToken: "fake-account-refresh-token",
    accessExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    balanceCredits: 100,
    createdAt: TESTED_AT,
    isNewUser: false,
  };
}

function testRecord(overrides: Record<string, unknown> = {}) {
  return {
    category: "ok",
    destination: {
      apiProtocol: "openai-chat-completions",
      apiVariant: "openai",
      baseUrl: "https://gateway.example/v1",
    },
    latencyMs: 42,
    message: "ok",
    ok: true,
    providerStatus: 200,
    testedAt: TESTED_AT,
    timeoutMs: 30_000,
    ...overrides,
  };
}

async function openModelSettings(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "模型", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "添加模型", exact: true })).toBeVisible();
  return dialog;
}

test.describe("M15-01 provider/model CRUD L2 mocked", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(
      ([tokenKey, tokenValue, localeKey]) => {
        localStorage.setItem(tokenKey, tokenValue);
        localStorage.setItem(localeKey, "zh-CN");
      },
      [TOKEN_STORAGE_KEY, TOKEN, LOCALE_STORAGE_KEY] as const,
    );
  });

  test("E2E-M15-01-01 custom protocol anthropic-messages sends matching protocol, variant, and discovery", async ({ page }) => {
    const presets = [
      {
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://preset.example/v1",
        id: "preset-openai",
        modelDiscovery: "openai-models",
        name: "Preset OpenAI",
      },
    ];
    let probeCalls = 0;
    let createProviderBody: Record<string, unknown> | undefined;
    let probeBody: Record<string, unknown> | undefined;
    await installMockApi(page, {
      models: [{ id: "m-base", model: "base-model", name: "Base Model", providerId: "p-base" }],
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://base.example/v1",
        hasApiToken: true,
        id: "p-base",
        modelDiscovery: "openai-models",
        name: "Base Provider",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    const providersRoute = "**/api/providers";
    const probeRoute = "**/api/providers/test-connection";
    await page.route(providersRoute, async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ presets, providers: [] }),
        });
      }
      if (route.request().method() === "POST") {
        createProviderBody = route.request().postDataJSON() as Record<string, unknown>;
      }
      return route.fallback();
    });
    await page.route(probeRoute, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      probeCalls += 1;
      probeBody = route.request().postDataJSON() as Record<string, unknown>;
      return route.fallback();
    });

    try {
      const dialog = await openModelSettings(page);
      await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "添加模型" });

      await modal.getByRole("button", { name: "服务商类型", exact: true }).click();
      await page.getByRole("option", { name: "自定义（手填地址）", exact: true }).click();
      await modal.getByRole("button", { name: "接口协议", exact: true }).click();
      await page.getByRole("option", { name: "Anthropic Messages", exact: true }).click();
      await modal.getByLabel("基础URL", { exact: true }).fill("https://anthropic-custom.example/v1");
      await modal.getByLabel("API key").fill("sk-ant-custom-secret");
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill("claude-custom-1");

      await modal.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(modal.locator(".test-result.is-ok")).toBeVisible();
      expect(probeCalls).toBe(1);
      expect(probeBody).toMatchObject({
        apiProtocol: "anthropic-messages",
        apiVariant: "anthropic-legacy",
        modelDiscovery: "anthropic-models",
        baseUrl: "https://anthropic-custom.example/v1",
        model: "claude-custom-1",
      });

      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toBeHidden();
      expect(createProviderBody).toMatchObject({
        apiProtocol: "anthropic-messages",
        apiVariant: "anthropic-legacy",
        modelDiscovery: "anthropic-models",
        baseUrl: "https://anthropic-custom.example/v1",
      });
    } finally {
      await page.unroute(providersRoute);
      await page.unroute(probeRoute);
    }
  });

  test("E2E-M15-01-02 tokenOptional preset probes and saves without an API key and shows optional badge", async ({ page }) => {
    const presets = [
      {
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        id: "ollama",
        modelDiscovery: "openai-models",
        name: "Ollama Local",
        tokenOptional: true,
      },
    ];
    let probeCalls = 0;
    let probeBody: Record<string, unknown> | undefined;
    let createdProviderBody: Record<string, unknown> | undefined;
    const createdProviders: Array<Record<string, unknown>> = [];
    await installMockApi(page, {
      models: [{ id: "m-base", model: "base-model", name: "Base Model", providerId: "p-base" }],
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://base.example/v1",
        hasApiToken: true,
        id: "p-base",
        modelDiscovery: "openai-models",
        name: "Base Provider",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    const providersRoute = "**/api/providers";
    const probeRoute = "**/api/providers/test-connection";
    await page.route(providersRoute, async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            presets,
            providers: [
              {
                apiProtocol: "openai-chat-completions",
                apiVariant: "openai",
                baseUrl: "https://base.example/v1",
                hasApiToken: true,
                id: "p-base",
                modelDiscovery: "openai-models",
                name: "Base Provider",
                proxyPolicy: "inherit",
                tokenOptional: false,
              },
              ...createdProviders,
            ],
          }),
        });
      }
      if (route.request().method() === "POST") {
        createdProviderBody = route.request().postDataJSON() as Record<string, unknown>;
        createdProviders.push({
          ...createdProviderBody,
          hasApiToken: Boolean(createdProviderBody.apiToken),
          id: "provider-1",
          proxyPolicy: "inherit",
        });
      }
      return route.fallback();
    });
    await page.route(probeRoute, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      probeCalls += 1;
      probeBody = route.request().postDataJSON() as Record<string, unknown>;
      return route.fallback();
    });

    try {
      const dialog = await openModelSettings(page);
      await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "添加模型" });

      await expect(modal.getByPlaceholder("本地服务，可不填", { exact: true })).toBeVisible();
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill("llama3.1:8b");
      await modal.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(modal.locator(".test-result.is-ok")).toBeVisible();
      expect(probeCalls).toBe(1);
      expect(probeBody?.apiToken).toBeUndefined();
      expect(probeBody?.tokenOptional).toBe(true);

      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toBeHidden();
      expect(createdProviderBody?.apiToken).toBeUndefined();
      expect(createdProviderBody?.tokenOptional).toBe(true);
      await expect(dialog.getByRole("region", { name: "Ollama Local", exact: true })).toContainText("无需 API key");
    } finally {
      await page.unroute(providersRoute);
      await page.unroute(probeRoute);
    }
  });

  test("E2E-M15-01-03 API key reveal toggle and provider/standalone card metadata render accurately", async ({ page }) => {
    await installMockApi(page, {
      models: [
        { id: "m-1", model: "qwen-plus", name: "Alpha · qwen-plus", providerId: "p-saved" },
        { id: "m-2", model: "qwen-max", name: "Alpha · qwen-max", providerId: "p-saved" },
        { id: "m-solo", model: "solo-model", name: "Solo Legacy Model" },
      ],
      providers: [
        {
          apiProtocol: "openai-chat-completions",
          apiVariant: "openai",
          baseUrl: "https://alpha.example/v1",
          hasApiToken: true,
          id: "p-saved",
          modelDiscovery: "openai-models",
          name: "Alpha Saved",
          proxyPolicy: "inherit",
          tokenOptional: false,
        },
        {
          apiProtocol: "openai-chat-completions",
          apiVariant: "openai",
          baseUrl: "https://empty.example/v1",
          hasApiToken: false,
          id: "p-empty",
          modelDiscovery: "openai-models",
          name: "Empty Missing Key",
          proxyPolicy: "inherit",
          tokenOptional: false,
        },
      ],
    });

    const dialog = await openModelSettings(page);

    const savedCard = dialog.getByRole("region", { name: "Alpha Saved", exact: true });
    await expect(savedCard).toContainText("2 个模型");
    await expect(savedCard).toContainText("已保存 API key");

    const emptyCard = dialog.getByRole("region", { name: "Empty Missing Key", exact: true });
    await expect(emptyCard).toContainText("0 个模型");
    await expect(emptyCard).toContainText("缺少 API key");
    await expect(emptyCard).toContainText("这个服务商下还没有模型。");

    const soloCard = dialog.getByRole("region", { name: "Solo Legacy Model", exact: true });
    await expect(soloCard).toContainText("独立模型");

    await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    const keyInput = modal.getByLabel("API key");
    await keyInput.fill("sk-toggle-visible-123");
    await expect(keyInput).toHaveAttribute("type", "password");
    await modal.getByRole("button", { name: "显示", exact: true }).click();
    await expect(keyInput).toHaveAttribute("type", "text");
    await expect(keyInput).toHaveValue("sk-toggle-visible-123");
    await modal.getByRole("button", { name: "隐藏", exact: true }).click();
    await expect(keyInput).toHaveAttribute("type", "password");
  });

  test("E2E-M15-01-04 diagnostics copy includes metadata without secrets and dismiss clears stored test result", async ({ page }) => {
    const secretSentinel = "sk-must-never-appear-in-diagnostics-99";
    let clipboardText = "";
    let dismissCalls = 0;
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            (window as unknown as { __copiedDiag?: string }).__copiedDiag = text;
          },
        },
      });
    });

    const models: Array<Record<string, unknown>> = [
      {
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://gateway.example/v1",
        hasApiToken: true,
        id: "m-diag",
        lastConnectivityTest: testRecord({ message: "Probe succeeded cleanly" }),
        model: "diag-model",
        name: "Diag Provider · diag-model",
        providerId: "p-diag",
      },
    ];
    await installMockApi(page, {
      models: models as never,
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://gateway.example/v1",
        hasApiToken: true,
        id: "p-diag",
        modelDiscovery: "openai-models",
        name: "Diag Provider",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    const dismissRoute = "**/api/models/m-diag/test-result";
    const modelsRoute = "**/api/models";
    await page.route(dismissRoute, async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      dismissCalls += 1;
      delete models[0]!.lastConnectivityTest;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ cleared: true }),
      });
    });
    await page.route(modelsRoute, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(models),
      });
    });

    try {
      const dialog = await openModelSettings(page);
      const row = dialog.locator(".model-row").filter({ hasText: "diag-model" });
      await row.locator(".model-row-main").click();
      await expect(row.locator(".model-test-record")).toBeVisible();
      await expect(row.locator(".model-test-record")).toContainText("通过");

      await row.getByRole("button", { name: "复制诊断", exact: true }).click();
      await expect(row.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
      clipboardText = await page.evaluate(() => (window as unknown as { __copiedDiag?: string }).__copiedDiag ?? "");
      expect(clipboardText).toContain("https://gateway.example/v1");
      expect(clipboardText).toContain("openai-chat-completions / openai");
      expect(clipboardText).toContain("42 ms");
      expect(clipboardText).toContain("ok");
      expect(clipboardText).not.toContain(secretSentinel);

      await row.getByRole("button", { name: "忽略这次结果", exact: true }).click();
      expect(dismissCalls).toBe(1);
      await expect(row.locator(".model-test-record")).toHaveCount(0);
      await expect(row.locator(".model-row-probe")).toHaveCount(0);
    } finally {
      await page.unroute(dismissRoute);
      await page.unroute(modelsRoute);
    }
  });

  test("E2E-M15-01-05 destination mismatch warning appears when baseUrl changed after last test", async ({ page }) => {
    const models = [
      {
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://new-endpoint.example/v1",
        hasApiToken: true,
        id: "m-moved",
        lastConnectivityTest: testRecord({
          destination: {
            apiProtocol: "openai-chat-completions",
            apiVariant: "openai",
            baseUrl: "https://old-endpoint.example/v1",
          },
        }),
        model: "moved-model",
        name: "Moved Provider · moved-model",
        providerId: "p-moved",
      },
    ];
    await installMockApi(page, {
      models: models as never,
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://new-endpoint.example/v1",
        hasApiToken: true,
        id: "p-moved",
        modelDiscovery: "openai-models",
        name: "Moved Provider",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    const modelsRoute = "**/api/models";
    await page.route(modelsRoute, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(models),
      });
    });

    try {
      const dialog = await openModelSettings(page);
      const row = dialog.locator(".model-row").filter({ hasText: "moved-model" });
      await row.locator(".model-row-main").click();
      await expect(row.locator(".model-test-record")).toContainText("测试后地址或协议已变更，建议重新测试。");
    } finally {
      await page.unroute(modelsRoute);
    }
  });

  test("E2E-M15-01-06 deleting the primary model can be cancelled or confirmed with leave unset", async ({ page }) => {
    let deleteCalls = 0;
    let deleteBody: Record<string, unknown> | undefined;
    const mock = await installMockApi(page, {
      models: [
        { id: "m-primary", model: "primary-model", name: "Primary · primary-model", providerId: "p-1" },
        { id: "m-backup", model: "backup-model", name: "Primary · backup-model", providerId: "p-1" },
      ],
      overrides: { modelId: "m-primary" },
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://p1.example/v1",
        hasApiToken: true,
        id: "p-1",
        modelDiscovery: "openai-models",
        name: "Primary",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    const deleteRoute = "**/api/models/m-primary";
    const settingsRoute = "**/api/settings";
    await page.route(deleteRoute, async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      deleteCalls += 1;
      deleteBody = route.request().postDataJSON() as Record<string, unknown>;
      if (deleteBody?.replacementModelId === null && mock.state.overrides.modelId === "m-primary") {
        delete mock.state.overrides.modelId;
      }
      return route.fallback();
    });
    await page.route(settingsRoute, async (route) => {
      if (route.request().method() === "GET" && deleteCalls > 0) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            effective: { enabledConnectorIds: ["web"] },
            overrides: {},
            sources: {},
          }),
        });
      }
      return route.fallback();
    });

    try {
      const dialog = await openModelSettings(page);
      const row = dialog.locator(".model-row").filter({ hasText: "primary-model" });
      await expect(row).toContainText("主模型");

      // Cancel leaves model untouched and issues no DELETE.
      await row.getByRole("button", { name: "删除", exact: true }).click();
      const confirm = page.locator(".confirm-dialog");
      await expect(confirm).toContainText("删除模型「Primary · primary-model」？");
      await confirm.getByRole("button", { name: "取消", exact: true }).click();
      await expect(confirm).toBeHidden();
      expect(deleteCalls).toBe(0);
      await expect(row).toBeVisible();

      // Confirm with 暂不设置 sends { replacementModelId: null }.
      await row.getByRole("button", { name: "删除", exact: true }).click();
      await confirm.locator("select").selectOption("");
      await confirm.getByRole("button", { name: "删除", exact: true }).click();
      await expect(row).toHaveCount(0);
      expect(deleteCalls).toBe(1);
      expect(deleteBody).toEqual({ replacementModelId: null });
      expect(mock.state.overrides.modelId).toBeUndefined();
      const backupRow = dialog.locator(".model-row").filter({ hasText: "backup-model" });
      await expect(backupRow.locator(".model-row-title")).not.toContainText("主模型");
      await expect(backupRow.getByRole("button", { name: "设为主模型", exact: true })).toBeVisible();
    } finally {
      await page.unroute(deleteRoute);
      await page.unroute(settingsRoute);
    }
  });

  test("E2E-M15-01-07 credits model enforces signed-out, active, and retired protection states", async ({ page }) => {
    // Part A: Signed out -> unavailable, row disabled, no delete button.
    await installMockApi(page, {
      models: [{ id: "m-credits", model: "credits-active", name: "华为账号积分 · credits-active", providerId: "p-credits" }],
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: ACCOUNTS_GATEWAY,
        hasApiToken: false,
        id: "p-credits",
        modelDiscovery: "openai-models",
        name: "华为账号积分",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    let dialog = await openModelSettings(page);
    let creditsRow = dialog.locator(".model-row").filter({ hasText: "credits-active" });
    await expect(creditsRow).toContainText("登录后可用");
    await expect(creditsRow.locator(".model-row-main")).toBeDisabled();
    await expect(creditsRow.getByRole("button", { name: "删除", exact: true })).toHaveCount(0);

    // Part B: Signed in -> active model has no delete; retired model has only delete.
    await page.addInitScript(
      ([sessionKey, sessionValue]) => {
        localStorage.setItem(sessionKey, JSON.stringify(sessionValue));
      },
      [SESSION_STORAGE_KEY, storedAccountSession()] as const,
    );
    await page.route("**/accounts/v1/models", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [{ id: "credits-active" }] }),
    }));
    await page.route("**/accounts/v1/me**", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: 1, openid: "openid-e2e", displayName: "E2E Researcher", balance: 100000, balanceCredits: 100 }),
    }));
    await page.unroute("**/api/models");
    await installMockApi(page, {
      models: [
        { baseUrl: ACCOUNTS_GATEWAY, id: "m-credits-live", model: "credits-active", name: "华为账号积分 · credits-active", providerId: "p-credits" } as never,
        { baseUrl: ACCOUNTS_GATEWAY, id: "m-credits-retired", model: "credits-old", name: "华为账号积分 · credits-old", providerId: "p-credits" } as never,
      ],
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: ACCOUNTS_GATEWAY,
        hasApiToken: true,
        id: "p-credits",
        modelDiscovery: "openai-models",
        name: "华为账号积分",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    const modelsRoute = "**/api/models";
    await page.route(modelsRoute, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          { apiProtocol: "openai-chat-completions", apiVariant: "openai", baseUrl: ACCOUNTS_GATEWAY, hasApiToken: true, id: "m-credits-live", model: "credits-active", name: "华为账号积分 · credits-active", providerId: "p-credits" },
          { apiProtocol: "openai-chat-completions", apiVariant: "openai", baseUrl: ACCOUNTS_GATEWAY, hasApiToken: true, id: "m-credits-retired", model: "credits-old", name: "华为账号积分 · credits-old", providerId: "p-credits" },
        ]),
      });
    });

    try {
      dialog = await openModelSettings(page);
      const liveRow = dialog.locator(".model-row").filter({ hasText: "credits-active" });
      await expect(liveRow.getByRole("button", { name: "删除", exact: true })).toHaveCount(0);
      await expect(liveRow.getByRole("button", { name: "测试连接", exact: true })).toBeVisible();

      const retiredRow = dialog.locator(".model-row").filter({ hasText: "credits-old" });
      await expect(retiredRow).toContainText("已下线");
      await expect(retiredRow.locator(".model-row-main")).toBeDisabled();
      await expect(retiredRow.getByRole("button", { name: "测试连接", exact: true })).toHaveCount(0);
      await expect(retiredRow.getByRole("button", { name: "删除", exact: true })).toBeVisible();
    } finally {
      await page.unroute(modelsRoute);
    }
  });

  test("E2E-M15-01-08 timeout seconds rejects out-of-range/non-integer values and accepts 1 and 60 boundaries", async ({ page }) => {
    let probeCalls = 0;
    const probeTimeouts: number[] = [];
    const putTimeouts: number[] = [];
    await installMockApi(page, {
      models: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://t.example/v1",
        hasApiToken: true,
        id: "m-timeout",
        model: "t-model",
        name: "T Provider · t-model",
        providerId: "p-t",
      } as never],
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://t.example/v1",
        hasApiToken: true,
        id: "p-t",
        modelDiscovery: "openai-models",
        name: "T Provider",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    const probeRoute = "**/api/providers/test-connection";
    const putRoute = "**/api/models/m-timeout";
    await page.route(probeRoute, (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      probeCalls += 1;
      const body = route.request().postDataJSON() as { connectivityTimeoutMs?: number };
      if (typeof body.connectivityTimeoutMs === "number") probeTimeouts.push(body.connectivityTimeoutMs);
      return route.fallback();
    });
    await page.route(putRoute, (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const body = route.request().postDataJSON() as { connectivityTimeoutMs?: number };
      if (typeof body.connectivityTimeoutMs === "number") putTimeouts.push(body.connectivityTimeoutMs);
      return route.fallback();
    });

    try {
      const dialog = await openModelSettings(page);

      // Modal form boundaries.
      await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "添加模型" });
      await modal.getByLabel("基础URL", { exact: true }).fill("https://t.example/v1");
      await modal.getByLabel("API key").fill("sk-timeout");
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill("t-new");
      const modalTimeout = modal.getByLabel("测试时限（秒）", { exact: true });
      for (const bad of ["0", "61", "1.5", "abc"]) {
        await modalTimeout.fill(bad);
        await modal.getByRole("button", { name: "测试连接", exact: true }).click();
        await expect(modal).toContainText("测试时限必须是 1 到 60 之间的整数秒。");
        await expect(modalTimeout).toHaveValue(bad);
      }
      expect(probeCalls).toBe(0);

      for (const [good, expectedMs] of [["1", 1000], ["60", 60_000]] as const) {
        await modalTimeout.fill(good);
        await modal.getByRole("button", { name: "测试连接", exact: true }).click();
        await expect(modal.locator(".test-result.is-ok")).toBeVisible();
        expect(probeTimeouts.at(-1)).toBe(expectedMs);
      }
      await modal.getByRole("button", { name: "关闭", exact: true }).click();
      await page.getByRole("dialog", { name: "放弃未保存的修改？" }).getByRole("button", { name: "放弃", exact: true }).click();

      // Inline row boundaries.
      const row = dialog.locator(".model-row").filter({ hasText: "t-model" });
      await row.locator(".model-row-main").click();
      const rowTimeout = row.getByLabel("测试时限（秒）", { exact: true });
      for (const bad of ["0", "61", "1.5", "abc"]) {
        await rowTimeout.fill(bad);
        await rowTimeout.press("Enter");
        await expect(row).toContainText("测试时限必须是 1 到 60 之间的整数秒。");
        await expect(rowTimeout).toHaveValue(bad);
      }
      expect(putTimeouts).toHaveLength(0);

      await rowTimeout.fill("1");
      await rowTimeout.press("Enter");
      await expect.poll(() => putTimeouts).toEqual([1000]);
      await rowTimeout.fill("60");
      await rowTimeout.press("Enter");
      await expect.poll(() => putTimeouts).toEqual([1000, 60_000]);
    } finally {
      await page.unroute(probeRoute);
      await page.unroute(putRoute);
    }
  });

  test("E2E-M15-01-09 incomplete draft and whitespace-only standalone name are blocked locally", async ({ page }) => {
    let probeCalls = 0;
    let putCalls = 0;
    await installMockApi(page, {
      models: [{ id: "m-solo", model: "solo-m", name: "Solo Name" }],
      providers: [],
    });
    const probeRoute = "**/api/providers/test-connection";
    const putRoute = "**/api/models/m-solo";
    await page.route(probeRoute, (route) => {
      probeCalls += 1;
      return route.fallback();
    });
    await page.route(putRoute, (route) => {
      if (route.request().method() === "PUT") putCalls += 1;
      return route.fallback();
    });

    try {
      const dialog = await openModelSettings(page);

      // Standalone row whitespace name.
      const soloRow = dialog.locator(".model-row").filter({ hasText: "Solo Name" });
      await soloRow.locator(".model-row-main").click();
      await soloRow.getByLabel("模型名称", { exact: true }).fill("   ");
      await expect(soloRow).toContainText("名称不能为空。");
      await expect(soloRow.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
      expect(putCalls).toBe(0);

      // Add modal missing key / missing model.
      await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "添加模型" });
      await modal.getByLabel("基础URL", { exact: true }).fill("https://incomplete.example/v1");
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill("some-model");
      await modal.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(modal.locator(".test-result.is-fail")).toContainText("请先填写 API key。");

      await modal.getByLabel("API key").fill("sk-present");
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill("   ");
      await modal.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(modal.locator(".test-result.is-fail")).toContainText("请先选择或填写模型名。");
      expect(probeCalls).toBe(0);
    } finally {
      await page.unroute(probeRoute);
      await page.unroute(putRoute);
    }
  });

  test("E2E-M15-01-10 in-flight test probe disables form controls and prevents duplicate requests", async ({ page }) => {
    let probeCalls = 0;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    await installMockApi(page, {
      models: [{ id: "m-base", model: "base-model", name: "Base Model", providerId: "p-base" }],
      providers: [],
    });
    const probeRoute = "**/api/providers/test-connection";
    await page.route(probeRoute, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      probeCalls += 1;
      await probeGate;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ category: "ok", latencyMs: 15, message: "ok", ok: true, testedAt: TESTED_AT }),
      });
    });

    try {
      const dialog = await openModelSettings(page);
      await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "添加模型" });
      await modal.getByLabel("基础URL", { exact: true }).fill("https://slow.example/v1");
      await modal.getByLabel("API key").fill("sk-slow");
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill("slow-model");

      await modal.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect.poll(() => probeCalls).toBe(1);
      await expect(modal.getByRole("button", { name: "正在测试…", exact: true })).toBeDisabled();
      await expect(modal.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
      await expect(modal.getByLabel("基础URL", { exact: true })).toBeDisabled();

      releaseProbe();
      await expect(modal.locator(".test-result.is-ok")).toBeVisible();
      expect(probeCalls).toBe(1);
    } finally {
      releaseProbe();
      await page.unroute(probeRoute);
    }
  });

  test("E2E-M15-01-11 direct save with failing model probe stays open without changing default and recovers on retry", async ({ page }) => {
    let modelTests = 0;
    let settingsPuts = 0;
    await installMockApi(page, {
      models: [{ id: "m-base", model: "base-model", name: "Base Model", providerId: "p-base" }],
      providers: [],
    });
    const testRoute = "**/api/models/*/test";
    const settingsRoute = "**/api/settings";
    await page.route(testRoute, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      modelTests += 1;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(modelTests === 1
          ? { category: "authorization", latencyMs: 11, message: "Bad API key", ok: false, providerStatus: 401, testedAt: TESTED_AT }
          : { category: "ok", latencyMs: 12, message: "ok", ok: true, providerStatus: 200, testedAt: TESTED_AT }),
      });
    });
    await page.route(settingsRoute, async (route) => {
      if (route.request().method() === "PUT") settingsPuts += 1;
      return route.fallback();
    });

    try {
      const dialog = await openModelSettings(page);
      await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "添加模型" });
      await modal.getByLabel("基础URL", { exact: true }).fill("https://recover.example/v1");
      await modal.getByLabel("API key").fill("sk-wrong");
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill("recover-model");

      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toBeVisible();
      await expect(modal.locator(".test-result.is-fail")).toContainText("密钥被拒绝");
      await expect(modal.locator(".test-result.is-fail")).toContainText("Bad API key");
      expect(modelTests).toBe(1);
      expect(settingsPuts).toBe(0);

      await modal.getByLabel("API key").fill("sk-corrected");
      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toBeHidden();
      expect(modelTests).toBe(2);
      expect(settingsPuts).toBe(1);
    } finally {
      await page.unroute(testRoute);
      await page.unroute(settingsRoute);
    }
  });

  test("E2E-M15-01-12 mismatched modelId returned by PUT /api/settings keeps modal open with error", async ({ page }) => {
    let settingsPutCalls = 0;
    await installMockApi(page, {
      models: [{ id: "m-base", model: "base-model", name: "Base Model", providerId: "p-base" }],
      providers: [],
    });
    const settingsRoute = "**/api/settings";
    await page.route(settingsRoute, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      settingsPutCalls += 1;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          effective: {},
          overrides: { modelId: "some-other-model" },
        }),
      });
    });

    try {
      const dialog = await openModelSettings(page);
      await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "添加模型" });
      await modal.getByLabel("基础URL", { exact: true }).fill("https://mismatch.example/v1");
      await modal.getByLabel("API key").fill("sk-ok");
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill("mismatch-model");

      await modal.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(modal.locator(".test-result.is-ok")).toBeVisible();
      await modal.getByRole("button", { name: "保存", exact: true }).click();

      await expect.poll(() => settingsPutCalls).toBe(1);
      await expect(modal).toBeVisible();
      await expect(modal.locator(".test-result.is-fail")).toContainText("保存失败");
    } finally {
      await page.unroute(settingsRoute);
    }
  });

  test("E2E-M15-01-13 failed dismiss and clipboard rejection show row errors and retain stored diagnostics", async ({ page }) => {
    let dismissCalls = 0;
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error("clipboard denied");
          },
        },
      });
    });
    const models = [
      {
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://fail-diag.example/v1",
        hasApiToken: true,
        id: "m-fail-diag",
        lastConnectivityTest: testRecord({ message: "Retained probe line" }),
        model: "fail-diag-model",
        name: "FailDiag · fail-diag-model",
        providerId: "p-fail-diag",
      },
    ];
    await installMockApi(page, {
      models: models as never,
      providers: [{
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://fail-diag.example/v1",
        hasApiToken: true,
        id: "p-fail-diag",
        modelDiscovery: "openai-models",
        name: "FailDiag",
        proxyPolicy: "inherit",
        tokenOptional: false,
      }],
    });
    const modelsRoute = "**/api/models";
    const dismissRoute = "**/api/models/m-fail-diag/test-result";
    await page.route(modelsRoute, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(models),
      });
    });
    await page.route(dismissRoute, (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      dismissCalls += 1;
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not clear result" }),
      });
    });

    try {
      const dialog = await openModelSettings(page);
      const row = dialog.locator(".model-row").filter({ hasText: "fail-diag-model" });
      await row.locator(".model-row-main").click();

      await row.getByRole("button", { name: "复制诊断", exact: true }).click();
      await expect(row.locator(".model-row-failure")).toContainText("复制失败，请重试。");
      await expect(row.locator(".model-test-record")).toBeVisible();

      await row.getByRole("button", { name: "忽略这次结果", exact: true }).click();
      expect(dismissCalls).toBe(1);
      await expect(row.locator(".model-row-failure")).toContainText("could not clear result");
      await expect(row.locator(".model-test-record")).toBeVisible();
    } finally {
      await page.unroute(modelsRoute);
      await page.unroute(dismissRoute);
    }
  });
});
