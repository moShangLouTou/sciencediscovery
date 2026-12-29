// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-04 L2 Mocked UI contracts for MCP catalog built-in vs custom
 *   distinction, manual HTTP/STDIO creation, transport switching, deletion confirmation,
 *   form/secret/JSON validation (including duplicate names and raw duplicate keys),
 *   double-click guard, fault recovery, and secret non-exposure.
 * Cases: E2E-M12-04-01, E2E-M12-04-02, E2E-M12-04-03a, E2E-M12-04-03b, E2E-M12-04-04,
 *   E2E-M12-04-05, E2E-M12-04-06, E2E-M12-04-07a, E2E-M12-04-07b, E2E-M12-04-08,
 *   E2E-M12-04-09, E2E-M12-04-10, E2E-M12-04-11, E2E-M12-04-12, E2E-M12-04-13,
 *   E2E-M12-04-14.
 * Steps:
 *   1. Open Settings > MCP under zh-CN locale with seeded built-in and custom fixtures.
 *   2. Exercise category tabs, search filtering, badges, built-in read-only controls,
 *      manual HTTP/STDIO creation, transport switch cleanup, and delete cancel/confirm.
 *   3. Trigger form, secret-row, and JSON import validation errors (empty/invalid/duplicate).
 *   4. Verify double-click protection, 500/503 rollback & retry, and secret blank-keep semantics.
 * Environment: Isolated desktop Vite entry with deterministic in-memory API fixtures.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: In-memory configuration and discovery fixtures only.
 * OtherExternal: none
 * Credentials: Synthetic fixture tokens only.
 * CostSideEffects: Isolated browser state only.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { installMockApi, TOKEN, TOKEN_STORAGE_KEY } from "./fixtures.js";

const BUILTIN_WEB = {
  manifest: {
    id: "web",
    displayName: "网络检索",
    description: "内置联网检索工具",
    publisher: "ScienceDiscovery",
    version: "1.0.0",
    transport: { type: "builtin" },
    tools: { search: { id: "search", description: "Search the web" } },
  },
  status: { status: "ready", lastCheckedAt: "2026-12-01T00:00:00Z" },
};

const BUILTIN_WIKI = {
  manifest: {
    id: "llm-wiki",
    displayName: "LLM Wiki",
    description: "本地知识库服务",
    publisher: "ScienceDiscovery",
    version: "1.0.0",
    transport: { type: "http" },
    tools: { query: { id: "query", description: "Query wiki" } },
  },
  status: { status: "waiting" },
};

function makeCustom(overrides: Record<string, unknown> = {}) {
  return {
    id: "custom-0123456789ab",
    sourceId: "custom-0123456789ab",
    name: "Alpha MCP",
    description: "Custom test MCP server",
    transport: "http",
    command: "",
    args: [],
    cwd: "",
    url: "https://mcp.example.test/http",
    env: {},
    headers: {},
    authMode: "headers",
    enabled: false,
    timeoutSeconds: 60,
    status: "disabled",
    tools: [{ name: "echo", description: "Echo input" }],
    ...overrides,
  };
}

async function openMcp(page: Page): Promise<Locator> {
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, [TOKEN_STORAGE_KEY, TOKEN]);
  await page.goto("/");
  await page.locator(".rail").getByRole("button", { name: "MCP", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog.getByRole("heading", { name: "MCP", exact: true })).toBeVisible();
  return dialog;
}

async function openManual(page: Page, dialog: Locator): Promise<Locator> {
  await dialog.getByRole("button", { name: "新增 MCP 服务器", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "手动填写", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "新增 MCP 服务器", exact: true });
  await expect(modal).toBeVisible();
  return modal;
}

async function openImport(page: Page, dialog: Locator): Promise<Locator> {
  await dialog.getByRole("button", { name: "新增 MCP 服务器", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "导入 JSON", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "新增 MCP 服务器", exact: true });
  await expect(modal).toBeVisible();
  return modal;
}

