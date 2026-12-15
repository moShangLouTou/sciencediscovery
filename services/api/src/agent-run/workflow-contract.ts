// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { declaredDeliverablePath } from "../reviewer-specialist/required-deliverables.js";
import type { SessionRun, Subagent } from "@sciencediscovery/schema";

export interface WorkflowContract {
  required: readonly string[];
  /** Resolved from the selected specialists, never from a model call. */
  checkers?: ReadonlyMap<string, string>;
  budgetMs?: number;
  outputs?: ReadonlyMap<string, Record<string, string>>;
  after: ReadonlyMap<string, readonly string[]>;
  analysisPreflight?: { engineerId: string; reviewerId: string };
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 16 || value.some(id => typeof id !== "string" || !id.trim() || id.length > 128)) {
    throw new Error("Workflow execution_contract requires at most 16 nonempty Specialist IDs");
  }
  return [...new Set(value.map(id => id.trim()))];
}

/** Only explicit metadata on the selected frozen packages activates enforcement. */
export function selectedWorkflowContract(skills: readonly { id: string; metadata?: Record<string, unknown> }[], explicitSkillIds?: ReadonlySet<string>): WorkflowContract | undefined {
  const after = new Map<string, string[]>();
  const outputs = new Map<string, Record<string, string>>();
  let budgetMs: number | undefined;
  let analysisPreflight: WorkflowContract["analysisPreflight"];
  for (const skill of skills) {
    if (explicitSkillIds && !explicitSkillIds.has(skill.id)) continue;
    const raw = skill.metadata?.execution_contract;
    if (raw === undefined) continue;
    if (!record(raw) || raw.version !== 1 || Object.keys(raw).some(key => !["version", "required_specialist_ids", "after", "analysis_preflight", "budget_ms", "outputs"].includes(key))) {
      throw new Error(`Invalid workflow execution_contract in ${skill.id}`);
    }
    if (raw.budget_ms !== undefined) {
      if (typeof raw.budget_ms !== "number" || !Number.isSafeInteger(raw.budget_ms) || raw.budget_ms < 1000 || raw.budget_ms > 2147483647) {
        throw new Error("Workflow budget_ms must be a positive duration between 1000 and 2147483647 milliseconds");
      }
      budgetMs = Math.min(budgetMs ?? Infinity, raw.budget_ms);
    }
    // An extension may name outputs of a profile selected later. Names alone never activate a role.
    if (raw.outputs !== undefined) {
      if (!record(raw.outputs)) throw new Error("Invalid workflow output contract");
      for (const [role, declarations] of Object.entries(raw.outputs)) {
        if (!role || role.length > 128 || !record(declarations) || !Object.keys(declarations).length) throw new Error("Invalid workflow output role");
        const files = { ...outputs.get(role) };
        for (const [path, format] of Object.entries(declarations)) {
          const resolved = path.replaceAll("{round}", "1");
          if (declaredDeliverablePath(resolved) !== resolved || path.startsWith("inputs/") || path === "handoff.json"
            || path.split("/").some(part => !part || part === ".")
            || typeof format !== "string" || format.length > 1000 || (files[path] !== undefined && files[path] !== format)) {
            throw new Error(`Invalid or conflicting workflow output for ${role}: ${path}`);
          }
          files[path] = format;
        }
        outputs.set(role, files);
        if (outputs.size > 16 || Object.keys(files).length > 18) throw new Error("Too many workflow output declarations");
      }
    }
    const required = ids(raw.required_specialist_ids);
    if (!required.length) throw new Error(`Workflow execution_contract in ${skill.id} requires at least one Specialist`);
    for (const id of required) if (!after.has(id)) after.set(id, []);
    if (raw.analysis_preflight !== undefined) {
      const value = raw.analysis_preflight;
      if (!record(value) || Object.keys(value).some(key => !["engineer_id", "reviewer_id"].includes(key))
        || typeof value.engineer_id !== "string" || typeof value.reviewer_id !== "string"
        || value.engineer_id === value.reviewer_id || !required.includes(value.engineer_id) || !required.includes(value.reviewer_id)) {
        throw new Error("analysis_preflight requires distinct engineer_id and reviewer_id from the required Specialists");
      }
      const next = { engineerId: value.engineer_id, reviewerId: value.reviewer_id };
      if (analysisPreflight && (analysisPreflight.engineerId !== next.engineerId || analysisPreflight.reviewerId !== next.reviewerId)) {
        throw new Error("Selected workflows declare conflicting analysis preflights");
      }
      analysisPreflight = next;
    }
    if (raw.after !== undefined) {
      if (!record(raw.after)) throw new Error("Workflow execution_contract after must map Specialist IDs to prerequisites");
      for (const [id, value] of Object.entries(raw.after)) {
        const dependencies = ids(value);
        if (!required.includes(id) || dependencies.some(dependency => !required.includes(dependency))) {
          throw new Error("Workflow prerequisites must name required Specialists in the same contract");
        }
        after.set(id, [...new Set([...(after.get(id) ?? []), ...dependencies])]);
      }
    }
  }
  if (!after.size) return undefined;
  if (after.size > 16) throw new Error("Selected workflow contracts require more than 16 Specialists");
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error("Workflow execution_contract prerequisites contain a cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of after.get(id) ?? []) visit(dependency);
    visiting.delete(id); visited.add(id);
  };
  for (const id of after.keys()) visit(id);
  return { required: [...after.keys()], after, ...(outputs.size ? { outputs } : {}), ...(budgetMs ? { budgetMs } : {}), ...(analysisPreflight ? { analysisPreflight } : {}) };
}

