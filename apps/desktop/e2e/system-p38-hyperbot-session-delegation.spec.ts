// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-07 packaged Windows ScienceDiscovery.exe smoke for binding a
 *   custom specialist to a session via Session settings > Experts, persisting across
 *   reload, disabling the specialist, unbinding via None, and cleaning up in finally.
 * Cases: E2E-M12-07-28.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Seed a custom specialist and project session via API.
 *   3. Open Session settings > Experts, bind the specialist, and reload to verify persistence.
 *   4. Disable the specialist via API, verify it is disabled in the flyout, and unbind via None.
 *   5. Delete the project and specialist in finally.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated app state and temporary directories; deletes created project and specialist in finally.
 */
import { randomUUID } from "node:crypto";
import type { Session, Specialist } from "@sciencediscovery/schema";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M12-07 packaged Windows session specialist binding smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M12-07-28 packaged client binds specialist, persists across reload, and unbinds after disable", async ({ page, installedState }) => {
    const { product } = installedState;
    const label = `P38Bind-${randomUUID().slice(0, 6)}`;
    let specialistId: string | undefined;
    let projectId: string | undefined;

    try {
      const specRes = await fetch(`${product.origin}/api/specialists`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: label,
          description: "打包版会话绑定冒烟",
          instructions: "仅验证会话绑定与解绑持久化。",
        }),
      });
      expect(specRes.status).toBe(201);
      specialistId = ((await specRes.json()) as Specialist).id;

      const projRes = await fetch(`${product.origin}/api/projects`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: label }),
      });
      expect(projRes.status).toBe(201);
      const proj = (await projRes.json()) as { id?: string; project?: { id: string }; firstSession: { id: string } };
      projectId = proj.project?.id ?? proj.id!;
      const sessionId = proj.firstSession.id;

      await fetch(`${product.origin}/api/sessions/${sessionId}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: label }),
      });

      await prepareDesktopPage(page, product);
      const row = page.locator(".side-session").filter({ hasText: label }).first();
      if (!(await row.isVisible().catch(() => false))) {
        await page.reload();
        await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      }
      await expect(row).toBeVisible({ timeout: 30_000 });
      await row.click();
      await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", sessionId);

      const openExperts = async () => {
        await page.getByRole("button", { name: "会话设置", exact: true }).click();
        await page.locator(".session-menu-panel").getByRole("button", { name: /^专家/u }).click();
        const flyout = page.locator(".session-menu-flyout.is-experts");
        await expect(flyout).toBeVisible();
        await expect(flyout.getByText("正在读取专家…", { exact: true })).toHaveCount(0);
        return flyout;
      };

      let flyout = await openExperts();
      await flyout.locator(".expert-row").filter({ hasText: label }).click();
      await expect.poll(async () => ((await product.api(`/api/sessions/${sessionId}`)) as Session).specialistId).toBe(specialistId);

      await page.reload();
      await page.locator(".side-session").filter({ hasText: label }).first().click();
      flyout = await openExperts();
      await expect(flyout.locator(".expert-row").filter({ hasText: label })).toHaveAttribute("aria-current", "true");
      await page.keyboard.press("Escape");

      const offRes = await fetch(`${product.origin}/api/specialists/${specialistId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(offRes.status).toBe(200);

      flyout = await openExperts();
      const disabledRow = flyout.locator(".expert-row").filter({ hasText: label });
      await expect(disabledRow).toContainText("已停用");
      await expect(disabledRow).toBeDisabled();
      await flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true }).click();
      await expect.poll(async () => ((await product.api(`/api/sessions/${sessionId}`)) as Session).specialistId ?? null).toBeNull();
    } finally {
      if (projectId) {
        await fetch(`${product.origin}/api/projects/${projectId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ confirmationId: projectId }),
        }).catch(() => undefined);
      }
      if (specialistId) {
        await fetch(`${product.origin}/api/specialists/${specialistId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${product.token}` },
        }).catch(() => undefined);
      }
    }
  });
});