test.describe("M12-04 MCP CRUD & import lifecycle (L2 Mocked)", { tag: "@mocked" }, () => {
  test("E2E-M12-04-01 distinguishes built-in vs custom tabs, counts, badges, and search filtering", async ({ page }) => {
    await installMockApi(page, {
      mcpSources: [BUILTIN_WEB, BUILTIN_WIKI],
      mcpServers: [makeCustom(), makeCustom({ id: "custom-fedcba987654", sourceId: "custom-fedcba987654", name: "Beta STDIO", transport: "stdio", command: "node", url: "" })],
    });
    const dialog = await openMcp(page);

    await expect(dialog.getByRole("tab", { name: "全部MCP (4)", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(dialog.getByRole("tab", { name: "我的MCP (2)", exact: true })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "官方MCP (2)", exact: true })).toBeVisible();
    await expect(dialog.locator(".mcp-server-card")).toHaveCount(4);

    await dialog.getByRole("tab", { name: "我的MCP (2)", exact: true }).click();
    await expect(dialog.locator(".mcp-server-card")).toHaveCount(2);
    await expect(dialog.locator(".mcp-server-card .mcp-kind").first()).toHaveText("外部");

    await dialog.getByRole("tab", { name: "官方MCP (2)", exact: true }).click();
    await expect(dialog.locator(".mcp-server-card")).toHaveCount(2);
    await expect(dialog.locator(".mcp-server-card .mcp-kind").first()).toHaveText("内置");

    await dialog.getByRole("tab", { name: "全部MCP (4)", exact: true }).click();
    const search = dialog.getByRole("searchbox", { name: "搜索MCP", exact: true });
    await search.fill("Beta");
    await expect(dialog.locator(".mcp-server-card")).toHaveCount(1);
    await expect(dialog.locator(".mcp-server-card")).toContainText("Beta STDIO");

    await search.fill("no-such-mcp-xyz");
    await expect(dialog.locator(".mcp-server-card")).toHaveCount(0);
    await expect(dialog.getByText("没有匹配的 MCP 服务", { exact: true })).toBeVisible();
    await search.fill("");
    await expect(dialog.locator(".mcp-server-card")).toHaveCount(4);
  });

  test("E2E-M12-04-02 creates a custom HTTP server manually with headers and defaults", async ({ page }) => {
    const mock = await installMockApi(page, { mcpSources: [BUILTIN_WEB], mcpServers: [] });
    const dialog = await openMcp(page);
    const modal = await openManual(page, dialog);

    await expect(modal.getByLabel("传输方式", { exact: true })).toHaveValue("http");
    await expect(modal.getByLabel("超时（秒）", { exact: true })).toHaveValue("60");
    await expect(modal.getByRole("switch", { name: "启用服务", exact: true })).not.toBeChecked();

    await modal.getByLabel("名称", { exact: true }).fill("Remote Papers");
    await modal.getByLabel("说明", { exact: true }).fill("HTTP MCP fixture");
    await modal.getByLabel("地址", { exact: true }).fill("https://papers.example.test/mcp");
    await modal.getByRole("button", { name: "新增一项", exact: true }).click();
    await modal.getByLabel("请求头 键 1", { exact: true }).fill("X-Api-Key");
    await modal.getByLabel("请求头 值 1", { exact: true }).fill("super-secret-header-value");
    await modal.getByLabel("超时（秒）", { exact: true }).fill("45");
    await modal.getByRole("button", { name: "确认添加", exact: true }).click();

    await expect(modal).toBeHidden();
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "Remote Papers" });
    await expect(card).toBeVisible();
    await expect(card.locator(".mcp-kind")).toHaveText("外部");
    await expect(card).toContainText("已停用");
    await expect(card).not.toContainText("super-secret-header-value");

    const creates = mock.calls.filter((c) => c.method === "POST" && c.path === "/api/mcp/servers");
    expect(creates).toHaveLength(1);
    expect(JSON.parse(creates[0]!.body!)).toMatchObject({
      name: "Remote Papers",
      description: "HTTP MCP fixture",
      transport: "http",
      url: "https://papers.example.test/mcp",
      headers: { "X-Api-Key": "super-secret-header-value" },
      env: {},
      timeoutSeconds: 45,
      enabled: false,
    });
  });

  test("E2E-M12-04-03a exposes accessible label for STDIO working directory input", async ({ page }) => {
    test.fail(true, "Known bug #3012: MCP form Working directory (cwd) input omits aria-label");
    await installMockApi(page, { mcpSources: [], mcpServers: [] });
    const dialog = await openMcp(page);
    const modal = await openManual(page, dialog);

    await modal.getByLabel("传输方式", { exact: true }).selectOption("stdio");
    await expect(modal.getByLabel("工作目录", { exact: true })).toBeVisible();
  });

  test("E2E-M12-04-03b creates a custom STDIO server manually and reads exact args in details", async ({ page }) => {
    const mock = await installMockApi(page, { mcpSources: [], mcpServers: [] });
    const dialog = await openMcp(page);
    const modal = await openManual(page, dialog);

    await modal.getByLabel("名称", { exact: true }).fill("Local Runner");
    await modal.getByLabel("传输方式", { exact: true }).selectOption("stdio");
    await modal.getByLabel("命令", { exact: true }).fill("/usr/bin/node");
    await modal.getByLabel("参数", { exact: true }).fill("/srv/echo.mjs\n--flag value\n\n--quiet");
    await modal.locator(".settings-row").filter({ hasText: "工作目录" }).getByRole("textbox").fill("/srv/work");
    await modal.getByRole("button", { name: "新增一项", exact: true }).click();
    await modal.getByLabel("环境变量 键 1", { exact: true }).fill("API_TOKEN");
    await modal.getByLabel("环境变量 值 1", { exact: true }).fill("env-secret-999");
    await modal.getByRole("button", { name: "确认添加", exact: true }).click();

    await expect(modal).toBeHidden();
    const creates = mock.calls.filter((c) => c.method === "POST" && c.path === "/api/mcp/servers");
    expect(creates).toHaveLength(1);
    expect(JSON.parse(creates[0]!.body!)).toMatchObject({
      name: "Local Runner",
      transport: "stdio",
      command: "/usr/bin/node",
      args: ["/srv/echo.mjs", "--flag value", "--quiet"],
      cwd: "/srv/work",
      env: { API_TOKEN: "env-secret-999" },
      headers: {},
    });

    await dialog.getByRole("button", { name: "查看Local Runner详情", exact: true }).click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await expect(details).toContainText("/usr/bin/node");
    await expect(details).toContainText("/srv/work");
    await expect(details).toContainText("API_TOKEN");
    await expect(details).not.toContainText("env-secret-999");
  });

  test("E2E-M12-04-04 keeps built-in sources read-only while allowing default-use toggling", async ({ page }) => {
    const mock = await installMockApi(page, { mcpSources: [BUILTIN_WEB, BUILTIN_WIKI], mcpServers: [] });
    const dialog = await openMcp(page);

    const wikiCard = dialog.locator(".mcp-server-card").filter({ hasText: "LLM Wiki" });
    await expect(wikiCard.getByRole("switch", { name: "LLM Wiki · 默认使用", exact: true })).toBeDisabled();
    await expect(wikiCard.getByRole("button", { name: "测试", exact: true })).toHaveCount(0);

    const webCard = dialog.locator(".mcp-server-card").filter({ hasText: "网络检索" });
    await webCard.getByRole("button", { name: "网络检索的更多操作", exact: true }).click();
    const menu = webCard.getByRole("menu", { name: "网络检索的更多操作", exact: true });
    await expect(menu.getByRole("menuitem", { name: "编辑", exact: true })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: "删除", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await webCard.getByRole("button", { name: "查看网络检索详情", exact: true }).click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await expect(details).toContainText("内置来源由应用管理，仅支持查看。");
    await expect(details.getByRole("button", { name: "编辑", exact: true })).toHaveCount(0);
    await expect(details.getByRole("button", { name: "测试", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    const toggle = webCard.getByRole("switch", { name: "网络检索 · 默认使用", exact: true });
    await toggle.click();
    await expect.poll(() => mock.calls.filter((c) => c.method === "PUT" && c.path === "/api/settings").length).toBe(1);
    const body = JSON.parse(mock.calls.find((c) => c.method === "PUT" && c.path === "/api/settings")!.body!);
    expect(Array.isArray(body.enabledConnectorIds)).toBe(true);
    expect(body.enabledConnectorIds).not.toContain("web");
  });

  test("E2E-M12-04-05 strips opposite-transport secrets and fields when switching HTTP to STDIO and back", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [makeCustom({ headers: { Authorization: null } })],
    });
    const dialog = await openMcp(page);

    await dialog.getByRole("button", { name: "Alpha MCP的更多操作", exact: true }).click();
    await dialog.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑服务器", exact: true });
    await editor.getByLabel("传输方式", { exact: true }).selectOption("stdio");
    await editor.getByLabel("命令", { exact: true }).fill("node");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editor).toBeHidden();

    const firstPut = JSON.parse(mock.calls.filter((c) => c.method === "PUT" && c.path === "/api/mcp/servers/custom-0123456789ab")[0]!.body!);
    expect(firstPut).toMatchObject({ transport: "stdio", command: "node", headers: {}, env: {} });
    expect(firstPut.oauth).toBeUndefined();

    await dialog.getByRole("button", { name: "Alpha MCP的更多操作", exact: true }).click();
    await dialog.getByRole("menuitem", { name: "编辑", exact: true }).click();
    await editor.getByLabel("传输方式", { exact: true }).selectOption("sse");
    await editor.getByLabel("地址", { exact: true }).fill("https://sse.example.test/events");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editor).toBeHidden();

    const secondPut = JSON.parse(mock.calls.filter((c) => c.method === "PUT" && c.path === "/api/mcp/servers/custom-0123456789ab")[1]!.body!);
    expect(secondPut).toMatchObject({ transport: "sse", url: "https://sse.example.test/events", env: {} });
  });

  test("E2E-M12-04-06 cancels and confirms deletion with updated tab counts", async ({ page }) => {
    const mock = await installMockApi(page, { mcpSources: [BUILTIN_WEB], mcpServers: [makeCustom()] });
    const dialog = await openMcp(page);
    await expect(dialog.getByRole("tab", { name: "全部MCP (2)", exact: true })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "我的MCP (1)", exact: true })).toBeVisible();

    await dialog.getByRole("button", { name: "Alpha MCP的更多操作", exact: true }).click();
    await dialog.getByRole("menuitem", { name: "删除", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "删除服务器「Alpha MCP」？", exact: true });
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(dialog.locator(".mcp-server-card").filter({ hasText: "Alpha MCP" })).toBeVisible();
    expect(mock.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    await dialog.getByRole("button", { name: "Alpha MCP的更多操作", exact: true }).click();
    await dialog.getByRole("menuitem", { name: "删除", exact: true }).click();
    await confirm.getByRole("button", { name: "删除", exact: true }).click();
    await expect(dialog.locator(".mcp-server-card").filter({ hasText: "Alpha MCP" })).toHaveCount(0);
    await expect(dialog.getByRole("tab", { name: "全部MCP (1)", exact: true })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "我的MCP (0)", exact: true })).toBeVisible();
    expect(mock.calls.filter((c) => c.method === "DELETE" && c.path === "/api/mcp/servers/custom-0123456789ab")).toHaveLength(1);
  });

  test("E2E-M12-04-07a blocks blank name, empty command, invalid URL, and out-of-range timeout on manual create", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [] });
    const dialog = await openMcp(page);
    const modal = await openManual(page, dialog);

    await modal.getByLabel("名称", { exact: true }).fill("   ");
    await modal.getByLabel("地址", { exact: true }).fill("https://ok.example.test/mcp");
    await modal.getByRole("button", { name: "确认添加", exact: true }).click();
    await expect(modal.getByRole("alert")).toHaveText("名称不能为空。");

    await modal.getByLabel("名称", { exact: true }).fill("Valid Name");
    await modal.getByLabel("传输方式", { exact: true }).selectOption("stdio");
    await modal.getByLabel("命令", { exact: true }).fill("");
    await modal.getByRole("button", { name: "确认添加", exact: true }).click();
    expect(await modal.getByLabel("命令", { exact: true }).evaluate((el: HTMLInputElement) => el.validity.valueMissing)).toBe(true);

    await modal.getByLabel("传输方式", { exact: true }).selectOption("http");
    await modal.getByLabel("地址", { exact: true }).fill("not-a-url");
    await modal.getByRole("button", { name: "确认添加", exact: true }).click();
    expect(await modal.getByLabel("地址", { exact: true }).evaluate((el: HTMLInputElement) => el.validity.typeMismatch)).toBe(true);

    await modal.getByLabel("地址", { exact: true }).fill("https://ok.example.test/mcp");
    for (const badTimeout of ["0", "601", "1.5"]) {
      await modal.getByLabel("超时（秒）", { exact: true }).fill(badTimeout);
      await modal.getByRole("button", { name: "确认添加", exact: true }).click();
      expect(await modal.getByLabel("超时（秒）", { exact: true }).evaluate((el: HTMLInputElement) => el.checkValidity())).toBe(false);
    }

    expect(mock.calls.filter((c) => c.method === "POST" && c.path === "/api/mcp/servers")).toHaveLength(0);
  });

  test("E2E-M12-04-07b blocks whitespace-only STDIO command client-side before sending POST", async ({ page }) => {
    test.fail(true, "Known bug #3014: Single-entry MCP form allows whitespace-only STDIO command past client validation");
    const mock = await installMockApi(page, { mcpServers: [] });
    const dialog = await openMcp(page);
    const modal = await openManual(page, dialog);

    await modal.getByLabel("名称", { exact: true }).fill("Whitespace Cmd");
    await modal.getByLabel("传输方式", { exact: true }).selectOption("stdio");
    await modal.getByLabel("命令", { exact: true }).fill("   ");
    await modal.getByRole("button", { name: "确认添加", exact: true }).click();

    await expect(modal.getByRole("alert")).toHaveText("STDIO 需要填写命令。");
    expect(mock.calls.filter((c) => c.method === "POST" && c.path === "/api/mcp/servers")).toHaveLength(0);
  });

  test("E2E-M12-04-08 rejects empty, duplicate, and renamed-without-value secret keys before writing", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [makeCustom({ headers: { "X-Alpha": null } })],
    });
    const dialog = await openMcp(page);

    await dialog.getByRole("button", { name: "Alpha MCP的更多操作", exact: true }).click();
    await dialog.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑服务器", exact: true });

    await editor.getByRole("button", { name: "新增一项", exact: true }).click();
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editor.getByRole("alert")).toHaveText("键不能为空。");

    await editor.getByLabel("请求头 键 2", { exact: true }).fill("X-Alpha");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editor.getByRole("alert")).toHaveText("键不能重复。");

    await editor.locator(".mcp-secret-row").nth(1).getByRole("button", { name: "删除这一项", exact: true }).click();
    await editor.getByLabel("请求头 键 1", { exact: true }).fill("X-Alpha-Renamed");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editor.getByRole("alert")).toHaveText("改名后需要重新填写对应的值。");
    await expect(editor.getByLabel("请求头 值 1", { exact: true })).toBeFocused();

    expect(mock.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  test("E2E-M12-04-09 rejects malformed JSON import documents and keeps confirm disabled", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [] });
    const dialog = await openMcp(page);
    const modal = await openImport(page, dialog);
    const input = modal.getByLabel("JSON", { exact: true });
    const confirm = modal.getByRole("button", { name: "确认添加", exact: true });

    const cases: Array<[string, string]> = [
      ["{}", "非空的 mcpServers 对象"],
      [JSON.stringify({ mcpServers: {} }), "非空的 mcpServers 对象"],
      [JSON.stringify({ mcpServers: { Bad: "not-an-object" } }), "不是一个服务器配置对象"],
      [JSON.stringify({ mcpServers: { Bad: { transport: "grpc", url: "https://example.test" } } }), "transport"],
      [JSON.stringify({ mcpServers: { Bad: { url: "https://example.test", timeoutSeconds: "60" } } }), "timeoutSeconds"],
      [JSON.stringify({ mcpServers: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`S${i}`, { command: "node" }])) }), "最多导入 50 台"],
    ];

    for (const [payload, expected] of cases) {
      await input.fill(payload);
      await expect(modal.getByRole("alert")).toContainText(expected);
      await expect(confirm).toBeDisabled();
    }
    expect(mock.calls.filter((c) => c.method === "POST" && c.path.startsWith("/api/mcp/"))).toHaveLength(0);
  });

  test("E2E-M12-04-10 intercepts case-insensitive duplicate server names in batch before sending any POST", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [] });
    const dialog = await openMcp(page);
    const modal = await openImport(page, dialog);

    await modal.getByLabel("JSON", { exact: true }).fill(JSON.stringify({
      mcpServers: {
        First: { command: "node" },
        Second: { command: "node" },
      },
    }));
    await modal.getByLabel("服务器配置", { exact: true }).selectOption("1");
    await modal.getByLabel("名称", { exact: true }).fill("first");
    await modal.getByRole("button", { name: "确认添加 2 台服务器", exact: true }).click();

    await expect(modal.getByRole("alert")).toHaveText("服务器名称不能重复。");
    await expect(modal.getByLabel("名称", { exact: true })).toBeFocused();
    expect(mock.calls.filter((c) => c.method === "POST" && c.path.startsWith("/api/mcp/"))).toHaveLength(0);
  });

  test("E2E-M12-04-11 warns on duplicate raw JSON keys inside mcpServers instead of silently overwriting", async ({ page }) => {
    test.fail(true, "Known bug #3013: MCP JSON importer silently overwrites duplicate keys inside mcpServers");
    const mock = await installMockApi(page, { mcpServers: [] });
    const dialog = await openMcp(page);
    const modal = await openImport(page, dialog);

    const rawDuplicateJson = `{"mcpServers":{"Dup":{"command":"node","args":["first.mjs"]},"Dup":{"command":"node","args":["second.mjs"]}}}`;
    await modal.getByLabel("JSON", { exact: true }).fill(rawDuplicateJson);

    await expect(modal.getByRole("alert")).toContainText(/重复|duplicate/i);
    await expect(modal.getByRole("button", { name: "确认添加", exact: true })).toBeDisabled();
    expect(mock.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  test("E2E-M12-04-12 prevents duplicate POST on double-click while create request is in flight", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [] });
    let postCount = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/mcp/servers", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      postCount += 1;
      await held;
      return route.fallback();
    });

    const dialog = await openMcp(page);
    const modal = await openManual(page, dialog);
    await modal.getByLabel("名称", { exact: true }).fill("Once Only");
    await modal.getByLabel("地址", { exact: true }).fill("https://once.example.test/mcp");
    const submit = modal.getByRole("button", { name: "确认添加", exact: true });
    await submit.dblclick();
    try {
      await expect(submit).toBeDisabled();
      await expect(modal.getByRole("button", { name: "取消", exact: true })).toBeDisabled();
    } finally {
      release();
    }
    await expect(modal).toBeHidden();
    expect(postCount).toBe(1);
    expect(mock.state.mcpServers.filter((s) => s.name === "Once Only")).toHaveLength(1);
  });

  test("E2E-M12-04-13 recovers from 500/503 faults on create, toggle, and delete without losing state", async ({ page }) => {
    await installMockApi(page, { mcpServers: [makeCustom({ id: "custom-fault0000001", sourceId: "custom-fault0000001", name: "Fault Target", enabled: false })] });
    const dialog = await openMcp(page);

    let createHit = 0;
    await page.route("**/api/mcp/servers", async (route) => {
      if (route.request().method() === "POST" && createHit === 0) {
        createHit += 1;
        return route.fulfill({ status: 500, contentType: "application/json", json: { error: "Create DB unavailable" } });
      }
      return route.fallback();
    });
    const modal = await openManual(page, dialog);
    await modal.getByLabel("名称", { exact: true }).fill("Retry Create");
    await modal.getByLabel("地址", { exact: true }).fill("https://retry.example.test/mcp");
    await modal.getByRole("button", { name: "确认添加", exact: true }).click();
    await expect(modal.getByRole("alert")).toContainText("Create DB unavailable");
    await expect(modal.getByLabel("名称", { exact: true })).toHaveValue("Retry Create");
    expect(createHit).toBe(1);
    await modal.getByRole("button", { name: "确认添加", exact: true }).click();
    await expect(modal).toBeHidden();
    await expect(dialog.locator(".mcp-server-card").filter({ hasText: "Retry Create" })).toBeVisible();

    let toggleHit = 0;
    let deleteHit = 0;
    await page.route("**/api/mcp/servers/custom-fault0000001", async (route) => {
      if (route.request().method() === "PUT" && toggleHit === 0) {
        toggleHit += 1;
        return route.fulfill({ status: 500, contentType: "application/json", json: { error: "Toggle refused" } });
      }
      if (route.request().method() === "DELETE" && deleteHit === 0) {
        deleteHit += 1;
        return route.fulfill({ status: 503, contentType: "application/json", json: { error: "Delete temporarily unavailable" } });
      }
      return route.fallback();
    });

    const card = dialog.locator(".mcp-server-card").filter({ hasText: "Fault Target" });
    const toggle = card.getByRole("switch", { name: "Fault Target · 启用服务", exact: true });
    await toggle.click();
    await expect(dialog.getByRole("alert")).toContainText("Toggle refused");
    await expect(toggle).not.toBeChecked();
    expect(toggleHit).toBe(1);
    await toggle.click();
    await expect(toggle).toBeChecked();

    await card.getByRole("button", { name: "Fault Target的更多操作", exact: true }).click();
    await card.getByRole("menuitem", { name: "删除", exact: true }).click();
    await page.getByRole("dialog", { name: "删除服务器「Fault Target」？", exact: true }).getByRole("button", { name: "删除", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Delete temporarily unavailable");
    await expect(card).toBeVisible();
    expect(deleteHit).toBe(1);

    await card.getByRole("button", { name: "Fault Target的更多操作", exact: true }).click();
    await card.getByRole("menuitem", { name: "删除", exact: true }).click();
    await page.getByRole("dialog", { name: "删除服务器「Fault Target」？", exact: true }).getByRole("button", { name: "删除", exact: true }).click();
    await expect(card).toHaveCount(0);
  });

  test("E2E-M12-04-14 keeps stored secret values hidden as blank password inputs and sends null to preserve", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [makeCustom({ headers: { Authorization: null, "X-Trace": null } })],
    });
    const dialog = await openMcp(page);

    await dialog.getByRole("button", { name: "Alpha MCP的更多操作", exact: true }).click();
    await dialog.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑服务器", exact: true });

    const val1 = editor.getByLabel("请求头 值 1", { exact: true });
    const val2 = editor.getByLabel("请求头 值 2", { exact: true });
    await expect(val1).toHaveAttribute("type", "password");
    await expect(val1).toHaveValue("");
    await expect(val1).toHaveAttribute("placeholder", "已保存，留空沿用");
    await expect(val2).toHaveValue("");
    await expect(val2).toHaveAttribute("placeholder", "已保存，留空沿用");

    await val2.fill("rotated-trace-value");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editor).toBeHidden();

    const put = JSON.parse(mock.calls.find((c) => c.method === "PUT" && c.path === "/api/mcp/servers/custom-0123456789ab")!.body!);
    expect(put.headers).toEqual({ Authorization: null, "X-Trace": "rotated-trace-value" });
  });
});
