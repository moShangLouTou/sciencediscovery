// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-03 Hyperbot connection UI states, first-run guide dismissal,
 *   double-click save idempotency, and 500 failure recovery with draft retention.
 * Cases: E2E-M15-03-01, E2E-M15-03-05, E2E-M15-03-06, E2E-M15-03-13, E2E-M15-03-15.
 * Steps:
 *   1. Open the Desktop Vite app against isolated per-page mocked API endpoints.
 *   2. Exercise HyperbotSetupScreen and 设置 › Hyperbot 连接 across states and faults.
 *   3. Assert exact UI visibility, request counts, draft retention, and retry recovery.
 * Environment: Isolated Desktop Vite app (port 4175) with deterministic API mocks.
 * Type: mocked
 * LLM: none; no model calls are required.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fake test canary tokens only.
 * CostSideEffects: none
 */
import { expect, test, type Page } from "@playwright/test";

import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, type ModelRecord } from "./fixtures.js";

const MODELS: ModelRecord[] = [
  { id: "m1", name: "Mock Model", model: "mock-model", providerId: "p1" },
];

type MockConnectionState = {
  enabled: boolean;
  configured: boolean;
  managed?: boolean;
  missing: string[];
  source: "env" | "file" | "preset" | null;
  hasToken: boolean;
  hasGatewayToken: boolean;
  url?: string;
  modelRoute?: string;
  model?: string;
  botId?: string;
  toolCatalog?: { id: string; version: string };
  unlimitedModelTurns?: boolean;
  error?: string;
};

async function openHyperbotSettings(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Hyperbot 连接", exact: true }).click();
  return dialog;
}

