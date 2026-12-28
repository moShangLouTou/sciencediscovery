// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-06 run quotas and Conda/pip package source settings against
 *   the real Control API and real Hyperbot sidecar: defaults and /api/health
 *   mirroring, real workspace quota refusal/overwrite/recovery, per-file upload
 *   quota isolation and unlimited toggle, package source partial saves, input
 *   validation (including #2871 unknown quota field and unknown environment source
 *   field), cross-manager/injectable pip indexUrl rejection, auth isolation,
 *   concurrent patch merging, and cold Control API restart persistence.
 * Cases: E2E-M15-06-13, E2E-M15-06-14, E2E-M15-06-15, E2E-M15-06-16, E2E-M15-06-17,
 *   E2E-M15-06-18, E2E-M15-06-19, E2E-M15-06-20, E2E-M15-06-21, E2E-M15-06-22a,
 *   E2E-M15-06-22b, E2E-M15-06-23, E2E-M15-06-24, E2E-M15-06-25.
 * Steps:
 *   1. Launch real Control API, real Hyperbot sidecar, and Desktop UI in isolated dataDir.
 *   2. Exercise /api/quota-settings, /api/environment-source-settings, workspace
 *      uploads, and /api/runners/local/environments/:id/install validation.
 *   3. Verify UI + API parity, cleanup/restore defaults, and restartApi() persistence.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and isolated Store.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None (all requests target test-owned loopback services).
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated dataDir, and temporary files.
 */
import type { EnvironmentSourceSettings, SystemQuotaSettings } from "@sciencediscovery/schema";
import { expect, type Locator, type Page } from "@playwright/test";
import { test as systemBase, type Product } from "./system-fixture.js";

const test = systemBase;

test.use({
  desktopLanguage: "zh-CN",
  productEnvironment: { SCIENCE_AGENT_EXECUTOR: "hyperbot" },
});

const tags = [
  "@category:st",
  "@isolation:global",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:mock",
  "@mocked",
];

const QUOTA_ENDPOINT = "/api/quota-settings";
const SOURCE_ENDPOINT = "/api/environment-source-settings";

const DEFAULT_QUOTAS: SystemQuotaSettings = {
  runnerMaxOutputBytes: 1_073_741_824,
  runnerMaxWorkspaceBytes: 10_737_418_240,
  uploadMaxFileBytes: 1_073_741_824,
  uploadMaxRequestBytes: 10_737_418_240,
};

const DEFAULT_SOURCES: EnvironmentSourceSettings = {
  condaSource: "upstream",
  pipSource: "upstream",
};

const sourceTrigger = (pane: Locator, label: "Conda 源" | "Pip 源") =>
  pane.getByRole("button", { name: label, exact: true });

async function openSettingsPane(page: Page, navLabel: "运行配额" | "运行环境"): Promise<Locator> {
  await page.getByRole("button", { name: "设置" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: navLabel, exact: true }).click();
  return dialog;
}

async function rawRequest(
  product: Product,
  path: string,
  options: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<Response> {
  const headers: Record<string, string> = { connection: "close" };
  if (options.auth !== false) headers.authorization = `Bearer ${product.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return await fetch(`${product.origin}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(15_000),
  });
}

async function uploadFiles(
  product: Product,
  sessionId: string,
  files: Array<{ name: string; content: string }>,
  conflict: "overwrite" | "rename" = "rename",
): Promise<Response> {
  const form = new FormData();
  for (const file of files) {
    form.append("files", new Blob([file.content], { type: "text/plain" }), file.name);
  }
  return await fetch(`${product.origin}/api/sessions/${sessionId}/workspace/upload?conflict=${conflict}`, {
    method: "POST",
    headers: { authorization: `Bearer ${product.token}`, connection: "close" },
    body: form,
    signal: AbortSignal.timeout(15_000),
  });
}

