// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { Subagent } from "@sciencediscovery/schema";
import type { WorkflowContract, WorkflowTask } from "./workflow-contract.js";
import { analysisPlanAttempts, contributions, delivered, workflowPlanAccepted, workflowRole } from "./workflow-contract.js";

/** One host-run chain stops here and reports its state, so a single task call stays bounded. */
export const WORKFLOW_AUTO_STEP_LIMIT = 8;
/** Engineer/evaluator rounds before an unaccepted analysis is handed back for a decision. */
export const WORKFLOW_MAX_REPAIR_ROUNDS = 3;
/** Two failed attempts at the same host-run stage mean a third identical attempt is not the answer. */
const MAX_AUTOMATIC_FAILURES = 2;
/** Automatic delivery resumes spent on one task before its owner decides. */
export const WORKFLOW_MAX_REDELIVERIES = 1;
/** Model turns in one delivery resume: enough to write and verify files from results already in context. */
export const WORKFLOW_REDELIVERY_MAX_TURNS = 20;

export type WorkflowBlockerKind = "plan_attempts_exhausted" | "repair_rounds_exhausted" | "evaluation_blocked"
  | "evidence_insufficient" | "delivery_incomplete" | "task_failed";

export type WorkflowFailureKind = "scientific_revision" | "output_limit" | "schema_validation" | "repair_timeout"
  | "repair_failed" | "task_timeout" | "cancelled" | "execution_failure";

export interface WorkflowBlocker {
  failureKind?: WorkflowFailureKind;
  kind: WorkflowBlockerKind;
  detail: string;
  role?: string;
  taskId?: string;
}

/** `automatic` stages need no model-authored objective; the host can run them as soon as they are the next step. */
export type WorkflowAction = { recovery?: { taskId: string; kind: WorkflowFailureKind; detail: string } } & (
  | { kind: "dispatch"; role: string }
  | { kind: "verify_report"; role: string; writerId: string }
  | { kind: "correct_report"; role: string; writerId: string; reason: string }
  | { kind: "plan" }
  | { kind: "implement"; planTaskId: string; planReviewTaskId: string; automatic: boolean }
  | { kind: "write_report"; role: string; implementationId: string; digest: string; evaluationId: string }
  | { kind: "review_plan"; planTaskId: string }
  | { kind: "revise_plan"; planTaskId: string; reasons: string[]; reviewTaskId?: string; evaluationId?: string }
  | { kind: "evaluate_implementation"; implementationId: string; digest: string; files: number }
  | { kind: "repair_implementation"; implementationId: string; evaluationId: string; planTaskId: string; planReviewTaskId: string; findings: string }
  | { kind: "redeliver"; taskId: string; role: string; missing: string[]; interrupted?: string });

export interface WorkflowState {
  /** Compact label such as `implementation_sealed`, or `complete` once every required role has delivered. */
  stage: string;
  /** Roles that still owe a contribution, in contract order. */
  pendingRoles: string[];
  /** Finished contributions, one per role at most. */
  completed: WorkflowTask[];
  activeTasks: string[];
  nextActions: WorkflowAction[];
  /** Reasons no stage can proceed without a decision. They never authorize a retry of the same step. */
  blockers: WorkflowBlocker[];
}

export function automaticAction(action: WorkflowAction): boolean {
  switch (action.kind) {
    case "verify_report":
    case "correct_report":
    case "review_plan":
    case "revise_plan":
    case "evaluate_implementation":
    case "repair_implementation":
    case "redeliver":
      return true;
    case "implement":
      return action.automatic;
    default:
      return false;
  }
}

type Phase = Subagent["input"]["analysisPhase"];
interface StageResult { actions: WorkflowAction[]; blockers: WorkflowBlocker[] }

/** Decode older gateway records at this boundary. Validation and repair outcomes have their own fields. */
export function workflowFailure(task: Pick<WorkflowTask, "status" | "error" | "failureCode" | "resultValidation">): WorkflowFailureKind {
  if (task.status === "cancelled") return "cancelled";
  if (task.resultValidation?.repairFailure === "timeout") return "repair_timeout";
  if (task.resultValidation?.repairFailure) return "repair_failed";
  if (task.resultValidation?.status === "failed") return "schema_validation";
  if (task.status === "timed_out") return "task_timeout";
  if (task.failureCode === "MODEL_OUTPUT_LIMIT" || /finish_reason=length|reached its output limit/i.test(task.error ?? "")) return "output_limit";
  return "execution_failure";
}

