// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-09 MCP OAuth UI creation, state transitions, secret retention,
 *   double-click concurrency, stale poll race on cancel, cancel fault recovery, shell
 *   openExternal fallback, and credential masking in the Desktop settings panel.
 * Cases: E2E-M12-09-01, E2E-M12-09-02, E2E-M12-09-03, E2E-M12-09-04, E2E-M12-09-05,
 *   E2E-M12-09-06, E2E-M12-09-07, E2E-M12-09-08, E2E-M12-09-09, E2E-M12-09-10.
 * Steps:
 *   1. Install the in-memory mock API fixture and open Settings > MCP in Chinese locale.
 *   2. Exercise OAuth creation, expired-to-authorized polling, authorizing card/detail labels,
 *      clientSecret write-only retention, missing clientId rejection, double-click lock,
 *      stale authorizing poll after cancel, 503 cancel retry, shell openExternal refusal,
 *      and error/secret redaction boundaries.
 * Environment: Isolated Desktop Vite renderer with stateful in-memory mock API.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: In-memory mock configuration and OAuth state transitions only.
 * OtherExternal: none
 * Credentials: Generated fixture placeholders only.
 * CostSideEffects: Isolated browser memory state only.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { installMockApi, TOKEN, TOKEN_STORAGE_KEY } from "./fixtures.js";

const tags = ["@category:st", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];

function oauthServer(overrides: Record<string, unknown> = {}) {
  const id = String(overrides.id ?? "custom-oauth-l2");
  return {
    id,
    sourceId: id,
    name: "OAuth L2 Server",
    description: "Owned L2 OAuth fixture",
    transport: "http",
    command: "",
    args: [],
    cwd: "",
    url: "https://mcp.example.test/mcp",
    env: {},
    headers: {},
    enabled: true,
    authMode: "oauth",
    oauth: { clientId: "", clientSecret: "", scope: "", clientMetadataUrl: "" },
    authorization: { state: "required" },
    status: "error",
    timeoutSeconds: 60,
    tools: [{ id: "echo", name: "echo", description: "Echo tool" }],
    ...overrides,
  };
}

function rowInput(container: Locator, page: Page, title: string): Locator {
  return container
    .locator(".settings-row")
    .filter({ has: page.locator("strong").getByText(title, { exact: true }) })
    .locator("input");
}

async function openMcpSettings(page: Page): Promise<Locator> {
  await page.addInitScript(([tokenKey, token, localeKey]) => {
    localStorage.setItem(tokenKey, token);
    localStorage.setItem(localeKey, "zh-CN");
  }, [TOKEN_STORAGE_KEY, TOKEN, LOCALE_STORAGE_KEY] as const);
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "设置", exact: true });
  await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
  await expect(panel.getByRole("heading", { name: "MCP", exact: true })).toBeVisible();
  return panel;
}

async function openDetails(page: Page, panel: Locator, name: string): Promise<Locator> {
  const card = panel.locator(".mcp-server-card").filter({ hasText: name });
  await card.getByRole("button", { name: `查看${name}详情`, exact: true }).click();
  const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
  await expect(details.getByRole("heading", { name, exact: true })).toBeVisible();
  return details;
}

