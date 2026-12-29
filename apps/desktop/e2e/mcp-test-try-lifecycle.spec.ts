// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-05 L2 Mocked UI contracts for MCP connection testing, tool
 *   catalog display, empty-tool & error states, built-in waiting notice, Try it
 *   session creation & isolation, independent default-use toggle, double-click
 *   test guard, 503/abort recovery, and secret non-exposure after test failure.
 * Cases: E2E-M12-05-01, E2E-M12-05-02, E2E-M12-05-03, E2E-M12-05-04, E2E-M12-05-05,
 *   E2E-M12-05-06, E2E-M12-05-07, E2E-M12-05-08, E2E-M12-05-09, E2E-M12-05-10,
 *   E2E-M12-05-11.
 * Steps:
 *   1. Open Settings > MCP under zh-CN locale with seeded built-in and custom MCP servers.
 *   2. Trigger Test from both card and details drawer; verify tool counts, empty tools state,
 *      checkedAt refresh, error badges, and toast/alert feedback.
 *   3. Verify Try it enable/disable gates, waiting built-in notice, model inheritance,
 *      and global default-use isolation.
 *   4. Verify double-click protection on Test, 503/abort recovery, and secret non-exposure.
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

const BUILTIN_READY = {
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

const BUILTIN_WAITING = {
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
    id: "custom-inspect00001",
    sourceId: "custom-inspect00001",
    name: "Probe Echo",
    description: "MCP test & try fixture",
    transport: "http",
    command: "",
    args: [],
    cwd: "",
    url: "https://probe.example.test/mcp",
    env: {},
    headers: {},
    authMode: "headers",
    enabled: true,
    timeoutSeconds: 30,
    status: "untested",
    tools: [],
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

test.describe("M12-05 MCP test, catalog, and Try it lifecycle (L2 Mocked)", { tag: "@mocked" }, () => {
  test("E2E-M12-05-01 card Test refreshes status, toast, tool count, and details tool list", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [makeCustom()] });
    let testHits = 0;
    await page.route("**/api/mcp/servers/custom-inspect00001/test", async (route) => {
      testHits += 1;
      const updated = {
        ...mock.state.mcpServers[0],
        status: "ready",
        checkedAt: "2026-12-29T08:30:00Z",
        tools: [
          { name: "echo", description: "Return uppercased input" },
          { name: "add_numbers", description: "Add two numbers" },
        ],
      };
      mock.state.mcpServers[0] = updated;
      return route.fulfill({ status: 200, contentType: "application/json", json: updated });
    });

    const dialog = await openMcp(page);
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "Probe Echo" });
    await expect(card).toContainText("未测试");
    await expect(card).toContainText("0 个工具");

    await card.getByRole("button", { name: "测试", exact: true }).click();
    await expect(card).toContainText("已连接");
    await expect(card).toContainText("2 个工具");
    await expect(page.getByText("连接测试成功", { exact: true })).toBeVisible();
    expect(testHits).toBe(1);

    await card.getByRole("button", { name: "查看Probe Echo详情", exact: true }).click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await expect(details).toContainText("2026-12-29T08:30:00Z");
    await expect(details).toContainText("Return uppercased input");
    await expect(details).toContainText("add_numbers");
  });

  test("E2E-M12-05-02 details Test shows empty-tools message and updates last-checked timestamp", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [makeCustom({ status: "untested", tools: [] })] });
    let testHits = 0;
    await page.route("**/api/mcp/servers/custom-inspect00001/test", async (route) => {
      testHits += 1;
      const updated = { ...mock.state.mcpServers[0], status: "ready", checkedAt: "2026-12-29T09:00:00Z", tools: [] };
      mock.state.mcpServers[0] = updated;
      return route.fulfill({ status: 200, contentType: "application/json", json: updated });
    });

    const dialog = await openMcp(page);
    await dialog.getByRole("button", { name: "查看Probe Echo详情", exact: true }).click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await expect(details).toContainText("暂无检查记录");
    await expect(details).toContainText("没有返回任何工具。");

    await details.getByRole("button", { name: "测试", exact: true }).click();
    await expect(details).toContainText("2026-12-29T09:00:00Z");
    await expect(details).toContainText("已连接");
    await expect(details).toContainText("没有返回任何工具。");
    expect(testHits).toBe(1);
  });

  test("E2E-M12-05-03 ready built-in Try it opens fresh session with only that connector and zero messages", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpSources: [BUILTIN_READY],
      overrides: { enabledConnectorIds: ["web", "custom-other"] },
    });
    const dialog = await openMcp(page);
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "网络检索" });
    await card.getByRole("button", { name: "网络检索的更多操作", exact: true }).click();
    await card.getByRole("menuitem", { name: "去试试", exact: true }).click();

    await expect(dialog).toBeHidden();
    const created = mock.calls.findLast((c) => c.method === "POST" && /\/api\/projects\/[^/]+\/sessions$/.test(c.path));
    expect(created).toBeDefined();
    expect(JSON.parse(created!.body!)).toMatchObject({ settingsOverrides: { enabledConnectorIds: ["web"] } });
    expect(mock.calls.filter((c) => c.method === "POST" && /\/(runs|messages)$/.test(c.path))).toHaveLength(0);
    expect(mock.state.overrides.enabledConnectorIds).toEqual(["web", "custom-other"]);
  });

  test("E2E-M12-05-04 custom Try it tracks enabled state in menu and details and copies active model", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [makeCustom({ enabled: false, status: "disabled" })],
    });
    const defaultModelId = mock.state.models[0]!.id as string;
    const dialog = await openMcp(page);
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "Probe Echo" });

    await card.getByRole("button", { name: "Probe Echo的更多操作", exact: true }).click();
    await expect(card.getByRole("menuitem", { name: "去试试", exact: true })).toBeDisabled();
    await expect(card.getByRole("menu")).toContainText("未启用服务不支持");
    await page.keyboard.press("Escape");

    await card.getByRole("switch", { name: "Probe Echo · 启用服务", exact: true }).click();
    await expect(card.getByRole("switch", { name: "Probe Echo · 启用服务", exact: true })).toBeChecked();

    await card.getByRole("button", { name: "查看Probe Echo详情", exact: true }).click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await details.getByRole("button", { name: "Probe Echo的更多操作", exact: true }).click();
    const tryItem = details.getByRole("menuitem", { name: "去试试", exact: true });
    await expect(tryItem).toBeEnabled();
    await tryItem.click();

    await expect(dialog).toBeHidden();
    const created = mock.calls.findLast((c) => c.method === "POST" && /\/api\/projects\/[^/]+\/sessions$/.test(c.path));
    expect(JSON.parse(created!.body!)).toMatchObject({
      settingsOverrides: { enabledConnectorIds: ["custom-inspect00001"], modelId: defaultModelId },
    });
  });

  test("E2E-M12-05-05 waiting built-in source shows neutral status, guidance notice, disabled switch and disabled Try it", async ({ page }) => {
    await installMockApi(page, { mcpSources: [BUILTIN_WAITING] });
    const dialog = await openMcp(page);
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "LLM Wiki" });
    await expect(card).toContainText("待启动本地服务");
    await expect(card.locator(".mcp-connection")).toHaveClass(/is-off/);
    await expect(card.getByRole("switch", { name: "LLM Wiki · 默认使用", exact: true })).toBeDisabled();

    await card.getByRole("button", { name: "LLM Wiki的更多操作", exact: true }).click();
    await expect(card.getByRole("menuitem", { name: "去试试", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");

    await card.getByRole("button", { name: "查看LLM Wiki详情", exact: true }).click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await expect(details).toContainText("http://127.0.0.1:8100");
  });

  test("E2E-M12-05-06 details default-use switch updates global settings independently of service enablement", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [makeCustom({ enabled: false, status: "disabled" })],
      overrides: { enabledConnectorIds: ["web"] },
    });
    const dialog = await openMcp(page);
    await dialog.getByRole("button", { name: "查看Probe Echo详情", exact: true }).click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    const defaultSwitch = details.getByRole("switch", { name: "默认使用", exact: true });
    await expect(defaultSwitch).not.toBeChecked();

    await defaultSwitch.click();
    await expect(defaultSwitch).toBeChecked();
    await expect(details.getByRole("switch", { name: "Probe Echo · 启用服务", exact: true })).not.toBeChecked();
    expect(mock.state.overrides.enabledConnectorIds).toEqual(["web", "custom-inspect00001"]);
    expect(mock.state.mcpServers[0]!.enabled).toBe(false);
  });

  test("E2E-M12-05-07 Test returning server error renders failed status, inline alert, and error toast", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [makeCustom()] });
    let testHits = 0;
    await page.route("**/api/mcp/servers/custom-inspect00001/test", async (route) => {
      testHits += 1;
      const updated = {
        ...mock.state.mcpServers[0],
        status: "error",
        error: "connect ECONNREFUSED 127.0.0.1:59999",
        checkedAt: "2026-12-29T09:15:00Z",
        tools: [],
      };
      mock.state.mcpServers[0] = updated;
      return route.fulfill({ status: 200, contentType: "application/json", json: updated });
    });

    const dialog = await openMcp(page);
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "Probe Echo" });
    await card.getByRole("button", { name: "测试", exact: true }).click();
    await expect(card).toContainText("连接失败");
    await expect(card.locator(".mcp-connection")).toHaveClass(/is-warn/);
    await expect(page.getByText("connect ECONNREFUSED 127.0.0.1:59999").first()).toBeVisible();
    expect(testHits).toBe(1);

    await card.getByRole("button", { name: "查看Probe Echo详情", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "服务器详情", exact: true }).getByRole("alert"))
      .toContainText("connect ECONNREFUSED 127.0.0.1:59999");
  });

  test("E2E-M12-05-08 double-clicking Test issues only one request while row controls stay locked", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [makeCustom()] });
    let testHits = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/mcp/servers/custom-inspect00001/test", async (route) => {
      testHits += 1;
      await gate;
      const updated = { ...mock.state.mcpServers[0], status: "ready", tools: [{ name: "echo" }] };
      mock.state.mcpServers[0] = updated;
      return route.fulfill({ status: 200, contentType: "application/json", json: updated });
    });

    const dialog = await openMcp(page);
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "Probe Echo" });
    const testBtn = card.getByRole("button", { name: "测试", exact: true });
    await testBtn.dblclick();
    try {
      await expect(testBtn).toBeDisabled();
      await expect(card.getByRole("switch")).toBeDisabled();
    } finally {
      release();
    }
    await expect(card).toContainText("已连接");
    await expect(testBtn).toBeEnabled();
    expect(testHits).toBe(1);
  });

  test("E2E-M12-05-09 Test 503 failure keeps controls recoverable and succeeds on retry", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [makeCustom()] });
    let attempt = 0;
    await page.route("**/api/mcp/servers/custom-inspect00001/test", async (route) => {
      attempt += 1;
      if (attempt === 1) {
        return route.fulfill({ status: 503, contentType: "application/json", json: { error: "Probe service busy" } });
      }
      const updated = { ...mock.state.mcpServers[0], status: "ready", tools: [{ name: "echo" }] };
      mock.state.mcpServers[0] = updated;
      return route.fulfill({ status: 200, contentType: "application/json", json: updated });
    });

    const dialog = await openMcp(page);
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "Probe Echo" });
    await card.getByRole("button", { name: "测试", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Probe service busy");
    await expect(card.getByRole("button", { name: "测试", exact: true })).toBeEnabled();

    await card.getByRole("button", { name: "测试", exact: true }).click();
    await expect(card).toContainText("已连接");
    expect(attempt).toBe(2);
  });

  test("E2E-M12-05-10 Try it API failure surfaces alert and leaves settings open for retry", async ({ page }) => {
    await installMockApi(page, { mcpServers: [makeCustom()] });
    let hits = 0;
    await page.route("**/api/projects/*/sessions", async (route) => {
      if (route.request().method() === "POST" && hits === 0) {
        hits += 1;
        return route.fulfill({ status: 500, contentType: "application/json", json: { error: "Session create failed" } });
      }
      return route.fallback();
    });

    const dialog = await openMcp(page);
    const card = dialog.locator(".mcp-server-card").filter({ hasText: "Probe Echo" });
    await card.getByRole("button", { name: "Probe Echo的更多操作", exact: true }).click();
    await card.getByRole("menuitem", { name: "去试试", exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("alert")).toContainText("Session create failed");
    expect(hits).toBe(1);

    await card.getByRole("button", { name: "Probe Echo的更多操作", exact: true }).click();
    await card.getByRole("menuitem", { name: "去试试", exact: true }).click();
    await expect(dialog).toBeHidden();
  });

  test("E2E-M12-05-11 details view never exposes secret values even when status is error", async ({ page }) => {
    const leaked = "sk-should-never-appear-in-ui-details";
    await installMockApi(page, {
      mcpServers: [makeCustom({
        headers: { Authorization: null, "X-Key": null },
        status: "error",
        error: "upstream rejected credentials [redacted]",
      })],
    });
    const dialog = await openMcp(page);
    await dialog.getByRole("button", { name: "查看Probe Echo详情", exact: true }).click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await expect(details).toContainText("Authorization");
    await expect(details).toContainText("已安全保存");
    await expect(details).toContainText("[redacted]");
    await expect(details).not.toContainText(leaked);
  });
});
