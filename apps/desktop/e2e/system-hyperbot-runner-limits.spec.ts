// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify real Bubblewrap Runner quota and timeout enforcement through
 *   the real Control API and real Hyperbot sidecar: runnerMaxOutputBytes finite
 *   truncation, unlimited (0) output preservation, runnerMaxWorkspaceBytes
 *   sandbox enforcement and in-sandbox cleanup recovery, runnerExecTimeoutMs
 *   real execution timeout, and ephemeral run_shell isolation.
 * Cases: E2E-M15-06-27, E2E-M15-06-28, E2E-M15-06-29, E2E-M15-05-27, E2E-M15-05-28.
 * Steps:
 *   1. Launch real Control API, real Hyperbot sidecar, and real Bubblewrap Runner
 *      (ROUND2_REAL_RUNNER=1, /usr/bin/bwrap) in an isolated dataDir.
 *   2. Point the test session model at an owned loopback OpenAI stub that drives
 *      deterministic run_shell tool calls and captures role:"tool" responses.
 *   3. Verify real truncation, unlimited output, over-quota recovery, exec timeout,
 *      and ephemeral shell isolation with clean state restoration.
 * Environment: Desktop Chromium with real loopback Control API, real Hyperbot sidecar, and real Linux Bubblewrap Runner.
 * Type: mocked
 * LLM: Deterministic local loopback HTTP stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None (all model traffic targets owned loopback stubs).
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated dataDir, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { SessionRun, SystemQuotaSettings, SystemTimeoutSettings } from "@sciencediscovery/schema";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base;

