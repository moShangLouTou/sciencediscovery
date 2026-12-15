// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { JsonSchema, Subagent, SubagentDelivery, SubagentInput } from "@sciencediscovery/schema";
import { declaredDeliverablePath } from "../reviewer-specialist/required-deliverables.js";
import type { WorkflowContract } from "./workflow-contract.js";

/** Roles whose deliverable is a package of files and whose final answer the host therefore owns. */
const MANIFEST_ROLES: ReadonlySet<string> = new Set(["builtin-literature-searcher", "builtin-evidence-extractor"]);
/** Roles that deliver files or Artifacts without a host schema. Which file is which is the evaluator's question. */
const FILE_ROLES: ReadonlySet<string> = new Set(["builtin-code-engineer", "builtin-report-writer"]);
const COVERAGE = new Set(["SUFFICIENT", "PARTIAL", "INSUFFICIENT"]);

/**
 * The final answer of a package-delivering role. It states what was written, what is missing and
 * how complete the package is, so "the task ended" and "the package exists" become separate facts.
 */
const DELIVERY_SCHEMA: JsonSchema = {
  type: "object", additionalProperties: false, required: ["status", "files", "summary"],
  properties: {
    status: { type: "string", enum: [...COVERAGE],
      description: "SUFFICIENT: the requested coverage is met. PARTIAL: a usable package with named gaps. INSUFFICIENT: no usable evidence; explain why in summary." },
    files: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 2000 },
      description: "Existing relative workspace paths of the delivered package files. Paths only; put counts, queries and identifiers in summary." },
    missing: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 500 },
      description: "Requested outputs that were not delivered, if any." },
    summary: { type: "string", minLength: 1, maxLength: 4000, description: "Coverage, queries, gaps and limitations." },
  },
};

/**
 * A reported gap that is a bare relative file path names a file that was asked for and not written.
 * A URL, a DOI or any other scheme-prefixed identifier is a source that could not be read, not an output.
 */
function filePath(item: string): boolean {
  return item.length <= 200 && !/[\s:]/.test(item) && !item.startsWith("/") && !/^10\.\d{4,9}\//.test(item)
    && /\.[A-Za-z0-9]{1,10}$/.test(item);
}

/** Only a role the active contract requires gets a host contract; a custom role keeps its own. */
export function deliveryManifestRole(role: string | undefined, contract: WorkflowContract | undefined): boolean {
  return !!role && !!contract?.required.includes(role) && MANIFEST_ROLES.has(role);
}

/** Replaces any caller-supplied result schema: the delivery manifest is how the host learns what the task delivered. */
export function withDeliveryManifest(input: SubagentInput): SubagentInput {
  return { ...input, brief: {
    goal: input.description,
    ...input.brief,
    // The host rules are appended, never replaced: the caller's own constraints do not lift them.
    constraints: [...(input.brief?.constraints ?? []).slice(0, 19),
      "Use the stated criteria and source restrictions. Never invent a source quota or a minimum number of results."],
    collaborationRules: [...(input.brief?.collaborationRules ?? []).slice(0, 11), "Report evidence gaps honestly."],
    // The caller's own requirements stay: a bare file path among them is an output the host will check.
    outputRequirements: [
      ...(input.brief?.outputRequirements ?? []).slice(0, 18),
      "Write the complete package to the workspace before the final response. Files that exist only in your answer are not delivered.",
      "Return only the host delivery result: existing package paths, requested outputs you could not produce, and your coverage. This supersedes conflicting response formats.",
    ],
    outputJsonSchema: structuredClone(DELIVERY_SCHEMA),
  } };
}

/**
 * One more leg on the same saved context. After a normal ending the work is done and only its files are
 * missing; after an interruption the leg continues what was left unfinished.
 */
export function redeliveryPrompt(missing: readonly string[], interrupted?: string): string {
  const absent = missing.length
    ? `These requested outputs were not delivered:\n${missing.map(item => `- ${item}`).join("\n")}`
    : "No package file was written to the workspace.";
  const reason = interrupted?.trim().replace(/[.。]?$/, ".");
  const opening = reason
    ? `Your previous run did not finish: ${reason} Its workspace, files and saved context are intact.\n${absent}\n`
      + "Finish the delivery from the results already in your context or on disk. Do not repeat retrieval or extraction that is already done, and do not start new work. "
    : `Your task ended, but its delivery is incomplete. ${absent}\n`
      + "Write the missing package files now from the results already in your context. Do not repeat retrieval or extraction that is already done, and do not start new work. ";
  return `${opening}`
    + "If no usable evidence was found, write nothing more and return status INSUFFICIENT with the reason. "
    + "Verify the files exist, then return the host delivery result again: the existing package paths, anything still missing and your coverage.\nOutput schema:\n"
    + JSON.stringify(DELIVERY_SCHEMA);
}

/**
 * The manifest as the lead should read it: a file the role listed but never wrote moves to `missing`,
 * so nobody hands a path that does not exist to the next stage.
 */
export function deliveredManifest(task: Subagent, files: readonly string[]): Record<string, unknown> | undefined {
  const result = task.structuredResult;
  if (!record(result) || !Array.isArray(result.files) || !Array.isArray(result.missing)) return undefined;
  const declared = strings(result.files, 50, 2000);
  const absent = declared.filter(path => !files.includes(path));
  if (!absent.length && files.length === declared.length && files.every((path, i) => path === declared[i])) return undefined;
  return { ...result, files: [...files], missing: [...new Set([...absent, ...strings(result.missing, 20, 500)])].slice(0, 20) };
}

