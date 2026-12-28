// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-05 five timeout fields, unlimited mode switches, cross-field
 *   ordering constraints, decimal and range boundary validation, in-flight write
 *   coalescing, error localization and retry recovery, and timeout_notice card
 *   navigation in L2 mocked UI (zh-CN).
 * Cases: E2E-M15-05-01, E2E-M15-05-02, E2E-M15-05-03, E2E-M15-05-04, E2E-M15-05-05,
 *   E2E-M15-05-06, E2E-M15-05-07, E2E-M15-05-08, E2E-M15-05-09, E2E-M15-05-10,
 *   E2E-M15-05-11, E2E-M15-05-12, E2E-M15-05-13.
 * Steps:
 *   1. Seed isolated L2 mocked API state (1 baseline model + configurable timeouts)
 *      with TOKEN_STORAGE_KEY and LOCALE_STORAGE_KEY = "zh-CN".
 *   2. Exercise Settings > Timeouts across all five fields, unlimited toggles,
 *      turn/idle seeding and ordering rules, invalid inputs, coalescing, 503 retry,
 *      localized backend ordering refusal, and RunFailureCard timeout_notice link.
 *   3. Assert exact PUT payloads, interception hit counts >= 1, and clean state.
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
import type { SystemTimeoutSettings } from "@sciencediscovery/schema";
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

const LABELS = {
  gatewayIdle: "网关空闲超时",
  gatewayTurn: "单轮超时",
  kernelIdle: "内核空闲超时",
  permissionWait: "授权等待超时",
  runnerExec: "执行超时",
} as const;

const BASELINE: SystemTimeoutSettings = {
  gatewayIdleTimeoutMs: 40_000,
  gatewayTurnTimeoutMs: 60_000,
  kernelIdleTimeoutMs: 15_000,
  permissionWaitTimeoutMs: 20_000,
  runnerExecTimeoutMs: 75_000,
};

const ENDPOINT = "/api/timeout-settings";
const matchesTimeout = (url: URL) => url.pathname === ENDPOINT;
const fieldInput = (pane: Locator, label: string) => pane.getByRole("spinbutton", { name: label, exact: true });
const unlimitedSwitch = (pane: Locator, label: string) => pane.getByRole("switch", { name: `${label} · 不限`, exact: true });

async function enterValue(pane: Locator, label: string, value: string): Promise<void> {
  const box = fieldInput(pane, label);
  await box.fill(value);
  await box.press("Enter");
}

async function setupL2(
  page: Page,
  initial: SystemTimeoutSettings = BASELINE,
): Promise<{
  state: Awaited<ReturnType<typeof installMockApi>>["state"];
  writes: SystemTimeoutSettings[];
}> {
  await page.addInitScript(
    ({ tokenKey, token, localeKey }) => {
      window.localStorage.setItem(tokenKey, token);
      window.localStorage.setItem(localeKey, "zh-CN");
    },
    { tokenKey: TOKEN_STORAGE_KEY, token: TOKEN, localeKey: LOCALE_STORAGE_KEY },
  );
  const { state } = await installMockApi(page, {
    models: [
      {
        id: "model-base",
        name: "Base Model",
        model: "base-model",
        providerId: "prov-base",
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl: "http://127.0.0.1:1/v1",
        thinkingMode: "auto",
        vision: false,
      },
    ],
    timeouts: { ...initial },
  });
  const writes: SystemTimeoutSettings[] = [];
  page.on("request", (req) => {
    if (matchesTimeout(new URL(req.url())) && req.method() === "PUT") {
      writes.push(req.postDataJSON() as SystemTimeoutSettings);
    }
  });
  return { state, writes };
}

async function openTimeoutsZh(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "超时", exact: true }).click();
  await expect(fieldInput(dialog, LABELS.gatewayIdle)).toBeVisible();
  return dialog;
}