test.use({
  desktopLanguage: "zh-CN",
  productEnvironment: {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    ROUND2_REAL_RUNNER: "1",
  },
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
const TIMEOUT_ENDPOINT = "/api/timeout-settings";

const DEFAULT_QUOTAS: SystemQuotaSettings = {
  runnerMaxOutputBytes: 1_073_741_824,
  runnerMaxWorkspaceBytes: 10_737_418_240,
  uploadMaxFileBytes: 1_073_741_824,
  uploadMaxRequestBytes: 10_737_418_240,
};

const DEFAULT_TIMEOUTS: SystemTimeoutSettings = {
  gatewayIdleTimeoutMs: 900_000,
  gatewayTurnTimeoutMs: 0,
  kernelIdleTimeoutMs: 0,
  permissionWaitTimeoutMs: 0,
  runnerExecTimeoutMs: 0,
};

type PlannedCall = { name: string; arguments: Record<string, unknown> };
type RecordedRequest = { body: Record<string, unknown>; model: string };

interface WireStub {
  baseUrl: string;
  requests: RecordedRequest[];
  plan: (calls: PlannedCall[]) => void;
  close: () => Promise<void>;
}

async function startWireStub(): Promise<WireStub> {
  const requests: RecordedRequest[] = [];
  const queue: PlannedCall[] = [];

  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "runner-wire" }] }));
      return;
    }

    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    requests.push({ body, model: String(body.model ?? "") });

    if (body.stream) {
      const next = queue[0];
      if (next && replyWithDiscovery(body, [next.name], response)) return;

      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const tool = queue.shift();
      if (tool) {
        response.write(`data: ${JSON.stringify({
          id: `tool-${randomUUID().slice(0, 6)}`,
          object: "chat.completion.chunk",
          model: String(body.model ?? "runner-wire"),
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: `call_${randomUUID().slice(0, 8)}`,
                type: "function",
                function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }

      response.write(`data: ${JSON.stringify({
        id: "runner-final",
        object: "chat.completion.chunk",
        model: String(body.model ?? "runner-wire"),
        choices: [{ index: 0, delta: { role: "assistant", content: "Runner turn done." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "runner-nonstream",
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    plan: (calls) => { queue.splice(0, queue.length, ...calls); },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function collectToolMessages(requests: RecordedRequest[], startIndex: number): string[] {
  const results: string[] = [];
  for (const req of requests.slice(startIndex)) {
    const messages = (req.body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
    for (const message of messages) {
      if (message.role !== "tool") continue;
      if (typeof message.content === "string") results.push(message.content);
      else results.push(JSON.stringify(message.content));
    }
  }
  return results;
}

async function createRunnerSession(product: Product, stub: WireStub): Promise<{ projectId: string; sessionId: string }> {
  const profile = (await product.api("/api/models", {
    name: `Runner wire ${randomUUID().slice(0, 6)}`,
    model: "runner-wire",
    apiToken: "owned-runner-key",
    apiVariant: "openai",
    apiProtocol: "openai-chat-completions",
    baseUrl: stub.baseUrl,
  })) as { id: string };
  const project = (await product.api("/api/projects", {
    name: `Runner limits ${randomUUID().slice(0, 6)}`,
  })) as { id: string; firstSession: { id: string } };
  await product.api(`/api/sessions/${project.firstSession.id}`, {
    title: "Real bwrap limits",
    modelId: profile.id,
  }, "PATCH");
  await product.api(`/api/sessions/${project.firstSession.id}`, {
    approvalMode: "always_allow",
  }, "PATCH");
  return { projectId: project.id, sessionId: project.firstSession.id };
}

async function runTurn(product: Product, sessionId: string, content: string): Promise<SessionRun> {
  const beforeCount = ((await product.api(`/api/sessions/${sessionId}/runs`)) as SessionRun[]).length;
  await product.api(`/api/sessions/${sessionId}/runs`, { content }, "POST");
  let latest: SessionRun | undefined;
  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${sessionId}/runs`)) as SessionRun[];
    if (runs.length <= beforeCount) return "pending";
    latest = runs.at(-1);
    return latest?.status ?? "pending";
  }, { timeout: 30_000 }).toMatch(/^(completed|failed|cancelled)$/);
  return latest!;
}

async function parseShellResult(toolContent: string): Promise<{ stdout: string; stderr: string; raw: string }> {
  const stdoutMarker = "\nstdout:\n";
  const stderrMarker = "\nstderr:\n";
  const stdoutStart = toolContent.indexOf(stdoutMarker);
  const stderrStart = toolContent.indexOf(stderrMarker);
  if (stdoutStart !== -1 && stderrStart > stdoutStart) {
    return {
      stdout: toolContent.slice(stdoutStart + stdoutMarker.length, stderrStart),
      stderr: toolContent.slice(stderrStart + stderrMarker.length),
      raw: toolContent,
    };
  }
  const parsed = JSON.parse(toolContent) as { stdout?: string; stderr?: string };
  return {
    stdout: String(parsed.stdout ?? ""),
    stderr: String(parsed.stderr ?? ""),
    raw: toolContent,
  };
}

test.describe("M15-05 / M15-06 real Bubblewrap Runner limits via Hyperbot", { tag: tags }, () => {
  test.beforeEach(async ({ product }) => {
    await product.api(QUOTA_ENDPOINT, DEFAULT_QUOTAS, "PUT");
    await product.api(TIMEOUT_ENDPOINT, DEFAULT_TIMEOUTS, "PUT");
  });

  test("E2E-M15-06-27 truncates real bwrap run_shell stdout+stderr to runnerMaxOutputBytes", async ({ product }) => {
    const stub = await startWireStub();
    try {
      await product.api(QUOTA_ENDPOINT, { ...DEFAULT_QUOTAS, runnerMaxOutputBytes: 400 }, "PUT");
      const { sessionId } = await createRunnerSession(product, stub);
      const startIdx = stub.requests.length;
      stub.plan([{
        name: "run_shell",
        arguments: { command: "python3 -c \"import sys; sys.stdout.write('A'*2000); sys.stderr.write('B'*1000)\"" },
      }]);

      const run = await runTurn(product, sessionId, "Emit oversized stdout and stderr");
      expect(run.status).toBe("completed");
      const toolMsgs = collectToolMessages(stub.requests, startIdx);
      expect(toolMsgs.length).toBeGreaterThanOrEqual(1);
      const result = await parseShellResult(toolMsgs.at(-1)!);
      const stdoutBytes = Buffer.byteLength(result.stdout);
      const stderrBytes = Buffer.byteLength(result.stderr);
      const starvedNotice = "\n...[output dropped: the stdout+stderr budget was spent]...\n";
      expect(stdoutBytes).toBeGreaterThan(0);
      expect(stdoutBytes).toBeLessThanOrEqual(400);
      if (result.stderr === starvedNotice) {
        expect(result.stderr).not.toContain("B".repeat(20));
      } else {
        expect(stdoutBytes + stderrBytes).toBeLessThanOrEqual(400);
        expect(stderrBytes).toBeLessThan(1_000);
      }
    } finally {
      await stub.close();
    }
  });

  test("E2E-M15-06-28 preserves full run_shell stdout+stderr when runnerMaxOutputBytes is 0 (unlimited)", async ({ product }) => {
    const stub = await startWireStub();
    try {
      await product.api(QUOTA_ENDPOINT, { ...DEFAULT_QUOTAS, runnerMaxOutputBytes: 0 }, "PUT");
      const { sessionId } = await createRunnerSession(product, stub);
      const startIdx = stub.requests.length;
      stub.plan([{
        name: "run_shell",
        arguments: { command: "python3 -c \"import sys; sys.stdout.write('A'*2000); sys.stderr.write('B'*1000)\"" },
      }]);

      const run = await runTurn(product, sessionId, "Emit full stdout and stderr without limit");
      expect(run.status).toBe("completed");
      const toolMsgs = collectToolMessages(stub.requests, startIdx);
      expect(toolMsgs.length).toBeGreaterThanOrEqual(1);
      const result = await parseShellResult(toolMsgs.at(-1)!);
      expect(Buffer.byteLength(result.stdout)).toBe(2_000);
      expect(Buffer.byteLength(result.stderr)).toBe(1_000);
    } finally {
      await stub.close();
    }
  });

  test("E2E-M15-06-29 blocks growth and allows rm cleanup in an over-quota real bwrap workspace", async ({ product }) => {
    const stub = await startWireStub();
    try {
      const { projectId, sessionId } = await createRunnerSession(product, stub);
      const workspaceDir = resolve(product.data, "projects", projectId, "sessions", sessionId, "workspace");
      const bigFile = resolve(workspaceDir, "big.bin");
      await writeFile(bigFile, Buffer.alloc(2_000, 65));
      await product.api(QUOTA_ENDPOINT, { ...DEFAULT_QUOTAS, runnerMaxWorkspaceBytes: 1_000 }, "PUT");

      const growIdx = stub.requests.length;
      stub.plan([{ name: "run_shell", arguments: { command: "cp big.bin copy.bin" } }]);
      const growRun = await runTurn(product, sessionId, "Try growing over-quota workspace");
      expect(growRun.status).toBe("completed");
      const growMsgs = collectToolMessages(stub.requests, growIdx);
      expect(growMsgs.at(-1) ?? "").toMatch(/quota|limit|exceed/i);
      await expect(stat(resolve(workspaceDir, "copy.bin"))).rejects.toThrow();
      expect((await stat(bigFile)).size).toBe(2_000);

      const cleanIdx = stub.requests.length;
      stub.plan([{ name: "run_shell", arguments: { command: "rm -f big.bin && echo CLEANED" } }]);
      const cleanRun = await runTurn(product, sessionId, "Clean up oversized file");
      expect(cleanRun.status).toBe("completed");
      const cleanMsgs = collectToolMessages(stub.requests, cleanIdx);
      expect(cleanMsgs.at(-1) ?? "").toContain("CLEANED");
      await expect(stat(bigFile)).rejects.toThrow();
    } finally {
      await stub.close();
    }
  });

  test("E2E-M15-05-27 enforces runnerExecTimeoutMs on real bwrap run_shell and recovers after raising timeout", async ({ product }) => {
    const stub = await startWireStub();
    try {
      const { sessionId } = await createRunnerSession(product, stub);
      await product.api(TIMEOUT_ENDPOINT, { ...DEFAULT_TIMEOUTS, runnerExecTimeoutMs: 1_200 }, "PUT");

      const timedIdx = stub.requests.length;
      stub.plan([{ name: "run_shell", arguments: { command: "sleep 10" } }]);
      const timedRun = await runTurn(product, sessionId, "Run command exceeding execution timeout");
      expect(timedRun.status).toBe("completed");
      const timedMsgs = collectToolMessages(stub.requests, timedIdx);
      expect(timedMsgs.length).toBeGreaterThanOrEqual(1);
      expect(timedMsgs.at(-1) ?? "").toMatch(/timed out|timeout/i);

      await product.api(TIMEOUT_ENDPOINT, { ...DEFAULT_TIMEOUTS, runnerExecTimeoutMs: 10_000 }, "PUT");
      const okIdx = stub.requests.length;
      stub.plan([{ name: "run_shell", arguments: { command: "echo RECOVERED_AFTER_TIMEOUT" } }]);
      const okRun = await runTurn(product, sessionId, "Run quick command after raising timeout");
      expect(okRun.status).toBe("completed");
      const okMsgs = collectToolMessages(stub.requests, okIdx);
      expect(okMsgs.at(-1) ?? "").toContain("RECOVERED_AFTER_TIMEOUT");
    } finally {
      await stub.close();
    }
  });

  test("E2E-M15-05-28 runs bwrap run_shell ephemerally without leaking exported env across turns", async ({ product }) => {
    const stub = await startWireStub();
    try {
      const { sessionId } = await createRunnerSession(product, stub);
      await product.api(TIMEOUT_ENDPOINT, { ...DEFAULT_TIMEOUTS, kernelIdleTimeoutMs: 1_200 }, "PUT");

      stub.plan([{ name: "run_shell", arguments: { command: "export SD_IDLE_SENTINEL=alive && echo SET_OK" } }]);
      expect((await runTurn(product, sessionId, "Set shell sentinel")).status).toBe("completed");

      const checkIdx = stub.requests.length;
      stub.plan([{ name: "run_shell", arguments: { command: "echo SENTINEL:${SD_IDLE_SENTINEL:-missing}" } }]);
      expect((await runTurn(product, sessionId, "Verify next run_shell call is ephemeral")).status).toBe("completed");
      const result = await parseShellResult(collectToolMessages(stub.requests, checkIdx).at(-1)!);
      expect(result.stdout.trim()).toBe("SENTINEL:missing");
    } finally {
      await stub.close();
    }
  });
});