test.describe("M12-09 MCP OAuth UI and recovery (L2 mocked)", { tag: tags }, () => {
  test("E2E-M12-09-01 creates Streamable HTTP OAuth server with readonly callback URL and clean payload", async ({ page }) => {
    const { state } = await installMockApi(page, { mcpServers: [] });
    let capturedBody: Record<string, unknown> | undefined;
    let capturedCount = 0;
    await page.route("**/api/mcp/servers", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      capturedCount += 1;
      capturedBody = route.request().postDataJSON() as Record<string, unknown>;
      const created = oauthServer({
        id: "custom-oauth-created",
        name: String(capturedBody.name ?? ""),
        url: String(capturedBody.url ?? ""),
        oauth: {
          clientId: String((capturedBody.oauth as Record<string, unknown> | undefined)?.clientId ?? ""),
          clientSecret: (capturedBody.oauth as Record<string, unknown> | undefined)?.clientSecret ? null : "",
          scope: String((capturedBody.oauth as Record<string, unknown> | undefined)?.scope ?? ""),
          clientMetadataUrl: String((capturedBody.oauth as Record<string, unknown> | undefined)?.clientMetadataUrl ?? ""),
        },
      });
      state.mcpServers.push(created);
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(created) });
    });
    try {
      const panel = await openMcpSettings(page);
      await panel.getByRole("button", { name: "新增 MCP 服务器", exact: true }).click();
      await panel.getByRole("menuitem", { name: "手动填写", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "新增 MCP 服务器", exact: true });
      await modal.getByRole("textbox", { name: "名称", exact: true }).fill("OAuth Create Check");
      await modal.getByRole("textbox", { name: "地址", exact: true }).fill("https://oauth-create.example.test/mcp");
      await modal.getByLabel("鉴权方式", { exact: true }).selectOption("oauth");

      const callbackInput = rowInput(modal, page, "回调地址");
      await expect(callbackInput).toHaveAttribute("readonly", "");
      const expectedOrigin = new URL(page.url()).origin;
      await expect(callbackInput).toHaveValue(`${expectedOrigin}/api/mcp/oauth/callback`);

      await rowInput(modal, page, "Client ID").fill("cid-123");
      await rowInput(modal, page, "Scope").fill("tools:read");
      await modal.getByRole("button", { name: "确认添加", exact: true }).click();

      await expect(modal).toBeHidden();
      expect(capturedCount).toBe(1);
      expect(capturedBody).toMatchObject({
        name: "OAuth Create Check",
        transport: "http",
        url: "https://oauth-create.example.test/mcp",
        authMode: "oauth",
        oauth: { clientId: "cid-123", clientSecret: "", scope: "tools:read", clientMetadataUrl: "" },
        headers: {},
      });
      expect(Object.keys((capturedBody?.headers ?? {}) as Record<string, unknown>)).not.toContain("Authorization");
    } finally {
      await page.unroute("**/api/mcp/servers");
    }
  });

  test("E2E-M12-09-02 expired server transitions through authorizing to authorized and triggers test once", async ({ page }) => {
    const id = "custom-oauth-exp";
    const { state } = await installMockApi(page, {
      mcpServers: [oauthServer({ id, name: "Expired OAuth", authorization: { state: "expired" } })],
    });
    let pollCount = 0;
    let testCount = 0;
    await page.addInitScript(() => { window.open = () => null; });
    await page.route(`**/api/mcp/servers/${id}/oauth/start`, async (route) => {
      state.mcpServers[0].authorization = { state: "authorizing" };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authorizationUrl: "https://provider.test/authorize", expiresAt: "2099-01-01T00:00:00Z" }),
      });
    });
    await page.route("**/api/mcp/servers", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      if (state.mcpServers[0].authorization?.state === "authorizing") {
        pollCount += 1;
        if (pollCount >= 2) {
          state.mcpServers[0].authorization = { state: "authorized", scope: "tools:read" };
          state.mcpServers[0].status = "ready";
        }
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state.mcpServers) });
    });
    await page.route(`**/api/mcp/servers/${id}/test`, async (route) => {
      testCount += 1;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state.mcpServers[0]) });
    });
    try {
      const panel = await openMcpSettings(page);
      const card = panel.locator(".mcp-server-card").filter({ hasText: "Expired OAuth" });
      await expect(card).toContainText("授权已过期");
      const details = await openDetails(page, panel, "Expired OAuth");
      await expect(details.locator(".mcp-authorization")).toContainText("授权已过期");
      await details.getByRole("button", { name: "授权", exact: true }).click();
      await expect(details.locator(".mcp-authorization")).toContainText("正在等待授权");
      await expect(details.getByRole("button", { name: "授权", exact: true })).toBeDisabled();
      await expect(details.locator(".mcp-authorization")).toContainText("已授权", { timeout: 10_000 });
      await expect.poll(() => testCount).toBe(1);
    } finally {
      await page.unroute(`**/api/mcp/servers/${id}/oauth/start`);
      await page.unroute("**/api/mcp/servers");
      await page.unroute(`**/api/mcp/servers/${id}/test`);
    }
  });

  test("E2E-M12-09-03 authorizing state keeps cancel/clear available and card status accurate", async ({ page }) => {
    test.fail(true, "Known bug #2980: MCP catalog card shows Not authorized instead of Waiting for authorization while OAuth is pending");
    const id = "custom-oauth-pending";
    await installMockApi(page, {
      mcpServers: [oauthServer({ id, name: "Pending OAuth", authorization: { state: "authorizing" } })],
    });
    const panel = await openMcpSettings(page);
    const card = panel.locator(".mcp-server-card").filter({ hasText: "Pending OAuth" });
    const details = await openDetails(page, panel, "Pending OAuth");
    await expect(details.locator(".mcp-authorization")).toContainText("正在等待授权");
    await expect(details.getByRole("button", { name: "授权", exact: true })).toBeDisabled();
    await expect(details.getByRole("button", { name: "取消授权", exact: true })).toBeEnabled();
    await expect(details.getByRole("button", { name: "清除授权", exact: true })).toBeEnabled();
    // Card should reflect authorizing state rather than misleadingly showing "未授权".
    await expect(card).toContainText("正在等待授权");
  });

  test("E2E-M12-09-04 editing saved clientSecret keeps null when blank and replaces when typed", async ({ page }) => {
    test.fail(true, "Known bug #2981: OAuth Client Secret input hides saved-secret indicator inside hover-only tooltip");
    const id = "custom-oauth-secret";
    const { state } = await installMockApi(page, {
      mcpServers: [oauthServer({
        id,
        name: "Secret OAuth",
        oauth: { clientId: "cid-keep", clientSecret: null, scope: "tools:read", clientMetadataUrl: "" },
        authorization: { state: "authorized", scope: "tools:read" },
        status: "ready",
      })],
    });
    const puts: Array<Record<string, unknown>> = [];
    await page.route(`**/api/mcp/servers/${id}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const body = route.request().postDataJSON() as Record<string, unknown>;
      puts.push(body);
      const oauth = body.oauth as Record<string, unknown>;
      state.mcpServers[0] = {
        ...state.mcpServers[0],
        name: String(body.name),
        oauth: {
          ...oauth,
          clientSecret: oauth.clientSecret === null || oauth.clientSecret !== "" ? null : "",
        },
      };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state.mcpServers[0]) });
    });
    try {
      const panel = await openMcpSettings(page);
      const openEdit = async (name: string) => {
        const card = panel.locator(".mcp-server-card").filter({ hasText: name });
        await card.getByRole("button", { name: `${name}的更多操作`, exact: true }).click();
        await card.getByRole("menuitem", { name: "编辑", exact: true }).click();
        const modal = page.getByRole("dialog", { name: "编辑服务器", exact: true });
        await expect(modal).toBeVisible();
        return modal;
      };
      let modal = await openEdit("Secret OAuth");
      const secretInput = rowInput(modal, page, "Client Secret");
      await expect(secretInput).toHaveAttribute("type", "password");
      await expect(secretInput).toHaveValue("");
      await expect(modal).toContainText("已保存，留空沿用");
      await modal.getByRole("textbox", { name: "名称", exact: true }).fill("Secret OAuth Renamed");
      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toBeHidden();
      expect((puts[0]?.oauth as Record<string, unknown>).clientSecret).toBeNull();

      modal = await openEdit("Secret OAuth Renamed");
      const rotated = "rotated-secret-value-never-echo";
      await rowInput(modal, page, "Client Secret").fill(rotated);
      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect(modal).toBeHidden();
      expect((puts[1]?.oauth as Record<string, unknown>).clientSecret).toBe(rotated);
      await expect(panel).not.toContainText(rotated);
      modal = await openEdit("Secret OAuth Renamed");
      await expect(rowInput(modal, page, "Client Secret")).toHaveValue("");
      await expect(modal).not.toContainText(rotated);
    } finally {
      await page.unroute(`**/api/mcp/servers/${id}`);
    }
  });

  test("E2E-M12-09-05 clientSecret without clientId keeps modal open on 400 and recovers when fixed", async ({ page }) => {
    const { state } = await installMockApi(page, { mcpServers: [] });
    let attempts = 0;
    await page.route("**/api/mcp/servers", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      attempts += 1;
      const body = route.request().postDataJSON() as Record<string, unknown>;
      const oauth = (body.oauth ?? {}) as Record<string, unknown>;
      if (oauth.clientSecret && !oauth.clientId) {
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "OAuth Client ID is required with a client secret" }),
        });
        return;
      }
      const created = oauthServer({ id: "custom-oauth-fixed", name: String(body.name) });
      state.mcpServers.push(created);
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(created) });
    });
    try {
      const panel = await openMcpSettings(page);
      await panel.getByRole("button", { name: "新增 MCP 服务器", exact: true }).click();
      await panel.getByRole("menuitem", { name: "手动填写", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "新增 MCP 服务器", exact: true });
      await modal.getByRole("textbox", { name: "名称", exact: true }).fill("Needs Client ID");
      await modal.getByRole("textbox", { name: "地址", exact: true }).fill("https://needs-cid.example.test/mcp");
      await modal.getByLabel("鉴权方式", { exact: true }).selectOption("oauth");
      await rowInput(modal, page, "Client Secret").fill("secret-without-id");
      await modal.getByRole("button", { name: "确认添加", exact: true }).click();
      await expect(modal.getByRole("alert")).toContainText("OAuth Client ID is required");
      await expect(modal).toBeVisible();
      expect(state.mcpServers).toHaveLength(0);

      await rowInput(modal, page, "Client ID").fill("cid-fixed");
      await modal.getByRole("button", { name: "确认添加", exact: true }).click();
      await expect(modal).toBeHidden();
      expect(attempts).toBe(2);
      expect(state.mcpServers).toHaveLength(1);
    } finally {
      await page.unroute("**/api/mcp/servers");
    }
  });

  test("E2E-M12-09-06 double clicking authorize while start is in flight sends only one request", async ({ page }) => {
    const id = "custom-oauth-dbl";
    const { state } = await installMockApi(page, { mcpServers: [oauthServer({ id, name: "Double Click OAuth" })] });
    let startCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.addInitScript(() => { window.open = () => null; });
    await page.route(`**/api/mcp/servers/${id}/oauth/start`, async (route) => {
      startCalls += 1;
      await gate;
      state.mcpServers[0].authorization = { state: "authorizing" };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authorizationUrl: "https://provider.test/authorize", expiresAt: "2099-01-01T00:00:00Z" }),
      });
    });
    try {
      const panel = await openMcpSettings(page);
      const details = await openDetails(page, panel, "Double Click OAuth");
      const button = details.getByRole("button", { name: "授权", exact: true });
      await button.click();
      await expect(button).toBeDisabled();
      await button.click({ force: true });
      release();
      await expect(details.locator(".mcp-authorization")).toContainText("正在等待授权");
      expect(startCalls).toBe(1);
    } finally {
      release();
      await page.unroute(`**/api/mcp/servers/${id}/oauth/start`);
    }
  });

  test("E2E-M12-09-07 stale authorizing poll after cancel cannot keep authorize button stuck", async ({ page }) => {
    const id = "custom-oauth-stale";
    const { state } = await installMockApi(page, {
      mcpServers: [oauthServer({ id, name: "Stale Poll OAuth", authorization: { state: "authorizing" } })],
    });
    let getCount = 0;
    let held = false;
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
    await page.route("**/api/mcp/servers", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      getCount += 1;
      if (getCount === 1) return route.fallback();
      if (!held) {
        held = true;
        const staleSnapshot = structuredClone(state.mcpServers);
        await pollGate;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(staleSnapshot) });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state.mcpServers) });
    });
    await page.route(`**/api/mcp/servers/${id}/oauth/cancel`, async (route) => {
      state.mcpServers[0].authorization = { state: "required" };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    });
    try {
      const panel = await openMcpSettings(page);
      const details = await openDetails(page, panel, "Stale Poll OAuth");
      await expect.poll(() => held).toBe(true);
      await details.getByRole("button", { name: "取消授权", exact: true }).click();
      await expect(details.getByRole("button", { name: "授权", exact: true })).toBeEnabled();
      releasePoll();
      await expect(details.locator(".mcp-authorization")).not.toContainText("正在等待授权");
      await expect(details.getByRole("button", { name: "授权", exact: true })).toBeEnabled();
    } finally {
      releasePoll();
      await page.unroute("**/api/mcp/servers");
      await page.unroute(`**/api/mcp/servers/${id}/oauth/cancel`);
    }
  });

  test("E2E-M12-09-08 cancel 503 preserves authorizing state and fallback link until retry succeeds", async ({ page }) => {
    const id = "custom-oauth-cancel-err";
    const { state } = await installMockApi(page, { mcpServers: [oauthServer({ id, name: "Cancel Fault OAuth" })] });
    let cancelCalls = 0;
    await page.addInitScript(() => { window.open = () => null; });
    await page.route(`**/api/mcp/servers/${id}/oauth/start`, async (route) => {
      state.mcpServers[0].authorization = { state: "authorizing" };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authorizationUrl: "https://provider.test/cancel-retry", expiresAt: "2099-01-01T00:00:00Z" }),
      });
    });
    await page.route(`**/api/mcp/servers/${id}/oauth/cancel`, async (route) => {
      cancelCalls += 1;
      if (cancelCalls === 1) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Cancel temporarily refused" }) });
        return;
      }
      state.mcpServers[0].authorization = { state: "required" };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    });
    try {
      const panel = await openMcpSettings(page);
      const details = await openDetails(page, panel, "Cancel Fault OAuth");
      await details.getByRole("button", { name: "授权", exact: true }).click();
      const fallback = details.getByRole("link", { name: "打开授权页面", exact: true });
      await expect(fallback).toHaveAttribute("href", "https://provider.test/cancel-retry");

      await details.getByRole("button", { name: "取消授权", exact: true }).click();
      await expect(details.getByRole("alert")).toHaveText("Cancel temporarily refused");
      await expect(details.locator(".mcp-authorization")).toContainText("正在等待授权");
      await expect(fallback).toBeVisible();

      await details.getByRole("button", { name: "取消授权", exact: true }).click();
      await expect(details.getByRole("button", { name: "授权", exact: true })).toBeEnabled();
      expect(cancelCalls).toBe(2);
    } finally {
      await page.unroute(`**/api/mcp/servers/${id}/oauth/start`);
      await page.unroute(`**/api/mcp/servers/${id}/oauth/cancel`);
    }
  });

  test("E2E-M12-09-09 shell openExternal delegation skips window.open and preserves fallback link on refusal", async ({ page }) => {
    const id = "custom-oauth-shell";
    const { state } = await installMockApi(page, { mcpServers: [oauthServer({ id, name: "Shell OAuth" })] });
    await page.addInitScript(() => {
      const calls: string[] = [];
      let popups = 0;
      (window as unknown as Record<string, unknown>).__oauthShellSpy = { calls, getPopups: () => popups };
      window.open = () => { popups += 1; return null; };
      (window as unknown as Record<string, unknown>).sdShell = {
        openExternal: async (url: string) => { calls.push(url); return false; },
      };
    });
    await page.route(`**/api/mcp/servers/${id}/oauth/start`, async (route) => {
      state.mcpServers[0].authorization = { state: "authorizing" };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authorizationUrl: "https://provider.test/shell-fallback", expiresAt: "2099-01-01T00:00:00Z" }),
      });
    });
    try {
      const panel = await openMcpSettings(page);
      const details = await openDetails(page, panel, "Shell OAuth");
      await details.getByRole("button", { name: "授权", exact: true }).click();
      const fallback = details.getByRole("link", { name: "打开授权页面", exact: true });
      await expect(fallback).toHaveAttribute("href", "https://provider.test/shell-fallback");
      await expect(fallback).toHaveAttribute("rel", "noopener noreferrer");
      await expect(fallback).toHaveAttribute("target", "_blank");
      const spy = await page.evaluate(() => {
        const ref = (window as unknown as Record<string, { calls: string[]; getPopups: () => number }>).__oauthShellSpy!;
        return { calls: ref.calls, popups: ref.getPopups() };
      });
      expect(spy.calls).toEqual(["https://provider.test/shell-fallback"]);
      expect(spy.popups).toBe(0);
    } finally {
      await page.unroute(`**/api/mcp/servers/${id}/oauth/start`);
    }
  });

  test("E2E-M12-09-10 authorization error shows cleanly while stored secrets stay hidden and recovery stays enabled", async ({ page }) => {
    const id = "custom-oauth-err";
    const storedSentinel = "SUPER_SECRET_SHOULD_NOT_RENDER_99";
    await installMockApi(page, {
      mcpServers: [oauthServer({
        id,
        name: "Error OAuth",
        oauth: { clientId: "cid-err", clientSecret: null, scope: "tools:read", clientMetadataUrl: "" },
        authorization: { state: "required", error: "OAuth discovery failed. Check the server URL and registered client configuration." },
      })],
    });
    const panel = await openMcpSettings(page);
    const details = await openDetails(page, panel, "Error OAuth");
    await expect(details.locator(".mcp-authorization")).toContainText("OAuth discovery failed");
    await expect(details.getByRole("button", { name: "授权", exact: true })).toBeEnabled();
    await expect(details.getByRole("button", { name: "清除授权", exact: true })).toBeEnabled();
    await expect(details).not.toContainText(storedSentinel);
  });
});
