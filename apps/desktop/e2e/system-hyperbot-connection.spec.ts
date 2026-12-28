// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-03 external Hyperbot connection settings against the real Control API,
 *   atomic connection.json persistence, secret redaction, fault recovery, and hot switching.
 * Cases: E2E-M15-03-02, E2E-M15-03-03, E2E-M15-03-07, E2E-M15-03-08, E2E-M15-03-09,
 *   E2E-M15-03-10, E2E-M15-03-11, E2E-M15-03-12, E2E-M15-03-14, E2E-M15-03-16,
 *   E2E-M15-03-17, E2E-M15-03-18, E2E-M15-03-19, E2E-M15-03-20.
 * Steps:
 *   1. Launch the real Control API and Desktop Vite UI in unconfigured external Hyperbot mode.
 *   2. Drive 设置 › Hyperbot 连接 through UI and cross-check /api/hyperbot/connection,
 *      /api/health, and <dataDir>/hyperbot/connection.json without window.fetch overrides.
 *   3. Assert clean persistence across restartApi(), strict 400/409 boundaries, and zero secret leaks.
 * Environment: Desktop Chromium with real loopback Control API (SCIENCE_AGENT_EXECUTOR=hyperbot) and isolated dataDir.
 * Type: mocked
 * LLM: Deterministic local loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated canary tokens only.
 * CostSideEffects: Uses test-owned loopback services, isolated dataDir, and temporary files.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";

import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({});
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const tags = [
  "@category:st",
  "@isolation:global",
  "@os:windows",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:mock",
  "@mocked",
];

type ConnectionStatus = {
  enabled: boolean;
  configured: boolean;
  managed?: boolean;
  missing: string[];
  source: "env" | "file" | "preset" | null;
  hasToken: boolean;
  hasGatewayToken: boolean;
  hasOwnerToken?: boolean;
  url?: string;
  modelRoute?: string;
  model?: string;
  botId?: string;
  toolCatalog?: { id: string; version: string };
  unlimitedModelTurns?: boolean;
  error?: string;
};

const URL_LABEL = "Service URL";
const TOKEN_LABEL = "Application token";
const ROUTE_LABEL = "Model route";
const MODEL_LABEL = "Model";
const GATEWAY_TOKEN_LABEL = "Gateway token (alternative to Model)";
const CLEAR_TOKEN_LABEL = "Remove saved token on save";
const CLEAR_GATEWAY_LABEL = "Remove saved gateway token on save";
const BOT_ID_LABEL = "Bot ID (optional)";
const CATALOG_ID_LABEL = "Catalog ID";
const CATALOG_VERSION_LABEL = "Catalog version";
const UNLIMITED_LABEL = "Unlimited model turns (optional)";
const SAVE_LABEL = "Save";
const SAVED_BANNER = /Saved\. The next message uses these settings\./;

// Hyperbot requires tokens matching /^[\x21-\x7e]{24,}$/.
const BASE_COMPLETE = {
  url: "http://127.0.0.1:18701",
  token: "canary-base-application-token-0001",
  modelRoute: "science-text",
  model: "hb-default-model",
  gatewayToken: null as string | null,
  botId: null as string | null,
  toolCatalog: null as { id: string; version: string } | null,
  unlimitedModelTurns: false,
};

function connectionFile(product: Product): string {
  return resolve(product.data, "hyperbot", "connection.json");
}

async function getStatus(product: Product): Promise<ConnectionStatus> {
  return product.api("/api/hyperbot/connection") as Promise<ConnectionStatus>;
}

async function seedComplete(product: Product, overrides: Record<string, unknown> = {}): Promise<ConnectionStatus> {
  return product.api("/api/hyperbot/connection", { ...BASE_COMPLETE, ...overrides }, "PUT") as Promise<ConnectionStatus>;
}

async function resetConnectionFile(product: Product): Promise<void> {
  await rm(connectionFile(product), { force: true });
}

async function readSavedFile(product: Product): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(connectionFile(product), "utf8")) as Record<string, unknown>;
}

