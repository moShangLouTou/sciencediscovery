// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-02 packaged Windows ScienceDiscovery.exe smoke for skill create
 *   from scratch, edit SKILL.md, reload persistence, ZIP export endpoint integrity,
 *   and confirmed delete cleanup with bundled Hyperbot backend.
 * Cases: E2E-M12-02-27.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Create a managed skill via UI Add skill > Write from scratch.
 *   3. Edit SKILL.md through UI editor, save, reload and verify updated body persists.
 *   4. Verify GET /api/skills/:id/package returns valid ZIP bytes, then delete via UI confirmation.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories; deletes created skill in finally.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M12-02 packaged Windows skill CRUD smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M12-02-27 packaged client creates, edits, reloads, exports ZIP, and deletes a skill", async ({ page, installedState }) => {
    const { product } = installedState;
    const id = `p34-skill-${randomUUID().slice(0, 6)}`;
    const updatedMarker = `P34_UPDATED_${randomUUID().slice(0, 6)}`;

    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "技能");
      const dialog = page.getByRole("dialog");

      await dialog.getByRole("button", { name: "添加技能", exact: true }).click();
      await dialog.getByRole("menuitem", { name: "从零开始写", exact: true }).click();
      await dialog.getByLabel("名称", { exact: true }).fill(id);
      await dialog.getByLabel("描述", { exact: true }).fill(`Packaged smoke ${id}`);
      await dialog.getByLabel("指令", { exact: true }).fill("Initial packaged body.");
      await dialog.getByRole("button", { name: "创建", exact: true }).click();

      const card = dialog.locator("article.skill-card").filter({ hasText: id });
      await expect(card).toBeVisible();
      await card.getByRole("button", { name: `「${id}」的操作`, exact: true }).click();
      await card.getByRole("menuitem", { name: "编辑", exact: true }).click();
      const editor = dialog.locator(".skill-editor-page");
      await editor.getByRole("textbox", { name: "内容", exact: true }).fill(
        `---\nname: ${id}\ndescription: Packaged smoke ${id}\n---\n\n${updatedMarker}\n`,
      );
      await editor.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog.locator(".skill-detail-page")).toBeVisible();

      await page.reload();
      await openSettingsTab(page, product, "技能");
      const reopened = page.getByRole("dialog");
      const detail = (await product.api(`/api/skills/${encodeURIComponent(id)}`)) as { instructions: string; currentRevision: number };
      expect(detail.currentRevision).toBe(2);
      expect(detail.instructions).toContain(updatedMarker);

      const exp = await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}/package`, {
        headers: { Authorization: `Bearer ${product.token}` },
      });
      expect(exp.status).toBe(200);
      expect(exp.headers.get("content-type")).toBe("application/zip");
      expect(Buffer.from(await exp.arrayBuffer()).subarray(0, 2).toString("ascii")).toBe("PK");

      const delCard = reopened.locator("article.skill-card").filter({ hasText: id });
      await delCard.getByRole("button", { name: `「${id}」的操作`, exact: true }).click();
      await delCard.getByRole("menuitem", { name: "删除", exact: true }).click();
      await page.getByRole("dialog", { name: `删除「${id}」`, exact: true }).getByRole("button", { name: "删除", exact: true }).click();
      await expect(reopened.locator("article.skill-card").filter({ hasText: id })).toHaveCount(0);
    } finally {
      await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${product.token}` },
      }).catch(() => undefined);
    }
  });
});
