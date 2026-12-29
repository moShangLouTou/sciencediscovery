// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-07 L2 mocked UI session specialist binding, search/filter,
 *   switching/unbinding, disabled and deleted-ID unbinding, loading/Escape dismissal,
 *   subagent detail lazy rendering and failed/timed_out states, stale PATCH race guard,
 *   500 fault recovery, cross-session isolation, and reload persistence.
 * Cases: E2E-M12-07-01, E2E-M12-07-02, E2E-M12-07-03, E2E-M12-07-04, E2E-M12-07-05,
 *   E2E-M12-07-06, E2E-M12-07-07, E2E-M12-07-08, E2E-M12-07-09, E2E-M12-07-10,
 *   E2E-M12-07-11, E2E-M12-07-12.
 * Steps:
 *   1. Open Session settings > Experts, verify binding-vs-delegation hint, bind specialist.
 *   2. Filter specialist list with search input, verify empty state and None retention.
 *   3. Switch between specialists and clear binding back to None.
 *   4. Verify disabled specialist stays locked for re-selection yet allows unbinding.
 *   5. Verify loading state and Escape dismissal issue zero PATCH requests.
 *   6. Verify completed subagent line opens SubagentDetail with lazy tool-step disclosure.
 *   7. Verify deleted/missing bound specialist ID can still be cleared safely.
 *   8. Verify failed and timed_out subagent cards avoid mislabelling progress as Output.
 *   9. Verify late PATCH response from session A does not overwrite session B after switching.
 *   10. Inject HTTP 500 on PATCH, verify alert and rollback, then recover on retry.
 *   11. Verify binding state stays isolated across two sessions.
 *   12. Reload page and verify persisted specialist binding remains selected.
 * Environment: Desktop mocked Chromium via apps/desktop/e2e/playwright.config.ts in zh-CN.
 * Type: mocked
 * LLM: None.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: Generated synthetic test token only.
 * CostSideEffects: In-memory mock state only; all route overrides removed automatically per page.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import { GUIDE_STORAGE_KEY, TOKEN, TOKEN_STORAGE_KEY, installMockApi, type JsonRecord, type Mock } from "./fixtures.js";

const CREATED_AT = "2026-10-01T08:00:00.000Z";
const MODELS = [{ id: "model-1", model: "qwen-max", name: "Qwen Max", providerId: "provider-1" }];

function makeSpecialist(over: JsonRecord = {}): JsonRecord {
  return {
    builtIn: false,
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: CREATED_AT,
    description: "分析晶体与光谱数据",
    enabled: true,
    enabledSkillIds: [],
    id: "spec-1",
    instructions: "先给出证据，再下结论。",
    name: "晶体专家",
    updatedAt: CREATED_AT,
    ...over,
  };
}

function makeSession(over: JsonRecord = {}): JsonRecord {
  return {
    approvalMode: "always_allow",
    createdAt: CREATED_AT,
    id: "session-a",
    messages: [],
    projectId: "project-1",
    settingsOverrides: { modelId: "model-1" },
    title: "会话 A",
    updatedAt: CREATED_AT,
    ...over,
  };
}

async function openExpertFlyout(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "会话设置", exact: true }).click();
  await page.locator(".session-menu-panel").getByRole("button", { name: /^专家/u }).click();
  const flyout = page.locator(".session-menu-flyout.is-experts");
  await expect(flyout).toBeVisible();
  return flyout;
}

function patchCalls(mock: Mock, sessionId?: string) {
  return mock.calls.filter((call) => {
    if (call.method !== "PATCH") return false;
    if (sessionId) return call.path === `/api/sessions/${sessionId}`;
    return /^\/api\/sessions\/[^/]+$/.test(call.path);
  });
}