export interface DeliveryFacts {
  /** Workspace-relative paths of the task's files with their sizes in bytes. */
  files: ReadonlyMap<string, number>;
  artifacts: Array<{ artifactId: string; version: number }>;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown, limit: number, maxLength: number): string[] {
  return (Array.isArray(value) ? value : []).filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= maxLength).slice(0, limit);
}

/**
 * Assesses a finished task against its role's delivery contract from facts the host can check:
 * files in the workspace snapshot, declared Artifacts and a validated manifest. It does not read
 * the content: whether the package is scientifically sufficient is the evaluator's question.
 *
 * `undefined` means the role has no host contract, or the task is still running or was cancelled; such
 * records keep their earlier meaning. A task that was cut off is assessed on what it retained, so its
 * results stay usable and a resume can finish the delivery instead of repeating the work.
 */
export function assessDelivery(task: Subagent, facts: DeliveryFacts, contract: WorkflowContract | undefined): SubagentDelivery | undefined {
  const role = task.specialistId ?? task.input.specialistId;
  const interrupted = task.status === "failed" || task.status === "timed_out";
  if (!role || !(task.status === "completed" || interrupted)) return undefined;
  const exists = (path: string) => (facts.files.get(path) ?? 0) > 0;
  const requested = [...new Set((task.input.brief?.outputRequirements ?? [])
    .map(declaredDeliverablePath).filter((path): path is string => !!path))];
  const outputs = [...facts.files].filter(([path, size]) => size > 0 && !path.startsWith("inputs/")).map(([path]) => path);
  const base = { artifacts: facts.artifacts, assessedAt: new Date().toISOString() };
  // Ordinary delegations require only the named files, never a workflow manifest or automatic publication.
  if (!contract?.required.includes(role)) {
    if (!task.input.specialistDelegation || !requested.length) return undefined;
    const files = requested.filter(exists);
    const missing = requested.filter(path => !exists(path));
    return { ...base, files, missing, status: missing.length ? (files.length ? "partial" : "missing") : "ready" };
  }
  const preflight = contract.analysisPreflight;
  // A read-only phase delivers its host-validated proposal, never a file.
  if (task.input.analysisPhase === "plan" || task.input.analysisPhase === "review-plan") return undefined;
  if (preflight && role === preflight.engineerId && task.input.analysisPhase === "implement") {
    const bundle = task.handoff?.analysisBundle;
    // An implementation resumed from before sealing never meets the manifest check. It stays unassessed,
    // exactly as records written before delivery contracts existed.
    return bundle ? { ...base, status: "ready", files: [...bundle.paths], missing: [] } : undefined;
  }
  if (deliveryManifestRole(role, contract)) {
    const result = task.resultValidation?.status === "passed" && record(task.structuredResult) ? task.structuredResult : undefined;
    if (!result) {
      if (!interrupted) return { ...base, status: "missing", files: [], missing: requested, note: "The final response was not a valid delivery result." };
      // No delivery result says which files are the package, so the retained outputs are what there is to hand on.
      return { ...base, status: outputs.length ? "partial" : "missing", files: outputs.slice(0, 50), missing: requested.filter(path => !exists(path)),
        note: "The task ended before it returned a delivery result; the files are what its workspace retained." };
    }
    const declared = strings(result.files, 50, 2000);
    // A path the manifest names but the workspace lacks is an undelivered file, not a delivered one.
    const files = [...new Set([...requested, ...declared].filter(exists))];
    const absent = declared.filter(path => !exists(path));
    const reported = strings(result.missing, 20, 500);
    const undelivered = [...new Set([...requested.filter(path => !exists(path)), ...declared.filter(path => !exists(path)),
      ...reported.filter(filePath)])];
    const coverage = COVERAGE.has(String(result.status)) ? result.status as NonNullable<SubagentDelivery["coverage"]> : undefined;
    // INSUFFICIENT can stand for a package that was never needed. It never stands for a file that was asked
    // for: on 2026-12-14 a task reported INSUFFICIENT because it ran out of turns before writing its table.
    if (files.length > 50) return { ...base, status: "partial", files: files.slice(0, 50),
      missing: ["Consolidate the package into at most 50 files including required outputs."] };
    const complete = undelivered.length === 0;
    const delivered = complete && (files.length > 0 || coverage === "INSUFFICIENT");
    return { ...base, status: !delivered ? (files.length ? "partial" : "missing") : "ready", files,
      // Gaps the role reports in prose are kept for the reader; only absent files make a delivery incomplete.
      missing: [...new Set([...undelivered, ...reported])].slice(0, 20),
      ...(coverage ? { coverage } : {}),
      ...(absent.length ? { note: `${absent.length} declared file(s) do not exist in the workspace: ${absent.slice(0, 5).join(", ")}` } : {}),
    };
  }
  if (!FILE_ROLES.has(role)) return undefined;
  const missing = requested.filter(path => !exists(path));
  const delivered = facts.artifacts.length > 0 || requested.some(exists) || (!requested.length && outputs.length > 0);
  return { ...base, status: delivered ? (missing.length ? "partial" : "ready") : "missing",
    files: requested.length ? requested.filter(exists) : outputs.slice(0, 50), missing };
}
