// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-06 packaged Windows ScienceDiscovery.exe smoke for creating a
 *   custom specialist via UI, verifying reload persistence, toggling enabled state,
 *   checking built-in read-only rules, and cleaning up in finally.
 * Cases: E2E-M12-06-30.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Open Settings > Specialists, verify built-in cards have no Delete menu item.
 *   3. Create a custom specialist via UI, reload page to verify persistence.
 *   4. Toggle the custom specialist disabled and enabled, then delete it in finally.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated app state and temporary directories; deletes created specialist in finally.
 */
import { randomUUID } from "node:crypto";
import type { Specialist } from "@sciencediscovery/schema";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M12-06 packaged Windows specialists smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M12-06-30 packaged client creates, persists, toggles, and deletes custom specialist while built-in stays read-only", async ({ page, installedState }) => {
    const { product } = installedState;
    const name = `P37 Spec ${randomUUID().slice(0, 6)}`;
    let specialistId: string | undefined;

    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "专家");
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });

      await dialog.getByRole("tab", { name: /^官方专家/ }).click();
      const firstOfficial = dialog.locator(".specialist-card").first();
      await expect(firstOfficial).toBeVisible();
      await firstOfficial.getByRole("button", { name: /的操作$/ }).click();
      await expect(firstOfficial.getByRole("menuitem", { name: "删除", exact: true })).toHaveCount(0);
      await page.keyboard.press("Escape");

      await dialog.getByRole("tab", { name: /^全部专家/ }).click();
      await dialog.getByRole("button", { name: "新增专家", exact: true }).click();
      const form = page.getByRole("region", { name: "新增专家", exact: true });
      await form.getByLabel("专家名称", { exact: true }).fill(name);
      await form.getByLabel("描述", { exact: true }).fill("打包版专家冒烟测试");
      await form.getByLabel("指令", { exact: true }).fill("校验持久化与启停。");
      await form.getByRole("button", { name: "保存", exact: true }).click();

      await expect(page.getByRole("region", { name: "专家详情", exact: true })).toContainText(name);
      const list = (await product.api("/api/specialists")) as Specialist[];
      specialistId = list.find((s) => s.name === name)?.id;
      expect(specialistId).toBeTruthy();

      await page.reload();
      await openSettingsTab(page, product, "专家");
      const reopened = page.getByRole("dialog", { name: "设置", exact: true });
      const card = reopened.locator(".specialist-card").filter({ hasText: name });
      await expect(card).toBeVisible();

      const toggle = card.getByRole("switch", { name: `${name} · 已启用`, exact: true });
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      await toggle.click();
      await expect(toggle).toBeChecked();

      await card.getByRole("button", { name: `「${name}」的操作`, exact: true }).click();
      await card.getByRole("menuitem", { name: "删除", exact: true }).click();
      await page.getByRole("dialog", { name: `删除专家「${name}」？`, exact: true }).getByRole("button", { name: "删除", exact: true }).click();
      await expect(reopened.locator(".specialist-card").filter({ hasText: name })).toHaveCount(0);
      specialistId = undefined;
    } finally {
      if (specialistId) {
        await fetch(`${product.origin}/api/specialists/${specialistId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${product.token}` },
        }).catch(() => undefined);
      }
    }
  });
});
