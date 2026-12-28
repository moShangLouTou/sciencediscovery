// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Verify M12-03 skill ZIP/.skill archive security boundaries, GitHub import security
 *   boundaries, concurrent imports, persistence across API restarts, and live Hyperbot native
 *   read_skill invocation against real Control API, Hyperbot sidecar, and loopback HTTPS Git.
 * Cases: E2E-M12-03-10, E2E-M12-03-11, E2E-M12-03-12, E2E-M12-03-13, E2E-M12-03-14,
 *   E2E-M12-03-15, E2E-M12-03-16a, E2E-M12-03-16b, E2E-M12-03-16c, E2E-M12-03-16d,
 *   E2E-M12-03-16e, E2E-M12-03-17a, E2E-M12-03-17b, E2E-M12-03-17c, E2E-M12-03-18a,
 *   E2E-M12-03-18b, E2E-M12-03-18c, E2E-M12-03-19a, E2E-M12-03-19b, E2E-M12-03-20, E2E-M12-03-21,
 *   E2E-M12-03-22, E2E-M12-03-23, E2E-M12-03-24a, E2E-M12-03-24b, E2E-M12-03-24c,
 *   E2E-M12-03-25, E2E-M12-03-26, E2E-M12-03-27, E2E-M12-03-28.
 * Steps:
 *   1. Launch real Control API, real Hyperbot sidecar, and owned loopback HTTPS git-http-backend.
 *   2. Upload valid and hostile ZIP/.skill archives (traversal, abs path, backslash, null byte,
 *      symlink, duplicate path, corrupt/ZIP64/encrypted/method-99, structural refusals, limits,
 *      and zip bomb), asserting strict 400/413 rejection and zero escaped files or dirty catalog.
 *   3. Exercise concurrent uploads, API-restart persistence, Hyperbot 2048B header rejection,
 *      Git URL/ref/subdirectory security boundaries, concurrent Git jobs & cancel, and live
 *      Hyperbot native read_skill calls reading uploaded/Git-imported instructions and resources.
 * Environment: Desktop Chromium with real loopback Control API, Hyperbot sidecar, and HTTPS Git.
 * Type: mocked
 * LLM: Deterministic local loopback protocol stub only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Owned loopback HTTPS git-http-backend and local git.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated dataDir, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { access, readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import type { Locator, Page } from "@playwright/test";
import type { GitSkillImportJob, SkillDetail } from "@sciencediscovery/schema";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { expect, test as base } from "./git-protocol-fixture.js";
import type { Product } from "./system-fixture.js";

const test = base.extend({});
test.use({
  productEnvironment: async ({ git }, use) => {
    await use({ GIT_SSL_CAINFO: git.ca, SCIENCE_AGENT_EXECUTOR: "hyperbot" });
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

// Minimal CRC-32 for hand-crafted ZIP archives (allows hostile headers/flags/modes).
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

type ZipEntrySpec = {
  name: string | Buffer;
  data: Buffer | string;
  method?: number;
  flags?: number;
  madeBy?: number;
  externalAttributes?: number;
  declaredSize?: number;
};

function buildZip(entries: ZipEntrySpec[], options: { truncateCd?: boolean; zip64?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0;
    const madeBy = entry.madeBy ?? (3 << 8);
    const externalAttributes = entry.externalAttributes ?? (0o100644 << 16);
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const declaredSize = entry.declaredSize ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(madeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(externalAttributes >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += local.length + nameBytes.length + compressed.length;
  }

  let cdBytes = Buffer.concat(centrals);
  if (options.truncateCd) cdBytes = cdBytes.subarray(0, Math.max(0, cdBytes.length - 10));

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = options.zip64 ? 0xffff : entries.length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdBytes.length, 12);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : offset, 16);

  return Buffer.concat([...locals, cdBytes, eocd]);
}

function skillMd(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

async function uploadMultipart(
  product: Product,
  filename: string,
  bytes: Buffer,
  options: { query?: string; contentType?: string; rawBody?: Buffer } = {},
): Promise<{ status: number; body: any; raw: string }> {
  const boundary = `----sd-e2e-${randomUUID().replaceAll("-", "")}`;
  const body = options.rawBody ?? Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const response = await fetch(`${product.origin}/api/skills/import${options.query ?? ""}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${product.token}`,
      "Content-Type": options.contentType ?? `multipart/form-data; boundary=${boundary}`,
    },
    body: new Uint8Array(body),
  });
  const raw = await response.text();
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { parsed = raw; }
  return { status: response.status, body: parsed, raw };
}

async function deleteSkillSafe(product: Product, id: string) {
  await fetch(`${product.origin}/api/skills/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${product.token}` },
  }).catch(() => undefined);
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function openSessionByTitle(page: Page, product: Product, sessionId: string, title: string) {
  await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
  await page.reload();
  const heading = page.locator(".task-head-title");
  const row = page.locator(".side-session").filter({ hasText: title });
  await expect.poll(async () => (await heading.isVisible() && (await heading.textContent()) === title) || await row.isVisible()).toBe(true);
  if (!(await heading.isVisible() && (await heading.textContent()) === title)) await row.click();
  await expect(heading).toHaveText(title);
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
      response.end(JSON.stringify({ data: [{ id: "skill-wire-model" }] }));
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
          model: "skill-wire-model",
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
        model: "skill-wire-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "Skill check complete." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "done-json",
      choices: [{ message: { role: "assistant", content: "Skill check complete." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    }));
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    toolResults,
    plannedToolCalls,
    reset: () => { toolResults.length = 0; plannedToolCalls.length = 0; },
    close: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}

async function invokeHyperbotReadSkill(
  page: Page,
  product: Product,
  stub: SkillWireStub,
  sessionId: string,
  skillName: string,
  resourcePath?: string,
): Promise<string> {
  const args = resourcePath ? { name: skillName, path: resourcePath } : { name: skillName };
  const runsPath = `/api/sessions/${encodeURIComponent(sessionId)}/runs`;
  const before = new Set(((await product.api(runsPath)) as Array<{ id: string }>).map((r) => r.id));
  stub.reset();
  stub.plannedToolCalls.push({ name: "read_skill", arguments: args });
  const composer = page.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout: 60_000 });
  await composer.fill(`Call read_skill for ${skillName}${resourcePath ? ` path ${resourcePath}` : ""}.`);
  await composer.press("Enter");
  let createdId = "";
  await expect.poll(async () => {
    const runs = (await product.api(runsPath)) as Array<{ id: string }>;
    const next = runs.find((r) => !before.has(r.id));
    if (next) createdId = next.id;
    return Boolean(next);
  }, { timeout: 60_000 }).toBe(true);

  let status = "";
  await expect.poll(async () => {
    const runs = (await product.api(runsPath)) as Array<{ id: string; status: string }>;
    const found = runs.find((r) => r.id === createdId);
    status = found?.status ?? "";
    return ["completed", "failed", "cancelled"].includes(status);
  }, { timeout: 120_000 }).toBe(true);
  expect(status).toBe("completed");
  return stub.toolResults.join("\n");
}

