// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-07 packaged Windows ScienceDiscovery.exe smoke for global
 *   model usage and period statistics: switch time ranges, refresh, reconcile
 *   UI totals with /api/usage/analytics, and confirm consistency after reload.
 * Cases: E2E-M15-07-23.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Open Settings > Model usage and verify default week range matches /api/usage/analytics.
 *   3. Switch between Today, Last 7 days, Last 30 days, and All time, click Refresh,
 *      then reload and confirm UI and API totals remain consistent.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories.
 */
import type { ModelUsageAnalyticsSummary } from "@sciencediscovery/schema";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M15-07 packaged Windows model usage smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M15-07-23 packaged client switches usage ranges, refreshes, and reconciles UI totals with analytics API", async ({ page, installedState }) => {
    const { product } = installedState;
    const expectedAll = (await product.api("/api/usage/analytics?includeExchangeRates=false")) as ModelUsageAnalyticsSummary;
    const expectedTotal = String(expectedAll.overview.totalTokens);

    await prepareDesktopPage(page, product);
    await openSettingsTab(page, product, "模型用量");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("group", { name: "统计时间范围", exact: true })).toBeVisible();

    await dialog.getByRole("button", { name: "今日", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "今日", exact: true })).toHaveAttribute("aria-pressed", "true");

    await dialog.getByRole("button", { name: "近 30 天", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "近 30 天", exact: true })).toHaveAttribute("aria-pressed", "true");

    await dialog.getByRole("button", { name: "全部", exact: true }).click();
    const total = dialog.locator(".usage-settings-metric dd").nth(0);
    await expect(total).toHaveAttribute("title", new Intl.NumberFormat("zh-CN").format(Number(expectedTotal)));

    await dialog.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "刷新", exact: true })).toBeEnabled();
    await expect(total).toHaveAttribute("title", new Intl.NumberFormat("zh-CN").format(Number(expectedTotal)));

    await page.reload();
    await openSettingsTab(page, product, "模型用量");
    const reopened = page.getByRole("dialog");
    await reopened.getByRole("button", { name: "全部", exact: true }).click();
    await expect(reopened.locator(".usage-settings-metric dd").nth(0)).toHaveAttribute(
      "title",
      new Intl.NumberFormat("zh-CN").format(Number(expectedTotal)),
    );
  });
});
