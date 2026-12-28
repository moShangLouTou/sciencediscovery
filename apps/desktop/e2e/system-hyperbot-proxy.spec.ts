// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M15-04 network proxy persistence, loopback bypass on real Hyperbot
 *   model runs, real proxy connectivity probing against owned loopback HTTP proxy stubs
 *   with credential redaction, Web proxy policy reference blocking, API boundary error
 *   classification, encrypted SQLite storage, concurrent creation consistency, and cold
 *   API restart persistence.
 * Cases: E2E-M15-04-13, E2E-M15-04-14, E2E-M15-04-15, E2E-M15-04-16, E2E-M15-04-17,
 *   E2E-M15-04-18, E2E-M15-04-19, E2E-M15-04-20, E2E-M15-04-21, E2E-M15-04-22,
 *   E2E-M15-04-23, E2E-M15-04-24, E2E-M15-04-25.
 * Steps:
 *   1. Launch real Control API, real Hyperbot sidecar, and Desktop UI in isolated dataDir.
 *   2. Start owned loopback OpenAI stub and owned loopback HTTP proxy stub (407 / tracking).
 *   3. Exercise Hyperbot loopback bypass, UI/API CRUD, connectivity redaction, Web/MCP
 *      policy persistence, boundary status codes (400/404/409), SQLite encryption,
 *      concurrency, and product.restartApi() persistence with full cleanup in finally.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and isolated Store.
 * Type: mocked
 * LLM: Deterministic local loopback HTTP stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Real MCP source registry display / proxy policy API only.
 * OtherExternal: None (all proxy tests target owned loopback stubs).
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated dataDir, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProxyServer, ProxySettingsDetails, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({});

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

async function startOpenAiStub(replyText: string): Promise<{ baseUrl: string; hits: number; close: () => Promise<void> }> {
  const state = { baseUrl: "", hits: 0, close: async () => undefined };
  const server: Server = createHttpServer(async (request, response) => {
    state.hits += 1;
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "hb-proxy-test" }] }));
      return;
    }
    for await (const _chunk of request) { /* drain */ }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ id: "px-1", choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } })}\n\n`
      + `data: [DONE]\n\n`,
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  state.close = () => new Promise<void>((done) => server.close(() => done()));
  return state;
}

async function startProxyAuthStub(): Promise<{
  urlWithoutCreds: string;
  receivedRaw: string[];
  close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const receivedRaw: string[] = [];
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.once("data", (chunk) => {
      receivedRaw.push(chunk.toString("utf8"));
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return {
    urlWithoutCreds: `http://127.0.0.1:${port}`,
    receivedRaw,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function closedPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

async function apiRaw(product: Product, path: string, options: { method?: string; body?: unknown } = {}): Promise<{ status: number; text: string; json: unknown }> {
  const response = await fetch(`${product.origin}${path}`, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers: {
      Authorization: `Bearer ${product.token}`,
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let json: unknown = undefined;
  try { json = JSON.parse(text); } catch { /* leave undefined */ }
  return { status: response.status, text, json };
}

async function waitForRunSettled(product: Product, sessionId: string, runId: string): Promise<SessionRun> {
  let latest: SessionRun | undefined;
  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as SessionRun[];
    latest = runs.find((run) => run.id === runId);
    return latest?.status;
  }, { timeout: 60_000, intervals: [500] }).toMatch(/^(completed|failed|cancelled)$/);
  return latest!;
}

async function openProxyPageZh(page: import("@playwright/test").Page): Promise<import("@playwright/test").Locator> {
  await page.getByRole("navigation", { name: "ScienceDiscovery", exact: true })
    .getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "网络代理", exact: true }).click();
  await expect(dialog.locator(".proxy-settings")).toBeVisible();
  return dialog;
}