function makeSubagentRecord(options: {
  answer?: string;
  description: string;
  error?: string;
  id: string;
  status: "completed" | "failed" | "timed_out";
  steps?: JsonRecord[];
}) {
  const answerText = "已完成。";
  const run = {
    assistantMessageId: "msg-a",
    createdAt: CREATED_AT,
    finishedAt: CREATED_AT,
    id: "run-1",
    prompt: "请委派分析任务",
    queueOrder: 0,
    sessionId: "session-a",
    settingsSnapshot: { enabledConnectorIds: [], enabledSkillIds: [], modelId: "model-1" },
    status: "completed",
    updatedAt: CREATED_AT,
    userMessageId: "msg-u",
  };
  const snapshot: JsonRecord = {
    createdAt: CREATED_AT,
    ...(options.error ? { error: options.error } : {}),
    id: options.id,
    input: { description: options.description, prompt: `执行 ${options.description}`, subagentType: "general-purpose" },
    maxTurns: 12,
    parentTurnId: run.id,
    sessionId: "session-a",
    status: options.status,
    steps: [],
    timeoutSeconds: 600,
    turnCount: 1,
    updatedAt: CREATED_AT,
  };
  const steps: JsonRecord[] = options.steps ?? [
    { content: options.answer ?? "阶段性进度笔记", createdAt: CREATED_AT, id: `${options.id}-s1`, kind: "assistant", status: "completed" },
  ];
  return {
    runEntry: {
      events: [
        { model: { name: "Qwen Max" }, runId: run.id, settings: {}, type: "run.started" },
        { responseId: "resp-1", turn: 1, type: "assistant.response.started" },
        { delta: answerText, responseId: "resp-1", turn: 1, type: "assistant.delta" },
        { subagent: snapshot, type: "subagent.updated" },
        {
          files: [],
          message: { content: answerText, createdAt: CREATED_AT, id: "msg-a", role: "assistant" },
          type: "run.completed",
        },
        { run, status: "completed", type: "run.status" },
      ],
      run,
    },
    subagentDetail: { ...snapshot, steps },
  };
}

