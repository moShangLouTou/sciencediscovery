// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { WorkflowContract, WorkflowTask } from "./workflow-contract.js";
import { selectedWorkflowContract } from "./workflow-contract.js";
import { automaticAction, deriveWorkflowState, workflowCompletionFeedback } from "./workflow-state.js";

import { createTest } from "../../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const searcher = "builtin-literature-searcher";
const extractor = "builtin-evidence-extractor";
const engineer = "builtin-code-engineer";
const evaluator = "builtin-result-evaluator";
const writer = "builtin-report-writer";
const SCOPE = new Set(["run"]);
const CHECKS = ["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"];
const CONTRACT = { version: 1, required_specialist_ids: [searcher, extractor, engineer, evaluator, writer],
  after: { [extractor]: [searcher], [engineer]: [extractor], [evaluator]: [engineer], [writer]: [evaluator] },
  analysis_preflight: { engineer_id: engineer, reviewer_id: evaluator } };

function task(id: string, specialistId: string, extra: Partial<WorkflowTask> = {}): WorkflowTask {
  return { id, specialistId, input: { specialistId }, status: "completed", turnCount: 10, parentTurnId: "run", ...extra };
}
const ready = (id: string, role: string) => task(id, role, { delivery: { status: "ready", files: [`${id}.json`] } });
const plan = (id: string) => task(id, engineer, { input: { specialistId: engineer, analysisPhase: "plan" }, resultValidation: { status: "passed" } });
const review = (id: string, planId: string, verdict: "ACCEPT" | "REVISE", reasons: string[] = ["exposure contrast unclear"]) => task(id, evaluator, {
  input: { specialistId: evaluator, analysisPhase: "review-plan", planTaskId: planId }, resultValidation: { status: "passed" },
  decision: { verdict, reasons, checks: { ...Object.fromEntries(CHECKS.map(check => [check, "PASS"])), ...(verdict === "REVISE" ? { exposure: "FAIL" } : {}) } },
});
const implementation = (id: string, planId: string, reviewId: string) => task(id, engineer, {
  input: { specialistId: engineer, analysisPhase: "implement", planTaskId: planId, planReviewTaskId: reviewId },
  resultValidation: { status: "passed" }, delivery: { status: "ready", files: [], digest: `sha256:${id}`, fileCount: 16 },
});
/** A full evaluation is bound to the implementation version and the approval it judged. */
const evaluation = (id: string, target: WorkflowTask, disposition: string, findings = "Summary counts disagree with results tables") => task(id, evaluator, {
  input: { specialistId: evaluator, planTaskId: target.input.planTaskId, planReviewTaskId: target.input.planReviewTaskId },
  resultValidation: { status: "passed" },
  delivery: { implementationId: target.id, digest: `sha256:${target.id}`, disposition }, decision: { findings },
});
const contract = (required = CONTRACT.required_specialist_ids, after: Record<string, string[]> = CONTRACT.after): WorkflowContract => {
  const value = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: { ...CONTRACT, required_specialist_ids: required, after } } }]);
  assert.ok(value);
  return value;
};
const next = (tasks: readonly WorkflowTask[], active: WorkflowContract = contract()) => deriveWorkflowState(active, tasks)?.nextActions[0];

const impl = implementation("impl", "plan-3", "review-3");
/** The accepted part of the 2026-12-14 TC-E2E-01 trajectory: retrieval, extraction, three plan reviews, one sealed implementation. */
function acceptedAnalysis(extra: WorkflowTask[] = []) {
  return [
    ready("search", searcher), ready("extract", extractor),
    plan("plan-1"), review("review-1", "plan-1", "REVISE"), plan("plan-2"), review("review-2", "plan-2", "REVISE"),
    plan("plan-3"), review("review-3", "plan-3", "ACCEPT"), impl, ...extra,
  ];
}

