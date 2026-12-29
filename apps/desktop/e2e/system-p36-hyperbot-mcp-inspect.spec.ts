// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-05 packaged Windows ScienceDiscovery.exe smoke for viewing
 *   built-in MCP details, testing an unreachable custom loopback MCP endpoint
 *   (error badge & disabled Try it while off), and cleanup with bundled Hyperbot backend.
 * Cases: E2E-M12-05-27.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Open Settings > MCP, inspect Official MCP read-only details.
 *   3. Create a disabled custom HTTP MCP pointing at loopback dead port, click Test,
 *      verify Connection failed state and disabled Try it while switched off.
 *   4. Delete the created server in finally.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Loopback unreachable placeholder URL only.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories; deletes created server in finally.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M12-05 packaged Windows MCP test & catalog smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M12-05-27 packaged client inspects built-in details, tests failing custom MCP, and checks disabled Try it", async ({ page, installedState }) => {
    const { product } = installedState;
    const name = `P36 Probe ${randomUUID().slice(0, 6)}`;
    let serverId: string | undefined;

    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "MCP");
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });

      await dialog.getByRole("tab", { name: /^官方MCP/ }).click();
      const firstOfficial = dialog.locator(".mcp-server-card").first();
      await expect(firstOfficial).toBeVisible();
      await expect(firstOfficial.locator(".mcp-kind")).toHaveText("内置");

      const created = (await product.api("/api/mcp/servers", {
        name, transport: "http", url: "http://127.0.0.1:1/p36-dead", enabled: false, timeoutSeconds: 3,
      })) as { id: string };
      serverId = created.id;

      await page.reload();
      await openSettingsTab(page, product, "MCP");
      const reopened = page.getByRole("dialog", { name: "设置", exact: true });
      const card = reopened.locator(".mcp-server-card").filter({ hasText: name });
      await expect(card).toBeVisible();

      await card.getByRole("button", { name: "测试", exact: true }).click();
      await expect(card).toContainText("已停用");
      await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
      await expect(card.getByRole("menuitem", { name: "去试试", exact: true })).toBeDisabled();
      await page.keyboard.press("Escape");

      await card.getByRole("button", { name: `查看${name}详情`, exact: true }).click();
      const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
      await expect(details.getByRole("alert")).toBeVisible();
    } finally {
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.keyboard.press("Escape").catch(() => undefined);
      if (serverId) {
        await fetch(`${product.origin}/api/mcp/servers/${serverId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${product.token}` },
        }).catch(() => undefined);
      }
    }
  });
});
