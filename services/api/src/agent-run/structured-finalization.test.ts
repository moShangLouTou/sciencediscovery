// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { AgentHistoryMessage } from "@sciencediscovery/orchestration";
import type { SubagentInput } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { finalizeStructuredResult } from "./structured-finalization.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const brief = {
  goal: "Return data", constraints: ["Use existing evidence"], collaborationRules: [], outputRequirements: ["JSON"],
  outputJsonSchema: { type: "object", additionalProperties: false, required: ["value"], properties: { value: { type: "number" } } },
};
const input: SubagentInput = { description: "Extract", prompt: "Inspect evidence", brief };
const history: AgentHistoryMessage[] = [{ role: "user", content: "Original task and evidence" }, { role: "assistant", content: "Invalid final output" }];
const result = { finalMessages: history, suspended: false };
const defaults = { input, result, output: "prose", enabled: true, signal: new AbortController().signal,
  remaining: () => ({ turns: 2, ms: 120_000 }), onRepairFailure() {} };

test("structured finalization reuses canonical history, supplies the schema and bounds each repair", async () => {
  let calls = 0;
  const final = await finalizeStructuredResult({ ...defaults, async repair(attempt) {
    calls++;
    assert.equal(attempt.result.finalMessages, history);
    assert.equal(attempt.timeoutMs, 60_000);
    assert.match(attempt.prompt, /Preserve all scientific decisions/);
    assert.match(attempt.prompt, /"required":\["value"\]/);
    return { result, output: '{"value":2}' };
  } });
  assert.equal(calls, 1);
  assert.equal(final.validation.resultValidation?.status, "passed");
  assert.deepEqual(final.validation.structuredResult, { value: 2 });
});

test("format repair stops after two attempts and never resets the task budget", async () => {
  let calls = 0;
  await finalizeStructuredResult({ ...defaults, remaining: () => ({ turns: 2 - calls, ms: 800 }), async repair() { calls++; return { result, output: "bad" }; } });
  assert.equal(calls, 0);
  const final = await finalizeStructuredResult({ ...defaults, remaining: () => ({ turns: 2 - calls, ms: 2_000 }), async repair(attempt) {
    assert.equal(attempt.timeoutMs, 2_000);
    calls++; return { result, output: "bad" };
  } });
  assert.equal(calls, 2);
  assert.equal(final.validation.resultValidation?.status, "failed");
  for (const options of [{ enabled: false }, { result: { ...result, suspended: true } }, { remaining: () => ({ turns: 0, ms: 5_000 }) }, { output: '{"value":1}' }]) {
    await finalizeStructuredResult({ ...defaults, ...options, async repair() { assert.fail("no repair is allowed"); } });
  }
});

test("repair runtime failures retain the original failed output and do not become a task timeout", async () => {
  const errors: string[] = [];
  const final = await finalizeStructuredResult({ ...defaults, onRepairFailure: error => errors.push(error), async repair() { throw new Error("Agent exceeded maxTurns=1"); } });
  assert.equal(final.output, "prose");
  assert.equal(final.result, result);
  assert.equal(final.validation.resultValidation?.status, "failed");
  assert.deepEqual(errors, ["Agent exceeded maxTurns=1"]);
});

test("cancellation propagates during repair and suspended output cannot claim success", async () => {
  const controller = new AbortController();
  await assert.rejects(finalizeStructuredResult({ ...defaults, signal: controller.signal, async repair() {
    controller.abort(new Error("cancelled")); return { result, output: '{"value":1}' };
  } }), /cancelled/);
  const final = await finalizeStructuredResult({ ...defaults, async repair() { return { result: { ...result, suspended: true }, output: '{"value":1}' }; } });
  assert.equal(final.result.suspended, true);
  assert.equal(final.validation.resultValidation?.status, "failed");
});

