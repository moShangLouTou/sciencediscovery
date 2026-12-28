// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-01 skill catalog, search, detail view, file tree, lazy resource
 *   reading, scope tabs, single/bulk switches, backend gating (Hyperbot unsupported &
 *   native), concurrency locking, fault recovery, built-in read-only permissions, and
 *   reload persistence in the Desktop UI.
 * Cases: E2E-M12-01-01, E2E-M12-01-02, E2E-M12-01-03, E2E-M12-01-04, E2E-M12-01-05,
 *   E2E-M12-01-06, E2E-M12-01-07, E2E-M12-01-08, E2E-M12-01-09, E2E-M12-01-10,
 *   E2E-M12-01-11, E2E-M12-01-12, E2E-M12-01-13, E2E-M12-01-14.
 * Steps:
 *   1. Seed isolated mocked API state with built-in, managed, and backend-only skills.
 *   2. Exercise Settings > Skills tabs, literal name-only search, clear button, empty
 *      and no-match states, detail Basic/Files tabs, lazy resource reads, copy action,
 *      unresolved package links, and resource error rendering.
 *   3. Exercise single and bulk switches, Hyperbot unswitchable & native read-only gates,
 *      in-flight toggle disabling, switch list 502 retry, single toggle rollback, partial
 *      bulk failure rollback, built-in menu/detail immutability, and reload persistence.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; viewport 1440x900; zh-CN.
 * Type: mocked
 * LLM: none; no model call is made.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none; installMockApi answers every /api/ request.
 * Credentials: none beyond the fixture's local token.
 * CostSideEffects: none; local in-memory fixtures only.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  type JsonRecord,
} from "./fixtures.js";

function makeCatalogSkill(overrides: Partial<JsonRecord> & { id: string; name?: string; source?: "built-in" | "managed" }): JsonRecord {
  const source = overrides.source ?? "built-in";
  return {
    currentRevision: 1,
    declaredVersion: "1.0.0",
    description: `Description for ${overrides.id}`,
    diagnostics: [],
    hash: `hash-${overrides.id}`,
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    readOnly: source === "built-in",
    resourceSummary: { bytes: 0, files: 0, kinds: { asset: 0, other: 0, reference: 0, script: 0 } },
    source,
    version: "1.0.0",
    ...overrides,
  };
}

function makeBackendSkill(overrides: Partial<JsonRecord> & { name: string }): JsonRecord {
  return {
    description: `Backend description for ${overrides.name}`,
    enabled: true,
    source: "sciencediscovery",
    ...overrides,
  };
}

async function openSkillsSettings(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  await page.locator(".rail").getByRole("button", { name: "技能", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "技能", exact: true })).toBeVisible();
  return dialog;
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(
    ([tokenKey, token, localeKey]) => {
      localStorage.setItem(tokenKey, token);
      localStorage.setItem(localeKey, "zh-CN");
    },
    [TOKEN_STORAGE_KEY, TOKEN, LOCALE_STORAGE_KEY] as const,
  );
});

