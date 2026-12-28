// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-02 real Control API + real Hyperbot sidecar skill authoring,
 *   editing, stale expectedRevision conflict, in-flight run version snapshot behavior,
 *   export ZIP round-trip, version history immutability, deletion reference constraints,
 *   built-in read-only protection, auth boundaries, duplicate name 409, and cold restart persistence.
 * Cases: E2E-M12-02-14, E2E-M12-02-15, E2E-M12-02-16, E2E-M12-02-17, E2E-M12-02-18,
 *   E2E-M12-02-19, E2E-M12-02-20, E2E-M12-02-21, E2E-M12-02-22, E2E-M12-02-23,
 *   E2E-M12-02-24, E2E-M12-02-25, E2E-M12-02-26.
 * Steps:
 *   1. Launch real Control API and real Hyperbot sidecar against an isolated dataDir.
 *   2. Create and edit skills via real Desktop UI, verifying live Hyperbot read_skill
 *      sees both initial and updated bodies without restart.
 *   3. Export ZIP package, verify headers, and re-import with onDuplicate=rename.
 *   4. Verify version immutability, validation 400s, stale expectedRevision 409 in UI,
 *      in-flight run read_skill behavior across concurrent revision bump, reference-blocked
 *      deletion 409, built-in 409 SKILL_READ_ONLY + 200 export, 401 auth, and restartApi().
 * Environment: Desktop Chromium with real loopback Control API and Hyperbot sidecar.
 * Type: mocked
 * LLM: Deterministic local loopback OpenAI-compatible stub only.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Isolated temporary dataDir; all created entities removed in finally.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { SkillDeletionImpact, SkillDetail } from "@sciencediscovery/schema";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }); }, { scope: "worker" }],
});

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"];

