// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-06 run quotas and Conda/pip global package source settings
 *   in L2 mocked UI (zh-CN): full field display and saves, unlimited toggles and
 *   fallbacks, Conda vs pip preset filtering, legacy missing-concurrency defaults,
 *   numeric/range/rounding validation, ListSelect keyboard behavior, in-flight
 *   pending disable, and 503 failure rollback/retry recovery.
 * Cases: E2E-M15-06-01, E2E-M15-06-02, E2E-M15-06-03, E2E-M15-06-04, E2E-M15-06-05,
 *   E2E-M15-06-06, E2E-M15-06-07, E2E-M15-06-08, E2E-M15-06-09, E2E-M15-06-10,
 *   E2E-M15-06-11, E2E-M15-06-12.
 * Steps:
 *   1. Seed isolated L2 mocked API state (1 baseline model + configurable quotas
 *      and environment sources) with TOKEN_STORAGE_KEY and LOCALE_STORAGE_KEY = "zh-CN".
 *   2. Exercise Settings > Run quotas and Settings > Runtime environments > Global
 *      package sources across valid saves, unlimited toggles, invalid inputs,
 *      keyboard navigation, pending disables, and 503 error recovery.
 *   3. Assert exact PUT payloads, interception counts >= 1, and clean state.
 * Environment: Desktop Chromium against in-page mocked /api/** fixtures (zh-CN).
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Synthetic placeholder token only.
 * CostSideEffects: None (all API calls intercepted in-page).
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { EnvironmentSourceSettings, SystemQuotaSettings } from "@sciencediscovery/schema";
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

const GB = 1_000_000_000;
const QUOTA_ENDPOINT = "/api/quota-settings";
const SOURCE_ENDPOINT = "/api/environment-source-settings";

const QUOTA_LABELS = {
  subagents: "并行子智能体",
  workspace: "工作区配额",
  output: "输出保留上限",
  uploadFile: "单文件上传上限",
  uploadRequest: "上传请求上限",
} as const;

const BASELINE_QUOTA: SystemQuotaSettings = {
  maxConcurrentSubagents: 8,
  runnerMaxWorkspaceBytes: 5 * GB,
  runnerMaxOutputBytes: 2 * GB,
  uploadMaxFileBytes: 500_000_000,
  uploadMaxRequestBytes: 2 * GB,
};

const BASELINE_SOURCES: EnvironmentSourceSettings = {
  condaSource: "upstream",
  pipSource: "upstream",
};

const fieldInput = (pane: Locator, label: string) => pane.getByRole("spinbutton", { name: label, exact: true });
const unlimitedSwitch = (pane: Locator, label: string) => pane.getByRole("switch", { name: `${label} · 不限`, exact: true });
const sourceTrigger = (pane: Locator, label: "Conda 源" | "Pip 源") => pane.getByRole("button", { name: label, exact: true });

async function enterValue(pane: Locator, label: string, value: string): Promise<void> {
  const input = fieldInput(pane, label);
  await input.fill(value);
  await input.press("Enter");
}

async function setupL2(
  page: Page,
  options: {
    quota?: SystemQuotaSettings;
    sources?: EnvironmentSourceSettings;
  } = {},
): Promise<{
  quotaState: () => SystemQuotaSettings;
  quotaWrites: SystemQuotaSettings[];
  sourceState: () => EnvironmentSourceSettings;
  sourceWrites: Array<Partial<EnvironmentSourceSettings>>;
  intercepts: { quotaGet: number; quotaPut: number; sourceGet: number; sourcePut: number };
}> {
  let currentQuota: SystemQuotaSettings = structuredClone(options.quota ?? BASELINE_QUOTA);
  let currentSources: EnvironmentSourceSettings = structuredClone(options.sources ?? BASELINE_SOURCES);
  const quotaWrites: SystemQuotaSettings[] = [];
  const sourceWrites: Array<Partial<EnvironmentSourceSettings>> = [];
  const intercepts = { quotaGet: 0, quotaPut: 0, sourceGet: 0, sourcePut: 0 };

  await page.addInitScript(
    ({ tokenKey, token, localeKey }) => {
      window.localStorage.setItem(tokenKey, token);
      window.localStorage.setItem(localeKey, "zh-CN");
    },
    { tokenKey: TOKEN_STORAGE_KEY, token: TOKEN, localeKey: LOCALE_STORAGE_KEY },
  );

  await installMockApi(page, {
    models: [
      {
        id: "m-base",
        name: "Baseline Model",
        model: "gpt-4o-mini",
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "https://example.invalid/v1",
        hasApiToken: true,
        supportsVision: false,
        defaultThinkingMode: "auto",
      },
    ],
  });

  await page.route(`**${QUOTA_ENDPOINT}`, async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      intercepts.quotaGet += 1;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(currentQuota) });
      return;
    }
    if (method === "PUT") {
      intercepts.quotaPut += 1;
      const payload = route.request().postDataJSON() as SystemQuotaSettings;
      quotaWrites.push(payload);
      currentQuota = structuredClone(payload);
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(currentQuota) });
      return;
    }
    await route.fallback();
  });

  await page.route(`**${SOURCE_ENDPOINT}`, async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      intercepts.sourceGet += 1;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(currentSources) });
      return;
    }
    if (method === "PUT") {
      intercepts.sourcePut += 1;
      const patch = route.request().postDataJSON() as Partial<EnvironmentSourceSettings>;
      sourceWrites.push(patch);
      currentSources = { ...currentSources, ...patch };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(currentSources) });
      return;
    }
    await route.fallback();
  });

  return {
    quotaState: () => structuredClone(currentQuota),
    quotaWrites,
    sourceState: () => structuredClone(currentSources),
    sourceWrites,
    intercepts,
  };
}

async function openSettingsPane(page: Page, navLabel: "运行配额" | "运行环境"): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "设置" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: navLabel, exact: true }).click();
  return dialog;
}

test.describe("M15-06 quota and package sources (L2 mocked zh-CN)", { tag: tags }, () => {
  test("E2E-M15-06-01 renders all five quota controls and saves whole-object PUT payloads with timestamp", async ({ page }) => {
    const mock = await setupL2(page);
    const pane = await openSettingsPane(page, "运行配额");

    await expect(fieldInput(pane, QUOTA_LABELS.subagents)).toHaveValue("8");
    await expect(fieldInput(pane, QUOTA_LABELS.workspace)).toHaveValue("5.00");
    await expect(fieldInput(pane, QUOTA_LABELS.output)).toHaveValue("2.00");
    await expect(fieldInput(pane, QUOTA_LABELS.uploadFile)).toHaveValue("0.50");
    await expect(fieldInput(pane, QUOTA_LABELS.uploadRequest)).toHaveValue("2.00");

    await enterValue(pane, QUOTA_LABELS.subagents, "4");
    await expect.poll(() => mock.quotaWrites.length).toBe(1);
    expect(mock.quotaWrites[0]).toEqual({ ...BASELINE_QUOTA, maxConcurrentSubagents: 4 });
    await expect(pane.getByText(/已保存\s*·\s*\d{2}:\d{2}/)).toBeVisible();

    await enterValue(pane, QUOTA_LABELS.workspace, "12.50");
    await expect.poll(() => mock.quotaWrites.length).toBe(2);
    expect(mock.quotaWrites[1]).toEqual({
      ...BASELINE_QUOTA,
      maxConcurrentSubagents: 4,
      runnerMaxWorkspaceBytes: 12_500_000_000,
    });
    expect(mock.intercepts.quotaGet).toBeGreaterThanOrEqual(1);
    expect(mock.intercepts.quotaPut).toBe(2);
  });

  test("E2E-M15-06-02 switches Conda and Pip package source presets with partial PUT payloads", async ({ page }) => {
    const mock = await setupL2(page);
    const pane = await openSettingsPane(page, "运行环境");

    await expect(pane.getByText("全局安装源", { exact: true })).toBeVisible();
    await sourceTrigger(pane, "Conda 源").click();
    await page.getByRole("option", { name: "清华 TUNA", exact: true }).click();
    await expect.poll(() => mock.sourceWrites.length).toBe(1);
    expect(mock.sourceWrites[0]).toEqual({ condaSource: "tsinghua" });
    await expect(sourceTrigger(pane, "Conda 源")).toContainText("清华 TUNA");

    await sourceTrigger(pane, "Pip 源").click();
    await page.getByRole("option", { name: "华为云", exact: true }).click();
    await expect.poll(() => mock.sourceWrites.length).toBe(2);
    expect(mock.sourceWrites[1]).toEqual({ pipSource: "huawei" });
    await expect(sourceTrigger(pane, "Pip 源")).toContainText("华为云");
    expect(mock.sourceState()).toEqual({ condaSource: "tsinghua", pipSource: "huawei" });
    expect(mock.intercepts.sourcePut).toBe(2);
  });

  test("E2E-M15-06-03 toggles byte quotas to unlimited (0) and restores documented fallback values", async ({ page }) => {
    const mock = await setupL2(page);
    const pane = await openSettingsPane(page, "运行配额");

    await unlimitedSwitch(pane, QUOTA_LABELS.output).click();
    await expect.poll(() => mock.quotaState().runnerMaxOutputBytes).toBe(0);
    await expect(unlimitedSwitch(pane, QUOTA_LABELS.output)).toBeChecked();
    await expect(fieldInput(pane, QUOTA_LABELS.output)).toBeDisabled();
    await expect(fieldInput(pane, QUOTA_LABELS.output)).toHaveValue("");

    await unlimitedSwitch(pane, QUOTA_LABELS.output).click();
    await expect.poll(() => mock.quotaState().runnerMaxOutputBytes).toBe(GB);
    await expect(fieldInput(pane, QUOTA_LABELS.output)).toBeEnabled();
    await expect(fieldInput(pane, QUOTA_LABELS.output)).toHaveValue("1.00");

    await unlimitedSwitch(pane, QUOTA_LABELS.workspace).click();
    await expect.poll(() => mock.quotaState().runnerMaxWorkspaceBytes).toBe(0);
    await unlimitedSwitch(pane, QUOTA_LABELS.workspace).click();
    await expect.poll(() => mock.quotaState().runnerMaxWorkspaceBytes).toBe(10 * GB);
    await expect(fieldInput(pane, QUOTA_LABELS.workspace)).toHaveValue("10.00");
  });

  test("E2E-M15-06-04 hides Huawei Cloud from Conda presets while keeping it in Pip presets and ignores no-op pick", async ({ page }) => {
    const mock = await setupL2(page);
    const pane = await openSettingsPane(page, "运行环境");

    await sourceTrigger(pane, "Conda 源").click();
    const condaOptions = page.getByRole("listbox", { name: "Conda 源", exact: true }).getByRole("option");
    await expect(condaOptions).toHaveText(["官方源", "清华 TUNA", "中科大 USTC"]);
    await page.getByRole("option", { name: "官方源", exact: true }).click();
    await expect(page.getByRole("listbox")).toHaveCount(0);

    await sourceTrigger(pane, "Pip 源").click();
    const pipOptions = page.getByRole("listbox", { name: "Pip 源", exact: true }).getByRole("option");
    await expect(pipOptions).toHaveText(["官方源", "清华 TUNA", "中科大 USTC", "华为云"]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(pane).toBeVisible();

    expect(mock.sourceWrites).toEqual([]);
    expect(mock.intercepts.sourcePut).toBe(0);
  });

  test("E2E-M15-06-05 displays legacy quota record missing maxConcurrentSubagents as 10 without auto-migrating", async ({ page }) => {
    const legacy: SystemQuotaSettings = {
      runnerMaxWorkspaceBytes: 5 * GB,
      runnerMaxOutputBytes: GB,
      uploadMaxFileBytes: 250_000_000,
      uploadMaxRequestBytes: GB,
    };
    const mock = await setupL2(page, { quota: legacy });
    const pane = await openSettingsPane(page, "运行配额");

    await expect(fieldInput(pane, QUOTA_LABELS.subagents)).toHaveValue("10");
    await expect(fieldInput(pane, QUOTA_LABELS.uploadFile)).toHaveValue("0.25");
    expect(mock.quotaWrites).toEqual([]);
    expect(mock.intercepts.quotaPut).toBe(0);
  });

  test("E2E-M15-06-06 rejects invalid maxConcurrentSubagents edits locally and accepts valid recovery", async ({ page }) => {
    const mock = await setupL2(page);
    const pane = await openSettingsPane(page, "运行配额");
    const input = fieldInput(pane, QUOTA_LABELS.subagents);

    for (const invalid of ["0", "11", "-1", "3.5", ""]) {
      await enterValue(pane, QUOTA_LABELS.subagents, invalid);
      await expect(input).toHaveAttribute("aria-invalid", "true");
    }
    expect(mock.quotaWrites).toEqual([]);

    await enterValue(pane, QUOTA_LABELS.subagents, "6");
    await expect(input).toHaveAttribute("aria-invalid", "false");
    await expect.poll(() => mock.quotaState().maxConcurrentSubagents).toBe(6);
    expect(mock.intercepts.quotaPut).toBe(1);
  });

  test("E2E-M15-06-07 rejects zero, negative, and overflow byte quotas while rounding 0.016 GB to 0.02 GB", async ({ page }) => {
    const mock = await setupL2(page);
    const pane = await openSettingsPane(page, "运行配额");
    const fileInput = fieldInput(pane, QUOTA_LABELS.uploadFile);

    for (const invalid of ["0", "-0.5", "9123456.78"]) {
      await enterValue(pane, QUOTA_LABELS.uploadFile, invalid);
      await expect(fileInput).toHaveAttribute("aria-invalid", "true");
    }
    expect(mock.quotaWrites).toEqual([]);

    await enterValue(pane, QUOTA_LABELS.uploadFile, "0.016");
    await expect.poll(() => mock.quotaState().uploadMaxFileBytes).toBe(20_000_000);
    await expect(fileInput).toHaveValue("0.02");
    expect(mock.quotaWrites).toEqual([{ ...BASELINE_QUOTA, uploadMaxFileBytes: 20_000_000 }]);
  });

  test("E2E-M15-06-08 supports ListSelect keyboard navigation and Escape cancellation without closing settings", async ({ page }) => {
    const mock = await setupL2(page);
    const pane = await openSettingsPane(page, "运行环境");
    const pip = sourceTrigger(pane, "Pip 源");

    await pip.focus();
    await pip.press("ArrowDown");
    await expect(page.getByRole("listbox", { name: "Pip 源", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(pane).toBeVisible();
    expect(mock.sourceWrites).toEqual([]);

    await pip.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => mock.sourceWrites.length).toBe(1);
    expect(mock.sourceWrites[0]).toEqual({ pipSource: "ustc" });
    await expect(pip).toContainText("中科大 USTC");
  });

  test("E2E-M15-06-09 disables sibling quota controls while a quota PUT is pending", async ({ page }) => {
    const mock = await setupL2(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let heldHits = 0;

    await page.route(`**${QUOTA_ENDPOINT}`, async (route) => {
      if (route.request().method() === "PUT") {
        heldHits += 1;
        await gate;
      }
      await route.fallback();
    });

    try {
      const pane = await openSettingsPane(page, "运行配额");
      await enterValue(pane, QUOTA_LABELS.output, "3.00");
      await expect.poll(() => heldHits).toBe(1);
      await expect(fieldInput(pane, QUOTA_LABELS.subagents)).toBeDisabled();
      await expect(fieldInput(pane, QUOTA_LABELS.workspace)).toBeDisabled();
      await expect(unlimitedSwitch(pane, QUOTA_LABELS.uploadRequest)).toBeDisabled();

      release();
      await expect(fieldInput(pane, QUOTA_LABELS.subagents)).toBeEnabled();
      await enterValue(pane, QUOTA_LABELS.subagents, "3");
      await expect.poll(() => mock.quotaWrites.length).toBe(2);
      expect(mock.quotaWrites[1]).toEqual({
        ...BASELINE_QUOTA,
        runnerMaxOutputBytes: 3 * GB,
        maxConcurrentSubagents: 3,
      });
    } finally {
      release();
    }
  });

  test("E2E-M15-06-10 disables both package source triggers while a source PUT is pending", async ({ page }) => {
    const mock = await setupL2(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let heldHits = 0;

    await page.route(`**${SOURCE_ENDPOINT}`, async (route) => {
      if (route.request().method() === "PUT") {
        heldHits += 1;
        await gate;
      }
      await route.fallback();
    });

    try {
      const pane = await openSettingsPane(page, "运行环境");
      await sourceTrigger(pane, "Conda 源").click();
      await page.getByRole("option", { name: "中科大 USTC", exact: true }).click();
      await expect.poll(() => heldHits).toBe(1);
      await expect(sourceTrigger(pane, "Conda 源")).toBeDisabled();
      await expect(sourceTrigger(pane, "Pip 源")).toBeDisabled();

      release();
      await expect(sourceTrigger(pane, "Pip 源")).toBeEnabled();
      await expect(sourceTrigger(pane, "Conda 源")).toContainText("中科大 USTC");
      expect(mock.sourceState()).toEqual({ condaSource: "ustc", pipSource: "upstream" });
    } finally {
      release();
    }
  });

  test("E2E-M15-06-11 surfaces 503 failure on quota PUT, preserves previous value, and recovers on retry", async ({ page }) => {
    const mock = await setupL2(page);
    let failHits = 0;

    await page.route(`**${QUOTA_ENDPOINT}`, async (route) => {
      if (route.request().method() === "PUT" && failHits === 0) {
        failHits += 1;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Quota store temporarily unavailable" }),
        });
        return;
      }
      await route.fallback();
    });

    const pane = await openSettingsPane(page, "运行配额");
    await enterValue(pane, QUOTA_LABELS.output, "4.00");
    await expect(pane.getByRole("alert")).toContainText("Quota store temporarily unavailable");
    expect(failHits).toBe(1);
    expect(mock.quotaState().runnerMaxOutputBytes).toBe(2 * GB);

    await enterValue(pane, QUOTA_LABELS.output, "4.50");
    await expect.poll(() => mock.quotaState().runnerMaxOutputBytes).toBe(4_500_000_000);
    await expect(pane.getByRole("alert")).toHaveCount(0);
  });

  test("E2E-M15-06-12 surfaces 503 failure on package source PUT, preserves selection, and recovers on retry", async ({ page }) => {
    const mock = await setupL2(page);
    let failHits = 0;

    await page.route(`**${SOURCE_ENDPOINT}`, async (route) => {
      if (route.request().method() === "PUT" && failHits === 0) {
        failHits += 1;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Source store temporarily unavailable" }),
        });
        return;
      }
      await route.fallback();
    });

    const pane = await openSettingsPane(page, "运行环境");
    await sourceTrigger(pane, "Pip 源").click();
    await page.getByRole("option", { name: "清华 TUNA", exact: true }).click();
    await expect(pane.getByRole("alert")).toContainText("Source store temporarily unavailable");
    expect(failHits).toBe(1);
    expect(mock.sourceState().pipSource).toBe("upstream");
    await expect(sourceTrigger(pane, "Pip 源")).toContainText("官方源");

    await sourceTrigger(pane, "Pip 源").click();
    await page.getByRole("option", { name: "华为云", exact: true }).click();
    await expect.poll(() => mock.sourceState().pipSource).toBe("huawei");
    await expect(pane.getByRole("alert")).toHaveCount(0);
    await expect(sourceTrigger(pane, "Pip 源")).toContainText("华为云");
  });
});
