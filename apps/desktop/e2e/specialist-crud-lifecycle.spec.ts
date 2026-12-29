// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-06 L2 mocked UI lifecycle, validation, capability combination,
 *   runtime preservation, nested Escape, double-submit guard, fault recovery,
 *   missing capability repair, and built-in read-only rules in 设置 › 专家.
 * Cases: E2E-M12-06-01, E2E-M12-06-02, E2E-M12-06-03, E2E-M12-06-04, E2E-M12-06-05,
 *   E2E-M12-06-06, E2E-M12-06-07, E2E-M12-06-08, E2E-M12-06-09, E2E-M12-06-10,
 *   E2E-M12-06-11, E2E-M12-06-12, E2E-M12-06-13, E2E-M12-06-14.
 * Steps:
 *   1. Filter catalog by source tab and search query, checking counts and empty state.
 *   2. Verify built-in read-only actions and enabled toggle disabling Try it.
 *   3. Verify all vs specific capability switching and advanced runtime preservation.
 *   4. Verify nested Escape dismissal across AbilityPicker, SpecialistForm, and Detail.
 *   5. Verify whitespace-only validation, 10-example limit, and unloaded skill exclusion.
 *   6. Verify double-submit prevention, 500 save retry preserving draft, delete error handling.
 *   7. Verify missing skill & connector display and repair flow, plus toggle failure rollback.
 * Environment: Desktop mocked Chromium via apps/desktop/e2e/playwright.config.ts in zh-CN.
 * Type: mocked
 * LLM: None.
 * WebSearch: none
 * PaperSources: none
 * MCP: Mocked connectors returned by installMockApi().
 * OtherExternal: none
 * Credentials: Generated synthetic test token only.
 * CostSideEffects: In-memory mock state only; all route overrides removed automatically per page.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { GUIDE_STORAGE_KEY, TOKEN, TOKEN_STORAGE_KEY, installMockApi, type JsonRecord, type Mock } from "./fixtures.js";

const MODELS = [{ id: "model-1", model: "qwen-max", name: "Qwen Max", providerId: "provider-1" }];

function makeSpecialist(over: JsonRecord = {}): JsonRecord {
  return {
    builtIn: false,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "2026-10-01T08:00:00.000Z",
    description: "读晶体结构",
    enabled: true,
    enabledSkillIds: [],
    id: "specialist-1",
    instructions: "先读结构，再回答。",
    name: "晶体专家",
    updatedAt: "2026-10-01T08:00:00.000Z",
    ...over,
  };
}

function makeSkill(over: JsonRecord = {}): JsonRecord {
  return {
    currentRevision: 1,
    declaredVersion: "1.0.0",
    description: "按 DOI 检索文献",
    diagnostics: [],
    hash: "hash-1",
    id: "skill-1",
    name: "文献检索",
    readOnly: true,
    resourceSummary: { bytes: 10, files: 2, kinds: {} },
    source: "built-in",
    ...over,
  };
}

function makeConnector(over: JsonRecord = {}): JsonRecord {
  return {
    displayName: "PubMed",
    id: "connector-1",
    trustLevel: "bundled",
    ...over,
  };
}

async function openSpecialists(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: "专家", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "专家", exact: true })).toBeVisible();
  return dialog;
}

const detailRegion = (page: Page) => page.getByRole("region", { name: "专家详情", exact: true });
const formRegion = (page: Page, name = "编辑专家") => page.getByRole("region", { name, exact: true });

function specialistWrites(mock: Mock, method: string, path: string | RegExp) {
  const match = (entry: { path: string }) => (typeof path === "string" ? entry.path === path : path.test(entry.path));
  return mock.calls.filter((entry) => entry.method === method && match(entry));
}