async function openHyperbotPaneDirect(product: Product, page: Page): Promise<Locator> {
  await page.addInitScript(
    ([tokenKey, tokenVal, guideKey, localeKey]) => {
      localStorage.setItem(tokenKey, tokenVal);
      localStorage.setItem(guideKey, "1");
      localStorage.setItem(localeKey, "en");
    },
    [TOKEN_STORAGE_KEY, product.token, GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY] as const,
  );
  await page.goto(product.desktop);
  const laterBtn = page.getByRole("button", { name: "Configure later", exact: true });
  const shell = page.locator(".app-shell");
  await expect(laterBtn.or(shell)).toBeVisible({ timeout: 30_000 });
  if (await laterBtn.isVisible().catch(() => false)) {
    await laterBtn.click();
  }
  await expect(shell).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Hyperbot connection", exact: true }).click();
  await expect(dialog.getByRole("textbox", { name: URL_LABEL, exact: true })).toBeVisible();
  return dialog;
}

async function startHyperbotProbe(label: string): Promise<{
  url: string;
  hits: Array<{ method: string; url: string; auth: string }>;
  close: () => Promise<void>;
}> {
  const hits: Array<{ method: string; url: string; auth: string }> = [];
  const server: Server = createServer((req, res) => {
    hits.push({
      method: req.method ?? "",
      url: req.url ?? "",
      auth: String(req.headers.authorization ?? ""),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, probe: label }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function reserveFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

async function withIsolatedApi(
  extraEnv: Record<string, string>,
  run: (origin: string, token: string, dataDir: string) => Promise<void>,
): Promise<void> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-hb-isolated-"));
  const port = await reserveFreePort();
  const token = randomUUID();
  const origin = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(process.execPath, [resolve(root, "services/api/dist/server.js")], {
    cwd: root,
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      SCIENCE_AGENT_HOST: "127.0.0.1",
      SCIENCE_AGENT_PORT: String(port),
      SCIENCE_AGENT_AUTH_TOKEN: token,
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SCIENCE_DISCOVERY_DATA_DIR: dataDir,
      SCIENCE_AGENT_SAMPLE_SESSION: "0",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      ...extraEnv,
    },
  });
  try {
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Isolated API exited early with ${child.exitCode}`);
      try {
        const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise((done) => setTimeout(done, 150));
    }
    if (!ready) throw new Error(`Isolated API failed to start on ${origin}`);
    await run(origin, token, dataDir);
  } finally {
    child.kill();
    await new Promise<void>((done) => {
      if (child.exitCode !== null) { done(); return; }
      child.once("exit", () => done());
      setTimeout(done, 3000);
    });
    await rm(dataDir, { recursive: true, force: true });
  }
}

test.use({
  desktopLanguage: "en",
  productEnvironment: {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    ROUND2_EXTERNAL_HYPERBOT: "1",
    SCIENCE_AGENT_HYPERBOT_URL: "",
    SCIENCE_AGENT_HYPERBOT_TOKEN: "",
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "",
    SCIENCE_AGENT_HYPERBOT_MODEL: "",
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: "",
    SCIENCE_AGENT_HYPERBOT_BOT_ID: "",
    SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED: "",
  },
});

test.describe("M15-03 Hyperbot external connection with real Control API", { tag: tags }, () => {
  test.beforeEach(async ({ product }) => {
    await resetConnectionFile(product);
  });

  test("E2E-M15-03-02 hot-switches external Hyperbot target from A to B without restarting API", async ({ product, page }) => {
    const probeA = await startHyperbotProbe("A");
    const probeB = await startHyperbotProbe("B");
    try {
      const created = await product.api("/api/projects", { name: `HB-HotSwitch-${randomUUID().slice(0, 6)}` }) as {
        firstSession: { id: string };
      };
      const sessionId = created.firstSession.id;
      const pane = await openHyperbotPaneDirect(product, page);

      await pane.getByRole("textbox", { name: URL_LABEL, exact: true }).fill(probeA.url);
      await pane.getByLabel(TOKEN_LABEL, { exact: true }).fill("canary-hotswitch-app-token-0001");
      await pane.getByRole("textbox", { name: ROUTE_LABEL, exact: true }).fill("route-a");
      await pane.getByRole("textbox", { name: MODEL_LABEL, exact: true }).fill(product.model.model);
      await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
      await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

      const statusA = await getStatus(product);
      expect(statusA).toMatchObject({ configured: true, source: "file", url: probeA.url, modelRoute: "route-a", model: product.model.model });
      const healthA = await product.api("/api/health") as Record<string, unknown>;
      expect(healthA.hyperbotConfigured).toBe(true);

      const msgResA = await fetch(`${product.origin}/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ content: "ping probe A" }),
      });
      const msgTextA = await msgResA.text();
      expect(msgResA.ok, `POST messages A status=${msgResA.status} body=${msgTextA.slice(0, 400)}`).toBe(true);
      await expect.poll(() => probeA.hits.length, { timeout: 10_000 }).toBeGreaterThan(0);
      const hitsAAfterFirst = probeA.hits.length;

      await pane.getByRole("textbox", { name: URL_LABEL, exact: true }).fill(probeB.url);
      await pane.getByRole("textbox", { name: ROUTE_LABEL, exact: true }).fill("route-b");
      await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
      await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

      const statusB = await getStatus(product);
      expect(statusB).toMatchObject({ configured: true, source: "file", url: probeB.url, modelRoute: "route-b" });

      const msgResB = await fetch(`${product.origin}/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ content: "ping probe B" }),
      });
      const msgTextB = await msgResB.text();
      expect(msgResB.ok, `POST messages B status=${msgResB.status} body=${msgTextB.slice(0, 400)}`).toBe(true);
      await expect.poll(() => probeB.hits.length, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(probeA.hits.length).toBe(hitsAAfterFirst);
    } finally {
      await probeA.close();
      await probeB.close();
    }
  });

  test("E2E-M15-03-03 gateway token alone satisfies model requirement with no missing fields", async ({ product, page }) => {
    const pane = await openHyperbotPaneDirect(product, page);
    await pane.getByRole("textbox", { name: URL_LABEL, exact: true }).fill("http://127.0.0.1:18702");
    await pane.getByLabel(TOKEN_LABEL, { exact: true }).fill("canary-gateway-mode-app-token-01");
    await pane.getByRole("textbox", { name: ROUTE_LABEL, exact: true }).fill("science-gateway");
    await pane.getByRole("textbox", { name: MODEL_LABEL, exact: true }).fill("");
    await pane.getByLabel(GATEWAY_TOKEN_LABEL, { exact: true }).fill("canary-gateway-mode-gw-token-002");
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
    await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

    const status = await getStatus(product);
    expect(status.configured).toBe(true);
    expect(status.missing).toEqual([]);
    expect(status.hasToken).toBe(true);
    expect(status.hasGatewayToken).toBe(true);
    expect(status.model).toBeUndefined();
  });

  test("E2E-M15-03-07 explicit clearToken removes saved token and re-entering restores configured state", async ({ product, page }) => {
    await seedComplete(product);
    const pane = await openHyperbotPaneDirect(product, page);
    await pane.getByRole("checkbox", { name: CLEAR_TOKEN_LABEL, exact: true }).check();
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
    await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

    const cleared = await getStatus(product);
    expect(cleared.hasToken).toBe(false);
    expect(cleared.configured).toBe(false);
    expect(cleared.missing).toContain("token");
    expect((await readSavedFile(product)).token).toBeUndefined();

    await pane.getByLabel(TOKEN_LABEL, { exact: true }).fill("canary-restored-application-token-01");
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
    await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

    const restored = await getStatus(product);
    expect(restored.hasToken).toBe(true);
    expect(restored.configured).toBe(true);
    expect(restored.missing).toEqual([]);
  });

  test("E2E-M15-03-08 explicit clearGatewayToken removes only gatewayToken and keeps token and url", async ({ product, page }) => {
    await seedComplete(product, { gatewayToken: "canary-gateway-token-to-clear-001" });
    const pane = await openHyperbotPaneDirect(product, page);
    await pane.getByRole("checkbox", { name: CLEAR_GATEWAY_LABEL, exact: true }).check();
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
    await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

    const status = await getStatus(product);
    expect(status.hasGatewayToken).toBe(false);
    expect(status.hasToken).toBe(true);
    expect(status.url).toBe(BASE_COMPLETE.url);
    expect(status.configured).toBe(true);
    const disk = await readSavedFile(product);
    expect(disk.gatewayToken).toBeUndefined();
    expect(disk.token).toBe(BASE_COMPLETE.token);
  });

  test("E2E-M15-03-09 malformed PUT payloads return 400 without corrupting existing connection.json", async ({ product }) => {
    await seedComplete(product);
    const before = await readSavedFile(product);

    for (const payload of [
      [],
      { url: "not-a-valid-url" },
      { unlimitedModelTurns: "yes" },
      { toolCatalog: { id: "only-id", version: "" } },
    ]) {
      const res = await fetch(`${product.origin}/api/hyperbot/connection`, {
        method: "PUT",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status, `payload=${JSON.stringify(payload)}`).toBe(400);
    }

    expect(await readSavedFile(product)).toEqual(before);
    expect(await getStatus(product)).toMatchObject({ configured: true, url: BASE_COMPLETE.url });
  });

  test("E2E-M15-03-10 gatewayToken identical to token is rejected with 400 and preserves previous config", async ({ product, page }) => {
    await seedComplete(product);
    const pane = await openHyperbotPaneDirect(product, page);
    const duplicate = "canary-duplicate-secret-value-0001";
    await pane.getByLabel(TOKEN_LABEL, { exact: true }).fill(duplicate);
    await pane.getByLabel(GATEWAY_TOKEN_LABEL, { exact: true }).fill(duplicate);
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();

    await expect(pane.getByRole("alert")).toBeVisible();
    const after = await getStatus(product);
    expect(after.hasGatewayToken).toBe(false);
    expect((await readSavedFile(product)).token).toBe(BASE_COMPLETE.token);
  });

  test("E2E-M15-03-11 clearing only toolCatalog version must not silently erase saved toolCatalog", async ({ product, page }) => {
    test.fail(true, "Known bug #2956: HyperbotSettings.tsx silently submits toolCatalog: null when only id or version is left filled");
    await seedComplete(product, { toolCatalog: { id: "science-tools", version: "1" } });
    const pane = await openHyperbotPaneDirect(product, page);
    const versionInput = pane.getByRole("textbox", { name: CATALOG_VERSION_LABEL, exact: true });
    await expect(versionInput).toHaveValue("1");
    await versionInput.fill("");
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();

    await expect(pane.getByRole("alert")).toBeVisible({ timeout: 5_000 });
    const after = await getStatus(product);
    expect(after.toolCatalog).toEqual({ id: "science-tools", version: "1" });
  });

  test("E2E-M15-03-12 trims surrounding whitespace and persists unlimitedModelTurns toggle", async ({ product, page }) => {
    const pane = await openHyperbotPaneDirect(product, page);
    await pane.getByRole("textbox", { name: URL_LABEL, exact: true }).fill("  http://127.0.0.1:18703  ");
    await pane.getByLabel(TOKEN_LABEL, { exact: true }).fill("  canary-trimmed-application-token-01  ");
    await pane.getByRole("textbox", { name: ROUTE_LABEL, exact: true }).fill("  trimmed-route  ");
    await pane.getByRole("textbox", { name: MODEL_LABEL, exact: true }).fill("  trimmed-model  ");
    await pane.getByRole("textbox", { name: BOT_ID_LABEL, exact: true }).fill("  bot-trim-1  ");
    await pane.getByRole("switch", { name: UNLIMITED_LABEL, exact: true }).click();
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
    await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

    expect(await readSavedFile(product)).toEqual({
      url: "http://127.0.0.1:18703",
      token: "canary-trimmed-application-token-01",
      modelRoute: "trimmed-route",
      model: "trimmed-model",
      botId: "bot-trim-1",
      unlimitedModelTurns: true,
    });
  });

  test("E2E-M15-03-14 concurrent /api/health polling during atomic writes returns valid JSON", async ({ product }) => {
    await seedComplete(product);
    let stopPolling = false;
    let pollCount = 0;
    const errors: string[] = [];

    const poller = (async () => {
      while (!stopPolling) {
        try {
          const res = await fetch(`${product.origin}/api/health`, {
            headers: { authorization: `Bearer ${product.token}` },
          });
          if (!res.ok) errors.push(`HTTP ${res.status}`);
          else {
            const body = await res.json() as Record<string, unknown>;
            if (body.hyperbotConfigured !== true) errors.push(`unexpected configured=${String(body.hyperbotConfigured)}`);
          }
          pollCount += 1;
        } catch (err) {
          errors.push(String(err));
        }
      }
    })();

    try {
      for (let i = 0; i < 12; i += 1) {
        await seedComplete(product, { modelRoute: `route-race-${i}` });
      }
    } finally {
      stopPolling = true;
      await poller;
    }

    expect(pollCount).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    expect((await getStatus(product)).modelRoute).toBe("route-race-11");
  });

  test("E2E-M15-03-16 malformed connection.json surfaces alert without crashing API and recovers on save", async ({ product, page }) => {
    await mkdir(dirname(connectionFile(product)), { recursive: true });
    await writeFile(connectionFile(product), "{broken json", "utf8");

    const health = await fetch(`${product.origin}/api/health`, {
      headers: { authorization: `Bearer ${product.token}` },
    });
    expect(health.ok).toBe(true);
    const healthJson = await health.json() as Record<string, unknown>;
    expect(healthJson.hyperbotConfigured).toBe(false);
    expect(String(healthJson.hyperbotError ?? "")).toContain("connection.json");

    const pane = await openHyperbotPaneDirect(product, page);
    await expect(pane.getByRole("alert")).toContainText("connection.json");

    await pane.getByRole("textbox", { name: URL_LABEL, exact: true }).fill("http://127.0.0.1:18704");
    await pane.getByLabel(TOKEN_LABEL, { exact: true }).fill("canary-recovered-application-token-1");
    await pane.getByRole("textbox", { name: ROUTE_LABEL, exact: true }).fill("route-recovered");
    await pane.getByRole("textbox", { name: MODEL_LABEL, exact: true }).fill("model-recovered");
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
    await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

    const recovered = await getStatus(product);
    expect(recovered.configured).toBe(true);
    expect(recovered.error).toBeUndefined();
  });

  test("E2E-M15-03-17 PUT returns 409 when managed or when executor is not hyperbot", async () => {
    await withIsolatedApi(
      {
        SCIENCE_AGENT_EXECUTOR: "hyperbot",
        SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED: "1",
        SCIENCE_AGENT_HYPERBOT_URL: "http://127.0.0.1:18799",
        SCIENCE_AGENT_HYPERBOT_TOKEN: "canary-managed-application-token-01",
        SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "managed-route",
        SCIENCE_AGENT_HYPERBOT_MODEL: "managed-model",
      },
      async (origin, token, dataDir) => {
        const res = await fetch(`${origin}/api/hyperbot/connection`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ modelRoute: "override-attempt" }),
        });
        expect(res.status).toBe(409);
        expect(existsSync(resolve(dataDir, "hyperbot", "connection.json"))).toBe(false);
      },
    );

    await withIsolatedApi(
      { SCIENCE_AGENT_EXECUTOR: "native" },
      async (origin, token, dataDir) => {
        const res = await fetch(`${origin}/api/hyperbot/connection`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ modelRoute: "native-attempt" }),
        });
        expect(res.status).toBe(409);
        expect(existsSync(resolve(dataDir, "hyperbot", "connection.json"))).toBe(false);
      },
    );
  });

  test("E2E-M15-03-18 canary tokens never leak to UI DOM, inputs, status API, or health API", async ({ product, page }) => {
    const appCanary = `canary-app-${randomUUID()}`;
    const gwCanary = `canary-gw-${randomUUID()}`;
    await seedComplete(product, { token: appCanary, gatewayToken: gwCanary });

    const pane = await openHyperbotPaneDirect(product, page);
    await expect(pane.getByLabel(TOKEN_LABEL, { exact: true })).toHaveValue("");
    await expect(pane.getByLabel(GATEWAY_TOKEN_LABEL, { exact: true })).toHaveValue("");
    const domText = await pane.innerText();
    expect(domText).not.toContain(appCanary);
    expect(domText).not.toContain(gwCanary);

    const statusText = JSON.stringify(await getStatus(product));
    expect(statusText).not.toContain(appCanary);
    expect(statusText).not.toContain(gwCanary);

    const healthText = JSON.stringify(await product.api("/api/health"));
    expect(healthText).not.toContain(appCanary);
    expect(healthText).not.toContain(gwCanary);
  });

  test("E2E-M15-03-19 leaving token fields blank while editing route preserves stored secrets", async ({ product, page }) => {
    const appCanary = `canary-keep-app-${randomUUID()}`;
    const gwCanary = `canary-keep-gw-${randomUUID()}`;
    await seedComplete(product, { token: appCanary, gatewayToken: gwCanary });

    let capturedPatch: Record<string, unknown> | undefined;
    page.on("request", (req) => {
      if (new URL(req.url()).pathname === "/api/hyperbot/connection" && req.method() === "PUT") {
        capturedPatch = req.postDataJSON() as Record<string, unknown>;
      }
    });

    const pane = await openHyperbotPaneDirect(product, page);
    await pane.getByRole("textbox", { name: ROUTE_LABEL, exact: true }).fill("route-updated-only");
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
    await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

    expect(capturedPatch).toBeDefined();
    expect("token" in capturedPatch!).toBe(false);
    expect("gatewayToken" in capturedPatch!).toBe(false);

    const disk = await readSavedFile(product);
    expect(disk.token).toBe(appCanary);
    expect(disk.gatewayToken).toBe(gwCanary);
    expect(disk.modelRoute).toBe("route-updated-only");
  });

  test("E2E-M15-03-20 full external settings persist in connection.json across API restart and reload", async ({ product, page }) => {
    const pane = await openHyperbotPaneDirect(product, page);
    await pane.getByRole("textbox", { name: URL_LABEL, exact: true }).fill("http://127.0.0.1:18705");
    await pane.getByLabel(TOKEN_LABEL, { exact: true }).fill("canary-persist-application-token-01");
    await pane.getByRole("textbox", { name: ROUTE_LABEL, exact: true }).fill("route-persist");
    await pane.getByRole("textbox", { name: MODEL_LABEL, exact: true }).fill("model-persist");
    await pane.getByRole("textbox", { name: BOT_ID_LABEL, exact: true }).fill("bot-persist-9");
    await pane.getByRole("textbox", { name: CATALOG_ID_LABEL, exact: true }).fill("science-tools");
    await pane.getByRole("textbox", { name: CATALOG_VERSION_LABEL, exact: true }).fill("2");
    await pane.getByRole("switch", { name: UNLIMITED_LABEL, exact: true }).click();
    await pane.getByRole("button", { name: SAVE_LABEL, exact: true }).click();
    await expect(pane.getByText(SAVED_BANNER)).toBeVisible();

    if (process.platform !== "win32") {
      expect((await stat(connectionFile(product))).mode & 0o777).toBe(0o600);
    }

    await product.restartApi();
    await page.reload();
    const reopened = await openHyperbotPaneDirect(product, page);
    await expect(reopened.getByRole("textbox", { name: URL_LABEL, exact: true })).toHaveValue("http://127.0.0.1:18705");
    await expect(reopened.getByRole("textbox", { name: ROUTE_LABEL, exact: true })).toHaveValue("route-persist");
    await expect(reopened.getByRole("textbox", { name: MODEL_LABEL, exact: true })).toHaveValue("model-persist");
    await expect(reopened.getByRole("textbox", { name: BOT_ID_LABEL, exact: true })).toHaveValue("bot-persist-9");
    await expect(reopened.getByRole("textbox", { name: CATALOG_ID_LABEL, exact: true })).toHaveValue("science-tools");
    await expect(reopened.getByRole("textbox", { name: CATALOG_VERSION_LABEL, exact: true })).toHaveValue("2");
    await expect(reopened.getByRole("switch", { name: UNLIMITED_LABEL, exact: true })).toBeChecked();
    await expect(reopened.getByLabel(TOKEN_LABEL, { exact: true })).toHaveValue("");

    const status = await getStatus(product);
    expect(status).toMatchObject({
      configured: true,
      source: "file",
      hasToken: true,
      botId: "bot-persist-9",
      toolCatalog: { id: "science-tools", version: "2" },
      unlimitedModelTurns: true,
    });
  });
});