test("a completed task that delivered nothing is not a contribution and asks for one automatic resume", () => {
  const state = deriveWorkflowState(contract(), [task("search", searcher, { delivery: { status: "missing", files: [], missing: ["literature_sources.json"] } })]);
  assert.ok(state);
  assert.deepEqual(state.completed, []);
  assert.deepEqual(state.pendingRoles, [searcher, extractor, engineer, evaluator, writer]);
  assert.equal(state.stage, "delivery_incomplete");
  assert.deepEqual(state.nextActions, [{ kind: "redeliver", taskId: "search", role: searcher, missing: ["literature_sources.json"] }]);
  assert.equal(automaticAction(state.nextActions[0]!), true);
  const partial = deriveWorkflowState(contract(), [task("search", searcher, { delivery: { status: "partial", files: ["sources.json"], missing: ["source_notes.md"] } })]);
  assert.deepEqual(partial?.nextActions[0], { kind: "redeliver", taskId: "search", role: searcher, missing: ["source_notes.md"] });
});

test("a second incomplete delivery after the automatic resume is a blocker, not another resume", () => {
  const state = deriveWorkflowState(contract(), [task("search", searcher, { redeliveries: 1, delivery: { status: "missing", files: [], missing: [] } })]);
  assert.ok(state);
  assert.equal(state.stage, "blocked");
  assert.deepEqual(state.nextActions, []);
  assert.equal(state.blockers[0]?.kind, "delivery_incomplete");
});

test("a task that was cut off with its context saved asks for one automatic resume; without it the role is dispatched again", () => {
  const cutOff = (extra: Partial<WorkflowTask> = {}) => task("search", searcher, { status: "timed_out", error: "Subagent exceeded maxTurns=60",
    delivery: { status: "partial", files: ["candidates.json"], missing: ["literature_sources.json"] }, contextSaved: true, ...extra });
  const state = deriveWorkflowState(contract(), [cutOff()]);
  assert.equal(state?.stage, "delivery_incomplete");
  assert.deepEqual(state?.nextActions, [{ kind: "redeliver", taskId: "search", role: searcher, missing: ["literature_sources.json"],
    interrupted: "Subagent exceeded maxTurns=60" }]);
  // Its context was never saved, so a resume would start over: the lead dispatches the role with its full budget.
  const cold = deriveWorkflowState(contract(), [cutOff({ contextSaved: false })]);
  assert.deepEqual(cold?.nextActions, [{ kind: "dispatch", role: searcher }]);
  assert.deepEqual(cold?.blockers, []);
  // A second interruption is a blocker, not another resume.
  const again = deriveWorkflowState(contract(), [cutOff({ status: "failed", redeliveries: 1 })]);
  assert.deepEqual(again?.nextActions, [{ kind: "dispatch", role: searcher }]);
  assert.equal(again?.blockers[0]?.kind, "delivery_incomplete");
  // A cancelled task is the user's decision and is never resumed.
  assert.deepEqual(deriveWorkflowState(contract(), [cutOff({ status: "cancelled" })])?.nextActions, [{ kind: "dispatch", role: searcher }]);
});

test("a task that was cut off after writing every requested output is reported, not resumed", () => {
  const state = deriveWorkflowState(contract(), [task("search", searcher, { status: "failed", contextSaved: true,
    delivery: { status: "ready", files: ["sources.json"], missing: [] } })]);
  assert.deepEqual(state?.nextActions, [{ kind: "dispatch", role: searcher }]);
  assert.equal(state?.blockers[0]?.kind, "delivery_incomplete");
  assert.match(state?.blockers[0]?.detail ?? "", /after writing every requested output[\s\S]*subagent_files/);
});

test("an explicit no-evidence conclusion counts as delivered and is reported; it does not switch off host-run stages", () => {
  const state = deriveWorkflowState(contract(), [task("search", searcher, { delivery: { status: "ready", files: [], coverage: "INSUFFICIENT" } })]);
  assert.ok(state);
  assert.equal(state.pendingRoles.includes(searcher), false);
  assert.equal(state.blockers[0]?.kind, "evidence_insufficient");
  assert.deepEqual(state.nextActions, [{ kind: "dispatch", role: extractor }], "the next stage is still the lead's decision");
  // Once the lead decides to continue, the review of its plan needs no decision and still runs by itself.
  const continued = deriveWorkflowState(contract(), [task("search", searcher, { delivery: { status: "ready", files: [], coverage: "INSUFFICIENT" } }),
    ready("extract", extractor), plan("plan-1")]);
  assert.equal(continued?.nextActions[0]?.kind, "review_plan");
  assert.equal(automaticAction(continued!.nextActions[0]!), true);
});