const checks = Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"].map(key => [key, "PASS"]));
const review: SubagentInput = { ...input, analysisPhase: "review-plan", planTaskId: "plan", brief: { ...brief, outputJsonSchema: {
  type: "object", additionalProperties: false, required: ["plan_task_id", "plan_sha256", "verdict", "checks", "reasons"], properties: {
    plan_task_id: { const: "plan" }, plan_sha256: { const: "hash" }, verdict: { enum: ["ACCEPT", "REVISE"] },
    checks: { type: "object" }, reasons: { type: "array", items: { type: "string", maxLength: 5 } },
  },
} } };
const rejected = { plan_task_id: "plan", plan_sha256: "hash", verdict: "REVISE", checks: { ...checks, exposure: "FAIL" }, reasons: ["Explanation is too long"] };

test("shortening a review explanation preserves REVISE and a failed scientific check", async () => {
  const final = await finalizeStructuredResult({ ...defaults, input: review, output: JSON.stringify(rejected), async repair() {
    return { result, output: JSON.stringify({ ...rejected, reasons: ["split"] }) };
  } });
  assert.equal(final.validation.resultValidation?.status, "passed");
  assert.deepEqual(final.validation.structuredResult, { ...rejected, reasons: ["split"] });
});

test("format-only repair cannot change a verdict, clear a failed check or introduce unsupported approval", async () => {
  for (const [before, after] of [
    [JSON.stringify(rejected), { ...rejected, verdict: "ACCEPT", checks }],
    [JSON.stringify(rejected), { ...rejected, checks }],
    ["Review was not JSON", { ...rejected, verdict: "ACCEPT", checks }],
    [JSON.stringify({ ...rejected, verdict: "ACCEPT", checks, plan_sha256: "different-plan" }), { ...rejected, verdict: "ACCEPT", checks }],
  ] as const) {
    const final = await finalizeStructuredResult({ ...defaults, input: review, output: before, async repair() {
      return { result, output: JSON.stringify({ ...after, reasons: ["short"] }) };
    } });
    assert.equal(final.validation.resultValidation?.status, "failed");
    assert.match(final.validation.resultValidation?.errors.join(" ") ?? "", /scientific review decisions/);
  }
});

test("a clear approval bound to the same plan may repair only its explanation format", async () => {
  const approval = { ...rejected, verdict: "ACCEPT", checks };
  const final = await finalizeStructuredResult({ ...defaults, input: review, output: JSON.stringify(approval), async repair() {
    return { result, output: JSON.stringify({ ...approval, reasons: ["ok"] }) };
  } });
  assert.equal(final.validation.resultValidation?.status, "passed");
});

test("the host plan-size limit is repaired before the task can count as a schema-valid proposal", async () => {
  const planning: SubagentInput = { ...input, analysisPhase: "plan", brief: { ...brief, outputJsonSchema: {
    type: "object", properties: { description: { type: "string" } }, required: ["description"],
  } } };
  const final = await finalizeStructuredResult({ ...defaults, input: planning, output: JSON.stringify({ description: "x".repeat(17_000) }), async repair(attempt) {
    assert.match(attempt.prompt, /at most 16000 bytes/);
    return { result, output: '{"description":"same scientific plan, shorter explanation"}' };
  } });
  assert.equal(final.validation.resultValidation?.status, "passed");
});


test("a compact schema-valid proposal with modest size headroom needs no model repair", async () => {
  const planning: SubagentInput = { ...input, analysisPhase: "plan", brief: { ...brief, outputJsonSchema: {
    type: "object", properties: { description: { type: "string" } }, required: ["description"],
  } } };
  const output = JSON.stringify({ description: "x".repeat(13_292) });
  const final = await finalizeStructuredResult({ ...defaults, input: planning, output, async repair() { assert.fail("no paid format repair"); } });
  assert.equal(final.output, output);
  assert.equal(final.validation.resultValidation?.status, "passed");
});

