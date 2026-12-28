// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-05 packaged Windows ScienceDiscovery.exe timeout settings smoke:
 *   update execution timeout, toggle approval wait timeout to unlimited, verify
 *   reload persistence, and restore the original settings.
 * Cases: E2E-M15-05-26.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Open Settings > Timeouts (zh-CN), record baseline /api/timeout-settings.
 *   3. Set execution timeout to 12.5s and toggle approval wait timeout to unlimited.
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
import type { SystemTimeoutSettings } from "@sciencediscovery/schema";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

const ENDPOINT = "/api/timeout-settings";

test.describe("M15-05 packaged Windows timeout smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M15-05-26 packaged client updates execution timeout, toggles unlimited, persists across reload, and restores", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = (await product.api(ENDPOINT)) as SystemTimeoutSettings;
    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "超时");
      const dialog = page.getByRole("dialog");

      const execSwitch = dialog.getByRole("switch", { name: "执行超时 · 不限", exact: true });
      if (await execSwitch.isChecked()) {
        await execSwitch.click();
        await expect.poll(async () => ((await product.api(ENDPOINT)) as SystemTimeoutSettings).runnerExecTimeoutMs).toBeGreaterThan(0);
      }
      const execBox = dialog.getByRole("spinbutton", { name: "执行超时", exact: true });
      await execBox.fill("12.5");
      await execBox.press("Enter");
      await expect.poll(async () => ((await product.api(ENDPOINT)) as SystemTimeoutSettings).runnerExecTimeoutMs).toBe(12_500);

      const permSwitch = dialog.getByRole("switch", { name: "授权等待超时 · 不限", exact: true });
      const wasChecked = await permSwitch.isChecked();
      await permSwitch.click();
      const expectedPerm = wasChecked ? 60_000 : 0;
      await expect.poll(async () => ((await product.api(ENDPOINT)) as SystemTimeoutSettings).permissionWaitTimeoutMs).toBe(expectedPerm);

      await page.reload();
      await openSettingsTab(page, product, "超时");
      const reopened = page.getByRole("dialog");
      await expect(reopened.getByRole("spinbutton", { name: "执行超时", exact: true })).toHaveValue("12.5");
      const reopenedPerm = reopened.getByRole("switch", { name: "授权等待超时 · 不限", exact: true });
      if (expectedPerm === 0) {
        await expect(reopenedPerm).toBeChecked();
        await expect(reopened.getByRole("spinbutton", { name: "授权等待超时", exact: true })).toBeDisabled();
      } else {
        await expect(reopenedPerm).not.toBeChecked();
      }
    } finally {
      await product.api(ENDPOINT, before, "PUT").catch(() => undefined);
    }
  });
});