test.describe("M12-07 L2 mocked session specialist binding and delegation", () => {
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

  test("E2E-M12-07-01 binding flyout distinguishes binding from delegation and persists selection", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      sessions: [makeSession()],
      specialists: [makeSpecialist({ id: "spec-1", name: "晶体专家" })],
    });
    let patchCount = 0;
    let lastBody: unknown;
    await page.route("**/api/sessions/session-a", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      patchCount += 1;
      lastBody = route.request().postDataJSON();
      return route.fallback();
    });

    await page.goto("/");
    const flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-binding-hint")).toContainText("显式委派");
    await flyout.locator(".expert-row").filter({ hasText: "晶体专家" }).click();
    await expect(flyout).toHaveCount(0);

    await expect.poll(() => patchCount).toBe(1);
    expect(lastBody).toMatchObject({ specialistId: "spec-1" });
    const reopened = await openExpertFlyout(page);
    const selected = reopened.locator(".expert-row").filter({ hasText: "晶体专家" });
    await expect(selected).toHaveAttribute("aria-current", "true");
    await expect(selected.locator(".session-flyout-check")).toBeVisible();
  });

  test("E2E-M12-07-02 expert search filters rows, shows empty state while keeping None, and clears cleanly", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      sessions: [makeSession()],
      specialists: [
        makeSpecialist({ id: "spec-1", name: "晶体专家", description: "XRD 峰位校核" }),
        makeSpecialist({ id: "spec-2", name: "文献评审", description: "DOI 核验" }),
      ],
    });

    await page.goto("/");
    const flyout = await openExpertFlyout(page);
    const search = flyout.getByRole("searchbox", { name: "请输入关键字搜索" });
    await search.fill("文献");
    await expect(flyout.locator(".expert-row").filter({ hasText: "文献评审" })).toBeVisible();
    await expect(flyout.locator(".expert-row").filter({ hasText: "晶体专家" })).toHaveCount(0);

    await search.fill("不存在的关键词");
    await expect(flyout.getByText("没有匹配的专家。", { exact: true })).toBeVisible();
    await expect(flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true })).toBeVisible();

    await search.fill("");
    await expect(flyout.locator(".expert-row").filter({ hasText: "晶体专家" })).toBeVisible();
    await expect(flyout.locator(".expert-row").filter({ hasText: "文献评审" })).toBeVisible();
  });

  test("E2E-M12-07-03 switching specialists and clearing back to None sends exact PATCH payloads", async ({ page }) => {
    const patches: unknown[] = [];
    await installMockApi(page, {
      models: MODELS,
      sessions: [makeSession({ specialistId: "spec-1" })],
      specialists: [
        makeSpecialist({ id: "spec-1", name: "晶体专家" }),
        makeSpecialist({ id: "spec-2", name: "光谱专家" }),
      ],
    });
    await page.route("**/api/sessions/session-a", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      patches.push(route.request().postDataJSON());
      return route.fallback();
    });

    await page.goto("/");
    let flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-row").filter({ hasText: "晶体专家" })).toHaveAttribute("aria-current", "true");
    await flyout.locator(".expert-row").filter({ hasText: "光谱专家" }).click();
    await expect.poll(() => patches.length).toBe(1);
    expect(patches[0]).toMatchObject({ specialistId: "spec-2" });

    flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-row").filter({ hasText: "光谱专家" })).toHaveAttribute("aria-current", "true");
    await flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true }).click();
    await expect.poll(() => patches.length).toBe(2);
    expect(patches[1]).toMatchObject({ specialistId: null });

    flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true })).toHaveAttribute("aria-current", "true");
  });

  test("E2E-M12-07-04 disabled bound specialist blocks re-selection while allowing unbinding via None", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      sessions: [makeSession({ specialistId: "spec-disabled" })],
      specialists: [
        makeSpecialist({ id: "spec-disabled", name: "停用专家", enabled: false }),
        makeSpecialist({ id: "spec-active", name: "可用专家", enabled: true }),
      ],
    });

    await page.goto("/");
    let flyout = await openExpertFlyout(page);
    const disabledRow = flyout.locator(".expert-row").filter({ hasText: "停用专家" });
    await expect(disabledRow).toContainText("已停用");
    await expect(disabledRow).toHaveAttribute("aria-current", "true");
    await expect(disabledRow).toBeDisabled();

    const noneRow = flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true });
    await expect(noneRow).toBeEnabled();
    await noneRow.click();

    await expect.poll(() => patchCalls(mock, "session-a").length).toBe(1);
    expect(JSON.parse(patchCalls(mock, "session-a")[0]?.body ?? "{}")).toMatchObject({ specialistId: null });

    flyout = await openExpertFlyout(page);
    // Composer.tsx:2116 hides disabled specialists once they are no longer bound.
    await expect(flyout.locator(".expert-row").filter({ hasText: "停用专家" })).toHaveCount(0);
    await expect(flyout.locator(".expert-row").filter({ hasText: "可用专家" })).toBeVisible();
    await expect(flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true })).toHaveAttribute("aria-current", "true");
  });

  test("E2E-M12-07-05 loading state renders while fetching specialists and Escape cancels without PATCH", async ({ page }) => {
    test.fail(true, "Known bug #2975: Composer dropdown menus (Composer.tsx:1828-1833) only dismiss on pointerdown and ignore Escape");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const mock = await installMockApi(page, {
      models: MODELS,
      sessions: [makeSession({ specialistId: "spec-1" })],
      specialists: [makeSpecialist({ id: "spec-1", name: "晶体专家" })],
    });
    let hit = 0;
    await page.route("**/api/specialists", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      hit += 1;
      await gate;
      return route.fallback();
    });

    try {
      await page.goto("/");
      const flyout = await openExpertFlyout(page);
      await expect.poll(() => hit).toBeGreaterThanOrEqual(1);
      await expect(flyout.getByText("正在读取专家…", { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(flyout).toHaveCount(0);
      expect(patchCalls(mock, "session-a")).toHaveLength(0);
    } finally {
      release();
      await page.unroute("**/api/specialists").catch(() => undefined);
    }
  });

  test("E2E-M12-07-06 completed subagent opens SubagentDetail with lazy tool-step disclosure", async ({ page }) => {
    const { runEntry, subagentDetail } = makeSubagentRecord({
      id: "sub-done",
      description: "核验谱峰归属",
      status: "completed",
      steps: [
        {
          args: { path: "peaks.csv" },
          content: "峰位校验通过",
          createdAt: CREATED_AT,
          id: "tool-1",
          kind: "tool",
          status: "completed",
          toolName: "read_file",
        },
        {
          content: "最终结论：主峰位于 28.4°。",
          createdAt: CREATED_AT,
          id: "ans-1",
          kind: "assistant",
          status: "completed",
        },
      ],
    });
    await installMockApi(page, {
      models: MODELS,
      runsBySession: { "session-a": [runEntry] },
      sessions: [makeSession({
        messages: [
          { content: "请委派分析任务", createdAt: CREATED_AT, id: "msg-u", role: "user" },
          { content: "已完成。", createdAt: CREATED_AT, id: "msg-a", role: "assistant" },
        ],
      })],
      subagentsBySession: { "session-a": [subagentDetail] },
    });

    await page.goto("/");
    await page.locator(".run-fold summary").click();
    const line = page.locator(".subagent-line.is-completed").filter({ hasText: "核验谱峰归属" });
    await expect(line).toBeVisible();
    await line.click();

    const detail = page.locator(".workspace-panel .subagent-detail");
    await expect(detail.locator(".subagent-output")).toContainText("最终结论：主峰位于 28.4°。");
    await detail.locator(".subagent-execution > summary").click();
    const toolStep = detail.locator("details.subagent-step").filter({ hasText: "read_file" });
    await expect(toolStep.locator(".subagent-step-body")).toHaveCount(0);
    await toolStep.locator("summary").click();
    await expect(toolStep.locator(".subagent-step-body")).toContainText("peaks.csv");
  });

  test("E2E-M12-07-07 deleted/missing bound specialist ID does not crash flyout and can be cleared", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      sessions: [makeSession({ specialistId: "deleted-spec-id" })],
      specialists: [makeSpecialist({ id: "spec-other", name: "其它专家" })],
    });

    await page.goto("/");
    let flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-row[aria-current='true']")).toHaveCount(0);
    const noneRow = flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true });
    await expect(noneRow).toBeEnabled();
    await noneRow.click();

    await expect.poll(() => patchCalls(mock, "session-a").length).toBe(1);
    expect(JSON.parse(patchCalls(mock, "session-a")[0]?.body ?? "{}")).toMatchObject({ specialistId: null });

    flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true })).toHaveAttribute("aria-current", "true");
  });

  test("E2E-M12-07-08 failed and timed_out subagent records do not label progress notes as Output", async ({ page }) => {
    const failed = makeSubagentRecord({
      id: "sub-fail",
      description: "失败子任务",
      status: "failed",
      error: "模型网关超时",
      answer: "尚未完成的草稿进展",
    });
    const timedOut = makeSubagentRecord({
      id: "sub-timeout",
      description: "超时子任务",
      status: "timed_out",
      error: "超过最大耗时",
      answer: "超时的中途文本",
    });
    const combinedRun = failed.runEntry.run;
    const failedSnapshot = { ...failed.subagentDetail, steps: [] };
    const timedOutSnapshot = { ...timedOut.subagentDetail, steps: [] };
    await installMockApi(page, {
      models: MODELS,
      runsBySession: {
        "session-a": [{
          events: [
            { model: { name: "Qwen Max" }, runId: combinedRun.id, settings: {}, type: "run.started" },
            { responseId: "resp-1", turn: 1, type: "assistant.response.started" },
            { delta: "部分失败。", responseId: "resp-1", turn: 1, type: "assistant.delta" },
            { subagent: failedSnapshot, type: "subagent.updated" },
            { subagent: timedOutSnapshot, type: "subagent.updated" },
            { files: [], message: { content: "部分失败。", createdAt: CREATED_AT, id: "msg-a", role: "assistant" }, type: "run.completed" },
            { run: combinedRun, status: "completed", type: "run.status" },
          ],
          run: combinedRun,
        }],
      },
      sessions: [makeSession({
        messages: [
          { content: "并行任务", createdAt: CREATED_AT, id: "msg-u", role: "user" },
          { content: "部分失败。", createdAt: CREATED_AT, id: "msg-a", role: "assistant" },
        ],
      })],
      subagentsBySession: { "session-a": [failed.subagentDetail, timedOut.subagentDetail] },
    });

    await page.goto("/");
    await page.locator(".run-fold summary").click();
    const failLine = page.locator(".subagent-line.is-failed").filter({ hasText: "失败子任务" });
    await failLine.click();
    const detail = page.locator(".workspace-panel .subagent-detail");
    await expect(detail.locator(".subagent-error")).toContainText("模型网关超时");
    await expect(detail.locator(".subagent-output")).toHaveCount(0);

    const timeoutLine = page.locator(".subagent-line.is-timed_out").filter({ hasText: "超时子任务" });
    await timeoutLine.click();
    await expect(detail.locator(".subagent-error")).toContainText("超过最大耗时");
    await expect(detail.locator(".subagent-output")).toHaveCount(0);
  });

  test("E2E-M12-07-09 late PATCH response from session A does not contaminate session B after switching", async ({ page }) => {
    let releasePatch!: () => void;
    const gate = new Promise<void>((resolve) => { releasePatch = resolve; });
    await installMockApi(page, {
      models: MODELS,
      sessions: [
        makeSession({ id: "session-a", title: "会话 A" }),
        makeSession({ id: "session-b", title: "会话 B" }),
      ],
      specialists: [makeSpecialist({ id: "spec-1", name: "晶体专家" })],
    });
    let hitA = 0;
    await page.route("**/api/sessions/session-a", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      hitA += 1;
      await gate;
      return route.fallback();
    });

    try {
      await page.goto("/");
      const flyout = await openExpertFlyout(page);
      await flyout.locator(".expert-row").filter({ hasText: "晶体专家" }).click();
      await expect.poll(() => hitA).toBe(1);

      await page.locator(".side-session").filter({ hasText: "会话 B" }).click();
      await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", "session-b");
      releasePatch();
      await page.waitForTimeout(300);

      const flyoutB = await openExpertFlyout(page);
      await expect(flyoutB.locator(".expert-list").getByRole("button", { name: "无", exact: true })).toHaveAttribute("aria-current", "true");
      await expect(flyoutB.locator(".expert-row").filter({ hasText: "晶体专家" })).not.toHaveAttribute("aria-current", "true");
    } finally {
      releasePatch();
      await page.unroute("**/api/sessions/session-a").catch(() => undefined);
    }
  });

  test("E2E-M12-07-10 HTTP 500 on binding PATCH shows error, keeps old binding, and recovers on retry", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      sessions: [makeSession()],
      specialists: [makeSpecialist({ id: "spec-1", name: "晶体专家" })],
    });
    let failNext = true;
    let intercepted = 0;
    await page.route("**/api/sessions/session-a", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      intercepted += 1;
      if (failNext) {
        failNext = false;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Specialist binding service unavailable" }),
        });
        return;
      }
      return route.fallback();
    });

    try {
      await page.goto("/");
      let flyout = await openExpertFlyout(page);
      await flyout.locator(".expert-row").filter({ hasText: "晶体专家" }).click();
      await expect.poll(() => intercepted).toBe(1);
      await expect(page.getByText(/Specialist binding service unavailable/).first()).toBeVisible();

      flyout = await openExpertFlyout(page);
      await expect(flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true })).toHaveAttribute("aria-current", "true");
      await flyout.locator(".expert-row").filter({ hasText: "晶体专家" }).click();
      await expect.poll(() => intercepted).toBe(2);

      flyout = await openExpertFlyout(page);
      await expect(flyout.locator(".expert-row").filter({ hasText: "晶体专家" })).toHaveAttribute("aria-current", "true");
    } finally {
      await page.unroute("**/api/sessions/session-a").catch(() => undefined);
    }
  });

  test("E2E-M12-07-11 binding state remains strictly isolated across sessions", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      sessions: [
        makeSession({ id: "session-a", title: "会话 A", specialistId: "spec-1" }),
        makeSession({ id: "session-b", title: "会话 B" }),
      ],
      specialists: [makeSpecialist({ id: "spec-1", name: "晶体专家" })],
    });

    await page.goto("/");
    let flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-row").filter({ hasText: "晶体专家" })).toHaveAttribute("aria-current", "true");
    await page.keyboard.press("Escape");

    await page.locator(".side-session").filter({ hasText: "会话 B" }).click();
    await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", "session-b");
    flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-list").getByRole("button", { name: "无", exact: true })).toHaveAttribute("aria-current", "true");
    await page.keyboard.press("Escape");

    await page.locator(".side-session").filter({ hasText: "会话 A" }).click();
    await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", "session-a");
    flyout = await openExpertFlyout(page);
    await expect(flyout.locator(".expert-row").filter({ hasText: "晶体专家" })).toHaveAttribute("aria-current", "true");
  });

  test("E2E-M12-07-12 specialist binding persists across page reload", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      sessions: [makeSession()],
      specialists: [makeSpecialist({ id: "spec-1", name: "晶体专家" })],
    });

    await page.goto("/");
    const flyout = await openExpertFlyout(page);
    await flyout.locator(".expert-row").filter({ hasText: "晶体专家" }).click();
    await expect(flyout).toHaveCount(0);

    await page.reload();
    const reopened = await openExpertFlyout(page);
    await expect(reopened.locator(".expert-row").filter({ hasText: "晶体专家" })).toHaveAttribute("aria-current", "true");
  });
});