test("format repair cannot upgrade an implementation evaluation to acceptance", async () => {
  const evaluation = { ...input, planReviewTaskId: "review", brief: { ...brief, outputJsonSchema: {
    type: "object", required: ["disposition", "findings"], properties: { disposition: { type: "string" }, findings: { type: "string" } },
  } } };
  for (const output of ['{"disposition":"REPAIR"}', "no result"]) {
    const final = await finalizeStructuredResult({ ...defaults, input: evaluation, output, async repair() {
      return { result, output: '{"disposition":"ACCEPT","findings":"ok"}' };
    } });
    assert.equal(final.validation.resultValidation?.status, "failed");
  }
});

test("an oversized normalization rule is repaired in isolation and the whole plan is validated", async () => {
  const planning: SubagentInput = { ...input, analysisPhase: "plan", brief: { ...brief, outputJsonSchema: {
    type: "object", properties: { normalization_rules: { type: "array", items: { type: "string", maxLength: 800 } } },
  } } };
  const plan = { group_by: ["measure"], normalization_rules: ["Keep", "E011 " + "x".repeat(800)] };
  const final = await finalizeStructuredResult({ ...defaults, input: planning, output: JSON.stringify(plan), async repair(attempt) {
    assert.match(attempt.prompt, /normalization_rules\/1.*800.*E011/);
    assert.doesNotMatch(attempt.prompt, /Keep/);
    return { result, output: attempt.attempt === 1 ? '{"replacement":"short","group_by":[]}' : '{"replacement":"E011 lacks a CI"}' };
  } });
  assert.equal(final.validation.resultValidation?.status, "passed");
  assert.deepEqual(final.validation.structuredResult, { ...plan, normalization_rules: ["Keep", "E011 lacks a CI"] });
  const interrupted = await finalizeStructuredResult({ ...defaults, input: planning, output: JSON.stringify(plan),
    async repair() { throw new Error("repair timed out"); } });
  assert.match(interrupted.validation.resultValidation?.errors.join(" ") ?? "", /normalization_rules.*800.*repair timed out/);
});

test("a revision merges only supplied fields, rejects unchanged and invalid plans, and preserves the previous proposal", async () => {
  const previousPlan = { group_by: ["measure"], normalization_rules: ["Old rule"] };
  const planning: SubagentInput = { ...input, analysisPhase: "plan", brief: { ...brief, outputJsonSchema: {
    type: "object", additionalProperties: false, required: ["group_by", "normalization_rules"],
    properties: { group_by: { type: "array" }, normalization_rules: { type: "array", items: { type: "string" } } },
  } } };
  const revise = (output: string) => finalizeStructuredResult({ ...defaults, input: planning, previousPlan, output, enabled: false,
    async repair() { assert.fail("no repair"); } });
  const final = await revise('{"normalization_rules":["E011 lacks a CI"]}');
  assert.deepEqual(final.validation.structuredResult, { group_by: ["measure"], normalization_rules: ["E011 lacks a CI"] });
  assert.deepEqual(JSON.parse(final.output), final.validation.structuredResult);
  const indexed = await revise('{"normalization_rules":{"0":"E011 lacks a CI"}}');
  assert.deepEqual(indexed.validation.structuredResult, final.validation.structuredResult);
  for (const invalid of ['{"normalization_rules":{"1":"out of range"}}', '{"normalization_rules":{"0":null}}', '{}', '{"group_by":["measure"]}', '{"extra":true}', '{"normalization_rules":null}']) {
    assert.equal((await revise(invalid)).validation.resultValidation?.status, "failed");
  }
  assert.deepEqual(previousPlan.normalization_rules, ["Old rule"]);
});

