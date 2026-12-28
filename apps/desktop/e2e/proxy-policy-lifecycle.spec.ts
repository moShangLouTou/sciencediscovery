// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-04 network proxy registry CRUD, policy selection, sequential
 *   connectivity probing, bypass-list validation, busy lock concurrency, error rollback,
 *   credential redaction, and backend-conditional Web proxy visibility in L2 mocked UI.
 * Cases: E2E-M15-04-01, E2E-M15-04-02, E2E-M15-04-03, E2E-M15-04-04, E2E-M15-04-05,
 *   E2E-M15-04-06, E2E-M15-04-07, E2E-M15-04-08, E2E-M15-04-09, E2E-M15-04-10,
 *   E2E-M15-04-11, E2E-M15-04-12.
 * Steps:
 *   1. Seed isolated L2 mocked API state (1 baseline model + configurable proxy servers,
 *      web backend, and MCP sources) and open Settings > Network proxies (zh-CN).
 *   2. Exercise CRUD across custom_url / environment / system, built-in badge ordering,
 *      sequential probe states, form kind switching, validation boundaries, busy locking,
 *      error rollback, credential redaction, and bypass-list persistence.
 *   3. Assert exact request payloads, interception hit counts >= 1, and clean UI rollback.
 * Environment: Desktop Chromium against in-page mocked /api/** fixtures (zh-CN).
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Mocked MCP source registry only.
 * OtherExternal: None.
 * Credentials: Synthetic placeholder proxy credentials only.
 * CostSideEffects: None (all API calls intercepted in-page).
 */
import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { McpProxyPolicies, ProxyServer, ProxySettingsDetails } from "@sciencediscovery/schema";
import { installMockApi, TOKEN, TOKEN_STORAGE_KEY } from "./fixtures.js";
import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";

const tags = [
  "@category:st",
  "@isolation:global",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:mock",
  "@mocked",
];

type ProxyMockState = {
  settings: ProxySettingsDetails;
  webBackend: "hyperbot" | "native" | "jiuwenswarm";
  webProxyPolicy: string;
  mcpPolicies: McpProxyPolicies;
  mcpSources: Array<{
    manifest: {
      id: string;
      displayName: string;
      transport: { mcpServerId: string };
    };
  }>;
  testHandler?: (body: Record<string, unknown>, callIndex: number) => Promise<{ status?: number; json: unknown }>;
  writeError?: { method: string; path: string; status: number; message: string; remaining: number };
  calls: {
    create: Array<Record<string, unknown>>;
    updateServer: Array<{ id: string; body: Record<string, unknown> }>;
    deleteServer: string[];
    updateSettings: Array<Record<string, unknown>>;
    updateWeb: Array<Record<string, unknown>>;
    updateMcp: Array<Record<string, unknown>>;
    test: Array<Record<string, unknown>>;
  };
};

function makeServer(overrides: Partial<ProxyServer> & Pick<ProxyServer, "id" | "kind" | "name">): ProxyServer {
  const now = "2026-12-28T00:00:00.000Z";
  return {
    createdAt: now,
    updatedAt: now,
    hasUrl: overrides.kind === "custom_url" && Boolean(overrides.url),
    ...overrides,
  };
}

function createState(overrides: Partial<ProxyMockState> = {}): ProxyMockState {
  return {
    settings: {
      defaultPolicy: "none",
      noProxy: "localhost,127.0.0.1",
      servers: [
        makeServer({ id: "environment", kind: "environment", name: "Environment variables" }),
      ],
    },
    webBackend: "hyperbot",
    webProxyPolicy: "inherit",
    mcpPolicies: {},
    mcpSources: [
      { manifest: { id: "biomed-search", displayName: "BioMed", transport: { mcpServerId: "biomed" } } },
    ],
    calls: {
      create: [],
      updateServer: [],
      deleteServer: [],
      updateSettings: [],
      updateWeb: [],
      updateMcp: [],
      test: [],
    },
    ...overrides,
  };
}

