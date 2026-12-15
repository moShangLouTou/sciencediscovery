// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subagent, SubagentInput } from "@sciencediscovery/schema";
import { reopenSubagentForRedelivery } from "../subagent-continuation.js";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { normalizeSubagentBrief } from "../subagent-brief.js";
import { createMcpWorkspaceTools } from "@sciencediscovery/artifact-manager";
import { createMcpSourceRegistry } from "@sciencediscovery/mcp-sources";
import { customMcpAdapter } from "../mcp/custom-adapter.js";
import { normalizeCustomMcpConfig } from "../mcp/custom-servers.js";
import { advanceWorkflow, assertWorkflowProgress, createWorkflowDispatcher, WorkflowDispatchBlocked } from "./analysis-dispatch.js";
import { executeReportCheck, reportForCheck } from "./analysis-delivery.js";
import { SessionStore } from "../store.js";
import { normalizePersistedSubagent } from "../store/subagents.js";
import type { WorkflowContract, WorkflowTask } from "./workflow-contract.js";
import { selectedWorkflowContract } from "./workflow-contract.js";
import { automaticAction } from "./workflow-state.js";
import { createWorkflowController, workflowInstruction, workflowRefusalGuidance, type WorkflowController, type WorkflowControllerOptions } from "./workflow-controller.js";
import { assessDelivery } from "./delivery-contract.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const searcher = "builtin-literature-searcher";
const extractor = "builtin-evidence-extractor";
const engineer = "builtin-code-engineer";
const evaluator = "builtin-result-evaluator";
const writer = "builtin-report-writer";
const CHECKS = ["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"];
const DIGEST = `sha256:${"a".repeat(64)}`;
const REPAIRED = `sha256:${"b".repeat(64)}`;
const CHECKPOINT = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const PATHS = ["analysis/run.py", "results/summary.csv"];
const snapshot = (digest: string) => ({ pool: "agent-state", digest, size: 1, mediaType: "application/json" });
const passed = { status: "passed" as const, errors: [], validatedAt: "2026-12-14T00:00:00.000Z" };
const handoff = (workspaceId: string, extra: Record<string, unknown> = {}) => ({ workspaceId, inputPaths: ["inputs/data/evidence.csv"],
  manifestPath: "handoff.json", privateWorkspacePath: `subagents/${workspaceId}`, ...extra });

const declaration = { version: 1, required_specialist_ids: [extractor, engineer, evaluator, writer],
  after: { [engineer]: [extractor], [evaluator]: [engineer], [writer]: [evaluator] },
  analysis_preflight: { engineer_id: engineer, reviewer_id: evaluator } };
const selected = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: declaration } }]);
assert.ok(selected);
const contract: WorkflowContract = selected;

type Scripted = (input: SubagentInput) => Record<string, unknown> | Promise<Record<string, unknown>>;

/** A real store supplies the workflow projection; the scripted runner stands in for the model. */
async function harness(context: { after(fn: () => Promise<void>): void }, active: WorkflowContract | null = contract, request = "Group the BRCA1 evidence") {
  const root = await mkdtemp(join(tmpdir(), "sd-workflow-controller-"));
  const store = new SessionStore(root);
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await store.load();
  const project = await store.createProject("Controller");
  const session = await store.createSession(project.id, "Controller", {}, {}, { allowUnconfiguredModel: true });
  let clock = Date.UTC(2026, 11, 14);
  /** Records are deliberately loose: the persisted-record normalizer is what validates their shape. */
  const put = async (record: Record<string, unknown> & { id: string }): Promise<Subagent> => {
    clock += 1000;
    const normalized = normalizePersistedSubagent({ status: "completed", turnCount: 5, maxTurns: 40, timeoutSeconds: 600, steps: [],
      parentTurnId: "run", ...record, sessionId: session.id, createdAt: new Date(clock).toISOString() });
    assert.ok(normalized, `${record.id} normalizes`);
    await store.restoreSubagents([normalized]);
    return normalized;
  };
  const scripted: Scripted[] = [];
  const inputs: SubagentInput[] = [];
  const resumes: Array<{ resumeTaskId: string; maxTurns: number } | null> = [];
  let controller: WorkflowController;
  const options: WorkflowControllerOptions = {
    contract: () => active ?? undefined,
    tasks: (): WorkflowTask[] => store.listSubagentStates(session.id, new Set(["run"])),
    getTask: (id: string) => store.getSubagent(session.id, id),
    request,
    run: async (input: SubagentInput, resume) => {
      inputs.push(input);
      resumes.push(resume ?? null);
      const script = scripted.shift();
      assert.ok(script, `no scripted outcome for ${input.specialistId}`);
      if (resume) {
        // A resume continues the same record; its workspace and history are the first leg's.
        const record = store.getSubagent(session.id, resume.resumeTaskId);
        assert.ok(record);
        return store.updateSubagent({ ...record, ...await script(input) });
      }
      const id = `run-${inputs.length}`;
      // As the real handoff would, an evaluation is bound to the implementation the due action names.
      const action = controller.state()?.nextActions.find(item => automaticAction(item));
      const bound = action?.kind === "evaluate_implementation" ? evaluation(id, action.implementationId, action.digest, "ACCEPT") : {};
      return put({ ...bound, id, specialistId: input.specialistId!, input, ...await script(input) });
    },
  };
  controller = createWorkflowController(options);
  /** The persisted-record normalizer closes a stored `running` row, so a live task is opened through the store itself. */
  const setStatus = async (id: string, status: Subagent["status"]) => {
    const record = store.getSubagent(session.id, id);
    assert.ok(record, `${id} exists`);
    await store.updateSubagent({ ...record, status });
  };
  return { store, put, setStatus, scripted, inputs, resumes, controller, rebuild: (stepLimit: number) => { controller = createWorkflowController({ ...options, stepLimit }); return controller; } };
}

const evidence = () => ({ id: "extract", specialistId: extractor, input: { description: "Extract", prompt: "Extract effect sizes", specialistId: extractor },
  delivery: { status: "ready", files: ["data/effect_sizes.csv"], artifacts: [], missing: [], assessedAt: "2026-12-14T00:00:00.000Z" } });
