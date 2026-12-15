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

import type { ModelRunInfo } from "./model-usage.js";

export type JsonSchema = Record<string, unknown>;

/** The model-facing tool that hands an objective to a registered specialist. `task` keeps work whose steps the lead writes. */
export const SPECIALIST_DELEGATION_TOOL = "delegate_specialist";

/** Whether a tool call starts a child Agent for the lead, whichever entry it used. */
export function isDelegationToolName(name: string): boolean {
  return name === "task" || name === SPECIALIST_DELEGATION_TOOL;
}

/**
 * A deliverable declaration is only trusted when it is an explicit relative
 * file path. Free-text requirements ("a short summary", "JSON with fields …"),
 * absolute host paths and URLs are not deliverable identities and are ignored:
 * the Reviewer then reports completeness as unconfirmed instead of guessing.
 *
 * Scientific deliverables span formats no product list can enumerate (`.fasta`,
 * `.vcf`, `.nc`, `.cif`, `.ipynb` …), so the extension is not whitelisted: a
 * short alphanumeric suffix is enough, and a missing extension is what makes a
 * requirement prose rather than a file.
 */
const DELIVERABLE_EXTENSION = /\.[A-Za-z0-9]{1,10}$/u;
const WINDOWS_SEPARATOR = /\\/gu;
export const MAX_DECLARED_PATH_LENGTH = 200;

