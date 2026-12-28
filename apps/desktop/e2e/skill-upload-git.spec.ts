// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-03 skill upload and GitHub import dialogs, structured refusal messages,
 *   URL validation, double-click guards, fault recovery, and stale-inspection race guards.
 * Cases: E2E-M12-03-01, E2E-M12-03-02, E2E-M12-03-03, E2E-M12-03-04a, E2E-M12-03-04b,
 *   E2E-M12-03-04c, E2E-M12-03-05, E2E-M12-03-06, E2E-M12-03-07a, E2E-M12-03-07b,
 *   E2E-M12-03-08a, E2E-M12-03-08b, E2E-M12-03-08c, E2E-M12-03-09.
 * Steps:
 *   1. Open the Desktop Vite app against isolated per-page mocked API endpoints.
 *   2. Exercise Skills › Add skill › Upload skills and Import from GitHub dialogs across
 *      happy paths, lifecycle transitions, structured refusals, races, and injected failures.
 *   3. Assert exact UI messages, request counts, disabled controls, and zero stale overwrites.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; responses are deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: isolated browser records only
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, type JsonRecord } from "./fixtures.js";

const BASE_SKILL: JsonRecord = {
  id: "existing-skill",
  name: "existing-skill",
  description: "Existing baseline skill",
  source: "managed",
  currentRevision: 1,
  version: "1.0.0",
  hash: "a".repeat(64),
  resources: [],
  updatedAt: "2026-10-01T08:00:00.000Z",
};

function makeSkill(id: string, description = "Uploaded skill description"): JsonRecord {
  return {
    id,
    name: id,
    description,
    source: "managed",
    currentRevision: 1,
    version: "1.0.0",
    hash: "b".repeat(64),
    resources: [],
    updatedAt: "2026-10-01T08:00:00.000Z",
  };
}

function fakeZipFile(name = "demo-skill.zip") {
  return {
    name,
    mimeType: "application/zip",
    buffer: Buffer.from("PK\x03\x04mock-zip-bytes"),
  };
}

async function openSkillsPage(page: Page, initialSkills: JsonRecord[] = [BASE_SKILL]) {
  await page.addInitScript(
    ([tokenKey, tokenValue, localeKey]) => {
      window.localStorage.setItem(tokenKey, tokenValue);
      window.localStorage.setItem(localeKey, "zh-CN");
    },
    [TOKEN_STORAGE_KEY, TOKEN, LOCALE_STORAGE_KEY] as const,
  );
  const { state } = await installMockApi(page, {
    sessions: [makeSession({ id: "s1", title: "Skill UI test session" })],
    skills: initialSkills,
    jiuwenSwarmSkills: initialSkills.map((s) => ({
      name: s.id,
      skillId: s.id,
      description: s.description,
      enabled: true,
      source: "sciencediscovery",
    })),
  });
  await page.goto("/");
  await page.getByRole("button", { name: "技能", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "添加技能", exact: true })).toBeVisible();
  return { dialog, state };
}

async function openUploadDialog(page: Page, settings: Locator) {
  await settings.getByRole("button", { name: "添加技能", exact: true }).click();
  await page.getByRole("menuitem", { name: "上传技能", exact: true }).click();
  const uploadDialog = page.getByRole("dialog", { name: "上传技能", exact: true });
  await expect(uploadDialog).toBeVisible();
  return uploadDialog;
}

async function openGitDialog(page: Page, settings: Locator) {
  await settings.getByRole("button", { name: "添加技能", exact: true }).click();
  await page.getByRole("menuitem", { name: "从 GitHub 导入", exact: true }).click();
  const gitDialog = page.getByRole("dialog", { name: "从 GitHub 导入", exact: true });
  await expect(gitDialog).toBeVisible();
  return gitDialog;
}

