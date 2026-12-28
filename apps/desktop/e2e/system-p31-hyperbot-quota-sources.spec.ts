// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-06 packaged Windows ScienceDiscovery.exe smoke for run
 *   quotas and Conda/pip global package sources: update output limit unlimited
 *   toggle and Pip source preset, verify reload persistence, and restore originals.
 * Cases: E2E-M15-06-26.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Record baseline /api/quota-settings and /api/environment-source-settings.
 *   3. Toggle output retain limit unlimited in Settings > Run quotas and set Pip
 *      source to Tsinghua TUNA in Settings > Runtime environments.
 *   4. Reload the page, verify UI and API persistence, then restore original values.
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
import type { EnvironmentSourceSettings, SystemQuotaSettings } from "@sciencediscovery/schema";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

const QUOTA_ENDPOINT = "/api/quota-settings";
const SOURCE_ENDPOINT = "/api/environment-source-settings";

test.describe("M15-06 packaged Windows quota and package sources smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M15-06-26 packaged client toggles quota unlimited, switches Pip source, persists across reload, and restores", async ({ page, installedState }) => {
    const { product } = installedState;
    const beforeQuota = (await product.api(QUOTA_ENDPOINT)) as SystemQuotaSettings;
    const beforeSources = (await product.api(SOURCE_ENDPOINT)) as EnvironmentSourceSettings;
    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "运行配额");
      const dialog = page.getByRole("dialog");

      const outputSwitch = dialog.getByRole("switch", { name: "输出保留上限 · 不限", exact: true });
      const wasUnlimited = await outputSwitch.isChecked();
      await outputSwitch.click();
      const expectedOutput = wasUnlimited ? 1_000_000_000 : 0;
      await expect.poll(async () => ((await product.api(QUOTA_ENDPOINT)) as SystemQuotaSettings).runnerMaxOutputBytes).toBe(expectedOutput);

      await dialog.getByRole("button", { name: "运行环境", exact: true }).click();
      const nextPip = beforeSources.pipSource === "tsinghua" ? "ustc" : "tsinghua";
      const nextPipLabel = nextPip === "tsinghua" ? "清华 TUNA" : "中科大 USTC";
      await dialog.getByRole("button", { name: "Pip 源", exact: true }).click();
      await page.getByRole("option", { name: nextPipLabel, exact: true }).click();
      await expect.poll(async () => ((await product.api(SOURCE_ENDPOINT)) as EnvironmentSourceSettings).pipSource).toBe(nextPip);

      await page.reload();
      await openSettingsTab(page, product, "运行配额");
      const reopened = page.getByRole("dialog");
      const reopenedSwitch = reopened.getByRole("switch", { name: "输出保留上限 · 不限", exact: true });
      if (expectedOutput === 0) {
        await expect(reopenedSwitch).toBeChecked();
      } else {
        await expect(reopenedSwitch).not.toBeChecked();
      }

      await reopened.getByRole("button", { name: "运行环境", exact: true }).click();
      await expect(reopened.getByRole("button", { name: "Pip 源", exact: true })).toContainText(nextPipLabel);
    } finally {
      await product.api(QUOTA_ENDPOINT, beforeQuota, "PUT").catch(() => undefined);
      await product.api(SOURCE_ENDPOINT, beforeSources, "PUT").catch(() => undefined);
    }
  });
});