const acceptedPlan = () => [
  { id: "plan-1", specialistId: engineer, input: { description: "Grouping plan", prompt: "Propose comparable groups", specialistId: engineer, analysisPhase: "plan" }, resultValidation: passed },
  { id: "review-1", specialistId: evaluator, input: { description: "Review plan", prompt: "Review", specialistId: evaluator, analysisPhase: "review-plan", planTaskId: "plan-1" },
    resultValidation: passed, structuredResult: { verdict: "ACCEPT", checks: Object.fromEntries(CHECKS.map(check => [check, "PASS"])), reasons: [] } },
];
const implementation = (id: string, digest = DIGEST) => ({ id, specialistId: engineer,
  input: { description: "Implement descriptive analysis", prompt: "Build the descriptive analysis from the approved plan",
    specialistId: engineer, analysisPhase: "implement", planTaskId: "plan-1", planReviewTaskId: "review-1",
    brief: { goal: "Implement the approved plan", constraints: ["No pooling"], collaborationRules: ["Report gaps"], outputRequirements: ["Return the manifest"] } },
  resultValidation: passed, maxTurns: 60, handoff: handoff(id, { analysisBundle: { checkpointId: CHECKPOINT, digest, paths: PATHS } }) });
const evaluation = (id: string, target: string, digest: string, disposition: string, findings = "Summary counts disagree with results") => ({ id, specialistId: evaluator,
  input: { description: "Evaluate", prompt: "Evaluate", specialistId: evaluator, planTaskId: "plan-1", planReviewTaskId: "review-1" }, resultValidation: passed,
  structuredResult: { disposition, findings },
  handoff: handoff(id, { sourceSnapshots: [{ subagentId: target, workspaceId: target, snapshot: snapshot(digest), paths: PATHS, checkpointId: CHECKPOINT, snapshotFromTaskId: target }] }) });

test("the lead's call for a host-run stage becomes that stage with host-owned references", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  await h.put(implementation("impl"));
  // The real run passed a workspace-fragment as a source and stale plan references.
  const call: SubagentInput = { specialistId: evaluator, description: "Evaluate", prompt: "Evaluate the implementation",
    planTaskId: "review-1", planReviewTaskId: "d5ea7041", inputSources: [{ subagentId: "ws_1f09511fe5f4d337b949f", paths: ["analysis/"] }] };
  const dispatch = h.controller.normalize(call);
  assert.equal(dispatch.kind, "run");
  assert.ok(dispatch.kind === "run");
  assert.equal(dispatch.initiatedBy, "host", "the dispatch is no longer counted as a repeated model failure");
  assert.deepEqual(dispatch.input, { specialistId: evaluator, planReviewTaskId: "review-1", description: "Full evaluation of the analysis implementation",
    prompt: dispatch.input.prompt, inputSources: [{ subagentId: "impl", paths: PATHS }] });
  assert.equal("planTaskId" in dispatch.input, false);
});

test("an out-of-stage call is denied before dispatch and the host advances the sealed implementation", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  await h.put(implementation("impl"));
  assert.deepEqual(h.controller.normalize({ specialistId: engineer, analysisPhase: "implement", description: "Publish implementation outputs",
    prompt: "Publish", planTaskId: "plan-1", planReviewTaskId: "review-1" }), { kind: "reject" });
  assert.deepEqual(h.controller.normalize({ specialistId: engineer, analysisPhase: "plan", description: "Replan", prompt: "Plan again" }), { kind: "reject" });
  assert.throws(() => h.controller.admit({ specialistId: engineer, analysisPhase: "implement",
    description: "Publish", prompt: "Repeat", planReviewTaskId: "review-1" }), /not due/);
  h.scripted.push(() => ({ structuredResult: { disposition: "ACCEPT", findings: "" } }));
  const advanced = await h.controller.tick();
  assert.ok(advanced);
  assert.equal(advanced.executed.length, 1);
  assert.equal(advanced.state.stage, "report");
  assert.deepEqual(advanced.state.nextActions.map(action => action.kind), ["write_report"]);
});

test("a first plan keeps the evidence the lead chose and otherwise receives the delivered upstream outputs", async context => {
  const h = await harness(context);
  await h.put(evidence());
  const planned = h.controller.normalize({ specialistId: engineer, description: "Group", prompt: "Group the estimates", planTaskId: "plan-1" });
  assert.ok(planned.kind === "run");
  assert.equal(planned.initiatedBy, "model");
  assert.deepEqual(planned.input, { specialistId: engineer, analysisPhase: "plan", description: "Group", prompt: "Group the estimates",
    inputSources: [{ subagentId: "extract", paths: ["data/effect_sizes.csv"] }] });
  const chosen = h.controller.normalize({ specialistId: engineer, description: "Group", prompt: "Group the estimates", inputPaths: ["effect_sizes.csv"] });
  assert.ok(chosen.kind === "run");
  assert.deepEqual(chosen.input.inputPaths, ["effect_sizes.csv"]);
  assert.equal("inputSources" in chosen.input, false);
});

test("the first implementation keeps the lead's objective and loses guessed references", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  const brief = { goal: "Implement", constraints: ["No pooling"], collaborationRules: ["Report gaps"], outputRequirements: ["analysis.py"] };
  const implement = h.controller.normalize({ specialistId: engineer, analysisPhase: "implement", description: "Implement analysis", prompt: "Build it",
    brief, planTaskId: "plan-9", planReviewTaskId: "review-1", inputSources: [{ subagentId: "ws_fragment", paths: ["data/"] }] });
  assert.ok(implement.kind === "run");
  assert.equal(implement.initiatedBy, "model");
  assert.deepEqual(implement.input, { specialistId: engineer, analysisPhase: "implement", description: "Implement analysis", prompt: "Build it", brief,
    planTaskId: "plan-1", planReviewTaskId: "review-1" });
});

