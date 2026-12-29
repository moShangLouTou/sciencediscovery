// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-08 L2 mocked bulk enable/disable toggles across Skills, MCP,
 *   and Specialists plus MCP useByDefault vs enabled isolation, serialized concurrent
 *   default toggles, in-flight race locking, partial failure handling, rollback of
 *   selectionRef on 500, and reload persistence.
 * Cases: E2E-M12-08-01, E2E-M12-08-02, E2E-M12-08-03, E2E-M12-08-04, E2E-M12-08-05,
 *   E2E-M12-08-06, E2E-M12-08-07, E2E-M12-08-08, E2E-M12-08-09, E2E-M12-08-10,
 *   E2E-M12-08-11, E2E-M12-08-12, E2E-M12-08-13, E2E-M12-08-14.
 * Steps:
 *   1. Verify Skills BulkToggles only sends targets matching current tab and search.
 *   2. Verify MCP BulkToggles only updates visible custom servers and excludes built-ins.
 *   3. Verify custom MCP detail switches (启用服务 vs 默认使用) send disjoint API requests.
 *   4. Verify MCP BulkToggles buttons disable dynamically based on visible server states.
 *   5. Verify Skills row switches lock while a bulk batch request is in flight.
 *   6. Verify Specialists BulkToggles scope honors active source tab and search filter.
 *   7. Verify MCP empty/official-only views keep bulk buttons disabled with zero writes.
 *   8. Verify partial Skills batch refusals roll back only failed rows and alert reasons.
 *   9. Verify rapid concurrent built-in MCP default toggles serialize through settingsQueue.
 *   10. Verify MCP bulk and row mutations are mutually exclusive while in flight.
 *   11. Verify MCP bulk toggle continues past a 500 failure and names failed servers.
 *   12. Verify Specialists bulk toggle continues past a 500 failure on the first item.
 *   13. Verify failed built-in MCP default toggle rolls back selectionRef without dropping it later.
 *   14. Verify custom MCP enabled and useByDefault survive page reload.
 * Environment: Desktop mocked Chromium via apps/desktop/e2e/playwright.config.ts in zh-CN.
 * Type: mocked
 * LLM: None.
 * WebSearch: none
 * PaperSources: none
 * MCP: Mocked custom and built-in MCP servers via installMockApi().
 * OtherExternal: none
 * Credentials: Generated synthetic test token only.
 * CostSideEffects: In-memory mock state only; all route overrides removed automatically per page.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { GUIDE_STORAGE_KEY, TOKEN, TOKEN_STORAGE_KEY, installMockApi, type JsonRecord, type Mock } from "./fixtures.js";

const MODELS = [{ id: "model-1", model: "qwen-max", name: "Qwen Max", providerId: "provider-1" }];
const NOW = "2026-10-01T08:00:00.000Z";

function makeSkill(over: JsonRecord = {}): JsonRecord {
  return {
    currentRevision: 1,
    declaredVersion: "1.0.0",
    description: "测试技能描述",
    diagnostics: [],
    hash: "h-1",
    id: "custom-skill-1",
    name: "Custom Skill One",
    readOnly: false,
    resourceSummary: { bytes: 10, files: 1, kinds: {} },
    source: "managed",
    ...over,
  };
}

function makeMcpServer(over: JsonRecord = {}): JsonRecord {
  return {
    args: [],
    authMode: "headers",
    checkedAt: NOW,
    command: "node",
    createdAt: NOW,
    cwd: "",
    description: "自定义服务",
    enabled: true,
    env: {},
    headers: {},
    id: "mcp-1",
    name: "Alpha MCP",
    status: "ready",
    timeoutSeconds: 30,
    tools: [{ description: "echo", name: "echo" }],
    transport: "stdio",
    updatedAt: NOW,
    url: "",
    ...over,
  };
}

function makeBuiltinSource(id: string, displayName: string, description = "官方数据源"): JsonRecord {
  return {
    manifest: {
      description,
      displayName,
      id,
      publisher: "ScienceDiscovery",
      tools: { search: { description: "search", id: "search" } },
      transport: { type: "builtin" },
      version: "1.0.0",
    },
    status: {
      id,
      lastCheckedAt: NOW,
      status: "ready",
    },
  };
}

function makeSpecialist(over: JsonRecord = {}): JsonRecord {
  return {
    builtIn: false,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: NOW,
    description: "专家描述",
    enabled: true,
    enabledSkillIds: [],
    id: "spec-1",
    instructions: "遵循指令。",
    name: "专家甲",
    updatedAt: NOW,
    ...over,
  };
}

