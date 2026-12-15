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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { Subagent, SubagentInput } from "@sciencediscovery/schema";
import { SPECIALIST_DELEGATION_TOOL } from "@sciencediscovery/schema";
import { createSubagentTools, specialistDelegationLabel } from "./workspace.js";

type Options = Partial<Parameters<typeof createSubagentTools>[0]>;
type Tool = ReturnType<typeof createSubagentTools>[number];

const searcher = {
  connectorIds: ["pubmed"], description: "Retrieves verified academic sources.", enabledSkillIds: ["literature-searcher"],
  id: "builtin-literature-searcher", name: "literature-searcher",
};
const engineer = {
  connectorIds: [], description: "Writes and runs analysis code.", enabledSkillIds: ["code-engineer"],
  id: "builtin-code-engineer", name: "code-engineer",
};

function harness(options: Options = {}) {
  const calls: SubagentInput[] = [];
  const tools = createSubagentTools({
    runSubagent: async (input): Promise<Subagent> => {
      calls.push(input);
      return { id: `child-${calls.length}`, sessionId: "session", parentTurnId: "run", createdAt: new Date().toISOString(),
        input, status: "completed", steps: [], maxTurns: 80, turnCount: 2, timeoutSeconds: 7_200 };
    },
    ...options,
  });
  const tool = (name: string): Tool => {
    const found = tools.find((candidate) => candidate.name === name);
    assert.ok(found, `${name} should be offered: ${tools.map((candidate) => candidate.name).join(", ")}`);
    return found;
  };
  const properties = (target: Tool) => Object.keys((target.parameters as unknown as { properties: Record<string, unknown> }).properties).toSorted();
  const answer = (result: Awaited<ReturnType<Tool["execute"]>>) =>
    (result.details as { ok?: boolean; error?: { code?: string; message?: string; retryable?: boolean } } | undefined);
  return { calls, tool, properties, answer, names: tools.map((candidate) => candidate.name) };
}

test("a run without an enabled specialist cannot select one through task", async () => {
  const run = harness();
  assert.deepEqual(run.names, ["task"]);
  assert.ok(!run.properties(run.tool("task")).includes("specialistId"));
  const result = await run.tool("task").execute("disabled", { description: "Find", prompt: "Find papers", specialistId: searcher.id });
  assert.equal(result.isError, true);
  assert.equal(run.calls.length, 0);
  assert.ok(!run.properties(run.tool("task")).includes("objective"));
});