async function openUploadDialog(page: Page, settings: Locator) {
  await settings.getByRole("button", { name: "Add skill", exact: true }).click();
  await page.getByRole("menuitem", { name: "Upload skills", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Upload skills", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openGitDialog(page: Page, settings: Locator) {
  await settings.getByRole("button", { name: "Add skill", exact: true }).click();
  await page.getByRole("menuitem", { name: "Import from GitHub", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import from GitHub", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe("M12-03 real Control API + Hyperbot skill upload & GitHub import", { tag: tags }, () => {
  test("E2E-M12-03-10 valid .zip and .skill uploads are readable by live Hyperbot read_skill without restart", async ({ page, product, workspace, openSettings }) => {
    const zipSkillName = `zip-live-${randomUUID().slice(0, 6)}`;
    const skillExtName = `ext-live-${randomUUID().slice(0, 6)}`;
    const marker = `ZIP_LIVE_MARKER_${randomUUID().slice(0, 8)}`;
    const resMarker = `ZIP_RES_MARKER_${randomUUID().slice(0, 8)}`;
    const extMarker = `SKILL_EXT_MARKER_${randomUUID().slice(0, 8)}`;
    const stub = await startSkillWireStub();
    let modelId = "";

    const zipBytes = buildZip([
      { name: `${zipSkillName}/SKILL.md`, data: skillMd(zipSkillName, "Live Hyperbot ZIP fixture", `Instructions: ${marker}`) },
      { name: `${zipSkillName}/references/guide.md`, data: `Reference content: ${resMarker}\n` },
    ], { method: 8 });
    const extBytes = buildZip([
      { name: `${skillExtName}/SKILL.md`, data: skillMd(skillExtName, "Live Hyperbot .skill fixture", `Instructions: ${extMarker}`) },
    ], { method: 8 });

    try {
      const model = await product.api("/api/models", {
        name: `Skill wire ${randomUUID().slice(0, 6)}`,
        model: "skill-wire-model",
        apiToken: "owned-wire-key",
        apiVariant: "openai",
        baseUrl: stub.baseUrl,
      });
      modelId = model.id;
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId }, "PATCH");

      const settings = await openSettings("Skills");
      const uploadDialog = await openUploadDialog(page, settings);
      await uploadDialog.locator('input[type="file"]').setInputFiles({
        name: `${zipSkillName}.zip`,
        mimeType: "application/zip",
        buffer: zipBytes,
      });
      await uploadDialog.getByRole("button", { name: "OK", exact: true }).click();
      await expect(uploadDialog).toHaveCount(0);
      await expect(settings.locator(".skill-toast.is-success")).toContainText(`"${zipSkillName}" uploaded.`);

      const extDialog = await openUploadDialog(page, settings);
      await extDialog.locator('input[type="file"]').setInputFiles({
        name: `${skillExtName}.skill`,
        mimeType: "application/octet-stream",
        buffer: extBytes,
      });
      await extDialog.getByRole("button", { name: "OK", exact: true }).click();
      await expect(extDialog).toHaveCount(0);
      await expect(settings.locator(".skill-toast.is-success")).toContainText(`"${skillExtName}" uploaded.`);

      // Verify API resource bytes match.
      const res = await product.api(`/api/skills/${zipSkillName}/resources/${encodeURIComponent("references/guide.md")}`);
      expect(String(res.content)).toContain(resMarker);

      await page.keyboard.press("Escape");
      await openSessionByTitle(page, product, workspace.sessionId, `Hyperbot upload live ${zipSkillName}`);

      // Live Hyperbot loads newly uploaded managed packages dynamically without restart.
      const mainOut = await invokeHyperbotReadSkill(page, product, stub, workspace.sessionId, zipSkillName);
      expect(mainOut).toContain(marker);

      const resOut = await invokeHyperbotReadSkill(page, product, stub, workspace.sessionId, zipSkillName, "references/guide.md");
      expect(resOut).toContain(resMarker);

      const extOut = await invokeHyperbotReadSkill(page, product, stub, workspace.sessionId, skillExtName);
      expect(extOut).toContain(extMarker);
    } finally {
      await stub.close();
      await deleteSkillSafe(product, zipSkillName);
      await deleteSkillSafe(product, skillExtName);
      if (modelId) await product.api(`/api/models/${modelId}`, undefined, "DELETE").catch(() => undefined);
    }
  });

  test("E2E-M12-03-11 rejects ZIP relative path traversal without escaping writes", async ({ product }) => {
    const name = `trav-${randomUUID().slice(0, 6)}`;
    const escapeName = `sd-escape-${randomUUID().slice(0, 8)}.txt`;
    const escapeTarget = resolve(product.data, "skills", "..", escapeName);
    const beforeIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));

    for (const badPath of [`../${escapeName}`, `pkg/../../${escapeName}`]) {
      const zip = buildZip([
        { name: `${name}/SKILL.md`, data: skillMd(name, "Traversal test", "bad") },
        { name: badPath, data: "escaped payload" },
      ]);
      const result = await uploadMultipart(product, `${name}.zip`, zip);
      expect(result.status).toBe(400);
      expect(result.raw).toMatch(/Unsafe skill package path/i);
      expect(await exists(escapeTarget)).toBe(false);
    }

    const afterIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));
    expect([...afterIds]).toEqual([...beforeIds]);
  });

  test("E2E-M12-03-12 rejects ZIP absolute and Windows drive paths", async ({ product }) => {
    const name = `abs-${randomUUID().slice(0, 6)}`;
    const absTarget = resolve(tmpdir(), `sd-abs-escape-${randomUUID().slice(0, 8)}.txt`);
    const beforeIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));

    for (const badPath of [absTarget, "C:/evil.txt"]) {
      const zip = buildZip([
        { name: "SKILL.md", data: skillMd(name, "Abs path test", "bad") },
        { name: badPath, data: "escaped" },
      ]);
      const result = await uploadMultipart(product, `${name}.zip`, zip);
      expect(result.status).toBe(400);
      expect(result.raw).toMatch(/Unsafe skill package path/i);
      expect(await exists(absTarget)).toBe(false);
    }

    const afterIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));
    expect([...afterIds]).toEqual([...beforeIds]);
  });

  test("E2E-M12-03-13 rejects ZIP backslash and null-byte paths", async ({ product }) => {
    const name = `ctrl-${randomUUID().slice(0, 6)}`;
    const beforeIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));

    for (const badName of ["a\\b.txt", Buffer.from("a\0b.txt", "binary")]) {
      const zip = buildZip([
        { name: "SKILL.md", data: skillMd(name, "Bad separator", "bad") },
        { name: badName, data: "evil" },
      ]);
      const result = await uploadMultipart(product, `${name}.zip`, zip);
      expect(result.status).toBe(400);
      expect(result.raw).toMatch(/Unsafe skill package path/i);
    }

    const afterIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));
    expect([...afterIds]).toEqual([...beforeIds]);
  });

  test("E2E-M12-03-14 rejects ZIP containing Unix symlink entry", async ({ product }) => {
    const name = `sym-${randomUUID().slice(0, 6)}`;
    const beforeIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));

    const zip = buildZip([
      { name: `${name}/SKILL.md`, data: skillMd(name, "Symlink test", "bad") },
      {
        name: `${name}/references/link.txt`,
        data: "/etc/passwd",
        madeBy: 3 << 8,
        externalAttributes: (0o120777 << 16) >>> 0,
      },
    ]);
    const result = await uploadMultipart(product, `${name}.zip`, zip);
    expect(result.status).toBe(400);
    expect(result.raw).toMatch(/symlink/i);

    const afterIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));
    expect([...afterIds]).toEqual([...beforeIds]);
  });

  test("E2E-M12-03-15 rejects ZIP containing duplicate normalized paths", async ({ product }) => {
    const name = `dup-${randomUUID().slice(0, 6)}`;
    const beforeIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));

    const zip = buildZip([
      { name: "SKILL.md", data: skillMd(name, "Dup test", "first") },
      { name: "SKILL.md", data: skillMd(name, "Dup test", "second") },
    ]);
    const result = await uploadMultipart(product, `${name}.zip`, zip);
    expect(result.status).toBe(400);
    expect(result.raw).toMatch(/Duplicate normalized/i);

    const afterIds = new Set(((await product.api("/api/skills")) as SkillDetail[]).map((s) => s.id));
    expect([...afterIds]).toEqual([...beforeIds]);
  });

  test("E2E-M12-03-16a rejects corrupt ZIP missing EOCD with 400", async ({ product }) => {
    const result = await uploadMultipart(product, "corrupt.zip", Buffer.from("not a zip archive at all"));
    expect(result.status).toBe(400);
    expect(result.raw).toMatch(/end-of-central-directory/i);
  });

  test("E2E-M12-03-16b rejects ZIP with truncated central directory with 400", async ({ product }) => {
    test.fail(true, "Known bug #2978: inspectZip() only checks offset+46 <= bytes.length and accepts truncated CD entries (HTTP 201)");
    const name = `trunc-${randomUUID().slice(0, 6)}`;
    const zip = buildZip([{ name: "SKILL.md", data: skillMd(name, "Truncated CD", "body") }], { truncateCd: true });
    try {
      const result = await uploadMultipart(product, "truncated.zip", zip);
      expect(result.status).toBe(400);
      expect(result.raw).toMatch(/malformed/i);
    } finally {
      await deleteSkillSafe(product, name);
    }
  });

  test("E2E-M12-03-16c rejects encrypted ZIP entry with 400", async ({ product }) => {
    const name = `enc-${randomUUID().slice(0, 6)}`;
    const zip = buildZip([{ name: "SKILL.md", data: skillMd(name, "Encrypted", "body"), flags: 1 }]);
    const result = await uploadMultipart(product, "encrypted.zip", zip);
    expect(result.status).toBe(400);
    expect(result.raw).toMatch(/Encrypted/i);
  });

  test("E2E-M12-03-16d rejects unsupported ZIP compression method with 400", async ({ product }) => {
    const name = `meth-${randomUUID().slice(0, 6)}`;
    const zip = buildZip([{ name: "SKILL.md", data: skillMd(name, "Method 99", "body"), method: 99 }]);
    const result = await uploadMultipart(product, "method99.zip", zip);
    expect(result.status).toBe(400);
    expect(result.raw).toMatch(/compression method/i);
  });

  test("E2E-M12-03-16e rejects ZIP64 archive marker with 400", async ({ product }) => {
    const name = `z64-${randomUUID().slice(0, 6)}`;
    const zip = buildZip([{ name: "SKILL.md", data: skillMd(name, "ZIP64", "body") }], { zip64: true });
    const result = await uploadMultipart(product, "zip64.zip", zip);
    expect(result.status).toBe(400);
    expect(result.raw).toMatch(/ZIP64/i);
  });

  test("E2E-M12-03-17a returns SKILL_PACKAGE_REFUSED missing-root", async ({ product }) => {
    const zip = buildZip([{ name: "pkg/README.md", data: "no skill md here" }]);
    const result = await uploadMultipart(product, "missing-root.zip", zip);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("SKILL_PACKAGE_REFUSED");
    expect(result.body.details?.refusal?.reason).toBe("missing-root");
  });

  test("E2E-M12-03-17b returns SKILL_PACKAGE_REFUSED several-roots", async ({ product }) => {
    const zip = buildZip([
      { name: "pkg-a/SKILL.md", data: skillMd("pkg-a", "A", "body") },
      { name: "pkg-b/SKILL.md", data: skillMd("pkg-b", "B", "body") },
    ]);
    const result = await uploadMultipart(product, "several-roots.zip", zip);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("SKILL_PACKAGE_REFUSED");
    expect(result.body.details?.refusal?.reason).toBe("several-roots");
  });

  test("E2E-M12-03-17c returns SKILL_PACKAGE_REFUSED outside-root", async ({ product }) => {
    const zip = buildZip([
      { name: "pkg-a/SKILL.md", data: skillMd("pkg-a", "A", "body") },
      { name: "pkg-a", data: "stray file matching folder name" },
    ]);
    const result = await uploadMultipart(product, "outside-root.zip", zip);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("SKILL_PACKAGE_REFUSED");
    expect(result.body.details?.refusal?.reason).toBe("outside-root");
  });

  test("E2E-M12-03-18a returns 413 SKILL_PACKAGE_REFUSED for 501 entries", async ({ product }) => {
    const entries: ZipEntrySpec[] = [
      { name: "pkg/SKILL.md", data: skillMd("many-files", "Many files", "body") },
      ...Array.from({ length: 500 }, (_, i) => ({ name: `pkg/references/f-${i}.txt`, data: "x" })),
    ];
    const zip = buildZip(entries);
    const result = await uploadMultipart(product, "501-entries.zip", zip);
    expect(result.status).toBe(413);
    expect(result.body.code).toBe("SKILL_PACKAGE_REFUSED");
    expect(result.body.details?.refusal).toMatchObject({ reason: "too-large", limit: "entries", actual: 501, cap: 500 });
  });

  test("E2E-M12-03-18b returns 413 SKILL_PACKAGE_REFUSED for oversized SKILL.md", async ({ product }) => {
    const huge = skillMd("huge-md", "Oversized markdown", "x".repeat(520 * 1024));
    const zip = buildZip([{ name: "SKILL.md", data: huge }], { method: 8 });
    const result = await uploadMultipart(product, "huge-md.zip", zip);
    expect(result.status).toBe(413);
    expect(result.body.code).toBe("SKILL_PACKAGE_REFUSED");
    expect(result.body.details?.refusal).toMatchObject({ reason: "too-large", limit: "markdown-bytes" });
  });

  test("E2E-M12-03-18c aborts ZIP bomb whose real inflated size exceeds 10MB despite tiny header", async ({ product }) => {
    test.fail(true, "Known bug #2979: extractZip() wraps payloadTooLarge into 400 SKILL_VALIDATION via fflate error callback, dropping 413 SKILL_PACKAGE_REFUSED");
    const name = `bomb-${randomUUID().slice(0, 6)}`;
    // All-zero buffer compresses to ~10 KB with deflate while inflating to 10.5 MB.
    const bombData = Buffer.alloc(10 * 1024 * 1024 + 512 * 1024, 0);
    const zip = buildZip([
      { name: `${name}/SKILL.md`, data: skillMd(name, "Zip bomb", "body") },
      { name: `${name}/references/bomb.bin`, data: bombData, method: 8, declaredSize: 16 },
    ]);
    expect(zip.length).toBeLessThan(100 * 1024);

    const result = await uploadMultipart(product, "bomb.zip", zip);
    expect(result.status).toBe(413);
    expect(result.body.code).toBe("SKILL_PACKAGE_REFUSED");
    expect(result.body.details?.refusal).toMatchObject({ reason: "too-large", limit: "resource-bytes" });

    // Confirm service stays healthy after aborting the bomb.
    const health = await product.api("/api/health");
    expect(health.status).toBe("ok");
  });

  test("E2E-M12-03-19a rejects empty file and malformed multipart upload with 400", async ({ product }) => {
    test.fail(true, "Known bug #2977: readMultipartSkill throws bare Error so empty/malformed multipart returns HTTP 500 instead of 400");
    const empty = await uploadMultipart(product, "empty.md", Buffer.alloc(0));
    expect(empty.status).toBe(400);

    const badMultipart = await uploadMultipart(product, "a.md", Buffer.alloc(0), {
      contentType: "text/plain",
      rawBody: Buffer.from("not multipart"),
    });
    expect(badMultipart.status).toBe(400);
  });

  test("E2E-M12-03-19b rejects missing frontmatter, bad onDuplicate, and duplicate without rename", async ({ product }) => {
    const name = `edge-${randomUUID().slice(0, 6)}`;
    const noFm = await uploadMultipart(product, "SKILL.md", Buffer.from("# No frontmatter\n"));
    expect(noFm.status).toBe(400);

    const valid = Buffer.from(skillMd(name, "Valid skill", "body"));
    const badDup = await uploadMultipart(product, "SKILL.md", valid, { query: "?onDuplicate=invalid" });
    expect(badDup.status).toBe(400);

    try {
      const first = await uploadMultipart(product, "SKILL.md", valid);
      expect(first.status).toBe(201);
      const conflict = await uploadMultipart(product, "SKILL.md", valid);
      expect(conflict.status).toBe(409);
    } finally {
      await deleteSkillSafe(product, name);
    }
  });

  test("E2E-M12-03-20 stores >2048B frontmatter skill but surfaces Hyperbot unsupported toast on enable", async ({ page, product, openSettings }) => {
    const name = `hdr2k-${randomUUID().slice(0, 6)}`;
    // Keep description within catalog's 1024-char limit while pushing total YAML frontmatter > Hyperbot's 2048-byte limit.
    const markdown = Buffer.from(
      `---\nname: ${name}\ndescription: Valid short description for catalog.\nmetadata:\n  padding: "${"p".repeat(2200)}"\n---\n\nValid body for catalog but oversized header for Hyperbot.\n`,
    );

    try {
      const settings = await openSettings("Skills");
      const uploadDialog = await openUploadDialog(page, settings);
      await uploadDialog.locator('input[type="file"]').setInputFiles({
        name: "SKILL.md",
        mimeType: "text/markdown",
        buffer: markdown,
      });
      await uploadDialog.getByRole("button", { name: "OK", exact: true }).click();
      await expect(uploadDialog).toHaveCount(0);

      await expect(settings.locator(".skill-toast.is-error")).toContainText(`"${name}" was imported but could not be enabled.`);
      await expect(settings.locator(".skill-toast.is-error")).toContainText("The Hyperbot backend does not load this skill.");

      // Verify catalog kept the skill while Hyperbot switch endpoint returns 404.
      const listed = (await product.api("/api/skills")) as SkillDetail[];
      expect(listed.some((s) => s.id === name)).toBe(true);
      const switchRes = await fetch(`${product.origin}/api/jiuwenswarm/skills-by-id/${encodeURIComponent(name)}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      expect(switchRes.status).toBe(404);
    } finally {
      await deleteSkillSafe(product, name);
    }
  });

  test("E2E-M12-03-21 concurrent same-name uploads with onDuplicate=rename create 3 distinct intact packages", async ({ product }) => {
    const baseName = `conc-${randomUUID().slice(0, 6)}`;
    const payloads = ["BODY_ONE", "BODY_TWO", "BODY_THREE"];
    const createdIds: string[] = [];

    try {
      const results = await Promise.all(
        payloads.map((marker) => uploadMultipart(
          product,
          "SKILL.md",
          Buffer.from(skillMd(baseName, "Concurrent upload", marker)),
          { query: "?onDuplicate=rename" },
        )),
      );
      for (const res of results) {
        expect(res.status).toBe(201);
        createdIds.push(res.body.id);
      }
      expect(new Set(createdIds).size).toBe(3);

      const bodies = await Promise.all(
        createdIds.map(async (id) => JSON.stringify(await product.api(`/api/skills/${id}/skill-md`))),
      );
      for (const marker of payloads) {
        expect(bodies.some((text) => text.includes(marker))).toBe(true);
      }

      // catalog.json on disk remains valid JSON.
      const catalogJson = JSON.parse(await readFile(join(product.data, "skills", "catalog.json"), "utf8"));
      for (const id of createdIds) {
        expect(catalogJson.managed[id]?.currentRevision).toBe(1);
      }
    } finally {
      for (const id of createdIds) await deleteSkillSafe(product, id);
    }
  });

  test("E2E-M12-03-22 uploaded ZIP preserves hash, executable script mode, and Hyperbot read across restartApi()", async ({ page, product, workspace, openSettings }) => {
    const name = `persist-${randomUUID().slice(0, 6)}`;
    const marker = `PERSIST_MARKER_${randomUUID().slice(0, 8)}`;
    const scriptBody = "#!/bin/sh\necho ok\n";
    const stub = await startSkillWireStub();
    let modelId = "";
    const zip = buildZip([
      { name: `${name}/SKILL.md`, data: skillMd(name, "Persistence test", marker) },
      { name: `${name}/scripts/run.sh`, data: scriptBody },
      { name: `${name}/references/a.md`, data: "ref-a-bytes\n" },
    ], { method: 8 });

    try {
      const model = await product.api("/api/models", {
        name: `Persist wire ${randomUUID().slice(0, 6)}`,
        model: "skill-wire-model",
        apiToken: "owned-wire-key",
        apiVariant: "openai",
        baseUrl: stub.baseUrl,
      });
      modelId = model.id;
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId }, "PATCH");

      const uploaded = await uploadMultipart(product, `${name}.zip`, zip);
      expect(uploaded.status).toBe(201);
      const originalHash = uploaded.body.hash;

      await product.restartApi();

      const afterRestart = (await product.api(`/api/skills/${name}`)) as SkillDetail;
      expect(afterRestart.hash).toBe(originalHash);
      expect(afterRestart.currentRevision).toBe(1);

      const scriptPath = join(product.data, "skills", name, "revisions", "1", "package", "scripts", "run.sh");
      const scriptInfo = await stat(scriptPath);
      expect(scriptInfo.mode & 0o111).toBeGreaterThan(0);

      await openSessionByTitle(page, product, workspace.sessionId, `Hyperbot persist ${name}`);
      const out = await invokeHyperbotReadSkill(page, product, stub, workspace.sessionId, name);
      expect(out).toContain(marker);

      // Keep UI check tidy.
      const settings = await openSettings("Skills");
      await expect(settings.locator(".settings-card").filter({ hasText: name })).toBeVisible();
    } finally {
      await stub.close();
      await deleteSkillSafe(product, name);
      if (modelId) await product.api(`/api/models/${modelId}`, undefined, "DELETE").catch(() => undefined);
    }
  });

  test("E2E-M12-03-23 GitHub import from loopback HTTPS Git is readable by live Hyperbot read_skill with resources", async ({ page, product, workspace, git, openSettings }) => {
    const partial = git.partial;
    const stub = await startSkillWireStub();
    let modelId = "";
    try {
      const model = await product.api("/api/models", {
        name: `Git wire ${randomUUID().slice(0, 6)}`,
        model: "skill-wire-model",
        apiToken: "owned-wire-key",
        apiVariant: "openai",
        baseUrl: stub.baseUrl,
      });
      modelId = model.id;
      await product.api(`/api/sessions/${workspace.sessionId}`, { modelId }, "PATCH");

      const settings = await openSettings("Skills");
      const gitDialog = await openGitDialog(page, settings);
      await gitDialog.getByRole("textbox", { name: "Repository URL", exact: true }).fill(partial.url);
      await gitDialog.getByRole("button", { name: "Inspect", exact: true }).click();
      await expect(gitDialog.locator(".skill-candidate")).toContainText(partial.subdirectory, { timeout: 30_000 });

      const jobResponse = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/api/skills/import-git/jobs",
      );
      await gitDialog.getByRole("button", { name: "Import 1 selected", exact: true }).click();
      const job = (await (await jobResponse).json()) as GitSkillImportJob;
      await expect.poll(async () => ((await product.api(`/api/skills/import-git/jobs/${job.id}`)) as GitSkillImportJob).status, { timeout: 30_000 }).toBe("done");
      const finished = (await product.api(`/api/skills/import-git/jobs/${job.id}`)) as GitSkillImportJob;
      expect(finished.failures).toEqual([]);
      expect(finished.commit).toBe(partial.commit);
      await expect(gitDialog).toHaveCount(0);

      await page.keyboard.press("Escape");
      await openSessionByTitle(page, product, workspace.sessionId, `Hyperbot git live ${partial.subdirectory}`);

      const mainOut = await invokeHyperbotReadSkill(page, product, stub, workspace.sessionId, partial.subdirectory);
      expect(mainOut).toContain("Use only owned fixture data.");

      const resOut = await invokeHyperbotReadSkill(page, product, stub, workspace.sessionId, partial.subdirectory, partial.resource);
      expect(resOut).toContain(partial.resourceText.trim());
    } finally {
      await stub.close();
      await deleteSkillSafe(product, partial.subdirectory);
      if (modelId) await product.api(`/api/models/${modelId}`, undefined, "DELETE").catch(() => undefined);
    }
  });

  test("E2E-M12-03-24a rejects file:// Git repository URL", async ({ product }) => {
    const res = await fetch(`${product.origin}/api/skills/import-git/inspect`, {
      method: "POST",
      headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryUrl: "file:///etc/passwd" }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/HTTPS|SSH/i);
  });

  test("E2E-M12-03-24b rejects http:// Git repository URL", async ({ product }) => {
    const res = await fetch(`${product.origin}/api/skills/import-git/inspect`, {
      method: "POST",
      headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryUrl: "http://127.0.0.1/owned/first.git" }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/HTTPS|SSH/i);
  });

  test("E2E-M12-03-24c rejects embedded credentials in Git URL without echoing secret", async ({ product }) => {
    const secret = "s3cr3tPassToken99";
    const res = await fetch(`${product.origin}/api/skills/import-git/inspect`, {
      method: "POST",
      headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryUrl: `https://user:${secret}@127.0.0.1/owned/first.git` }),
    });
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(text).toMatch(/credentials/i);
    expect(text).not.toContain(secret);
  });

  test("E2E-M12-03-25 rejects ref flag injection and subdirectory traversal", async ({ product, git }) => {
    for (const badRef of ["--upload-pack=id", "-b", "main;echo"]) {
      const res = await fetch(`${product.origin}/api/skills/import-git/inspect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryUrl: git.first.url, ref: badRef }),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/unsupported characters/i);
    }

    for (const badSub of ["../outside", "/etc", "pkg\\evil"]) {
      const res = await fetch(`${product.origin}/api/skills/import-git/inspect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryUrl: git.first.url, subdirectory: badSub }),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/Unsafe skill package path/i);
    }
  });

  test("E2E-M12-03-26 rejects concurrent Git import job with 409 and allows cancelling active job", async ({ product, git }) => {
    const inspection = await product.api("/api/skills/import-git/inspect", { repositoryUrl: git.paged.url, ref: "main" });
    const count = 200;
    const manyItems = Array.from({ length: count }, (_, i) => ({ subdirectory: `owned-page-${String(i).padStart(4, "0")}` }));

    try {
      // Start the 200-package job first and confirm it is actively running before firing the concurrent job.
      const first = (await product.api("/api/skills/import-git/jobs", {
        repositoryUrl: git.paged.url,
        ref: "main",
        commit: inspection.commit,
        items: manyItems,
      }, "POST", 202)) as GitSkillImportJob;

      const secondRes = await fetch(`${product.origin}/api/skills/import-git/jobs`, {
        method: "POST",
        headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryUrl: git.first.url,
          ref: "main",
          commit: git.first.commit,
          items: [{ subdirectory: "owned-first-only" }],
        }),
      });
      if (secondRes.status !== 409) {
        const snapshot = await product.api(`/api/skills/import-git/jobs/${first.id}`);
        throw new Error(`Expected 409, got ${secondRes.status}; first job state=${JSON.stringify(snapshot)}`);
      }
      expect(secondRes.status).toBe(409);

      const cancelRes = await fetch(`${product.origin}/api/skills/import-git/jobs/${first.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${product.token}` },
      });
      expect(cancelRes.status).toBe(202);
      await expect.poll(async () => ((await product.api(`/api/skills/import-git/jobs/${first.id}`)) as GitSkillImportJob).status, { timeout: 30_000 }).toBe("cancelled");

      // Lock released: inspect git.first and confirm a fresh job now succeeds.
      const firstInspection = await product.api("/api/skills/import-git/inspect", { repositoryUrl: git.first.url, ref: "main" });
      const followUp = (await product.api("/api/skills/import-git/jobs", {
        repositoryUrl: git.first.url,
        ref: "main",
        commit: firstInspection.commit,
        items: [{ subdirectory: "owned-first-only" }],
      }, "POST", 202)) as GitSkillImportJob;
      await expect.poll(async () => ((await product.api(`/api/skills/import-git/jobs/${followUp.id}`)) as GitSkillImportJob).status, { timeout: 30_000 }).toBe("done");
    } finally {
      await deleteSkillSafe(product, "owned-first-only");
      for (let i = 0; i < count; i += 1) {
        await deleteSkillSafe(product, `owned-page-${String(i).padStart(4, "0")}`);
      }
    }
  });

  test("E2E-M12-03-27 Git-imported skill persists across restartApi() and re-inspect reports unchanged", async ({ product, git }) => {
    const inspection = await product.api("/api/skills/import-git/inspect", { repositoryUrl: git.second.url });
    try {
      const installed = (await product.api("/api/skills/import-git", {
        repositoryUrl: git.second.url,
        ref: "main",
        commit: inspection.commit,
        subdirectory: "owned-second-only",
      }, "POST", 201)) as SkillDetail;

      await product.restartApi();

      const reloaded = (await product.api(`/api/skills/${installed.id}`)) as SkillDetail;
      expect(reloaded.hash).toBe(installed.hash);
      expect(reloaded.currentRevision).toBe(installed.currentRevision);

      const reInspect = await product.api("/api/skills/import-git/inspect", { repositoryUrl: git.second.url });
      expect(reInspect.candidates).toEqual([expect.objectContaining({
        subdirectory: "owned-second-only",
        status: "unchanged",
      })]);
    } finally {
      await deleteSkillSafe(product, "owned-second-only");
    }
  });

  test("E2E-M12-03-28 rejects Git repository package containing a symlink without polluting catalog", async ({ product, git }) => {
    const pkgName = git.symlink.subdirectory;
    try {
      // Inspect over real HTTPS git-http-backend; either inspection marks it invalid or import rejects the symlink.
      const inspectRes = await product.api("/api/skills/import-git/inspect", {
        repositoryUrl: git.symlink.url,
        ref: "main",
      });
      const candidate = inspectRes.candidates.find((c: { subdirectory: string }) => c.subdirectory === pkgName);
      expect(candidate).toBeTruthy();

      if (candidate.status === "invalid") {
        expect(candidate.diagnostics.join(" ")).toMatch(/symlink/i);
      } else {
        const importRes = await fetch(`${product.origin}/api/skills/import-git`, {
          method: "POST",
          headers: { Authorization: `Bearer ${product.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            repositoryUrl: git.symlink.url,
            ref: "main",
            commit: git.symlink.commit,
            subdirectory: pkgName,
          }),
        });
        expect(importRes.status).toBe(400);
        expect(await importRes.text()).toMatch(/symlink/i);
      }

      const list = (await product.api("/api/skills")) as SkillDetail[];
      expect(list.some((s) => s.id === pkgName)).toBe(false);
    } finally {
      await deleteSkillSafe(product, pkgName);
    }
  });
});
