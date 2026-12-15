// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import type { AgentHistoryMessage } from "@sciencediscovery/orchestration";
import type { SubagentInput } from "@sciencediscovery/schema";
import { subagentOutputIssues } from "../subagent-brief.js";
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
    && !(Array.isArray(before.required_corrections) && before.required_corrections.length)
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

/** Only validator-selected locations are writable. Never traverse a pointer supplied by the model. */
function fieldRepair(input: SubagentInput, output: string) {
  const schema = input.brief?.outputJsonSchema;
  const original = parsed(output);
  if (!schema || !original) return;
  const fields = new Map<string, { keys: string[]; message: string; remove: boolean; value: unknown }>();
  const issues = subagentOutputIssues(original, schema);
  // Alternative branches can contradict each other (e.g. "fields" required by one and forbidden by another).
  // Request a replacement for their common field, never delete keys on the authority of a losing branch.
  const unions = issues.filter(issue => issue.instancePath && (issue.keyword === "oneOf" || issue.keyword === "anyOf"));
  for (const issue of issues) {
    if (issue.keyword === "if" || unions.some(union => issue !== union && issue.schemaPath.startsWith(union.schemaPath + "/"))) continue;
    if (!issue.instancePath && (issue.keyword === "oneOf" || issue.keyword === "anyOf")) continue;
    const keys = issue.instancePath.split("/").slice(1).map(key => key.replaceAll("~1", "/").replaceAll("~0", "~"));
    const property = issue.params.missingProperty ?? issue.params.additionalProperty;
    if (typeof property === "string") keys.push(property);
    if (!keys.length) return; // A root constraint has no independently replaceable field.
    const path = "/" + keys.map(key => key.replaceAll("~", "~0").replaceAll("/", "~1")).join("/");
    const remove = issue.keyword === "additionalProperties";
    fields.set(path, { keys, remove, message: issue.message ?? issue.keyword, value: atPath(original, keys) });
  }
  if (!fields.size) return;
  const descriptions = [...fields].map(([path, field]) => ({ path, error: field.message, current: field.value,
    ...(field.remove ? { removeWithNull: true } : {}) }));
  const single = descriptions.length === 1 ? descriptions[0] : undefined;
  const format = single ? '{"replacement":<corrected value>}' : '{"replacements":{"/path/to/field":<corrected value>, ...}}';
  return {
    prompt: `Repair only these fields. Return raw JSON ${format} with exactly the requested fields. Use null for removeWithNull. Preserve all scientific decisions, constraints, row IDs and numeric findings. Do not use tools.\n`
      + JSON.stringify(descriptions) + "\nOutput schema for reference:\n" + JSON.stringify(schema),
    apply(response: string) {
      const patch = parsed(response);
      if (!patch) return output;
      const replacements = single && Object.hasOwn(patch, "replacement") ? { [single.path]: patch.replacement } : patch.replacements;
      const full = replacements === undefined;
      if (!full && (!record(replacements) || Object.keys(patch).length !== 1 || Object.keys(replacements).length !== fields.size)) return output;
      const candidate = structuredClone(original);
      for (const [path, { keys, remove }] of fields) {
        const parent = atPath(candidate, keys.slice(0, -1));
        const key = keys.at(-1);
        if (!key || (!record(parent) && !Array.isArray(parent))) return output;
        if (Array.isArray(parent) && (!/^(0|[1-9]\d*)$/.test(key) || !Object.hasOwn(parent, key))) return output;
        const value = record(replacements) && Object.hasOwn(replacements, path) ? replacements[path]
          : full ? atPath(patch, keys) : undefined;
        if (remove && (value === null || (full && value === undefined))) Reflect.deleteProperty(parent, key);
        else if (value === undefined || remove) return output;
        else Object.defineProperty(parent, key, { value, enumerable: true, configurable: true, writable: true });
      }
      // Older clients may echo a full object. Accept only an exact match outside the repair locations.
      return full && !isDeepStrictEqual(candidate, patch) ? output : JSON.stringify(candidate);
    },
  };
}

function atPath(root: unknown, keys: string[]): unknown {
  let value = root;
  for (const key of keys) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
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
  let repairAttempted = false;
  for (let attempt = 1; options.enabled && !result.suspended && validation.resultValidation?.status === "failed" && attempt <= 2; attempt++) {
    options.signal.throwIfAborted();
    const remaining = options.remaining();
    if (remaining.turns <= 0 || remaining.ms < 1_000) break;
    repairAttempted = true;
    const patch = fieldRepair(options.input, output);
    const instruction = patch?.prompt ?? `Your final response failed JSON Schema validation: ${validation.resultValidation.errors.join("; ")}.\n`
      + "Repair only the output format using the existing evidence and conclusions. Return one raw JSON object, without fences, surrounding prose or extra properties. Do not call tools or redo the task. Preserve all scientific decisions, verdicts, failed/uncertain checks and numeric findings; shorten explanations only as needed. Never turn REVISE into ACCEPT. If the information needed for approval is absent, do not invent it.\nOutput schema:\n"
      + JSON.stringify(options.input.brief?.outputJsonSchema);
    const prompt = attempt === 1 ? instruction
      : "The last repair was invalid. Check the exact keys, types and bounds below and omit any unrelated edits.\n" + instruction;
    let repaired: { result: Result; output?: string };
    try {
      repaired = await options.repair({ attempt, result, prompt, timeoutMs: Math.min(remaining.ms, 60_000) });
    } catch (error) {
      options.signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      options.onRepairFailure(reason);
      if (validation.resultValidation) {
        validation.resultValidation.repairFailure = /timeout|timed out|deadline/i.test(reason) || (error instanceof Error && error.name === "TimeoutError") ? "timeout" : "failed";
        validation.resultValidation.errors.push(`JSON repair stopped: ${reason.slice(0, 200)}`);
      }
      break; // A failed one-turn repair must not relabel the whole task as turn-capped.
    }
    options.signal.throwIfAborted();
    result = repaired.result;
    if (result.suspended || !repaired.output?.trim()) break;
    const candidate = patch ? patch.apply(repaired.output) : repaired.output;
    const response = patch && candidate === output ? parsed(repaired.output) : undefined;
    const rejectedFullObject = response && !("replacement" in response || "replacements" in response);
    if (changesReviewDecision(options.input, original, rejectedFullObject ? repaired.output : candidate)) {
      const error = "Format repair changed scientific review decisions or introduced approval; obtain a new independent review";
      validation = failedValidation(options.input, output, error);
      break;
    }
    output = candidate;
    validation = validate(options.input, output, options.implementationFiles);
  }
  if (repairAttempted && validation.resultValidation?.status === "failed") validation.resultValidation.repairFailure ??= "exhausted";
  if (base && validation.resultValidation?.status === "passed" && isDeepStrictEqual(base, validation.structuredResult)) {
    validation = failedValidation(options.input, output, "Revision left the reviewed grouping plan unchanged. Address the outstanding findings.");
  }
  return { result, output, validation };
}
