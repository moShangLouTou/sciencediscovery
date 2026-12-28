// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-07 global model usage and period statistics in L2 mocked
 *   UI (zh-CN): default week metrics/table/updated timestamp, all four range
 *   filters and query parameters, empty-state transitions, skeleton/revisit
 *   cache behavior, reported zero vs unreported/legacy responses, compact full
 *   precision and Unicode/multi-profile ordering, rapid range-switch stale
 *   response and stale error isolation, in-flight refresh disable, 503/500
 *   error retry recovery, per-range cache isolation, and invalid generatedAt
 *   resilience.
 * Cases: E2E-M15-07-01, E2E-M15-07-02, E2E-M15-07-03, E2E-M15-07-04,
 *   E2E-M15-07-05, E2E-M15-07-06, E2E-M15-07-07, E2E-M15-07-08, E2E-M15-07-09,
 *   E2E-M15-07-10, E2E-M15-07-11, E2E-M15-07-12.
 * Steps:
 *   1. Seed isolated L2 mocked API state (1 baseline model + configurable
 *      /api/usage/analytics route handler) with TOKEN_STORAGE_KEY and
 *      LOCALE_STORAGE_KEY = "zh-CN" and a fixed clock/timezone.
 *   2. Exercise Settings > Model usage across range switching, empty states,
 *      skeleton/cache revisits, reporting edge cases, rapid out-of-order
 *      responses/errors, refresh concurrency guard, retry recovery, and
 *      invalid generatedAt timestamps.
 *   3. Assert exact query params, rendered values/titles, interception counts
 *      >= 1, and clean state with route cleanup in finally.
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
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import type { DailyModelUsageSummary, ModelUsageAnalyticsSummary, ModelUsageReporting } from "@sciencediscovery/schema";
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

const FIXED_NOW = new Date("2026-07-15T10:30:00Z");
const ANALYTICS_GLOB = "**/api/usage/analytics*";
const BASE_MODEL = {
  id: "model-usage-base",
  name: "基线模型",
  model: "base-model",
  baseUrl: "http://127.0.0.1:49999/v1",
  apiProtocol: "openai-chat-completions" as const,
  apiVariant: "openai" as const,
  hasApiToken: true,
  vision: false,
  thinkingMode: "auto" as const,
  proxyPolicy: { mode: "system" as const },
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-01T00:00:00Z",
};

function makeReporting(overrides: Partial<ModelUsageReporting> = {}): ModelUsageReporting {
  return {
    invocationCount: 1,
    reportedInputCount: 1,
    reportedOutputCount: 1,
    reportedTotalCount: 1,
    ...overrides,
  };
}

function makeDaily(overrides: Partial<DailyModelUsageSummary> = {}): DailyModelUsageSummary {
  const reporting = "reporting" in overrides ? overrides.reporting : makeReporting();
  return {
    date: "2026-07-15",
    modelProfileId: "prof-a",
    modelProfileName: "模型甲",
    model: "shared-llm",
    inputTokens: 80,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 100,
    estimatedCosts: [],
    ...(reporting !== undefined ? { reporting } : {}),
    ...overrides,
  };
}