function taskFailed(role: string, task: WorkflowTask, label: string): WorkflowBlocker {
  const failureKind = workflowFailure(task);
  return { kind: "task_failed", failureKind, role, taskId: task.id,
    detail: `${label} task ${task.id} stopped (${failureKind}): ${task.error?.slice(0, 300) || task.status}. Retained outputs remain available.` };
}

/** A failed format repair already spent the local recovery budget. Never replay its evidence work. */
function schedule(stage: StageResult, action: WorkflowAction, failures: WorkflowTask[], role: string, label: string, limit = MAX_AUTOMATIC_FAILURES) {
  const last = failures.at(-1);
  if (!last) { stage.actions.push(action); return; }
  const kind = workflowFailure(last);
  if (failures.length >= limit || kind === "cancelled" || kind === "repair_timeout" || kind === "repair_failed") {
    stage.blockers.push(taskFailed(role, last, label));
    return;
  }
  stage.actions.push({ ...action, recovery: { taskId: last.id, kind, detail: last.error?.slice(0, 300) || last.status } });
}

/** Prefer explicit corrections, retaining unlabelled feedback from older reviewers when no checks are labelled. */
function reviewCorrections(reasons: string[]): string[] {
  const relevant = reasons.filter(reason => reason.trim() && !/^(?:\[audit\]|(?:further )?non[- ]blocking\b|optional\b)/i.test(reason.trim()));
  const explicit = (reason: string) => /\b(?:FAIL|UNCERTAIN|required correction|must fix)\b/i.test(reason);
  const corrections = relevant.filter(explicit);
  return corrections.length ? corrections : relevant;
}