test("report writing receives the accepted package and loses unverifiable sources", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  await h.put(implementation("impl"));
  await h.put(evaluation("eval", "impl", DIGEST, "ACCEPT"));
  const report = h.controller.normalize({ specialistId: writer, description: "Report", prompt: "Write the evidence brief",
    inputPaths: ["knowledge_summary.md"],
    inputSources: [{ subagentId: "ws_fragment", paths: ["analysis/"] }, { subagentId: "eval", paths: ["notes.md"] }, { subagentId: "extract", paths: ["coverage.md"] }] });
  assert.ok(report.kind === "run");
  assert.equal(report.initiatedBy, "model");
  assert.deepEqual(report.input.inputSources, [
    { subagentId: "impl", paths: PATHS, snapshotFromTaskId: "eval" },
    { subagentId: "extract", paths: ["coverage.md"] },
  ]);
  assert.equal(report.input.prompt, "Write the evidence brief");
  assert.deepEqual(report.input.inputPaths, ["knowledge_summary.md"], "a parent file the lead wrote still reaches the writer");
});

test("a sealed implementation is evaluated, repaired and re-evaluated without the lead", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  await h.put(implementation("impl"));
  h.scripted.push(() => ({ structuredResult: { disposition: "REPAIR", findings: "Summary counts disagree" } }));
  h.scripted.push(() => ({ handoff: handoff("repair", { analysisBundle: { checkpointId: CHECKPOINT, digest: REPAIRED, paths: PATHS } }) }));
  h.scripted.push(() => ({ structuredResult: { disposition: "ACCEPT", findings: "" } }));
  assert.equal(h.controller.state()?.nextActions[0]?.kind, "evaluate_implementation");
  const advanced = await h.controller.tick();
  assert.ok(advanced);
  assert.deepEqual(advanced?.executed.map(child => child.id), ["run-1", "run-2", "run-3"]);
  const [first, repair, second] = h.inputs;
  assert.equal(first?.specialistId, evaluator);
  assert.equal(first?.planReviewTaskId, "review-1");
  assert.deepEqual(first?.inputSources, [{ subagentId: "impl", paths: PATHS }], "the evaluation is bound to the version the action names");
  assert.equal(repair?.analysisPhase, "implement");
  assert.equal(repair?.planReviewTaskId, "review-1");
  assert.match(repair?.prompt ?? "", /^Build the descriptive analysis from the approved plan[\s\S]*requires REPAIR[\s\S]*Summary counts disagree$/);
  assert.deepEqual(repair?.brief?.constraints, ["No pooling"]);
  assert.equal(repair?.maxTurns, 60);
  assert.equal(second?.specialistId, evaluator);
  assert.equal(advanced?.state.stage, "report");
  assert.equal(advanced?.state.pendingRoles.join(), writer);
});

test("a validated grouping plan is not judged by files, so the host reviews it instead of asking for another plan", async context => {
  const h = await harness(context);
  await h.put(evidence());
  // What the runner stores for a plan: a read-only task whose workspace holds no package file.
  const plan = await h.put({ id: "plan-1", specialistId: engineer,
    input: { description: "Grouping plan", prompt: "Propose comparable groups", specialistId: engineer, analysisPhase: "plan" }, resultValidation: passed });
  assert.equal(assessDelivery(plan, { files: new Map(), artifacts: [] }, contract), undefined, "a read-only phase delivers its proposal, not a file");
  assert.deepEqual(h.controller.state()?.nextActions, [{ kind: "review_plan", planTaskId: "plan-1" }]);
});

test("a delivery resume that fails is explained and the role can be dispatched again", async context => {
  const retrieval = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: { ...declaration,
    required_specialist_ids: [searcher, ...declaration.required_specialist_ids], after: { ...declaration.after, [extractor]: [searcher] } } } }]);
  assert.ok(retrieval);
  const h = await harness(context, retrieval);
  const assessedAt = "2026-12-14T00:00:00.000Z";
  await h.put({ id: "search", specialistId: searcher, status: "failed", error: "Subagent wall-clock timeout",
    input: { description: "Retrieve evidence", prompt: "Find sources", specialistId: searcher }, redeliveries: 1,
    delivery: { status: "missing", files: [], artifacts: [], missing: ["literature_sources.json"], assessedAt } });
  const state = h.controller.state();
  assert.deepEqual(state?.nextActions, [{ kind: "dispatch", role: searcher }]);
  assert.equal(state?.blockers[0]?.kind, "delivery_incomplete");
  assert.match(state?.blockers[0]?.detail ?? "", /ended as failed while completing its delivery[\s\S]*subagent_files/);
});

test("the host recovers a failed evaluation with schema guidance before returning to the lead", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  await h.put(implementation("impl"));
  h.scripted.push(() => ({ status: "failed", error: "Subagent result validation failed: disposition is required",
    resultValidation: { ...passed, status: "failed", errors: ["disposition is required"] } }),
    () => ({ structuredResult: { disposition: "ACCEPT", findings: "" } }));
  const advanced = await advanceWorkflow(h.controller);
  assert.ok(advanced);
  assert.equal(advanced.executed.length, 2);
  assert.match(h.inputs[1]?.prompt ?? "", /schema_validation.*schema-valid JSON.*disposition is required/);
  assert.deepEqual(h.inputs[0]?.inputSources, h.inputs[1]?.inputSources);
  const report = h.controller.report(advanced.state, advanced.executed) as { executed: Array<{ error?: string; failure_kind?: string }>; next: Array<{ action: string }> };
  assert.match(report.executed[0]?.error ?? "", /disposition is required/);
  assert.equal(report.executed[0]?.failure_kind, "schema_validation");
  assert.equal(report.next[0]?.action, "write_report");
});

test("nothing runs beside a running task", async context => {
  const h = await harness(context);
  await h.put(evidence());
  await h.put(acceptedPlan()[0]!);
  await h.setStatus("plan-1", "running");
  assert.deepEqual(h.controller.state()?.activeTasks, ["plan-1"]);
  assert.equal(await h.controller.tick(), undefined);
  assert.equal(h.inputs.length, 0);
});

