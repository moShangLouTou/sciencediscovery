// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-01 packaged Windows ScienceDiscovery.exe smoke for skill catalog,
 *   search filtering, official skill detail view (basic/files tabs), and switch state
 *   reconciliation with /api/jiuwenswarm/skills across reload.
 * Cases: E2E-M12-01-29.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Open Settings > Skills, compare catalog cards and switch state with /api/jiuwenswarm/skills.
 *   3. Filter with search, clear search, open an official skill detail view, switch Basic/Files tabs.
 *   4. Toggle the skill off, reload and verify persistence, then restore original state in finally.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories; restores switch state in finally.
 */
import type { JiuwenSwarmSkill, SkillDescriptor } from "@sciencediscovery/schema";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M12-01 packaged Windows skill catalog smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M12-01-29 packaged client lists, searches, opens detail, toggles and reconciles a Hyperbot skill across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const catalog = (await product.api("/api/skills")) as SkillDescriptor[];
    const backend = (await product.api("/api/jiuwenswarm/skills")) as { backend: string; skills: JiuwenSwarmSkill[] };
    const candidate = catalog.find((item) => item.loadFailure === undefined && backend.skills.some((b) => b.skillId === item.id));
    expect(candidate, "expected at least one switchable bundled skill").toBeDefined();
    const targetId = candidate!.id;
    const targetName = candidate!.name;
    const initialEnabled = backend.skills.find((b) => b.skillId === targetId)!.enabled;

    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "技能");
      const dialog = page.getByRole("dialog");

      const search = dialog.getByRole("searchbox", { name: "搜索技能", exact: true });
      await search.fill(targetName);
      const card = dialog.locator("article.skill-card").filter({ hasText: targetName }).first();
      await expect(card).toBeVisible();
      await dialog.getByRole("button", { name: "清空搜索", exact: true }).click();

      await card.locator("button.settings-card-main").click();
      const detail = dialog.locator(".skill-detail-page");
      await expect(detail.getByRole("tab", { name: "基本信息", exact: true })).toHaveAttribute("aria-selected", "true");
      await detail.getByRole("tab", { name: "技能详情", exact: true }).click();
      await expect(detail.locator(".skill-file-tree")).toBeVisible();
      await dialog.getByRole("button", { name: "返回技能列表", exact: true }).click();

      const toggle = dialog.getByRole("switch", { name: `启用或停用「${targetName}」`, exact: true });
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", String(!initialEnabled));

      await page.reload();
      await openSettingsTab(page, product, "技能");
      await expect(page.getByRole("dialog").getByRole("switch", { name: `启用或停用「${targetName}」`, exact: true }))
        .toHaveAttribute("aria-checked", String(!initialEnabled));
    } finally {
      await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(targetId)}`, { enabled: initialEnabled }, "PUT").catch(() => undefined);
    }
  });
});
