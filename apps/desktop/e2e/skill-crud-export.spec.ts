// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-02 skill creation (SkillForm), native save-dialog export and
 *   cancellation, deletion reference guard and confirm/cancel flow, dirty editor exit,
 *   validation boundaries, 409/500 draft preservation, revision conflict alert, export
 *   errors, auto-enable failure reporting, read-only permissions, and save payloads.
 * Cases: E2E-M12-02-01, E2E-M12-02-02, E2E-M12-02-03, E2E-M12-02-04, E2E-M12-02-05,
 *   E2E-M12-02-06, E2E-M12-02-07, E2E-M12-02-08, E2E-M12-02-09, E2E-M12-02-10,
 *   E2E-M12-02-11, E2E-M12-02-12, E2E-M12-02-13.
 * Steps:
 *   1. Seed isolated mocked API state for skills and switch backend.
 *   2. Exercise Add Skill > Write from scratch form validation, creation, error draft
 *      retention, and auto-enable failure alerts.
 *   3. Exercise Row Menu Export via stubbed window.sdShell.exportFile (success, cancel,
 *      404, 500) and Delete (reference-blocked, confirm cancel, confirm accept).
 *   4. Exercise File Editor dirty exit guard, 409 revision conflict alert, read-only
 *      menu restrictions, and expectedRevision save payload accuracy.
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

function makeCatalogSkill(overrides: Partial<JsonRecord> & { id: string; source?: "built-in" | "managed" }): JsonRecord {
  const source = overrides.source ?? "managed";
  return {
    currentRevision: 1,
    declaredVersion: "1.0.0",
    description: `Description for ${overrides.id}`,
    diagnostics: [],
    hash: `hash-${overrides.id}`,
    id: overrides.id,
    name: overrides.id,
    readOnly: source === "built-in",
    resourceSummary: { bytes: 0, files: 0, kinds: { asset: 0, other: 0, reference: 0, script: 0 } },
    source,
    version: "1.0.0",
    ...overrides,
  };
}

function makeBackendSkill(id: string, enabled = true): JsonRecord {
  return { description: `Backend ${id}`, enabled, name: id, skillId: id, source: "sciencediscovery" };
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

async function openCreateForm(dialog: Locator): Promise<void> {
  await dialog.getByRole("button", { name: "添加技能", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "从零开始写", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "从零开始写", exact: true })).toBeVisible();
}

async function openCardMenu(card: Locator, name: string): Promise<Locator> {
  await card.getByRole("button", { name: `「${name}」的操作`, exact: true }).click();
  const menu = card.getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
}

