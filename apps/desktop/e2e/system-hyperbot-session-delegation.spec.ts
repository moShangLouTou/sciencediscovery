// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-07 real Control API + real Hyperbot sidecar session specialist
 *   binding vs explicit task delegation, role inheritance and override, UI subagent
 *   detail inspection, disabled-after-binding unbind flow, historical subagent delete
 *   protection, PATCH/task disabled and missing specialistId contracts, concurrent
 *   delegations, child failure/stop recovery, auth/cross-session isolation, and cold
 *   restartApi() persistence of parent-child records and workspace handoff manifests.
 * Cases: E2E-M12-07-13, E2E-M12-07-14, E2E-M12-07-15, E2E-M12-07-16, E2E-M12-07-17,
 *   E2E-M12-07-18, E2E-M12-07-19, E2E-M12-07-20, E2E-M12-07-21, E2E-M12-07-22,
 *   E2E-M12-07-23, E2E-M12-07-24, E2E-M12-07-25, E2E-M12-07-26, E2E-M12-07-27.
 * Steps:
 *   1. Bind specialist via Desktop UI, send Hyperbot run, confirm prompt injection and zero subagents.
 *   2. Delegate explicit task({ specialistId }) through Hyperbot and assert child record & parent synthesis.
 *   3. Compare omitted specialistId (inherit session binding) vs explicit override in same session.
 *   4. Open completed subagent line in Desktop UI and verify SubagentDetail renders deliverable.
 *   5. Disable bound specialist, confirm existing session still runs, unbind via UI None, verify prompt cleared.
 *   6. Verify persisted subagent reference blocks deleting an otherwise unbound specialist.
 *   7. Test PATCH /api/sessions/:id with missing (404) and disabled specialistId (contract check).
 *   8. Test explicit task() calls with nonexistent and disabled specialistIds.
 *   9. Run two concurrent task delegations and verify isolated subagent IDs and specialist prompts.
 *   10. Inject HTTP 500 on child model call and verify failed child status without hanging parent, then recover.
 *   11. Hold a running child, stop it via POST .../subagents/:id/stop, and confirm subsequent run works.
 *   12. Assert 401 unauthenticated and 404 cross-session subagent GET/stop isolation.
 *   13. Cold-restart API and verify session binding, subagent config hash, parentTurnId, and handoff.json persist.
 * Environment: Desktop Chromium with real loopback Control API and real Hyperbot sidecar.
 * Type: mocked
 * LLM: Deterministic local loopback OpenAI-compatible wire stub supporting tool calls and fault injection.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated temporary dataDir and loopback servers; all created entities removed in finally.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session, SessionRun, Specialist, Subagent } from "@sciencediscovery/schema";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }); }, { scope: "worker" }],
});

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"];

type WireMessage = { role?: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string };
type WireCall = {
  body: Record<string, unknown>;
  isChild: boolean;
  systemPrompt: string;
  toolNames: string[];
  raw: string;
  userText: string;
  hasToolResult: boolean;
  toolResults: string[];
};
type WireReply =
  | { text: string }
  | { toolCalls: Array<{ id?: string; name: string; arguments: Record<string, unknown> }> }
  | { status: number; error: string };

interface WireStub {
  baseUrl: string;
  model: string;
  apiToken: string;
  calls: WireCall[];
  handler: ((call: WireCall) => Promise<WireReply> | WireReply) | undefined;
  reset: () => void;
  close: () => Promise<void>;
}

function contentToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

