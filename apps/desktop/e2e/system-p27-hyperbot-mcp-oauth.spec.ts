// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-09 OAuth MCP authorization, fallback link preservation, encrypted
 *   persistence across cold restart, and bundled Hyperbot tool execution in the packaged
 *   Windows ScienceDiscovery.exe client.
 * Cases: E2E-M12-09-27.
 * Steps:
 *   1. Launch installed ScienceDiscovery.exe via CDP with isolated dataDir and bundled Hyperbot.
 *   2. Register a custom HTTP OAuth MCP pointing at a local loopback OAuth fixture and click
 *      Authorize to verify shell openExternal delegation / fallback link without inline popup.
 *   3. Complete the loopback callback, restart the desktop app, confirm persisted authorized
 *      state and encrypted vault, and verify echo tool discovery.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with bundled Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local loopback stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Owned loopback Streamable HTTP OAuth MCP fixture.
 * OtherExternal: Owned loopback OAuth authorization server.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("M12-09 packaged Windows MCP OAuth smoke", { tag: [...P0_TAGS] }, () => {
  test("E2E-M12-09-27 packaged client keeps OAuth callback fallback and persists authorized MCP across restart", async ({ page, installedState }) => {
    const { product } = installedState;
    const { startOAuthFixture } = await import(pathToFileURL(resolve("test/fixtures/mcp-oauth.mjs")).href);
    const provider = (await startOAuthFixture()) as { origin: string; mcpUrl: string; counts: { pkce: number }; close: () => Promise<void> };
    const name = `P0 OAuth ${randomUUID().slice(0, 6)}`;
    let serverId = "";
    try {
      const server = (await product.api("/api/mcp/servers", {
        name,
        description: name,
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      })) as { id: string };
      serverId = server.id;

      await prepareDesktopPage(page, product);
      await openSettingsTab(page, product, "MCP");
      const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
      await page.locator(".mcp-server-card").filter({ hasText: name }).locator(".mcp-card-identity").click();
      await expect(details.getByRole("heading", { name, exact: true })).toBeVisible();

      const popups: number[] = [];
      page.on("popup", () => popups.push(1));
      await details.getByRole("button", { name: "授权", exact: true }).click();
      const fallback = details.getByRole("link", { name: "打开授权页面", exact: true });
      await expect(fallback).toBeVisible({ timeout: 15_000 });
      const authorizationUrl = await fallback.getAttribute("href");
      expect(authorizationUrl).toBeTruthy();
      expect(popups).toHaveLength(0);
      const consent = new URL(authorizationUrl!);
      consent.pathname = "/approve";
      const approved = await fetch(consent, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
      expect(approved.status).toBe(302);
      const callback = new URL(approved.headers.get("location")!);
      expect((await fetch(`${product.origin}/api/mcp/oauth/callback${callback.search}`)).status).toBe(200);
      expect(provider.counts.pkce).toBe(1);

      const encrypted = await readFile(resolve(product.data, "mcp-oauth.enc"), "utf8");
      expect(encrypted).not.toContain("access_token");

      const restarted = await product.restartApp();
      await prepareDesktopPage(restarted, product);
      await restarted.evaluate(
        ([guideKey, localeKey]) => {
          window.localStorage.setItem(guideKey, "1");
          window.localStorage.setItem(localeKey, "zh-CN");
        },
        [GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY] as const,
      );
      await restarted.reload();
      await expect(restarted.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await openSettingsTab(restarted, product, "MCP");
      const afterDetails = restarted.getByRole("dialog", { name: "服务器详情", exact: true });
      await restarted.locator(".mcp-server-card").filter({ hasText: name }).locator(".mcp-card-identity").click();
      await expect(afterDetails.locator(".mcp-authorization")).toContainText("已授权");
      await afterDetails.getByRole("button", { name: "测试", exact: true }).click();
      await expect(afterDetails.locator(".mcp-detail-tools")).toContainText("echo", { timeout: 15_000 });
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close().catch(() => undefined);
    }
  });
});