test.describe("M12-01 skill catalog, search, detail and switches (L2 mocked)", { tag: "@mocked" }, () => {
  test("E2E-M12-01-01 scope tabs count and classify built-in, managed, and backend-only skills accurately", async ({ page }) => {
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({ id: "builtin-alpha", source: "built-in", description: "Official catalog skill" }),
        makeCatalogSkill({ id: "managed-beta", source: "managed", description: "User managed skill" }),
      ],
      jiuwenSwarmSkills: [
        makeBackendSkill({ name: "builtin-alpha", skillId: "builtin-alpha", source: "sciencediscovery", enabled: true }),
        makeBackendSkill({ name: "managed-beta", skillId: "managed-beta", source: "sciencediscovery", enabled: false }),
        makeBackendSkill({ name: "backend-only-gamma", source: "builtin", description: "Backend bundled only", enabled: true }),
      ],
    });

    const dialog = await openSkillsSettings(page);
    const tabs = dialog.getByRole("tablist", { name: "技能分类", exact: true });
    await expect(tabs.getByRole("tab", { name: "全部技能（3）", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(tabs.getByRole("tab", { name: "我的技能（1）", exact: true })).toBeVisible();
    await expect(tabs.getByRole("tab", { name: "官方技能（2）", exact: true })).toBeVisible();

    const cards = dialog.locator("article.skill-card");
    await expect(cards).toHaveCount(3);

    const builtinCard = cards.filter({ hasText: "builtin-alpha" });
    await expect(builtinCard.locator(".skill-card-tag")).toHaveText("内置");
    await expect(builtinCard.locator("button.settings-card-main")).toBeVisible();
    await expect(builtinCard.getByRole("switch", { name: "启用或停用「builtin-alpha」", exact: true })).toBeChecked();

    const managedCard = cards.filter({ hasText: "managed-beta" });
    await expect(managedCard.locator(".skill-card-tag")).toHaveText("外部");
    await expect(managedCard.getByRole("switch", { name: "启用或停用「managed-beta」", exact: true })).not.toBeChecked();

    const backendOnlyCard = cards.filter({ hasText: "backend-only-gamma" });
    await expect(backendOnlyCard.locator(".skill-card-tag")).toHaveText("内置");
    await expect(backendOnlyCard.locator(".settings-card-main.is-static")).toBeVisible();
    await expect(backendOnlyCard.getByRole("switch", { name: "启用或停用「backend-only-gamma」", exact: true })).toBeChecked();
    await expect(backendOnlyCard.getByRole("button")).toHaveCount(0);

    await tabs.getByRole("tab", { name: "我的技能（1）", exact: true }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText("managed-beta");

    await tabs.getByRole("tab", { name: "官方技能（2）", exact: true }).click();
    await expect(cards).toHaveCount(2);
    await expect(cards.filter({ hasText: "builtin-alpha" })).toHaveCount(1);
    await expect(cards.filter({ hasText: "backend-only-gamma" })).toHaveCount(1);
  });

  test("E2E-M12-01-02 search matches names case-insensitively, highlights hits, ignores descriptions, and clears cleanly", async ({ page }) => {
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({ id: "alpha-tool", description: "Contains unique-desc-keyword inside prose only" }),
        makeCatalogSkill({ id: "beta-Alpha-kit", source: "managed", description: "Helper kit" }),
      ],
      jiuwenSwarmSkills: [
        makeBackendSkill({ name: "alpha-tool", skillId: "alpha-tool", enabled: true }),
        makeBackendSkill({ name: "beta-Alpha-kit", skillId: "beta-Alpha-kit", enabled: true }),
      ],
    });

    const dialog = await openSkillsSettings(page);
    const search = dialog.getByRole("searchbox", { name: "搜索技能", exact: true });
    await search.fill("alpha");

    const cards = dialog.locator("article.skill-card");
    await expect(cards).toHaveCount(2);
    await expect(cards.filter({ hasText: "alpha-tool" }).locator("mark.skill-card-hit")).toHaveText("alpha");
    await expect(cards.filter({ hasText: "beta-Alpha-kit" }).locator("mark.skill-card-hit")).toHaveText("Alpha");

    // Description-only words must not keep a package in search results.
    await search.fill("unique-desc-keyword");
    await expect(cards).toHaveCount(0);
    await expect(dialog.locator(".settings-empty")).toHaveText("没有匹配的技能。");

    await dialog.getByRole("button", { name: "清空搜索", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await expect(cards).toHaveCount(2);
  });

  test("E2E-M12-01-03 detail view renders basic metadata, sorted file tree, lazy resource read, and copy feedback", async ({ page }) => {
    const skillId = "detail-demo";
    const guideText = "# Guide Heading\n\nLazy loaded guide content.";
    const scriptText = "print('hello from script')";
    let resourceHits = 0;

    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({
          id: skillId,
          source: "managed",
          description: "Short catalog description",
          resourceSummary: { bytes: 80, files: 3, kinds: { asset: 0, other: 1, reference: 1, script: 1 } },
        }),
      ],
      jiuwenSwarmSkills: [
        makeBackendSkill({ name: skillId, skillId, enabled: true }),
      ],
    });

    await page.route(`**/api/skills/${skillId}`, (route) => route.request().method() === "GET"
      ? route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...makeCatalogSkill({ id: skillId, source: "managed", description: "Short catalog description" }),
          frontmatter: {
            name: skillId,
            description: "Short catalog description",
            version: "2.0.0",
            license: "Apache-2.0",
            compatibility: "Python 3.11+",
            "allowed-tools": ["read_file", "run_shell"],
          },
          instructions: "## Workflow\n\nSee [the guide](references/guide.md) for steps.",
          resources: [
            { path: "scripts/run.py", kind: "script", size: scriptText.length, hash: "h-script" },
            { path: "references/guide.md", kind: "reference", size: guideText.length, hash: "h-guide" },
            { path: "README.txt", kind: "other", size: 12, hash: "h-readme" },
          ],
        }),
      })
      : route.fallback());

    await page.route(`**/api/skills/${skillId}/resources/**`, (route) => {
      resourceHits += 1;
      const encoded = route.request().url().split(`/api/skills/${skillId}/resources/`)[1] ?? "";
      const decoded = decodeURIComponent(encoded);
      if (decoded === "references/guide.md") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ skillId, path: decoded, revision: 1, size: guideText.length, hash: "h-guide", content: guideText }),
        });
      }
      if (decoded === "scripts/run.py") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ skillId, path: decoded, revision: 1, size: scriptText.length, hash: "h-script", content: scriptText }),
        });
      }
      return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Skill resource not found" }) });
    });

    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const dialog = await openSkillsSettings(page);
    await dialog.locator("article.skill-card").filter({ hasText: skillId }).locator("button.settings-card-main").click();

    const detail = dialog.locator(".skill-detail-page");
    await expect(detail.getByRole("tab", { name: "基本信息", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(detail.locator(".skill-detail-doc")).toContainText("Workflow");

    const metaCard = detail.locator(".skill-detail-meta-card");
    await expect(metaCard).toContainText("许可证");
    await expect(metaCard).toContainText("Apache-2.0");
    await expect(metaCard).toContainText("兼容性");
    await expect(metaCard).toContainText("Python 3.11+");
    await expect(metaCard).toContainText("Allowed tools");
    await expect(metaCard).toContainText("read_file, run_shell");
    // name / description / version are excluded from the metadata fact card.
    await expect(metaCard).not.toContainText("2.0.0");

    // Clicking a relative package link jumps to 技能详情 and lazy-loads that resource.
    await detail.getByRole("link", { name: "the guide" }).click();
    await expect(detail.getByRole("tab", { name: "技能详情", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(detail.locator(".skill-file-head h4")).toHaveText("references/guide.md");
    await expect(detail.locator(".skill-file-doc")).toContainText("Lazy loaded guide content.");
    expect(resourceHits).toBe(1);

    // File tree ordering: SKILL.md -> root files -> sorted folders.
    const topRows = detail.locator(".skill-file-tree-list > li > button");
    await expect(topRows.nth(0)).toContainText("SKILL.md");
    await expect(topRows.nth(1)).toContainText("README.txt");
    await expect(topRows.nth(2)).toContainText("references");
    await expect(topRows.nth(3)).toContainText("scripts");

    await detail.locator(".skill-file-tree-list").getByRole("button", { name: "run.py", exact: true }).click();
    await expect(detail.locator(".skill-file-pre")).toHaveText(scriptText);
    expect(resourceHits).toBe(2);

    await detail.getByRole("button", { name: "复制", exact: true }).click();
    await expect(detail.getByRole("status")).toHaveText("已复制");
  });

  test("E2E-M12-01-04 list and detail switches stay synchronized and send exact PUT payloads", async ({ page }) => {
    const payloads: Array<{ url: string; body: unknown }> = [];
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "sync-skill", source: "managed" })],
      jiuwenSwarmSkills: [makeBackendSkill({ name: "sync-skill", skillId: "sync-skill", enabled: true })],
    });
    await page.route("**/api/jiuwenswarm/skills-by-id/sync-skill", async (route) => {
      payloads.push({ url: route.request().url(), body: JSON.parse(route.request().postData() ?? "{}") });
      await route.fallback();
    });

    const dialog = await openSkillsSettings(page);
    const listSwitch = dialog.getByRole("switch", { name: "启用或停用「sync-skill」", exact: true });
    await listSwitch.click();
    await expect(listSwitch).not.toBeChecked();
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.body).toEqual({ enabled: false });

    await dialog.locator("article.skill-card").locator("button.settings-card-main").click();
    const detailSwitch = dialog.locator(".skill-detail-page").getByRole("switch", { name: "启用或停用「sync-skill」", exact: true });
    await expect(detailSwitch).not.toBeChecked();
    await expect(dialog.locator(".skill-detail-toggle")).toContainText("已停用");

    await detailSwitch.click();
    await expect(detailSwitch).toBeChecked();
    await expect(dialog.locator(".skill-detail-toggle")).toContainText("已启用");
    expect(payloads).toHaveLength(2);
    expect(payloads[1]?.body).toEqual({ enabled: true });

    await dialog.getByRole("button", { name: "返回技能列表", exact: true }).click();
    await expect(dialog.getByRole("switch", { name: "启用或停用「sync-skill」", exact: true })).toBeChecked();
  });

  test("E2E-M12-01-05 bulk toggle only targets currently visible scoped rows in a single batch PUT", async ({ page }) => {
    const batchPayloads: Array<{ enabled: boolean; targets: Array<{ name?: string; skillId?: string }> }> = [];
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({ id: "off-one", source: "built-in" }),
        makeCatalogSkill({ id: "mine-one", source: "managed" }),
        makeCatalogSkill({ id: "mine-two", source: "managed" }),
      ],
      jiuwenSwarmSkills: [
        makeBackendSkill({ name: "off-one", skillId: "off-one", enabled: true }),
        makeBackendSkill({ name: "mine-one", skillId: "mine-one", enabled: true }),
        makeBackendSkill({ name: "mine-two", skillId: "mine-two", enabled: true }),
      ],
    });
    await page.route("**/api/jiuwenswarm/skills-batch", async (route) => {
      batchPayloads.push(JSON.parse(route.request().postData() ?? "{}"));
      await route.fallback();
    });

    const dialog = await openSkillsSettings(page);
    await dialog.getByRole("tab", { name: "我的技能（2）", exact: true }).click();
    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();

    expect(batchPayloads).toHaveLength(1);
    expect(batchPayloads[0]?.enabled).toBe(false);
    expect(batchPayloads[0]?.targets.map((t) => t.skillId).sort()).toEqual(["mine-one", "mine-two"]);

    await expect(dialog.getByRole("switch", { name: "启用或停用「mine-one」", exact: true })).not.toBeChecked();
    await expect(dialog.getByRole("switch", { name: "启用或停用「mine-two」", exact: true })).not.toBeChecked();

    // Official skill outside the active scope tab remains untouched.
    await dialog.getByRole("tab", { name: "官方技能（1）", exact: true }).click();
    await expect(dialog.getByRole("switch", { name: "启用或停用「off-one」", exact: true })).toBeChecked();
  });

  test("E2E-M12-01-06 Hyperbot hides switch on unstaged skill and excludes it from bulk; native disables switches", async ({ page }) => {
    const batchTargets: Array<Array<{ name?: string; skillId?: string }>> = [];
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({ id: "hb-staged", source: "managed" }),
        makeCatalogSkill({ id: "hb-skipped", source: "managed" }),
      ],
    });
    let backend: "hyperbot" | "native" = "hyperbot";
    await page.route("**/api/jiuwenswarm/skills", (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(backend === "hyperbot"
          ? { backend: "hyperbot", skills: [makeBackendSkill({ name: "hb-staged", skillId: "hb-staged", enabled: true })] }
          : { backend: "native", skills: [] }),
      });
    });
    await page.route("**/api/jiuwenswarm/skills-batch", async (route) => {
      const parsed = JSON.parse(route.request().postData() ?? "{}") as { targets: Array<{ name?: string; skillId?: string }> };
      batchTargets.push(parsed.targets);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: false, results: parsed.targets.map((t) => ({ ...t, ok: true })) }),
      });
    });

    const dialog = await openSkillsSettings(page);
    const skippedCard = dialog.locator("article.skill-card").filter({ hasText: "hb-skipped" });
    await expect(skippedCard.getByRole("switch")).toHaveCount(0);
    await expect(skippedCard.locator(".row-note")).toHaveText("Hyperbot 后端不会加载此技能。");

    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();
    expect(batchTargets).toHaveLength(1);
    expect(batchTargets[0]?.map((t) => t.skillId)).toEqual(["hb-staged"]);

    // Detail page also omits the toggle for an unstaged Hyperbot package.
    await skippedCard.locator("button.settings-card-main").click();
    await expect(dialog.locator(".skill-detail-page").getByRole("switch")).toHaveCount(0);

    // Native backend hides bulk toggles, shows hint, and disables row switches.
    backend = "native";
    await page.reload();
    const nativeDialog = await openSkillsSettings(page);
    await expect(nativeDialog.locator(".row-note").first()).toContainText("当前执行器不是 JiuwenSwarm");
    await expect(nativeDialog.getByRole("button", { name: "一键关闭", exact: true })).toHaveCount(0);
    await expect(nativeDialog.getByRole("switch", { name: "启用或停用「hb-staged」", exact: true })).toBeDisabled();
  });

  test("E2E-M12-01-07 search escapes regex metacharacters, handles Unicode names, and distinguishes empty scope vs no match", async ({ page }) => {
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({ id: "special-pkg", name: "a.(b)[c]+科研", source: "built-in" }),
      ],
      jiuwenSwarmSkills: [
        makeBackendSkill({ name: "a.(b)[c]+科研", skillId: "special-pkg", enabled: true }),
      ],
    });

    const dialog = await openSkillsSettings(page);
    const search = dialog.getByRole("searchbox", { name: "搜索技能", exact: true });
    await search.fill(".(b)[c]+");
    await expect(dialog.locator("article.skill-card")).toHaveCount(1);
    await expect(dialog.locator("mark.skill-card-hit")).toHaveText(".(b)[c]+");

    await search.fill("科研");
    await expect(dialog.locator("mark.skill-card-hit")).toHaveText("科研");

    await search.fill("not-present");
    await expect(dialog.locator(".settings-empty")).toHaveText("没有匹配的技能。");

    await dialog.getByRole("button", { name: "清空搜索", exact: true }).click();
    await dialog.getByRole("tab", { name: "我的技能（0）", exact: true }).click();
    await expect(dialog.locator(".settings-empty")).toHaveText("这个分类下还没有技能。");
  });

  test("E2E-M12-01-08 detail view handles empty instructions, folder collapse, and resource read failure", async ({ page }) => {
    const skillId = "edge-detail";
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({
          id: skillId,
          source: "managed",
          description: "Fallback description when instructions empty",
        }),
      ],
      jiuwenSwarmSkills: [makeBackendSkill({ name: skillId, skillId, enabled: true })],
    });
    await page.route(`**/api/skills/${skillId}`, (route) => route.request().method() === "GET"
      ? route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...makeCatalogSkill({ id: skillId, source: "managed", description: "Fallback description when instructions empty" }),
          frontmatter: {},
          instructions: "   ",
          resources: [{ path: "references/binary.bin", kind: "other", size: 64, hash: "h-bin" }],
        }),
      })
      : route.fallback());
    await page.route(`**/api/skills/${skillId}/resources/**`, (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "Skill resource is not valid UTF-8: references/binary.bin" }),
      }));

    const dialog = await openSkillsSettings(page);
    await dialog.locator("article.skill-card").locator("button.settings-card-main").click();
    const detail = dialog.locator(".skill-detail-page");
    await expect(detail.locator(".skill-detail-description")).toHaveText("Fallback description when instructions empty");

    await detail.getByRole("tab", { name: "技能详情", exact: true }).click();
    const folder = detail.locator(".skill-tree-row.is-folder").filter({ hasText: "references" });
    await expect(folder).toHaveAttribute("aria-expanded", "true");
    await folder.click();
    await expect(folder).toHaveAttribute("aria-expanded", "false");
    await expect(detail.getByRole("button", { name: "binary.bin", exact: true })).toHaveCount(0);
    await folder.click();
    await expect(folder).toHaveAttribute("aria-expanded", "true");

    await detail.getByRole("button", { name: "binary.bin", exact: true }).click();
    await expect(detail.locator(".skill-file-note.is-error")).toContainText("not valid UTF-8");
  });

  test("E2E-M12-01-09 in-flight single toggle disables switch against double clicks and settles to one PUT", async ({ page }) => {
    let intercepted = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "slow-toggle", source: "managed" })],
      jiuwenSwarmSkills: [makeBackendSkill({ name: "slow-toggle", skillId: "slow-toggle", enabled: true })],
    });
    await page.route("**/api/jiuwenswarm/skills-by-id/slow-toggle", async (route) => {
      intercepted += 1;
      await gate;
      await route.fallback();
    });

    const dialog = await openSkillsSettings(page);
    const toggle = dialog.getByRole("switch", { name: "启用或停用「slow-toggle」", exact: true });
    await toggle.click();
    await expect(toggle).toBeDisabled();
    await expect.poll(() => intercepted).toBe(1);
    release();
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();
    expect(intercepted).toBe(1);
  });

  test("E2E-M12-01-10 backend switch list 502 keeps catalog readable, disables switches, and recovers on retry", async ({ page }) => {
    let intercepted = 0;
    let fail = true;
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "resilient-skill", source: "managed" })],
      jiuwenSwarmSkills: [makeBackendSkill({ name: "resilient-skill", skillId: "resilient-skill", enabled: true })],
    });
    await page.route("**/api/jiuwenswarm/skills", (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      if (fail) {
        intercepted += 1;
        return route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "Backend offline" }) });
      }
      return route.fallback();
    });

    const dialog = await openSkillsSettings(page);
    expect(intercepted).toBeGreaterThanOrEqual(1);
    await expect(dialog.locator("article.skill-card").filter({ hasText: "resilient-skill" })).toBeVisible();
    await expect(dialog.getByRole("alert")).toContainText("Backend offline");
    await expect(dialog.getByRole("switch", { name: "启用或停用「resilient-skill」", exact: true })).toBeDisabled();

    fail = false;
    await dialog.getByRole("button", { name: "重试", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.getByRole("switch", { name: "启用或停用「resilient-skill」", exact: true })).toBeEnabled();
    await expect(dialog.getByRole("switch", { name: "启用或停用「resilient-skill」", exact: true })).toBeChecked();
  });

  test("E2E-M12-01-11 failed single switch PUT rolls UI back to server value and surfaces alert", async ({ page }) => {
    let putHits = 0;
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "rollback-skill", source: "managed" })],
      jiuwenSwarmSkills: [makeBackendSkill({ name: "rollback-skill", skillId: "rollback-skill", enabled: true })],
      skillToggleFailures: ["rollback-skill"],
    });
    await page.route("**/api/jiuwenswarm/skills-by-id/rollback-skill", async (route) => {
      putHits += 1;
      await route.fallback();
    });

    const dialog = await openSkillsSettings(page);
    const toggle = dialog.getByRole("switch", { name: "启用或停用「rollback-skill」", exact: true });
    await toggle.click();
    expect(putHits).toBe(1);
    await expect(dialog.getByRole("alert")).toContainText("Skill switch failed");
    await expect(toggle).toBeChecked();
  });

  test("E2E-M12-01-12 partial bulk failure keeps succeeded rows updated and rolls back only failed rows", async ({ page }) => {
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({ id: "bulk-ok", source: "managed" }),
        makeCatalogSkill({ id: "bulk-fail", source: "managed" }),
      ],
      jiuwenSwarmSkills: [
        makeBackendSkill({ name: "bulk-ok", skillId: "bulk-ok", enabled: true }),
        makeBackendSkill({ name: "bulk-fail", skillId: "bulk-fail", enabled: true }),
      ],
      skillBatchFailures: ["bulk-fail"],
    });

    const dialog = await openSkillsSettings(page);
    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();

    await expect(dialog.getByRole("alert")).toContainText("bulk-fail: Skill switch failed");
    await expect(dialog.getByRole("switch", { name: "启用或停用「bulk-ok」", exact: true })).not.toBeChecked();
    await expect(dialog.getByRole("switch", { name: "启用或停用「bulk-fail」", exact: true })).toBeChecked();
  });

  test("E2E-M12-01-13 built-in skill restricts card menu to Export only and hides edit/delete on detail page", async ({ page }) => {
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "official-ro", source: "built-in" })],
      jiuwenSwarmSkills: [makeBackendSkill({ name: "official-ro", skillId: "official-ro", enabled: true })],
    });

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "official-ro" });
    await card.getByRole("button", { name: /official-ro.*操作|更多/ }).click();
    const menu = card.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "导出", exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "编辑", exact: true })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: "删除", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await card.locator("button.settings-card-main").click();
    const detail = dialog.locator(".skill-detail-page");
    await expect(detail.getByRole("button", { name: "编辑", exact: true })).toHaveCount(0);
    await expect(detail.locator(".skill-row-menu-trigger")).toHaveCount(0);
  });

  test("E2E-M12-01-14 skill switch state persists across full page reload", async ({ page }) => {
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "persist-ui", source: "managed" })],
      jiuwenSwarmSkills: [makeBackendSkill({ name: "persist-ui", skillId: "persist-ui", enabled: true })],
    });

    const dialog = await openSkillsSettings(page);
    const toggle = dialog.getByRole("switch", { name: "启用或停用「persist-ui」", exact: true });
    await toggle.click();
    await expect(toggle).not.toBeChecked();

    await page.reload();
    const reopened = await openSkillsSettings(page);
    await expect(reopened.getByRole("switch", { name: "启用或停用「persist-ui」", exact: true })).not.toBeChecked();
  });
});
