// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-04 packaged Windows ScienceDiscovery.exe network proxy smoke:
 *   add a credentialed custom proxy targeting a closed loopback port, verify UI redaction,
 *   probe connectivity with redacted failure, verify cold-restart persistence, and clean up.
 * Cases: E2E-M15-04-26.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Open Settings > Network proxies and add a custom_url proxy with synthetic credentials.
 *   3. Verify userinfo is redacted with "已配置凭据", run connectivity test, and assert redacted failure.
 *   4. Restart the app, verify persistence, then delete the test proxy.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None (probes target an owned closed loopback port).
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories.
 */
import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M15-04 packaged Windows proxy smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M15-04-26 packaged client adds credentialed proxy, redacts UI and probe failure, persists, and deletes", async ({ page, installedState }) => {
    const { product } = installedState;
    const probe = createServer();
    await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
    const deadPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((done) => probe.close(() => done()));

    const name = `win-p29-${randomUUID().slice(0, 6)}`;
    const user = `u-${randomUUID().slice(0, 6)}`;
    const pass = `s-${randomUUID().slice(0, 8)}`;
    let serverId = "";
    try {
      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "网络代理");
      await page.getByRole("button", { name: "新增代理", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "新增代理", exact: true });
      await modal.getByLabel("名称", { exact: true }).fill(name);
      await modal.getByLabel("代理地址", { exact: true }).fill(`http://${user}:${pass}@127.0.0.1:${deadPort}`);
      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toBeHidden({ timeout: 15_000 });

      const row = page.locator(".proxy-server-row").filter({ hasText: name });
      await expect(row).toContainText(`http://127.0.0.1:${deadPort}`);
      await expect(row).toContainText("已配置凭据");
      await expect(row).not.toContainText(user);
      await expect(row).not.toContainText(pass);

      const settings = (await product.api("/api/proxy/settings")) as { servers: Array<{ id: string; name: string }> };
      serverId = settings.servers.find((s) => s.name === name)?.id ?? "";
      expect(serverId).toBeTruthy();

      await page.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(row.getByRole("status")).toContainText("连接失败", { timeout: 20_000 });
      await expect(row.getByRole("status")).not.toContainText(user);
      await expect(row.getByRole("status")).not.toContainText(pass);

      await page.reload();
      await openSettingsTab(page, product, "网络代理");
      await expect(page.locator(".proxy-server-row").filter({ hasText: name })).toContainText("已配置凭据");

      await page.getByRole("button", { name: `${name} · 删除`, exact: true }).click();
      await page.locator(".confirm-dialog").getByRole("button", { name: "删除", exact: true }).click();
      await expect(page.locator(".proxy-server-row").filter({ hasText: name })).toHaveCount(0);
      serverId = "";
    } finally {
      if (serverId) await product.api(`/api/proxy/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
    }
  });
});