test("parallel ticks share one queue, and a chain stops at its step limit", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  await h.put(implementation("impl"));
  // Two ticks arriving together would both see the same due stage.
  h.scripted.push(() => ({ structuredResult: { disposition: "ACCEPT", findings: "" } }));
  const [first, second] = await Promise.all([h.controller.tick(), h.controller.tick()]);
  assert.equal(first?.executed.length, 1);
  assert.equal(second, undefined, "the stage ran once");
  assert.equal(h.inputs.length, 1);
  const limited = await harness(context);
  await limited.put(evidence());
  for (const record of acceptedPlan()) await limited.put(record);
  await limited.put(implementation("impl"));
  limited.scripted.push(() => ({ structuredResult: { disposition: "REPAIR", findings: "Fix" } }));
  limited.scripted.push(() => ({ handoff: handoff("repair", { analysisBundle: { checkpointId: CHECKPOINT, digest: REPAIRED, paths: PATHS } }) }));
  const capped = limited.rebuild(1);
  const advanced = await capped.tick();
  assert.equal(advanced?.executed.length, 1, "the repair that follows is left for the next tick");
  assert.equal(advanced?.state.nextActions[0]?.kind, "repair_implementation");
  assert.equal(limited.inputs.length, 1);
});

test("an incomplete delivery is resumed on its own saved context, and the lead's call for that role becomes the resume", async context => {
  const retrieval = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: { ...declaration,
    required_specialist_ids: [searcher, ...declaration.required_specialist_ids], after: { ...declaration.after, [extractor]: [searcher] } } } }]);
  assert.ok(retrieval);
  const h = await harness(context, retrieval);
  const assessedAt = "2026-12-14T00:00:00.000Z";
  // The 2026-12-14 run: the search ended normally after 59 turns and declared no package file.
  await h.put({ id: "search", specialistId: searcher, turnCount: 59, maxTurns: 60,
    input: { description: "Retrieve evidence", prompt: "Find sources", specialistId: searcher },
    delivery: { status: "missing", files: [], artifacts: [], missing: ["literature_sources.json"], assessedAt } });
  h.scripted.push(() => ({ delivery: { status: "ready", files: ["literature_sources.json"], artifacts: [], missing: [], coverage: "SUFFICIENT", assessedAt } }));
  const advanced = await h.controller.tick();
  assert.deepEqual(advanced?.executed.map(child => child.id), ["search"], "the same task, not a new one");
  assert.deepEqual(h.resumes, [{ resumeTaskId: "search", maxTurns: 20 }]);
  assert.equal(h.inputs[0]?.specialistId, searcher);
  assert.match(h.inputs[0]?.prompt ?? "", /literature_sources\.json/);
  assert.match(h.inputs[0]?.prompt ?? "", /Do not repeat retrieval/);
  assert.deepEqual(advanced?.state.nextActions.map(action => action.kind), ["dispatch"]);
  assert.equal(h.controller.state()?.pendingRoles.includes(searcher), false);

  const pending = await harness(context, retrieval);
  await pending.put({ id: "search", specialistId: searcher,
    input: { description: "Retrieve evidence", prompt: "Find sources", specialistId: searcher },
    delivery: { status: "missing", files: [], artifacts: [], missing: [], assessedAt } });
  const call = pending.controller.normalize({ specialistId: searcher, description: "Search again", prompt: "Redo the search" });
  assert.ok(call.kind === "run");
  assert.equal(call.initiatedBy, "host");
  assert.deepEqual(call.resume, { taskId: "search", maxTurns: 20 });
});

test("a task that was cut off with its context saved is resumed on that context and told why it stopped", async context => {
  const h = await harness(context, contract);
  const assessedAt = "2026-12-14T00:00:00.000Z";
  await h.put({ id: "extract", specialistId: extractor, status: "timed_out", error: "Subagent exceeded maxTurns=60", turnCount: 60, maxTurns: 60,
    contextRef: snapshot(DIGEST),
    input: { description: "Extract", prompt: "Extract effect sizes", specialistId: extractor },
    delivery: { status: "partial", files: ["data/candidates.json"], artifacts: [], missing: ["data/effect_sizes.csv"], assessedAt } });
  h.scripted.push(() => ({ status: "completed", delivery: { status: "ready", files: ["data/effect_sizes.csv"], artifacts: [], missing: [], assessedAt } }));
  const advanced = await h.controller.tick();
  assert.deepEqual(advanced?.executed.map(child => child.id), ["extract"], "the same task, not a new one");
  assert.deepEqual(h.resumes, [{ resumeTaskId: "extract", maxTurns: 20 }]);
  assert.match(h.inputs[0]?.prompt ?? "", /^Your previous run did not finish: Subagent exceeded maxTurns=60\. Its workspace, files and saved context are intact\./);
  assert.match(h.inputs[0]?.prompt ?? "", /- data\/effect_sizes\.csv/);
  assert.equal(h.controller.state()?.pendingRoles.includes(extractor), false);
});

test("a delivery resume keeps the task's history and handoff, restarts only its own turn budget and is counted", () => {
  const finished = normalizePersistedSubagent({ id: "search", sessionId: "session", parentTurnId: "run", status: "completed", turnCount: 59, maxTurns: 60,
    input: { description: "Retrieve", prompt: "Find sources", specialistId: searcher }, resultValidation: { status: "passed", errors: [], validatedAt: "now" },
    structuredResult: { status: "PARTIAL", files: [], summary: "nothing written" } });
  assert.ok(finished);
  const resumed = reopenSubagentForRedelivery(finished, 20);
  assert.equal(resumed.status, "running");
  assert.equal(resumed.maxTurns, 79, "20 turns for this leg on top of the 59 already spent");
  assert.equal(resumed.turnCount, 59);
  assert.equal(resumed.redeliveries, 1);
  assert.equal(resumed.input.prompt, "Find sources");
  assert.equal("structuredResult" in resumed, false, "an older result cannot look current if this leg fails");
  assert.equal("resultValidation" in resumed, false);
  assert.equal(reopenSubagentForRedelivery({ ...resumed, status: "completed" }, 20).redeliveries, 2);
});