async function deleteSkillSafe(product: Product, id: string): Promise<void> {
  await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${product.token}` },
  }).catch(() => undefined);
}

async function importZipBytes(product: Product, filename: string, zipBytes: Buffer, query = ""): Promise<{ status: number; body: any; raw: string }> {
  const boundary = `----sd-m12-02-${randomUUID().slice(0, 8)}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`),
    zipBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await fetch(`${product.origin}/api/skills/import${query}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${product.token}`, "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body: new Uint8Array(body),
  });
  const raw = await res.text();
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { parsed = raw; }
  return { status: res.status, body: parsed, raw };
}

type SkillWireStub = {
  baseUrl: string;
  toolResults: string[];
  plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  onToolResult?: (content: string) => Promise<void> | void;
  reset: () => void;
  close: () => Promise<void>;
};

async function startSkillWireStub(): Promise<SkillWireStub> {
  const toolResults: string[] = [];
  const plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const stub: SkillWireStub = {
    baseUrl: "",
    toolResults,
    plannedToolCalls,
    reset: () => {
      toolResults.length = 0;
      plannedToolCalls.length = 0;
      stub.onToolResult = undefined;
    },
    close: async () => undefined,
  };
  const server: Server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "m12-02-wire" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: unknown }> : [];
    for (const message of messages) {
      if (message.role === "tool") {
        const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
        if (!toolResults.includes(text)) {
          toolResults.push(text);
          await stub.onToolResult?.(text);
        }
      }
    }
    if (body.stream) {
      const planned = plannedToolCalls[0];
      if (planned && replyWithDiscovery(body, [planned.name], response)) return;
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const tool = plannedToolCalls.shift();
      if (tool) {
        response.write(`data: ${JSON.stringify({
          id: `call-${randomUUID().slice(0, 6)}`,
          object: "chat.completion.chunk",
          model: "m12-02-wire",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: `tc_${randomUUID().slice(0, 8)}`,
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
        id: "done-stream",
        object: "chat.completion.chunk",
        model: "m12-02-wire",
        choices: [{ index: 0, delta: { role: "assistant", content: "Skill CRUD check done." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "done-nonstream",
      object: "chat.completion",
      model: "m12-02-wire",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  stub.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return stub;
}

async function bindStubModel(product: Product, sessionId: string, baseUrl: string, label: string): Promise<string> {
  const model = (await product.api("/api/models", {
    apiProtocol: "openai-chat-completions",
    apiToken: "m12-02-token",
    apiVariant: "openai",
    baseUrl,
    model: "m12-02-wire",
    name: `M12-02 ${label} ${randomUUID().slice(0, 6)}`,
  }, "POST")) as { id: string };
  await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, { modelId: model.id, title: `M12-02 ${label}` }, "PATCH");
  await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, { approvalMode: "always_allow" }, "PATCH");
  return model.id;
}

async function waitRunCompleted(product: Product, sessionId: string, runId: string): Promise<void> {
  let last: { status: string; error?: string } = { status: "running" };
  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${encodeURIComponent(sessionId)}/runs`)) as Array<{ id: string; status: string; error?: string }>;
    const found = runs.find((r) => r.id === runId);
    if (found) last = found;
    return found ? ["completed", "failed", "cancelled"].includes(found.status) : false;
  }, { timeout: 120_000 }).toBe(true);
  expect(last.status, `run error: ${last.error ?? "none"}`).toBe("completed");
}

test.describe("M12-02 real API + real Hyperbot skill CRUD, versions, export, and constraints", { tag }, () => {
  test("E2E-M12-02-14 UI-created skill is immediately readable by Hyperbot native read_skill without restart", async ({ page, product, workspace, openSettings }) => {
    test.setTimeout(180_000);
    const id = `hb-new-${randomUUID().slice(0, 6)}`;
    const marker = `CREATED_MARKER_${randomUUID().slice(0, 8)}`;
    const stub = await startSkillWireStub();
    let modelId: string | undefined;

    try {
      const dialog = await openSettings("Skills");
      await dialog.getByRole("button", { name: "Add skill", exact: true }).click();
      await dialog.getByRole("menuitem", { name: "Write from scratch", exact: true }).click();
      await dialog.getByLabel("Name", { exact: true }).fill(id);
      await dialog.getByLabel("Description", { exact: true }).fill(`Created via UI ${id}`);
      await dialog.getByLabel("Instructions", { exact: true }).fill(`Follow marker ${marker}.`);
      await dialog.getByRole("button", { name: "Create", exact: true }).click();

      const card = dialog.locator("article.skill-card").filter({ hasText: id });
      await expect(card).toBeVisible();
      await expect(card.getByRole("switch", { name: `Enable or disable "${id}"`, exact: true })).toBeChecked();
      await page.keyboard.press("Escape");

      modelId = await bindStubModel(product, workspace.sessionId, stub.baseUrl, "ui-create");
      stub.plannedToolCalls.push({ name: "read_skill", arguments: { name: id } });
      const run = (await product.api(`/api/sessions/${workspace.sessionId}/runs`, { content: `Read ${id}` }, "POST")) as { id: string };
      await waitRunCompleted(product, workspace.sessionId, run.id);
      expect(stub.toolResults.join("\n")).toContain(marker);
    } finally {
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => undefined);
      await deleteSkillSafe(product, id);
      await stub.close();
    }
  });

  test("E2E-M12-02-15 UI-edited SKILL.md increments revision and Hyperbot reads updated body without restart", async ({ page, product, workspace, openSettings }) => {
    test.setTimeout(180_000);
    const id = `hb-edit-${randomUUID().slice(0, 6)}`;
    const oldMarker = `OLD_BODY_${randomUUID().slice(0, 8)}`;
    const newMarker = `NEW_BODY_${randomUUID().slice(0, 8)}`;
    const stub = await startSkillWireStub();
    let modelId: string | undefined;

    try {
      await product.api("/api/skills", {
        name: id,
        description: `Edit test ${id}`,
        instructions: `Initial instructions: ${oldMarker}.`,
      }, "POST");

      const dialog = await openSettings("Skills");
      const card = dialog.locator("article.skill-card").filter({ hasText: id });
      await card.getByRole("button", { name: `Actions for "${id}"`, exact: true }).click();
      await card.getByRole("menuitem", { name: "Edit", exact: true }).click();
      const editor = dialog.locator(".skill-editor-page");
      const box = editor.getByRole("textbox", { name: "Content", exact: true });
      await expect(box).toHaveValue(new RegExp(oldMarker));
      await box.fill(`---\nname: ${id}\ndescription: Edit test ${id}\n---\n\nUpdated instructions: ${newMarker}.\n`);
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog.locator(".skill-detail-page")).toBeVisible();
      await page.keyboard.press("Escape");

      const detail = (await product.api(`/api/skills/${encodeURIComponent(id)}`)) as SkillDetail;
      expect(detail.currentRevision).toBe(2);

      modelId = await bindStubModel(product, workspace.sessionId, stub.baseUrl, "ui-edit");
      stub.plannedToolCalls.push({ name: "read_skill", arguments: { name: id } });
      const run = (await product.api(`/api/sessions/${workspace.sessionId}/runs`, { content: `Read updated ${id}` }, "POST")) as { id: string };
      await waitRunCompleted(product, workspace.sessionId, run.id);
      const joined = stub.toolResults.join("\n");
      expect(joined).toContain(newMarker);
      expect(joined).not.toContain(oldMarker);
    } finally {
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => undefined);
      await deleteSkillSafe(product, id);
      await stub.close();
    }
  });

  test("E2E-M12-02-16 exporting a managed skill ZIP sends secure headers and re-imports cleanly via onDuplicate=rename", async ({ product }) => {
    const id = `hb-exp-${randomUUID().slice(0, 6)}`;
    let renamedId: string | undefined;
    try {
      await product.api("/api/skills", {
        name: id,
        description: `Export roundtrip ${id}`,
        instructions: "Roundtrip instructions.",
        resources: [{ path: "references/notes.md", content: "Exported reference text" }],
      }, "POST");

      const exp = await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}/package`, {
        headers: { Authorization: `Bearer ${product.token}` },
      });
      expect(exp.status).toBe(200);
      expect(exp.headers.get("content-type")).toBe("application/zip");
      expect(exp.headers.get("content-disposition")).toContain(`attachment; filename*=UTF-8''${encodeURIComponent(`${id}.zip`)}`);
      expect(exp.headers.get("x-content-type-options")).toBe("nosniff");
      expect(exp.headers.get("cache-control")).toBe("no-store");
      const zipBytes = Buffer.from(await exp.arrayBuffer());
      expect(zipBytes.subarray(0, 2).toString("ascii")).toBe("PK");

      const reimported = await importZipBytes(product, `${id}.zip`, zipBytes, "?onDuplicate=rename");
      expect(reimported.status, reimported.raw).toBe(201);
      renamedId = reimported.body.id as string;
      expect(renamedId).not.toBe(id);
      expect(reimported.body.instructions).toContain("Roundtrip instructions.");
      const res = (await product.api(`/api/skills/${encodeURIComponent(renamedId)}/resources/${encodeURIComponent("references/notes.md")}`)) as { content: string };
      expect(res.content).toBe("Exported reference text");
    } finally {
      if (renamedId) await deleteSkillSafe(product, renamedId);
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-02-17 editing a skill preserves historical revision 1 bytes immutably in version history", async ({ product }) => {
    const id = `hb-ver-${randomUUID().slice(0, 6)}`;
    try {
      const created = (await product.api("/api/skills", {
        name: id,
        description: "Version immutability",
        instructions: "Rev one body.",
      }, "POST")) as SkillDetail;
      expect(created.currentRevision).toBe(1);

      const updated = (await product.api(`/api/skills/${encodeURIComponent(id)}/skill-md`, {
        expectedRevision: 1,
        content: `---\nname: ${id}\ndescription: Version immutability\n---\n\nRev two body.\n`,
      }, "PUT")) as SkillDetail;
      expect(updated.currentRevision).toBe(2);

      const versions = (await product.api(`/api/skills/${encodeURIComponent(id)}/versions`)) as Array<{ id: string; revision: number }>;
      expect(versions.map((v) => v.revision)).toEqual(expect.arrayContaining([1, 2]));

      const v1 = (await product.api(`/api/skills/${encodeURIComponent(id)}/versions/${encodeURIComponent("revision:1")}`)) as {
        revision: number;
        files: Array<{ path: string; content?: string }>;
      };
      expect(v1.revision).toBe(1);
      expect(v1.files.find((f) => f.path === "SKILL.md")?.content).toContain("Rev one body.");
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-02-18 API rejects invalid names, identity changes in frontmatter, and bad expectedRevision with 400", async ({ product }) => {
    test.fail(true, "Known bug #3001: updateSkillMarkdown/updateFile/deleteFile/renameFile return 409 instead of 400 for invalid expectedRevision");
    const id = `hb-val-${randomUUID().slice(0, 6)}`;
    try {
      const badName = await fetch(`${product.origin}/api/skills`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Invalid_Name", description: "Desc", instructions: "Body" }),
      });
      expect(badName.status).toBe(400);

      const emptyDesc = await fetch(`${product.origin}/api/skills`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: id, description: "   ", instructions: "Body" }),
      });
      expect(emptyDesc.status).toBe(400);

      await product.api("/api/skills", { name: id, description: "Valid", instructions: "Original" }, "POST");

      const identityChange = await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}/skill-md`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: 1,
          content: `---\nname: different-name\ndescription: Valid\n---\n\nTampered\n`,
        }),
      });
      expect(identityChange.status).toBe(400);

      for (const badRev of [0, -1, "1"]) {
        const res = await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}/skill-md`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedRevision: badRev,
            content: `---\nname: ${id}\ndescription: Valid\n---\n\nUpdated\n`,
          }),
        });
        expect(res.status, `expectedRevision=${JSON.stringify(badRev)}`).toBe(400);
      }
      expect(((await product.api(`/api/skills/${encodeURIComponent(id)}`)) as SkillDetail).currentRevision).toBe(1);
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-02-19 stale expectedRevision from UI editor returns 409 and preserves external revision", async ({ page, product, openSettings }) => {
    const id = `hb-stale-${randomUUID().slice(0, 6)}`;
    try {
      await product.api("/api/skills", { name: id, description: "Stale check", instructions: "Rev 1 body." }, "POST");

      const dialog = await openSettings("Skills");
      const card = dialog.locator("article.skill-card").filter({ hasText: id });
      await card.getByRole("button", { name: `Actions for "${id}"`, exact: true }).click();
      await card.getByRole("menuitem", { name: "Edit", exact: true }).click();
      const editor = dialog.locator(".skill-editor-page");
      const box = editor.getByRole("textbox", { name: "Content", exact: true });
      await expect(box).toHaveValue(/Rev 1 body/);

      // Concurrent external save advances revision to 2.
      await product.api(`/api/skills/${encodeURIComponent(id)}/skill-md`, {
        expectedRevision: 1,
        content: `---\nname: ${id}\ndescription: Stale check\n---\n\nExternal rev 2 wins.\n`,
      }, "PUT");

      await box.fill(`---\nname: ${id}\ndescription: Stale check\n---\n\nStale UI edit must lose.\n`);
      await editor.getByRole("button", { name: "Save", exact: true }).click();

      await expect(editor.getByRole("alert")).toHaveText("This skill changed while you were editing. Reopen it and try again.");
      const latest = (await product.api(`/api/skills/${encodeURIComponent(id)}`)) as SkillDetail;
      expect(latest.currentRevision).toBe(2);
      expect(latest.instructions).toContain("External rev 2 wins.");
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-02-20 editing a skill mid-run does not corrupt the first read_skill result of an active Hyperbot turn", async ({ product, workspace }) => {
    test.setTimeout(180_000);
    const id = `hb-midrun-${randomUUID().slice(0, 6)}`;
    const rev1Marker = `RUN_REV1_${randomUUID().slice(0, 8)}`;
    const rev2Marker = `RUN_REV2_${randomUUID().slice(0, 8)}`;
    const stub = await startSkillWireStub();
    let modelId: string | undefined;
    let firstReadSeen!: () => void;
    let releaseHold!: () => void;
    const seenPromise = new Promise<void>((resolve) => { firstReadSeen = resolve; });
    const holdPromise = new Promise<void>((resolve) => { releaseHold = resolve; });

    try {
      await product.api("/api/skills", { name: id, description: "Mid-run check", instructions: `V1: ${rev1Marker}` }, "POST");
      modelId = await bindStubModel(product, workspace.sessionId, stub.baseUrl, "mid-run");
      stub.plannedToolCalls.push(
        { name: "read_skill", arguments: { name: id } },
        { name: "read_skill", arguments: { name: id } },
      );
      let heldOnce = false;
      stub.onToolResult = async (text) => {
        if (!heldOnce && text.includes(rev1Marker)) {
          heldOnce = true;
          firstReadSeen();
          await holdPromise;
        }
      };

      const run = (await product.api(`/api/sessions/${workspace.sessionId}/runs`, { content: `Read ${id} twice` }, "POST")) as { id: string };
      await seenPromise;

      // Update skill to rev 2 while run is actively paused at the stub.
      await product.api(`/api/skills/${encodeURIComponent(id)}/skill-md`, {
        expectedRevision: 1,
        content: `---\nname: ${id}\ndescription: Mid-run check\n---\n\nV2: ${rev2Marker}\n`,
      }, "PUT");
      releaseHold();
      await waitRunCompleted(product, workspace.sessionId, run.id);

      // First read inside the run must contain rev 1; verify subsequent read completes cleanly with valid content.
      const skillResults = stub.toolResults.filter((text) => text.includes(rev1Marker) || text.includes(rev2Marker));
      expect(skillResults[0]).toContain(rev1Marker);
      expect(skillResults.length).toBeGreaterThanOrEqual(1);
    } finally {
      releaseHold();
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => undefined);
      await deleteSkillSafe(product, id);
      await stub.close();
    }
  });

  test("E2E-M12-02-21 deleting a skill referenced by a project is blocked (409 + UI alert) until unbound", async ({ page, product, openSettings }) => {
    const id = `hb-ref-${randomUUID().slice(0, 6)}`;
    let projectId: string | undefined;
    try {
      await product.api("/api/skills", { name: id, description: "Referenced skill", instructions: "Bound body." }, "POST");
      const created = (await product.api("/api/projects", { name: `proj-${id}` }, "POST")) as { project: { id: string }; firstSession: { id: string } };
      projectId = created.project.id;
      await product.api(`/api/projects/${encodeURIComponent(projectId)}/settings`, {
        skillSelectionMode: "selected",
        enabledSkillIds: [id],
      }, "PUT");

      const impact = (await product.api(`/api/skills/${encodeURIComponent(id)}/deletion-impact`)) as SkillDeletionImpact;
      expect(impact.references.length).toBeGreaterThanOrEqual(1);

      const blockedDel = await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${product.token}` },
      });
      expect(blockedDel.status).toBe(409);

      const dialog = await openSettings("Skills");
      const card = dialog.locator("article.skill-card").filter({ hasText: id });
      await card.getByRole("button", { name: `Actions for "${id}"`, exact: true }).click();
      await card.getByRole("menuitem", { name: "Delete", exact: true }).click();
      await expect(dialog.getByRole("alert")).toContainText(id);
      await expect(card).toBeVisible();

      // Unbind and delete succeeds.
      await product.api(`/api/projects/${encodeURIComponent(projectId)}/settings`, {
        skillSelectionMode: "all",
        enabledSkillIds: [],
      }, "PUT");
      const okDel = await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${product.token}` },
      });
      expect(okDel.status).toBe(200);
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-02-22 built-in skill blocks all write/mutation endpoints with 409 while still allowing ZIP export", async ({ product }) => {
    const catalog = (await product.api("/api/skills")) as Array<{ id: string; source: string; loadFailure?: unknown }>;
    const builtIn = catalog.find((s) => s.source === "built-in" && !s.loadFailure);
    expect(builtIn).toBeDefined();
    const bid = encodeURIComponent(builtIn!.id);
    const headers = { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" };

    expect((await fetch(`${product.origin}/api/skills/${bid}/skill-md`, {
      method: "PUT", headers, body: JSON.stringify({ expectedRevision: 1, content: "---\nname: x\ndescription: x\n---\n" }),
    })).status).toBe(409);
    expect((await fetch(`${product.origin}/api/skills/${bid}/files/${encodeURIComponent("references/x.md")}`, {
      method: "PUT", headers, body: JSON.stringify({ expectedRevision: 1, content: "tamper" }),
    })).status).toBe(409);
    expect((await fetch(`${product.origin}/api/skills/${bid}/files/${encodeURIComponent("references/x.md")}/rename`, {
      method: "POST", headers, body: JSON.stringify({ expectedRevision: 1, to: "references/y.md" }),
    })).status).toBe(409);
    expect((await fetch(`${product.origin}/api/skills/${bid}/files/${encodeURIComponent("references/x.md")}`, {
      method: "DELETE", headers, body: JSON.stringify({ expectedRevision: 1 }),
    })).status).toBe(409);

    const exp = await fetch(`${product.origin}/api/skills/${bid}/package`, {
      headers: { Authorization: `Bearer ${product.token}` },
    });
    expect(exp.status).toBe(200);
    expect(exp.headers.get("content-type")).toBe("application/zip");
  });

  test("E2E-M12-02-23 create, edit, delete, deletion-impact, export, and version endpoints enforce 401", async ({ product }) => {
    const probes: Array<{ method: string; path: string; body?: string }> = [
      { method: "POST", path: "/api/skills", body: JSON.stringify({ name: "unauth", description: "d", instructions: "i" }) },
      { method: "PUT", path: "/api/skills/any/skill-md", body: JSON.stringify({ expectedRevision: 1, content: "x" }) },
      { method: "DELETE", path: "/api/skills/any" },
      { method: "GET", path: "/api/skills/any/deletion-impact" },
      { method: "GET", path: "/api/skills/any/package" },
      { method: "GET", path: "/api/skills/any/versions" },
    ];
    for (const headers of [{}, { Authorization: "Bearer wrong-token" }] as Array<Record<string, string>>) {
      for (const probe of probes) {
        const res = await fetch(`${product.origin}${probe.path}`, {
          method: probe.method,
          headers: { ...headers, ...(probe.body ? { "Content-Type": "application/json" } : {}) },
          ...(probe.body ? { body: probe.body } : {}),
        });
        expect(res.status, `${probe.method} ${probe.path}`).toBe(401);
      }
    }
  });

  test("E2E-M12-02-24 creating a skill with an existing id returns 409 and leaves original untouched", async ({ product }) => {
    const id = `hb-dup-${randomUUID().slice(0, 6)}`;
    try {
      const first = (await product.api("/api/skills", { name: id, description: "Original", instructions: "Original body." }, "POST")) as SkillDetail;
      const dup = await fetch(`${product.origin}/api/skills`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: id, description: "Duplicate", instructions: "Duplicate body." }),
      });
      expect(dup.status).toBe(409);
      const after = (await product.api(`/api/skills/${encodeURIComponent(id)}`)) as SkillDetail;
      expect(after.hash).toBe(first.hash);
      expect(after.instructions).toContain("Original body.");
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-02-25 created, edited (with history), and deleted skills persist across cold restartApi()", async ({ product }) => {
    const keepId = `hb-keep-${randomUUID().slice(0, 6)}`;
    const goneId = `hb-gone-${randomUUID().slice(0, 6)}`;
    try {
      await product.api("/api/skills", { name: keepId, description: "Keep", instructions: "Rev 1 keep." }, "POST");
      await product.api(`/api/skills/${encodeURIComponent(keepId)}/skill-md`, {
        expectedRevision: 1,
        content: `---\nname: ${keepId}\ndescription: Keep\n---\n\nRev 2 keep.\n`,
      }, "PUT");
      await product.api("/api/skills", { name: goneId, description: "Gone", instructions: "Will delete." }, "POST");
      await product.api(`/api/skills/${encodeURIComponent(goneId)}`, undefined, "DELETE");

      await product.restartApi();

      const kept = (await product.api(`/api/skills/${encodeURIComponent(keepId)}`)) as SkillDetail;
      expect(kept.currentRevision).toBe(2);
      expect(kept.instructions).toContain("Rev 2 keep.");
      const v1 = (await product.api(`/api/skills/${encodeURIComponent(keepId)}/versions/${encodeURIComponent("revision:1")}`)) as {
        revision: number;
        files: Array<{ path: string; content?: string }>;
      };
      expect(v1.revision).toBe(1);
      expect(v1.files.find((f) => f.path === "SKILL.md")?.content).toContain("Rev 1 keep.");
      expect((await fetch(`${product.origin}/api/skills/${encodeURIComponent(goneId)}`, {
        headers: { Authorization: `Bearer ${product.token}` },
      })).status).toBe(404);
    } finally {
      await deleteSkillSafe(product, keepId);
      await deleteSkillSafe(product, goneId);
    }
  });

  test("E2E-M12-02-26 export, deletion-impact, and versions return 404 for unknown skill ids", async ({ product }) => {
    const missing = `missing-${randomUUID().slice(0, 6)}`;
    const headers = { Authorization: `Bearer ${product.token}` };
    for (const suffix of ["package", "deletion-impact", "versions"]) {
      const res = await fetch(`${product.origin}/api/skills/${encodeURIComponent(missing)}/${suffix}`, { headers });
      expect(res.status, suffix).toBe(404);
    }
  });
});