async function setupProxyMock(page: Page, state: ProxyMockState): Promise<void> {
  await page.addInitScript(([tokenKey, tokenValue, localeKey]) => {
    window.localStorage.setItem(tokenKey, tokenValue);
    window.localStorage.setItem(localeKey, "zh-CN");
  }, [TOKEN_STORAGE_KEY, TOKEN, LOCALE_STORAGE_KEY] as const);

  await installMockApi(page, {
    models: [
      {
        id: "m-base",
        name: "Base Model",
        model: "base-chat",
        baseUrl: "http://127.0.0.1:19999/v1",
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        hasApiToken: true,
      },
    ],
  });

  await page.route("**/api/proxy/settings", async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state.settings) });
      return;
    }
    if (method === "PUT") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      state.calls.updateSettings.push(body);
      if (state.writeError && state.writeError.method === "PUT" && state.writeError.path === "/api/proxy/settings" && state.writeError.remaining > 0) {
        state.writeError.remaining -= 1;
        await route.fulfill({ status: state.writeError.status, contentType: "application/json", body: JSON.stringify({ error: state.writeError.message }) });
        return;
      }
      state.settings = {
        ...state.settings,
        defaultPolicy: String(body.defaultPolicy) as ProxySettingsDetails["defaultPolicy"],
        ...(body.noProxy !== undefined ? { noProxy: String(body.noProxy).trim() || undefined } : {}),
      };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state.settings) });
      return;
    }
    await route.fallback();
  });

  await page.route("**/api/proxy/servers", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    const body = route.request().postDataJSON() as Record<string, unknown>;
    state.calls.create.push(body);
    if (state.writeError && state.writeError.method === "POST" && state.writeError.path === "/api/proxy/servers" && state.writeError.remaining > 0) {
      state.writeError.remaining -= 1;
      await route.fulfill({ status: state.writeError.status, contentType: "application/json", body: JSON.stringify({ error: state.writeError.message }) });
      return;
    }
    const kind = String(body.kind) as ProxyServer["kind"];
    const created = makeServer({
      id: `srv-${randomUUID().slice(0, 6)}`,
      kind,
      name: String(body.name),
      ...(kind === "custom_url" && body.url ? { url: String(body.url), hasUrl: true } : { hasUrl: false }),
    });
    state.settings = { ...state.settings, servers: [...state.settings.servers, created] };
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(created) });
  });

  await page.route("**/api/proxy/servers/*", async (route) => {
    const method = route.request().method();
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    if (method === "PUT") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      state.calls.updateServer.push({ id, body });
      if (state.writeError && state.writeError.method === "PUT" && state.writeError.path === `/api/proxy/servers/${id}` && state.writeError.remaining > 0) {
        state.writeError.remaining -= 1;
        await route.fulfill({ status: state.writeError.status, contentType: "application/json", body: JSON.stringify({ error: state.writeError.message }) });
        return;
      }
      const nextServers = state.settings.servers.map((item) => {
        if (item.id !== id) return item;
        const nextKind = (body.kind as ProxyServer["kind"] | undefined) ?? item.kind;
        const nextUrl = nextKind !== "custom_url" ? undefined : (body.url !== undefined ? String(body.url) : item.url);
        return {
          ...item,
          name: body.name !== undefined ? String(body.name) : item.name,
          kind: nextKind,
          hasUrl: nextKind === "custom_url" && Boolean(nextUrl),
          ...(nextUrl !== undefined ? { url: nextUrl } : {}),
        };
      });
      state.settings = { ...state.settings, servers: nextServers };
      const updated = nextServers.find((item) => item.id === id)!;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(updated) });
      return;
    }
    if (method === "DELETE") {
      state.calls.deleteServer.push(id);
      state.settings = { ...state.settings, servers: state.settings.servers.filter((item) => item.id !== id) };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deleted: id }) });
      return;
    }
    await route.fallback();
  });

  await page.route("**/api/proxy/test", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    const body = route.request().postDataJSON() as Record<string, unknown>;
    const idx = state.calls.test.length;
    state.calls.test.push(body);
    if (state.testHandler) {
      const result = await state.testHandler(body, idx);
      await route.fulfill({ status: result.status ?? 200, contentType: "application/json", body: JSON.stringify(result.json) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, target: "https://example.test", status: 200, elapsedMs: 123, message: "OK" }),
    });
  });

  await page.route("**/api/mcp/sources", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state.mcpSources) });
  });

  await page.route("**/api/mcp/proxy-policies", async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ policies: state.mcpPolicies }) });
      return;
    }
    if (method === "PUT") {
      const body = route.request().postDataJSON() as { policies: McpProxyPolicies };
      state.calls.updateMcp.push(body);
      state.mcpPolicies = body.policies;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ policies: state.mcpPolicies }) });
      return;
    }
    await route.fallback();
  });

  await page.route("**/api/web/settings", async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ backend: state.webBackend, webBackend: state.webBackend, proxyPolicy: state.webProxyPolicy }),
      });
      return;
    }
    if (method === "PUT") {
      const body = route.request().postDataJSON() as { proxyPolicy: string };
      state.calls.updateWeb.push(body);
      state.webProxyPolicy = body.proxyPolicy;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ backend: state.webBackend, webBackend: state.webBackend, proxyPolicy: state.webProxyPolicy }),
      });
      return;
    }
    await route.fallback();
  });
}