async function openSettingsSection(page: Page, label: string): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: label, exact: true }).click();
  return dialog;
}

function callsMatching(mock: Mock, method: string, path: string | RegExp) {
  return mock.calls.filter((call) => {
    if (call.method !== method) return false;
    return typeof path === "string" ? call.path === path : path.test(call.path);
  });
}

test.describe("M12-08 L2 mocked bulk toggles and MCP defaults", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(
      ([tokenKey, tokenValue, guideKey, localeKey]) => {
        window.localStorage.setItem(tokenKey, tokenValue);
        window.localStorage.setItem(guideKey, "1");
        window.localStorage.setItem(localeKey, "zh-CN");
      },
      [TOKEN_STORAGE_KEY, TOKEN, GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY] as const,
    );
  });

  test("E2E-M12-08-01 skills BulkToggles only sends targets matching current tab and search", async ({ page }) => {
    const batchPayloads: Array<{ enabled: boolean; targets: Array<{ name?: string; skillId?: string }> }> = [];
    await installMockApi(page, {
      jiuwenSwarmSkills: [],
      models: MODELS,
      skills: [
        makeSkill({ id: "official-1", name: "official-skill", readOnly: true, source: "built-in" }),
        makeSkill({ id: "mine-1", name: "mine-alpha", source: "managed", description: "XRD 峰位" }),
        makeSkill({ id: "mine-2", name: "mine-beta", source: "managed", description: "文献汇总" }),
      ],
    });
    await page.route("**/api/jiuwenswarm/skills-batch", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      batchPayloads.push(route.request().postDataJSON());
      return route.fallback();
    });

    const dialog = await openSettingsSection(page, "技能");
    await dialog.getByRole("tab", { name: /^我的技能/ }).click();
    await dialog.getByRole("searchbox").fill("alpha");
    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();

    await expect.poll(() => batchPayloads.length).toBe(1);
    expect(batchPayloads[0]!.enabled).toBe(false);
    expect(batchPayloads[0]!.targets).toHaveLength(1);
    expect(batchPayloads[0]!.targets[0]).toMatchObject({ skillId: "mine-1" });
  });

  test("E2E-M12-08-02 MCP BulkToggles updates only visible custom servers and excludes built-ins", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [
        makeMcpServer({ id: "mcp-a", name: "Alpha MCP", description: "光谱解析", enabled: true }),
        makeMcpServer({ id: "mcp-b", name: "Beta MCP", description: "文献检出", enabled: true }),
      ],
      mcpSources: [makeBuiltinSource("pubmed", "PubMed", "光谱文献库")],
      models: MODELS,
      overrides: { enabledConnectorIds: ["pubmed"] },
    });

    const dialog = await openSettingsSection(page, "MCP");
    await expect(dialog.locator(".mcp-bulk-hint")).toContainText("仅影响当前显示的自定义服务");
    await dialog.getByRole("searchbox").fill("光谱");
    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();

    await expect.poll(() => callsMatching(mock, "PUT", "/api/mcp/servers/mcp-a").length).toBe(1);
    expect(callsMatching(mock, "PUT", "/api/mcp/servers/mcp-b")).toHaveLength(0);
    expect(callsMatching(mock, "PUT", "/api/settings")).toHaveLength(0);
    await expect(dialog.getByRole("switch", { name: "PubMed · 默认使用", exact: true })).toBeChecked();
  });

  test("E2E-M12-08-03 custom MCP detail keeps enableService and useByDefault switches disjoint", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [makeMcpServer({ id: "mcp-a", name: "Alpha MCP", enabled: true })],
      models: MODELS,
      overrides: { enabledConnectorIds: [] },
    });

    const dialog = await openSettingsSection(page, "MCP");
    await dialog.locator(".mcp-server-card").filter({ hasText: "Alpha MCP" }).locator("button.mcp-card-identity").click();
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await expect(details).toBeVisible();

    const defaultSwitch = details.getByRole("switch", { name: "默认使用", exact: true });
    await defaultSwitch.click();
    await expect.poll(() => callsMatching(mock, "PUT", "/api/settings").length).toBe(1);
    expect(callsMatching(mock, "PUT", "/api/mcp/servers/mcp-a")).toHaveLength(0);
    expect(JSON.parse(callsMatching(mock, "PUT", "/api/settings")[0]!.body ?? "{}").enabledConnectorIds).toContain("mcp-a");

    const enableSwitch = details.getByRole("switch", { name: "Alpha MCP · 启用服务", exact: true });
    await enableSwitch.click();
    await expect.poll(() => callsMatching(mock, "PUT", "/api/mcp/servers/mcp-a").length).toBe(1);
    expect(callsMatching(mock, "PUT", "/api/settings")).toHaveLength(1);
    expect(JSON.parse(callsMatching(mock, "PUT", "/api/mcp/servers/mcp-a")[0]!.body ?? "{}").enabled).toBe(false);
  });

  test("E2E-M12-08-04 MCP BulkToggles buttons disable dynamically based on visible custom server states", async ({ page }) => {
    await installMockApi(page, {
      mcpServers: [makeMcpServer({ id: "mcp-a", name: "Alpha MCP", enabled: true })],
      mcpSources: [makeBuiltinSource("pubmed", "PubMed")],
      models: MODELS,
    });

    const dialog = await openSettingsSection(page, "MCP");
    const enableAll = dialog.getByRole("button", { name: "一键启用", exact: true });
    const disableAll = dialog.getByRole("button", { name: "一键关闭", exact: true });

    await expect(enableAll).toBeDisabled();
    await expect(disableAll).toBeEnabled();

    await disableAll.click();
    await expect(enableAll).toBeEnabled();
    await expect(disableAll).toBeDisabled();

    await dialog.getByRole("tab", { name: /^官方MCP/ }).click();
    await expect(enableAll).toBeDisabled();
    await expect(disableAll).toBeDisabled();
  });

  test("E2E-M12-08-05 skills row switches lock while bulk skills-batch write is in flight", async ({ page }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const mock = await installMockApi(page, {
      jiuwenSwarmSkills: [],
      models: MODELS,
      skills: [
        makeSkill({ id: "mine-1", name: "mine-alpha", source: "managed" }),
        makeSkill({ id: "mine-2", name: "mine-beta", source: "managed" }),
      ],
    });
    let intercepted = 0;
    await page.route("**/api/jiuwenswarm/skills-batch", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      intercepted += 1;
      await gate;
      return route.fallback();
    });

    try {
      const dialog = await openSettingsSection(page, "技能");
      await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();
      await expect.poll(() => intercepted).toBe(1);
      await expect(dialog.getByRole("button", { name: "一键启用", exact: true })).toBeDisabled();
      await expect(dialog.getByRole("button", { name: "一键关闭", exact: true })).toBeDisabled();
      await expect(dialog.getByRole("switch", { name: /mine-alpha/ })).toBeDisabled();
      await expect(dialog.getByRole("switch", { name: /mine-beta/ })).toBeDisabled();
      expect(callsMatching(mock, "PUT", /^\/api\/jiuwenswarm\/skills/)).toHaveLength(0);
    } finally {
      release();
      await page.unroute("**/api/jiuwenswarm/skills-batch").catch(() => undefined);
    }
  });

  test("E2E-M12-08-06 specialists BulkToggles should honor active tab and search filter", async ({ page }) => {
    test.fail(true, "Known bug #3036: Specialists.tsx:93-98 iterates all specialists instead of active tab/search filter");
    const mock = await installMockApi(page, {
      models: MODELS,
      specialists: [
        makeSpecialist({ id: "spec-official", builtIn: true, name: "官方评审", enabled: true }),
        makeSpecialist({ id: "spec-custom", builtIn: false, name: "我的专家甲", enabled: true }),
      ],
    });

    const dialog = await openSettingsSection(page, "专家");
    await dialog.getByRole("tab", { name: /^我的专家/ }).click();
    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();

    await expect.poll(() => callsMatching(mock, "PUT", "/api/specialists/spec-custom").length).toBe(1);
    expect(
      callsMatching(mock, "PUT", "/api/specialists/spec-official"),
      "bulk toggle on 我的专家 tab must not mutate hidden official specialists",
    ).toHaveLength(0);
  });

  test("E2E-M12-08-07 MCP empty search keeps BulkToggles disabled and emits zero writes", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [makeMcpServer({ id: "mcp-a", name: "Alpha MCP", enabled: true })],
      models: MODELS,
    });

    const dialog = await openSettingsSection(page, "MCP");
    await dialog.getByRole("searchbox").fill("不存在的服务");
    await expect(dialog.getByRole("button", { name: "一键启用", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "一键关闭", exact: true })).toBeDisabled();
    expect(callsMatching(mock, "PUT", /^\/api\/mcp\/servers/)).toHaveLength(0);
  });

  test("E2E-M12-08-08 skills batch partial refusal rolls back only failed row and shows reason", async ({ page }) => {
    await installMockApi(page, {
      jiuwenSwarmSkills: [],
      models: MODELS,
      skillBatchFailures: ["mine-2"],
      skills: [
        makeSkill({ id: "mine-1", name: "mine-ok", source: "managed" }),
        makeSkill({ id: "mine-2", name: "mine-fail", source: "managed" }),
      ],
    });

    const dialog = await openSettingsSection(page, "技能");
    await dialog.getByRole("button", { name: "一键启用", exact: true }).click();

    await expect(dialog.getByRole("alert")).toContainText("mine-fail");
    await expect(dialog.getByRole("switch", { name: /mine-ok/ })).toBeChecked();
    await expect(dialog.getByRole("switch", { name: /mine-fail/ })).not.toBeChecked();
  });

  test("E2E-M12-08-09 concurrent built-in MCP default toggles serialize through settingsQueue without lost update", async ({ page }) => {
    const settingsPayloads: Array<{ enabledConnectorIds?: string[] }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    await installMockApi(page, {
      mcpSources: [
        makeBuiltinSource("pubmed", "PubMed"),
        makeBuiltinSource("arxiv", "arXiv"),
      ],
      models: MODELS,
      overrides: { enabledConnectorIds: [] },
    });
    await page.route("**/api/settings", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const body = route.request().postDataJSON() as { enabledConnectorIds?: string[] };
      settingsPayloads.push(body);
      if (settingsPayloads.length === 1) await firstGate;
      return route.fallback();
    });

    try {
      const dialog = await openSettingsSection(page, "MCP");
      const pubmedSwitch = dialog.getByRole("switch", { name: "PubMed · 默认使用", exact: true });
      const arxivSwitch = dialog.getByRole("switch", { name: "arXiv · 默认使用", exact: true });

      await pubmedSwitch.click();
      await expect.poll(() => settingsPayloads.length).toBe(1);
      await arxivSwitch.click();
      releaseFirst();

      await expect.poll(() => settingsPayloads.length).toBe(2);
      expect(settingsPayloads[0]!.enabledConnectorIds).toContain("pubmed");
      expect(settingsPayloads[1]!.enabledConnectorIds).toEqual(expect.arrayContaining(["pubmed", "arxiv"]));
    } finally {
      releaseFirst();
      await page.unroute("**/api/settings").catch(() => undefined);
    }
  });

  test("E2E-M12-08-10 MCP bulk and single-row mutations are mutually exclusive while in flight", async ({ page }) => {
    test.fail(true, "Known bug #3038: McpServers.tsx:680 omits batchPending from custom MCP card switchDisabled");
    let releaseBulk!: () => void;
    const bulkGate = new Promise<void>((resolve) => { releaseBulk = resolve; });
    let intercepted = 0;
    await installMockApi(page, {
      mcpServers: [
        makeMcpServer({ id: "mcp-a", name: "Alpha MCP", enabled: true }),
        makeMcpServer({ id: "mcp-b", name: "Beta MCP", enabled: true }),
      ],
      models: MODELS,
    });
    await page.route("**/api/mcp/servers/mcp-a", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      intercepted += 1;
      await bulkGate;
      return route.fallback();
    });

    try {
      const dialog = await openSettingsSection(page, "MCP");
      await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();
      await expect.poll(() => intercepted).toBe(1);
      await expect(dialog.getByRole("button", { name: "一键启用", exact: true })).toBeDisabled();
      await expect(dialog.getByRole("button", { name: "一键关闭", exact: true })).toBeDisabled();
      await expect(dialog.getByRole("switch", { name: "Beta MCP · 启用服务", exact: true })).toBeDisabled();
      releaseBulk();
      await expect(dialog.getByRole("switch", { name: "Alpha MCP · 启用服务", exact: true })).not.toBeChecked();
      await expect(dialog.getByRole("switch", { name: "Beta MCP · 启用服务", exact: true })).not.toBeChecked();
    } finally {
      releaseBulk();
      await page.unroute("**/api/mcp/servers/mcp-a").catch(() => undefined);
    }
  });

  test("E2E-M12-08-11 MCP bulk toggle continues past a 500 failure and names failed servers", async ({ page }) => {
    await installMockApi(page, {
      mcpServers: [
        makeMcpServer({ id: "mcp-a", name: "Alpha MCP", enabled: false }),
        makeMcpServer({ id: "mcp-b", name: "Beta MCP", enabled: false }),
        makeMcpServer({ id: "mcp-c", name: "Gamma MCP", enabled: false }),
      ],
      models: MODELS,
    });
    let failCount = 0;
    await page.route("**/api/mcp/servers/mcp-a", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      failCount += 1;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Alpha write failed" }),
      });
    });

    try {
      const dialog = await openSettingsSection(page, "MCP");
      await dialog.getByRole("button", { name: "一键启用", exact: true }).click();

      await expect.poll(() => failCount).toBe(1);
      await expect(dialog.getByRole("alert")).toContainText("Alpha MCP");
      await expect(dialog.getByRole("switch", { name: "Alpha MCP · 启用服务", exact: true })).not.toBeChecked();
      await expect(dialog.getByRole("switch", { name: "Beta MCP · 启用服务", exact: true })).toBeChecked();
      await expect(dialog.getByRole("switch", { name: "Gamma MCP · 启用服务", exact: true })).toBeChecked();
    } finally {
      await page.unroute("**/api/mcp/servers/mcp-a").catch(() => undefined);
    }
  });

  test("E2E-M12-08-12 specialists bulk toggle should continue past a 500 failure on first item", async ({ page }) => {
    test.fail(true, "Known bug #3037: Specialists.tsx:93-98 aborts sequential loop on first error instead of updating remaining items");
    const mock = await installMockApi(page, {
      models: MODELS,
      specialists: [
        makeSpecialist({ id: "spec-a", name: "专家甲", enabled: true }),
        makeSpecialist({ id: "spec-b", name: "专家乙", enabled: true }),
        makeSpecialist({ id: "spec-c", name: "专家丙", enabled: true }),
      ],
    });
    let failCount = 0;
    await page.route("**/api/specialists/spec-a", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      failCount += 1;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "First specialist failed" }),
      });
    });

    try {
      const dialog = await openSettingsSection(page, "专家");
      await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();

      await expect.poll(() => failCount).toBe(1);
      await expect(dialog.getByRole("alert")).toBeVisible();
      expect(
        callsMatching(mock, "PUT", "/api/specialists/spec-b").length,
        "bulk toggle must continue updating remaining specialists after item 1 fails",
      ).toBe(1);
      expect(callsMatching(mock, "PUT", "/api/specialists/spec-c").length).toBe(1);
    } finally {
      await page.unroute("**/api/specialists/spec-a").catch(() => undefined);
    }
  });

  test("E2E-M12-08-13 failed built-in MCP default-off rolls back selectionRef without dropping it on next toggle", async ({ page }) => {
    const payloads: Array<{ enabledConnectorIds?: string[] }> = [];
    await installMockApi(page, {
      mcpSources: [
        makeBuiltinSource("pubmed", "PubMed"),
        makeBuiltinSource("arxiv", "arXiv"),
      ],
      models: MODELS,
      overrides: { enabledConnectorIds: ["pubmed"] },
    });
    let failNext = true;
    await page.route("**/api/settings", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const body = route.request().postDataJSON() as { enabledConnectorIds?: string[] };
      payloads.push(body);
      if (failNext) {
        failNext = false;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Cannot disable pubmed" }),
        });
        return;
      }
      return route.fallback();
    });

    try {
      const dialog = await openSettingsSection(page, "MCP");
      const pubmedSwitch = dialog.getByRole("switch", { name: "PubMed · 默认使用", exact: true });
      const arxivSwitch = dialog.getByRole("switch", { name: "arXiv · 默认使用", exact: true });

      await pubmedSwitch.click();
      await expect(dialog.getByRole("alert")).toContainText("Cannot disable pubmed");
      await expect(pubmedSwitch).toBeChecked();

      await arxivSwitch.click();
      await expect.poll(() => payloads.length).toBe(2);
      expect(payloads[1]!.enabledConnectorIds).toEqual(expect.arrayContaining(["pubmed", "arxiv"]));
    } finally {
      await page.unroute("**/api/settings").catch(() => undefined);
    }
  });

  test("E2E-M12-08-14 custom MCP enabled and useByDefault survive page reload", async ({ page }) => {
    await installMockApi(page, {
      mcpServers: [makeMcpServer({ id: "mcp-a", name: "Alpha MCP", enabled: false })],
      models: MODELS,
      overrides: { enabledConnectorIds: [] },
    });

    let dialog = await openSettingsSection(page, "MCP");
    await dialog.locator(".mcp-server-card").filter({ hasText: "Alpha MCP" }).locator("button.mcp-card-identity").click();
    let details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await details.getByRole("switch", { name: "Alpha MCP · 启用服务", exact: true }).click();
    await details.getByRole("switch", { name: "默认使用", exact: true }).click();

    await page.reload();
    dialog = await openSettingsSection(page, "MCP");
    await dialog.locator(".mcp-server-card").filter({ hasText: "Alpha MCP" }).locator("button.mcp-card-identity").click();
    details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    await expect(details.getByRole("switch", { name: "Alpha MCP · 启用服务", exact: true })).toBeChecked();
    await expect(details.getByRole("switch", { name: "默认使用", exact: true })).toBeChecked();
  });
});