/** Grouping plan, independent review, implementation, full evaluation and its repair loop form one lineage. */
function analysisStage(contract: WorkflowContract, tasks: readonly WorkflowTask[]): StageResult {
  const config = contract.analysisPreflight!;
  const of = (role: string, phase: Phase | undefined) => tasks.filter(task => workflowRole(task) === role && task.input.analysisPhase === phase);
  const ended = (task: WorkflowTask) => task.status !== "running";
  const validated = (task: WorkflowTask) => delivered(task) && task.resultValidation?.status === "passed";
  const actions: WorkflowAction[] = [];
  const blockers: WorkflowBlocker[] = [];
  const attempts = analysisPlanAttempts(contract, tasks);
  const plans = of(config.engineerId, "plan").filter(validated);
  const plan = plans.at(-1);
  if (!plan) {
    schedule({ actions, blockers }, { kind: "plan" }, of(config.engineerId, "plan").filter(ended), config.engineerId, "grouping plan", 3);
    return { actions, blockers };
  }
  const planReviews = of(config.reviewerId, "review-plan").filter(task => ended(task) && task.input.planTaskId === plan.id);
  const review = planReviews.filter(validated).at(-1);
  if (!review) {
    const failed = planReviews.filter(task => !validated(task));
    schedule({ actions, blockers }, { kind: "review_plan", planTaskId: plan.id }, failed, config.reviewerId, "plan review");
    return { actions, blockers };
  }
  function revise(previous: WorkflowTask, reviewed: WorkflowTask, reasons: string[], evaluationId?: string): StageResult {
    const required = reviewed.decision?.requiredCorrections;
    const corrections = evaluationId ? [...reasons] : required?.length ? [...required] : reviewCorrections(reasons);
    if (!corrections.length) {
      for (const [name, status] of Object.entries(reviewed.decision?.checks ?? {})) {
        if (status !== "PASS") corrections.push(`${name}: ${status}`);
      }
    }
    const perItem = Math.floor(1500 / Math.max(1, corrections.length));
    const details = corrections.map(item => item.length > perItem ? item.slice(0, perItem - 1) + "…" : item);
    const failures = tasks.slice(tasks.indexOf(previous) + 1).filter(task => workflowRole(task) === config.engineerId
      && task.input.analysisPhase === "plan" && ended(task) && !validated(task));
    if (plans.length >= 3) {
      blockers.push({ kind: "plan_attempts_exhausted", failureKind: "scientific_revision", role: config.engineerId,
        detail: `Grouping plan limit reached (${plans.length} validated plans, ${attempts.failed} failed attempts).` });
    } else {
      schedule({ actions, blockers }, { kind: "revise_plan", planTaskId: previous.id, reviewTaskId: reviewed.id,
        reasons: corrections, ...(evaluationId ? { evaluationId } : {}) }, failures, config.engineerId, "Grouping plan generation",
        attempts.failed >= 3 ? 1 : MAX_AUTOMATIC_FAILURES);
    }
    const blocker = blockers.at(-1);
    if (blocker && details.length) blocker.detail += ` Latest findings: ${details.join(" ")}`;
    return { actions, blockers };
  }
  if (!workflowPlanAccepted(review)) return revise(plan, review, review.decision?.reasons ?? []);
  const lineage = of(config.engineerId, "implement").filter(task => ended(task) && task.input.planReviewTaskId === review.id);
  const sealed = lineage.filter(task => delivered(task) && task.delivery?.digest).at(-1);
  const digest = sealed?.delivery?.digest;
  if (!sealed || !digest) {
    // A first implementation gets its objective from the model. After REPLAN the earlier objective still applies.
    const automatic = of(config.engineerId, "implement").some(delivered);
    const failed = lineage.filter(task => !delivered(task));
    schedule({ actions, blockers }, { kind: "implement", planTaskId: plan.id, planReviewTaskId: review.id, automatic },
      failed, config.engineerId, "implementation");
    return { actions, blockers };
  }
  const evaluations = of(config.reviewerId, undefined).filter(task => ended(task)
    && task.delivery?.implementationId === sealed.id && task.delivery.digest === digest);
  const decision = evaluations.filter(task => delivered(task) && task.delivery?.disposition).at(-1);
  const disposition = decision?.delivery?.disposition;
  if (!decision || !disposition) {
    // An evaluation that ended without a readable disposition decided nothing; it is a failed attempt.
    const failed = evaluations.filter(task => !delivered(task) || !task.delivery?.disposition);
    schedule({ actions, blockers }, { kind: "evaluate_implementation", implementationId: sealed.id, digest,
      files: sealed.delivery?.fileCount ?? sealed.delivery?.files?.length ?? 0 }, failed, config.reviewerId, "full result evaluation");
    return { actions, blockers };
  }
  const findings = decision.decision?.findings ?? "";
  switch (disposition) {
    case "REPAIR": {
      const rounds = of(config.reviewerId, undefined).filter(task => delivered(task) && task.delivery?.disposition === "REPAIR").length;
      const failedRepairs = lineage.slice(lineage.indexOf(sealed) + 1).filter(task => !delivered(task));
      if (rounds >= WORKFLOW_MAX_REPAIR_ROUNDS) {
        blockers.push({ kind: "repair_rounds_exhausted", role: config.reviewerId, taskId: decision.id,
          detail: `${rounds} repair rounds did not produce an accepted analysis. Latest findings: ${findings.slice(0, 1500)}` });
      } else schedule({ actions, blockers }, { kind: "repair_implementation", implementationId: sealed.id, evaluationId: decision.id,
        planTaskId: plan.id, planReviewTaskId: review.id, findings }, failedRepairs, config.engineerId, "implementation repair");
      return { actions, blockers };
    }
    case "REPLAN":
      return revise(plan, review, [findings], decision.id);
    case "ACCEPT":
      // The accepted evaluation is itself the reviewer's contribution; later roles follow from it.
      return { actions, blockers };
    default:
      blockers.push({ kind: "evaluation_blocked", role: config.reviewerId, taskId: decision.id,
        detail: `Evaluation ${decision.id} is ${disposition}. Resolve its findings before another evaluation: ${findings.slice(0, 1500)}` });
      return { actions, blockers };
  }
}

function stageLabel(actions: readonly WorkflowAction[], pendingRoles: readonly string[]): string {
  if (!pendingRoles.length) return "complete";
  const first = actions[0];
  if (!first) return "blocked";
  switch (first.kind) {
    case "plan": return "plan";
    case "review_plan": return "review";
    case "revise_plan": return "revise";
    case "implement": return "implement";
    case "evaluate_implementation": return "implementation_sealed";
    case "repair_implementation": return "repair";
    case "redeliver": return "delivery_incomplete";
    case "verify_report": return "signoff";
    case "correct_report": return "report_correction";
    case "write_report": return "report";
    case "dispatch": return `role:${first.role}`;
  }
}

/**
 * Derives the workflow position from task records alone. Nothing here is stored: the stage is
 * always recomputed from the same records every guard reads, so there is no second state to drift.
 * Tasks arrive in creation order, already limited to the request's continuation lineage.
 */
