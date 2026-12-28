// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-09 MCP OAuth credential boundaries, PKCE authorization, token refresh,
 *   step-up consent, callback isolation, encrypted persistence across API restart, and live
 *   Hyperbot tool execution/revocation against real Control API and Hyperbot sidecar.
 * Cases: E2E-M12-09-11, E2E-M12-09-12, E2E-M12-09-13, E2E-M12-09-14, E2E-M12-09-15,
 *   E2E-M12-09-16, E2E-M12-09-17, E2E-M12-09-18, E2E-M12-09-19, E2E-M12-09-20,
 *   E2E-M12-09-21, E2E-M12-09-22, E2E-M12-09-23, E2E-M12-09-24, E2E-M12-09-25,
 *   E2E-M12-09-26.
 * Steps:
 *   1. Launch real Control API, real Hyperbot sidecar, owned loopback OAuth/MCP fixture, and
 *      an in-spec loopback OpenAI wire stub.
 *   2. Exercise UI/API OAuth authorization, static client flow, non-credential vs credential-bound
 *      edits, deny recovery, insecure/conflicting config rejection, callback replay and cross-server
 *      state splicing, clear during delayed token exchange, revoked refresh recovery, discovery
 *      failure while already authorized, 403 insufficient_scope step-up, spoofed redirectUrl and
 *      unauthenticated callback CSP/non-echo headers, post-delete replay, API restart refresh
 *      persistence, and live Hyperbot echo invocation before/after Clear authorization.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and owned loopback OAuth provider.
 * Type: mocked
 * LLM: Deterministic local loopback OpenAI wire stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Owned loopback Streamable HTTP OAuth MCP fixture.
 * OtherExternal: Owned loopback OAuth authorization server.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated dataDir, and temporary files.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({});