test("a no-evidence conclusion that a later delivery superseded is not reported", () => {
  // The 2026-12-14 23:58 run: one extraction concluded INSUFFICIENT with no file, a later one delivered the table.
  const state = deriveWorkflowState(contract(), [
    task("extract-1", extractor, { delivery: { status: "ready", files: [], coverage: "INSUFFICIENT" } }),
    task("extract-2", extractor, { delivery: { status: "ready", files: ["evidence_table.csv"], coverage: "PARTIAL" } }),
  ]);
  assert.deepEqual(state?.blockers, []);
  assert.equal(state?.nextActions.some(action => action.kind === "plan"), true, "the analysis may start on the delivered table");
  assert.equal(state?.nextActions.some(action => "role" in action && action.role === extractor), false, "the extraction is no longer owed");
});

test("records written before delivery contracts existed still count as finished", () => {
  const state = deriveWorkflowState(contract(), [task("search", searcher), ready("extract", extractor)]);
  assert.ok(state);
  assert.deepEqual(state.pendingRoles, [engineer, evaluator, writer]);
  assert.equal(state.blockers.length, 0);
});

test("a sealed implementation goes straight to full evaluation, whatever the lead tried after it", () => {
  // The real run then dispatched a publish task that failed before its first turn.
  const state = deriveWorkflowState(contract(), acceptedAnalysis([
    task("publish", engineer, { status: "failed", turnCount: 0, error: "Input source must be an existing independent subagent",
      input: { specialistId: engineer, analysisPhase: "implement", planTaskId: "plan-3", planReviewTaskId: "review-3" } }),
  ]));
  assert.ok(state);
  assert.equal(state.stage, "implementation_sealed");
  assert.deepEqual(state.pendingRoles, [evaluator, writer]);
  assert.deepEqual(state.nextActions, [{ kind: "evaluate_implementation", implementationId: "impl", digest: "sha256:impl", files: 16 }]);
  assert.ok(!state.nextActions.some(action => ["plan", "revise_plan", "implement"].includes(action.kind)));
});

test("REPAIR reuses the sealed implementation and its approval; ACCEPT hands the accepted version to the writer", () => {
  const repair = deriveWorkflowState(contract(), acceptedAnalysis([evaluation("eval-1", impl, "REPAIR")]));
  assert.ok(repair);
  assert.equal(repair.stage, "repair");
  assert.deepEqual(repair.nextActions, [{ kind: "repair_implementation", implementationId: "impl", evaluationId: "eval-1",
    planTaskId: "plan-3", planReviewTaskId: "review-3", findings: "Summary counts disagree with results tables" }]);
  const accepted = deriveWorkflowState(contract(), acceptedAnalysis([evaluation("eval-1", impl, "ACCEPT")]));
  assert.ok(accepted);
  assert.equal(accepted.stage, "report");
  assert.deepEqual(accepted.pendingRoles, [writer]);
  assert.deepEqual(accepted.nextActions, [{ kind: "write_report", role: writer, implementationId: "impl", digest: "sha256:impl", evaluationId: "eval-1" }]);
  assert.equal(automaticAction(accepted.nextActions[0]!), false);
});

/** One accepted plan and its sealed implementation: the shortest lineage a full evaluation can judge. */
function singlePlanAnalysis(extra: WorkflowTask[] = []) {
  const first = implementation("impl-1", "plan-1", "review-1");
  return { first, tasks: [ready("search", searcher), ready("extract", extractor),
    plan("plan-1"), review("review-1", "plan-1", "ACCEPT"), first, ...extra] };
}

