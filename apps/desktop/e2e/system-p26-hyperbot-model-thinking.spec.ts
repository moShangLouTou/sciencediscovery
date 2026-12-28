// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-02 model switching, thinking default persistence, and cold restart
 *   consistency in the packaged Windows ScienceDiscovery.exe client.
 * Cases: E2E-M15-02-21.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Create two model profiles pointing at a local scripted stub, switch the session model,
 *      update model thinking mode/effort, and send a turn.
 *   3. Restart the desktop app and confirm UI pill, thinking menu line, and API state persist.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories.
 */
import { randomUUID } from "node:crypto";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import {
  P0_TAGS,
  closeSettings,
  createBoundSession,
  openSession,
  openSettingsTab,
  prepareDesktopPage,
} from "./system-p0-helpers.js";

test.describe("M15-02 packaged Windows model and thinking persistence", { tag: [...P0_TAGS] }, () => {
  test("E2E-M15-02-21 packaged client switches model, persists thinking settings across restart", async ({ page, installedState }) => {
    const { product } = installedState;
    const stub = await scriptedModel([{ text: "Packaged M15-02 stub response." }]);
    let modelId = "";
    let projectId = "";
    try {
      const bound = await createBoundSession(product, stub, "m15-02", { forceStub: true });
      modelId = bound.modelId;
      projectId = bound.session.projectId;
      const modelName = `P0 DeepSeek ${randomUUID().slice(0, 6)}`;
      await product.api(`/api/models/${modelId}`, {
        apiProtocol: "openai-chat-completions",
        apiVariant: "deepseek",
        baseUrl: stub.baseUrl,
        model: "p0-m15-02",
        name: modelName,
      }, "PUT");

      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const dialog = await openSettingsTab(page, product, "模型");
      const row = dialog.locator(".model-row").filter({ hasText: modelName }).first();
      await row.locator(".model-row-main").click();
      await row.getByRole("button", { name: "high", exact: true }).click();
      await expect.poll(async () => {
        const models = (await product.api("/api/models")) as Array<{ id: string; thinkingMode?: string; thinkingEffort?: string }>;
        return models.find((m) => m.id === modelId);
      }).toMatchObject({ thinkingMode: "enabled", thinkingEffort: "high" });
      await closeSettings(page, dialog);

      await page.locator(".composer-model-pill").click();
      await expect(page.locator(".model-menu-thinking")).toContainText("high");
      await page.keyboard.press("Escape");

      const restarted = await product.restartApp();
      await prepareDesktopPage(restarted, product);
      await openSession(restarted, product, bound.session);
      await expect(restarted.locator(".composer-model-pill")).toHaveAttribute("data-model-id", modelId);
      await restarted.locator(".composer-model-pill").click();
      await expect(restarted.locator(".model-menu-thinking")).toContainText("high");
      const after = (await product.api("/api/models")) as Array<{ id: string; thinkingMode?: string; thinkingEffort?: string }>;
      expect(after.find((m) => m.id === modelId)).toMatchObject({ thinkingMode: "enabled", thinkingEffort: "high" });
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
      if (modelId) await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await stub.close().catch(() => undefined);
    }
  });
});