function makeSummary(
  dailyByModel: DailyModelUsageSummary[],
  options: {
    timeZone?: string;
    generatedAt?: string;
    overviewReporting?: ModelUsageReporting | null;
    from?: string;
    to?: string;
  } = {},
): ModelUsageAnalyticsSummary {
  const inputTokens = dailyByModel.reduce((sum, row) => sum + row.inputTokens, 0);
  const outputTokens = dailyByModel.reduce((sum, row) => sum + row.outputTokens, 0);
  const totalTokens = dailyByModel.reduce((sum, row) => sum + row.totalTokens, 0);
  const cacheReadTokens = dailyByModel.reduce((sum, row) => sum + row.cacheReadTokens, 0);
  const cacheWriteTokens = dailyByModel.reduce((sum, row) => sum + row.cacheWriteTokens, 0);

  let reporting: ModelUsageReporting | undefined;
  if (options.overviewReporting === null) {
    reporting = undefined;
  } else if (options.overviewReporting) {
    reporting = options.overviewReporting;
  } else if (dailyByModel.every((row) => row.reporting)) {
    reporting = dailyByModel.reduce<ModelUsageReporting>(
      (acc, row) => ({
        invocationCount: acc.invocationCount + (row.reporting?.invocationCount ?? 0),
        reportedInputCount: acc.reportedInputCount + (row.reporting?.reportedInputCount ?? 0),
        reportedOutputCount: acc.reportedOutputCount + (row.reporting?.reportedOutputCount ?? 0),
        reportedTotalCount: acc.reportedTotalCount + (row.reporting?.reportedTotalCount ?? 0),
      }),
      { invocationCount: 0, reportedInputCount: 0, reportedOutputCount: 0, reportedTotalCount: 0 },
    );
  }

  return {
    dailyByModel,
    filters: {
      timeZone: options.timeZone ?? "Asia/Shanghai",
      ...(options.from ? { from: options.from } : {}),
      ...(options.to ? { to: options.to } : {}),
    },
    generatedAt: options.generatedAt ?? "2026-07-15T10:25:00Z",
    overview: {
      cacheReadTokens,
      cacheWriteTokens,
      estimatedCosts: [],
      inputTokens,
      outputTokens,
      totalTokens,
      ...(reporting ? { reporting } : {}),
    },
  };
}

function classifyRange(url: URL): "today" | "week" | "month" | "all" {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (!from && !to) return "all";
  if (from === to) return "today";
  if (from && to) {
    const diffDays = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
    if (diffDays <= 7) return "week";
    return "month";
  }
  return "all";
}

async function prepareZhPage(page: Page) {
  await page.clock.setFixedTime(FIXED_NOW);
  await page.addInitScript(
    ({ tokenKey, tokenValue, localeKey }) => {
      window.localStorage.setItem(tokenKey, tokenValue);
      window.localStorage.setItem(localeKey, "zh-CN");
    },
    { tokenKey: TOKEN_STORAGE_KEY, tokenValue: TOKEN, localeKey: LOCALE_STORAGE_KEY },
  );
  await installMockApi(page, { models: [BASE_MODEL] });
}

async function openUsageSettings(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "模型用量", exact: true }).click();
  await expect(dialog.getByRole("group", { name: "统计时间范围", exact: true })).toBeVisible();
  return dialog;
}