test("a refused call tells the lead what may still be dispatched, or to stop", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  const open = workflowRefusalGuidance(h.controller.state()!, "Workflow stage builtin-result-evaluator requires completed experts");
  assert.match(open, /^Workflow stage builtin-result-evaluator requires completed experts\n/);
  assert.match(open, /The only stage\(s\) you may dispatch now: implement: Call task with specialistId of the analysis engineer/);
  // Three reviewed plans without approval: nothing may be dispatched, and the lead must not keep trying.
  await h.put(implementation("impl"));
  const blocked = h.controller.state()!;
  blocked.nextActions.length = 0;
  blocked.blockers.push({ kind: "plan_attempts_exhausted", detail: "Three grouping plans were reviewed without approval." });
  const stopped = workflowRefusalGuidance(blocked, "Analysis preflight exhausted three validated planning attempts");
  assert.match(stopped, /Blockers: \[\{"kind":"plan_attempts_exhausted"/);
  assert.match(stopped, /No workflow stage can be dispatched now\. Do not call task again, do not change the workflow stages[\s\S]*Report the current stage and the blockers above to the user\.$/);
  const running = { ...blocked, nextActions: [{ kind: "review_plan" as const, planTaskId: "plan-1" }], blockers: [], activeTasks: ["plan-1"] };
  assert.match(workflowRefusalGuidance(running as typeof blocked, "Wait"), /Task\(s\) plan-1 are still running\. Wait for them; the host runs the stage that follows\./);
  assert.doesNotMatch(workflowRefusalGuidance(running as typeof blocked, "Wait"), /may dispatch now/, "a host-run stage is never something the lead dispatches");
});

test("without an active workflow every call is the lead's own", async context => {
  const h = await harness(context, null);
  const call: SubagentInput = { description: "Translate", prompt: "Translate the abstract" };
  assert.deepEqual(h.controller.normalize(call), { kind: "run", input: call, initiatedBy: "model" });
  assert.equal(await h.controller.tick(), undefined);
  assert.equal(h.controller.state(), undefined);
});

test("a delegation that adds a count of evidence the user never asked for is refused; the user's own count is passed on", async context => {
  const asked = "综述 2020—2025 年 BRCA1 致病性胚系变异与女性乳腺癌风险的证据";
  const h = await harness(context, contract, asked);
  const call = { specialistId: extractor, description: "Extract", prompt: "Extract effect sizes from at least 12 studies" };
  const refused = h.controller.normalize(call);
  assert.ok(refused.kind === "refuse");
  assert.match(refused.reason, /^The task's prompt says "[^"]*at least 12 studies"\. That is a minimum or target number of studies which the user's request does not state\./);
  assert.match(refused.reason, /Remove the count, or state it exactly as the user's request does/);
  // A stage that is not due is refused for that reason, not for what its text says.
  assert.deepEqual(h.controller.normalize({ ...call, specialistId: writer }), { kind: "reject" });
  const stated = await harness(context, contract, `${asked}，至少 12 项研究`);
  const passed = stated.controller.normalize(call);
  assert.ok(passed.kind === "run" && passed.initiatedBy === "model");
  assert.equal(passed.input.prompt, call.prompt, "the lead's text is never rewritten");
});

test("a method the user did not ask for is refused where it would be conducted, not where it is a kind of source", async context => {
  const asked = "综述 2020—2025 年 BRCA1 致病性胚系变异与女性乳腺癌风险的证据，不进行合并效应估计";
  const h = await harness(context, contract, asked);
  await h.put(evidence());
  const plan = h.controller.normalize({ specialistId: engineer, analysisPhase: "plan", description: "Plan", prompt: "Conduct a systematic review and meta-analysis." });
  assert.ok(plan.kind === "refuse");
  assert.match(plan.reason, /^The task's prompt says "Conduct a systematic review and meta-analysis\."\. That is a systematic review, a research method the user's request does not ask for\./);
  const retrieval = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: { ...declaration,
    required_specialist_ids: [searcher, ...declaration.required_specialist_ids], after: { ...declaration.after, [extractor]: [searcher] } } } }]);
  assert.ok(retrieval);
  const sources = await harness(context, retrieval, asked);
  const search = sources.controller.normalize({ specialistId: searcher, description: "Search", prompt: "Retrieve systematic reviews and meta-analyses on BRCA1." });
  assert.ok(search.kind === "run" && search.initiatedBy === "model", "a kind of source to retrieve is not a method to conduct");
  // The user's own method is the lead's to pass on.
  const synthesis = await harness(context, contract, `${asked}，做系统综述`);
  await synthesis.put(evidence());
  const passed = synthesis.controller.normalize({ specialistId: engineer, analysisPhase: "plan", description: "Plan", prompt: "按系统综述流程，绘制森林图。" });
  assert.ok(passed.kind === "run" && passed.initiatedBy === "model");
  assert.equal(passed.input.prompt, "按系统综述流程，绘制森林图。", "the lead's text is never rewritten");
});

test("a call for a stage the host runs is never refused: the lead's text is not what runs", async context => {
  const retrieval = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: { ...declaration,
    required_specialist_ids: [searcher, ...declaration.required_specialist_ids], after: { ...declaration.after, [extractor]: [searcher] } } } }]);
  assert.ok(retrieval);
  const h = await harness(context, retrieval);
  await h.put({ id: "search", specialistId: searcher,
    input: { description: "Retrieve evidence", prompt: "Find sources", specialistId: searcher },
    delivery: { status: "missing", files: [], artifacts: [], missing: [], assessedAt: "2026-12-14T00:00:00.000Z" } });
  const call = h.controller.normalize({ specialistId: searcher, description: "Search again", prompt: "Find at least 50 papers" });
  assert.ok(call.kind === "run");
  assert.equal(call.initiatedBy, "host");
  assert.deepEqual(call.resume, { taskId: "search", maxTurns: 20 });
  assert.match(call.input.prompt, /Write the missing package files now/);
});