test.describe("M12-06 L2 mocked specialists lifecycle", () => {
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

  test("E2E-M12-06-01 source tabs, counts, search filter, empty state, and reviewer note", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      specialists: [
        makeSpecialist({ id: "builtin-1", builtIn: true, name: "评估筛选员", description: "内置评估专家" }),
        makeSpecialist({ id: "custom-1", builtIn: false, name: "晶体分析员", description: "XRD 峰位校核" }),
        makeSpecialist({ id: "custom-2", builtIn: false, name: "光谱审查员", description: "Raman 噪声诊断" }),
      ],
    });
    const settings = await openSpecialists(page);
    await expect(settings.getByRole("tab", { name: "全部专家（3）", exact: true })).toBeVisible();
    await expect(settings.getByRole("tab", { name: "我的专家（2）", exact: true })).toBeVisible();
    await expect(settings.getByRole("tab", { name: "官方专家（1）", exact: true })).toBeVisible();
    await expect(settings.getByTestId("built-in-reviewer")).toContainText("由自动审阅使用");

    await settings.getByRole("tab", { name: "我的专家（2）", exact: true }).click();
    await expect(settings.locator(".specialist-card")).toHaveCount(2);

    await settings.getByRole("tab", { name: "官方专家（1）", exact: true }).click();
    await expect(settings.locator(".specialist-card")).toHaveCount(1);
    await expect(settings.locator(".specialist-card")).toContainText("评估筛选员");

    await settings.getByRole("tab", { name: "全部专家（3）", exact: true }).click();
    const search = settings.getByRole("searchbox", { name: "搜索", exact: true });
    await search.fill("raman");
    await expect(settings.locator(".specialist-card")).toHaveCount(1);
    await expect(settings.locator(".specialist-card")).toContainText("光谱审查员");

    await search.fill("不存在的专家XYZ");
    await expect(settings.locator(".specialist-card")).toHaveCount(0);
    await expect(settings.getByText("没有匹配的专家或能力。", { exact: true })).toBeVisible();
  });

  test("E2E-M12-06-02 built-in specialist is read-only and toggle disables Try it", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      specialists: [
        makeSpecialist({
          id: "builtin-1",
          builtIn: true,
          name: "评估筛选员",
          promptExamples: ["帮我检查实验设计"],
        }),
      ],
    });
    const settings = await openSpecialists(page);
    const card = settings.locator(".specialist-card").filter({ hasText: "评估筛选员" });
    await card.getByRole("button", { name: "「评估筛选员」的操作", exact: true }).click();
    await expect(card.getByRole("menuitem", { name: "去试试", exact: true })).toBeEnabled();
    await expect(card.getByRole("menuitem", { name: "删除", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await card.getByRole("button", { name: "查看专家「评估筛选员」", exact: true }).click();
    const detail = detailRegion(page);
    await expect(detail).toBeVisible();
    await expect(detail.getByRole("button", { name: "编辑", exact: true })).toHaveCount(0);

    const toggle = detail.getByRole("switch", { name: "评估筛选员 · 已启用", exact: true });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(detail.getByRole("button", { name: "去试试", exact: true })).toBeDisabled();
    await expect(detail.getByRole("button", { name: /帮我检查实验设计/ })).toBeDisabled();

    const puts = specialistWrites(mock, "PUT", "/api/specialists/builtin-1");
    expect(puts).toHaveLength(1);
    expect(JSON.parse(puts[0]!.body!)).toEqual({ enabled: false });
  });

  test("E2E-M12-06-03 switching capabilityAccess all <-> specific handles own lists correctly", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      connectors: [makeConnector()],
      skills: [makeSkill()],
      specialists: [
        makeSpecialist({
          capabilityAccess: "all",
          connectorIds: ["connector-1"],
          enabledSkillIds: ["skill-1"],
        }),
      ],
    });
    await openSpecialists(page);
    await page.getByRole("button", { name: "查看专家「晶体专家」", exact: true }).click();
    const detail = detailRegion(page);
    await expect(detail).toContainText("下面这些是在此基础上额外添加的");
    await expect(detail).toContainText("文献检索");
    await expect(detail).toContainText("PubMed");

    await detail.getByRole("button", { name: "编辑", exact: true }).click();
    const form = formRegion(page);
    await form.getByRole("radio", { name: /指定可用能力/u }).click();
    await expect(form).toContainText("文献检索");
    await expect(form).toContainText("PubMed");

    // Switching back to full access clears own lists inside the form.
    await form.getByRole("radio", { name: /使用全部能力/u }).click();
    await form.getByRole("button", { name: "保存", exact: true }).click();
    await expect(detail).toBeVisible();

    const puts = specialistWrites(mock, "PUT", "/api/specialists/specialist-1");
    expect(puts).toHaveLength(1);
    const body = JSON.parse(puts[0]!.body!) as Record<string, unknown>;
    expect(body).toMatchObject({ capabilityAccess: "all", enabledSkillIds: [], connectorIds: [] });
    expect("runtime" in body).toBe(false);
  });

  test("E2E-M12-06-04 editing external runtime model preserves advanced fields and switching to native clears them", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      specialists: [
        makeSpecialist({
          runtime: {
            kind: "codex",
            model: "old-model",
            fallback: false,
            timeoutSeconds: 120,
            reasoningEffort: "high",
            execution: "direct",
          },
        }),
      ],
    });
    await openSpecialists(page);
    await page.getByRole("button", { name: "查看专家「晶体专家」", exact: true }).click();
    await detailRegion(page).getByRole("button", { name: "编辑", exact: true }).click();
    const form = formRegion(page);

    await expect(form.getByRole("note")).toContainText("外部运行时只在你用该专家 ID 显式委派任务时启动");
    await form.getByLabel("模型", { exact: true }).fill("new-model");
    await form.getByRole("button", { name: "保存", exact: true }).click();
    await expect(detailRegion(page)).toContainText("new-model");

    const firstPut = JSON.parse(specialistWrites(mock, "PUT", "/api/specialists/specialist-1")[0]!.body!) as Record<string, unknown>;
    expect(firstPut.runtime).toEqual({
      kind: "codex",
      model: "new-model",
      fallback: false,
      timeoutSeconds: 120,
      reasoningEffort: "high",
      execution: "direct",
    });

    await detailRegion(page).getByRole("button", { name: "编辑", exact: true }).click();
    await form.getByLabel("运行配置", { exact: true }).selectOption("native");
    await form.getByRole("button", { name: "保存", exact: true }).click();
    await expect(detailRegion(page)).toContainText("原生");

    const secondPut = JSON.parse(specialistWrites(mock, "PUT", "/api/specialists/specialist-1")[1]!.body!) as Record<string, unknown>;
    expect(secondPut.runtime).toEqual({ kind: "native" });
  });

  test("E2E-M12-06-05 nested Escape peels AbilityPicker drawer, then form, then detail", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      skills: [makeSkill()],
      specialists: [makeSpecialist()],
    });
    const settings = await openSpecialists(page);
    await page.getByRole("button", { name: "查看专家「晶体专家」", exact: true }).click();
    await expect(detailRegion(page)).toBeVisible();

    await detailRegion(page).getByRole("button", { name: "编辑", exact: true }).click();
    const form = formRegion(page);
    await form.getByRole("radio", { name: /指定可用能力/u }).click();
    await form.getByRole("button", { name: /配置技能/u }).click();
    const drawer = page.getByRole("dialog", { name: "配置技能", exact: true });
    await expect(drawer).toBeVisible();

    // Escape closes only the drawer, keeping the editor open.
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(form).toBeVisible();

    // Escape closes the editor back to detail.
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await expect(detailRegion(page)).toBeVisible();

    // Escape closes detail back to catalog list while keeping Settings open.
    await page.keyboard.press("Escape");
    await expect(detailRegion(page)).toHaveCount(0);
    await expect(settings.locator(".specialist-card")).toHaveCount(1);
  });

  test("E2E-M12-06-06 whitespace-only required fields keep Save disabled and emit zero POSTs", async ({ page }) => {
    const mock = await installMockApi(page, { models: MODELS, specialists: [] });
    const settings = await openSpecialists(page);
    await settings.getByRole("button", { name: "新增专家", exact: true }).click();
    const form = formRegion(page, "新增专家");
    const save = form.getByRole("button", { name: "保存", exact: true });

    await form.getByLabel("专家名称", { exact: true }).fill("   ");
    await form.getByLabel("描述", { exact: true }).fill("  \t ");
    await form.getByLabel("指令", { exact: true }).fill("  \n ");
    await expect(save).toBeDisabled();

    await form.getByLabel("专家名称", { exact: true }).fill("有效名称");
    await expect(save).toBeDisabled();
    await form.getByLabel("描述", { exact: true }).fill("有效描述");
    await expect(save).toBeDisabled();
    await form.getByLabel("指令", { exact: true }).fill("   ");
    await expect(save).toBeDisabled();

    expect(specialistWrites(mock, "POST", "/api/specialists")).toHaveLength(0);
  });

  test("E2E-M12-06-07 prompt examples cap at 10 and blank examples are stripped on save", async ({ page }) => {
    const mock = await installMockApi(page, { models: MODELS, specialists: [] });
    const settings = await openSpecialists(page);
    await settings.getByRole("button", { name: "新增专家", exact: true }).click();
    const form = formRegion(page, "新增专家");

    await form.getByLabel("专家名称", { exact: true }).fill("示例上限测试");
    await form.getByLabel("描述", { exact: true }).fill("测试示例上限");
    await form.getByLabel("指令", { exact: true }).fill("执行测试。");

    const addBtn = form.getByRole("button", { name: /配置提问示例/u });
    for (let i = 1; i <= 10; i++) {
      await addBtn.click();
      await form.getByLabel(`提问示例 ${i}`, { exact: true }).fill(i === 2 ? "   " : `示例 ${i}`);
    }
    await expect(addBtn).toBeDisabled();

    await form.getByRole("button", { name: "移除 提问示例 10", exact: true }).click();
    await expect(addBtn).toBeEnabled();

    await form.getByRole("button", { name: "保存", exact: true }).click();
    await expect(detailRegion(page)).toBeVisible();
    const post = JSON.parse(specialistWrites(mock, "POST", "/api/specialists")[0]!.body!) as { promptExamples: string[] };
    expect(post.promptExamples).toEqual(["示例 1", "示例 3", "示例 4", "示例 5", "示例 6", "示例 7", "示例 8", "示例 9"]);
  });

  test("E2E-M12-06-08 AbilityPicker excludes unloaded skills with loadFailure and filters by search", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      skills: [
        makeSkill({ id: "healthy-skill", name: "健康技能", description: "正常可用", source: "user" }),
        makeSkill({ id: "broken-skill", name: "损坏技能", description: "加载失败", source: "built-in", loadFailure: "Invalid SKILL.md" }),
      ],
      specialists: [],
    });
    const settings = await openSpecialists(page);
    await settings.getByRole("button", { name: "新增专家", exact: true }).click();
    const form = formRegion(page, "新增专家");
    await form.getByRole("radio", { name: /指定可用能力/u }).click();
    await form.getByRole("button", { name: /配置技能/u }).click();

    const drawer = page.getByRole("dialog", { name: "配置技能", exact: true });
    await expect(drawer.getByText("健康技能", { exact: true })).toBeVisible();
    await expect(drawer.getByText("损坏技能", { exact: true })).toHaveCount(0);

    await drawer.getByRole("tab", { name: "官方技能", exact: true }).click();
    await expect(drawer.getByText("没有匹配的专家或能力。", { exact: true })).toBeVisible();

    await drawer.getByRole("tab", { name: "我的技能", exact: true }).click();
    await drawer.getByRole("searchbox", { name: "搜索", exact: true }).fill("健康");
    await expect(drawer.getByText("健康技能", { exact: true })).toBeVisible();
  });

  test("E2E-M12-06-09 double-clicking Save during in-flight POST emits exactly one request", async ({ page }) => {
    const mock = await installMockApi(page, { models: MODELS, specialists: [] });
    let intercepted = 0;
    await page.route("**/api/specialists", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      intercepted += 1;
      await new Promise((r) => setTimeout(r, 300));
      await route.fallback();
    });

    const settings = await openSpecialists(page);
    await settings.getByRole("button", { name: "新增专家", exact: true }).click();
    const form = formRegion(page, "新增专家");
    await form.getByLabel("专家名称", { exact: true }).fill("并发保存测试");
    await form.getByLabel("描述", { exact: true }).fill("防双击");
    await form.getByLabel("指令", { exact: true }).fill("仅提交一次。");

    const save = form.getByRole("button", { name: "保存", exact: true });
    await save.click();
    const saving = form.getByRole("button", { name: "正在保存…", exact: true });
    await expect(saving).toBeDisabled();
    await saving.click({ force: true });
    await expect(detailRegion(page)).toContainText("并发保存测试");
    expect(intercepted).toBe(1);
    expect(specialistWrites(mock, "POST", "/api/specialists")).toHaveLength(1);
  });

  test("E2E-M12-06-10 server 500 on create keeps draft intact and retry succeeds", async ({ page }) => {
    await installMockApi(page, { models: MODELS, specialists: [] });
    let failOnce = true;
    let intercepted = 0;
    await page.route("**/api/specialists", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      intercepted += 1;
      if (failOnce) {
        failOnce = false;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Internal server error" }),
        });
        return;
      }
      await route.fallback();
    });

    const settings = await openSpecialists(page);
    await settings.getByRole("button", { name: "新增专家", exact: true }).click();
    const form = formRegion(page, "新增专家");
    await form.getByLabel("专家名称", { exact: true }).fill("故障重试专家");
    await form.getByLabel("描述", { exact: true }).fill("模拟 500");
    await form.getByLabel("指令", { exact: true }).fill("保留草稿并重试。");
    await form.getByRole("button", { name: "保存", exact: true }).click();

    await expect(form.getByRole("alert")).toContainText("Internal server error");
    await expect(form.getByLabel("专家名称", { exact: true })).toHaveValue("故障重试专家");
    await expect(form.getByLabel("指令", { exact: true })).toHaveValue("保留草稿并重试。");

    await form.getByRole("button", { name: "点击重试", exact: true }).click();
    await expect(detailRegion(page)).toContainText("故障重试专家");
    expect(intercepted).toBe(2);
  });

  test("E2E-M12-06-11 delete failure shows error alert and keeps specialist intact", async ({ page }) => {
    await installMockApi(page, { models: MODELS, specialists: [makeSpecialist()] });
    let intercepted = 0;
    await page.route("**/api/specialists/specialist-1", async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      intercepted += 1;
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "Specialist is referenced by a Session or subagent and cannot be deleted" }),
      });
    });

    const settings = await openSpecialists(page);
    await page.getByRole("button", { name: "查看专家「晶体专家」", exact: true }).click();
    const detail = detailRegion(page);
    await detail.getByRole("button", { name: "「晶体专家」的操作", exact: true }).click();
    await detail.getByRole("menuitem", { name: "删除", exact: true }).click();

    const confirm = page.getByRole("dialog", { name: "删除专家「晶体专家」？", exact: true });
    await confirm.getByRole("button", { name: "删除", exact: true }).click();

    await expect(settings.getByRole("alert")).toContainText("referenced by a Session or subagent");
    await expect(detail).toContainText("晶体专家");
    expect(intercepted).toBe(1);
  });

  test("E2E-M12-06-12 missing skill shows unavailable label, blocks Save, and repair re-enables Save", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      skills: [makeSkill()],
      specialists: [
        makeSpecialist({ capabilityAccess: "specific", enabledSkillIds: ["missing-skill", "skill-1"] }),
      ],
    });
    await openSpecialists(page);
    await page.getByRole("button", { name: "查看专家「晶体专家」", exact: true }).click();
    const detail = detailRegion(page);
    await expect(detail).toContainText("不可用技能：missing-skill");

    await detail.getByRole("button", { name: "编辑", exact: true }).click();
    const form = formRegion(page);
    await expect(form.locator(".specialist-capability-card.is-missing")).toContainText("不可用技能：missing-skill");
    await expect(form.getByText("部分已选技能或 MCP 服务器已不可用。请移除不可用的条目后再保存。", { exact: true })).toBeVisible();
    await expect(form.getByRole("button", { name: "保存", exact: true })).toBeDisabled();

    await form.getByRole("button", { name: "移除 missing-skill", exact: true }).click();
    await expect(form.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
    await form.getByRole("button", { name: "保存", exact: true }).click();
    await expect(detail).toBeVisible();

    const saved = JSON.parse(specialistWrites(mock, "PUT", "/api/specialists/specialist-1")[0]!.body!) as { enabledSkillIds: string[] };
    expect(saved.enabledSkillIds).toEqual(["skill-1"]);
  });

  test("E2E-M12-06-13 missing connector labels unavailable state consistently in detail and blocks Save until removed", async ({ page }) => {
    test.fail(true, "Known bug #3017: SpecialistDetail renders removed MCP connector IDs without unavailableCapability label");
    const mock = await installMockApi(page, {
      models: MODELS,
      connectors: [makeConnector()],
      specialists: [
        makeSpecialist({ capabilityAccess: "specific", connectorIds: ["missing-mcp", "connector-1"] }),
      ],
    });
    await openSpecialists(page);
    await page.getByRole("button", { name: "查看专家「晶体专家」", exact: true }).click();
    const detail = detailRegion(page);
    await expect(detail).toContainText("不可用能力：missing-mcp");

    await detail.getByRole("button", { name: "编辑", exact: true }).click();
    const form = formRegion(page);
    await expect(form.locator(".specialist-capability-card.is-missing")).toContainText("不可用能力：missing-mcp");
    await expect(form.getByRole("button", { name: "保存", exact: true })).toBeDisabled();

    await form.getByRole("button", { name: "移除 missing-mcp", exact: true }).click();
    await expect(form.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
    await form.getByRole("button", { name: "保存", exact: true }).click();
    const saved = JSON.parse(specialistWrites(mock, "PUT", "/api/specialists/specialist-1")[0]!.body!) as { connectorIds: string[] };
    expect(saved.connectorIds).toEqual(["connector-1"]);
  });

  test("E2E-M12-06-14 toggle failure surfaces alert and leaves switch state unchanged", async ({ page }) => {
    await installMockApi(page, { models: MODELS, specialists: [makeSpecialist({ enabled: true })] });
    let intercepted = 0;
    await page.route("**/api/specialists/specialist-1", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      intercepted += 1;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Toggle write failed" }),
      });
    });

    const settings = await openSpecialists(page);
    const toggle = settings.getByRole("switch", { name: "晶体专家 · 已启用", exact: true });
    await expect(toggle).toBeChecked();
    await toggle.click();

    await expect(settings.getByRole("alert")).toContainText("Toggle write failed");
    await expect(toggle).toBeChecked();
    expect(intercepted).toBe(1);
  });
});