function fulfillJson(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test.describe("M15-07 model usage lifecycle (L2 mocked zh-CN)", { tag: tags }, () => {
  test.use({ timezoneId: "Asia/Shanghai" });

  test("E2E-M15-07-01 default week range renders metric cards, full-precision titles, model table, and updated timestamp", async ({ page }) => {
    await prepareZhPage(page);
    let intercepted = 0;
    const summary = makeSummary([
      makeDaily({ modelProfileId: "prof-a", modelProfileName: "分析模型 A", model: "qwen-plus", inputTokens: 1200, outputTokens: 340, totalTokens: 1540 }),
    ], { timeZone: "Asia/Shanghai", generatedAt: "2026-07-15T10:20:00Z" });
    await page.route(ANALYTICS_GLOB, async (route) => {
      intercepted += 1;
      await fulfillJson(route, summary);
    });
    try {
      const dialog = await openUsageSettings(page);
      const weekPill = dialog.getByRole("button", { name: "近 7 天", exact: true });
      await expect(weekPill).toHaveAttribute("aria-pressed", "true");

      const metrics = dialog.locator(".usage-settings-metric dd");
      await expect(metrics).toHaveCount(3);
      await expect(metrics.nth(0)).toHaveAttribute("title", "1,540");
      await expect(metrics.nth(1)).toHaveAttribute("title", "1,200");
      await expect(metrics.nth(2)).toHaveAttribute("title", "340");

      const rows = dialog.getByRole("table", { name: "按模型统计（Token）" }).locator("tbody tr");
      await expect(rows).toHaveCount(1);
      await expect(rows.first().getByRole("rowheader")).toContainText("分析模型 A");
      await expect(rows.first().getByRole("rowheader")).toContainText("qwen-plus");
      await expect(rows.first().getByRole("cell")).toHaveText(["1,200", "340", "1,540"]);

      await expect(dialog.locator(".settings-detail-meta")).toContainText("更新时间 ·");
      expect(intercepted).toBeGreaterThanOrEqual(1);
    } finally {
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-02 switching today, week, month, and all sends exact calendar query parameters and updates totals", async ({ page }) => {
    await prepareZhPage(page);
    const seen: Array<{ from: string | null; to: string | null; timeZone: string | null; includeExchangeRates: string | null }> = [];
    const byRange = {
      today: makeSummary([makeDaily({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })]),
      week: makeSummary([makeDaily({ inputTokens: 100, outputTokens: 50, totalTokens: 150 })]),
      month: makeSummary([makeDaily({ inputTokens: 300, outputTokens: 100, totalTokens: 400 })]),
      all: makeSummary([makeDaily({ inputTokens: 900, outputTokens: 100, totalTokens: 1000 })]),
    };
    await page.route(ANALYTICS_GLOB, async (route) => {
      const url = new URL(route.request().url());
      seen.push({
        from: url.searchParams.get("from"),
        to: url.searchParams.get("to"),
        timeZone: url.searchParams.get("timeZone"),
        includeExchangeRates: url.searchParams.get("includeExchangeRates"),
      });
      await fulfillJson(route, byRange[classifyRange(url)]);
    });
    try {
      const dialog = await openUsageSettings(page);
      const total = dialog.locator(".usage-settings-metric dd").nth(0);
      await expect(total).toHaveAttribute("title", "150");

      await dialog.getByRole("button", { name: "今日", exact: true }).click();
      await expect(total).toHaveAttribute("title", "15");

      await dialog.getByRole("button", { name: "近 30 天", exact: true }).click();
      await expect(total).toHaveAttribute("title", "400");

      await dialog.getByRole("button", { name: "全部", exact: true }).click();
      await expect(total).toHaveAttribute("title", "1,000");

      expect(seen).toEqual([
        { from: "2026-07-09", to: "2026-07-15", timeZone: "Asia/Shanghai", includeExchangeRates: "false" },
        { from: "2026-07-15", to: "2026-07-15", timeZone: "Asia/Shanghai", includeExchangeRates: "false" },
        { from: "2026-06-16", to: "2026-07-15", timeZone: "Asia/Shanghai", includeExchangeRates: "false" },
        { from: null, to: null, timeZone: "Asia/Shanghai", includeExchangeRates: "false" },
      ]);
    } finally {
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-03 switching from populated range to empty range shows empty state without stale table rows", async ({ page }) => {
    await prepareZhPage(page);
    let intercepted = 0;
    await page.route(ANALYTICS_GLOB, async (route) => {
      intercepted += 1;
      const range = classifyRange(new URL(route.request().url()));
      if (range === "today") {
        await fulfillJson(route, makeSummary([]));
      } else {
        await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: "本周模型" })]));
      }
    });
    try {
      const dialog = await openUsageSettings(page);
      await expect(dialog.locator(".usage-settings-table tbody tr")).toHaveCount(1);
      await expect(dialog.getByText("本周模型", { exact: true })).toBeVisible();

      await dialog.getByRole("button", { name: "今日", exact: true }).click();
      await expect(dialog.getByText("所选时间范围内暂无模型用量记录。", { exact: true })).toBeVisible();
      await expect(dialog.locator(".usage-settings-table")).toHaveCount(0);
      await expect(dialog.getByText("本周模型", { exact: true })).toHaveCount(0);
      await expect(dialog.locator(".usage-settings-metric dd").nth(0)).toHaveAttribute("title", "0");
      expect(intercepted).toBe(2);
    } finally {
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-04 initial load shows skeleton and revisiting cached range paints remembered summary while refreshing", async ({ page }) => {
    await prepareZhPage(page);
    let reads = 0;
    let releaseFirst = deferred();
    let releaseRevisit = deferred();
    await page.route(ANALYTICS_GLOB, async (route) => {
      reads += 1;
      const n = reads;
      if (n === 1) await releaseFirst.promise;
      if (n === 2) await releaseRevisit.promise;
      await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: n === 1 ? "缓存首轮模型" : "后台刷新模型", totalTokens: n === 1 ? 100 : 250 })]));
    });
    try {
      const dialog = await openUsageSettings(page);
      const skeleton = dialog.locator(".settings-skeleton");
      await expect(skeleton).toBeVisible();
      await expect(dialog.locator(".settings-skeleton-block.is-usage-metric-label")).toHaveCount(3);
      await expect(dialog.locator(".settings-skeleton-row")).toHaveCount(4);

      releaseFirst.resolve();
      await expect(dialog.getByText("缓存首轮模型", { exact: true })).toBeVisible();
      await expect(skeleton).toHaveCount(0);

      await dialog.getByRole("button", { name: "通用", exact: true }).click();
      await dialog.getByRole("button", { name: "模型用量", exact: true }).click();
      // Remembered value renders immediately without skeleton while revisit request is held.
      await expect(dialog.getByText("缓存首轮模型", { exact: true })).toBeVisible();
      await expect(skeleton).toHaveCount(0);
      await expect.poll(() => reads).toBe(2);

      releaseRevisit.resolve();
      await expect(dialog.getByText("后台刷新模型", { exact: true })).toBeVisible();
      await expect(dialog.locator(".usage-settings-metric dd").nth(0)).toHaveAttribute("title", "250");
    } finally {
      releaseFirst.resolve();
      releaseRevisit.resolve();
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-05 distinguishes reported zero from unreported counts and legacy responses without reporting metadata", async ({ page }) => {
    await prepareZhPage(page);
    let mode: "partial" | "legacy" = "partial";
    let intercepted = 0;
    await page.route(ANALYTICS_GLOB, async (route) => {
      intercepted += 1;
      if (mode === "partial") {
        const reporting = makeReporting({ invocationCount: 2, reportedInputCount: 0, reportedOutputCount: 2, reportedTotalCount: 2 });
        await fulfillJson(route, makeSummary([
          makeDaily({ inputTokens: 0, outputTokens: 0, totalTokens: 0, reporting }),
        ], { overviewReporting: reporting }));
      } else {
        await fulfillJson(route, makeSummary([
          makeDaily({ inputTokens: 0, outputTokens: 12, totalTokens: 12, reporting: undefined }),
        ], { overviewReporting: null }));
      }
    });
    try {
      const dialog = await openUsageSettings(page);
      const metrics = dialog.locator(".usage-settings-metric dd");
      await expect(metrics.nth(0)).toHaveText("0");
      await expect(metrics.nth(0)).toHaveAttribute("title", "0");
      await expect(metrics.nth(1)).toHaveText("—");
      await expect(metrics.nth(1)).toHaveAttribute("title", "未上报");
      await expect(metrics.nth(2)).toHaveText("0");
      await expect(dialog.locator(".usage-settings-table tbody tr").getByRole("cell")).toHaveText(["—", "0", "0"]);
      await expect(dialog.getByRole("status")).toContainText("仅包含已上报用量，实际用量可能更高。");

      mode = "legacy";
      await dialog.getByRole("button", { name: "今日", exact: true }).click();
      await expect(metrics.nth(0)).toHaveText("12");
      await expect(metrics.nth(1)).toHaveText("—");
      await expect(metrics.nth(1)).toHaveAttribute("title", "未上报");
      await expect(metrics.nth(2)).toHaveText("12");
      await expect(dialog.getByRole("status")).toContainText("仅包含已上报用量，实际用量可能更高。");
      expect(intercepted).toBe(2);
    } finally {
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-06 formats compact large totals with exact titles, separates profiles sharing a model, sorts descending, and handles Unicode names", async ({ page }) => {
    await prepareZhPage(page);
    const longUnicode = `研究助手-${"超长名称β".repeat(6)}`;
    let intercepted = 0;
    await page.route(ANALYTICS_GLOB, async (route) => {
      intercepted += 1;
      await fulfillJson(route, makeSummary([
        makeDaily({ modelProfileId: "prof-low", modelProfileName: "低消耗配置", model: "same-model", inputTokens: 100, outputTokens: 20, totalTokens: 120 }),
        makeDaily({ modelProfileId: "prof-high", modelProfileName: longUnicode, model: "same-model", inputTokens: 1_234_400, outputTokens: 47, totalTokens: 1_234_447 }),
      ]));
    });
    try {
      const dialog = await openUsageSettings(page);
      const total = dialog.locator(".usage-settings-metric dd").nth(0);
      await expect(total).toHaveText("123.5万");
      await expect(total).toHaveAttribute("title", "1,234,567");

      const rows = dialog.locator(".usage-settings-table tbody tr");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0).getByRole("rowheader")).toContainText(longUnicode);
      await expect(rows.nth(0).getByRole("cell")).toHaveText(["1,234,400", "47", "1,234,447"]);
      await expect(rows.nth(1).getByRole("rowheader")).toContainText("低消耗配置");
      await expect(rows.nth(1).getByRole("cell")).toHaveText(["100", "20", "120"]);
      expect(intercepted).toBe(1);
    } finally {
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-07 rapid week -> month -> today switching prevents out-of-order stale responses from overwriting today or poisoning cache", async ({ page }) => {
    await prepareZhPage(page);
    const holdWeek = deferred();
    const holdMonth = deferred();
    let weekDelivered = false;
    let monthDelivered = false;
    let weekCalls = 0;
    let monthCalls = 0;
    let todayCalls = 0;

    await page.route(ANALYTICS_GLOB, async (route) => {
      const range = classifyRange(new URL(route.request().url()));
      if (range === "week") {
        weekCalls += 1;
        const call = weekCalls;
        if (call === 1) await holdWeek.promise;
        await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: call === 1 ? "过期周数据" : "最新周数据", totalTokens: call === 1 ? 777 : 888 })])).catch(() => undefined);
        if (call === 1) weekDelivered = true;
        return;
      }
      if (range === "month") {
        monthCalls += 1;
        const call = monthCalls;
        if (call === 1) await holdMonth.promise;
        await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: "过期月数据", totalTokens: 999 })])).catch(() => undefined);
        if (call === 1) monthDelivered = true;
        return;
      }
      todayCalls += 1;
      await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: "今日真值", totalTokens: 42 })]));
    });
    try {
      const dialog = await openUsageSettings(page);
      await expect.poll(() => weekCalls).toBe(1);
      await dialog.getByRole("button", { name: "近 30 天", exact: true }).click();
      await expect.poll(() => monthCalls).toBe(1);
      await dialog.getByRole("button", { name: "今日", exact: true }).click();
      await expect.poll(() => todayCalls).toBe(1);

      const total = dialog.locator(".usage-settings-metric dd").nth(0);
      await expect(total).toHaveAttribute("title", "42");
      await expect(dialog.getByText("今日真值", { exact: true })).toBeVisible();

      // Release stale month then stale week after today has already rendered.
      holdMonth.resolve();
      holdWeek.resolve();
      await expect.poll(() => monthDelivered && weekDelivered).toBe(true);
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

      await expect(total).toHaveAttribute("title", "42");
      await expect(dialog.getByText("今日真值", { exact: true })).toBeVisible();
      await expect(dialog.getByText("过期月数据", { exact: true })).toHaveCount(0);
      await expect(dialog.getByText("过期周数据", { exact: true })).toHaveCount(0);

      // Returning to week must fetch fresh week data rather than serving the aborted stale response from cache.
      await dialog.getByRole("button", { name: "近 7 天", exact: true }).click();
      await expect(dialog.getByText("最新周数据", { exact: true })).toBeVisible();
      await expect(total).toHaveAttribute("title", "888");
      await expect(dialog.getByText("过期周数据", { exact: true })).toHaveCount(0);
    } finally {
      holdWeek.resolve();
      holdMonth.resolve();
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-08 late 500 error from abandoned range does not surface on newly selected range", async ({ page }) => {
    await prepareZhPage(page);
    const holdWeekErr = deferred();
    let weekErrDelivered = false;
    await page.route(ANALYTICS_GLOB, async (route) => {
      const range = classifyRange(new URL(route.request().url()));
      if (range === "week") {
        await holdWeekErr.promise;
        await fulfillJson(route, { error: "Abandoned week 500 error" }, 500).catch(() => undefined);
        weekErrDelivered = true;
        return;
      }
      await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: "正常今日模型", totalTokens: 66 })]));
    });
    try {
      const dialog = await openUsageSettings(page);
      await dialog.getByRole("button", { name: "今日", exact: true }).click();
      await expect(dialog.getByText("正常今日模型", { exact: true })).toBeVisible();

      holdWeekErr.resolve();
      await expect.poll(() => weekErrDelivered).toBe(true);
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

      await expect(dialog.getByText("Abandoned week 500 error", { exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
      await expect(dialog.getByText("正常今日模型", { exact: true })).toBeVisible();
    } finally {
      holdWeekErr.resolve();
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-09 refresh button shows aria-busy and stays disabled while reload is in flight", async ({ page }) => {
    await prepareZhPage(page);
    const holdRefresh = deferred();
    let reads = 0;
    await page.route(ANALYTICS_GLOB, async (route) => {
      reads += 1;
      if (reads === 2) await holdRefresh.promise;
      await fulfillJson(route, makeSummary([makeDaily({ totalTokens: reads === 1 ? 10 : 20 })]));
    });
    try {
      const dialog = await openUsageSettings(page);
      const total = dialog.locator(".usage-settings-metric dd").nth(0);
      await expect(total).toHaveAttribute("title", "10");

      const refresh = dialog.getByRole("button", { name: "刷新", exact: true });
      await expect(refresh).toBeEnabled();
      await refresh.click();

      const busy = dialog.getByRole("button", { name: "刷新中…", exact: true });
      await expect(busy).toBeDisabled();
      await expect(busy).toHaveAttribute("aria-busy", "true");
      await expect.poll(() => reads).toBe(2);

      releaseOrHoldCheck();
      function releaseOrHoldCheck() {
        expect(reads).toBe(2);
      }

      holdRefresh.resolve();
      await expect(refresh).toBeEnabled();
      await expect(refresh).toHaveAttribute("aria-busy", "false");
      await expect(total).toHaveAttribute("title", "20");
    } finally {
      holdRefresh.resolve();
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-10 initial HTTP 503 shows error alert without stale table and retries cleanly", async ({ page }) => {
    await prepareZhPage(page);
    let attempts = 0;
    await page.route(ANALYTICS_GLOB, async (route) => {
      attempts += 1;
      if (attempts === 1) {
        await fulfillJson(route, { error: "用量统计服务暂不可用" }, 503);
        return;
      }
      await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: "恢复后模型", totalTokens: 55 })]));
    });
    try {
      const dialog = await openUsageSettings(page);
      await expect(dialog.getByText("用量统计服务暂不可用", { exact: true })).toBeVisible();
      await expect(dialog.locator(".usage-settings-table")).toHaveCount(0);

      await dialog.getByRole("button", { name: "重试", exact: true }).click();
      await expect(dialog.getByText("恢复后模型", { exact: true })).toBeVisible();
      await expect(dialog.getByText("用量统计服务暂不可用", { exact: true })).toHaveCount(0);
      await expect(dialog.locator(".usage-settings-metric dd").nth(0)).toHaveAttribute("title", "55");
      expect(attempts).toBe(2);
    } finally {
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-11 manual refresh HTTP 500 preserves rendered usage until retry succeeds", async ({ page }) => {
    await prepareZhPage(page);
    let attempts = 0;
    await page.route(ANALYTICS_GLOB, async (route) => {
      attempts += 1;
      if (attempts === 2) {
        await fulfillJson(route, { error: "刷新统计失败" }, 500);
        return;
      }
      await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: attempts === 1 ? "原有模型" : "新数据模型", totalTokens: attempts === 1 ? 30 : 90 })]));
    });
    try {
      const dialog = await openUsageSettings(page);
      const total = dialog.locator(".usage-settings-metric dd").nth(0);
      await expect(total).toHaveAttribute("title", "30");
      await expect(dialog.getByText("原有模型", { exact: true })).toBeVisible();

      await dialog.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(dialog.getByText("刷新统计失败", { exact: true })).toBeVisible();
      // Previous rendered data must remain visible under the error panel.
      await expect(total).toHaveAttribute("title", "30");
      await expect(dialog.getByText("原有模型", { exact: true })).toBeVisible();

      await dialog.getByRole("button", { name: "重试", exact: true }).click();
      await expect(dialog.getByText("刷新统计失败", { exact: true })).toHaveCount(0);
      await expect(total).toHaveAttribute("title", "90");
      await expect(dialog.getByText("新数据模型", { exact: true })).toBeVisible();
      expect(attempts).toBe(3);
    } finally {
      await page.unroute(ANALYTICS_GLOB);
    }
  });

  test("E2E-M15-07-12 per-range cache stays isolated and invalid generatedAt hides updated timestamp without crashing", async ({ page }) => {
    await prepareZhPage(page);
    const holdTodayRevisit = deferred();
    let todayCalls = 0;
    let weekCalls = 0;
    await page.route(ANALYTICS_GLOB, async (route) => {
      const range = classifyRange(new URL(route.request().url()));
      if (range === "week") {
        weekCalls += 1;
        await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: "周范围模型", totalTokens: 700 })], { generatedAt: "not-a-timestamp" }));
        return;
      }
      todayCalls += 1;
      if (todayCalls === 2) await holdTodayRevisit.promise;
      await fulfillJson(route, makeSummary([makeDaily({ modelProfileName: "今日范围模型", totalTokens: todayCalls === 1 ? 11 : 22 })]));
    });
    try {
      const dialog = await openUsageSettings(page);
      const total = dialog.locator(".usage-settings-metric dd").nth(0);
      await expect(dialog.getByText("周范围模型", { exact: true })).toBeVisible();
      await expect(total).toHaveAttribute("title", "700");
      await expect(dialog.locator(".settings-detail-meta")).toHaveCount(0);

      await dialog.getByRole("button", { name: "今日", exact: true }).click();
      await expect(dialog.getByText("今日范围模型", { exact: true })).toBeVisible();
      await expect(total).toHaveAttribute("title", "11");
      await expect(dialog.locator(".settings-detail-meta")).toContainText("更新时间 ·");

      // Switch back to week then revisit today while held: must paint cached today (11), never week (700).
      await dialog.getByRole("button", { name: "近 7 天", exact: true }).click();
      await expect(total).toHaveAttribute("title", "700");

      await dialog.getByRole("button", { name: "今日", exact: true }).click();
      await expect(dialog.getByText("今日范围模型", { exact: true })).toBeVisible();
      await expect(total).toHaveAttribute("title", "11");
      await expect.poll(() => todayCalls).toBe(2);

      holdTodayRevisit.resolve();
      await expect(total).toHaveAttribute("title", "22");
      expect(weekCalls).toBeGreaterThanOrEqual(2);
    } finally {
      holdTodayRevisit.resolve();
      await page.unroute(ANALYTICS_GLOB);
    }
  });
});