test.use({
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

type OAuthFixture = {
  origin: string;
  mcpUrl: string;
  counts: { registrations: number; exchanges: number; refreshes: number; tools: number; pkce: number };
  expire: () => void;
  revokeRefresh: () => void;
  setStepUp: (value: boolean) => void;
  setDiscoveryFailure: (value: boolean) => void;
  setTokenDelay: (promise: Promise<void>) => void;
  setExpiresIn: (seconds: number) => void;
  close: () => Promise<void>;
};

async function createOAuthFixture(options: { registration?: boolean; expiresIn?: number } = {}): Promise<OAuthFixture> {
  const { startOAuthFixture } = await import(pathToFileURL(resolve("test/fixtures/mcp-oauth.mjs")).href);
  return (await startOAuthFixture(options)) as OAuthFixture;
}

function customEchoToolName(serverId: string): string {
  const hash = createHash("sha256").update("echo").digest("hex").slice(0, 8);
  return `mcp__${serverId.replace(/[^A-Za-z0-9_-]/g, "_")}__echo_${hash}`;
}

type ToolWireStub = {
  baseUrl: string;
  offeredTools: Set<string>;
  toolMessages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  close: () => Promise<void>;
};

async function startToolWireStub(): Promise<ToolWireStub> {
  const offeredTools = new Set<string>();
  const toolMessages: ToolWireStub["toolMessages"] = [];
  const plannedToolCalls: ToolWireStub["plannedToolCalls"] = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "oauth-wire" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (Array.isArray(body.tools)) {
      for (const tool of body.tools as Array<{ function?: { name?: string } }>) {
        if (tool.function?.name) offeredTools.add(tool.function.name);
      }
    }
    const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
    for (const msg of messages) {
      if (msg.role === "tool") {
        toolMessages.push({
          role: "tool",
          content: msg.content,
          tool_call_id: typeof msg.tool_call_id === "string" ? msg.tool_call_id : undefined,
        });
      }
    }
    if (body.stream) {
      const planned = plannedToolCalls[0];
      if (planned) {
        try {
          if (replyWithDiscovery(body, [planned.name], response)) return;
        } catch {
          // Tool was genuinely absent after discovery (e.g. cleared OAuth server);
          // consume the planned call and return a normal assistant turn so the run finishes.
          plannedToolCalls.shift();
          response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          response.write(`data: ${JSON.stringify({
            id: "oauth-missing-tool",
            object: "chat.completion.chunk",
            model: "oauth-wire",
            choices: [{ index: 0, delta: { role: "assistant", content: "Tool not available after discovery." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
          })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const tool = plannedToolCalls.shift();
      if (tool) {
        response.write(`data: ${JSON.stringify({
          id: "oauth-tool-turn",
          object: "chat.completion.chunk",
          model: "oauth-wire",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: `call-${randomUUID().slice(0, 8)}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      response.write(`data: ${JSON.stringify({
        id: "oauth-final",
        object: "chat.completion.chunk",
        model: "oauth-wire",
        choices: [{ index: 0, delta: { role: "assistant", content: "OAuth wire turn finished." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "oauth-nonstream",
      choices: [{ message: { role: "assistant", content: "OAuth wire ready." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    offeredTools,
    toolMessages,
    plannedToolCalls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function createOAuthServer(product: Product, name: string, url: string, extra: Record<string, unknown> = {}) {
  return (await product.api("/api/mcp/servers", {
    name,
    description: name,
    transport: "http",
    enabled: true,
    command: "",
    args: [],
    cwd: "",
    url,
    authMode: "oauth",
    env: {},
    headers: {},
    timeoutSeconds: 10,
    ...extra,
  })) as { id: string; name: string; status: string; authorization?: { state: string; error?: string }; oauth?: { clientId?: string; clientSecret?: string | null } };
}

async function listServers(product: Product) {
  return (await product.api("/api/mcp/servers")) as Array<{
    id: string;
    name: string;
    status: string;
    error?: string;
    tools: Array<{ name: string }>;
    authorization?: { state: string; error?: string };
    oauth?: { clientId?: string; clientSecret?: string | null };
  }>;
}

async function approveApiOAuth(product: Product, serverId: string): Promise<URL> {
  const started = (await product.api(`/api/mcp/servers/${serverId}/oauth/start`, {
    redirectUrl: `${product.origin}/api/mcp/oauth/callback`,
  })) as { authorizationUrl: string };
  const consent = new URL(started.authorizationUrl);
  consent.pathname = "/approve";
  const approved = await fetch(consent, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  expect(approved.status).toBe(302);
  const location = approved.headers.get("location");
  expect(location).toBeTruthy();
  return new URL(location!);
}

async function completeCallback(product: Product, callback: URL): Promise<Response> {
  return fetch(`${product.origin}/api/mcp/oauth/callback${callback.search}`, { signal: AbortSignal.timeout(15_000) });
}

async function authorizeViaPopup(page: Page, provider: OAuthFixture, name: string) {
  const details = page.getByRole("dialog", { name: "Server details", exact: true });
  await page.locator(".mcp-server-card").filter({ hasText: name }).locator(".mcp-card-identity").click();
  await expect(details.getByRole("heading", { name, exact: true })).toBeVisible();
  const popupPromise = page.waitForEvent("popup");
  await details.getByRole("button", { name: "Authorize", exact: true }).click();
  const popup = await popupPromise;
  await popup.waitForURL(`${provider.origin}/authorize**`);
  await popup.getByRole("link", { name: "Allow test access", exact: true }).click();
  await expect(details.locator(".mcp-authorization")).toContainText("Authorized", { timeout: 15_000 });
  await popup.close();
  return details;
}

async function waitForRunDone(product: Product, sessionId: string, runId: string) {
  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as Array<{ id: string; status: string }>;
    return runs.find((run) => run.id === runId)?.status;
  }, { timeout: 30_000 }).not.toMatch(/^(queued|running)$/);
}

test.describe("M12-09 MCP OAuth security boundaries and Hyperbot execution", { tag: tags }, () => {
  test("E2E-M12-09-11 authorized OAuth MCP server executes echo tool through live Hyperbot run", async ({ page, product, openSettings }) => {
    const provider = await createOAuthFixture();
    const wire = await startToolWireStub();
    const suffix = randomUUID().slice(0, 6);
    const serverName = `HyperBot OAuth ${suffix}`;
    let serverId = "";
    let modelId = "";
    let projectId = "";
    const providerRoute = `${provider.origin}/**`;
    await page.context().route(providerRoute, (route) => route.continue());
    try {
      const model = (await product.api("/api/models", {
        name: `OAuth Wire ${suffix}`,
        model: "oauth-wire",
        apiToken: "owned-wire-key",
        apiVariant: "openai",
        baseUrl: wire.baseUrl,
      })) as { id: string };
      modelId = model.id;
      const server = await createOAuthServer(product, serverName, provider.mcpUrl);
      serverId = server.id;
      const globalSettings = (await product.api("/api/settings")) as { overrides?: Record<string, unknown>; effective?: { enabledConnectorIds?: string[] } };
      await product.api("/api/settings", {
        ...(globalSettings.overrides ?? {}),
        enabledConnectorIds: [...new Set([...(globalSettings.effective?.enabledConnectorIds ?? ["web"]), serverId])],
      }, "PUT");

      await openSettings("MCP servers");
      const details = await authorizeViaPopup(page, provider, serverName);
      await expect(details.locator(".mcp-detail-tools")).toContainText("echo", { timeout: 15_000 });

      const project = (await product.api("/api/projects", { name: `OAuth HyperBot ${suffix}` })) as { project?: { id: string }; id?: string; firstSession: { id: string } };
      projectId = project.project?.id ?? project.id ?? "";
      const sessionId = project.firstSession.id;
      await product.api(`/api/sessions/${sessionId}`, { modelId }, "PATCH");
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");

      const marker = `hb-oauth-${suffix}`;
      const echoTool = customEchoToolName(serverId);
      wire.plannedToolCalls.push({ name: echoTool, arguments: { text: marker } });
      const created = (await product.api(`/api/sessions/${sessionId}/runs`, { content: "Call the OAuth echo tool." })) as { run?: { id: string }; id?: string };
      const runId = created.run?.id ?? created.id ?? "";
      await waitForRunDone(product, sessionId, runId);

      expect(wire.offeredTools.has(echoTool), `Offered tools: ${[...wire.offeredTools].join(", ")}`).toBe(true);
      expect(provider.counts.tools).toBe(1);
      expect(wire.toolMessages.map((m) => String(m.content)).join("\n")).toContain(`OAUTH: ${marker}`);
    } finally {
      await page.context().unroute(providerRoute).catch(() => undefined);
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      if (modelId) await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await wire.close();
      await provider.close();
    }
  });

  test("E2E-M12-09-12 static client skips dynamic registration, redacts clientSecret, and passes PKCE", async ({ page, product, openSettings }) => {
    const provider = await createOAuthFixture({ registration: false });
    const suffix = randomUUID().slice(0, 6);
    const name = `Static OAuth ${suffix}`;
    let serverId = "";
    const providerRoute = `${provider.origin}/**`;
    await page.context().route(providerRoute, (route) => route.continue());
    try {
      const server = await createOAuthServer(product, name, provider.mcpUrl, {
        oauth: { clientId: "fixture-client", clientSecret: "fixture-client-secret", scope: "", clientMetadataUrl: "" },
      });
      serverId = server.id;
      expect(server.oauth?.clientSecret).toBeNull();
      expect(JSON.stringify(await listServers(product))).not.toContain("fixture-client-secret");

      await openSettings("MCP servers");
      const details = await authorizeViaPopup(page, provider, name);
      await expect(details.locator(".mcp-detail-tools")).toContainText("echo", { timeout: 15_000 });
      expect(provider.counts.registrations).toBe(0);
      expect(provider.counts.pkce).toBe(1);
    } finally {
      await page.context().unroute(providerRoute).catch(() => undefined);
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-13 editing non-credential fields preserves existing OAuth authorization", async ({ product }) => {
    const provider = await createOAuthFixture();
    let serverId = "";
    try {
      const server = await createOAuthServer(product, `KeepAuth ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      serverId = server.id;
      const cb = await approveApiOAuth(product, serverId);
      expect((await completeCallback(product, cb)).status).toBe(200);

      await product.api(`/api/mcp/servers/${serverId}`, {
        name: `KeepAuth Renamed ${randomUUID().slice(0, 6)}`,
        description: "updated description",
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 25,
      }, "PUT");

      const tested = (await product.api(`/api/mcp/servers/${serverId}/test`, {})) as { status: string; authorization?: { state: string }; tools: Array<{ name: string }> };
      expect(tested.authorization?.state).toBe("authorized");
      expect(tested.status).toBe("ready");
      expect(tested.tools.some((t) => t.name === "echo")).toBe(true);
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-14 changing URL or authMode immediately invalidates previous OAuth credentials", async ({ product }) => {
    const provider = await createOAuthFixture();
    let serverId = "";
    try {
      const server = await createOAuthServer(product, `BindChange ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      serverId = server.id;
      const cb = await approveApiOAuth(product, serverId);
      expect((await completeCallback(product, cb)).status).toBe(200);

      await product.api(`/api/mcp/servers/${serverId}`, {
        name: server.name,
        description: "",
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: `${provider.origin}/mcp?v=2`,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      }, "PUT");
      const afterUrl = (await listServers(product)).find((item) => item.id === serverId);
      expect(afterUrl?.authorization?.state).toBe("required");
      const tested = (await product.api(`/api/mcp/servers/${serverId}/test`, {})) as { status: string; error?: string };
      expect(tested.status).toBe("error");
      expect(tested.error).toMatch(/login required/i);
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-15 denied consent returns 400 safely and allows clean retry to authorize", async ({ page, product, openSettings }) => {
    const provider = await createOAuthFixture();
    const name = `Deny Retry ${randomUUID().slice(0, 6)}`;
    let serverId = "";
    const providerRoute = `${provider.origin}/**`;
    await page.context().route(providerRoute, (route) => route.continue());
    try {
      const server = await createOAuthServer(product, name, provider.mcpUrl);
      serverId = server.id;
      await openSettings("MCP servers");
      const details = page.getByRole("dialog", { name: "Server details", exact: true });
      await page.locator(".mcp-server-card").filter({ hasText: name }).locator(".mcp-card-identity").click();

      const denyPopupPromise = page.waitForEvent("popup");
      await details.getByRole("button", { name: "Authorize", exact: true }).click();
      const denyPopup = await denyPopupPromise;
      await denyPopup.waitForURL(`${provider.origin}/authorize**`);
      await denyPopup.getByRole("link", { name: "Deny", exact: true }).click();
      await denyPopup.waitForURL(`${product.desktop}/api/mcp/oauth/callback**`);
      expect(await denyPopup.textContent("body")).toContain("Authorization failed");
      await denyPopup.close();

      await expect(details.locator(".mcp-authorization")).toContainText("Not authorized", { timeout: 10_000 });
      await expect(details.locator(".mcp-authorization")).toContainText(/denied|failed/i);

      const allowPopupPromise = page.waitForEvent("popup");
      await details.getByRole("button", { name: "Authorize", exact: true }).click();
      const allowPopup = await allowPopupPromise;
      await allowPopup.waitForURL(`${provider.origin}/authorize**`);
      await allowPopup.getByRole("link", { name: "Allow test access", exact: true }).click();
      await expect(details.locator(".mcp-authorization")).toContainText("Authorized", { timeout: 15_000 });
      await allowPopup.close();
    } finally {
      await page.context().unroute(providerRoute).catch(() => undefined);
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-16 rejects insecure remote HTTP, userinfo, and fragment OAuth URLs with 400", async ({ product }) => {
    const before = (await listServers(product)).length;
    for (const url of [
      "http://example.com/mcp",
      "https://user:pass@example.com/mcp",
      "https://example.com/mcp#frag",
    ]) {
      const response = await fetch(`${product.origin}/api/mcp/servers`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: `BadUrl ${randomUUID().slice(0, 6)}`,
          transport: "http",
          enabled: true,
          url,
          authMode: "oauth",
          env: {},
          headers: {},
          timeoutSeconds: 10,
        }),
      });
      expect(response.status, `URL ${url}`).toBe(400);
    }
    expect((await listServers(product)).length).toBe(before);
  });

  test("E2E-M12-09-17 rejects conflicting Authorization header and invalid clientMetadataUrl with 400", async ({ product }) => {
    const before = (await listServers(product)).length;
    const cases = [
      { headers: { Authorization: "Bearer conflict" }, oauth: {} },
      { headers: {}, oauth: { clientMetadataUrl: "http://example.com/client.json" } },
      { headers: {}, oauth: { clientMetadataUrl: "https://example.com/" } },
    ];
    for (const extra of cases) {
      const response = await fetch(`${product.origin}/api/mcp/servers`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: `BadCfg ${randomUUID().slice(0, 6)}`,
          transport: "http",
          enabled: true,
          url: "https://safe.example.com/mcp",
          authMode: "oauth",
          env: {},
          timeoutSeconds: 10,
          ...extra,
        }),
      });
      expect(response.status).toBe(400);
    }
    expect((await listServers(product)).length).toBe(before);
  });

  test("E2E-M12-09-18 rejects replayed callbacks and cross-server state/code splicing", async ({ product }) => {
    const provider = await createOAuthFixture();
    let firstId = "";
    let secondId = "";
    try {
      const first = await createOAuthServer(product, `Replay A ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      const second = await createOAuthServer(product, `Replay B ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      firstId = first.id;
      secondId = second.id;

      const cbA = await approveApiOAuth(product, firstId);
      const cbB = await approveApiOAuth(product, secondId);
      const spliced = new URL(`${product.origin}/api/mcp/oauth/callback`);
      spliced.searchParams.set("state", cbB.searchParams.get("state")!);
      spliced.searchParams.set("code", cbA.searchParams.get("code")!);
      expect((await completeCallback(product, spliced)).status).toBe(400);
      expect(provider.counts.exchanges).toBe(0);
      expect((await listServers(product)).find((item) => item.id === secondId)?.authorization?.state).toBe("required");

      const freshA = await approveApiOAuth(product, firstId);
      expect((await completeCallback(product, freshA)).status).toBe(200);
      expect(provider.counts.exchanges).toBe(1);
      expect((await completeCallback(product, freshA)).status).toBe(400);
      expect(provider.counts.exchanges).toBe(1);
      expect((await listServers(product)).find((item) => item.id === firstId)?.authorization?.state).toBe("authorized");
      expect((await listServers(product)).find((item) => item.id === secondId)?.authorization?.state).toBe("required");
    } finally {
      if (firstId) await product.api(`/api/mcp/servers/${firstId}`, undefined, "DELETE").catch(() => undefined);
      if (secondId) await product.api(`/api/mcp/servers/${secondId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-19 clear authorization during delayed token exchange cannot revive credentials", async ({ product }) => {
    const provider = await createOAuthFixture();
    let serverId = "";
    let release!: () => void;
    try {
      const server = await createOAuthServer(product, `ClearRace ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      serverId = server.id;
      const cb = await approveApiOAuth(product, serverId);
      provider.setTokenDelay(new Promise<void>((done) => { release = done; }));
      const pendingCallback = completeCallback(product, cb);
      await expect.poll(() => provider.counts.exchanges).toBe(1);
      await product.api(`/api/mcp/servers/${serverId}/oauth/clear`, {});
      release();
      const callbackResponse = await pendingCallback;
      expect(callbackResponse.status).toBe(400);
      const after = (await listServers(product)).find((item) => item.id === serverId);
      expect(after?.authorization?.state).toBe("required");
      const tested = (await product.api(`/api/mcp/servers/${serverId}/test`, {})) as { status: string; error?: string };
      expect(tested.status).toBe("error");
      expect(tested.error).toMatch(/login required/i);
    } finally {
      release?.();
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-20 revoked access and refresh tokens degrade to required and recover after re-auth", async ({ product }) => {
    const provider = await createOAuthFixture();
    let serverId = "";
    try {
      const server = await createOAuthServer(product, `Revoked ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      serverId = server.id;
      const cb1 = await approveApiOAuth(product, serverId);
      expect((await completeCallback(product, cb1)).status).toBe(200);
      provider.expire();
      provider.revokeRefresh();

      const failed = (await product.api(`/api/mcp/servers/${serverId}/test`, {})) as { status: string; error?: string; authorization?: { state: string } };
      expect(failed.status).toBe("error");
      expect(failed.error).toMatch(/login required/i);
      expect(failed.authorization?.state).toBe("required");

      const cb2 = await approveApiOAuth(product, serverId);
      expect((await completeCallback(product, cb2)).status).toBe(200);
      const recovered = (await product.api(`/api/mcp/servers/${serverId}/test`, {})) as { status: string; authorization?: { state: string }; tools: Array<{ name: string }> };
      expect(recovered.status).toBe("ready");
      expect(recovered.authorization?.state).toBe("authorized");
      expect(recovered.tools.some((t) => t.name === "echo")).toBe(true);
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-21 failed re-authorize discovery should not break an already-authorized server", async ({ product }) => {
    test.fail(true, "Known bug #2982: Failed re-authorization discovery overwrites valid MCP OAuth credentials as required and blocks tool calls");
    const provider = await createOAuthFixture();
    let serverId = "";
    try {
      const server = await createOAuthServer(product, `ReauthFail ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      serverId = server.id;
      const cb = await approveApiOAuth(product, serverId);
      expect((await completeCallback(product, cb)).status).toBe(200);
      const readyBefore = (await product.api(`/api/mcp/servers/${serverId}/test`, {})) as { status: string; authorization?: { state: string } };
      expect(readyBefore.authorization?.state).toBe("authorized");

      provider.setDiscoveryFailure(true);
      const startRes = await fetch(`${product.origin}/api/mcp/servers/${serverId}/oauth/start`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ redirectUrl: `${product.origin}/api/mcp/oauth/callback` }),
      });
      expect(startRes.status).toBe(400);
      provider.setDiscoveryFailure(false);

      // Existing valid authorization should remain usable if re-authorization never started.
      const after = (await listServers(product)).find((item) => item.id === serverId);
      expect(after?.authorization?.state).toBe("authorized");
      const tested = (await product.api(`/api/mcp/servers/${serverId}/test`, {})) as { status: string; tools: Array<{ name: string }> };
      expect(tested.status).toBe("ready");
      expect(tested.tools.some((t) => t.name === "echo")).toBe(true);
    } finally {
      provider.setDiscoveryFailure(false);
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-22 403 insufficient_scope marks required and next authorize requests elevated scope", async ({ product }) => {
    const provider = await createOAuthFixture();
    let serverId = "";
    try {
      const server = await createOAuthServer(product, `StepUp ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      serverId = server.id;
      const cb = await approveApiOAuth(product, serverId);
      expect((await completeCallback(product, cb)).status).toBe(200);

      provider.setStepUp(true);
      const tested = (await product.api(`/api/mcp/servers/${serverId}/test`, {})) as { status: string; error?: string; authorization?: { state: string; error?: string } };
      expect(tested.status).toBe("error");
      expect(tested.error).toMatch(/login required/i);
      expect(tested.authorization?.state).toBe("required");

      const restarted = (await product.api(`/api/mcp/servers/${serverId}/oauth/start`, {
        redirectUrl: `${product.origin}/api/mcp/oauth/callback`,
      })) as { authorizationUrl: string };
      expect(new URL(restarted.authorizationUrl).searchParams.get("scope")).toBe("tools:write");
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-23 blocks spoofed redirectUrl origin and unauthenticated callback sets CSP without echoing params", async ({ product }) => {
    const provider = await createOAuthFixture();
    let serverId = "";
    try {
      const server = await createOAuthServer(product, `SpoofGuard ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      serverId = server.id;

      const spoof = await fetch(`${product.origin}/api/mcp/servers/${serverId}/oauth/start`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ redirectUrl: "https://evil.example/api/mcp/oauth/callback" }),
      });
      expect(spoof.status).toBe(400);

      const cb = await fetch(`${product.origin}/api/mcp/oauth/callback?state=BAD_STATE_VAL&code=SECRET_CODE_VAL&error=access_denied&error_description=PROVIDER_LEAK_VAL`);
      expect(cb.status).toBe(400);
      expect(cb.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      expect(cb.headers.get("referrer-policy")).toBe("no-referrer");
      const html = await cb.text();
      expect(html).not.toContain("BAD_STATE_VAL");
      expect(html).not.toContain("SECRET_CODE_VAL");
      expect(html).not.toContain("PROVIDER_LEAK_VAL");
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-24 clearing authorization removes stored tokens and blocks live Hyperbot echo invocation", async ({ product }) => {
    const provider = await createOAuthFixture();
    const wire = await startToolWireStub();
    const suffix = randomUUID().slice(0, 6);
    let serverId = "";
    let modelId = "";
    let projectId = "";
    try {
      const model = (await product.api("/api/models", {
        name: `Clear Wire ${suffix}`,
        model: "oauth-wire",
        apiToken: "owned-wire-key",
        apiVariant: "openai",
        baseUrl: wire.baseUrl,
      })) as { id: string };
      modelId = model.id;
      const server = await createOAuthServer(product, `ClearHyperBot ${suffix}`, provider.mcpUrl);
      serverId = server.id;
      const globalSettings = (await product.api("/api/settings")) as { overrides?: Record<string, unknown>; effective?: { enabledConnectorIds?: string[] } };
      await product.api("/api/settings", {
        ...(globalSettings.overrides ?? {}),
        enabledConnectorIds: [...new Set([...(globalSettings.effective?.enabledConnectorIds ?? ["web"]), serverId])],
      }, "PUT");

      const cb = await approveApiOAuth(product, serverId);
      expect((await completeCallback(product, cb)).status).toBe(200);
      await product.api(`/api/mcp/servers/${serverId}/test`, {});
      await product.api(`/api/mcp/servers/${serverId}/oauth/clear`, {});

      const encrypted = await readFile(resolve(product.data, "mcp-oauth.enc"), "utf8");
      expect(encrypted).not.toContain("access_token");
      expect(encrypted).not.toContain("refresh_token");

      const project = (await product.api("/api/projects", { name: `OAuth Clear ${suffix}` })) as { project?: { id: string }; id?: string; firstSession: { id: string } };
      projectId = project.project?.id ?? project.id ?? "";
      const sessionId = project.firstSession.id;
      await product.api(`/api/sessions/${sessionId}`, { modelId }, "PATCH");
      await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH");

      const echoTool = customEchoToolName(serverId);
      wire.plannedToolCalls.push({ name: echoTool, arguments: { text: `blocked-${suffix}` } });
      const created = (await product.api(`/api/sessions/${sessionId}/runs`, { content: "Try calling the cleared OAuth tool." })) as { run?: { id: string }; id?: string };
      const runId = created.run?.id ?? created.id ?? "";
      await waitForRunDone(product, sessionId, runId);

      expect(provider.counts.tools).toBe(0);
      expect(wire.offeredTools.has(echoTool)).toBe(false);
      const after = (await listServers(product)).find((item) => item.id === serverId);
      expect(after?.authorization?.state).toBe("required");
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      if (modelId) await product.api(`/api/models/${modelId}`, { replacementModelId: product.model.id }, "DELETE").catch(() => undefined);
      await wire.close();
      await provider.close();
    }
  });

  test("E2E-M12-09-25 deleting a server invalidates its pending callback and leaves no orphan entry", async ({ product }) => {
    const provider = await createOAuthFixture();
    let serverId = "";
    try {
      const server = await createOAuthServer(product, `DeletedCb ${randomUUID().slice(0, 6)}`, provider.mcpUrl);
      serverId = server.id;
      const cb = await approveApiOAuth(product, serverId);
      await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE");
      serverId = "";
      expect((await completeCallback(product, cb)).status).toBe(400);
      expect(provider.counts.exchanges).toBe(0);
      expect((await listServers(product)).some((item) => item.id === server.id)).toBe(false);
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });

  test("E2E-M12-09-26 encrypted OAuth credentials persist across API restart and auto-refresh expired token", async ({ page, product, openSettings }) => {
    const provider = await createOAuthFixture();
    const name = `Restart OAuth ${randomUUID().slice(0, 6)}`;
    let serverId = "";
    try {
      const server = await createOAuthServer(product, name, provider.mcpUrl);
      serverId = server.id;
      const cb = await approveApiOAuth(product, serverId);
      expect((await completeCallback(product, cb)).status).toBe(200);
      const encrypted = await readFile(resolve(product.data, "mcp-oauth.enc"), "utf8");
      expect(encrypted).not.toContain("access_token");
      expect(encrypted).not.toContain("refresh_token");

      provider.expire();
      await product.restartApi();

      await openSettings("MCP servers");
      const details = page.getByRole("dialog", { name: "Server details", exact: true });
      await page.locator(".mcp-server-card").filter({ hasText: name }).locator(".mcp-card-identity").click();
      await expect(details.locator(".mcp-authorization")).toContainText("Authorized");
      await details.getByRole("button", { name: "Test", exact: true }).click();
      await expect(details.locator(".mcp-detail-tools")).toContainText("echo", { timeout: 15_000 });
      expect(provider.counts.refreshes).toBe(1);
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => undefined);
      await provider.close();
    }
  });
});
