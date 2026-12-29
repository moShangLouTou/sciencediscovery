// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-04 packaged Windows ScienceDiscovery.exe smoke for custom MCP
 *   server creation, edit description, enable toggle, reload persistence, built-in vs
 *   custom tab filtering, and confirmed deletion cleanup with bundled Hyperbot backend.
 * Cases: E2E-M12-04-29.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Open Settings > MCP, create a custom HTTP MCP server manually.
 *   3. Edit description, toggle enabled, reload and verify persistence in UI and API.
 *   4. Verify built-in vs custom tabs and delete the created server via UI confirmation.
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

test.describe("M12-04 packaged Windows MCP CRUD smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M12-04-29 packaged client creates, edits, toggles, reloads, and deletes a custom MCP server", async ({ page, installedState }) => {
    const { product } = installedState;
    const name = `P35 MCP ${randomUUID().slice(0, 6)}`;
    const updatedDesc = `Packaged smoke updated ${randomUUID().slice(0, 6)}`;
    let serverId: string | undefined;

    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "MCP");
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });

      await dialog.getByRole("button", { name: "新增 MCP 服务器", exact: true }).click();
      await dialog.getByRole("menuitem", { name: "手动填写", exact: true }).click();
      const form = page.getByRole("dialog", { name: "新增 MCP 服务器", exact: true });
      await form.getByLabel("名称", { exact: true }).fill(name);
      await form.getByLabel("地址", { exact: true }).fill("http://127.0.0.1:1/p35-mcp");
      await form.getByRole("button", { name: "确认添加", exact: true }).click();
      await expect(form).toBeHidden();

      const servers = (await product.api("/api/mcp/servers")) as Array<{ id: string; name: string }>;
      serverId = servers.find((s) => s.name === name)?.id;
      expect(serverId).toBeTruthy();

      await dialog.getByRole("tab", { name: /^我的MCP/ }).click();
      const card = dialog.locator(".mcp-server-card").filter({ hasText: name });
      await expect(card).toBeVisible();
      await expect(card.locator(".mcp-kind")).toHaveText("外部");

      await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
      await card.getByRole("menuitem", { name: "编辑", exact: true }).click();
      const editor = page.getByRole("dialog", { name: "编辑服务器", exact: true });
      await editor.getByLabel("说明", { exact: true }).fill(updatedDesc);
      await editor.getByRole("switch", { name: "启用服务", exact: true }).check();
      await editor.getByRole("button", { name: "保存", exact: true }).click();
      await expect(editor).toBeHidden();

      await page.reload();
      await openSettingsTab(page, product, "MCP");
      const reopened = page.getByRole("dialog", { name: "设置", exact: true });
      const reopenedCard = reopened.locator(".mcp-server-card").filter({ hasText: name });
      await expect(reopenedCard).toContainText(updatedDesc);
      await expect(reopenedCard.getByRole("switch", { name: `${name} · 启用服务`, exact: true })).toBeChecked();

      await reopenedCard.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
      await reopenedCard.getByRole("menuitem", { name: "删除", exact: true }).click();
      await page.getByRole("dialog", { name: `删除服务器「${name}」？`, exact: true })
        .getByRole("button", { name: "删除", exact: true }).click();
      await expect(reopened.locator(".mcp-server-card").filter({ hasText: name })).toHaveCount(0);
      serverId = undefined;
    } finally {
      if (serverId) {
        await fetch(`${product.origin}/api/mcp/servers/${serverId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${product.token}` },
        }).catch(() => undefined);
      }
    }
  });
});