async function openProxyPage(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("navigation", { name: "ScienceDiscovery", exact: true })
    .getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "网络代理", exact: true }).click();
  await expect(dialog.locator(".proxy-settings")).toBeVisible();
  return dialog;
}

async function chooseOption(page: Page, trigger: Locator, name: string | RegExp): Promise<void> {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("listbox").getByRole("option", { name }).click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
}

test.describe("M15-04 L2 mocked proxy policy lifecycle", { tag: tags }, () => {
  test("E2E-M15-04-01 creates custom_url proxy with credentials and redacts userinfo in list", async ({ page }) => {
    const state = createState();
    const secret = `pw-${randomUUID().slice(0, 8)}`;
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "新增代理", exact: true });
    await modal.getByLabel("名称", { exact: true }).fill("Corp Gateway");
    await modal.getByLabel("代理地址", { exact: true }).fill(`http://alice:${secret}@proxy.corp.test:8080`);
    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toBeHidden();

    expect(state.calls.create).toEqual([
      { name: "Corp Gateway", kind: "custom_url", url: `http://alice:${secret}@proxy.corp.test:8080` },
    ]);
    const row = dialog.locator(".proxy-server-row").filter({ hasText: "Corp Gateway" });
    await expect(row).toContainText("http://proxy.corp.test:8080");
    await expect(row).toContainText("已配置凭据");
    await expect(dialog).not.toContainText("alice");
    await expect(dialog).not.toContainText(secret);
  });

  test("E2E-M15-04-02 policy dropdown lists built-in routes before custom routes with 内置 badge", async ({ page }) => {
    const state = createState({
      settings: {
        defaultPolicy: "none",
        servers: [
          makeServer({ id: "corp", kind: "custom_url", name: "Alpha Custom", url: "http://proxy.corp.test:8080/" }),
          makeServer({ id: "environment", kind: "environment", name: "Environment variables" }),
          makeServer({ id: "sys-1", kind: "system", name: "OS Proxy" }),
        ],
      },
    });
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    const policyBtn = dialog.getByRole("button", { name: "默认策略", exact: true });
    await policyBtn.click();
    const options = page.getByRole("listbox").getByRole("option");
    const texts = await options.allInnerTexts();
    expect(texts[0]).toContain("不使用代理");
    expect(texts[1]).toContain("环境变量");
    expect(texts[1]).toContain("内置");
    expect(texts[2]).toContain("OS Proxy · 系统设置");
    expect(texts[2]).toContain("内置");
    expect(texts[3]).toContain("Alpha Custom · 自定义 URL");
    expect(texts[3]).not.toContain("内置");
    await page.keyboard.press("Escape");
  });

  test("E2E-M15-04-03 sequential connection test probes custom and env routes, skips system, and resets on save", async ({ page }) => {
    const state = createState({
      settings: {
        defaultPolicy: "none",
        noProxy: "localhost",
        servers: [
          makeServer({ id: "sys-1", kind: "system", name: "OS Route" }),
          makeServer({ id: "environment", kind: "environment", name: "Environment variables" }),
          makeServer({ id: "corp", kind: "custom_url", name: "Corp Route", url: "http://proxy.corp.test:8080/" }),
        ],
      },
      testHandler: async (body) => {
        if (body.mode === "environment") return { json: { ok: true, elapsedMs: 145, target: "https://example.test", status: 200, message: "OK" } };
        return { json: { ok: false, elapsedMs: 88, target: "https://example.test", message: "Proxy authentication rejected" } };
      },
    });
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    const sysRow = dialog.locator(".proxy-server-row").filter({ hasText: "OS Route" });
    const envRow = dialog.locator(".proxy-server-row").filter({ hasText: "环境变量" });
    const corpRow = dialog.locator(".proxy-server-row").filter({ hasText: "Corp Route" });
    await expect(sysRow).toContainText("系统代理暂不支持连接测试。");
    await expect(envRow).toContainText("未测试");
    await expect(corpRow).toContainText("未测试");

    await dialog.getByRole("button", { name: "测试连接", exact: true }).click();
    await expect(envRow.getByRole("status")).toHaveText("145ms");
    await expect(corpRow.getByRole("status")).toContainText("连接失败");
    await expect(corpRow.getByRole("status")).toContainText("Proxy authentication rejected");
    await expect(sysRow).toContainText("系统代理暂不支持连接测试。");
    expect(state.calls.test).toHaveLength(2);
    expect(state.calls.test[0]).toEqual({ mode: "environment", noProxy: "localhost" });
    expect(state.calls.test[1]).toEqual({ mode: "url", url: "http://proxy.corp.test:8080/", noProxy: "localhost" });

    // Saving a policy resets row test states back to untested.
    await chooseOption(page, dialog.getByRole("button", { name: "默认策略", exact: true }), /环境变量/u);
    await expect(envRow).toContainText("未测试");
    await expect(corpRow).toContainText("未测试");
    expect(state.calls.updateSettings).toHaveLength(1);
  });

  test("E2E-M15-04-04 switching kind inside ProxyForm toggles URL field and omits url for non-custom kinds", async ({ page }) => {
    const state = createState();
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "新增代理", exact: true });
    await expect(modal.getByLabel("代理地址", { exact: true })).toBeVisible();
    await modal.getByLabel("名称", { exact: true }).fill("System Default");
    await modal.getByLabel("类型", { exact: true }).selectOption("system");
    await expect(modal.getByLabel("代理地址", { exact: true })).toHaveCount(0);
    await expect(modal.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toBeHidden();

    expect(state.calls.create).toEqual([{ name: "System Default", kind: "system" }]);
  });

  test("E2E-M15-04-05 editing custom_url keeps URL blank and cancelling makes zero write calls", async ({ page }) => {
    const secret = `keep-${randomUUID().slice(0, 6)}`;
    const state = createState({
      settings: {
        defaultPolicy: "none",
        servers: [
          makeServer({ id: "corp", kind: "custom_url", name: "Saved Corp", url: `http://bob:${secret}@proxy.corp.test:3128/` }),
        ],
      },
    });
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    await dialog.getByRole("button", { name: "Saved Corp · 编辑", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "编辑 · Saved Corp", exact: true });
    const urlInput = modal.getByLabel("代理地址", { exact: true });
    await expect(urlInput).toHaveValue("");
    await expect(urlInput).toHaveAttribute("placeholder", "已保存，留空不更改");
    await expect(modal).not.toContainText(secret);
    await modal.getByLabel("名称", { exact: true }).fill("Unsaved Draft");
    await modal.getByRole("button", { name: "取消", exact: true }).click();
    await expect(modal).toBeHidden();
    expect(state.calls.updateServer).toHaveLength(0);
    await expect(dialog.locator(".proxy-server-row").filter({ hasText: "Saved Corp" })).toBeVisible();
  });

  test("E2E-M15-04-06 Web proxy selector appears for hyperbot backend and hides with note for jiuwenswarm", async ({ page }) => {
    const hyperbotState = createState({ webBackend: "hyperbot" });
    await setupProxyMock(page, hyperbotState);
    const dialog = await openProxyPage(page);
    const webSelect = dialog.getByRole("button", { name: "内置 Web 搜索与读取", exact: true });
    await expect(webSelect).toBeVisible();
    await chooseOption(page, webSelect, /不使用代理/u);
    expect(hyperbotState.calls.updateWeb).toEqual([{ proxyPolicy: "none" }]);
    await expect(dialog).not.toContainText("JiuwenSwarm 的搜索与网页读取使用独立的网络配置");

    // Re-open with jiuwenswarm backend.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    const swarmState = createState({ webBackend: "jiuwenswarm" });
    await setupProxyMock(page, swarmState);
    const swarmDialog = await openProxyPage(page);
    await expect(swarmDialog.getByRole("button", { name: "内置 Web 搜索与读取", exact: true })).toHaveCount(0);
    await expect(swarmDialog).toContainText("JiuwenSwarm 的搜索与网页读取使用独立的网络配置");
  });

  test("E2E-M15-04-07 disables save on whitespace-only proxy name or URL and disables testAll when only system exists", async ({ page }) => {
    const state = createState({
      settings: {
        defaultPolicy: "none",
        servers: [makeServer({ id: "sys-only", kind: "system", name: "Only System" })],
      },
    });
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    await expect(dialog.getByRole("button", { name: "测试连接", exact: true })).toBeDisabled();
    await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "新增代理", exact: true });
    const save = modal.getByRole("button", { name: "保存", exact: true });
    await expect(save).toBeDisabled();
    await modal.getByLabel("名称", { exact: true }).fill("   ");
    await modal.getByLabel("代理地址", { exact: true }).fill("http://127.0.0.1:8080");
    await expect(save).toBeDisabled();
    await modal.getByLabel("名称", { exact: true }).fill("Valid Name");
    await modal.getByLabel("代理地址", { exact: true }).fill("   ");
    await expect(save).toBeDisabled();
    expect(state.calls.create).toHaveLength(0);
  });

  test("E2E-M15-04-08 bypass modal rejects whitespace-only input and over-4000-character value", async ({ page }) => {
    const state = createState({
      settings: { defaultPolicy: "none", noProxy: "localhost", servers: [] },
    });
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    await dialog.getByRole("button", { name: "新增网站", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "绕过代理", exact: true });
    const input = modal.getByRole("textbox", { name: "绕过代理", exact: true });
    const save = modal.getByRole("button", { name: "保存", exact: true });
    await input.fill("   ");
    await expect(save).toBeDisabled();
    await input.fill("a".repeat(4000));
    await expect(save).toBeDisabled();
    await input.fill("internal.example.test");
    await expect(save).toBeEnabled();
    await save.click();
    await expect(modal).toBeHidden();
    expect(state.calls.updateSettings).toEqual([{ defaultPolicy: "none", noProxy: "localhost,internal.example.test" }]);
  });

  test("E2E-M15-04-09 disables actions during in-flight connection probe to prevent concurrent mutation", async ({ page }) => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const state = createState({
      settings: {
        defaultPolicy: "none",
        servers: [
          makeServer({ id: "corp", kind: "custom_url", name: "Slow Proxy", url: "http://proxy.slow.test:8080/" }),
        ],
      },
      testHandler: async () => {
        await probeGate;
        return { json: { ok: true, elapsedMs: 321, target: "https://example.test", status: 200, message: "OK" } };
      },
    });
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    const testBtn = dialog.getByRole("button", { name: "测试连接", exact: true });
    const addBtn = dialog.getByRole("button", { name: "新增代理", exact: true });
    const editBtn = dialog.getByRole("button", { name: "Slow Proxy · 编辑", exact: true });
    const deleteBtn = dialog.getByRole("button", { name: "Slow Proxy · 删除", exact: true });

    await testBtn.click();
    await expect(dialog.locator(".proxy-server-row").getByRole("status")).toContainText("连接测试中");
    await expect(testBtn).toBeDisabled();
    await expect(addBtn).toBeDisabled();
    await expect(editBtn).toBeDisabled();
    await expect(deleteBtn).toBeDisabled();

    releaseProbe();
    await expect(dialog.locator(".proxy-server-row").getByRole("status")).toHaveText("321ms");
    await expect(testBtn).toBeEnabled();
    await expect(addBtn).toBeEnabled();
    expect(state.calls.test).toHaveLength(1);
  });

  test("E2E-M15-04-10 create failure keeps dialog draft open, shows alert, and retry succeeds", async ({ page }) => {
    const state = createState();
    state.writeError = {
      method: "POST",
      path: "/api/proxy/servers",
      status: 400,
      message: "The proxy URL must use http, https, or socks5",
      remaining: 1,
    };
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "新增代理", exact: true });
    await modal.getByLabel("名称", { exact: true }).fill("Retry Route");
    await modal.getByLabel("代理地址", { exact: true }).fill("ftp://bad.example.test:21");
    await modal.getByRole("button", { name: "保存", exact: true }).click();

    await expect(modal).toBeVisible();
    await expect(modal.getByRole("alert")).toContainText("http, https, or socks5");
    await expect(modal.getByLabel("名称", { exact: true })).toHaveValue("Retry Route");

    await modal.getByLabel("代理地址", { exact: true }).fill("http://good.example.test:8080");
    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toBeHidden();
    await expect(dialog.locator(".proxy-server-row").filter({ hasText: "Retry Route" })).toBeVisible();
    expect(state.calls.create).toHaveLength(2);
  });

  test("E2E-M15-04-11 HTTP 500 during proxy probe marks row failed without breaking subsequent row", async ({ page }) => {
    const state = createState({
      settings: {
        defaultPolicy: "none",
        servers: [
          makeServer({ id: "environment", kind: "environment", name: "Environment variables" }),
          makeServer({ id: "corp", kind: "custom_url", name: "Healthy Corp", url: "http://proxy.ok.test:8080/" }),
        ],
      },
      testHandler: async (body) => {
        if (body.mode === "environment") return { status: 500, json: { error: "Internal probe failure" } };
        return { json: { ok: true, elapsedMs: 55, target: "https://example.test", status: 200, message: "OK" } };
      },
    });
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    await dialog.getByRole("button", { name: "测试连接", exact: true }).click();
    const envRow = dialog.locator(".proxy-server-row").filter({ hasText: "环境变量" });
    const corpRow = dialog.locator(".proxy-server-row").filter({ hasText: "Healthy Corp" });
    await expect(envRow.getByRole("status")).toContainText("连接失败");
    await expect(envRow.getByRole("status")).toContainText("Internal probe failure");
    await expect(corpRow.getByRole("status")).toHaveText("55ms");
    expect(state.calls.test).toHaveLength(2);
  });

  test("E2E-M15-04-12 bypass edit failure retains modal draft and leaves existing entries intact", async ({ page }) => {
    const state = createState({
      settings: { defaultPolicy: "none", noProxy: "keep.example.test", servers: [] },
    });
    state.writeError = {
      method: "PUT",
      path: "/api/proxy/settings",
      status: 500,
      message: "Catalog write failed",
      remaining: 1,
    };
    await setupProxyMock(page, state);
    const dialog = await openProxyPage(page);

    await dialog.getByRole("button", { name: "新增网站", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "绕过代理", exact: true });
    await modal.getByRole("textbox", { name: "绕过代理", exact: true }).fill("new.example.test");
    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toBeVisible();
    await expect(modal.getByRole("alert")).toContainText("Catalog write failed");
    await expect(modal.getByRole("textbox", { name: "绕过代理", exact: true })).toHaveValue("new.example.test");

    await modal.getByRole("button", { name: "取消", exact: true }).click();
    await expect(dialog.getByText("keep.example.test", { exact: true })).toBeVisible();
    await expect(dialog.getByText("new.example.test", { exact: true })).toHaveCount(0);
    expect(state.calls.updateSettings).toHaveLength(1);
  });
});