test("a listed specialist moves selection to delegate_specialist, and task refuses its old argument before any child starts", async () => {
  const run = harness({ specialists: [searcher, engineer] });
  assert.deepEqual(run.names, ["task", SPECIALIST_DELEGATION_TOOL]);
  assert.equal(run.properties(run.tool("task")).includes("specialistId"), false, "one entry selects a specialist");
  // The workflow declaration appears only where a workflow can be declared, exactly as on task.
  assert.deepEqual(run.properties(run.tool(SPECIALIST_DELEGATION_TOOL)),
    ["deliverables", "inputPaths", "inputSources", "objective", "specialistId"]);
  assert.match(run.tool("task").description, /delegate_specialist/);

  const legacy = await run.tool("task").execute("legacy", { description: "Search", prompt: "Find sources", specialistId: searcher.id } as never);
  assert.equal(run.calls.length, 0, "a refused call starts no child");
  assert.equal(legacy.isError, true);
  const details = run.answer(legacy);
  assert.equal(details?.ok, false);
  assert.equal(details?.error?.code, "INVALID_TOOL_ARGUMENTS");
  assert.equal(details?.error?.retryable, true);
  assert.match(details?.error?.message ?? "", /"specialistId" is not a task argument here/);
  assert.match(details?.error?.message ?? "", /a registered specialist is delegated with delegate_specialist/);
  assert.match(details?.error?.message ?? "", /moving the task's prompt to objective and its required output files to deliverables/);
  // The ordinary path is untouched: a task without a specialist still runs as before.
  const ordinary = await run.tool("task").execute("ordinary", { description: "Inspect", prompt: "Read the file and report its columns." });
  assert.equal(ordinary.isError, undefined);
  assert.equal(run.calls.length, 1);
  assert.equal(run.calls[0]?.specialistId, undefined);
});

test("a tool policy that withholds delegate_specialist keeps the compatibility path", async () => {
  for (const toolPolicy of [{ allowed: ["task"] }, { disallowed: [SPECIALIST_DELEGATION_TOOL] }]) {
    const run = harness({ specialists: [searcher], toolPolicy });
    assert.deepEqual(run.names, ["task"], JSON.stringify(toolPolicy));
    assert.ok(run.properties(run.tool("task")).includes("specialistId"), "the only way to reach a specialist is not removed");
    const denied = await run.tool("task").execute("disabled", { description: "Find", prompt: "Find papers", specialistId: engineer.id });
    assert.equal(denied.isError, true);
    assert.equal(run.calls.length, 0);
    const accepted = await run.tool("task").execute("compat", { description: "Search", prompt: "Find sources", specialistId: searcher.id } as never);
    assert.equal(accepted.isError, undefined);
    assert.equal(run.calls[0]?.specialistId, searcher.id);
  }
  const denied = harness({ specialists: [searcher], toolPolicy: { disallowed: [SPECIALIST_DELEGATION_TOOL, "task"] } });
  assert.deepEqual(denied.names, [], "a policy that withholds both entries offers neither");
});

test("an objective and deliverables become the delegation every later stage reads", async () => {
  const run = harness({ specialists: [searcher, engineer] });
  const result = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("search", {
    specialistId: searcher.id,
    objective: "  Retrieve studies of BRCA1 variants and breast cancer risk published from 2020 to 2025.\nKeep carrier and non-carrier contrasts separate. ",
    deliverables: [" literature_sources.json ", "coverage/notes.md"],
  });
  assert.equal(result.isError, undefined);
  const input = run.calls[0];
  assert.ok(input);
  assert.equal(input.specialistId, searcher.id);
  assert.equal(input.specialistDelegation, true);
  assert.equal(input.prompt, "Retrieve studies of BRCA1 variants and breast cancer risk published from 2020 to 2025.\nKeep carrier and non-carrier contrasts separate.");
  // The label is for the interface; the whole objective, with its line breaks, is the instruction.
  assert.equal(input.description, "literature-searcher: Retrieve studies of BRCA1 variants and breast cancer risk…");
  // The deliverables are checked files, as a task's brief output requirements are.
  assert.deepEqual(input.brief?.outputRequirements, ["literature_sources.json", "coverage/notes.md"]);
  assert.deepEqual(input.brief?.constraints, ["The objective and the user's request state what is needed. Choose the method within your role, and add no requirement that the user did not state."]);
  assert.deepEqual(input.brief?.collaborationRules, ["Report evidence gaps, missing inputs and uncertainty instead of guessing."]);
  // The host's own lines name no file, so no parent file is ever demanded because brief text resembles its name.
  const hostLines = [input.brief?.goal, ...(input.brief?.constraints ?? []), ...(input.brief?.collaborationRules ?? [])].join(" ");
  assert.doesNotMatch(hostLines, /\b[\w-]+\.[A-Za-z0-9]{1,5}\b/);
  // The result is the task result: the same summary, the same child reference.
  const summary = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
  assert.equal(summary.id, "child-1");
  assert.equal(summary.status, "completed");
  assert.equal((result.details as { subagent: Subagent }).subagent.id, "child-1");
});

test("a delegation without deliverables still asks the specialist to report what it delivered", async () => {
  const run = harness({ specialists: [engineer] });
  const result = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("bare", { specialistId: engineer.id, objective: "Analyse the supplied table." });
  assert.equal(result.isError, undefined);
  assert.equal(run.calls[0]?.brief?.outputRequirements?.length, 1);
  assert.match(run.calls[0]?.brief?.outputRequirements?.[0] ?? "", /report the delivered paths/);
  assert.equal(run.calls[0]?.brief?.inputRequirements, undefined);
});

test("a named parent file is a required input, and the budget and tools stay the host's defaults", async () => {
  const run = harness({ specialists: [engineer] });
  const inputSources = [{ subagentId: "search", paths: ["sources/"] }, { subagentId: "tables", paths: ["evidence.csv"], snapshotFromTaskId: "evaluator" }];
  await run.tool(SPECIALIST_DELEGATION_TOOL).execute("inputs", {
    specialistId: engineer.id, objective: "Group the estimates in evidence.csv by metric.",
    inputPaths: [" notes/scope.md ", "/workspace/evidence.csv"], inputSources,
    // Arguments the specialist entry does not offer never reach the child, whatever a caller sends.
    max_turns: 1, timeout_seconds: 1, tools: [], subagent_type: "worker", brief: { goal: "override" },
  } as never);
  const input = run.calls[0];
  assert.ok(input);
  assert.deepEqual(input.inputPaths, ["notes/scope.md", "/workspace/evidence.csv"]);
  assert.deepEqual(input.inputSources, inputSources);
  assert.deepEqual(input.brief?.inputRequirements, ["notes/scope.md", "/workspace/evidence.csv"], "a missing parent file rejects the handoff before the specialist starts");
  assert.equal(Object.hasOwn(input, "maxTurns"), false);
  assert.equal(Object.hasOwn(input, "timeoutSeconds"), false);
  assert.equal(Object.hasOwn(input, "tools"), false);
  assert.equal(Object.hasOwn(input, "subagentType"), false);
  assert.notEqual(input.brief?.goal, "override");
  assert.equal(Object.hasOwn(input, "analysisPhase"), false);
  assert.equal(Object.hasOwn(input, "planReviewTaskId"), false);
});

test("the workflow declaration and the host's workflow report travel as they do for a task", async () => {
  const workflow = { skillId: "science-research-team", profiles: ["knowledge"] };
  let executed = 0;
  const run = harness({ specialists: [searcher], workflowProfiles: [{ skillId: workflow.skillId, profiles: [{ id: "knowledge", description: "Retrieval" }] }],
    afterSubagent: async () => { executed += 1; return { workflow: { stage: "role:builtin-literature-searcher", next: [] } }; } });
  assert.ok(run.properties(run.tool(SPECIALIST_DELEGATION_TOOL)).includes("workflow"));
  const result = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("workflow", { specialistId: searcher.id, objective: "Retrieve sources.", workflow });
  assert.equal(executed, 1, "the host hook runs after either entry");
  assert.deepEqual(run.calls[0]?.workflow, workflow);
  assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text).workflow, { stage: "role:builtin-literature-searcher", next: [] });
  const invalid = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("invalid", { specialistId: searcher.id, objective: "Retrieve sources.", workflow: { skillId: "other", profiles: [] } } as never);
  assert.equal(invalid.isError, true);
  assert.equal(run.calls.length, 1, "an invalid declaration starts no child");
});