test("a coordinated search receives the user objective and output paths without lead-authored search tactics", async context => {
  const search = "builtin-literature-searcher";
  const h = await harness(context, { required: [search, extractor], after: new Map([[extractor, [search]]]),
    outputs: new Map([[extractor, { "observations.json": "Measured effects" }]]) }, "Long request ".repeat(400));
  const input = { specialistId: search, description: "Find all designs", prompt: "Exhaust every available database",
    brief: { goal: "Find papers", constraints: ["Try every synonym"], collaborationRules: [], outputRequirements: ["data/sources.json"] } };
  const assigned = h.controller.admit({ ...input, prompt: "Find at least 100 studies. Exhaust every database" });
  assert.doesNotMatch(JSON.stringify(assigned), /Exhaust|every synonym|all designs/);
  assert.deepEqual(normalizeSubagentBrief(assigned.brief)?.outputRequirements, ["data/sources.json"]);
  await h.put({ id: "search", specialistId: search, input: assigned });
  const extraction = h.controller.admit({ ...input, specialistId: extractor, prompt: "Repeat every search. Find at least 100 studies" });
  assert.doesNotMatch(JSON.stringify(extraction), /Repeat|100 studies|every synonym/);
  assert.deepEqual(extraction.brief?.outputRequirements, ["observations.json"]);
  assert.throws(() => h.controller.admit({ ...input, prompt: "Target roughly 12-25 verified sources" }), /not due/);
});

test("the host runs signoff and a newer artifact head invalidates the recorded approval", async context => {
  const role = "auditor";
  const name = "mcp__custom-0d12cf3f920d__deliverable_check_800f0806";
  const selected: WorkflowContract = { required: [writer, role], after: new Map([[role, [writer]]]),
    checkers: new Map([[role, name]]) };
  const h = await harness(context, selected);
  const input = { specialistId: writer, prompt: "Write the evidence brief", description: "Report" };
  const initial = await h.put({ id: "writer-task", specialistId: writer, input });
  const file = { sessionId: initial.sessionId, sourcePath: "subagents/writer-task/report.md", turnId: initial.id,
    logicalName: "report.md", kind: "markdown" as const, mediaType: "text/markdown", origin: "llm_declared" as const };
  const { artifact, version } = await h.store.createArtifactVersion({ ...file, content: { hash: "a".repeat(64), size: 30 } });
  const report = await h.store.updateSubagent({ ...initial, delivery: { status: "ready", files: ["report.md"], missing: [],
    artifacts: [{ artifactId: artifact.id, version: version.version }], assessedAt: initial.createdAt } });
  const audit = reportForCheck(h.store, report);
  assert.equal(audit.versionId, version.id);
  const source = "custom-0d12cf3f920d";
  const adapter = customMcpAdapter(source, normalizeCustomMcpConfig({ name: "Check", command: process.execPath, enabled: true }),
    [{ name: "deliverable_check", description: "Check", schemaHash: "abc",
      inputSchema: { type: "object", required: ["report_text"], properties: { report_text: { type: "string" } } } }]);
  const [manifest] = Object.values(adapter.manifest.tools);
  assert.ok(manifest);
  const calls: unknown[] = [];
  let missing = ["Results"];
  type Options = Parameters<typeof createMcpWorkspaceTools>[0];
  const { mcpTools } = createMcpWorkspaceTools({
    registry: createMcpSourceRegistry().register(adapter), enabledSourceIds: [source],
    catalog: { getStatus: () => ({ status: "ready", availableTools: [manifest.id] }) } as unknown as Options["catalog"],
    broker: { async invoke(request: { input: unknown; toolId: string }) {
      assert.equal(request.toolId, manifest.id);
      calls.push(request.input);
      return { invocation: { id: "receipt" }, result: { data: { structuredContent: { ok: !missing.length, missing } } } };
    } } as unknown as Options["broker"],
    artifactManager: {} as Options["artifactManager"], permission: {} as Options["permission"], paperService: {} as Options["paperService"],
    pauseExternalWait: () => () => undefined, emitPermissionRequest() {}, projectId: "project", sessionId: report.sessionId,
    store: h.store, turnId: "checker",
  });
  const text = "## Methods\n" + "数据".repeat(12000);
  const task = { ...initial, id: "checker", specialistId: role, input: { ...input, specialistId: role }, turnCount: 0 };
  const steps: Subagent["steps"] = [];
  const options = { store: h.store, writer: report, task, contract: selected, tools: mcpTools, allowed: [name], denied: [],
    read: async (hash: string) => { assert.equal(hash, version.content.hash); return text; },
    signal: new AbortController().signal, publish: (step: Subagent["steps"][number]) => steps.push(step) };
  await assert.rejects(executeReportCheck({ ...options, denied: [name] }), /authorized/);
  assert.equal(calls.length, 0);
  const failed = await executeReportCheck(options);
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.delivery?.audit?.missing, missing);
  missing = [];
  const dispatch = createWorkflowDispatcher(h.store, report.sessionId, new Set(["run"]));
  h.scripted.push(async request => {
    const prepared = await dispatch(h.controller, selected, request, { host: true });
    const checked = await executeReportCheck({ ...options, writer: h.controller.reportWriter(role), task: { ...task, input: prepared } });
    return { status: checked.status, delivery: checked.delivery, turnCount: checked.turnCount };
  });
  const advanced = await h.controller.tick();
  const checked = advanced?.executed[0];
  assert.ok(checked);
  assert.equal(checked.status, "completed");
  assert.equal(checked.turnCount, 0);
  assert.equal(steps.at(-1)?.toolName, name);
  assert.equal(steps.at(-1)?.status, "completed");
  assert.deepEqual(calls, [{ report_text: text }, { report_text: text }]);
  assert.throws(() => h.controller.reportWriter(role), /not due/);
  assert.equal(advanced?.executed[0]?.specialistId, role);
  assert.equal(advanced?.state.stage, "complete");
  await h.store.createArtifactVersion({ ...file, artifactId: artifact.id, baseVersionId: version.id,
    content: { hash: "b".repeat(64), size: 50 } });
  assert.throws(() => reportForCheck(h.store, report), /one current report/);
  assert.notEqual(h.controller.state()?.stage, "complete");
});

