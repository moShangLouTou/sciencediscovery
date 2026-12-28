// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-03 read-only managed Hyperbot connection state in the packaged Windows daily client.
 * Cases: E2E-M15-03-04.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Query GET /api/hyperbot/connection and open 设置 › Hyperbot 连接 in UI.
 *   3. Assert managed read-only status rendering, zero editable inputs/save buttons, and no leaked secrets.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories.
 */
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M15-03 packaged Windows Hyperbot managed status", { tag: [...P0_TAGS] }, () => {
  test("E2E-M15-03-04 packaged client shows managed read-only Hyperbot connection status", async ({ page, installedState }) => {
    test.fail(true, "Known bug #2955: packaged Windows 0.4.4 Hyperbot client omits managed flag on /api/hyperbot/connection");
    const { product } = installedState;
    const status = await product.api("/api/hyperbot/connection") as {
      enabled: boolean;
      configured: boolean;
      managed?: boolean;
      hasToken: boolean;
      hasGatewayToken: boolean;
      missing: string[];
    };
    expect(status.enabled).toBe(true);
    expect(status.configured).toBe(true);
    expect(status.managed).toBe(true);
    expect(status.missing).toEqual([]);
    expect("token" in status).toBe(false);
    expect("gatewayToken" in status).toBe(false);

    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "Hyperbot 连接");
    try {
      await expect(dialog.getByText("已连接", { exact: true })).toBeVisible();
      await expect(dialog.getByRole("textbox", { name: "服务地址", exact: true })).toHaveCount(0);
      await expect(dialog.getByLabel("应用令牌", { exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "保存", exact: true })).toHaveCount(0);
    } finally {
      await closeSettings(page, dialog);
    }
  });
});