async function installExportBridge(page: Page, options: { canceled?: boolean } = {}): Promise<void> {
  await page.addInitScript(({ canceled }) => {
    const record = {
      saveCalls: [] as Array<{ suggestedName: string; options: unknown }>,
      writeCalls: [] as Array<{ token: string; byteLength: number }>,
    };
    (window as any).__exportBridgeCalls = record;
    (window as any).sdShell = {
      exportFile: {
        saveDialog: async (suggestedName: string, opts: unknown) => {
          record.saveCalls.push({ suggestedName, options: opts });
          return canceled ? { canceled: true, token: null } : { canceled: false, token: "tok-1" };
        },
        write: async (token: string, data: ArrayBuffer) => {
          record.writeCalls.push({ token, byteLength: data.byteLength });
          return { ok: true };
        },
        showInFolder: async () => ({ ok: true }),
        downloadsDir: async () => "/tmp",
      },
    };
  }, options);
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

test.describe("M12-02 skill create, edit, delete, and export (L2 mocked)", { tag: "@mocked" }, () => {
  test("E2E-M12-02-01 creating a skill from scratch posts exact payload, returns to list, and enables it", async ({ page }) => {
    let createdBody: JsonRecord | undefined;
    let enabledCalls = 0;
    const { state } = await installMockApi(page, { sessions: [makeSession()], skills: [], jiuwenSwarmSkills: [] });

    await page.route("**/api/skills", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      createdBody = JSON.parse(route.request().postData() ?? "{}") as JsonRecord;
      const skill = makeCatalogSkill({
        id: createdBody.name,
        description: createdBody.description,
        source: "managed",
      });
      state.skills.push(skill);
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ ...skill, frontmatter: {}, instructions: createdBody.instructions, resources: [] }),
      });
    });
    await page.route("**/api/jiuwenswarm/skills-by-id/fresh-skill", async (route) => {
      enabledCalls += 1;
      await route.fallback();
    });

    const dialog = await openSkillsSettings(page);
    await openCreateForm(dialog);

    const createBtn = dialog.getByRole("button", { name: "创建", exact: true });
    await expect(createBtn).toBeDisabled();

    await dialog.getByLabel("名称", { exact: true }).fill("fresh-skill");
    await dialog.getByLabel("描述", { exact: true }).fill("A brand new test skill.");
    await dialog.getByLabel("许可证", { exact: true }).fill("Apache-2.0");
    await dialog.getByLabel("版本", { exact: true }).fill("1.2.3");
    await dialog.getByLabel("兼容性", { exact: true }).fill("Python 3.12");
    await dialog.getByLabel("指令", { exact: true }).fill("Step 1: Verify output.");
    await expect(createBtn).toBeEnabled();

    await createBtn.click();
    await expect(dialog.locator("article.skill-card").filter({ hasText: "fresh-skill" })).toBeVisible();
    expect(createdBody).toEqual({
      name: "fresh-skill",
      description: "A brand new test skill.",
      instructions: "Step 1: Verify output.",
      license: "Apache-2.0",
      compatibility: "Python 3.12",
      metadata: { version: "1.2.3" },
    });
    expect(enabledCalls).toBe(1);
    await expect(dialog.getByRole("switch", { name: "启用或停用「fresh-skill」", exact: true })).toBeChecked();
  });

  test("E2E-M12-02-02 exporting a skill invokes shell saveDialog and write with exact zip bytes", async ({ page }) => {
    const zipBytes = Buffer.from("PK\x03\x04dummy-zip-payload");
    await installExportBridge(page, { canceled: false });
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "export-ok" })],
      jiuwenSwarmSkills: [makeBackendSkill("export-ok")],
    });
    let packageHits = 0;
    await page.route("**/api/skills/export-ok/package", (route) => {
      packageHits += 1;
      return route.fulfill({ status: 200, contentType: "application/zip", body: zipBytes });
    });

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "export-ok" });
    const menu = await openCardMenu(card, "export-ok");
    await menu.getByRole("menuitem", { name: "导出", exact: true }).click();

    await expect(card.locator(".skill-export-status")).toHaveText("已导出「export-ok」。");
    expect(packageHits).toBe(1);
    const calls = await page.evaluate(() => (window as any).__exportBridgeCalls);
    expect(calls.saveCalls).toHaveLength(1);
    expect(calls.saveCalls[0].suggestedName).toBe("export-ok.zip");
    expect(calls.writeCalls).toEqual([{ token: "tok-1", byteLength: zipBytes.byteLength }]);
  });

  test("E2E-M12-02-03 cancelling native save dialog during export writes nothing and shows no status", async ({ page }) => {
    await installExportBridge(page, { canceled: true });
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "export-cancel" })],
      jiuwenSwarmSkills: [makeBackendSkill("export-cancel")],
    });
    await page.route("**/api/skills/export-cancel/package", (route) =>
      route.fulfill({ status: 200, contentType: "application/zip", body: Buffer.from("PK\x03\x04cancel") }));

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "export-cancel" });
    const menu = await openCardMenu(card, "export-cancel");
    await menu.getByRole("menuitem", { name: "导出", exact: true }).click();

    await expect.poll(async () => (await page.evaluate(() => (window as any).__exportBridgeCalls.saveCalls.length))).toBe(1);
    const calls = await page.evaluate(() => (window as any).__exportBridgeCalls);
    expect(calls.writeCalls).toHaveLength(0);
    await expect(card.locator(".skill-export-status")).toHaveCount(0);
  });

  test("E2E-M12-02-04 deleting a skill requires confirmation: cancel preserves card, accept deletes it", async ({ page }) => {
    let deleteCalls = 0;
    const { state } = await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "del-demo" })],
      jiuwenSwarmSkills: [makeBackendSkill("del-demo")],
    });
    await page.route("**/api/skills/del-demo/deletion-impact", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ skillId: "del-demo", references: [] }) }));
    await page.route("**/api/skills/del-demo", (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      deleteCalls += 1;
      state.skills = state.skills.filter((s) => s.id !== "del-demo");
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deleted: "del-demo" }) });
    });

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "del-demo" });
    let menu = await openCardMenu(card, "del-demo");
    await menu.getByRole("menuitem", { name: "删除", exact: true }).click();

    const confirm = page.getByRole("dialog", { name: "删除「del-demo」", exact: true });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    expect(deleteCalls).toBe(0);
    await expect(card).toBeVisible();

    menu = await openCardMenu(card, "del-demo");
    await menu.getByRole("menuitem", { name: "删除", exact: true }).click();
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "删除", exact: true }).click();
    expect(deleteCalls).toBe(1);
    await expect(dialog.locator("article.skill-card").filter({ hasText: "del-demo" })).toHaveCount(0);
    await expect(dialog.getByRole("status")).toContainText("已删除「del-demo」。");
  });

  test("E2E-M12-02-05 leaving a dirty editor asks for confirmation; cancel keeps draft, confirm exits", async ({ page }) => {
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "dirty-exit" })],
      jiuwenSwarmSkills: [makeBackendSkill("dirty-exit")],
    });
    await page.route("**/api/skills/dirty-exit", (route) => route.request().method() === "GET"
      ? route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...makeCatalogSkill({ id: "dirty-exit" }), frontmatter: {}, instructions: "Original", resources: [] }),
      })
      : route.fallback());
    await page.route("**/api/skills/dirty-exit/skill-md", (route) => route.request().method() === "GET"
      ? route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ content: "---\nname: dirty-exit\ndescription: Desc\n---\n\nOriginal\n", revision: 1 }),
      })
      : route.fallback());

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "dirty-exit" });
    const menu = await openCardMenu(card, "dirty-exit");
    await menu.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const editor = dialog.locator(".skill-editor-page");
    const box = editor.getByRole("textbox", { name: "内容", exact: true });
    await box.fill("---\nname: dirty-exit\ndescription: Desc\n---\n\nEdited draft\n");

    await editor.getByRole("button", { name: "退出编辑", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "尚未保存更改", exact: true });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await expect(editor).toBeVisible();
    await expect(box).toHaveValue(/Edited draft/);

    await editor.getByRole("button", { name: "退出编辑", exact: true }).click();
    await confirm.getByRole("button", { name: /放弃|离开|确定|OK/ }).click();
    await expect(editor).toHaveCount(0);
    await expect(dialog.locator(".skill-detail-page")).toBeVisible();
  });

  test("E2E-M12-02-06 SkillForm enforces naming rules, non-empty trimmed fields, and live character counts", async ({ page }) => {
    await installMockApi(page, { sessions: [makeSession()], skills: [], jiuwenSwarmSkills: [] });
    const dialog = await openSkillsSettings(page);
    await openCreateForm(dialog);

    const name = dialog.getByLabel("名称", { exact: true });
    const desc = dialog.getByLabel("描述", { exact: true });
    const inst = dialog.getByLabel("指令", { exact: true });
    const createBtn = dialog.getByRole("button", { name: "创建", exact: true });

    await desc.fill("Valid desc");
    await inst.fill("Valid instructions");

    for (const invalid of ["BadName", "two--dash", "has space", "-leading"]) {
      await name.fill(invalid);
      await expect(dialog.locator(".settings-field-hint.is-error")).toContainText("只能包含小写字母");
      await expect(createBtn).toBeDisabled();
    }

    await name.fill("valid-name");
    await expect(dialog.locator(".settings-field-count").first()).toHaveText("10 / 64");
    await desc.fill("   ");
    await expect(createBtn).toBeDisabled();
    await desc.fill("ok");
    await inst.fill("   ");
    await expect(createBtn).toBeDisabled();
    await inst.fill("Run steps");
    await expect(createBtn).toBeEnabled();
  });

  test("E2E-M12-02-07 409 duplicate and 500 server failures during creation preserve full form draft", async ({ page }) => {
    let attempt = 0;
    await installMockApi(page, { sessions: [makeSession()], skills: [], jiuwenSwarmSkills: [] });
    await page.route("**/api/skills", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      attempt += 1;
      if (attempt === 1) {
        return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Skill already exists" }) });
      }
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Disk write failed" }) });
    });

    const dialog = await openSkillsSettings(page);
    await openCreateForm(dialog);
    await dialog.getByLabel("名称", { exact: true }).fill("keep-draft");
    await dialog.getByLabel("描述", { exact: true }).fill("Keep this description");
    await dialog.getByLabel("指令", { exact: true }).fill("Keep these instructions");

    const createBtn = dialog.getByRole("button", { name: "创建", exact: true });
    await createBtn.click();
    expect(attempt).toBe(1);
    await expect(dialog.locator(".row-note.is-error")).toContainText("Skill already exists");
    await expect(dialog.getByLabel("名称", { exact: true })).toHaveValue("keep-draft");
    await expect(dialog.getByLabel("描述", { exact: true })).toHaveValue("Keep this description");
    await expect(dialog.getByLabel("指令", { exact: true })).toHaveValue("Keep these instructions");

    await createBtn.click();
    expect(attempt).toBe(2);
    await expect(dialog.locator(".row-note.is-error")).toContainText("Disk write failed");
    await expect(dialog.getByLabel("指令", { exact: true })).toHaveValue("Keep these instructions");
  });

  test("E2E-M12-02-08 deleting a skill referenced by projects/sessions is blocked with count and sends zero DELETEs", async ({ page }) => {
    let deleteCalls = 0;
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "ref-skill" })],
      jiuwenSwarmSkills: [makeBackendSkill("ref-skill")],
    });
    await page.route("**/api/skills/ref-skill/deletion-impact", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          skillId: "ref-skill",
          references: [
            { scope: "project", id: "p1", name: "Proj 1" },
            { scope: "session", id: "s1", name: "Sess 1" },
          ],
        }),
      }));
    await page.route("**/api/skills/ref-skill", (route) => {
      if (route.request().method() === "DELETE") deleteCalls += 1;
      return route.fallback();
    });

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "ref-skill" });
    const menu = await openCardMenu(card, "ref-skill");
    await menu.getByRole("menuitem", { name: "删除", exact: true }).click();

    await expect(dialog.getByRole("alert")).toContainText("「ref-skill」仍被 2 个项目或会话选中。");
    expect(deleteCalls).toBe(0);
    await expect(card).toBeVisible();
  });

  test("E2E-M12-02-09 409 conflict on editor SKILL.md save shows localized message and retains user draft", async ({ page }) => {
    let putHits = 0;
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "conflict-ed" })],
      jiuwenSwarmSkills: [makeBackendSkill("conflict-ed")],
    });
    await page.route("**/api/skills/conflict-ed", (route) => route.request().method() === "GET"
      ? route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...makeCatalogSkill({ id: "conflict-ed" }), frontmatter: {}, instructions: "V1", resources: [] }),
      })
      : route.fallback());
    await page.route("**/api/skills/conflict-ed/skill-md", (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ content: "---\nname: conflict-ed\ndescription: Desc\n---\n\nV1\n", revision: 1 }),
        });
      }
      putHits += 1;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Expected revision 1, got 2" }) });
    });

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "conflict-ed" });
    const menu = await openCardMenu(card, "conflict-ed");
    await menu.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const editor = dialog.locator(".skill-editor-page");
    const box = editor.getByRole("textbox", { name: "内容", exact: true });
    await box.fill("---\nname: conflict-ed\ndescription: Desc\n---\n\nLocal edit kept\n");
    await editor.getByRole("button", { name: "保存", exact: true }).click();

    expect(putHits).toBe(1);
    await expect(editor.getByRole("alert")).toHaveText("编辑期间技能已被修改。请重新打开后再试。");
    await expect(box).toHaveValue(/Local edit kept/);
  });

  test("E2E-M12-02-10 export surfaces 404 unsupported and 500 failure messages on the card without crashing", async ({ page }) => {
    let hit = 0;
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "exp-err" })],
      jiuwenSwarmSkills: [makeBackendSkill("exp-err")],
    });
    await page.route("**/api/skills/exp-err/package", (route) => {
      hit += 1;
      return hit === 1
        ? route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Not found" }) })
        : route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Zip boom" }) });
    });

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "exp-err" });
    let menu = await openCardMenu(card, "exp-err");
    await menu.getByRole("menuitem", { name: "导出", exact: true }).click();
    await expect(card.locator(".skill-export-status.is-error")).toContainText("后端没有找到这个技能包");

    menu = await openCardMenu(card, "exp-err");
    await menu.getByRole("menuitem", { name: "导出", exact: true }).click();
    await expect(card.locator(".skill-export-status.is-error")).toContainText("Zip boom");
    expect(hit).toBe(2);
  });

  test("E2E-M12-02-11 create succeeding when Hyperbot refuses auto-enable reports hyperbotUnsupported alert", async ({ page }) => {
    const { state } = await installMockApi(page, { sessions: [makeSession()], skills: [] });
    await page.route("**/api/jiuwenswarm/skills", (route) => route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ backend: "hyperbot", skills: [] }) })
      : route.fallback());
    await page.route("**/api/skills", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const skill = makeCatalogSkill({ id: "hb-no-load", source: "managed" });
      state.skills.push(skill);
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ ...skill, frontmatter: {}, instructions: "Body", resources: [] }),
      });
    });
    let enableAttempt = 0;
    await page.route("**/api/jiuwenswarm/skills-by-id/hb-no-load", (route) => {
      enableAttempt += 1;
      return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Skill not found" }) });
    });

    const dialog = await openSkillsSettings(page);
    await openCreateForm(dialog);
    await dialog.getByLabel("名称", { exact: true }).fill("hb-no-load");
    await dialog.getByLabel("描述", { exact: true }).fill("Long frontmatter demo");
    await dialog.getByLabel("指令", { exact: true }).fill("Body");
    await dialog.getByRole("button", { name: "创建", exact: true }).click();

    await expect.poll(() => enableAttempt).toBe(1);
    await expect(dialog.getByRole("alert")).toContainText("Hyperbot 后端不会加载此技能。");
    await expect(dialog.locator("article.skill-card").filter({ hasText: "hb-no-load" })).toBeVisible();
  });

  test("E2E-M12-02-12 built-in skill allows export only; read-only managed skill hides Edit while allowing Export/Delete", async ({ page }) => {
    await installExportBridge(page, { canceled: false });
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [
        makeCatalogSkill({ id: "ro-builtin", source: "built-in", readOnly: true }),
        makeCatalogSkill({ id: "ro-managed", source: "managed", readOnly: true }),
      ],
      jiuwenSwarmSkills: [makeBackendSkill("ro-builtin"), makeBackendSkill("ro-managed")],
    });
    await page.route("**/api/skills/ro-builtin/package", (route) =>
      route.fulfill({ status: 200, contentType: "application/zip", body: Buffer.from("PK\x03\x04builtin") }));

    const dialog = await openSkillsSettings(page);
    const builtinCard = dialog.locator("article.skill-card").filter({ hasText: "ro-builtin" });
    const builtinMenu = await openCardMenu(builtinCard, "ro-builtin");
    await expect(builtinMenu.getByRole("menuitem", { name: "导出", exact: true })).toBeVisible();
    await expect(builtinMenu.getByRole("menuitem", { name: "编辑", exact: true })).toHaveCount(0);
    await expect(builtinMenu.getByRole("menuitem", { name: "删除", exact: true })).toHaveCount(0);
    await builtinMenu.getByRole("menuitem", { name: "导出", exact: true }).click();
    await expect(builtinCard.locator(".skill-export-status")).toHaveText("已导出「ro-builtin」。");

    const managedCard = dialog.locator("article.skill-card").filter({ hasText: "ro-managed" });
    const managedMenu = await openCardMenu(managedCard, "ro-managed");
    await expect(managedMenu.getByRole("menuitem", { name: "导出", exact: true })).toBeVisible();
    await expect(managedMenu.getByRole("menuitem", { name: "编辑", exact: true })).toHaveCount(0);
    await expect(managedMenu.getByRole("menuitem", { name: "删除", exact: true })).toBeVisible();
  });

  test("E2E-M12-02-13 saving SKILL.md sends exact expectedRevision and returns to detail Files tab", async ({ page }) => {
    let savedPayload: JsonRecord | undefined;
    await installMockApi(page, {
      sessions: [makeSession()],
      skills: [makeCatalogSkill({ id: "save-ok", currentRevision: 3 })],
      jiuwenSwarmSkills: [makeBackendSkill("save-ok")],
    });
    await page.route("**/api/skills/save-ok", (route) => route.request().method() === "GET"
      ? route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...makeCatalogSkill({ id: "save-ok", currentRevision: 3 }), frontmatter: {}, instructions: "V3", resources: [] }),
      })
      : route.fallback());
    await page.route("**/api/skills/save-ok/skill-md", (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ content: "---\nname: save-ok\ndescription: Desc\n---\n\nV3\n", revision: 3 }),
        });
      }
      savedPayload = JSON.parse(route.request().postData() ?? "{}") as JsonRecord;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...makeCatalogSkill({ id: "save-ok", currentRevision: 4 }), frontmatter: {}, instructions: "V4", resources: [] }),
      });
    });

    const dialog = await openSkillsSettings(page);
    const card = dialog.locator("article.skill-card").filter({ hasText: "save-ok" });
    const menu = await openCardMenu(card, "save-ok");
    await menu.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const editor = dialog.locator(".skill-editor-page");
    await editor.getByRole("textbox", { name: "内容", exact: true }).fill("---\nname: save-ok\ndescription: Desc\n---\n\nV4\n");
    await editor.getByRole("button", { name: "保存", exact: true }).click();

    await expect(dialog.locator(".skill-detail-page")).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "技能详情", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(savedPayload).toEqual({
      content: "---\nname: save-ok\ndescription: Desc\n---\n\nV4\n",
      expectedRevision: 3,
    });
  });
});