test("several invalid nested fields can be patched together without overwriting unrelated plan data", async () => {
  const planning: SubagentInput = { ...input, analysisPhase: "plan", brief: { ...brief, outputJsonSchema: {
    type: "object", properties: {
      statistics: { type: "object", required: ["minimum_group_size"], properties: { minimum_group_size: { type: "integer", minimum: 2 } } },
      representative_groups: { type: "array", items: { type: "object", properties: { rationale: { type: "string", maxLength: 10 } } } },
    },
  } } };
  const plan = { statistics: { singleton_policy: "Keep this intact" }, representative_groups: [
    { rationale: "Preserve", keys: ["OR"] }, { rationale: "Unnecessarily long", keys: ["HR"] }] };
  const replacements = { "/statistics/minimum_group_size": 2, "/representative_groups/1/rationale": "Same unit" };
  const final = await finalizeStructuredResult({ ...defaults, input: planning, output: JSON.stringify(plan), async repair(attempt) {
    for (const key of Object.keys(replacements)) assert.ok(attempt.prompt.includes(key));
    assert.doesNotMatch(attempt.prompt, /Keep this intact/);
    const edits = attempt.attempt === 1 ? { ...replacements, "/statistics/singleton_policy": "changed" } : replacements;
    return { result, output: JSON.stringify({ replacements: edits }) };
  } });
  assert.equal(final.validation.resultValidation?.status, "passed");
  assert.deepEqual(final.validation.structuredResult, { statistics: { ...plan.statistics, minimum_group_size: 2 },
    representative_groups: [plan.representative_groups[0], { rationale: "Same unit", keys: ["HR"] }] });
});

test("JSON pointer escaping, forbidden extra properties and failed repair preserve the original object", async () => {
  const scoped: SubagentInput = { ...input, brief: { ...brief, outputJsonSchema: {
    type: "object", additionalProperties: false, properties: { "a/b~c": { type: "number" }, untouched: { type: "string" } },
  } } };
  const output = '{"a/b~c":"bad","untouched":"original","__proto__":{"unsafe":true}}';
  const final = await finalizeStructuredResult({ ...defaults, input: scoped, output, async repair() {
    return { result, output: JSON.stringify({ replacements: { "/a~1b~0c": 2, "/__proto__": null } }) };
  } });
  assert.deepEqual(final.validation.structuredResult, { "a/b~c": 2, untouched: "original" });
  assert.equal(Object.hasOwn(Object.prototype, "unsafe"), false);
  const failed = await finalizeStructuredResult({ ...defaults, input: scoped, output, async repair() {
    return { result, output: '{"replacements":{"/a~1b~0c":2,"/untouched":"bad"}}' };
  } });
  assert.equal(failed.output, output);
  assert.equal(failed.validation.resultValidation?.repairFailure, "exhausted");
});

test("a repair timeout remains distinct from schema validation and cancellation", async () => {
  const final = await finalizeStructuredResult({ ...defaults, output: '{"value":"invalid"}', async repair() {
    throw new DOMException("budget expired", "TimeoutError");
  } });
  assert.equal(final.validation.resultValidation?.repairFailure, "timeout");
  assert.equal(final.validation.rawStructuredResult, '{"value":"invalid"}');
});

test("an invalid alternative schema is repaired at its common field, leaving siblings intact", async () => {
  const planning: SubagentInput = { ...input, analysisPhase: "plan", brief: { ...brief, outputJsonSchema: {
    type: "object", properties: { dimension: { type: "object", oneOf: [
      { required: ["fields"], additionalProperties: false, properties: { fields: { type: "array", minItems: 1 } } },
      { required: ["gap"], additionalProperties: false, properties: { gap: { type: "string" } } },
    ] } },
  } } };
  const final = await finalizeStructuredResult({ ...defaults, input: planning, output: '{"dimension":{"fields":[]},"other":"unchanged"}',
    async repair({ prompt }) {
      assert.match(prompt, /"path":"\/dimension"/);
      assert.doesNotMatch(prompt, /"path":"\/dimension\//);
      return { result, output: '{"replacement":{"fields":["population"]}}' };
    } });
  assert.deepEqual(final.validation.structuredResult, { dimension: { fields: ["population"] }, other: "unchanged" });
});
