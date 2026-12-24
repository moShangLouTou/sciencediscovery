// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type { McpGovernanceBroker } from "@sciencediscovery/data-source";
import type { RunnerClient } from "@sciencediscovery/executor";
import { ExecutionBlocks, permissionMatcherResource, type AgentPermissionRuntime, type PrivilegeRequest } from "@sciencediscovery/governance";
import { createBuiltinMcpSourceRegistry } from "@sciencediscovery/mcp-sources";
import { prepareShellExecutionContext, type ProvenanceRecorder } from "@sciencediscovery/provenance";
import type { PermissionAuthorization, SandboxKind, SandboxPtcBridge } from "@sciencediscovery/schema";

import type { SessionStore } from "../store.js";
import { createWorkspaceExecutionBindings } from "./workspace-bindings.js";

function callBridge(bridge: SandboxPtcBridge, path: string, method: "GET" | "POST" = "GET", body?: string) {
  return new Promise<{ body: string; status: number }>((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        headers: {
          authorization: `Bearer ${bridge.token}`,
          ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}),
        },
        method,
        path,
        ...(bridge.kind === "unix"
          ? { socketPath: bridge.socketPath }
          : { hostname: "127.0.0.1", port: bridge.port }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolvePromise({ body: Buffer.concat(chunks).toString("utf8"), status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", rejectPromise);
    if (body) req.write(body);
    req.end();
  });
}

async function createPtcBindingsFixture(
  t: TestContext,
  options: {
    denyPtc?: boolean;
    enabledSourceIds?: string[];
    remote?: boolean;
    sandbox?: SandboxKind | undefined;
    throwOnExecute?: boolean;
  } = {},
) {
  const root = await mkdtemp(resolve(tmpdir(), "sd-ptc-bind-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = new ExecutionBlocks();
  t.after(() => queue.close());
  const registry = createBuiltinMcpSourceRegistry();
  const privileges: PrivilegeRequest[] = [];
  const shellDispatches: Array<{ ptcBridge?: SandboxPtcBridge }> = [];
  const contexts: Array<Record<string, unknown>> = [];
  const brokerCalls: Array<Record<string, unknown>> = [];
  const runnerClient = {
    executionCapability: async () => (
      options.sandbox === undefined
        ? { ready: true, reason: "ready" }
        : { ready: true, reason: "ready", sandbox: options.sandbox }
    ),
  } as unknown as RunnerClient;
  const broker: Pick<McpGovernanceBroker, "invoke"> = {
    invoke: async (request) => {
      brokerCalls.push(request as unknown as Record<string, unknown>);
      return {
        invocation: {
          adapterVersion: "1",
          attempts: [],
          attribution: "PubMed",
          cache: { hit: false, key: "k", scope: "global-public" },
          finishedAt: new Date().toISOString(),
          id: `inv-${brokerCalls.length}`,
          license: "NLM",
          ...(request.parentToolCallId ? { parentToolCallId: request.parentToolCallId } : {}),
          projectId: request.projectId,
          ...(request.ptcExecutionId ? { ptcExecutionId: request.ptcExecutionId } : {}),
          request: { bytes: 2, hash: "sha256:00", mediaType: "application/json" },
          resultCount: 0,
          sessionId: request.sessionId,
          sourceId: request.sourceId,
          startedAt: new Date().toISOString(),
          status: "succeeded",
          toolCallId: request.toolCallId,
          toolId: request.toolId,
          transport: "mcp",
          turnId: request.turnId,
        },
        result: {
          attribution: "PubMed",
          license: "NLM",
          records: [],
          retrievedAt: new Date().toISOString(),
          sourceId: request.sourceId,
          toolId: request.toolId,
          untrusted: true,
          warnings: [],
        },
      };
    },
  };
  const authorization: PermissionAuthorization = {
    action: "connector",
    createdAt: new Date().toISOString(),
    id: "auth-ptc",
    resource: "ptc",
    scope: "request",
    sessionId: "session",
    source: "user",
    summary: "Allow PTC",
  };
  const store = {
    assertSessionAllowsRunner() {},
    assertSessionWritable() {},
    dataDir: root,
    effectiveRunnerIds: () => (options.remote ? ["local", "ssh-1"] : ["local"]),
    executionBlocks: queue,
    notifications: { markRead() {} },
    npuDeviceSelection: () => [],
    resolveSandboxEgressProxy: () => undefined,
    shellExecutions: {
      start: async (
        _owner: unknown,
        _identity: unknown,
        _runner: unknown,
        recordExecution: (id: string, dispatch: unknown, completionStatus: () => string) => Promise<unknown>,
        context: (id: string) => Record<string, unknown>,
      ) => {
        contexts.push(context("exec-1"));
        await recordExecution("exec-1", async (req: Record<string, unknown>) => req, () => "completed");
        return { id: "exec-1", state: "completed" };
      },
    },
    workspaceIdentity: () => ({ id: "workspace" }),
  } as unknown as SessionStore;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    permission: {
      getEpoch: () => ({
        createdAt: "now",
        environmentRevisionId: "system",
        id: "epoch-1",
        mounts: [{ mode: "read-write", source: "workspace" }],
        networkPolicy: "none",
        reason: "test",
        secretRefs: [],
        sessionId: "session",
      }),
      requirePrivilege: async (req: PrivilegeRequest) => {
        privileges.push(req);
        if (options.denyPtc && req.action === "connector") {
          throw new Error("Permission denied by user");
        }
        return authorization;
      },
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in the Session workspace",
    provenanceRecorder: {
      executeShell: async (input: Record<string, unknown>) => {
        const ptcBridge = input.ptcBridge as SandboxPtcBridge | undefined;
        shellDispatches.push({ ptcBridge });
        if (ptcBridge) {
          const res = await callBridge(ptcBridge, "/v1/tools");
          assert.equal(res.status, 200);
          const callRes = await callBridge(
            ptcBridge,
            "/v1/call",
            "POST",
            JSON.stringify({ arguments: { query: "tp53" }, sourceId: "pubmed", toolId: "search" }),
          );
          assert.equal(callRes.status, 200);
        }
        if (options.throwOnExecute) throw new Error("runner crashed");
        return { exitCode: 0, stderr: "", stdout: "ok" };
      },
    } as unknown as ProvenanceRecorder,
    ptc: {
      broker,
      enabledSourceIds: options.enabledSourceIds ?? ["pubmed", "pdb"],
      projectId: "project-1",
      registry,
    },
    remoteTargets: options.remote
      ? [{
          hostAlias: "SSH 1",
          runnerClient: () => runnerClient,
          runnerId: "ssh-1",
          workspaceKey: "session/main",
        }]
      : [],
    runnerClient,
    sessionId: "session",
    store,
    workspaceRoot: root,
  });
  return { bindings, brokerCalls, contexts, privileges, shellDispatches };
}

test("remote SSH runners and unknown sandbox kinds fail closed with PTC_UNSUPPORTED", async (t) => {
  const remote = await createPtcBindingsFixture(t, { remote: true, sandbox: "bubblewrap" });
  await assert.rejects(
    () => remote.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-ssh", "ssh-1", { ptcSources: ["pubmed"] }),
    /PTC_UNSUPPORTED.*remote SSH/,
  );
  assert.equal(remote.privileges.filter((p) => p.action === "connector").length, 0);

  const unknown = await createPtcBindingsFixture(t, { sandbox: undefined });
  await assert.rejects(
    () => unknown.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-unk", "local", { ptcSources: ["pubmed"] }),
    /PTC_UNSUPPORTED/,
  );
  assert.equal(unknown.privileges.filter((p) => p.action === "connector").length, 0);
});

test("custom MCP or disabled sources fail closed with PTC_TOOL_NOT_ALLOWED before any consent card", async (t) => {
  const f = await createPtcBindingsFixture(t, { enabledSourceIds: ["pubmed"], sandbox: "bubblewrap" });
  await assert.rejects(
    () => f.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-bad", "local", { ptcSources: ["custom-mcp", "pdb"] }),
    /PTC_TOOL_NOT_ALLOWED/,
  );
  assert.equal(f.privileges.filter((p) => p.action === "connector").length, 0);
});

test("bubblewrap local execution pre-authorizes once, mounts unix bridge, suppresses graph mirroring, and cleans up", async (t) => {
  const f = await createPtcBindingsFixture(t, { sandbox: "bubblewrap" });
  await f.bindings.shellExecutions!.start("echo hi", { ptcSources: ["pubmed"] }, undefined, "shell-call-bw", "local");
  const connectorCards = f.privileges.filter((p) => p.action === "connector");
  assert.equal(connectorCards.length, 1);
  const resource = connectorCards[0]!.resource;
  assert.match(resource, /^ptc:[0-9a-f]{24}$/);
  assert.equal(permissionMatcherResource("connector", resource), resource, "distinct PTC tool sets must not collapse onto ptc:read-only");
  assert.match(connectorCards[0]!.summary, /Independent of sandbox networkPolicy/);
  assert.match(connectorCards[0]!.summary, /pubmed:search/);

  assert.equal(f.shellDispatches.length, 1);
  const bridge = f.shellDispatches[0]!.ptcBridge;
  assert.ok(bridge && bridge.kind === "unix");
  assert.equal(f.brokerCalls.length, 1);
  assert.equal(f.brokerCalls[0]!.parentToolCallId, "shell-call-bw");
  assert.equal(f.brokerCalls[0]!.suppressMemoryGraphMirror, true);
  assert.equal(Object.hasOwn(f.contexts[0]!, "ptcBridge"), false, "restart-safe context must strip ptcBridge");
  await assert.rejects(() => access(bridge.socketPath), /ENOENT/, "Unix socket must be removed after execution");
});

for (const sandbox of ["seatbelt", "none"] as const) {
  test(`${sandbox} local execution uses tcp loopback bridge and tears down on failure`, async (t) => {
    const f = await createPtcBindingsFixture(t, { sandbox, throwOnExecute: true });
    await assert.rejects(
      () => f.bindings.executeShell!("echo hi", "ephemeral", undefined, `shell-call-${sandbox}`, "local", { ptcSources: ["pubmed"] }),
      /runner crashed/,
    );
    const bridge = f.shellDispatches[0]!.ptcBridge;
    assert.ok(bridge && bridge.kind === "tcp");
    const card = f.privileges.find((p) => p.action === "connector")!;
    if (sandbox === "none") {
      assert.match(card.summary, /API boundary/);
    }
    await assert.rejects(() => callBridge(bridge, "/v1/tools"), "TCP bridge must be closed in finally");
  });
}

test("denied PTC pre-authorization prevents launch and starts no bridge", async (t) => {
  const f = await createPtcBindingsFixture(t, { denyPtc: true, sandbox: "bubblewrap" });
  await assert.rejects(
    () => f.bindings.executeShell!("echo hi", "ephemeral", undefined, "shell-deny", "local", { ptcSources: ["pubmed"] }),
    /Permission denied/,
  );
  assert.equal(f.shellDispatches.length, 0);
});

test("prepareShellExecutionContext strips ptcBridge from persisted contexts", () => {
  const ctx = prepareShellExecutionContext({
    agentId: "main",
    code: "echo hi",
    executionId: "exec-strip",
    permissionEpoch: {
      createdAt: "now",
      environmentRevisionId: "system",
      id: "epoch",
      mounts: [],
      networkPolicy: "none",
      reason: "test",
      secretRefs: [],
      sessionId: "s",
    },
    ptcBridge: { kind: "tcp", port: 12345, token: "secret-ephemeral" },
    runnerClient: {} as RunnerClient,
    sessionId: "s",
    turnId: "t",
    workspaceRoot: "/tmp",
  });
  assert.equal(Object.hasOwn(ctx, "ptcBridge"), false);
});