test.describe("M15-05 timeout settings L2 mocked UI (zh-CN)", { tag: tags }, () => {
  test("E2E-M15-05-01 renders all five timeout fields, unit labels, and unlimited switches", async ({ page }) => {
    await setupL2(page);
    const pane = await openTimeoutsZh(page);

    await expect(fieldInput(pane, LABELS.gatewayIdle)).toHaveValue("40");
    await expect(fieldInput(pane, LABELS.gatewayTurn)).toHaveValue("60");
    await expect(fieldInput(pane, LABELS.kernelIdle)).toHaveValue("15");
    await expect(fieldInput(pane, LABELS.permissionWait)).toHaveValue("20");
    await expect(fieldInput(pane, LABELS.runnerExec)).toHaveValue("75");

    for (const label of Object.values(LABELS)) {
      await expect(unlimitedSwitch(pane, label)).toBeVisible();
      await expect(unlimitedSwitch(pane, label)).not.toBeChecked();
    }
    await expect(pane.locator(".row-inline-control small").filter({ hasText: /^秒$/ })).toHaveCount(5);
  });

  test("E2E-M15-05-02 edits a single timeout field on blur and persists immediately", async ({ page }) => {
    const { state, writes } = await setupL2(page);
    const pane = await openTimeoutsZh(page);

    const kernelBox = fieldInput(pane, LABELS.kernelIdle);
    await kernelBox.fill("12.5");
    await kernelBox.blur();

    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({ ...BASELINE, kernelIdleTimeoutMs: 12_500 });
    expect(state.timeouts).toEqual({ ...BASELINE, kernelIdleTimeoutMs: 12_500 });
    await expect(pane.locator(".settings-detail-meta")).toContainText(/已保存 · \d{2}:\d{2}/);
  });

  test("E2E-M15-05-03 toggles unlimited on to clear and disable input, then off to restore 60s fallback", async ({ page }) => {
    const { state, writes } = await setupL2(page);
    const pane = await openTimeoutsZh(page);
    const box = fieldInput(pane, LABELS.runnerExec);
    const sw = unlimitedSwitch(pane, LABELS.runnerExec);

    await sw.click();
    await expect(sw).toBeChecked();
    await expect(box).toBeDisabled();
    await expect(box).toHaveValue("");
    await expect.poll(() => state.timeouts.runnerExecTimeoutMs).toBe(0);

    await sw.click();
    await expect(sw).not.toBeChecked();
    await expect(box).toBeEnabled();
    await expect(box).toHaveValue("60");
    await expect.poll(() => state.timeouts.runnerExecTimeoutMs).toBe(60_000);
    expect(writes).toHaveLength(2);
  });

  test("E2E-M15-05-04 turning off unlimited for turn timeout seeds max(60s, idle)", async ({ page }) => {
    const { state, writes } = await setupL2(page, {
      ...BASELINE,
      gatewayIdleTimeoutMs: 120_000,
      gatewayTurnTimeoutMs: 0,
    });
    const pane = await openTimeoutsZh(page);
    const turnBox = fieldInput(pane, LABELS.gatewayTurn);
    await expect(turnBox).toBeDisabled();

    await unlimitedSwitch(pane, LABELS.gatewayTurn).click();
    await expect.poll(() => state.timeouts.gatewayTurnTimeoutMs).toBe(120_000);
    await expect(turnBox).toBeEnabled();
    await expect(turnBox).toHaveValue("120");
    await expect(pane.locator("#timeout-order-error")).toHaveCount(0);
    expect(writes).toHaveLength(1);
  });

  test("E2E-M15-05-05 turning off unlimited for gateway idle seeds min(60s, turn)", async ({ page }) => {
    const { state, writes } = await setupL2(page, {
      ...BASELINE,
      gatewayIdleTimeoutMs: 0,
      gatewayTurnTimeoutMs: 15_000,
    });
    const pane = await openTimeoutsZh(page);
    const idleBox = fieldInput(pane, LABELS.gatewayIdle);
    await expect(idleBox).toBeDisabled();

    await unlimitedSwitch(pane, LABELS.gatewayIdle).click();
    await expect.poll(() => state.timeouts.gatewayIdleTimeoutMs).toBe(15_000);
    await expect(idleBox).toBeEnabled();
    await expect(idleBox).toHaveValue("15");
    await expect(pane.locator("#timeout-order-error")).toHaveCount(0);
    expect(writes).toHaveLength(1);
  });

  test("E2E-M15-05-06 cross-field ordering refusal clears when gateway idle is switched to unlimited", async ({ page }) => {
    const { state, writes } = await setupL2(page);
    const pane = await openTimeoutsZh(page);

    await enterValue(pane, LABELS.gatewayTurn, "20");
    await expect(pane.locator("#timeout-order-error")).toBeVisible();
    await expect(fieldInput(pane, LABELS.gatewayTurn)).toHaveAttribute("aria-invalid", "true");
    await expect(fieldInput(pane, LABELS.gatewayTurn)).toHaveAttribute("aria-describedby", "timeout-order-error");
    expect(writes).toEqual([]);
    expect(state.timeouts).toEqual(BASELINE);

    await unlimitedSwitch(pane, LABELS.gatewayIdle).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({ ...BASELINE, gatewayIdleTimeoutMs: 0, gatewayTurnTimeoutMs: 20_000 });
    await expect(pane.locator("#timeout-order-error")).toHaveCount(0);
    await expect(fieldInput(pane, LABELS.gatewayTurn)).toHaveAttribute("aria-invalid", "false");
    await expect(pane.locator(".settings-detail-meta")).toContainText(/已保存 · \d{2}:\d{2}/);
  });

  test("E2E-M15-05-07 rejects zero, sub-millisecond, and blank inputs without writing or disabling", async ({ page }) => {
    const { state, writes } = await setupL2(page);
    const pane = await openTimeoutsZh(page);

    const idleBox = fieldInput(pane, LABELS.gatewayIdle);
    await enterValue(pane, LABELS.gatewayIdle, "0");
    await expect(idleBox).toBeEnabled();
    await expect(idleBox).toHaveValue("0");
    await expect(idleBox).toHaveAttribute("aria-invalid", "true");
    await expect(idleBox).toHaveAttribute("aria-describedby", "timeout-invalid-gatewayIdleTimeoutMs");

    const kernelBox = fieldInput(pane, LABELS.kernelIdle);
    await enterValue(pane, LABELS.kernelIdle, "0.0004");
    await expect(kernelBox).toHaveAttribute("aria-invalid", "true");
    await expect(kernelBox).toHaveAttribute("aria-describedby", "timeout-invalid-kernelIdleTimeoutMs");

    const execBox = fieldInput(pane, LABELS.runnerExec);
    await enterValue(pane, LABELS.runnerExec, "");
    await expect(execBox).toHaveAttribute("aria-invalid", "true");
    await expect(execBox).toHaveAttribute("aria-describedby", "timeout-invalid-runnerExecTimeoutMs");

    expect(writes).toEqual([]);
    expect(state.timeouts).toEqual(BASELINE);
  });

  test("E2E-M15-05-08 rejects negative and unsafe-integer millisecond inputs without writing", async ({ page }) => {
    const { state, writes } = await setupL2(page);
    const pane = await openTimeoutsZh(page);

    const permBox = fieldInput(pane, LABELS.permissionWait);
    await enterValue(pane, LABELS.permissionWait, "-5");
    await expect(permBox).toHaveAttribute("aria-invalid", "true");

    const execBox = fieldInput(pane, LABELS.runnerExec);
    await enterValue(pane, LABELS.runnerExec, "9999999999999999");
    await expect(execBox).toHaveAttribute("aria-invalid", "true");

    expect(writes).toEqual([]);
    expect(state.timeouts).toEqual(BASELINE);
  });

  test("E2E-M15-05-09 accepts 0.001s minimum and equal turn/idle boundary", async ({ page }) => {
    const { state, writes } = await setupL2(page);
    const pane = await openTimeoutsZh(page);

    await enterValue(pane, LABELS.gatewayIdle, "0.001");
    await expect.poll(() => state.timeouts.gatewayIdleTimeoutMs).toBe(1);
    await enterValue(pane, LABELS.gatewayTurn, "0.001");
    await expect.poll(() => state.timeouts.gatewayTurnTimeoutMs).toBe(1);

    await expect(pane.locator("#timeout-order-error")).toHaveCount(0);
    await expect(fieldInput(pane, LABELS.gatewayIdle)).toHaveAttribute("aria-invalid", "false");
    await expect(fieldInput(pane, LABELS.gatewayTurn)).toHaveAttribute("aria-invalid", "false");
    expect(writes).toHaveLength(2);
  });

  test("E2E-M15-05-10 coalesces multiple edits made while the first PUT is in flight", async ({ page }) => {
    const { state, writes } = await setupL2(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = 0;
    await page.route(matchesTimeout, async (route) => {
      if (route.request().method() === "PUT" && held === 0) {
        held += 1;
        await gate;
      }
      await route.fallback();
    });

    try {
      const pane = await openTimeoutsZh(page);
      await enterValue(pane, LABELS.runnerExec, "11");
      await expect.poll(() => writes.length).toBe(1);

      await enterValue(pane, LABELS.kernelIdle, "12");
      await enterValue(pane, LABELS.permissionWait, "13");
      expect(writes).toHaveLength(1);
      expect(held).toBe(1);

      release();
      const expected = {
        ...BASELINE,
        runnerExecTimeoutMs: 11_000,
        kernelIdleTimeoutMs: 12_000,
        permissionWaitTimeoutMs: 13_000,
      };
      await expect.poll(() => state.timeouts).toEqual(expected);
      expect(writes).toEqual([{ ...BASELINE, runnerExecTimeoutMs: 11_000 }, expected]);
    } finally {
      release();
      await page.unroute(matchesTimeout);
    }
  });

  test("E2E-M15-05-11 retains draft on 503 failure and clears error on subsequent successful save", async ({ page }) => {
    const { state } = await setupL2(page);
    let intercepted = 0;
    await page.route(matchesTimeout, async (route) => {
      if (route.request().method() === "PUT" && intercepted === 0) {
        intercepted += 1;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Timeout store temporarily unavailable" }),
        });
        return;
      }
      await route.fallback();
    });

    try {
      const pane = await openTimeoutsZh(page);
      await enterValue(pane, LABELS.runnerExec, "24");
      await expect.poll(() => intercepted).toBe(1);
      await expect(pane.getByText("Timeout store temporarily unavailable", { exact: true })).toBeVisible();
      await expect(fieldInput(pane, LABELS.runnerExec)).toHaveValue("24");
      await expect(pane.locator(".settings-detail-meta")).not.toContainText("已保存");
      expect(state.timeouts).toEqual(BASELINE);

      await enterValue(pane, LABELS.runnerExec, "25");
      await expect.poll(() => state.timeouts.runnerExecTimeoutMs).toBe(25_000);
      await expect(pane.getByText("Timeout store temporarily unavailable", { exact: true })).toHaveCount(0);
      await expect(pane.locator(".settings-detail-meta")).toContainText(/已保存 · \d{2}:\d{2}/);
    } finally {
      await page.unroute(matchesTimeout);
    }
  });

  test("E2E-M15-05-12 localizes backend ordering refusal once on the turn field without duplicate footer error", async ({ page }) => {
    const { state } = await setupL2(page);
    let intercepted = 0;
    await page.route(matchesTimeout, async (route) => {
      if (route.request().method() === "PUT" && intercepted === 0) {
        intercepted += 1;
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({
            error: "gatewayTurnTimeoutMs must be greater than or equal to gatewayIdleTimeoutMs when both timeouts are finite",
          }),
        });
        return;
      }
      await route.fallback();
    });

    try {
      const pane = await openTimeoutsZh(page);
      await enterValue(pane, LABELS.runnerExec, "30");
      await expect.poll(() => intercepted).toBe(1);

      const orderError = pane.locator("#timeout-order-error");
      await expect(orderError).toBeVisible();
      await expect(orderError).toContainText("单轮超时不能短于网关空闲超时");
      await expect(pane.locator(".row-note.is-error")).toHaveCount(1);
      await expect(fieldInput(pane, LABELS.gatewayTurn)).toHaveAttribute("aria-invalid", "true");
      await expect(fieldInput(pane, LABELS.runnerExec)).toHaveValue("30");
      expect(state.timeouts).toEqual(BASELINE);
    } finally {
      await page.unroute(matchesTimeout);
    }
  });

  test("E2E-M15-05-13 renders persisted timeout_notice as RunFailureCard and opens Timeouts settings tab", async ({ page }) => {
    const now = new Date().toISOString();
    const { state } = await setupL2(page);
    const projectId = state.projects[0]!.id;
    state.sessions.push({
      id: "sess-timeout-1",
      projectId,
      title: "Timeout Notice Session",
      createdAt: now,
      updatedAt: now,
      messages: [
        {
          id: "msg-user-to",
          sessionId: "sess-timeout-1",
          role: "user",
          content: "Run a slow step",
          createdAt: now,
        },
        {
          id: "msg-timeout-1",
          sessionId: "sess-timeout-1",
          role: "assistant",
          kind: "timeout_notice",
          content: "Request stopped because the Agent idle timeout was reached after 5 seconds. Agent run stalled: no gateway progress for 5000 ms",
          timeout: {
            kind: "gateway_idle",
            reason: "Agent run stalled: no gateway progress for 5000 ms",
            timeoutMs: 5_000,
          },
          createdAt: now,
        },
      ],
    });

    await page.goto("/");
    await page.getByText("Timeout Notice Session", { exact: true }).click();
    const card = page.locator("section.run-failure");
    await expect(card).toBeVisible();
    await expect(card).toContainText("5 秒");
    const openBtn = card.getByRole("button", { name: "去设置 › 超时", exact: true });
    await expect(openBtn).toBeVisible();
    await openBtn.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(fieldInput(dialog, LABELS.gatewayIdle)).toBeVisible();
  });
});