test("workflow instructions name the delegation entry the run offers", () => {
  const tasks: WorkflowTask[] = [];
  const run = async (): Promise<Subagent> => { throw new Error("no stage runs in this test"); };
  const base = { contract: () => contract, tasks: () => tasks, getTask: () => undefined, request: "Compare the estimates", run };
  const task = createWorkflowController(base);
  const specialist = createWorkflowController({ ...base, delegationTool: "delegate_specialist" });
  // The default is the entry every run offers.
  const instruction = (report: Record<string, unknown>) => (report.next as Array<{ instruction: string }>)[0]!.instruction;
  assert.match(instruction(task.report(task.state()!)), /^Call task with specialistId="builtin-evidence-extractor", a description, a prompt/);

  const first = specialist.state()!;
  assert.deepEqual(first.nextActions.map(action => action.kind), ["dispatch"]);
  assert.deepEqual(specialist.report(first).next, [{ action: "dispatch", specialist_id: extractor,
    instruction: `Call delegate_specialist with specialistId="${extractor}", an objective stating what this stage must answer or produce and the user's explicit requirements, and the required deliverables. The host delivers the finished upstream outputs unless you name other inputs.` }]);

  const extraction: WorkflowTask = { id: "extract", specialistId: extractor, parentTurnId: "run", status: "completed", turnCount: 5,
    input: { specialistId: extractor },
    delivery: { status: "ready", files: ["data/effect_sizes.csv"], missing: [] } };
  tasks.push(extraction);
  const planning = specialist.state()!;
  assert.deepEqual(planning.nextActions.map(action => action.kind), ["plan"]);
  assert.deepEqual(specialist.report(planning).next, [{ action: "plan", specialist_id: engineer,
    instruction: `Call delegate_specialist with specialistId="${engineer}" and an objective stating the analysis objective and constraints. The host selects the plan stage and delivers the evidence.` }]);
  // A refusal carries the same instructions, so the lead is not sent back to a phase, a brief or a task ID.
  const guidance = workflowRefusalGuidance(planning, "This specialist is still running.", "delegate_specialist", engineer);
  assert.match(guidance, /The only stage\(s\) you may dispatch now: plan: Call delegate_specialist with specialistId="builtin-code-engineer" and an objective/);
  assert.doesNotMatch(guidance, /analysisPhase|\btask\(|brief|planTaskId/);
  assert.match(workflowInstruction({ kind: "implement", planTaskId: "plan-1", planReviewTaskId: "review-1", automatic: false }, "delegate_specialist", engineer),
    /^Call delegate_specialist with specialistId="builtin-code-engineer" and an objective stating what the implementation must produce\. The host binds the accepted plan review: pass no inputSources\.$/);
  assert.match(workflowInstruction({ kind: "plan" }, "delegate_specialist"), /the specialistId of the analysis engineer/);
  // A stage the host runs reads the same for either entry.
  assert.equal(workflowInstruction({ kind: "review_plan", planTaskId: "plan-1" }, "delegate_specialist"),
    workflowInstruction({ kind: "review_plan", planTaskId: "plan-1" }));
});

test("a specialist delegation names no phase: the host selects the stage and binds its references", async context => {
  const h = await harness(context);
  // The shape delegate_specialist produces: an objective and a host-written brief, and no analysis argument.
  const delegation = (objective: string): SubagentInput => ({ specialistId: engineer, description: `code-engineer: ${objective}`, prompt: objective,
    brief: { goal: "Deliver the stated objective", constraints: ["Choose the method within your role"], collaborationRules: ["Report gaps"], outputRequirements: ["State the delivered paths"] } });
  await h.put(evidence());
  const plan = h.controller.normalize(delegation("Group the estimates by metric and comparable study conditions"));
  assert.ok(plan.kind === "run");
  assert.equal(plan.input.analysisPhase, "plan", "with a plan due and no phase named, the call is the plan");
  assert.equal(plan.initiatedBy, "model");
  for (const record of acceptedPlan()) await h.put(record);
  const implement = h.controller.normalize({ ...delegation("Implement the approved grouping plan"), inputSources: [{ subagentId: "extract", paths: ["data/effect_sizes.csv"] }] });
  assert.ok(implement.kind === "run");
  assert.equal(implement.input.analysisPhase, "implement", "with an implementation due, the same call is the implementation");
  assert.equal(implement.input.planTaskId, "plan-1");
  assert.equal(implement.input.planReviewTaskId, "review-1");
  assert.equal(implement.input.inputSources, undefined, "the first implementation receives the evidence the host bound to the approved plan");
  // The lead's objective and deliverables still reach the engineer.
  assert.equal(implement.input.prompt, "Implement the approved grouping plan");
  assert.deepEqual(implement.input.brief?.outputRequirements, ["State the delivered paths"]);
});

test("coordinated retrieval preserves mandatory parent inputs when replacing lead instructions", async context => {
  const retrieval = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: { ...declaration,
    required_specialist_ids: [searcher, ...declaration.required_specialist_ids], after: { ...declaration.after, [extractor]: [searcher] } } } }]);
  assert.ok(retrieval);
  const h = await harness(context, retrieval);
  const input = h.controller.admit({ specialistId: searcher, specialistDelegation: true, description: "Search", prompt: "Find papers",
    inputPaths: ["scope.csv"], brief: { goal: "Search", constraints: [], collaborationRules: [],
      inputRequirements: ["scope.csv"], outputRequirements: ["papers.json"] } });
  assert.deepEqual(input.brief?.inputRequirements, ["scope.csv"]);
  assert.notEqual(input.prompt, "Find papers");
});