export function deriveWorkflowState(contract: WorkflowContract | undefined, tasks: readonly WorkflowTask[]): WorkflowState | undefined {
  if (!contract) return undefined;
  const completed = contributions(contract, tasks);
  const doneRoles = new Set(completed.map(workflowRole));
  const pendingRoles = contract.required.filter(role => !doneRoles.has(role));
  const ready = (role: string) => (contract.after.get(role) ?? []).every(dependency => doneRoles.has(dependency));
  const actions: WorkflowAction[] = [];
  const blockers: WorkflowBlocker[] = [];
  const config = contract.analysisPreflight;
  if (config && pendingRoles.some(role => role === config.engineerId || role === config.reviewerId) && ready(config.engineerId)) {
    const analysis = analysisStage(contract, tasks);
    actions.push(...analysis.actions);
    blockers.push(...analysis.blockers);
  }
  const evaluation = config ? completed.find(task => workflowRole(task) === config.reviewerId) : undefined;
  for (const role of pendingRoles.filter(ready)) {
    // The analysis lineage above owns the engineer and evaluator roles.
    if (config && (role === config.engineerId || role === config.reviewerId)) continue;
    const writer = completed.findLast(task => workflowRole(task) === "builtin-report-writer");
    if (writer && contract.checkers?.has(role)) {
      const failures = tasks.slice(tasks.indexOf(writer) + 1).filter(task => workflowRole(task) === role
        && (task.status === "failed" || task.status === "timed_out"));
      const last = failures.at(-1);
      const missing = last?.delivery?.audit?.missing;
      if (last && missing?.length && last.delivery?.audit?.writerId === writer.id) {
        const revisions = tasks.filter(task => workflowRole(task) === "builtin-report-writer" && delivered(task));
        const attempted = tasks.slice(tasks.indexOf(writer) + 1).findLast(task => workflowRole(task) === "builtin-report-writer");
        if (attempted) blockers.push(taskFailed("builtin-report-writer", attempted, "report correction"));
        else if (revisions.length >= 2) blockers.push(taskFailed(role, last, "report signoff"));
        else actions.push({ kind: "correct_report", role: "builtin-report-writer", writerId: writer.id, reason: JSON.stringify({ missingSections: missing }) });
      } else schedule({ actions, blockers }, { kind: "verify_report", role, writerId: writer.id }, failures, role, "report signoff");
      continue;
    }
    const stopped = (task: WorkflowTask) => task.status !== "completed" && task.status !== "running";
    const cutOff = (task: WorkflowTask) => task.status === "failed" || task.status === "timed_out";
    const incomplete = (task: WorkflowTask) => task.delivery?.status === "partial" || task.delivery?.status === "missing";
    const interrupted = tasks.findLast(task => workflowRole(task) === role && stopped(task) && (task.redeliveries ?? 0) > 0
      && task.delivery && task.delivery.status !== "ready");
    if (interrupted) {
      blockers.push({ kind: "delivery_incomplete", role, taskId: interrupted.id,
        detail: `Task ${interrupted.id} ended as ${interrupted.status} while completing its delivery. Its saved context and retained files remain: inspect subagent_files and name them in inputSources when dispatching ${role}, instead of repeating finished work.` });
    } else {
      // A task that was cut off keeps what it wrote. With its own context saved, one resume finishes the delivery.
      const recoverable = tasks.findLast(task => workflowRole(task) === role && cutOff(task) && incomplete(task) && task.contextSaved);
      const undelivered = tasks.findLast(task => workflowRole(task) === role && task.status === "completed" && incomplete(task));
      const due = recoverable ?? undelivered;
      if (due && (due.redeliveries ?? 0) < WORKFLOW_MAX_REDELIVERIES) {
        actions.push({ kind: "redeliver", taskId: due.id, role, missing: due.delivery?.missing ?? [],
          ...(due.status === "completed" ? {} : { interrupted: due.error ?? `it ended as ${due.status}` }) });
        continue;
      }
      if (due) {
        blockers.push({ kind: "delivery_incomplete", role, taskId: due.id,
          detail: `Task ${due.id} (${role}) ended without a complete delivery after an automatic resume. Missing: ${(due.delivery?.missing ?? []).join(", ") || "no package file"}. Decide whether to narrow the request or report the gap.` });
        continue;
      }
      const unconcluded = tasks.findLast(task => workflowRole(task) === role && cutOff(task) && task.delivery?.status === "ready");
      if (unconcluded) {
        blockers.push({ kind: "delivery_incomplete", role, taskId: unconcluded.id,
          detail: `Task ${unconcluded.id} ended as ${unconcluded.status} after writing every requested output. Its retained files remain: inspect subagent_files and name them in inputSources when dispatching ${role}, instead of repeating finished work.` });
      }
    }
    const accepted = role === "builtin-report-writer" && evaluation?.delivery?.implementationId && evaluation.delivery.digest;
    actions.push(accepted
      ? { kind: "write_report", role, implementationId: evaluation.delivery!.implementationId!, digest: evaluation.delivery!.digest!, evaluationId: evaluation.id }
      : { kind: "dispatch", role });
  }
  // Only what a role delivered last counts. An earlier task of the same role may have concluded INSUFFICIENT
  // and been superseded; on 2026-12-14 that stale conclusion disabled every host-run stage of the run.
  const current = new Map(completed.map(task => [workflowRole(task), task]));
  for (const task of current.values()) {
    if (task.delivery?.publication?.missing.length) {
      blockers.push({ kind: "delivery_incomplete", role: workflowRole(task), taskId: task.id,
        detail: `Missing requested publications: ${task.delivery.publication.missing.join(", ")}` });
    }
    if (task.delivery?.coverage === "INSUFFICIENT" && !task.delivery.files?.length) {
      blockers.push({ kind: "evidence_insufficient", role: workflowRole(task), taskId: task.id,
        detail: `${workflowRole(task)} task ${task.id} concluded that no usable evidence is available. Narrow the question, supply other sources, or report the gap; do not repeat the same request.` });
    }
  }
  // An explicit no-evidence conclusion is a decision for the lead at the next stage it authors. Once it
  // has decided to continue, the stages that follow still need no decision and still run by themselves.
  return {
    stage: !pendingRoles.length && blockers.some(item => item.kind === "delivery_incomplete") ? "blocked" : stageLabel(actions, pendingRoles),
    pendingRoles,
    completed,
    activeTasks: tasks.filter(task => task.status === "running").map(task => task.id),
    nextActions: actions,
    blockers,
  };
}