test.describe("M15-04 real API and Hyperbot proxy verification", { tag: tags }, () => {
  test("E2E-M15-04-13 Hyperbot model run bypasses unreachable custom default proxy for loopback endpoint", async ({ product, workspace }) => {
    const replyText = `Loopback-ok-${randomUUID().slice(0, 6)}`;
    const stub = await startOpenAiStub(replyText);
    const deadPort = await closedPort();
    const before = (await product.api("/api/proxy/settings")) as ProxySettingsDetails;
    const proxy = (await product.api("/api/proxy/servers", {
      name: `Dead-${randomUUID().slice(0, 6)}`,
      kind: "custom_url",
      url: `http://127.0.0.1:${deadPort}`,
    })) as ProxyServer;
    let modelId = "";
    let providerId = "";
    try {
      await product.api("/api/proxy/settings", { defaultPolicy: `proxy:${proxy.id}`, noProxy: before.noProxy }, "PUT");
      const provider = (await product.api("/api/providers", {
        name: `ProxyLoop-${randomUUID().slice(0, 6)}`,
        baseUrl: stub.baseUrl,
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        apiToken: `sk-loop-${randomUUID().slice(0, 8)}`,
        proxyPolicy: "inherit",
      })) as { id: string };
      providerId = provider.id;
      const profile = (await product.api(`/api/providers/${provider.id}/models`, {
        name: "HB Loopback",
        model: "hb-proxy-test",
        setGlobalDefault: false,
      })) as { id: string };
      modelId = profile.id;

      const session = (await product.api(`/api/projects/${workspace.id}/sessions`, {
        title: `proxy-loop-${randomUUID().slice(0, 6)}`,
        modelId,
      })) as { id: string };
      const run = (await product.api(`/api/sessions/${session.id}/runs`, {
        content: "Say hello briefly.",
      })) as { runId?: string; id?: string; run?: { id: string } };
      const runId = run.runId ?? run.run?.id ?? run.id!;
      const settled = await waitForRunSettled(product, session.id, runId);
      expect(settled.status).toBe("completed");
      expect(stub.hits).toBeGreaterThanOrEqual(1);
      const detail = (await product.api(`/api/sessions/${session.id}`)) as SessionDetail;
      expect(detail.messages.some((msg) => msg.role === "assistant" && msg.content.includes(replyText))).toBe(true);
    } finally {
      await product.api("/api/proxy/settings", { defaultPolicy: before.defaultPolicy, noProxy: before.noProxy ?? "" }, "PUT");
      if (modelId) await apiRaw(product, `/api/models/${modelId}`, { method: "DELETE" });
      if (providerId) await apiRaw(product, `/api/providers/${providerId}`, { method: "DELETE" });
      await apiRaw(product, `/api/proxy/servers/${proxy.id}`, { method: "DELETE" });
      await stub.close();
    }
  });

  test("E2E-M15-04-14 POST /api/proxy/test routes CONNECT through owned proxy stub and redacts 407 credentials", async ({ product }) => {
    const authStub = await startProxyAuthStub();
    const user = `u-${randomUUID().slice(0, 6)}`;
    const pass = `s-${randomUUID().slice(0, 10)}`;
    const hostPort = authStub.urlWithoutCreds.replace("http://", "");
    try {
      const result = await apiRaw(product, "/api/proxy/test", {
        body: { mode: "url", url: `http://${user}:${pass}@${hostPort}`, noProxy: "" },
      });
      expect(result.status).toBe(200);
      expect(result.json).toMatchObject({ ok: false });
      const body = result.json as { message?: string };
      expect(body.message ?? "").toMatch(/407|proxy/i);
      expect(result.text).not.toContain(user);
      expect(result.text).not.toContain(pass);
      expect(authStub.receivedRaw.length).toBeGreaterThanOrEqual(1);
      expect(authStub.receivedRaw[0]).toMatch(/^CONNECT /);
    } finally {
      await authStub.close();
    }
  });

  test("E2E-M15-04-15 Web proxy policy blocks deletion of referenced proxy with 409 and UI shows redacted error", async ({ product, page, workspace: _workspace }) => {
    const beforeWeb = (await product.api("/api/web/settings")) as { proxyPolicy: string };
    const proxy = (await product.api("/api/proxy/servers", {
      name: `WebRef-${randomUUID().slice(0, 6)}`,
      kind: "custom_url",
      url: "http://127.0.0.1:19094",
    })) as ProxyServer;
    try {
      await product.api("/api/web/settings", { proxyPolicy: `proxy:${proxy.id}` }, "PUT");
      const refused = await apiRaw(product, `/api/proxy/servers/${proxy.id}`, { method: "DELETE" });
      expect(refused.status).toBe(409);
      expect(refused.text).toContain("web settings");

      const dialog = await openProxyPageZh(page);
      await expect(dialog.getByRole("button", { name: "内置 Web 搜索与读取", exact: true })).toHaveAttribute("data-value", `proxy:${proxy.id}`);
      await dialog.getByRole("button", { name: `${proxy.name} · 删除`, exact: true }).click();
      await page.locator(".confirm-dialog").getByRole("button", { name: "删除", exact: true }).click();
      await expect(dialog.getByRole("alert")).toContainText("web settings");
    } finally {
      await product.api("/api/web/settings", { proxyPolicy: beforeWeb.proxyPolicy }, "PUT");
      await apiRaw(product, `/api/proxy/servers/${proxy.id}`, { method: "DELETE" });
    }
  });

  test("E2E-M15-04-16 dead loopback proxy probe returns redacted failure without mutating settings", async ({ product }) => {
    const deadPort = await closedPort();
    const secret = `dead-${randomUUID().slice(0, 10)}`;
    const before = await product.api("/api/proxy/settings");
    const result = await apiRaw(product, "/api/proxy/test", {
      body: { mode: "url", url: `http://ops:${secret}@127.0.0.1:${deadPort}`, noProxy: "" },
    });
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({ ok: false });
    expect(result.text).not.toContain(secret);
    expect(result.text).not.toContain("ops:");
    expect(await product.api("/api/proxy/settings")).toEqual(before);
  });

  test("E2E-M15-04-17 custom_url credential is encrypted in SQLite and removed when converted to environment", async ({ product }) => {
    const secret = `enc-${randomUUID().slice(0, 12)}`;
    const proxy = (await product.api("/api/proxy/servers", {
      name: `EncCheck-${randomUUID().slice(0, 6)}`,
      kind: "custom_url",
      url: `http://encuser:${secret}@127.0.0.1:19095`,
    })) as ProxyServer;
    const db = new DatabaseSync(resolve(product.data, "catalog.sqlite"), { readOnly: true });
    try {
      const row = db.prepare("SELECT encrypted_url FROM proxy_server_secrets WHERE server_id = ?").get(proxy.id) as { encrypted_url?: string } | undefined;
      expect(row?.encrypted_url).toBeTruthy();
      expect(row!.encrypted_url).not.toContain(secret);
      expect(row!.encrypted_url).not.toContain("encuser");

      const converted = (await product.api(`/api/proxy/servers/${proxy.id}`, { kind: "environment" }, "PUT")) as ProxyServer;
      expect(converted.hasUrl).toBe(false);
      expect(converted.url).toBeUndefined();
      const after = db.prepare("SELECT encrypted_url FROM proxy_server_secrets WHERE server_id = ?").get(proxy.id);
      expect(after).toBeUndefined();
    } finally {
      db.close();
      await apiRaw(product, `/api/proxy/servers/${proxy.id}`, { method: "DELETE" });
    }
  });

  test("E2E-M15-04-18 rejects defaultPolicy=inherit and non-custom kind carrying url with 400", async ({ product }) => {
    const inheritRes = await apiRaw(product, "/api/proxy/settings", { method: "PUT", body: { defaultPolicy: "inherit" } });
    expect(inheritRes.status).toBe(400);

    const envWithUrl = await apiRaw(product, "/api/proxy/servers", {
      body: { name: "Bad Env", kind: "environment", url: "http://127.0.0.1:8080" },
    });
    expect(envWithUrl.status).toBe(400);
  });

  test("E2E-M15-04-19 rejects invalid proxy URL shapes and whitespace-only names with 400", async ({ product }) => {
    const badUrls = [
      "ftp://127.0.0.1:21",
      "http://127.0.0.1:8080/path",
      "http://127.0.0.1:8080?q=1",
      "http://127.0.0.1:8080#frag",
      "not-a-url",
    ];
    for (const url of badUrls) {
      const res = await apiRaw(product, "/api/proxy/servers", {
        body: { name: `Bad-${randomUUID().slice(0, 4)}`, kind: "custom_url", url },
      });
      expect(res.status, `expected 400 for ${url}`).toBe(400);
    }
    const blankName = await apiRaw(product, "/api/proxy/servers", {
      body: { name: "   ", kind: "environment" },
    });
    expect(blankName.status).toBe(400);
  });

  test("E2E-M15-04-20 returns 404 when updating or deleting an unknown proxy server id", async ({ product }) => {
    const missingId = `missing-${randomUUID().slice(0, 8)}`;
    const putRes = await apiRaw(product, `/api/proxy/servers/${missingId}`, { method: "PUT", body: { name: "Ghost" } });
    expect(putRes.status).toBe(404);
    const delRes = await apiRaw(product, `/api/proxy/servers/${missingId}`, { method: "DELETE" });
    expect(delRes.status).toBe(404);
  });

  test("E2E-M15-04-21 rejects newline in noProxy atomically without mutating defaultPolicy", async ({ product }) => {
    const before = (await product.api("/api/proxy/settings")) as ProxySettingsDetails;
    const proxy = (await product.api("/api/proxy/servers", {
      name: `NoProxyAtom-${randomUUID().slice(0, 6)}`,
      kind: "environment",
    })) as ProxyServer;
    try {
      const res = await apiRaw(product, "/api/proxy/settings", {
        method: "PUT",
        body: { defaultPolicy: `proxy:${proxy.id}`, noProxy: "a.test\nb.test" },
      });
      expect(res.status).toBe(400);
      const after = (await product.api("/api/proxy/settings")) as ProxySettingsDetails;
      expect(after.defaultPolicy).toBe(before.defaultPolicy);
      expect(after.noProxy).toBe(before.noProxy);
    } finally {
      await apiRaw(product, `/api/proxy/servers/${proxy.id}`, { method: "DELETE" });
    }
  });

  test("E2E-M15-04-22 switching environment proxy to custom_url without URL should return 400", async ({ product }) => {
    test.fail(true, "Known bug #2986: PUT /api/proxy/servers/:id returns HTTP 500 instead of 400 when switching to custom_url without URL");
    const proxy = (await product.api("/api/proxy/servers", {
      name: `NoUrlSwitch-${randomUUID().slice(0, 6)}`,
      kind: "environment",
    })) as ProxyServer;
    try {
      const res = await apiRaw(product, `/api/proxy/servers/${proxy.id}`, {
        method: "PUT",
        body: { kind: "custom_url" },
      });
      expect(res.status).toBe(400);
    } finally {
      await apiRaw(product, `/api/proxy/servers/${proxy.id}`, { method: "DELETE" });
    }
  });

  test("E2E-M15-04-23 creating the 51st proxy server should return 400 rather than 500", async ({ product }) => {
    test.fail(true, "Known bug #2987: POST /api/proxy/servers returns HTTP 500 instead of 400 when exceeding the 50-server limit");
    const createdIds: string[] = [];
    try {
      const existing = ((await product.api("/api/proxy/settings")) as ProxySettingsDetails).servers.length;
      for (let i = existing; i < 50; i += 1) {
        const srv = (await product.api("/api/proxy/servers", {
          name: `Cap-${i}-${randomUUID().slice(0, 4)}`,
          kind: "system",
        })) as ProxyServer;
        createdIds.push(srv.id);
      }
      const overflow = await apiRaw(product, "/api/proxy/servers", {
        body: { name: "Cap-51", kind: "system" },
      });
      expect(overflow.status).toBe(400);
    } finally {
      for (const id of createdIds) await apiRaw(product, `/api/proxy/servers/${id}`, { method: "DELETE" });
    }
  });

  test("E2E-M15-04-24 concurrent proxy server creations produce distinct persisted records", async ({ product }) => {
    const prefix = `Conc-${randomUUID().slice(0, 6)}`;
    const createdIds: string[] = [];
    try {
      const results = await Promise.all(
        [1, 2, 3].map((n) =>
          apiRaw(product, "/api/proxy/servers", {
            body: { name: `${prefix}-${n}`, kind: "custom_url", url: `http://127.0.0.1:${19100 + n}` },
          }),
        ),
      );
      for (const res of results) {
        expect(res.status).toBe(201);
        createdIds.push((res.json as ProxyServer).id);
      }
      expect(new Set(createdIds).size).toBe(3);
      const list = ((await product.api("/api/proxy/settings")) as ProxySettingsDetails).servers;
      for (const id of createdIds) expect(list.some((s) => s.id === id)).toBe(true);
    } finally {
      for (const id of createdIds) await apiRaw(product, `/api/proxy/servers/${id}`, { method: "DELETE" });
    }
  });

  test("E2E-M15-04-25 cold API restart preserves proxy servers, default policy, bypass list, and Web policy", async ({ product }) => {
    const before = (await product.api("/api/proxy/settings")) as ProxySettingsDetails;
    const beforeWeb = (await product.api("/api/web/settings")) as { proxyPolicy: string };
    const secret = `persist-${randomUUID().slice(0, 8)}`;
    const bypass = `persist-${randomUUID().slice(0, 6)}.example.test`;
    const proxy = (await product.api("/api/proxy/servers", {
      name: `Persist-${randomUUID().slice(0, 6)}`,
      kind: "custom_url",
      url: `http://u:${secret}@127.0.0.1:19096`,
    })) as ProxyServer;
    try {
      await product.api("/api/proxy/settings", { defaultPolicy: `proxy:${proxy.id}`, noProxy: bypass }, "PUT");
      await product.api("/api/web/settings", { proxyPolicy: `proxy:${proxy.id}` }, "PUT");
      await product.restartApi();

      const reloaded = (await product.api("/api/proxy/settings")) as ProxySettingsDetails;
      expect(reloaded.defaultPolicy).toBe(`proxy:${proxy.id}`);
      expect(reloaded.noProxy).toBe(bypass);
      const found = reloaded.servers.find((s) => s.id === proxy.id);
      expect(found?.hasUrl).toBe(true);
      expect(found?.url).toBe(`http://u:${secret}@127.0.0.1:19096/`);
      expect(((await product.api("/api/web/settings")) as { proxyPolicy: string }).proxyPolicy).toBe(`proxy:${proxy.id}`);
    } finally {
      await product.api("/api/web/settings", { proxyPolicy: beforeWeb.proxyPolicy }, "PUT");
      await product.api("/api/proxy/settings", { defaultPolicy: before.defaultPolicy, noProxy: before.noProxy ?? "" }, "PUT");
      await apiRaw(product, `/api/proxy/servers/${proxy.id}`, { method: "DELETE" });
    }
  });
});