test.describe("M12-03 L2 mocked skill upload and GitHub import dialogs", () => {
  test("E2E-M12-03-01 uploads a valid .zip, enables it, and shows success toast", async ({ page }) => {
    const { dialog: settings, state } = await openSkillsPage(page);
    const imported = makeSkill("demo-zip-skill", "Uploaded from ZIP");
    let importHits = 0;
    let enableHits = 0;
    const importUrls: string[] = [];

    await page.route("**/api/skills/import**", async (route) => {
      importHits += 1;
      importUrls.push(route.request().url());
      state.skills.push(imported);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(imported),
      });
    });
    await page.route("**/api/jiuwenswarm/skills-by-id/**", async (route) => {
      enableHits += 1;
      state.jiuwenSwarmSkills.push({
        name: imported.id,
        skillId: imported.id,
        description: imported.description,
        enabled: true,
        source: "sciencediscovery",
      });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: true }),
      });
    });

    try {
      const uploadDialog = await openUploadDialog(page, settings);
      await uploadDialog.locator('input[type="file"]').setInputFiles(fakeZipFile("demo-zip-skill.zip"));
      await expect(uploadDialog.locator(".skill-upload-file")).toContainText("demo-zip-skill.zip");
      await uploadDialog.getByRole("button", { name: "确定", exact: true }).click();

      await expect(uploadDialog).toHaveCount(0);
      await expect(settings.locator(".skill-toast.is-success")).toContainText("「demo-zip-skill」上传成功！");
      await expect(settings.locator(".settings-card").filter({ hasText: "demo-zip-skill" })).toBeVisible();
      expect(importHits).toBe(1);
      expect(importUrls[0]).toContain("/api/skills/import?onDuplicate=rename");
      expect(enableHits).toBe(1);
    } finally {
      await page.unroute("**/api/skills/import**");
      await page.unroute("**/api/jiuwenswarm/skills-by-id/**");
    }
  });

  test("E2E-M12-03-02 upload dialog transitions: disabled confirm, reselect replaces file, cancel sends nothing", async ({ page }) => {
    const { dialog: settings } = await openSkillsPage(page);
    let importHits = 0;
    await page.route("**/api/skills/import**", async (route) => {
      importHits += 1;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "unexpected" }) });
    });

    try {
      const uploadDialog = await openUploadDialog(page, settings);
      const confirm = uploadDialog.getByRole("button", { name: "确定", exact: true });
      await expect(confirm).toBeDisabled();

      await uploadDialog.locator('input[type="file"]').setInputFiles(fakeZipFile("first-package.zip"));
      await expect(uploadDialog.locator(".skill-upload-file")).toContainText("first-package.zip");
      await expect(confirm).toBeEnabled();

      // Trigger reselect and replace with a second file via the hidden file input.
      await uploadDialog.getByRole("button", { name: "重新选择", exact: true }).click();
      await uploadDialog.locator('input[type="file"]').setInputFiles({
        name: "second-package.skill",
        mimeType: "application/octet-stream",
        buffer: Buffer.alloc(2048, 0x41),
      });
      await expect(uploadDialog.locator(".skill-upload-file")).toContainText("second-package.skill");
      await expect(uploadDialog.locator(".skill-upload-file")).toContainText("2 KB");
      await expect(uploadDialog.locator(".skill-upload-file")).not.toContainText("first-package.zip");

      await uploadDialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(uploadDialog).toHaveCount(0);
      expect(importHits).toBe(0);

      // Reopening starts fresh with no stale file selection.
      const reopened = await openUploadDialog(page, settings);
      await expect(reopened.locator(".skill-upload-file")).toHaveCount(0);
      await expect(reopened.getByRole("button", { name: "确定", exact: true })).toBeDisabled();
    } finally {
      await page.unroute("**/api/skills/import**");
    }
  });

  test("E2E-M12-03-03 displays structured refusal with actual/cap counts for too-large entries", async ({ page }) => {
    const { dialog: settings } = await openSkillsPage(page);
    let importHits = 0;
    await page.route("**/api/skills/import**", async (route) => {
      importHits += 1;
      await route.fulfill({
        status: 413,
        contentType: "application/json",
        body: JSON.stringify({
          code: "SKILL_PACKAGE_REFUSED",
          error: "Skill archive exceeds 500 entries",
          details: { refusal: { reason: "too-large", limit: "entries", actual: 505, cap: 500 } },
        }),
      });
    });

    try {
      const uploadDialog = await openUploadDialog(page, settings);
      await uploadDialog.locator('input[type="file"]').setInputFiles(fakeZipFile("huge-repo.zip"));
      await uploadDialog.getByRole("button", { name: "确定", exact: true }).click();

      const alert = uploadDialog.getByRole("alert");
      await expect(alert).toContainText("505");
      await expect(alert).toContainText("500");
      await expect(alert).toContainText("从 GitHub 导入");
      await expect(uploadDialog.locator(".skill-upload-file")).toContainText("huge-repo.zip");
      expect(importHits).toBe(1);
    } finally {
      await page.unroute("**/api/skills/import**");
    }
  });

  for (const [id, reason, expectedText] of [
    ["E2E-M12-03-04a", "missing-root", "压缩包的根目录里没有 SKILL.md"],
    ["E2E-M12-03-04b", "several-roots", "压缩包的顶层不是单个技能包目录"],
    ["E2E-M12-03-04c", "outside-root", "压缩包里有技能包根目录之外的文件"],
  ] as const) {
    test(`${id} displays localized refusal for ${reason}`, async ({ page }) => {
      const { dialog: settings } = await openSkillsPage(page);
      let importHits = 0;
      await page.route("**/api/skills/import**", async (route) => {
        importHits += 1;
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({
            code: "SKILL_PACKAGE_REFUSED",
            error: `English raw refusal for ${reason}`,
            details: { refusal: { reason } },
          }),
        });
      });

      try {
        const uploadDialog = await openUploadDialog(page, settings);
        await uploadDialog.locator('input[type="file"]').setInputFiles(fakeZipFile(`${reason}.zip`));
        await uploadDialog.getByRole("button", { name: "确定", exact: true }).click();

        const alert = uploadDialog.getByRole("alert");
        await expect(alert).toContainText(expectedText);
        await expect(alert).toContainText("从 GitHub 导入");
        await expect(alert).not.toContainText("English raw refusal");
        expect(importHits).toBe(1);
      } finally {
        await page.unroute("**/api/skills/import**");
      }
    });
  }

  test("E2E-M12-03-05 guards against double-click while upload is in flight", async ({ page }) => {
    const { dialog: settings, state } = await openSkillsPage(page);
    const imported = makeSkill("double-click-skill");
    let importHits = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    await page.route("**/api/skills/import**", async (route) => {
      importHits += 1;
      await gate;
      state.skills.push(imported);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(imported),
      });
    });

    try {
      const uploadDialog = await openUploadDialog(page, settings);
      await uploadDialog.locator('input[type="file"]').setInputFiles(fakeZipFile("double-click.zip"));
      const confirm = uploadDialog.getByRole("button", { name: "确定", exact: true });
      await confirm.click();

      await expect.poll(() => importHits).toBe(1);
      const busyButton = uploadDialog.getByRole("button", { name: "正在导入…", exact: true });
      await expect(busyButton).toBeDisabled();
      await expect(uploadDialog.getByRole("button", { name: "取消", exact: true })).toBeDisabled();
      await expect(uploadDialog.getByRole("button", { name: "重新选择", exact: true })).toBeDisabled();
      // Force an extra click attempt while busy.
      await busyButton.click({ force: true });
      expect(importHits).toBe(1);

      release();
      await expect(uploadDialog).toHaveCount(0);
      expect(importHits).toBe(1);
    } finally {
      release();
      await page.unroute("**/api/skills/import**");
    }
  });

  test("E2E-M12-03-06 recovers from a 500 upload failure while preserving selected file", async ({ page }) => {
    const { dialog: settings, state } = await openSkillsPage(page);
    const imported = makeSkill("retry-after-500");
    let importHits = 0;

    await page.route("**/api/skills/import**", async (route) => {
      importHits += 1;
      if (importHits === 1) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Transient disk failure" }),
        });
        return;
      }
      state.skills.push(imported);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(imported),
      });
    });

    try {
      const uploadDialog = await openUploadDialog(page, settings);
      await uploadDialog.locator('input[type="file"]').setInputFiles(fakeZipFile("retry-after-500.zip"));
      await uploadDialog.getByRole("button", { name: "确定", exact: true }).click();

      await expect(uploadDialog.getByRole("alert")).toContainText("Transient disk failure");
      await expect(uploadDialog.locator(".skill-upload-file")).toContainText("retry-after-500.zip");

      // Retry without re-selecting the file.
      await uploadDialog.getByRole("button", { name: "确定", exact: true }).click();
      await expect(uploadDialog).toHaveCount(0);
      await expect(settings.locator(".skill-toast.is-success")).toContainText("「retry-after-500」上传成功！");
      expect(importHits).toBe(2);
    } finally {
      await page.unroute("**/api/skills/import**");
    }
  });

  test("E2E-M12-03-07a rejects blank and malformed repository URLs locally without network calls", async ({ page }) => {
    const { dialog: settings } = await openSkillsPage(page);
    let inspectHits = 0;
    await page.route("**/api/skills/import-git/inspect", async (route) => {
      inspectHits += 1;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "should not call" }) });
    });

    try {
      const gitDialog = await openGitDialog(page, settings);
      const urlInput = gitDialog.getByRole("textbox", { name: "仓库地址", exact: true });
      const inspectButton = gitDialog.getByRole("button", { name: "检查", exact: true });

      await urlInput.fill("   ");
      await expect(inspectButton).toBeDisabled();

      await urlInput.fill("not-a-valid-url");
      await inspectButton.click();
      await expect(gitDialog.getByRole("alert")).toContainText("URL格式不正确");
      expect(inspectHits).toBe(0);
    } finally {
      await page.unroute("**/api/skills/import-git/inspect");
    }
  });

  test("E2E-M12-03-07b UI URL validation matches backend contract for ssh:// and http://", async ({ page }) => {
    test.fail(true, "Known bug #2976: SkillGitImportView URL regex rejects backend-supported ssh:// remotes and allows disallowed http://");
    const { dialog: settings } = await openSkillsPage(page);
    const inspectedUrls: string[] = [];
    await page.route("**/api/skills/import-git/inspect", async (route) => {
      const body = route.request().postDataJSON() as { repositoryUrl: string };
      inspectedUrls.push(body.repositoryUrl);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repositoryUrl: body.repositoryUrl,
          commit: "1".repeat(40),
          total: 0,
          candidates: [],
        }),
      });
    });

    try {
      const gitDialog = await openGitDialog(page, settings);
      const urlInput = gitDialog.getByRole("textbox", { name: "仓库地址", exact: true });
      const inspectButton = gitDialog.getByRole("button", { name: "检查", exact: true });

      // Backend validateGitSkillImportRequest explicitly supports ssh:// and rejects http://.
      await urlInput.fill("ssh://git.example.test/org/skills.git");
      await inspectButton.click();
      await expect.poll(() => inspectedUrls.length, { timeout: 3_000 }).toBe(1);
      expect(inspectedUrls[0]).toBe("ssh://git.example.test/org/skills.git");

      await urlInput.fill("http://insecure.example.test/org/skills.git");
      await inspectButton.click();
      await expect(gitDialog.getByRole("alert")).toBeVisible();
      expect(inspectedUrls).toHaveLength(1);
    } finally {
      await page.unroute("**/api/skills/import-git/inspect");
    }
  });

  for (const [id, status, rawError, expectedSnippet] of [
    ["E2E-M12-03-08a", 504, "Git inspect timed out after 30s", "超时"],
    ["E2E-M12-03-08b", 502, "fatal: Could not resolve host: github.com", "网络"],
    ["E2E-M12-03-08c", 500, "Internal Server Error", "失败"],
  ] as const) {
    test(`${id} maps Git inspect error (${status}) to actionable message and recovers on retry`, async ({ page }) => {
      const { dialog: settings } = await openSkillsPage(page);
      let inspectHits = 0;
      const repoUrl = "https://github.com/example/skills-repo.git";

      await page.route("**/api/skills/import-git/inspect", async (route) => {
        inspectHits += 1;
        if (inspectHits === 1) {
          await route.fulfill({
            status,
            contentType: "application/json",
            body: JSON.stringify({ error: rawError }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            repositoryUrl: repoUrl,
            commit: "2".repeat(40),
            total: 1,
            candidates: [{
              subdirectory: "recovered-skill",
              name: "recovered-skill",
              description: "Recovered candidate",
              status: "new",
              diagnostics: [],
            }],
          }),
        });
      });

      try {
        const gitDialog = await openGitDialog(page, settings);
        const urlInput = gitDialog.getByRole("textbox", { name: "仓库地址", exact: true });
        await urlInput.fill(repoUrl);
        await gitDialog.getByRole("button", { name: "检查", exact: true }).click();

        await expect(gitDialog.getByRole("alert")).toContainText(expectedSnippet);
        await expect(urlInput).toHaveValue(repoUrl);

        await gitDialog.getByRole("button", { name: "检查", exact: true }).click();
        await expect(gitDialog.locator(".skill-candidate")).toHaveCount(1);
        await expect(gitDialog.locator(".skill-candidate")).toContainText("recovered-skill");
        expect(inspectHits).toBe(2);
      } finally {
        await page.unroute("**/api/skills/import-git/inspect");
      }
    });
  }

  test("E2E-M12-03-09 discards stale Git inspection after cancel/URL switch and guards double-click import", async ({ page }) => {
    const { dialog: settings } = await openSkillsPage(page);
    const repoA = "https://github.com/example/repo-a.git";
    const repoB = "https://github.com/example/repo-b.git";
    const commitA = "a".repeat(40);
    const commitB = "b".repeat(40);
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    let repoAStarted = false;
    let jobPosts = 0;

    await page.route("**/api/skills/import-git/inspect", async (route) => {
      const body = route.request().postDataJSON() as { repositoryUrl: string };
      if (body.repositoryUrl === repoA) {
        repoAStarted = true;
        await gateA;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            repositoryUrl: repoA,
            commit: commitA,
            total: 1,
            candidates: [{ subdirectory: "stale-a", name: "stale-a", description: "From repo A", status: "new", diagnostics: [] }],
          }),
        }).catch(() => undefined);
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repositoryUrl: repoB,
          commit: commitB,
          total: 1,
          candidates: [{ subdirectory: "fresh-b", name: "fresh-b", description: "From repo B", status: "new", diagnostics: [] }],
        }),
      });
    });

    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => { releaseJob = resolve; });
    await page.route("**/api/skills/import-git/jobs", async (route) => {
      jobPosts += 1;
      await jobGate;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          id: "job-1",
          status: "queued",
          done: 0,
          total: 1,
          commit: commitB,
          imported: [],
          failures: [],
          startedAt: "2026-10-01T08:00:00.000Z",
        }),
      });
    });
    await page.route("**/api/skills/import-git/jobs/*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "job-1",
          status: "done",
          done: 1,
          total: 1,
          commit: commitB,
          imported: [{ id: "fresh-b", created: true }],
          failures: [],
          startedAt: "2026-10-01T08:00:00.000Z",
          finishedAt: "2026-10-01T08:00:01.000Z",
        }),
      });
    });

    try {
      const gitDialog = await openGitDialog(page, settings);
      const urlInput = gitDialog.getByRole("textbox", { name: "仓库地址", exact: true });
      await urlInput.fill(repoA);
      await gitDialog.getByRole("button", { name: "检查", exact: true }).click();
      await expect.poll(() => repoAStarted).toBe(true);

      await gitDialog.locator(".skill-git-progress").getByRole("button", { name: "取消", exact: true }).click();
      await expect(urlInput).toBeEnabled();
      await urlInput.fill(repoB);
      await gitDialog.getByRole("button", { name: "检查", exact: true }).click();

      await expect(gitDialog.locator(".skill-candidate")).toHaveCount(1);
      await expect(gitDialog.locator(".skill-candidate")).toContainText("fresh-b");
      await expect(gitDialog.locator(".skill-git-results-head")).toContainText(commitB.slice(0, 12));

      releaseA();
      await page.waitForTimeout(200);
      await expect(gitDialog.locator(".skill-candidate")).not.toContainText("stale-a");
      await expect(gitDialog.locator(".skill-candidate")).toContainText("fresh-b");

      const importButton = gitDialog.getByRole("button", { name: "导入选中的 1 项", exact: true });
      await importButton.click();
      await expect.poll(() => jobPosts).toBe(1);
      const busyButton = gitDialog.getByRole("button", { name: "导入中", exact: true });
      await expect(busyButton).toBeDisabled();
      await busyButton.click({ force: true });
      expect(jobPosts).toBe(1);
      releaseJob();
    } finally {
      releaseA();
      releaseJob();
      await page.unroute("**/api/skills/import-git/inspect");
      await page.unroute("**/api/skills/import-git/jobs");
      await page.unroute("**/api/skills/import-git/jobs/*");
    }
  });
});
