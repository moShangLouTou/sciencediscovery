import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type JsonRecord,
} from "../../../apps/desktop/e2e/fixtures.js";

const here = dirname(fileURLToPath(import.meta.url));

function buildDataset(sessionCount: number, artifactsPerSession: number) {
  const sessions = [];
  const artifactsBySession: Record<string, JsonRecord[]> = {};
  const sessionArtifacts: Record<string, JsonRecord[]> = {};
  const artifactVersions: Record<string, JsonRecord[]> = {};
  for (let i = 1; i <= sessionCount; i += 1) {
    const id = `session-${i}`;
    const title = `研究会话 ${i}`;
    sessions.push(makeSessionWithTranscript({ id, title }));
    artifactsBySession[id] = [];
    sessionArtifacts[id] = [];
    for (let j = 1; j <= artifactsPerSession; j += 1) {
      const artifactId = `${id}-art-${j}`;
      const name = `artifact-${j}.md`;
      const artifact: JsonRecord = {
        createdAt: "2026-10-01T08:00:00.000Z",
        createdInSessionId: id,
        createdInSessionTitle: title,
        id: artifactId,
        kind: "document",
        logicalName: name,
        name,
        origin: "run",
        projectId: "project-1",
        sessionId: id,
        title: `产物 ${id}-${j}`,
        updatedAt: "2026-10-01T09:30:00.000Z",
      };
      const version: JsonRecord = {
        artifactId,
        content: { hash: `sha256:${artifactId}` },
        createdAt: "2026-10-01T09:30:00.000Z",
        executionRunIds: [],
        id: `${artifactId}-v1`,
        inputArtifactVersionIds: [],
        mediaType: "text/markdown",
        projectId: "project-1",
        sessionId: id,
        sourcePath: `reports/${name}`,
        version: 1,
      };
      artifactsBySession[id]!.push({ artifact, version });
      sessionArtifacts[id]!.push(artifact);
      artifactVersions[`${id}|${artifactId}`] = [version];
    }
  }
  return { sessions, artifactsBySession, sessionArtifacts, artifactVersions };
}

const out: Record<string, unknown> = {};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("verify 35x10 uses artifact-directory with zero /versions fan-out", async ({ page }) => {
  const data = buildDataset(35, 10);
  const directoryCalls: string[] = [];
  const legacyArtifactsCalls: string[] = [];
  const legacyVersionsCalls: string[] = [];
  const outputsCalls: string[] = [];

  await installMockApi(page, {
    sessions: data.sessions,
    artifactsBySession: data.artifactsBySession,
    sessionArtifacts: data.sessionArtifacts,
    artifactVersions: data.artifactVersions,
  });
  await page.route(/\/api\/sessions\/([^/]+)\/(artifact-directory|artifact-outputs|artifacts(\/[^/]+\/versions)?)$/, async (route) => {
    const url = new URL(route.request().url());
    const match = /^\/api\/sessions\/([^/]+)\/artifact-directory$/.exec(url.pathname);
    if (match) {
      directoryCalls.push(url.pathname);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(data.artifactsBySession[match[1]!] ?? []),
      });
      return;
    }
    if (url.pathname.endsWith("/artifact-outputs")) outputsCalls.push(url.pathname);
    else if (url.pathname.endsWith("/artifacts")) legacyArtifactsCalls.push(url.pathname);
    else legacyVersionsCalls.push(url.pathname);
    await route.fallback();
  });

  await page.goto("/");
  await expect(page.getByRole("button", { name: "工作区面板" })).toBeVisible();
  await expect.poll(() => directoryCalls.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(35);
  await page.waitForLoadState("networkidle");

  await page.getByRole("button", { name: "工作区面板" }).click();
  await expect(page.locator(".panel-output-head")).toHaveCount(35);
  await expect(page.locator("button.panel-list-row")).toHaveCount(10);

  expect(legacyArtifactsCalls).toHaveLength(0);
  expect(legacyVersionsCalls).toHaveLength(0);
  out.sessions_35x10_after = {
    artifactOutputs: outputsCalls.length,
    artifactDirectory: directoryCalls.length,
    legacyArtifacts: legacyArtifactsCalls.length,
    legacyVersions: legacyVersionsCalls.length,
    totalArtifactRequests: outputsCalls.length + directoryCalls.length + legacyArtifactsCalls.length + legacyVersionsCalls.length,
  };
});

test("verify 400ms delayed load shows loading status instead of empty message", async ({ page }) => {
  const data = buildDataset(14, 3);
  await installMockApi(page, {
    sessions: data.sessions,
    artifactsBySession: data.artifactsBySession,
    sessionArtifacts: data.sessionArtifacts,
    artifactVersions: data.artifactVersions,
  });
  await page.route(/\/api\/sessions\/([^/]+)\/(artifact-directory|artifact-outputs)$/, async (route) => {
    const url = new URL(route.request().url());
    await new Promise((r) => setTimeout(r, 400));
    const match = /^\/api\/sessions\/([^/]+)\/artifact-directory$/.exec(url.pathname);
    if (match) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(data.artifactsBySession[match[1]!] ?? []),
      });
      return;
    }
    await route.fallback();
  });

  await page.goto("/");
  await page.getByRole("button", { name: "工作区面板" }).click();
  await expect(page.locator(".workspace-panel")).toBeVisible();

  const loadingText = await page.locator(".panel-loading").textContent();
  const emptyCountDuring = await page.locator(".panel-empty").count();
  await expect(page.locator(".panel-loading")).toBeVisible();
  await expect(page.locator(".panel-empty")).toHaveCount(0);

  await expect(page.locator(".panel-output-head")).toHaveCount(14, { timeout: 10_000 });
  const loadingCountAfter = await page.locator(".panel-loading").count();
  expect(loadingCountAfter).toBe(0);

  out.delayed_loading_after = {
    loadingText: loadingText?.trim() ?? null,
    emptyCountDuring,
    loadingCountAfter,
  };
});

test.afterAll(() => {
  writeFileSync(resolve(here, "results-after.json"), JSON.stringify(out, null, 2));
});
