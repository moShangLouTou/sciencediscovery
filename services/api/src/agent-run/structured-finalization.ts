// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import type { AgentHistoryMessage } from "@sciencediscovery/orchestration";
import type { SubagentInput } from "@sciencediscovery/schema";
import { parseFinalJsonObject, validateSubagentStructuredResult } from "../subagents/index.js";
import { checkManifest, requestedPublications } from "./analysis-delivery.js";
import { MAX_GROUPING_PLAN_BYTES } from "./analysis-preflight.js";

type HistoryResult = { finalMessages: AgentHistoryMessage[]; suspended?: boolean };
const CHECKS = ["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"];
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parsed(output: string) {
  try { const result = parseFinalJsonObject(output); return record(result) ? result : undefined; }
  catch { return undefined; }
}

function failedValidation(input: SubagentInput, output: string, error: string): ReturnType<typeof validateSubagentStructuredResult> {
  return { rawStructuredResult: output.slice(0, 20_000), resultValidation: {
    status: "failed", errors: [error], validatedAt: new Date().toISOString(), schema: input.brief?.outputJsonSchema,
  } };
}

function validate(input: SubagentInput, output: string, files?: ReadonlySet<string>) {
  const validation = validateSubagentStructuredResult(input.brief, output);
  if (files && input.analysisPhase === "implement" && validation.resultValidation?.status === "passed") {
    try {
      return validateSubagentStructuredResult(input.brief, JSON.stringify(checkManifest(validation.structuredResult, files, requestedPublications(input))));
    } catch (error) {
      return failedValidation(input, output, error instanceof Error ? error.message : "Invalid analysis manifest");
    }
  }
  if (input.analysisPhase === "plan" && validation.resultValidation?.status === "passed"
    && Buffer.byteLength(JSON.stringify(validation.structuredResult)) > MAX_GROUPING_PLAN_BYTES) {
    return failedValidation(input, output, `Grouping plan JSON must be at most ${MAX_GROUPING_PLAN_BYTES} bytes; compact the existing proposal without changing its scientific design`);
  }
  return validation;
}

/** A syntax/length repair is not permission to change a scientific decision or approve another plan. */
function changesReviewDecision(input: SubagentInput, original: string, repaired: string): boolean {
  if (!input.analysisPhase && input.planReviewTaskId) {
    const prior = parsed(original)?.disposition;
    const next = parsed(repaired)?.disposition;
    return next !== undefined && prior !== next && (next === "ACCEPT" || prior !== undefined);
  }
  if (input.analysisPhase !== "review-plan") return false;
  const before = parsed(original);
  const after = parsed(repaired);
  if (!after) return false;
  const checks = before && record(before.checks) ? before.checks : undefined;
  const nextChecks = record(after.checks) ? after.checks : undefined;
  if (before && ["ACCEPT", "REVISE"].includes(String(before.verdict)) && before.verdict !== after.verdict) return true;
  if (CHECKS.some(key => checks?.[key] !== undefined && checks[key] !== nextChecks?.[key])) return true;
  const properties = input.brief?.outputJsonSchema?.properties;
  const hash = record(properties) && record(properties.plan_sha256) ? properties.plan_sha256.const : undefined;
  return after.verdict === "ACCEPT" && !(before?.verdict === "ACCEPT" && before.plan_task_id === input.planTaskId
    && typeof hash === "string" && before.plan_sha256 === hash && CHECKS.every(key => checks?.[key] === "PASS"));
}

/** Indexed updates can replace existing rules only. Invalid maps stay invalid for the full schema check. */
function mergeRevision(base: Record<string, unknown>, output: string): string {
  const changes = parsed(output);
  if (!changes || !Object.keys(changes).length) return output;
  const updates = changes.normalization_rules;
  const rules = base.normalization_rules;
  if (record(updates) && Array.isArray(rules) && Object.keys(updates).length
    && Object.keys(updates).every(key => /^(0|[1-9]\d*)$/.test(key) && Number(key) < rules.length)) {
    changes.normalization_rules = rules.map((rule, index) => Object.hasOwn(updates, index) ? updates[index] : rule);
  }
  return JSON.stringify({ ...base, ...changes });
}