export function declaredDeliverablePath(requirement: string): string | undefined {
  const trimmed = requirement.trim();
  if (!trimmed || trimmed.length > MAX_DECLARED_PATH_LENGTH) return undefined;
  // Free-text requirements contain spaces or prose punctuation; a deliverable is one token.
  if (/[\s,;:()[\]{}*?<>|"'`]/u.test(trimmed)) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) return undefined;
  // An absolute host path identifies a machine location, not a task deliverable.
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(trimmed)) return undefined;
  const path = trimmed.replace(WINDOWS_SEPARATOR, "/").replace(/^\.\//u, "").replace(/^\/+/u, "").replace(/\/+$/u, "");
  // A relative path may not climb: `outputs/../predictions.npy` is a notation,
  // not the file the Reviewer will look for, and it never matches a real path.
  if (!path || path.split("/").some((segment) => segment === "..")) return undefined;
  if (!DELIVERABLE_EXTENSION.test(path)) return undefined;
  // A bare name is allowed and matched exactly (see deliverableMatchScore): the
  // lead Agent's root-level deliverables keep their gate, while `predictions.npy`
  // can no longer stand in for `output/cl3/predictions.npy`.
  return path;
}

export interface SubagentBrief {
  collaborationRules: string[];
  constraints: string[];
  goal: string;
  /** Required child-local input files; delivery is checked before execution. */
  inputRequirements?: string[];
  outputJsonSchema?: JsonSchema;
  outputRequirements: string[];
  version?: number;
}

export interface SubagentResultValidation {
  /** Terminal outcome of bounded format repair, independent of the original validation error. */
  repairFailure?: "timeout" | "failed" | "exhausted";
  errors: string[];
  schema?: JsonSchema;
  status: "failed" | "passed" | "skipped";
  validatedAt: string;
}

export interface UpdateSubagentBriefRequest {
  brief: SubagentBrief;
}

/**
 * Host assessment of what a task actually delivered, written when the task
 * ends. It is independent of the execution status: a task can end normally and
 * still have delivered nothing.
 */
export interface SubagentDelivery {
  /**
   * `ready` meets the role's delivery contract. `partial` delivered some of the
   * requested outputs. `missing` delivered nothing usable and reported no
   * explicit no-evidence conclusion.
   */
  status: "ready" | "partial" | "missing";
  /** Delivered package files as workspace-relative paths, verified to exist when the task ended. */
  files: string[];
  /** Artifacts the task declared, with the version each was declared at. */
  artifacts: Array<{ artifactId: string; version: number }>;
  /** Requested outputs that were not delivered. */
  missing: string[];
  /** Coverage the role reported for its package, when the role reports one. */
  coverage?: "SUFFICIENT" | "PARTIAL" | "INSUFFICIENT";
  /** Host-observed result for an immutable report. Missing sections require correction. */
  audit?: { writerId: string; artifactId: string; versionId: string; hash: string; missing?: string[] };
  /** Publication is independent of the immutable internal analysis package. */
  publication?: { required: string[]; published: string[]; missing: string[] };
  assessedAt: string;
  /** Why the host reached this status. */
  note?: string;
}

export interface SubagentInput {
  /** Select declared workflow stages with the first dispatch; immutable for this request. */
  workflow?: { skillId: string; profiles: string[] };
  /** Optional host-enforced analysis workflow phase. */
  analysisPhase?: "plan" | "review-plan" | "implement";
  planTaskId?: string;
  planReviewTaskId?: string;
  brief?: SubagentBrief;
  description: string;
  inputPaths?: string[];
  /** Host-selected finished task whose parent-input receipt pins inputPaths. */
  inputSnapshotFromTaskId?: string;
  /** Explicit files from finished tasks in this Session, copied from one committed snapshot per source. */
  inputSources?: Array<{
    subagentId: string;
    /** File paths or directory prefixes ending in /; expanded from the selected immutable snapshot. */
    paths: string[];
    /** Reuse only files that this finished task received from the named source. */
    snapshotFromTaskId?: string;
    /** A retained file checkpoint created by the source task before later edits. */
    checkpointId?: string;
  }>;
  maxTurns?: number;
  prompt: string;
  specialistId?: string;
  /** Set by the specialist tool, never inferred from a session preset or a legacy task. */
  specialistDelegation?: true;
  subagentType?: string;
  timeoutSeconds?: number;
  tools?: string[] | null;
}

export interface SubagentHandoff {
  /** Host checkpoint of the implementation manifest, pending independent evaluation. */
  analysisBundle?: { checkpointId: string; digest: string; paths: string[] };
  /** Actual parent Workspace inputs, pinned to one committed snapshot; never a synthetic task source. */
  parentSnapshot?: {
    workspaceId: string;
    snapshot: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
    paths: string[];
    snapshotFromTaskId?: string;
  };
  /** Host-recorded input versions; a receipt of delivery, not scientific approval. */
  sourceSnapshots?: Array<{
    subagentId: string;
    workspaceId: string;
    snapshot: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
    paths: string[];
    snapshotFromTaskId?: string;
    checkpointId?: string;
  }>;
  /** Stable independent Workspace identity; absent on legacy parent-directory handoffs. */
  workspaceId?: string;
  inputPaths: string[];
  manifestPath: string;
  privateWorkspacePath: string;
  skippedInputPaths?: Array<{
    path: string;
    reason: string;
    size?: number;
  }>;
}

export interface SubagentUsage {
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number | null;
  totalTokens: number;
}

export interface SubagentStep {
  content: string;
  /** Intermediate tool output retained alongside the terminal result. */
  progress?: string;
  createdAt: string;
  /** Full structured tool result details, when the step records a completed tool call. */
  details?: unknown;
  id: string;
  /** Raw tool input retained when a completed tool step replaces its running snapshot. */
  input?: string;
  /** Exact structured arguments; input remains the compact chat summary. */
  args?: Record<string, unknown>;
  kind: "assistant" | "system" | "thinking" | "tool";
  status?: "completed" | "failed" | "running";
  toolCallId?: string;
  toolName?: string;
}

export interface Subagent {
  runtimeOptions?: Exclude<import("./specialist.js").SpecialistRuntime, { kind: "native" }>;
  /** Credential-free interactive setup state; the secret travels over a dedicated API. */
  runtimeInput?: { id: string; runtime: "codex" | "claude-code" | "acp"; state: "pending" | "configured" };
  runtimeSessionId?: string;
  runtimeDiagnostics?: {
    failureReason?: "unavailable" | "policy_or_task" | "cancelled" | "timeout";
    fallbackCount: number;
    sandboxProbe?: { ok: boolean; mode: "sandbox" | "direct" };
  };
  /** Closed model history in the existing agent-state pool, never executable replay. */
  contextRef?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
  createdAt: string;
  error?: string;
  failureCode?: "MODEL_OUTPUT_LIMIT";
  finishedAt?: string;
  handoff?: SubagentHandoff;
  id: string;
  input: SubagentInput;
  /**
   * The terminal status is a placeholder, not a reported outcome: the API process
   * exited while this child was still working. The delegated task can still be
   * resumed from the committed context, and the turn that finishes it records the
   * real outcome.
   */
  interruptedByRestart?: boolean;
  maxTurns: number;
  /** The bound the engine actually enforces. It can be lower than `maxTurns`
   *  when the configured budget is above the engine's hard ceiling, so a reader
   *  must not assume `maxTurns` is what stopped the child (#1106). */
  effectiveMaxTurns?: number;
  model?: ModelRunInfo;
  parentTurnId: string;
  resultValidation?: SubagentResultValidation;
  rawStructuredResult?: string;
  /** Automatic in-run delivery resumes already spent on this task. */
  redeliveries?: number;
  /** Host delivery assessment. Absent on records written before delivery contracts existed. */
  delivery?: SubagentDelivery;
  structuredResult?: unknown;
  sessionId: string;
  /** Exact executable Specialist configuration used for this task. */
  specialistConfigHash?: string;
  specialistId?: string;
  status: "cancelled" | "completed" | "failed" | "running" | "timed_out";
  steps: SubagentStep[];
  timeoutSeconds: number;
  turnCount: number;
  usage?: SubagentUsage;
}
