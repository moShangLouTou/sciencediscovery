// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-01 real Control API + real Hyperbot sidecar skill catalog,
 *   hot-reloading search_skills/read_skill without restart, >2048B frontmatter and
 *   missing-description unswitchable packages, skills-state.json corruption recovery,
 *   concurrent switch serialization, auth/path-traversal/read-only boundaries, deletion
 *   state cleanup, and cold API restart persistence.
 * Cases: E2E-M12-01-15, E2E-M12-01-16, E2E-M12-01-17, E2E-M12-01-18, E2E-M12-01-19,
 *   E2E-M12-01-20, E2E-M12-01-21, E2E-M12-01-22, E2E-M12-01-23, E2E-M12-01-24,
 *   E2E-M12-01-25, E2E-M12-01-26, E2E-M12-01-27, E2E-M12-01-28.
 * Steps:
 *   1. Launch real Control API and real Hyperbot sidecar against an isolated dataDir.
 *   2. Create managed skills and drive a deterministic loopback OpenAI wire stub so
 *      Hyperbot calls native search_skills and read_skill before/after UI toggles with
 *      zero Hyperbot restart.
 *   3. Upload >2048B frontmatter ZIP and seed missing-description managed package to
 *      confirm Hyperbot omits them and UI hides their toggle switches.
 *   4. Corrupt skills-state.json (invalid JSON, wrong version, bad element type),
 *      verify graceful fallback and atomic repair on next write.
 *   5. Verify concurrent PUT serialization, 401 auth, path traversal refusal, built-in
 *      409 SKILL_READ_ONLY, delete switch cleanup, and cold restartApi() persistence.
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
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { JiuwenSwarmSkill, SkillDetail } from "@sciencediscovery/schema";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { expect, test as base, type Product } from "./system-fixture.js";

const test = base.extend({
  productEnvironment: [async ({}, use) => { await use({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }); }, { scope: "worker" }],
});

const tag = ["@isolation:global", "@category:st", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"];

// Minimal CRC-32 for building deterministic ZIP skill archives in-process.
const CRC_TABLE = new Uint32Array(256).map((_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
  }
  return value >>> 0;
});

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries: Array<{ name: string; data: string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const raw = Buffer.from(entry.data, "utf8");
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, raw);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(raw.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += local.length + nameBytes.length + raw.length;
  }
  const cdSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

async function uploadSkillZip(product: Product, filename: string, zipBytes: Buffer): Promise<{ status: number; body: any; raw: string }> {
  const boundary = `----sd-m12-01-${randomUUID().slice(0, 8)}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`),
    zipBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await fetch(`${product.origin}/api/skills/import`, {
    method: "POST",
    headers: { Authorization: `Bearer ${product.token}`, "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body: new Uint8Array(body),
  });
  const raw = await res.text();
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { parsed = raw; }
  return { status: res.status, body: parsed, raw };
}