/** User follow-ups start a new scope; only host-recorded continuations inherit it. */
export function workflowRunIds(runs: readonly Pick<SessionRun, "id" | "automaticWake" | "wakeAfterRunId" | "configurationContinuation">[], currentId: string): Set<string> {
  const byId = new Map(runs.map(run => [run.id, run]));
  const scope = new Set<string>();
  let id: string | undefined = currentId;
  while (id) {
    if (scope.has(id)) throw new Error("Workflow continuation lineage contains a cycle");
    const run = byId.get(id);
    if (!run) throw new Error(`Workflow continuation lineage is unavailable: ${id}`);
    scope.add(id);
    id = run.configurationContinuation?.sourceRunId ?? (run.automaticWake ? run.wakeAfterRunId : undefined);
  }
  return scope;
}

export interface WorkflowDelivery {
  audit?: NonNullable<Subagent["delivery"]>["audit"];
  publication?: NonNullable<Subagent["delivery"]>["publication"];
  /** Delivery assessment. Absent on records written before delivery contracts existed; those count as ready. */
  status?: "ready" | "partial" | "missing";
  files?: string[];
  /** Requested outputs the task did not deliver. */
  missing?: string[];
  coverage?: "SUFFICIENT" | "PARTIAL" | "INSUFFICIENT";
  /** Analysis version binding derived from sealed bundles and delivery receipts. */
  digest?: string;
  /** Files in the sealed bundle, when the task carries one. */
  fileCount?: number;
  implementationId?: string;
  disposition?: string;
  evaluationId?: string;
}

export type WorkflowTask = Pick<Subagent, "id" | "specialistId" | "status" | "turnCount" | "parentTurnId" | "failureCode"> & {
  /** Bounded failure reason. */
  error?: string;
  input: Pick<Subagent["input"], "specialistId" | "analysisPhase" | "planReviewTaskId" | "planTaskId">;
  delivery?: WorkflowDelivery;
  /** Scientific decision of a validated plan review or full evaluation. */
  decision?: { verdict?: string; checks?: Record<string, string>; reasons?: string[]; requiredCorrections?: string[]; findings?: string };
  redeliveries?: number;
  resultValidation?: Pick<NonNullable<Subagent["resultValidation"]>, "status" | "repairFailure">;
  /** The task's own model context is saved, so a host resume continues it instead of starting over. */
  contextSaved?: boolean;
};

export function workflowRole(task: WorkflowTask): string {
  return task.specialistId ?? task.input.specialistId ?? "";
}

/** A task is a finished contribution only when it ended normally and met its delivery contract. */
export function delivered(task: WorkflowTask): boolean {
  return task.status === "completed" && (task.turnCount > 0 || !!task.delivery?.audit) && !task.delivery?.audit?.missing?.length && task.resultValidation?.status !== "failed"
    && task.delivery?.status !== "partial" && task.delivery?.status !== "missing";
}

const REVIEW_CHECKS = ["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"];

/** ACCEPT alone is not approval: every independent scientific check must PASS. */
export function workflowPlanAccepted(review: WorkflowTask): boolean {
  const checks = review.decision?.checks;
  return review.decision?.verdict === "ACCEPT" && !review.decision.requiredCorrections?.length && !!checks && REVIEW_CHECKS.every(check => checks[check] === "PASS");
}