function describeAction(action: WorkflowAction): string {
  switch (action.kind) {
    case "verify_report": return `verify report from ${action.writerId} (host-run)`;
    case "correct_report": return `correct report from ${action.writerId} (host-run)`;
    case "dispatch": return `dispatch ${action.role} with its objective`;
    case "plan": return "dispatch the grouping plan to the engineer with the analysis objective";
    case "implement": return `implement the accepted plan (engineer)${action.automatic ? "; the host runs it" : " with an objective stating what it must produce"}`;
    case "write_report": return `dispatch ${action.role} with the report requirements; the host binds the accepted package`;
    case "review_plan": return `review grouping plan ${action.planTaskId} (host-run)`;
    case "revise_plan": return `revise grouping plan ${action.planTaskId} (host-run)`;
    case "evaluate_implementation": return `evaluate implementation ${action.implementationId} (host-run)`;
    case "repair_implementation": return `repair implementation ${action.implementationId} per evaluation ${action.evaluationId} (host-run)`;
    case "redeliver": return `complete the delivery of task ${action.taskId} (host-run)`;
  }
}

/** Returned when the lead tries to finish while the contract is unmet. It names the exact steps still allowed. */
export function workflowCompletionFeedback(contract: WorkflowContract | undefined, tasks: readonly WorkflowTask[], scope: ReadonlySet<string>): string | undefined {
  const scoped = tasks.filter(task => scope.has(task.parentTurnId));
  const state = deriveWorkflowState(contract, scoped);
  if (!contract || !state || state.stage === "complete") return undefined;
  const existing = scoped.filter(task => contract.required.includes(workflowRole(task))).slice(-32).map(task => ({
    task_id: task.id, specialist_id: workflowRole(task), status: task.status, analysis_phase: task.input.analysisPhase,
    disposition: task.delivery?.disposition, ...(task.delivery?.status ? { delivery: task.delivery.status } : {}),
  }));
  const next = state.nextActions.map(describeAction);
  return `Workflow completion is not accepted. Required experts have not completed: ${state.pendingRoles.join(", ")}. Current stage: ${state.stage}.\n`
    + (state.blockers.length ? `Blockers: ${JSON.stringify(state.blockers)}\n` : "")
    + `Allowed next steps: ${next.length ? next.join("; ") : "none without resolving the blockers above"}\n`
    + `Recent workflow tasks (at most 32): ${JSON.stringify(existing)}\n`
    + "Complete only the missing contributions in prerequisite order. Reuse existing artifacts and retained task files; inspect subagent_files for interrupted work. Do not repeat completed research or rebuild working code. Wait for any existing running task instead of creating a duplicate. Delegate to the actual Specialist IDs; doing their work yourself does not satisfy the contract. If a prerequisite cannot be completed, report the blocker honestly instead of claiming success.";
}
