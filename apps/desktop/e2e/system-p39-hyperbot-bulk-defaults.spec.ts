// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-08 packaged Windows ScienceDiscovery.exe smoke for decoupling
 *   custom MCP enableService and useByDefault switches, verifying reload persistence,
 *   and restoring global defaults and deleting the test server in finally.
 * Cases: E2E-M12-08-27.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Create a disabled custom HTTP MCP pointing at a dead loopback port.
 *   3. Open MCP details modal, turn on Enable service and Use by default separately.
 *   4. Reload page, reopen details, confirm both switches persist independently.
 *   5. Restore global enabledConnectorIds and delete the test MCP server in finally.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Synthetic dead-port loopback HTTP MCP entry only.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated app state and temporary directories; restores settings and deletes test MCP in finally.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M12-08 packaged Windows MCP defaults smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M12-08-27 packaged client persists MCP enableService and useByDefault independently across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const name = `P39Def-${randomUUID().slice(0, 6)}`;
    let serverId: string | undefined;
    const prevSettings = (await product.api("/api/settings")) as { overrides?: Record<string, unknown>; effective?: { enabledConnectorIds?: string[] } };
    const prevOverrides = prevSettings.overrides ?? {};
    const prevIds = prevSettings.effective?.enabledConnectorIds ?? [];

    try {
      const created = await fetch(`${product.origin}/api/mcp/servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          transport: "http",
          url: "http://127.0.0.1:1/mcp",
          enabled: false,
        }),
      });
      expect(created.status).toBe(201);
      serverId = ((await created.json()) as { id: string }).id;

      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "MCP");
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });
      await dialog.locator(".mcp-server-card").filter({ hasText: name }).locator("button.mcp-card-identity").click();
      let details = page.getByRole("dialog", { name: "服务器详情", exact: true });
      const enableSaved = page.waitForResponse(
        (res) => res.url().endsWith(`/api/mcp/servers/${serverId}`) && res.request().method() === "PUT",
      );
      await details.getByRole("switch", { name: `${name} · 启用服务`, exact: true }).click();
      expect((await enableSaved).status()).toBe(200);
      await expect(details.getByRole("switch", { name: `${name} · 启用服务`, exact: true })).toBeChecked();
      await expect(details.locator(".mcp-card-saving")).toHaveCount(0);
      await expect(details.getByText("保存中…", { exact: true })).toHaveCount(0);
      await details.getByRole("switch", { name: "默认使用", exact: true }).click();

      await expect.poll(async () => {
        const s = (await product.api("/api/settings")) as { effective?: { enabledConnectorIds?: string[] } };
        return s.effective?.enabledConnectorIds?.includes(serverId!);
      }).toBe(true);

      await page.reload();
      await openSettingsTab(page, product, "MCP");
      await page.getByRole("dialog", { name: "设置", exact: true }).locator(".mcp-server-card").filter({ hasText: name }).locator("button.mcp-card-identity").click();
      details = page.getByRole("dialog", { name: "服务器详情", exact: true });
      await expect(details.getByRole("switch", { name: `${name} · 启用服务`, exact: true })).toBeChecked();
      await expect(details.getByRole("switch", { name: "默认使用", exact: true })).toBeChecked();
    } finally {
      await fetch(`${product.origin}/api/settings`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...prevOverrides, enabledConnectorIds: prevIds }),
      }).catch(() => undefined);
      if (serverId) {
        await fetch(`${product.origin}/api/mcp/servers/${serverId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${product.token}` },
        }).catch(() => undefined);
      }
    }
  });
});