test("REPLAN revises the plan with the evaluation's findings; BLOCKED is handed back", () => {
  const replan = singlePlanAnalysis([evaluation("eval-1", singlePlanAnalysis().first, "REPLAN", "Evidence cannot support the planned groups")]);
  assert.deepEqual(next(replan.tasks),
    { kind: "revise_plan", planTaskId: "plan-1", reviewTaskId: "review-1", evaluationId: "eval-1", reasons: ["Evidence cannot support the planned groups"] });
  const blocked = deriveWorkflowState(contract(), singlePlanAnalysis([evaluation("eval-1", singlePlanAnalysis().first, "BLOCKED", "Inputs missing")]).tasks);
  assert.deepEqual(blocked?.nextActions, []);
  assert.equal(blocked?.blockers[0]?.kind, "evaluation_blocked");
  // The three-proposal ceiling applies to revisions requested by an evaluation as well.
  const capped = deriveWorkflowState(contract(), acceptedAnalysis([evaluation("eval-1", impl, "REPLAN")]));
  assert.deepEqual(capped?.nextActions, []);
  assert.equal(capped?.blockers[0]?.kind, "plan_attempts_exhausted");
});

test("a repaired package is evaluated as a new version of the same approval", () => {
  const repair = implementation("impl-repair", "plan-3", "review-3");
  repair.delivery = { status: "ready", files: [], digest: "sha256:impl-repair", fileCount: 17 };
  const state = deriveWorkflowState(contract(), acceptedAnalysis([evaluation("eval-1", impl, "REPAIR"), repair]));
  assert.deepEqual(state?.nextActions, [{ kind: "evaluate_implementation", implementationId: "impl-repair", digest: "sha256:impl-repair", files: 17 }]);
});

test("plan review and revision run without the lead until the plan is accepted", () => {
  const knowledge = [ready("search", searcher), ready("extract", extractor)];
  assert.deepEqual(next(knowledge), { kind: "plan" });
  assert.equal(automaticAction(next(knowledge)!), false);
  assert.deepEqual(next([...knowledge, plan("plan-1")]), { kind: "review_plan", planTaskId: "plan-1" });
  const revised = next([...knowledge, plan("plan-1"), review("review-1", "plan-1", "REVISE")]);
  assert.deepEqual(revised, { kind: "revise_plan", planTaskId: "plan-1", reviewTaskId: "review-1", reasons: ["exposure contrast unclear"] });
  assert.equal(automaticAction(revised!), true);
  assert.deepEqual(next([...knowledge, plan("plan-1"), review("review-1", "plan-1", "ACCEPT")]),
    { kind: "implement", planTaskId: "plan-1", planReviewTaskId: "review-1", automatic: false });
});

test("exhausted plan revisions and repair rounds become blockers instead of another dispatch", () => {
  const exhaustedPlans = deriveWorkflowState(contract(), [ready("search", searcher), ready("extract", extractor),
    plan("plan-1"), review("review-1", "plan-1", "REVISE"), plan("plan-2"), review("review-2", "plan-2", "REVISE"),
    plan("plan-3"), review("review-3", "plan-3", "REVISE", ["singleton groups only"])]);
  assert.deepEqual(exhaustedPlans?.nextActions, []);
  assert.equal(exhaustedPlans?.blockers[0]?.kind, "plan_attempts_exhausted");
  assert.equal(exhaustedPlans?.blockers[0]?.failureKind, "scientific_revision");
  const rounds = [ready("search", searcher), ready("extract", extractor), plan("plan-1"), review("review-1", "plan-1", "ACCEPT")];
  const first = implementation("impl-1", "plan-1", "review-1");
  const second = implementation("impl-2", "plan-1", "review-1");
  const third = implementation("impl-3", "plan-1", "review-1");
  const two = [...rounds, first, evaluation("eval-1", first, "REPAIR"), second, evaluation("eval-2", second, "REPAIR")];
  assert.equal(next(two)?.kind, "repair_implementation", "two rounds still leave one repair");
  const state = deriveWorkflowState(contract(), [...two, third, evaluation("eval-3", third, "REPAIR")]);
  assert.deepEqual(state?.nextActions, []);
  assert.equal(state?.blockers[0]?.kind, "repair_rounds_exhausted");
});

test("a host-run stage that failed twice is reported instead of attempted a third time", () => {
  const base = [ready("search", searcher), ready("extract", extractor), plan("plan-1")];
  const failed = (id: string) => task(id, evaluator, { status: "failed", resultValidation: { status: "failed" },
    input: { specialistId: evaluator, analysisPhase: "review-plan", planTaskId: "plan-1" } });
  assert.equal(next([...base, failed("review-a")])?.kind, "review_plan");
  const state = deriveWorkflowState(contract(), [...base, failed("review-a"), failed("review-b")]);
  assert.deepEqual(state?.nextActions, []);
  assert.equal(state.blockers[0]?.kind, "task_failed");
});

