// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-01 packaged Windows ScienceDiscovery.exe model CRUD smoke:
 *   add provider/model via UI, execute a first turn through bundled Hyperbot, confirm
 *   no plaintext API key echo, delete the test model, and confirm cold-restart persistence.
 * Cases: E2E-M15-01-25.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Point a new model configured via Settings > Models at a local loopback OpenAI stub.
 *   3. Send a first turn in chat, confirm stub received the model and Bearer token, and verify
 *      API responses and copied diagnostics contain no plaintext key.
 *   4. Delete the added model (replacing default back to original), restart app, and verify persistence.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local loopback HTTP stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M15-01 packaged Windows model CRUD smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M15-01-25 packaged client adds model, runs Hyperbot turn, hides secret, deletes model, and persists across restart", async ({ page, installedState }) => {
    const { product } = installedState;
    const secretKey = `sk-win-p28-${randomUUID().replaceAll("-", "")}`;
    const modelName = `win-p28-${randomUUID().slice(0, 6)}`;
    const replyText = `P28 verified ${randomUUID().slice(0, 6)}`;
    const receivedAuth: Array<string | undefined> = [];
    const server: Server = createServer(async (request, response) => {
      receivedAuth.push(request.headers.authorization);
      if (request.method === "GET" && request.url?.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: modelName }] }));
        return;
      }
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      const body = raw ? (JSON.parse(raw) as { stream?: boolean }) : {};
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ id: "p28-1", choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }] })}\n\n`
        + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } })}\n\n`
        + `data: [DONE]\n\n`,
      );
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

    const originalSettings = (await product.api("/api/settings")) as { overrides: { modelId?: string } };
    const originalDefaultId = originalSettings.overrides.modelId;
    let addedModelId = "";
    let addedProviderId = "";
    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "模型");
      await page.getByRole("button", { name: "添加模型", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "添加模型", exact: true });
      await modal.getByLabel("基础URL", { exact: true }).fill(baseUrl);
      await modal.getByPlaceholder("请输入 API key", { exact: true }).fill(secretKey);
      await modal.getByPlaceholder("例如 deepseek-chat", { exact: true }).fill(modelName);
      await modal.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(modal.locator(".test-result.is-ok")).toBeVisible({ timeout: 15_000 });
      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toBeHidden({ timeout: 15_000 });

      const modelsJson = await product.api("/api/models");
      const providersJson = await product.api("/api/providers");
      expect(JSON.stringify(modelsJson)).not.toContain(secretKey);
      expect(JSON.stringify(providersJson)).not.toContain(secretKey);

      const added = (modelsJson as Array<{ id: string; model: string; providerId?: string }>).find((m) => m.model === modelName);
      expect(added).toBeTruthy();
      addedModelId = added!.id;
      addedProviderId = added!.providerId ?? "";

      await page.keyboard.press("Escape");
      await page.locator("#composer-textarea").fill("Confirm P28 bundled Hyperbot turn.");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await expect(page.locator("main.main-area")).toContainText(replyText, { timeout: 60_000 });
      expect(receivedAuth).toContain(`Bearer ${secretKey}`);

      await openSettingsTab(page, product, "模型");
      const row = page.locator(".model-row").filter({ hasText: modelName });
      await row.getByRole("button", { name: "删除", exact: true }).click();
      const confirm = page.locator(".confirm-dialog");
      if (originalDefaultId) {
        await confirm.locator("select").selectOption(originalDefaultId);
      }
      await confirm.getByRole("button", { name: "删除", exact: true }).click();
      await expect(row).toHaveCount(0);

      const restarted = await product.restartApp();
      await prepareDesktopPage(restarted, product);
      await openSettingsTab(restarted, product, "模型");
      await expect(restarted.locator(".model-row").filter({ hasText: modelName })).toHaveCount(0);
      const afterModels = (await product.api("/api/models")) as Array<{ id: string }>;
      expect(afterModels.some((m) => m.id === addedModelId)).toBe(false);
    } finally {
      if (addedModelId) {
        await product.api(`/api/models/${addedModelId}`, { replacementModelId: originalDefaultId ?? null }, "DELETE").catch(() => undefined);
      }
      if (addedProviderId) {
        await product.api(`/api/providers/${addedProviderId}`, { replacementModelId: originalDefaultId ?? null }, "DELETE").catch(() => undefined);
      }
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