async function deleteSkillSafe(product: Product, id: string): Promise<void> {
  await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${product.token}` },
  }).catch(() => undefined);
}

type BackendSkillsResponse = { backend: string; skills: JiuwenSwarmSkill[] };

async function listBackendSkills(product: Product): Promise<BackendSkillsResponse> {
  return (await product.api("/api/jiuwenswarm/skills")) as BackendSkillsResponse;
}

function skillsStatePath(product: Product): string {
  return join(product.data, "hyperbot", "skills-state.json");
}

async function writeSkillsState(product: Product, content: string): Promise<void> {
  const path = skillsStatePath(product);
  await mkdir(join(product.data, "hyperbot"), { recursive: true });
  await writeFile(path, content, { mode: 0o600 });
}

type SkillWireStub = {
  baseUrl: string;
  toolResults: string[];
  plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  reset: () => void;
  close: () => Promise<void>;
};

async function startSkillWireStub(): Promise<SkillWireStub> {
  const toolResults: string[] = [];
  const plannedToolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "m12-01-wire" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: unknown }> : [];
    for (const message of messages) {
      if (message.role === "tool") {
        toolResults.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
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
          model: "m12-01-wire",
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
        model: "m12-01-wire",
        choices: [{ index: 0, delta: { role: "assistant", content: "Skill catalog check done." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "done-nonstream",
      object: "chat.completion",
      model: "m12-01-wire",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    toolResults,
    plannedToolCalls,
    reset: () => {
      toolResults.length = 0;
      plannedToolCalls.length = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function runHyperbotTurn(product: Product, sessionId: string, content: string): Promise<void> {
  const created = (await product.api(`/api/sessions/${encodeURIComponent(sessionId)}/runs`, { content }, "POST")) as { id: string };
  let terminal: { status: string; error?: string } = { status: "running" };
  await expect.poll(async () => {
    const runs = (await product.api(`/api/sessions/${encodeURIComponent(sessionId)}/runs`)) as Array<{ id: string; status: string; error?: string }>;
    const found = runs.find((run) => run.id === created.id);
    if (found) terminal = found;
    return found ? ["completed", "failed", "cancelled"].includes(found.status) : false;
  }, { timeout: 120_000 }).toBe(true);
  expect(terminal.status, `run error: ${terminal.error ?? "none"}`).toBe("completed");
}

async function bindStubModel(product: Product, sessionId: string, baseUrl: string, label: string): Promise<string> {
  const model = (await product.api("/api/models", {
    apiProtocol: "openai-chat-completions",
    apiToken: "m12-01-token",
    apiVariant: "openai",
    baseUrl,
    model: "m12-01-wire",
    name: `M12-01 ${label} ${randomUUID().slice(0, 6)}`,
  }, "POST")) as { id: string };
  await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, { modelId: model.id, title: `M12-01 ${label}` }, "PATCH");
  await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, { approvalMode: "always_allow" }, "PATCH");
  return model.id;
}

test.describe("M12-01 real API + real Hyperbot skill catalog", { tag }, () => {
  test("E2E-M12-01-15 newly created managed skill is discoverable via Hyperbot native search_skills and read_skill without restart", async ({ page, product, workspace, openSettings }) => {
    test.setTimeout(180_000);
    const id = `hb-live-${randomUUID().slice(0, 6)}`;
    const marker = `LIVE_MARKER_${randomUUID().slice(0, 8)}`;
    const refMarker = `REF_MARKER_${randomUUID().slice(0, 8)}`;
    const stub = await startSkillWireStub();
    let modelId: string | undefined;

    try {
      const zip = buildStoredZip([
        {
          name: `${id}/SKILL.md`,
          data: `---\nname: ${id}\ndescription: Live hot-load skill check ${id}\n---\n\nFollow this marker: ${marker}\n`,
        },
        {
          name: `${id}/references/guide.md`,
          data: `# Live Reference\n\nReference marker: ${refMarker}\n`,
        },
      ]);
      const uploaded = await uploadSkillZip(product, `${id}.zip`, zip);
      expect(uploaded.status, uploaded.raw).toBe(201);

      const backend = await listBackendSkills(product);
      expect(backend.backend).toBe("hyperbot");
      expect(backend.skills.find((s) => s.skillId === id)).toMatchObject({ name: id, enabled: true, source: "sciencediscovery" });

      const dialog = await openSettings("Skills");
      const card = dialog.locator("article.skill-card").filter({ hasText: id });
      await expect(card).toBeVisible();
      await expect(card.getByRole("switch", { name: `Enable or disable "${id}"`, exact: true })).toBeChecked();
      await page.keyboard.press("Escape");

      modelId = await bindStubModel(product, workspace.sessionId, stub.baseUrl, "live-read");
      stub.plannedToolCalls.push(
        { name: "search_skills", arguments: { query: id } },
        { name: "read_skill", arguments: { name: id } },
        { name: "read_skill", arguments: { name: id, path: "references/guide.md" } },
      );
      await runHyperbotTurn(product, workspace.sessionId, `Discover and read ${id}`);

      expect(stub.toolResults.some((r) => r.includes(id))).toBe(true);
      expect(stub.toolResults.some((r) => r.includes(marker))).toBe(true);
      expect(stub.toolResults.some((r) => r.includes(refMarker))).toBe(true);
    } finally {
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => undefined);
      await deleteSkillSafe(product, id);
      await stub.close();
    }
  });

  test("E2E-M12-01-16 UI toggle OFF and ON updates skills-state.json (0600) and takes effect in Hyperbot without restart", async ({ page, product, workspace, openSettings }) => {
    test.setTimeout(180_000);
    const id = `hb-tog-${randomUUID().slice(0, 6)}`;
    const marker = `TOGGLE_MARKER_${randomUUID().slice(0, 8)}`;
    const stub = await startSkillWireStub();
    let modelId: string | undefined;

    try {
      await product.api("/api/skills", {
        name: id,
        description: `Hot toggle skill ${id}`,
        instructions: `Secret instructions: ${marker}`,
      }, "POST");

      modelId = await bindStubModel(product, workspace.sessionId, stub.baseUrl, "hot-toggle");

      // Turn OFF via real UI switch.
      const dialog = await openSettings("Skills");
      const toggle = dialog.getByRole("switch", { name: `Enable or disable "${id}"`, exact: true });
      await expect(toggle).toBeChecked();
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      await page.keyboard.press("Escape");

      const stateRaw = await readFile(skillsStatePath(product), "utf8");
      const stateJson = JSON.parse(stateRaw) as { version: number; disabled: string[] };
      expect(stateJson.version).toBe(1);
      expect(stateJson.disabled).toContain(id);
      const fileStat = await stat(skillsStatePath(product));
      expect(fileStat.mode & 0o777).toBe(0o600);

      // Without restarting Hyperbot, search_skills omits it and read_skill refuses without leaking marker.
      stub.reset();
      stub.plannedToolCalls.push(
        { name: "search_skills", arguments: { query: id } },
        { name: "read_skill", arguments: { name: id } },
      );
      await runHyperbotTurn(product, workspace.sessionId, "Attempt to read disabled skill");
      const joinedOff = stub.toolResults.join("\n");
      expect(joinedOff).not.toContain(marker);
      expect(joinedOff).toMatch(/not found|unavailable|unknown|disabled|error/iu);

      // Turn ON via real UI switch.
      const dialogOn = await openSettings("Skills");
      const toggleOn = dialogOn.getByRole("switch", { name: `Enable or disable "${id}"`, exact: true });
      await expect(toggleOn).not.toBeChecked();
      await toggleOn.click();
      await expect(toggleOn).toBeChecked();
      await page.keyboard.press("Escape");

      stub.reset();
      stub.plannedToolCalls.push({ name: "read_skill", arguments: { name: id } });
      await runHyperbotTurn(product, workspace.sessionId, "Read re-enabled skill");
      expect(stub.toolResults.join("\n")).toContain(marker);
    } finally {
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => undefined);
      await deleteSkillSafe(product, id);
      await stub.close();
    }
  });

  test("E2E-M12-01-17 managed skill with >2048B frontmatter imports into catalog but shows no toggle in Hyperbot UI", async ({ page, product, openSettings }) => {
    const id = `hb-fm-${randomUUID().slice(0, 6)}`;
    const longMetadata = "m".repeat(2_200);
    const zip = buildStoredZip([
      {
        name: `${id}/SKILL.md`,
        data: `---\nname: ${id}\ndescription: Valid short description\nmetadata:\n  padding: "${longMetadata}"\n---\n\nBody text.\n`,
      },
    ]);

    try {
      const uploaded = await uploadSkillZip(product, `${id}.zip`, zip);
      expect(uploaded.status, uploaded.raw).toBe(201);

      const backend = await listBackendSkills(product);
      expect(backend.skills.some((s) => s.skillId === id)).toBe(false);

      const putRes = await fetch(`${product.origin}/api/jiuwenswarm/skills-by-id/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      expect(putRes.status).toBe(404);

      const dialog = await openSettings("Skills");
      const card = dialog.locator("article.skill-card").filter({ hasText: id });
      await expect(card).toBeVisible();
      await expect(card.getByRole("switch")).toHaveCount(0);
      await expect(card.locator(".row-note")).toHaveText("The Hyperbot backend does not load this skill.");

      await card.locator("button.settings-card-main").click();
      await expect(dialog.locator(".skill-detail-page").getByRole("switch")).toHaveCount(0);
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-01-18 managed skill missing description on disk is skipped by Hyperbot and cannot be toggled", async ({ page, product, openSettings }) => {
    const id = `hb-nodesc-${randomUUID().slice(0, 6)}`;
    const catalogPath = join(product.data, "skills", "catalog.json");
    const skillDir = join(product.data, "skills", id);
    let originalCatalog: string | undefined;

    try {
      originalCatalog = await readFile(catalogPath, "utf8").catch(() => undefined);
      const parsed = originalCatalog ? (JSON.parse(originalCatalog) as { schemaVersion: number; managed: Record<string, { currentRevision: number }> }) : { schemaVersion: 1, managed: {} };
      const packageDir = join(skillDir, "revisions", "1", "package");
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, "SKILL.md"), `---\nname: ${id}\n---\n\nMissing description body.\n`);
      parsed.managed[id] = { currentRevision: 1 };
      await writeFile(catalogPath, JSON.stringify(parsed, null, 2));

      await product.restartApi();

      const backend = await listBackendSkills(product);
      expect(backend.skills.some((s) => s.skillId === id)).toBe(false);

      const putRes = await fetch(`${product.origin}/api/jiuwenswarm/skills-by-id/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      expect(putRes.status).toBe(404);

      const catalogList = (await product.api("/api/skills")) as Array<{ id: string; loadFailure?: unknown }>;
      const entry = catalogList.find((item) => item.id === id);
      expect(entry, "legacy managed skill without description should load into catalog").toBeDefined();
      expect(entry!.loadFailure).toBeUndefined();
      const dialog = await openSettings("Skills");
      const card = dialog.locator("article.skill-card").filter({ hasText: id });
      await expect(card).toBeVisible();
      await expect(card.getByRole("switch")).toHaveCount(0);
      await expect(card.locator(".row-note")).toHaveText("The Hyperbot backend does not load this skill.");
    } finally {
      if (originalCatalog !== undefined) {
        await writeFile(catalogPath, originalCatalog).catch(() => undefined);
      } else {
        await rm(catalogPath, { force: true }).catch(() => undefined);
      }
      await rm(skillDir, { recursive: true, force: true }).catch(() => undefined);
      await product.restartApi();
    }
  });

  test("E2E-M12-01-19 switch and resource routes enforce 404/400 on missing ids, invalid bodies, and SKILL.md resource reads", async ({ product }) => {
    const missingId = `no-such-${randomUUID().slice(0, 6)}`;
    const authHeaders = { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" };

    expect((await fetch(`${product.origin}/api/skills/${missingId}`, { headers: authHeaders })).status).toBe(404);
    expect((await fetch(`${product.origin}/api/jiuwenswarm/skills-by-id/${missingId}`, {
      method: "PUT", headers: authHeaders, body: JSON.stringify({ enabled: false }),
    })).status).toBe(404);
    expect((await fetch(`${product.origin}/api/jiuwenswarm/skills/${missingId}`, {
      method: "PUT", headers: authHeaders, body: JSON.stringify({ enabled: false }),
    })).status).toBe(404);

    // Invalid enabled types and malformed batch targets return 400.
    expect((await fetch(`${product.origin}/api/jiuwenswarm/skills/${missingId}`, {
      method: "PUT", headers: authHeaders, body: JSON.stringify({ enabled: "yes" }),
    })).status).toBe(400);
    expect((await fetch(`${product.origin}/api/jiuwenswarm/skills-batch`, {
      method: "PUT", headers: authHeaders, body: JSON.stringify({ enabled: true, targets: "bad" }),
    })).status).toBe(400);
    expect((await fetch(`${product.origin}/api/jiuwenswarm/skills-batch`, {
      method: "PUT", headers: authHeaders, body: JSON.stringify({ enabled: true, targets: [{}] }),
    })).status).toBe(400);

    // Direct resource read of SKILL.md returns 400.
    const catalog = (await product.api("/api/skills")) as Array<{ id: string }>;
    expect(catalog.length).toBeGreaterThan(0);
    const skillMdRes = await fetch(`${product.origin}/api/skills/${encodeURIComponent(catalog[0]!.id)}/resources/SKILL.md`, {
      headers: { Authorization: `Bearer ${product.token}` },
    });
    expect(skillMdRes.status).toBe(400);
  });

  test("E2E-M12-01-20 nested UTF-8 resource reads via URL-encoded path return exact content and 404 when absent", async ({ product }) => {
    const id = `hb-res-${randomUUID().slice(0, 6)}`;
    const content = "中文资源内容\nLine 2\n";
    try {
      await uploadSkillZip(product, `${id}.zip`, buildStoredZip([
        { name: `${id}/SKILL.md`, data: `---\nname: ${id}\ndescription: Resource read test\n---\n\nBody.\n` },
        { name: `${id}/references/nested/guide.md`, data: content },
      ]));
      const ok = (await product.api(`/api/skills/${encodeURIComponent(id)}/resources/${encodeURIComponent("references/nested/guide.md")}`)) as { content: string; path: string; size: number };
      expect(ok.path).toBe("references/nested/guide.md");
      expect(ok.content).toBe(content);
      expect(ok.size).toBe(Buffer.byteLength(content, "utf8"));

      const missing = await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}/resources/${encodeURIComponent("references/missing.md")}`, {
        headers: { Authorization: `Bearer ${product.token}` },
      });
      expect(missing.status).toBe(404);
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-01-21 concurrent PUT toggles serialize cleanly without losing any disabled skill", async ({ product }) => {
    const ids = [1, 2, 3].map((n) => `hb-conc-${n}-${randomUUID().slice(0, 6)}`);
    try {
      for (const id of ids) {
        await product.api("/api/skills", { name: id, description: `Conc ${id}`, instructions: "Do work." }, "POST");
      }
      const responses = await Promise.all(ids.map((id) => fetch(`${product.origin}/api/jiuwenswarm/skills-by-id/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      })));
      for (const res of responses) expect(res.status).toBe(200);

      const state = JSON.parse(await readFile(skillsStatePath(product), "utf8")) as { version: number; disabled: string[] };
      expect(state.version).toBe(1);
      for (const id of ids) expect(state.disabled).toContain(id);
      const listed = await listBackendSkills(product);
      for (const id of ids) expect(listed.skills.find((s) => s.skillId === id)?.enabled).toBe(false);
    } finally {
      for (const id of ids) await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-01-22 malformed skills-state.json falls back to all enabled and is repaired atomically on next write", async ({ product, workspace }) => {
    test.setTimeout(180_000);
    const id = `hb-corrupt-${randomUUID().slice(0, 6)}`;
    const marker = `CORRUPT_RECOVER_${randomUUID().slice(0, 8)}`;
    const stub = await startSkillWireStub();
    let modelId: string | undefined;
    try {
      await product.api("/api/skills", { name: id, description: `Recover ${id}`, instructions: `Marker: ${marker}` }, "POST");
      await writeSkillsState(product, "{broken json");

      const listed = await listBackendSkills(product);
      expect(listed.skills.find((s) => s.skillId === id)?.enabled).toBe(true);

      modelId = await bindStubModel(product, workspace.sessionId, stub.baseUrl, "corrupt-state");
      stub.plannedToolCalls.push({ name: "read_skill", arguments: { name: id } });
      await runHyperbotTurn(product, workspace.sessionId, "Read skill while state corrupt");
      expect(stub.toolResults.join("\n")).toContain(marker);

      await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(id)}`, { enabled: false }, "PUT");
      const repaired = JSON.parse(await readFile(skillsStatePath(product), "utf8")) as { version: number; disabled: string[] };
      expect(repaired).toEqual({ version: 1, disabled: [id] });
    } finally {
      if (modelId) await product.api(`/api/models/${encodeURIComponent(modelId)}`, undefined, "DELETE").catch(() => undefined);
      await deleteSkillSafe(product, id);
      await stub.close();
    }
  });

  test("E2E-M12-01-23 unsupported skills-state.json version is ignored and repaired on next toggle", async ({ product }) => {
    const id = `hb-ver-${randomUUID().slice(0, 6)}`;
    try {
      await product.api("/api/skills", { name: id, description: `Version ${id}`, instructions: "Body." }, "POST");
      await writeSkillsState(product, JSON.stringify({ version: 99, disabled: [id] }));

      expect((await listBackendSkills(product)).skills.find((s) => s.skillId === id)?.enabled).toBe(true);
      await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(id)}`, { enabled: false }, "PUT");
      expect(JSON.parse(await readFile(skillsStatePath(product), "utf8"))).toEqual({ version: 1, disabled: [id] });
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-01-24 non-string disabled entries in skills-state.json are ignored and repaired on next toggle", async ({ product }) => {
    const id = `hb-elem-${randomUUID().slice(0, 6)}`;
    try {
      await product.api("/api/skills", { name: id, description: `Elem ${id}`, instructions: "Body." }, "POST");
      await writeSkillsState(product, JSON.stringify({ version: 1, disabled: [123, id] }));

      expect((await listBackendSkills(product)).skills.find((s) => s.skillId === id)?.enabled).toBe(true);
      await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(id)}`, { enabled: false }, "PUT");
      expect(JSON.parse(await readFile(skillsStatePath(product), "utf8"))).toEqual({ version: 1, disabled: [id] });
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-01-25 skill catalog and switch endpoints enforce 401 without or with bad bearer token", async ({ product }) => {
    const probes: Array<{ method: string; path: string; body?: string }> = [
      { method: "GET", path: "/api/skills" },
      { method: "GET", path: "/api/jiuwenswarm/skills" },
      { method: "PUT", path: "/api/jiuwenswarm/skills-by-id/any-skill", body: JSON.stringify({ enabled: false }) },
      { method: "PUT", path: "/api/jiuwenswarm/skills/any-skill", body: JSON.stringify({ enabled: false }) },
      { method: "PUT", path: "/api/jiuwenswarm/skills-batch", body: JSON.stringify({ enabled: false, targets: [] }) },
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

  test("E2E-M12-01-26 resource route blocks path traversal and built-in skills refuse PUT/DELETE with 409", async ({ product }) => {
    const catalog = (await product.api("/api/skills")) as Array<{ id: string; source: string }>;
    const builtIn = catalog.find((s) => s.source === "built-in");
    expect(builtIn).toBeDefined();

    for (const traversal of ["..%2F..%2Fcatalog.json", "..%5C..%5Ccatalog.json", "%2Fetc%2Fpasswd"]) {
      const res = await fetch(`${product.origin}/api/skills/${encodeURIComponent(builtIn!.id)}/resources/${traversal}`, {
        headers: { Authorization: `Bearer ${product.token}` },
      });
      expect([400, 404]).toContain(res.status);
      const body = await res.text();
      expect(body).not.toContain("schemaVersion");
      expect(body).not.toContain("root:x:0:0");
    }

    const delRes = await fetch(`${product.origin}/api/skills/${encodeURIComponent(builtIn!.id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${product.token}` },
    });
    expect(delRes.status).toBe(409);

    const putRes = await fetch(`${product.origin}/api/skills/${encodeURIComponent(builtIn!.id)}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: builtIn!.id, description: "Attempted overwrite", instructions: "Tampered" }),
    });
    expect(putRes.status).toBe(409);
  });

  test("E2E-M12-01-27 deleting a disabled managed skill clears skills-state.json so recreating it does not inherit disabled", async ({ product }) => {
    const id = `hb-forget-${randomUUID().slice(0, 6)}`;
    try {
      await product.api("/api/skills", { name: id, description: `Forget ${id}`, instructions: "Body." }, "POST");
      await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(id)}`, { enabled: false }, "PUT");
      expect((JSON.parse(await readFile(skillsStatePath(product), "utf8")) as { disabled: string[] }).disabled).toContain(id);

      await product.api(`/api/skills/${encodeURIComponent(id)}`, undefined, "DELETE");
      expect((JSON.parse(await readFile(skillsStatePath(product), "utf8")) as { disabled: string[] }).disabled).not.toContain(id);

      const recreated = (await product.api("/api/skills", { name: id, description: `Recreated ${id}`, instructions: "Fresh body." }, "POST")) as SkillDetail;
      expect(recreated.id).toBe(id);
      expect((await listBackendSkills(product)).skills.find((s) => s.skillId === id)?.enabled).toBe(true);
    } finally {
      await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-01-28 skill switch states persist consistently across cold restartApi() in API, file, and UI", async ({ page, product, openSettings }) => {
    const idOff = `hb-pers-off-${randomUUID().slice(0, 6)}`;
    const idOn = `hb-pers-on-${randomUUID().slice(0, 6)}`;
    try {
      await product.api("/api/skills", { name: idOff, description: "Persist off", instructions: "Off." }, "POST");
      await product.api("/api/skills", { name: idOn, description: "Persist on", instructions: "On." }, "POST");
      await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(idOff)}`, { enabled: false }, "PUT");
      await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(idOn)}`, { enabled: true }, "PUT");

      await product.restartApi();

      const state = JSON.parse(await readFile(skillsStatePath(product), "utf8")) as { version: number; disabled: string[] };
      expect(state.disabled).toContain(idOff);
      expect(state.disabled).not.toContain(idOn);

      const listed = await listBackendSkills(product);
      expect(listed.skills.find((s) => s.skillId === idOff)?.enabled).toBe(false);
      expect(listed.skills.find((s) => s.skillId === idOn)?.enabled).toBe(true);

      const dialog = await openSettings("Skills");
      await expect(dialog.getByRole("switch", { name: `Enable or disable "${idOff}"`, exact: true })).not.toBeChecked();
      await expect(dialog.getByRole("switch", { name: `Enable or disable "${idOn}"`, exact: true })).toBeChecked();
    } finally {
      await deleteSkillSafe(product, idOff);
      await deleteSkillSafe(product, idOn);
    }
  });
});