test.describe("M15-06 quota and package sources against real Hyperbot backend", { tag: tags }, () => {
  test.beforeEach(async ({ product }) => {
    await product.api(QUOTA_ENDPOINT, DEFAULT_QUOTAS, "PUT");
    await product.api(SOURCE_ENDPOINT, DEFAULT_SOURCES, "PUT");
  });

  test("E2E-M15-06-13 exposes shipped defaults on API, UI, and /api/health workspace capabilities", async ({ product, page, workspace }) => {
    void workspace;
    expect(await product.api(QUOTA_ENDPOINT)).toEqual(DEFAULT_QUOTAS);
    expect(await product.api(SOURCE_ENDPOINT)).toEqual(DEFAULT_SOURCES);
    const health = await product.api("/api/health") as {
      agentExecutor?: string;
      workspace?: { maxFileBytes: number; maxRequestBytes: number; maxWorkspaceBytes: number };
    };
    expect(health.agentExecutor).toBe("hyperbot");
    expect(health.workspace).toEqual({
      maxFileBytes: DEFAULT_QUOTAS.uploadMaxFileBytes,
      maxRequestBytes: DEFAULT_QUOTAS.uploadMaxRequestBytes,
      maxWorkspaceBytes: DEFAULT_QUOTAS.runnerMaxWorkspaceBytes,
    });

    const quotaPane = await openSettingsPane(page, "运行配额");
    await expect(quotaPane.getByRole("spinbutton", { name: "并行子智能体", exact: true })).toHaveValue("10");
    await expect(quotaPane.getByRole("spinbutton", { name: "工作区配额", exact: true })).toHaveValue("10.74");

    await quotaPane.getByRole("button", { name: "运行环境", exact: true }).click();
    await expect(sourceTrigger(quotaPane, "Conda 源")).toContainText("官方源");
    await expect(sourceTrigger(quotaPane, "Pip 源")).toContainText("官方源");
  });

  test("E2E-M15-06-14 enforces runnerMaxWorkspaceBytes and lets smaller overwrite free space at exact boundary", async ({ product, workspace }) => {
    await product.api(QUOTA_ENDPOINT, {
      ...DEFAULT_QUOTAS,
      runnerMaxWorkspaceBytes: 10,
      uploadMaxFileBytes: 20,
    }, "PUT");

    const seed = await uploadFiles(product, workspace.sessionId, [{ name: "a.txt", content: "0123456789" }]);
    expect(seed.status).toBe(201);
    const seedBody = await seed.json() as { uploaded: Array<{ status: string }> };
    expect(seedBody.uploaded[0]?.status).toBe("created");

    const refused = await uploadFiles(product, workspace.sessionId, [{ name: "b.txt", content: "x" }]);
    expect(refused.status).toBe(201);
    const refusedBody = await refused.json() as {
      uploaded: Array<{ originalName: string; status: string }>;
      errors: Array<{ name: string; error: string }>;
    };
    expect(refusedBody.uploaded[0]).toMatchObject({ originalName: "b.txt", status: "failed" });
    expect(refusedBody.errors[0]?.error).toContain("10 byte workspace quota");

    const recovered = await uploadFiles(
      product,
      workspace.sessionId,
      [
        { name: "a.txt", content: "1234" },
        { name: "b.txt", content: "567890" },
        { name: "c.txt", content: "z" },
      ],
      "overwrite",
    );
    expect(recovered.status).toBe(201);
    const recoveredBody = await recovered.json() as {
      uploaded: Array<{ status: string }>;
      errors: Array<{ name: string; error: string }>;
    };
    expect(recoveredBody.uploaded.map((entry) => entry.status)).toEqual(["overwritten", "created", "failed"]);
    expect(recoveredBody.errors[0]).toMatchObject({
      name: "c.txt",
      error: expect.stringContaining("10 byte workspace quota"),
    });
  });

  test("E2E-M15-06-15 allows previously refused upload immediately after setting workspace quota to unlimited (0)", async ({ product, workspace }) => {
    await product.api(QUOTA_ENDPOINT, {
      ...DEFAULT_QUOTAS,
      runnerMaxWorkspaceBytes: 4,
    }, "PUT");

    const blocked = await uploadFiles(product, workspace.sessionId, [{ name: "too-large.txt", content: "12345" }]);
    expect(blocked.status).toBe(201);
    const blockedBody = await blocked.json() as { uploaded: Array<{ status: string }> };
    expect(blockedBody.uploaded[0]?.status).toBe("failed");

    await product.api(QUOTA_ENDPOINT, {
      ...DEFAULT_QUOTAS,
      runnerMaxWorkspaceBytes: 0,
    }, "PUT");

    const accepted = await uploadFiles(product, workspace.sessionId, [{ name: "too-large.txt", content: "12345" }]);
    expect(accepted.status).toBe(201);
    const acceptedBody = await accepted.json() as { uploaded: Array<{ path: string; status: string }> };
    expect(acceptedBody.uploaded[0]).toMatchObject({ path: "too-large.txt", status: "created" });
  });

  test("E2E-M15-06-16 isolates oversized per-file rejection in a multipart batch and accepts when uploadMaxFileBytes is 0", async ({ product, workspace }) => {
    await product.api(QUOTA_ENDPOINT, {
      ...DEFAULT_QUOTAS,
      uploadMaxFileBytes: 5,
      runnerMaxWorkspaceBytes: 20,
    }, "PUT");

    const mixed = await uploadFiles(product, workspace.sessionId, [
      { name: "ok1.txt", content: "12345" },
      { name: "big.txt", content: "123456" },
      { name: "ok2.txt", content: "abcde" },
    ]);
    expect(mixed.status).toBe(201);
    const mixedBody = await mixed.json() as {
      uploaded: Array<{ status: string }>;
      errors: Array<{ name: string; error: string }>;
    };
    expect(mixedBody.uploaded.map((item) => item.status)).toEqual(["created", "failed", "created"]);
    expect(mixedBody.errors[0]).toMatchObject({
      name: "big.txt",
      error: expect.stringContaining("5 byte upload limit"),
    });

    await product.api(QUOTA_ENDPOINT, {
      ...DEFAULT_QUOTAS,
      uploadMaxFileBytes: 0,
      runnerMaxWorkspaceBytes: 20,
    }, "PUT");
    const retry = await uploadFiles(product, workspace.sessionId, [{ name: "big.txt", content: "123456" }]);
    expect(retry.status).toBe(201);
    expect((await retry.json() as { uploaded: Array<{ status: string }> }).uploaded[0]?.status).toBe("created");
  });

  test("E2E-M15-06-17 persists partial package source updates from UI while preserving sibling fields", async ({ product, page, workspace }) => {
    void workspace;
    const pane = await openSettingsPane(page, "运行环境");
    await sourceTrigger(pane, "Conda 源").click();
    await page.getByRole("option", { name: "清华 TUNA", exact: true }).click();
    await expect.poll(() => product.api(SOURCE_ENDPOINT)).toEqual({
      condaSource: "tsinghua",
      pipSource: "upstream",
    });

    await sourceTrigger(pane, "Pip 源").click();
    await page.getByRole("option", { name: "华为云", exact: true }).click();
    await expect.poll(() => product.api(SOURCE_ENDPOINT)).toEqual({
      condaSource: "tsinghua",
      pipSource: "huawei",
    });
  });

  test("E2E-M15-06-18 rejects invalid quota bounds and types with HTTP 400 without corrupting stored values", async ({ product }) => {
    const cases: Array<Record<string, unknown>> = [
      { ...DEFAULT_QUOTAS, maxConcurrentSubagents: 0 },
      { ...DEFAULT_QUOTAS, maxConcurrentSubagents: 11 },
      { ...DEFAULT_QUOTAS, maxConcurrentSubagents: 2.5 },
      { ...DEFAULT_QUOTAS, runnerMaxOutputBytes: -1 },
      { ...DEFAULT_QUOTAS, runnerMaxWorkspaceBytes: 1.5 },
      { ...DEFAULT_QUOTAS, uploadMaxFileBytes: -10 },
      { ...DEFAULT_QUOTAS, uploadMaxRequestBytes: "100" },
    ];
    for (const payload of cases) {
      const response = await rawRequest(product, QUOTA_ENDPOINT, { method: "PUT", body: payload });
      expect(response.status, `payload=${JSON.stringify(payload)}`).toBe(400);
    }
    expect(await product.api(QUOTA_ENDPOINT)).toEqual(DEFAULT_QUOTAS);
  });

  test("E2E-M15-06-19 rejects unknown field on PUT /api/quota-settings with HTTP 400 (known bug #2871)", async ({ product }) => {
    test.fail(true, "Known bug #2871: PUT /api/quota-settings returns HTTP 500 instead of 400 for unknown fields");
    const response = await rawRequest(product, QUOTA_ENDPOINT, {
      method: "PUT",
      body: { ...DEFAULT_QUOTAS, legacyRemovedField: 123 },
    });
    expect(await product.api(QUOTA_ENDPOINT)).toEqual(DEFAULT_QUOTAS);
    expect(response.status).toBe(400);
  });

  test("E2E-M15-06-20 rejects unknown package source IDs and condaSource=huawei with HTTP 400", async ({ product }) => {
    for (const payload of [
      { pipSource: "unknown" },
      { condaSource: "huawei" },
      { condaSource: "removed-mirror" },
    ]) {
      const response = await rawRequest(product, SOURCE_ENDPOINT, { method: "PUT", body: payload });
      expect(response.status, `payload=${JSON.stringify(payload)}`).toBe(400);
    }
    expect(await product.api(SOURCE_ENDPOINT)).toEqual(DEFAULT_SOURCES);
  });

  test("E2E-M15-06-21 rejects unknown field on PUT /api/environment-source-settings with HTTP 400 (known bug #2991)", async ({ product }) => {
    test.fail(true, "Known bug #2991: PUT /api/environment-source-settings returns HTTP 500 instead of 400 for unknown fields");
    const response = await rawRequest(product, SOURCE_ENDPOINT, {
      method: "PUT",
      body: { pipSource: "upstream", extraSourceField: "bad" },
    });
    expect(await product.api(SOURCE_ENDPOINT)).toEqual(DEFAULT_SOURCES);
    expect(response.status).toBe(400);
  });

  test("E2E-M15-06-22a rejects insecure and injectable pip indexUrl values with HTTP 400 without leaking credentials", async ({ product }) => {
    const badPayloads: Array<Record<string, unknown>> = [
      { manager: "pip", packages: ["numpy"], indexUrl: "http://mirror.example/simple" },
      { manager: "pip", packages: ["numpy"], indexUrl: "https://user:secret@mirror.example/simple" },
      { manager: "pip", packages: ["numpy"], indexUrl: "https://mirror.example/simple?option=1" },
      { manager: "pip", packages: ["numpy"], indexUrl: "https://mirror.example/simple#fragment" },
      { manager: "pip", packages: ["numpy"], indexUrl: "--index-url=https://attacker.example/simple" },
      { manager: "pip", packages: ["numpy"], indexUrl: "https://mirror.example/simple --trusted-host attacker" },
    ];
    for (const payload of badPayloads) {
      const response = await rawRequest(product, "/api/runners/local/environments/env-probe/install", {
        method: "POST",
        body: payload,
      });
      const text = await response.text();
      expect(response.status, `payload=${JSON.stringify(payload)} body=${text}`).toBe(400);
      expect(text).not.toContain("secret");
    }
  });

  test("E2E-M15-06-22b rejects cross-manager indexUrl/channels arguments with HTTP 400 (known bug #2992)", async ({ product }) => {
    test.fail(true, "Known bug #2992: environment install returns HTTP 500 instead of 400 for cross-manager indexUrl/channels");
    const badPayloads: Array<Record<string, unknown>> = [
      { manager: "conda", packages: ["numpy"], indexUrl: "https://pypi.org/simple" },
      { manager: "pip", packages: ["numpy"], channels: ["conda-forge"] },
    ];
    const statuses: Array<{ payload: Record<string, unknown>; status: number; body: string }> = [];
    for (const payload of badPayloads) {
      const response = await rawRequest(product, "/api/runners/local/environments/env-probe/install", {
        method: "POST",
        body: payload,
      });
      statuses.push({ payload, status: response.status, body: await response.text() });
    }
    for (const entry of statuses) {
      expect(entry.status, `payload=${JSON.stringify(entry.payload)} body=${entry.body}`).toBe(400);
    }
  });

  test("E2E-M15-06-23 rejects unauthenticated reads and writes on quota and package source routes", async ({ product }) => {
    for (const [path, method, body] of [
      [QUOTA_ENDPOINT, "GET", undefined],
      [QUOTA_ENDPOINT, "PUT", { ...DEFAULT_QUOTAS, maxConcurrentSubagents: 2 }],
      [SOURCE_ENDPOINT, "GET", undefined],
      [SOURCE_ENDPOINT, "PUT", { pipSource: "huawei" }],
    ] as const) {
      const response = await rawRequest(product, path, { method, body, auth: false });
      expect(response.status, `${method} ${path}`).toBe(401);
    }
    expect(await product.api(QUOTA_ENDPOINT)).toEqual(DEFAULT_QUOTAS);
    expect(await product.api(SOURCE_ENDPOINT)).toEqual(DEFAULT_SOURCES);
  });

  test("E2E-M15-06-24 merges concurrent partial environment source updates without losing either field", async ({ product }) => {
    const [condaRes, pipRes] = await Promise.all([
      rawRequest(product, SOURCE_ENDPOINT, { method: "PUT", body: { condaSource: "ustc" } }),
      rawRequest(product, SOURCE_ENDPOINT, { method: "PUT", body: { pipSource: "tsinghua" } }),
    ]);
    expect(condaRes.status).toBe(200);
    expect(pipRes.status).toBe(200);
    expect(await product.api(SOURCE_ENDPOINT)).toEqual({
      condaSource: "ustc",
      pipSource: "tsinghua",
    });
  });

  test("E2E-M15-06-25 persists quota and package source settings across cold restartApi() and reload", async ({ product, page, workspace }) => {
    void workspace;
    const savedQuota: SystemQuotaSettings = {
      maxConcurrentSubagents: 3,
      runnerMaxOutputBytes: 0,
      runnerMaxWorkspaceBytes: 4_500_000_000,
      uploadMaxFileBytes: 250_000_000,
      uploadMaxRequestBytes: 900_000_000,
    };
    const savedSources: EnvironmentSourceSettings = {
      condaSource: "ustc",
      pipSource: "tsinghua",
    };
    await product.api(QUOTA_ENDPOINT, savedQuota, "PUT");
    await product.api(SOURCE_ENDPOINT, savedSources, "PUT");

    await product.restartApi();
    expect(await product.api(QUOTA_ENDPOINT)).toEqual(savedQuota);
    expect(await product.api(SOURCE_ENDPOINT)).toEqual(savedSources);

    await page.reload();
    const quotaPane = await openSettingsPane(page, "运行配额");
    await expect(quotaPane.getByRole("spinbutton", { name: "并行子智能体", exact: true })).toHaveValue("3");
    await expect(quotaPane.getByRole("switch", { name: "输出保留上限 · 不限", exact: true })).toBeChecked();
    await expect(quotaPane.getByRole("spinbutton", { name: "工作区配额", exact: true })).toHaveValue("4.50");

    await quotaPane.getByRole("button", { name: "运行环境", exact: true }).click();
    await expect(sourceTrigger(quotaPane, "Conda 源")).toContainText("中科大 USTC");
    await expect(sourceTrigger(quotaPane, "Pip 源")).toContainText("清华 TUNA");
  });
});