test("REPLAN leads back to an implementation whose objective the host already has", () => {
  const { first, tasks } = singlePlanAnalysis();
  const state = deriveWorkflowState(contract(), [...tasks, evaluation("eval-1", first, "REPLAN"),
    plan("plan-2"), review("review-2", "plan-2", "ACCEPT")]);
  assert.deepEqual(state?.nextActions, [{ kind: "implement", planTaskId: "plan-2", planReviewTaskId: "review-2", automatic: true }]);
});

test("a running task is reported, and the completion check names the allowed steps", () => {
  const running = { ...plan("plan-1"), status: "running" as const };
  const state = deriveWorkflowState(contract(), [ready("search", searcher), ready("extract", extractor), running]);
  assert.deepEqual(state?.activeTasks, ["plan-1"]);
  const feedback = workflowCompletionFeedback(contract(), [task("search", searcher, { delivery: { status: "missing", files: [] } })], SCOPE);
  assert.match(feedback ?? "", /not completed: builtin-literature-searcher, builtin-evidence-extractor/);
  assert.match(feedback ?? "", /Current stage: delivery_incomplete/);
  assert.match(feedback ?? "", /Allowed next steps: complete the delivery of task search/);
  assert.equal(workflowCompletionFeedback(undefined, [], SCOPE), undefined);
});

test("the report and its designated checker finish the contract", () => {
  const base = acceptedAnalysis([evaluation("eval-1", impl, "ACCEPT")]);
  const report = task("report", writer, { delivery: { status: "ready", files: ["evidence_brief.md"], evaluationId: "eval-1", digest: "sha256:impl" } });
  const checker = "custom-checker";
  const extended = contract([...CONTRACT.required_specialist_ids, checker], { ...CONTRACT.after, [checker]: [writer] });
  assert.equal(workflowCompletionFeedback(contract(), [...base, report], SCOPE), undefined, "the built-in contract ends with the report");
  assert.deepEqual(deriveWorkflowState(extended, [...base, report])?.nextActions, [{ kind: "dispatch", role: checker }]);
  assert.equal(workflowCompletionFeedback(extended, [...base, report, task("check", checker)], SCOPE), undefined);
});

test("a dedicated checker must verify this writer's version and gets one targeted correction", () => {
  const report = ready("writer-1", writer);
  const checker = "format";
  const selected = { required: [writer, checker], after: new Map([[checker, [writer]]]), checkers: new Map([[checker, "deliverable_check"]]) };
  const check = task("audit", checker);
  const next = (tasks: WorkflowTask[]) => deriveWorkflowState(selected, tasks);
  assert.deepEqual(next([report, check])?.nextActions, [{ kind: "verify_report", role: checker, writerId: report.id }]);
  const audit = { writerId: report.id, artifactId: "report", versionId: "v1", hash: "sha256:1" };
  const passed = { ...check, turnCount: 0, delivery: { audit } };
  assert.equal(next([report, passed])?.stage, "complete");
  const revision = ready("writer-2", writer);
  assert.equal(next([report, revision, passed])?.stage, "signoff");
  const failed = task("failure", checker, { status: "failed", delivery: { audit: { ...audit, missing: ["Results"] } } });
  const unverified = task("transport", checker, { status: "failed", error: "deliverable_check reported missing sections (Results)" });
  assert.equal(next([report, unverified])?.stage, "signoff");
  assert.equal(next([report, failed])?.stage, "report_correction");
  const interrupted = task("interrupted", writer, { status: "timed_out", error: "writer deadline" });
  const blocker = next([report, failed, interrupted])?.blockers[0];
  assert.equal(blocker?.taskId, interrupted.id);
  assert.equal(blocker?.failureKind, "task_timeout");
  assert.equal(next([report, failed, revision])?.stage, "signoff");
  assert.equal(next([report, failed, revision, { ...failed, id: "second", delivery: { audit: { ...audit, writerId: revision.id, missing: ["Results"] } } }])?.stage, "blocked");
});