function inScope(task: WorkflowTask, scope: ReadonlySet<string> | undefined): boolean {
  return !scope || scope.has(task.parentTurnId);
}

function completed(tasks: readonly WorkflowTask[], scope?: ReadonlySet<string>) {
  return tasks.filter(task => inScope(task, scope) && delivered(task));
}

/** Finished contributions per role. Preflight planning and review never stand in for an implementation or evaluation. */
export function contributions(contract: WorkflowContract, tasks: readonly WorkflowTask[], scope?: ReadonlySet<string>) {
  const finished = completed(tasks, scope);
  const config = contract.analysisPreflight;
  const implementation = finished.filter(task => (task.specialistId ?? task.input.specialistId) === config?.engineerId
    && task.input.analysisPhase === "implement").at(-1);
  const evaluation = finished.filter(task => (task.specialistId ?? task.input.specialistId) === config?.reviewerId
    && !task.input.analysisPhase && task.input.planReviewTaskId && task.input.planReviewTaskId === implementation?.input.planReviewTaskId
    && (!implementation?.delivery?.digest || task.delivery?.implementationId === implementation.id
      && task.delivery.digest === implementation.delivery.digest)).at(-1);
  const writer = finished.findLast(task => (task.specialistId ?? task.input.specialistId) === "builtin-report-writer");
  return finished.filter((task, index) => {
    if (task.input.analysisPhase === "plan" || task.input.analysisPhase === "review-plan") return false;
    const role = task.specialistId ?? task.input.specialistId;
    if (config && role === config.engineerId) return task.input.analysisPhase === "implement";
    if (config && role === config.reviewerId) return task === evaluation && (!implementation?.delivery?.digest || task.delivery?.disposition === "ACCEPT");
    if (config && role === "builtin-report-writer" && implementation?.delivery?.digest) {
      return task === writer && !!evaluation && task.delivery?.evaluationId === evaluation.id && task.delivery.digest === implementation.delivery.digest;
    }
    if (role && contract.checkers?.has(role)) return !!writer && task.delivery?.audit?.writerId === writer.id && index > finished.indexOf(writer);
    if (writer && role && contract.after.get(role)?.includes("builtin-report-writer")) return index > finished.indexOf(writer);
    return true;
  });
}

/** Formatting/execution failures cannot consume scientific revision slots or retry indefinitely. */
export function analysisPlanAttempts(contract: WorkflowContract, tasks: readonly WorkflowTask[], scope?: ReadonlySet<string>, excludeId?: string) {
  const plans = tasks.filter(task => task.id !== excludeId && inScope(task, scope) && task.turnCount > 0
    && task.status !== "running" && task.input.analysisPhase === "plan"
    && (task.specialistId ?? task.input.specialistId) === contract.analysisPreflight?.engineerId);
  const validated = plans.filter(task => task.status === "completed" && task.resultValidation?.status === "passed").length;
  return { validated, failed: plans.length - validated };
}

export function assertWorkflowDispatch(contract: WorkflowContract | undefined, role: string | undefined,
  tasks: readonly WorkflowTask[], scope: ReadonlySet<string>, phase?: Subagent["input"]["analysisPhase"]): void {
  if (!contract) return;
  if (!role || !contract.required.includes(role)) {
    const completedRoles = new Set(contributions(contract, tasks, scope).map(task => task.specialistId ?? task.input.specialistId));
    const pending = contract.required.filter(id => !completedRoles.has(id));
    if (pending.length) {
      const ready = pending.filter(id => (contract.after.get(id) ?? []).every(dependency => completedRoles.has(dependency)));
      throw new Error(`Workflow contract requires a declared specialistId while required experts are incomplete: ${pending.join(", ")}. General or unrelated specialists cannot replace them. Next eligible roles: ${ready.join(", ")}. Reuse retained task outputs.`);
    }
    return;
  }
  const finished = phase === "review-plan" ? completed(tasks, scope) : contributions(contract, tasks, scope);
  const roles = new Set(finished.map(task => task.specialistId ?? task.input.specialistId));
  const missing = (contract.after.get(role) ?? []).filter(id => !roles.has(id));
  if (missing.length) throw new Error(`Workflow stage ${role} requires completed experts: ${missing.join(", ")}. Complete the prerequisites first and reuse their outputs.`);
}