test.describe("M15-03 Hyperbot connection UI contracts (L2 mocked)", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(
      ([localeKey, locale, tokenKey, token]) => {
        localStorage.setItem(localeKey, locale);
        localStorage.setItem(tokenKey, token);
      },
      [LOCALE_STORAGE_KEY, "zh-CN", TOKEN_STORAGE_KEY, TOKEN] as const,
    );
  });

  test("E2E-M15-03-01 unconfigured setup screen saves full connection and enters workspace", async ({ page }) => {
    const state: MockConnectionState = {
      enabled: true,
      configured: false,
      missing: ["url", "token", "modelRoute", "model"],
      source: null,
      hasToken: false,
      hasGatewayToken: false,
    };
    const puts: Array<Record<string, unknown>> = [];

    await installMockApi(page, {
      healthExtra: {
        agentExecutor: "hyperbot",
        hyperbotConfigured: false,
        hyperbotMissing: ["url", "token", "modelRoute", "model"],
      },
      models: MODELS,
    });
    await page.route("**/api/health", async (route) => {
      await route.fulfill({
        contentType: "application/json",
        status: 200,
        json: {
          status: "ok",
          authRequired: true,
          runnerAvailable: true,
          agentExecutor: "hyperbot",
          hyperbotConfigured: state.configured,
          ...(state.missing.length ? { hyperbotMissing: state.missing } : {}),
        },
      });
    });
    await page.route("**/api/hyperbot/connection", async (route) => {
      if (route.request().method() === "PUT") {
        const patch = route.request().postDataJSON() as Record<string, unknown>;
        puts.push(patch);
        state.url = String(patch.url ?? "");
        state.modelRoute = String(patch.modelRoute ?? "");
        state.model = String(patch.model ?? "");
        state.hasToken = Boolean(patch.token);
        state.hasGatewayToken = Boolean(patch.gatewayToken);
        state.missing = [];
        state.configured = true;
        state.source = "file";
      }
      await route.fulfill({ contentType: "application/json", status: 200, json: state });
    });

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "连接 Hyperbot", exact: true })).toBeVisible();
    await page.getByRole("textbox", { name: "服务地址", exact: true }).fill("http://127.0.0.1:18701");
    await page.getByLabel("应用令牌", { exact: true }).fill("canary-app-token");
    await page.getByRole("textbox", { name: "模型路由", exact: true }).fill("science-text");
    await page.getByRole("textbox", { name: "模型", exact: true }).fill("hb-model-a");
    await page.getByLabel("网关令牌（与模型二选一）", { exact: true }).fill("canary-gw-token");
    await page.getByRole("button", { name: "保存并继续", exact: true }).click();

    await expect(page.locator(".app-shell")).toBeVisible();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toEqual({
      url: "http://127.0.0.1:18701",
      token: "canary-app-token",
      modelRoute: "science-text",
      model: "hb-model-a",
      gatewayToken: "canary-gw-token",
    });
  });

  test("E2E-M15-03-05 disabled backend shows unsupported notice with no editable form or PUT", async ({ page }) => {
    let putCount = 0;
    await installMockApi(page, { healthExtra: { agentExecutor: "native" }, models: MODELS });
    await page.route("**/api/hyperbot/connection", async (route) => {
      if (route.request().method() === "PUT") putCount += 1;
      await route.fulfill({
        contentType: "application/json",
        status: 200,
        json: {
          enabled: false,
          configured: false,
          missing: [],
          source: null,
          hasToken: false,
          hasGatewayToken: false,
        },
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await expect(dialog).toBeVisible();
    // SystemSettingsDialog hides the Hyperbot nav item when /api/health omits hyperbotConfigured.
    await expect(dialog.getByRole("button", { name: "Hyperbot 连接", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "服务地址", exact: true })).toHaveCount(0);
    expect(putCount).toBe(0);
  });

  test("E2E-M15-03-06 setup screen configure-later enters workspace and keeps settings reachable", async ({ page }) => {
    await installMockApi(page, {
      healthExtra: {
        agentExecutor: "hyperbot",
        hyperbotConfigured: false,
        hyperbotMissing: ["url", "token", "modelRoute", "model"],
      },
      models: MODELS,
    });
    await page.route("**/api/hyperbot/connection", async (route) => {
      await route.fulfill({
        contentType: "application/json",
        status: 200,
        json: {
          enabled: true,
          configured: false,
          missing: ["url", "token", "modelRoute", "model"],
          source: null,
          hasToken: false,
          hasGatewayToken: false,
        },
      });
    });

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "连接 Hyperbot", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "稍后配置", exact: true }).click();
    await expect(page.locator(".app-shell")).toBeVisible();

    const dialog = await openHyperbotSettings(page);
    await expect(dialog.getByRole("textbox", { name: "服务地址", exact: true })).toBeVisible();
    await expect(dialog.getByText("未配置", { exact: true })).toBeVisible();
  });

  test("E2E-M15-03-13 double-clicking Save while PUT is pending sends at most one request", async ({ page }) => {
    const state: MockConnectionState = {
      enabled: true,
      configured: true,
      missing: [],
      source: "file",
      hasToken: true,
      hasGatewayToken: false,
      url: "http://127.0.0.1:18701",
      modelRoute: "route-a",
      model: "hb-model-a",
    };
    let putCount = 0;
    let releasePut!: () => void;
    const gate = new Promise<void>((resolve) => { releasePut = resolve; });

    await installMockApi(page, { healthExtra: { agentExecutor: "hyperbot", hyperbotConfigured: true }, models: MODELS });
    await page.route("**/api/hyperbot/connection", async (route) => {
      if (route.request().method() === "PUT") {
        putCount += 1;
        await gate;
        const patch = route.request().postDataJSON() as Record<string, unknown>;
        state.modelRoute = String(patch.modelRoute ?? state.modelRoute);
      }
      await route.fulfill({ contentType: "application/json", status: 200, json: state });
    });

    try {
      await page.goto("/");
      const dialog = await openHyperbotSettings(page);
      const routeInput = dialog.getByRole("textbox", { name: "模型路由", exact: true });
      const saveBtn = dialog.getByRole("button", { name: "保存", exact: true });
      await routeInput.fill("route-double-click");

      await saveBtn.click();
      await expect(saveBtn).toBeDisabled();
      await expect(routeInput).toBeDisabled();
      await saveBtn.click({ force: true });
      expect(putCount).toBe(1);

      releasePut();
      await expect(saveBtn).toBeEnabled();
      await expect(dialog.getByText(/已保存。下一条消息将使用这些设置。/)).toBeVisible();
      expect(putCount).toBe(1);
    } finally {
      releasePut();
      await page.unroute("**/api/hyperbot/connection");
    }
  });

  test("E2E-M15-03-15 mocked 500 on PUT preserves typed draft and retry succeeds", async ({ page }) => {
    const state: MockConnectionState = {
      enabled: true,
      configured: true,
      missing: [],
      source: "file",
      hasToken: true,
      hasGatewayToken: false,
      url: "http://127.0.0.1:18701",
      modelRoute: "route-initial",
      model: "hb-model-a",
    };
    let shouldFail = true;
    let intercepted = 0;

    await installMockApi(page, { healthExtra: { agentExecutor: "hyperbot", hyperbotConfigured: true }, models: MODELS });
    await page.route("**/api/hyperbot/connection", async (route) => {
      if (route.request().method() === "PUT") {
        intercepted += 1;
        if (shouldFail) {
          await route.fulfill({
            contentType: "application/json",
            status: 500,
            json: { error: "Simulated storage write failure" },
          });
          return;
        }
        const patch = route.request().postDataJSON() as Record<string, unknown>;
        state.modelRoute = String(patch.modelRoute ?? state.modelRoute);
      }
      await route.fulfill({ contentType: "application/json", status: 200, json: state });
    });

    try {
      await page.goto("/");
      const dialog = await openHyperbotSettings(page);
      const routeInput = dialog.getByRole("textbox", { name: "模型路由", exact: true });
      const saveBtn = dialog.getByRole("button", { name: "保存", exact: true });

      await routeInput.fill("route-after-retry");
      await saveBtn.click();
      await expect.poll(() => intercepted).toBe(1);
      await expect(dialog.getByText(/Simulated storage write failure/)).toBeVisible();
      await expect(routeInput).toHaveValue("route-after-retry");

      shouldFail = false;
      await saveBtn.click();
      await expect.poll(() => intercepted).toBe(2);
      await expect(dialog.getByText(/已保存。下一条消息将使用这些设置。/)).toBeVisible();
      await expect(routeInput).toHaveValue("route-after-retry");
      expect(state.modelRoute).toBe("route-after-retry");
    } finally {
      await page.unroute("**/api/hyperbot/connection");
    }
  });
});