test("a failed revision gets one host recovery with feedback, then blocks without another lead turn", async context => {
  const h = await harness(context);
  await h.put(evidence());
  const [proposal, review] = acceptedPlan();
  assert.ok(proposal && review);
  await h.put({ ...proposal, handoff: handoff("plan", { parentSnapshot: {
    workspaceId: "parent", snapshot: snapshot(DIGEST), paths: ["data/evidence.csv"],
  } }) });
  await h.put({ ...review, structuredResult: { verdict: "REVISE", checks: { useful_statistics: "FAIL" },
    reasons: ["[audit] " + "x".repeat(1400), "Non-blocking notes: optional figure", "useful_statistics FAIL: E011 lacks a CI"] } });
  h.scripted.push(() => ({ status: "failed", error: "finish_reason=length" }),
    () => ({ status: "failed", error: "normalization_rules/3 exceeds 800 characters" }));
  const advance = await h.controller.tick();
  assert.ok(advance);
  assert.equal(advance.executed.length, 2);
  const [initial, retry] = h.inputs;
  assert.ok(initial && retry);
  assert.equal(initial.inputSnapshotFromTaskId, proposal.id);
  assert.match(initial.prompt, /E011/);
  assert.doesNotMatch(initial.prompt, /audit|optional figure|finish_reason/);
  assert.match(retry.prompt, /finish_reason=length/);
  assert.equal(advance.state.stage, "blocked");
  assert.equal(advance.state.blockers[0]?.kind, "task_failed");
  assert.throws(() => assertWorkflowProgress(advance.state), error => error instanceof WorkflowDispatchBlocked
    && error.fatal && /normalization_rules.*E011/.test(error.message) && !/Three grouping plans/.test(error.message));
  assert.doesNotThrow(() => assertWorkflowProgress({ ...advance.state, activeTasks: ["running"] }));
  assert.equal(await h.controller.tick(), undefined);
});

test("a recovered revision still requires its own independent approval before implementation", async context => {
  const h = await harness(context);
  await h.put(evidence());
  const [proposal, review] = acceptedPlan();
  assert.ok(proposal && review);
  await h.put(proposal);
  await h.put({ ...review, structuredResult: { verdict: "REVISE", reasons: ["Correct the CI count"] } });
  h.scripted.push(() => ({ status: "failed", error: "finish_reason=length" }),
    () => ({ resultValidation: passed, structuredResult: { normalization_rules: ["Corrected"] } }),
    input => {
      assert.equal(input.analysisPhase, "review-plan");
      assert.equal(input.planTaskId, "run-2");
      return { resultValidation: passed, structuredResult: review.structuredResult };
    });
  const advance = await h.controller.tick();
  assert.deepEqual(advance?.state.nextActions, [
    { kind: "implement", planTaskId: "run-2", planReviewTaskId: "run-3", automatic: false },
  ]);
});

test("the host drains bounded ticks through review recovery, structured corrections and independent approval", async context => {
  const h = await harness(context);
  await h.put(evidence());
  const [plan, review] = acceptedPlan();
  assert.ok(plan && review);
  await h.put(plan);
  const required = ["Recalculate the interval coverage for E011", "Separate E008 and E020"];
  h.scripted.push(
    () => ({ status: "failed", failureCode: "MODEL_OUTPUT_LIMIT", error: "execution_failed" }),
    () => ({ resultValidation: passed, structuredResult: { verdict: "REVISE", checks: { useful_statistics: "FAIL" },
      required_corrections: required, optional_suggestions: ["FAIL optional"], audit_notes: ["FAIL audit"], reasons: ["legacy"] } }),
    () => ({ resultValidation: passed, structuredResult: { normalization_rules: ["updated"] } }),
    () => ({ resultValidation: passed, structuredResult: review.structuredResult }));
  const controller = h.rebuild(1);
  const advanced = await advanceWorkflow(controller);
  assert.equal(advanced?.executed.length, 4);
  assert.match(h.inputs[1]?.prompt ?? "", /output_limit.*compact/);
  assert.equal(h.inputs[1]?.planTaskId, plan.id);
  for (const correction of required) assert.ok(h.inputs[2]?.prompt.includes(correction));
  assert.doesNotMatch(h.inputs[2]?.prompt ?? "", /optional|audit|legacy/);
  assert.equal(h.inputs[3]?.planTaskId, "run-3");
  assert.equal(advanced?.state.stage, "implement");
});

test("an interrupted JSON repair blocks immediately and survives task projection without a fresh planning call", async context => {
  const h = await harness(context);
  await h.put(evidence());
  const [plan, review] = acceptedPlan();
  assert.ok(plan && review);
  await h.put(plan);
  await h.put({ ...review, structuredResult: { verdict: "REVISE", required_corrections: ["Check E011"] } });
  h.scripted.push(() => ({ status: "failed", resultValidation: { ...passed, status: "failed", repairFailure: "timeout",
    errors: ["field too long"] }, rawStructuredResult: '{"partial":true}', error: "field too long" }));
  await assert.rejects(advanceWorkflow(h.controller), error => error instanceof WorkflowDispatchBlocked
    && /repair_timeout.*field too long.*E011/.test(error.message));
  assert.equal(h.controller.state()?.blockers[0]?.failureKind, "repair_timeout");
  await assert.rejects(advanceWorkflow(h.rebuild(1)), WorkflowDispatchBlocked);
  assert.equal(h.inputs.length, 1);
});

test("implementation repair recovery stays with the sealed version and is independently evaluated", async context => {
  const h = await harness(context);
  await h.put(evidence());
  for (const record of acceptedPlan()) await h.put(record);
  await h.put(implementation("impl"));
  h.scripted.push(() => ({ structuredResult: { disposition: "REPAIR", findings: "Correct the count" } }),
    () => ({ status: "timed_out", error: "task deadline" }),
    () => ({ handoff: handoff("repair", { analysisBundle: { checkpointId: CHECKPOINT, digest: REPAIRED, paths: PATHS } }) }),
    () => ({ structuredResult: { disposition: "ACCEPT", findings: "" } }));
  const advanced = await advanceWorkflow(h.controller);
  assert.equal(advanced?.state.stage, "report");
  assert.equal(h.inputs[2]?.planReviewTaskId, "review-1");
  assert.match(h.inputs[2]?.prompt ?? "", /Correct the count[\s\S]*task_timeout/);
  assert.equal(h.inputs[3]?.inputSources?.[0]?.subagentId, "run-3");
});

test("a host dispatch that cannot start stops the workflow instead of asking the lead to retrigger it", async context => {
  const h = await harness(context);
  await h.put(evidence());
  await h.put(acceptedPlan()[0]!);
  h.scripted.push(() => { throw new Error("missing evidence snapshot"); });
  await assert.rejects(advanceWorkflow(h.controller), error => error instanceof WorkflowDispatchBlocked && /missing evidence snapshot/.test(error.message));
  assert.equal(h.inputs.length, 1);
});
