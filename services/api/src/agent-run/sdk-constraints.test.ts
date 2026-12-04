// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { RunConstraintPolicy } from "./constraint-policy.js";
import { SdkConstraints } from "./sdk-constraints.js";
import type { RuntimeToolCall } from "@sciencediscovery/runtime-core";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const signal = new AbortController().signal;
const call = (id: string, name: string, args: Record<string, unknown>): RuntimeToolCall => ({ id, name, args });
async function policy(required_calls: Array<{ tool: string; arguments: Record<string, unknown> }> = []) {
  const value = new RunConstraintPolicy({});
  const tool = value.tools.find(tool => tool.name === "register_task_requirements"); assert.ok(tool);
  await tool.execute("contract", { artifacts: [], required_calls }); return value;
}
const result = { content: "ok", isError: false };

test("SDK search and fetch use the same preflight and fulfill canonical required calls only after successful results", async () => {
  for (const [name, args, canonical] of [
    ["free_search", { query: "TP53" }, "web_search"], ["paid_search", { query: "TP53" }, "web_search"], ["fetch_webpage", { url: "https://example.org" }, "web_fetch"],
  ] as const) {
    const p = await policy([{ tool: canonical, arguments: args }]);
    const approved: unknown[] = [];
    const sdk = new SdkConstraints({ policy: p, authorizeWebCall: async (...args) => { approved.push(args); }, recordWebResult: async () => undefined });
    const c = call(name, name, args); await sdk.before(c, signal);
    assert.equal(approved.length, 1);
    assert.equal((await p.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
    await sdk.observe(c, { ...result, isError: true });
    assert.equal((await p.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
    await sdk.before(c, signal); await sdk.observe(c, result);
    assert.equal(await p.check(), undefined); sdk.finish();
  }
});

test("SDK Web denial blocks execution while absent adapters remain an explicit coverage gap", async () => {
  const p = await policy([{ tool: "web_search", arguments: { query: "private" } }]);
  const c = call("denied", "free_search", { query: "private" });
  const missing = new SdkConstraints({ policy: p });
  await missing.before(c, signal);
  assert.equal(missing.handles(c.name), false, "missing adapters leave SDK Web available with an explicit coverage gap");
  const denied = new SdkConstraints({ policy: p, recordWebResult: async () => undefined, authorizeWebCall: async () => { throw new Error("denied"); } });
  await assert.rejects(denied.before(c, signal), /denied/u);
  await assert.rejects(denied.observe(c, result), /SDK_TOOL_NOT_ADMITTED/u);
  assert.equal((await p.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
});

test("SDK TODO and platform plans cannot finish unresolved obligations and successful SDK updates reset the final-plan gate", async () => {
  const p = await policy([{ tool: "web_search", arguments: { query: "required" } }]);
  const sdk = new SdkConstraints({ policy: p, planStore: {
    latest: async () => undefined,
    update: async (input, id) => ({ agentId: "main", items: input.plan, toolCallId: id, turn: 0, updatedAt: new Date().toISOString() }),
  } });
  const items = [{ id: "a", content: "Required retrieval", status: "in_progress" }];
  const create = call("plan", "todo_create", { tasks: items }); await sdk.before(create, signal);
  await sdk.recordPlan(items, create.id, signal); await sdk.observe(create, result);
  const done = call("complete", "todo_modify", { action: "update", todos: [{ id: "a", status: "completed" }] });
  await assert.rejects(sdk.before(done, signal), /REQUIRED_OPERATION_UNRESOLVED/u);
  await p.observe(call("retrieval", "web_search", { query: "required" }), result);
  assert.equal((await p.check())?.code, "PLAN_FINAL_UPDATE_REQUIRED");
  await sdk.before(done, signal);
  await sdk.recordPlan([{ ...items[0], id: "a", content: "Required retrieval", status: "completed" }], done.id, signal);
  await sdk.observe(done, result);
  assert.equal(await p.check(), undefined); sdk.finish();
});

test("SDK plan persistence failures and missing mutation snapshots fail closed", async () => {
  const p = await policy();
  const sdk = new SdkConstraints({ policy: p, planStore: { latest: async () => undefined, update: async () => { throw new Error("storage unavailable"); } } });
  const items = [{ id: "a", content: "Check", status: "pending" }];
  const c = call("plan", "todo_create", { tasks: items }); await sdk.before(c, signal);
  await assert.rejects(sdk.recordPlan(items, c.id, signal), /storage unavailable/u);
  await assert.rejects(sdk.observe(c, result), /SDK_PLAN_SYNC_REQUIRED/u);
  await assert.rejects(sdk.recordPlan(items, "unadmitted", signal), /SDK_PLAN_NOT_ADMITTED/u);
});

test("covered SDK calls require results while unverified restored TODO mutations stay executor-owned", async () => {
  const sdk = new SdkConstraints({ policy: await policy(), planStore: { latest: async () => undefined, update: async () => { throw new Error("unused"); } } });
  const unsupported = call("unknown-snapshot", "todo_modify", { action: "delete", ids: ["a"] });
  await sdk.before(unsupported, signal);
  assert.equal(sdk.covers(unsupported), false);
  const list = call("list", "todo_list", {}); await sdk.before(list, signal);
  assert.throws(() => sdk.finish(), /SDK_TOOL_RESULT_MISSING/u);
  await sdk.observe(list, { isError: false, content: JSON.stringify({ tasks: [{ id: "a", content: "Step", status: "pending" }] }) });
  await sdk.before(call("update", "todo_modify", { action: "update", todos: [{ id: "a", status: "in_progress" }] }), signal);
});

test("SDK plan completion consults host-owned child deliverable obligations before dispatch", async () => {
  const sdk = new SdkConstraints({ policy: await policy(),
    planStore: { latest: async () => undefined, update: async (input, id) => ({ agentId: "main", items: input.plan, toolCallId: id, turn: 0, updatedAt: new Date().toISOString() }) },
    checkCompletion: async () => ({ code: "CHILD_DELIVERABLE_MISSING", message: "Missing child report", feedback: "Declare it" }),
  });
  const items = [{ id: "a", content: "Step", status: "in_progress" }];
  const create = call("create", "todo_create", { tasks: items });
  await sdk.before(create, signal); await sdk.recordPlan(items, create.id, signal); await sdk.observe(create, result);
  await assert.rejects(sdk.before(call("done", "todo_modify", { action: "update", todos: [{ id: "a", status: "completed" }] }), signal), /CHILD_DELIVERABLE_MISSING/u);
});

test("a withheld tool batch discards its admissions without inventing results", async () => {
  const sdk = new SdkConstraints({ policy: await policy(), authorizeWebCall: async () => undefined, recordWebResult: async () => undefined });
  const c = call("first", "free_search", { query: "example" });
  await sdk.before(c, signal); sdk.discard([c]); sdk.finish();
  await assert.rejects(sdk.observe(c, result), /SDK_TOOL_NOT_ADMITTED/u);
});

test("SDK create preserves optional IDs and SDK-owned initial status semantics", async () => {
  const sdk = new SdkConstraints({ policy: await policy(),
    planStore: { latest: async () => undefined, update: async (input, id) => ({ agentId: "main", items: input.plan, toolCallId: id, turn: 0, updatedAt: new Date().toISOString() }) },
    checkCompletion: async () => { throw new Error("create cannot claim completion"); },
  });
  const create = call("create", "todo_create", { tasks: [{ content: "Step", status: "completed", activeForm: "Checking", description: "Check the result" }] });
  await sdk.before(create, signal);
  await sdk.recordPlan([{ id: "sdk-assigned-id", content: "Step", status: "in_progress" }], create.id, signal);
  await sdk.observe(create, result); sdk.finish();
});

test("duplicate SDK TODO updates cannot hide a final completed status behind an earlier change", async () => {
  const p = await policy([{ tool: "web_search", arguments: { query: "pending" } }]);
  const sdk = new SdkConstraints({ policy: p, planStore: { latest: async () => undefined, update: async (input, id) => ({ agentId: "main", items: input.plan, toolCallId: id, turn: 0, updatedAt: new Date().toISOString() }) } });
  const items = [{ id: "a", content: "Step", status: "in_progress" }];
  const create = call("create", "todo_create", { tasks: items });
  await sdk.before(create, signal); await sdk.recordPlan(items, create.id, signal); await sdk.observe(create, result);
  await assert.rejects(sdk.before(call("update", "todo_modify", { action: "update", todos: [{ id: "a", status: "pending" }, { id: "a", status: "completed" }] }), signal), /REQUIRED_OPERATION_UNRESOLVED/u);
});

test("unverified SDK tools and future TODO actions are passed through without speculative constraints", async () => {
  const sdk = new SdkConstraints({ policy: new RunConstraintPolicy({}), planStore: { latest: async () => undefined, update: async () => { throw new Error("must not touch platform state"); } } });
  const unknown = call("future", "create_evolve_future_sdk_tool", {});
  await sdk.before(unknown, signal);
  assert.equal(sdk.handles(unknown.name), false);
  const todo = call("future-todo", "todo_modify", { action: "future-sdk-action" });
  await sdk.before(todo, signal); assert.equal(sdk.covers(todo), false);
  await sdk.observe(unknown, result); await sdk.observe(todo, result); sdk.finish();
});