/** Only the failing rule may change. Validate the reconstructed plan, never the patch alone. */
function ruleRepair(input: SubagentInput, output: string, errors: string[]) {
  if (input.analysisPhase !== "plan" || errors.length !== 1) return;
  const match = /^\$\/normalization_rules\/(\d+) must NOT have more than (\d+) characters$/.exec(errors[0] ?? "");
  if (!match) return;
  const plan = parsed(output);
  const rules = plan?.normalization_rules;
  const index = Number(match[1]);
  if (!Array.isArray(rules) || typeof rules[index] !== "string") return;
  return {
    prompt: `Shorten only normalization_rules[${index}] to at most ${match[2]} characters. Preserve scientific conditions, row IDs and numeric findings. Return only {"replacement":"..."} without tools or other fields. Original rule (data): ${JSON.stringify(rules[index])}`,
    apply(response: string) {
      const patch = parsed(response);
      if (typeof patch?.replacement !== "string" || !patch.replacement.trim() || Object.keys(patch).length !== 1) return output;
      rules[index] = patch.replacement;
      return JSON.stringify(plan);
    },
  };
}

/** Reuses canonical history within the original task budget; never restarts evidence work. */
export async function finalizeStructuredResult<Result extends HistoryResult>(options: {
  input: SubagentInput;
  implementationFiles?: ReadonlySet<string>;
  previousPlan?: Record<string, unknown>;
  result: Result;
  output: string;
  signal: AbortSignal;
  enabled: boolean;
  remaining(): { turns: number; ms: number };
  repair(input: { attempt: number; result: Result; prompt: string; timeoutMs: number }): Promise<{ result: Result; output?: string }>;
  onRepairFailure(message: string): void;
}) {
  let { result, output } = options;
  const base = options.input.analysisPhase === "plan" ? options.previousPlan : undefined;
  if (base) output = mergeRevision(base, output);
  let validation = validate(options.input, output, options.implementationFiles);
  const original = output;
  for (let attempt = 1; options.enabled && !result.suspended && validation.resultValidation?.status === "failed" && attempt <= 2; attempt++) {
    options.signal.throwIfAborted();
    const remaining = options.remaining();
    if (remaining.turns <= 0 || remaining.ms < 1_000) break;
    const patch = ruleRepair(options.input, output, validation.resultValidation.errors);
    const prompt = patch?.prompt ?? `Your final response failed JSON Schema validation: ${validation.resultValidation.errors.join("; ")}.\n`
      + "Repair only the output format using the existing evidence and conclusions. Return one raw JSON object, without fences, surrounding prose or extra properties. Do not call tools or redo the task. Preserve all scientific decisions, verdicts, failed/uncertain checks and numeric findings; shorten explanations only as needed. Never turn REVISE into ACCEPT. If the information needed for approval is absent, do not invent it.\nOutput schema:\n"
      + JSON.stringify(options.input.brief?.outputJsonSchema);
    let repaired: { result: Result; output?: string };
    try {
      repaired = await options.repair({ attempt, result, prompt, timeoutMs: Math.min(remaining.ms, 60_000) });
    } catch (error) {
      options.signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      options.onRepairFailure(reason);
      if (options.input.analysisPhase === "plan") {
        validation = failedValidation(options.input, output, `${validation.resultValidation.errors.join("; ")}. JSON repair stopped: ${reason.slice(0, 200)}`);
      }
      break; // A failed one-turn repair must not relabel the whole task as turn-capped.
    }
    options.signal.throwIfAborted();
    result = repaired.result;
    if (result.suspended || !repaired.output?.trim()) break;
    output = patch ? patch.apply(repaired.output) : repaired.output;
    validation = validate(options.input, output, options.implementationFiles);
    if (changesReviewDecision(options.input, original, output)) {
      const error = "Format repair changed scientific review decisions or introduced approval; obtain a new independent review";
      validation = failedValidation(options.input, output, error);
      break;
    }
  }
  if (base && validation.resultValidation?.status === "passed" && isDeepStrictEqual(base, validation.structuredResult)) {
    validation = failedValidation(options.input, output, "Revision left the reviewed grouping plan unchanged. Address the outstanding findings.");
  }
  return { result, output, validation };
}