async function startWireStub(): Promise<WireStub> {
  const stub: WireStub = {
    baseUrl: "",
    model: "m12-07-wire",
    apiToken: `tok-${randomUUID().slice(0, 8)}`,
    calls: [],
    handler: undefined,
    reset: () => {
      stub.calls.length = 0;
      stub.handler = undefined;
    },
    close: () => new Promise<void>((res) => server.close(() => res())),
  };

  const server: Server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: stub.model }] }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const messages = Array.isArray(body.messages) ? (body.messages as WireMessage[]) : [];
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ function?: { name?: string } }>) : [];
    const systemPrompt = messages.filter((m) => m.role === "system").map((m) => contentToString(m.content)).join("\n");
    const toolResults = messages.filter((m) => m.role === "tool").map((m) => contentToString(m.content));
    const userText = messages.filter((m) => m.role === "user").map((m) => contentToString(m.content)).join("\n");
    const call: WireCall = {
      body,
      isChild: systemPrompt.includes("Applied subagent preset"),
      systemPrompt,
      toolNames: tools.map((t) => t.function?.name ?? "").filter(Boolean),
      raw,
      userText,
      hasToolResult: toolResults.length > 0,
      toolResults,
    };
    stub.calls.push(call);

    const reply: WireReply = stub.handler
      ? await stub.handler(call)
      : { text: "WIRE_DEFAULT_OK" };

    if ("status" in reply) {
      res.writeHead(reply.status, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: reply.error, type: "server_error" } }));
      return;
    }

    const id = `call-${randomUUID().slice(0, 6)}`;
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if ("toolCalls" in reply) {
        const chunks = reply.toolCalls.map((tc, index) => ({
          index,
          id: tc.id ?? `tc-${randomUUID().slice(0, 8)}`,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        }));
        res.write(`data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          model: stub.model,
          choices: [{ index: 0, delta: { role: "assistant", tool_calls: chunks }, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 6, completion_tokens: 5, total_tokens: 11 },
        })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          model: stub.model,
          choices: [{ index: 0, delta: { role: "assistant", content: reply.text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
        })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
      return;
    }

    if ("toolCalls" in reply) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id,
        object: "chat.completion",
        model: stub.model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            tool_calls: reply.toolCalls.map((tc) => ({
              id: tc.id ?? `tc-${randomUUID().slice(0, 8)}`,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 6, completion_tokens: 5, total_tokens: 11 },
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id,
      object: "chat.completion",
      model: stub.model,
      choices: [{ index: 0, message: { role: "assistant", content: reply.text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
    }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return stub;
}

async function rawApi(product: Product, path: string, method = "GET", body?: unknown, token: string | null = product.token) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${product.origin}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text };
}

async function deleteSafe(product: Product, path: string, body?: unknown) {
  await rawApi(product, path, "DELETE", body).catch(() => undefined);
}

async function registerModel(product: Product, stub: WireStub, label: string): Promise<string> {
  const created = await rawApi(product, "/api/models", "POST", {
    name: `${label}-${randomUUID().slice(0, 6)}`,
    apiProtocol: "openai-chat-completions",
    apiVariant: "openai",
    baseUrl: stub.baseUrl,
    model: stub.model,
    apiToken: stub.apiToken,
  });
  expect(created.status, created.text).toBe(201);
  return created.body.id as string;
}

async function createSpecialist(product: Product, label: string, marker: string, extra: Record<string, unknown> = {}): Promise<Specialist> {
  const res = await rawApi(product, "/api/specialists", "POST", {
    name: `${label}-${randomUUID().slice(0, 6)}`,
    description: `M12-07 ${label} specialist`,
    instructions: `Always follow marker ${marker}.`,
    ...extra,
  });
  expect(res.status, res.text).toBe(201);
  return res.body as Specialist;
}

async function createSession(product: Product, modelId: string, title: string, specialistId?: string) {
  const project = await rawApi(product, "/api/projects", "POST", { name: `${title}-${randomUUID().slice(0, 6)}` });
  expect(project.status, project.text).toBe(201);
  const projectId = (project.body.project?.id ?? project.body.id) as string;
  const sessionId = project.body.firstSession.id as string;
  const patched = await rawApi(product, `/api/sessions/${sessionId}`, "PATCH", {
    modelId,
    title,
    ...(specialistId ? { specialistId } : {}),
  });
  expect(patched.status, patched.text).toBe(200);
  const mode = await rawApi(product, `/api/sessions/${sessionId}`, "PATCH", { approvalMode: "always_allow" });
  expect(mode.status, mode.text).toBe(200);
  return { projectId, sessionId };
}

async function runAndWait(product: Product, sessionId: string, content: string, timeoutMs = 120_000): Promise<SessionRun> {
  const started = await rawApi(product, `/api/sessions/${sessionId}/runs`, "POST", { content });
  expect(started.status, started.text).toBe(201);
  const runId = started.body.id as string;
  let last: SessionRun = started.body as SessionRun;
  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as SessionRun[];
    const found = runs.find((r) => r.id === runId);
    if (found) last = found;
    return found ? ["completed", "failed", "cancelled"].includes(found.status) : false;
  }, { timeout: timeoutMs }).toBe(true);
  return last;
}

async function prepareEnglishPage(page: Page, product: Product, sessionId: string, title: string) {
  await page.addInitScript((entries) => {
    for (const [k, v] of entries) window.localStorage.setItem(k, v);
  }, [
    [TOKEN_STORAGE_KEY, product.token],
    [GUIDE_STORAGE_KEY, "1"],
    [LOCALE_STORAGE_KEY, "en"],
  ] as const);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(product.desktop);
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  const main = page.locator("main.main-area");
  const row = page.locator(".side-session").filter({ hasText: title }).first();
  await expect.poll(async () => (await main.getAttribute("data-session-id")) === sessionId || await row.isVisible(), { timeout: 60_000 }).toBe(true);
  if ((await main.getAttribute("data-session-id")) !== sessionId) await row.click();
  await expect(main).toHaveAttribute("data-session-id", sessionId, { timeout: 60_000 });
}

async function openEnglishExpertFlyout(page: Page) {
  await page.getByRole("button", { name: "Session settings", exact: true }).click();
  await page.locator(".session-menu-panel").getByRole("button", { name: /^Experts/u }).click();
  const flyout = page.locator(".session-menu-flyout.is-experts");
  await expect(flyout).toBeVisible();
  await expect(flyout.getByText("Loading experts…", { exact: true })).toHaveCount(0);
  return flyout;
}

test.describe("M12-07 real API + real Hyperbot session binding and delegation", { tag }, () => {
  test("E2E-M12-07-13 UI binds specialist to main agent without creating any subagent", async ({ page, product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const marker = `BIND_ONLY_${randomUUID().slice(0, 8)}`;
    const title = `BindOnly-${randomUUID().slice(0, 6)}`;
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "bind-only");
      specialist = await createSpecialist(product, "BindOnly", marker);
      session = await createSession(product, modelId, title);
      stub.handler = () => ({ text: "BOUND_MAIN_ONLY" });

      await prepareEnglishPage(page, product, session.sessionId, title);
      const flyout = await openEnglishExpertFlyout(page);
      await flyout.locator(".expert-row").filter({ hasText: specialist.name }).click();
      await expect.poll(async () => ((await product.api(`/api/sessions/${session!.sessionId}`)) as Session).specialistId).toBe(specialist.id);

      const run = await runAndWait(product, session.sessionId, "Confirm bound instructions only.");
      expect(run.status, run.error).toBe("completed");
      expect(stub.calls.some((c) => !c.isChild && c.systemPrompt.includes(marker))).toBe(true);
      expect(stub.calls.some((c) => c.isChild)).toBe(false);
      const children = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      expect(children).toHaveLength(0);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-14 Hyperbot explicit task delegation invokes specialist child and returns result to parent", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const marker = `DELEG_SPEC_${randomUUID().slice(0, 8)}`;
    const resultToken = `CHILD_DELIVERABLE_${randomUUID().slice(0, 8)}`;
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "explicit-deleg");
      specialist = await createSpecialist(product, "ExplicitDeleg", marker);
      session = await createSession(product, modelId, `ExplicitDeleg-${randomUUID().slice(0, 6)}`);
      let delegated = false;
      stub.handler = (call) => {
        if (call.isChild) {
          return { text: `Child report: ${resultToken}` };
        }
        if (!delegated && !call.hasToolResult) {
          delegated = true;
          return {
            toolCalls: [{
              name: "task",
              arguments: {
                description: "Run delegated specialist check",
                prompt: "Report the verification token.",
                specialistId: specialist!.id,
              },
            }],
          };
        }
        return { text: `Parent synthesized: ${call.toolResults.join(" | ")}` };
      };

      const run = await runAndWait(product, session.sessionId, "Delegate this check to the specialist.");
      expect(run.status, run.error).toBe("completed");
      const children = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        parentTurnId: run.id,
        specialistId: specialist.id,
        status: "completed",
      });
      expect(children[0]!.specialistConfigHash).toBeTruthy();

      const childCalls = stub.calls.filter((c) => c.isChild);
      expect(childCalls.length).toBeGreaterThan(0);
      expect(childCalls[0]!.systemPrompt).toContain(marker);
      const mainFinal = stub.calls.filter((c) => !c.isChild && c.hasToolResult);
      expect(mainFinal.some((c) => c.toolResults.join("\n").includes(resultToken))).toBe(true);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-15 child task inherits session binding by default and explicit specialistId overrides per child", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const leadMarker = `LEAD_ROLE_${randomUUID().slice(0, 8)}`;
    const childMarker = `OVERRIDE_ROLE_${randomUUID().slice(0, 8)}`;
    let modelId: string | undefined;
    let leadSpec: Specialist | undefined;
    let childSpec: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "inherit-override");
      leadSpec = await createSpecialist(product, "LeadRole", leadMarker);
      childSpec = await createSpecialist(product, "OverrideRole", childMarker);
      session = await createSession(product, modelId, `InheritOverride-${randomUUID().slice(0, 6)}`, leadSpec.id);

      let phase: "inherit" | "override" = "inherit";
      let delegatedInherit = false;
      let delegatedOverride = false;
      stub.handler = (call) => {
        if (call.isChild) {
          return { text: call.userText.includes("OVERRIDE_TAG") ? "OVERRIDE_DONE" : "INHERIT_DONE" };
        }
        if (phase === "inherit" && !delegatedInherit && !call.hasToolResult) {
          delegatedInherit = true;
          return { toolCalls: [{ name: "task", arguments: { description: "Inherited task", prompt: "INHERIT_TAG check" } }] };
        }
        if (phase === "override" && !delegatedOverride && !call.hasToolResult) {
          delegatedOverride = true;
          return {
            toolCalls: [{
              name: "task",
              arguments: { description: "Overridden task", prompt: "OVERRIDE_TAG check", specialistId: childSpec!.id },
            }],
          };
        }
        return { text: "MAIN_TURN_DONE" };
      };

      const run1 = await runAndWait(product, session.sessionId, "First turn inherit binding.");
      expect(run1.status, run1.error).toBe("completed");
      const firstChildren = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      expect(firstChildren).toHaveLength(1);
      expect(firstChildren[0]!.specialistId).toBe(leadSpec.id);
      const inheritCalls = stub.calls.filter((c) => c.isChild);
      expect(inheritCalls[0]!.systemPrompt).toContain(leadMarker);
      expect(inheritCalls[0]!.systemPrompt).not.toContain(childMarker);

      stub.calls.length = 0;
      phase = "override";
      const run2 = await runAndWait(product, session.sessionId, "Second turn explicit override.");
      expect(run2.status, run2.error).toBe("completed");
      const allChildren = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      const overrideChild = allChildren.find((c) => c.parentTurnId === run2.id);
      expect(overrideChild?.specialistId).toBe(childSpec.id);

      const mainTurn2 = stub.calls.filter((c) => !c.isChild);
      expect(mainTurn2[0]!.systemPrompt).toContain(leadMarker);
      expect(mainTurn2[0]!.systemPrompt).not.toContain(childMarker);
      const overrideCalls = stub.calls.filter((c) => c.isChild);
      expect(overrideCalls[0]!.systemPrompt).toContain(childMarker);
      expect(overrideCalls[0]!.systemPrompt).not.toContain(leadMarker);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (leadSpec) await deleteSafe(product, `/api/specialists/${leadSpec.id}`);
      if (childSpec) await deleteSafe(product, `/api/specialists/${childSpec.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-16 completed Hyperbot delegation renders subagent line and opens detail panel", async ({ page, product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const marker = `UI_SUB_${randomUUID().slice(0, 8)}`;
    const deliverable = `DELIV_TEXT_${randomUUID().slice(0, 8)}`;
    const title = `UiSub-${randomUUID().slice(0, 6)}`;
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "ui-sub");
      specialist = await createSpecialist(product, "UiSub", marker);
      session = await createSession(product, modelId, title);
      let delegated = false;
      stub.handler = (call) => {
        if (call.isChild) return { text: `Finished: ${deliverable}` };
        if (!delegated && !call.hasToolResult) {
          delegated = true;
          return {
            toolCalls: [{
              name: "task",
              arguments: { description: "UI inspection subtask", prompt: "Return deliverable.", specialistId: specialist!.id },
            }],
          };
        }
        return { text: "All done." };
      };

      const run = await runAndWait(product, session.sessionId, "Run subtask for UI inspection.");
      expect(run.status, run.error).toBe("completed");
      await prepareEnglishPage(page, product, session.sessionId, title);
      const fold = page.locator(".run-fold summary").first();
      if (await fold.isVisible()) await fold.click();
      const line = page.locator(".subagent-line.is-completed").filter({ hasText: "UI inspection subtask" });
      await expect(line).toBeVisible({ timeout: 30_000 });
      await line.click();
      await expect(page.locator(".workspace-panel .subagent-detail .subagent-output")).toContainText(deliverable);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-17 disabling a bound specialist keeps session active, locks re-selection, and UI None unbinds cleanly", async ({ page, product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const marker = `DIS_UNBIND_${randomUUID().slice(0, 8)}`;
    const title = `DisUnbind-${randomUUID().slice(0, 6)}`;
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "dis-unbind");
      specialist = await createSpecialist(product, "DisUnbind", marker);
      session = await createSession(product, modelId, title, specialist.id);
      stub.handler = () => ({ text: "OK" });

      const off = await rawApi(product, `/api/specialists/${specialist.id}`, "PUT", { enabled: false });
      expect(off.status, off.text).toBe(200);

      const boundRun = await runAndWait(product, session.sessionId, "Still bound after disable.");
      expect(boundRun.status, boundRun.error).toBe("completed");
      expect(stub.calls.some((c) => !c.isChild && c.systemPrompt.includes(marker))).toBe(true);

      await prepareEnglishPage(page, product, session.sessionId, title);
      const flyout = await openEnglishExpertFlyout(page);
      const row = flyout.locator(".expert-row").filter({ hasText: specialist.name });
      await expect(row).toContainText("Disabled");
      await expect(row).toHaveAttribute("aria-current", "true");
      await expect(row).toBeDisabled();
      await flyout.locator(".expert-list").getByRole("button", { name: "None", exact: true }).click();
      await expect.poll(async () => ((await product.api(`/api/sessions/${session!.sessionId}`)) as Session).specialistId ?? null).toBeNull();

      stub.calls.length = 0;
      const unboundRun = await runAndWait(product, session.sessionId, "After unbinding disabled specialist.");
      expect(unboundRun.status, unboundRun.error).toBe("completed");
      expect(stub.calls.some((c) => c.systemPrompt.includes(marker))).toBe(false);
      expect(stub.calls.some((c) => c.raw.includes(specialist!.id))).toBe(false);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-18 persisted subagent reference blocks deleting an otherwise unbound specialist", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "sub-delete-guard");
      specialist = await createSpecialist(product, "SubDeleteGuard", `DEL_GUARD_${randomUUID().slice(0, 6)}`);
      session = await createSession(product, modelId, `SubDeleteGuard-${randomUUID().slice(0, 6)}`);
      let delegated = false;
      stub.handler = (call) => {
        if (call.isChild) return { text: "DONE" };
        if (!delegated && !call.hasToolResult) {
          delegated = true;
          return { toolCalls: [{ name: "task", arguments: { description: "Hold ref", prompt: "Complete.", specialistId: specialist!.id } }] };
        }
        return { text: "OK" };
      };
      const run = await runAndWait(product, session.sessionId, "Create child reference.");
      expect(run.status, run.error).toBe("completed");

      const denied = await rawApi(product, `/api/specialists/${specialist.id}`, "DELETE");
      expect(denied.status, denied.text).toBe(400);
      expect(String(denied.body.error)).toMatch(/referenced by a Session or subagent/i);
      const list = (await product.api("/api/specialists")) as Specialist[];
      expect(list.some((s) => s.id === specialist!.id)).toBe(true);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-19 PATCH /api/sessions/:id rejects nonexistent specialistId with 404 and no dirty state", async ({ product }) => {
    test.fail(true, "Known bug #3034: store.ts:8761 throws plain Error('Specialist not found'), returning HTTP 500 instead of 404 on PATCH /api/sessions/:id");
    const stub = await startWireStub();
    let modelId: string | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "missing-spec");
      session = await createSession(product, modelId, `MissingSpec-${randomUUID().slice(0, 6)}`);
      const res = await rawApi(product, `/api/sessions/${session.sessionId}`, "PATCH", { specialistId: `missing-${randomUUID().slice(0, 6)}` });
      const stored = (await product.api(`/api/sessions/${session.sessionId}`)) as Session;
      expect(stored.specialistId ?? null).toBeNull();
      expect(res.status, res.text).toBe(404);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-20 PATCH /api/sessions/:id refuses binding a disabled specialist with 409 SPECIALIST_DISABLED", async ({ product }) => {
    test.fail(true, "Known bug #3035: store.ts:8761 omits enabled === false check, allowing PATCH /api/sessions/:id to bind disabled specialist with HTTP 200");
    const stub = await startWireStub();
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "patch-disabled");
      specialist = await createSpecialist(product, "PatchDisabled", `PD_${randomUUID().slice(0, 6)}`);
      expect((await rawApi(product, `/api/specialists/${specialist.id}`, "PUT", { enabled: false })).status).toBe(200);
      session = await createSession(product, modelId, `PatchDisabled-${randomUUID().slice(0, 6)}`);

      const res = await rawApi(product, `/api/sessions/${session.sessionId}`, "PATCH", { specialistId: specialist.id });
      expect(res.status, `PATCH disabled specialist returned ${res.status}: ${res.text}`).toBe(409);
      const stored = (await product.api(`/api/sessions/${session.sessionId}`)) as Session;
      expect(stored.specialistId ?? null).toBeNull();
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-21 explicit task with nonexistent specialistId does not crash or persist dirty ID", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const ghostId = `ghost-spec-${randomUUID().slice(0, 6)}`;
    let modelId: string | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "ghost-task");
      session = await createSession(product, modelId, `GhostTask-${randomUUID().slice(0, 6)}`);
      let delegated = false;
      stub.handler = (call) => {
        if (call.isChild) return { text: "CHILD_FALLBACK" };
        if (!delegated && !call.hasToolResult) {
          delegated = true;
          return { toolCalls: [{ name: "task", arguments: { description: "Ghost check", prompt: "Try ghost id.", specialistId: ghostId } }] };
        }
        return { text: "RECOVERED" };
      };
      const run = await runAndWait(product, session.sessionId, "Delegate to nonexistent specialist.");
      expect(run.status, run.error).toBe("completed");
      const children = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      for (const child of children) {
        expect(child.specialistId ?? null).not.toBe(ghostId);
      }
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-22 explicit task with disabled specialistId must not silently apply disabled instructions", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const marker = `DISABLED_LEAK_${randomUUID().slice(0, 8)}`;
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "disabled-task");
      specialist = await createSpecialist(product, "DisabledTask", marker);
      expect((await rawApi(product, `/api/specialists/${specialist.id}`, "PUT", { enabled: false })).status).toBe(200);
      session = await createSession(product, modelId, `DisabledTask-${randomUUID().slice(0, 6)}`);
      let delegated = false;
      stub.handler = (call) => {
        if (call.isChild) return { text: "CHILD_RAN" };
        if (!delegated && !call.hasToolResult) {
          delegated = true;
          return { toolCalls: [{ name: "task", arguments: { description: "Disabled task", prompt: "Try disabled specialist.", specialistId: specialist!.id } }] };
        }
        return { text: "PARENT_DONE" };
      };
      const run = await runAndWait(product, session.sessionId, "Try delegating to disabled specialist.");
      expect(run.status, run.error).toBe("completed");
      const leaked = stub.calls.some((c) => c.isChild && c.systemPrompt.includes(marker));
      expect(leaked, "disabled specialist instructions must not be applied to a new explicit task").toBe(false);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-23 concurrent task delegations isolate subagent IDs and specialist instructions", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    const markerA = `CONC_A_${randomUUID().slice(0, 8)}`;
    const markerB = `CONC_B_${randomUUID().slice(0, 8)}`;
    let modelId: string | undefined;
    let specA: Specialist | undefined;
    let specB: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "concurrent-task");
      specA = await createSpecialist(product, "ConcA", markerA);
      specB = await createSpecialist(product, "ConcB", markerB);
      session = await createSession(product, modelId, `ConcTask-${randomUUID().slice(0, 6)}`);
      let delegated = false;
      stub.handler = (call) => {
        if (call.isChild) {
          return { text: call.userText.includes("LANE_A") ? "RESULT_A" : "RESULT_B" };
        }
        if (!delegated && !call.hasToolResult) {
          delegated = true;
          return {
            toolCalls: [
              { name: "task", arguments: { description: "Lane A", prompt: "LANE_A run", specialistId: specA!.id } },
              { name: "task", arguments: { description: "Lane B", prompt: "LANE_B run", specialistId: specB!.id } },
            ],
          };
        }
        return { text: "BOTH_COMPLETE" };
      };
      const run = await runAndWait(product, session.sessionId, "Run two specialists concurrently.");
      expect(run.status, run.error).toBe("completed");
      const children = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      expect(children).toHaveLength(2);
      expect(new Set(children.map((c) => c.id)).size).toBe(2);
      const childA = children.find((c) => c.input.prompt.includes("LANE_A"));
      const childB = children.find((c) => c.input.prompt.includes("LANE_B"));
      expect(childA).toMatchObject({ specialistId: specA.id, status: "completed" });
      expect(childB).toMatchObject({ specialistId: specB.id, status: "completed" });

      const callsA = stub.calls.filter((c) => c.isChild && c.userText.includes("LANE_A"));
      const callsB = stub.calls.filter((c) => c.isChild && c.userText.includes("LANE_B"));
      expect(callsA[0]!.systemPrompt).toContain(markerA);
      expect(callsA[0]!.systemPrompt).not.toContain(markerB);
      expect(callsB[0]!.systemPrompt).toContain(markerB);
      expect(callsB[0]!.systemPrompt).not.toContain(markerA);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specA) await deleteSafe(product, `/api/specialists/${specA.id}`);
      if (specB) await deleteSafe(product, `/api/specialists/${specB.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-24 failed child model call records failed subagent without hanging parent and next delegation recovers", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "child-fail");
      specialist = await createSpecialist(product, "ChildFail", `CF_${randomUUID().slice(0, 6)}`);
      session = await createSession(product, modelId, `ChildFail-${randomUUID().slice(0, 6)}`);
      let failChild = true;
      let delegatedCount = 0;
      stub.handler = (call) => {
        if (call.isChild) {
          if (failChild) return { status: 500, error: "Injected child failure" };
          return { text: "CHILD_RECOVERED" };
        }
        if (!call.hasToolResult) {
          delegatedCount += 1;
          return {
            toolCalls: [{
              name: "task",
              arguments: { description: `Attempt ${delegatedCount}`, prompt: `Run attempt ${delegatedCount}`, specialistId: specialist!.id },
            }],
          };
        }
        return { text: "PARENT_SETTLED" };
      };

      const run1 = await runAndWait(product, session.sessionId, "First delegation fails.");
      expect(["completed", "failed"]).toContain(run1.status);
      const children1 = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      expect(children1).toHaveLength(1);
      expect(children1[0]!.status).toBe("failed");

      failChild = false;
      const run2 = await runAndWait(product, session.sessionId, "Retry delegation succeeds.");
      expect(run2.status, run2.error).toBe("completed");
      const children2 = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      const second = children2.find((c) => c.parentTurnId === run2.id);
      expect(second?.status).toBe("completed");
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-25 stopping a running subagent terminates only the child cleanly and next run succeeds", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let releaseChild: (() => void) | undefined;
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "stop-child");
      specialist = await createSpecialist(product, "StopChild", `SC_${randomUUID().slice(0, 6)}`);
      session = await createSession(product, modelId, `StopChild-${randomUUID().slice(0, 6)}`);
      let holdChild = true;
      let childEntered = false;
      stub.handler = async (call) => {
        if (call.isChild) {
          if (holdChild) {
            childEntered = true;
            await new Promise<void>((resolve) => { releaseChild = resolve; });
          }
          return { text: "CHILD_OK_AFTER_STOP" };
        }
        if (!call.hasToolResult) {
          return { toolCalls: [{ name: "task", arguments: { description: "Holdable child", prompt: "Wait or answer.", specialistId: specialist!.id } }] };
        }
        return { text: "PARENT_DONE" };
      };

      const started = await rawApi(product, `/api/sessions/${session.sessionId}/runs`, "POST", { content: "Start holdable child." });
      expect(started.status).toBe(201);
      const runId = started.body.id as string;
      await expect.poll(() => childEntered, { timeout: 60_000 }).toBe(true);

      let runningChildId: string | undefined;
      await expect.poll(async () => {
        const list = (await product.api(`/api/sessions/${session!.sessionId}/subagents`)) as Subagent[];
        runningChildId = list.find((c) => c.status === "running")?.id;
        return Boolean(runningChildId);
      }, { timeout: 30_000 }).toBe(true);

      const stopped = await rawApi(product, `/api/sessions/${session.sessionId}/subagents/${runningChildId}/stop`, "POST");
      expect(stopped.status, stopped.text).toBe(200);
      expect(stopped.body).toMatchObject({ stopped: true, subagentId: runningChildId });
      releaseChild?.();

      await expect.poll(async () => {
        const child = (await product.api(`/api/sessions/${session!.sessionId}/subagents/${runningChildId}`)) as Subagent;
        return child.status !== "running";
      }, { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => {
        const runs = (await product.api(`/api/sessions/${session!.sessionId}/runs`)) as SessionRun[];
        const found = runs.find((r) => r.id === runId);
        return found ? ["completed", "failed", "cancelled"].includes(found.status) : false;
      }, { timeout: 60_000 }).toBe(true);

      holdChild = false;
      const next = await runAndWait(product, session.sessionId, "Run after child stop.");
      expect(next.status, next.error).toBe("completed");
    } finally {
      releaseChild?.();
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-26 subagent routes enforce 401 auth and 404 cross-session isolation", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let sessionA: { projectId: string; sessionId: string } | undefined;
    let sessionB: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "sub-auth");
      specialist = await createSpecialist(product, "SubAuth", `SA_${randomUUID().slice(0, 6)}`);
      sessionA = await createSession(product, modelId, `SubAuthA-${randomUUID().slice(0, 6)}`);
      sessionB = await createSession(product, modelId, `SubAuthB-${randomUUID().slice(0, 6)}`);
      let delegated = false;
      stub.handler = (call) => {
        if (call.isChild) return { text: "SECRET_A_ONLY" };
        if (!delegated && !call.hasToolResult) {
          delegated = true;
          return { toolCalls: [{ name: "task", arguments: { description: "Private child", prompt: "Private A.", specialistId: specialist!.id } }] };
        }
        return { text: "OK" };
      };
      const run = await runAndWait(product, sessionA.sessionId, "Create private child in A.");
      expect(run.status, run.error).toBe("completed");
      const [child] = (await product.api(`/api/sessions/${sessionA.sessionId}/subagents`)) as Subagent[];
      expect(child).toBeTruthy();

      expect((await rawApi(product, `/api/sessions/${sessionA.sessionId}/subagents`, "GET", undefined, null)).status).toBe(401);
      expect((await rawApi(product, `/api/sessions/${sessionA.sessionId}/subagents/${child!.id}`, "GET", undefined, null)).status).toBe(401);
      expect((await rawApi(product, `/api/sessions/${sessionB.sessionId}/subagents/${child!.id}`, "GET")).status).toBe(404);
      expect((await rawApi(product, `/api/sessions/${sessionB.sessionId}/subagents/${child!.id}/stop`, "POST")).status).toBe(404);
      const listB = (await product.api(`/api/sessions/${sessionB.sessionId}/subagents`)) as Subagent[];
      expect(listB).toHaveLength(0);
    } finally {
      if (sessionA) await deleteSafe(product, `/api/projects/${sessionA.projectId}`, { confirmationId: sessionA.projectId });
      if (sessionB) await deleteSafe(product, `/api/projects/${sessionB.projectId}`, { confirmationId: sessionB.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });

  test("E2E-M12-07-27 session binding, subagent config hash, parentTurnId, and handoff manifest persist across restartApi()", async ({ product }) => {
    test.setTimeout(180_000);
    const stub = await startWireStub();
    let modelId: string | undefined;
    let specialist: Specialist | undefined;
    let session: { projectId: string; sessionId: string } | undefined;
    try {
      modelId = await registerModel(product, stub, "persist-deleg");
      specialist = await createSpecialist(product, "PersistDeleg", `PDEL_${randomUUID().slice(0, 6)}`);
      session = await createSession(product, modelId, `PersistDeleg-${randomUUID().slice(0, 6)}`, specialist.id);
      let delegated = false;
      stub.handler = (call) => {
        if (call.isChild) return { text: "PERSIST_CHILD_OK" };
        if (!delegated && !call.hasToolResult) {
          delegated = true;
          return { toolCalls: [{ name: "task", arguments: { description: "Persist child", prompt: "Verify manifest.", specialistId: specialist!.id } }] };
        }
        return { text: "PERSIST_MAIN_OK" };
      };
      const run = await runAndWait(product, session.sessionId, "Run persistent delegation.");
      expect(run.status, run.error).toBe("completed");
      const [before] = (await product.api(`/api/sessions/${session.sessionId}/subagents`)) as Subagent[];
      expect(before).toBeTruthy();

      const workspaceId = `ws_${createHash("sha256").update(JSON.stringify([session.sessionId, `subagent:${before!.id}`, "local"])).digest("hex")}`;
      expect(before!.handoff?.workspaceId).toBe(workspaceId);
      const manifestPath = join(
        product.data,
        "projects",
        session.projectId,
        "sessions",
        session.sessionId,
        "agent-workspaces",
        workspaceId,
        "handoff.json",
      );
      const manifestBefore = await readFile(manifestPath, "utf8");
      expect(JSON.parse(manifestBefore)).toBeTruthy();

      await product.restartApi();

      const storedSession = (await product.api(`/api/sessions/${session.sessionId}`)) as Session;
      expect(storedSession.specialistId).toBe(specialist.id);
      const after = (await product.api(`/api/sessions/${session.sessionId}/subagents/${before!.id}`)) as Subagent;
      expect(after.id).toBe(before!.id);
      expect(after.parentTurnId).toBe(run.id);
      expect(after.specialistId).toBe(specialist.id);
      expect(after.specialistConfigHash).toBe(before!.specialistConfigHash);
      const manifestAfter = await readFile(manifestPath, "utf8");
      expect(manifestAfter).toBe(manifestBefore);
    } finally {
      if (session) await deleteSafe(product, `/api/projects/${session.projectId}`, { confirmationId: session.projectId });
      if (modelId) await deleteSafe(product, `/api/models/${modelId}`);
      if (specialist) await deleteSafe(product, `/api/specialists/${specialist.id}`);
      await stub.close();
    }
  });
});