test("a refused specialist delegation yields to the stage the host ran, as a refused task does", async () => {
  const hostChild: Subagent = { id: "host-stage", sessionId: "session", parentTurnId: "run", createdAt: new Date().toISOString(),
    input: { description: "Review", prompt: "Review the plan" }, status: "completed", steps: [], maxTurns: 20, turnCount: 1, timeoutSeconds: 600 };
  const run = harness({ specialists: [engineer], runSubagent: async () => { throw new Error("The host owns this stage and will advance it automatically."); },
    afterSubagent: async () => ({ subagent: hostChild, workflow: { stage: "review" } }) });
  const result = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("refused", { specialistId: engineer.id, objective: "Review the plan." });
  const summary = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
  assert.equal(summary.id, "host-stage");
  assert.deepEqual(summary.workflow, { stage: "review" });
});

test("an unknown specialist or a missing objective is answered before any child starts", async () => {
  const run = harness({ specialists: [searcher, engineer] });
  for (const args of [{ specialistId: "builtin-nobody", objective: "Do the work." }, { specialistId: " ", objective: "Do the work." },
    { specialistId: searcher.id, objective: "  " }, { specialistId: searcher.id }, { objective: "Do the work." }]) {
    const result = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("invalid", args as never);
    assert.equal(result.isError, true, JSON.stringify(args));
    const details = run.answer(result);
    assert.equal(details?.ok, false);
    assert.equal(details?.error?.code, "INVALID_TOOL_ARGUMENTS");
    assert.equal(details?.error?.retryable, true);
    assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), details, "the model reads the same answer");
  }
  assert.equal(run.calls.length, 0);
  const unknown = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("unknown", { specialistId: "builtin-nobody", objective: "Do the work." });
  assert.match(run.answer(unknown)?.error?.message ?? "", /must name a specialist available in this Session\. Available: builtin-literature-searcher, builtin-code-engineer/);
  const missing = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("missing", { specialistId: searcher.id });
  assert.match(run.answer(missing)?.error?.message ?? "", /"objective" is required and must be a non-empty string/);
});

test("a delegation is labelled with the specialist and the first line of a long objective", () => {
  assert.equal(specialistDelegationLabel("code-engineer", "  Group the estimates.\nThen summarise."), "code-engineer: Group the estimates.");
  assert.equal(specialistDelegationLabel("code-engineer", "word ".repeat(60).trim()).length, 80);
  assert.ok(specialistDelegationLabel("code-engineer", "word ".repeat(60)).endsWith("…"));
  assert.equal(specialistDelegationLabel("", "Analyse."), "Analyse.");
});

test("specialist deliverables must be checkable output paths and the lead sees missing files", async () => {
  const run = harness({ specialists: [engineer] });
  const args = { specialistId: engineer.id, objective: "Compute results" };
  for (const value of [" ", "summary", "../result.csv", "/tmp/result.csv", "inputs/data.csv", "handoff.json",
    "output//result.csv", "subagents/child/result.csv", "result file.csv", "x".repeat(197) + ".csv"]) {
    const result = await run.tool(SPECIALIST_DELEGATION_TOOL).execute("invalid", { ...args, deliverables: [value] });
    assert.equal(result.isError, true, value);
  }
  assert.equal(run.calls.length, 0);
  const checked = harness({ specialists: [engineer], runSubagent: async input => ({
    id: "child", sessionId: "session", parentTurnId: "run", createdAt: "now", input, status: "completed",
    steps: [], maxTurns: 80, turnCount: 2, timeoutSeconds: 7200,
    delivery: { assessedAt: "now", artifacts: [], status: "missing", files: [], missing: ["result.csv"] },
  }) });
  const result = await checked.tool(SPECIALIST_DELEGATION_TOOL).execute("check", { ...args, deliverables: ["result.csv"] });
  assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text).delivery,
    { status: "missing", files: [], missing: ["result.csv"] });
});
