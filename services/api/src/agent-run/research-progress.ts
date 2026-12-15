// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { committedWorkspaceSnapshot, workspaceSnapshotFiles, type AgentStateRef, type VersionStore } from "@sciencediscovery/cas";
import type { Subagent, SubagentHandoff, SubagentInput, SubagentStep } from "@sciencediscovery/schema";
import type { WorkflowContract } from "./workflow-contract.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function id(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return;
  const text = String(value).trim();
  return /^[\w.-]{1,96}$/.test(text) ? text : undefined;
}

function identifiers(row: Record<string, unknown>, kind: "pmid" | "doi") {
  const citation = typeof row.citation === "string" ? row.citation : "";
  const pattern = kind === "pmid" ? /\bPMID\s*[:#]?\s*(\d{1,10})\b/gi
    : /\b(10\.\d{4,9}\/[-._;()/:a-z0-9]+)/gi;
  const direct = row[kind] ?? row[kind.toUpperCase()];
  const values = typeof direct === "string" || typeof direct === "number" ? [String(direct)] : [];
  for (const match of citation.matchAll(pattern)) {
    if (match[1]) values.push(match[1]);
  }
  return new Set(values.map(value => value.trim().toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//, "")
    .replace(/[.;]+$/, "")).filter(value => kind === "pmid" ? /^\d{1,10}$/.test(value)
      : /^10\.\d{4,9}\/[-._;()/:a-z0-9]{1,200}$/.test(value)));
}

/** Compare explicit identifiers only. No title matching, inferred citations or changes to source bytes. */
export function evidenceIndex(packages: readonly unknown[]) {
  const references = new Map<string, Record<string, unknown> | null>();
  for (const pkg of packages) {
    if (!record(pkg) || !Array.isArray(pkg.sources)) continue;
    for (const source of pkg.sources) {
      if (!record(source)) continue;
      const key = id(source.ref ?? source.source_id ?? source.id);
      if (key) references.set(key, references.has(key) ? null : source);
    }
  }
  if (!references.size) return;
  return (document: unknown) => {
    if (!record(document)) return;
    const errors = new Set<string>();
    sections: for (const section of ["observations", "sources_without_usable_estimates"]) {
      const rows = document[section];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!record(row)) continue;
        const key = id(row.source_id);
        const source = key && references.get(key);
        if (!key || !source) continue;
        for (const kind of ["pmid", "doi"] as const) {
          const expected = identifiers(source, kind);
          const actual = identifiers(row, kind);
          if (expected.size !== 1 || actual.size !== 1 || expected.has([...actual][0] ?? "")) continue;
          errors.add(`${section}[${key}] ${kind.toUpperCase()} ${[...actual][0]} differs from delivered source ${[...expected][0]}`);
          if (errors.size >= 4) break sections;
        }
      }
    }
    if (errors.size) return `Evidence identifier conflict: ${[...errors].join("; ")}. Verify against the delivered records, correct only conflicting citations and revalidate before publishing. Do not change estimates or guess identifiers.`;
  };
}

const maxJsonBytes = 4 * 1024 * 1024;

function parseJson(text: unknown) {
  if (typeof text !== "string" || text.length > maxJsonBytes) return;
  try { return JSON.parse(text) as unknown; } catch { return; }
}

async function* readPackages(versions: VersionStore, snapshot: AgentStateRef, selected?: string[]) {
  const paths = selected?.filter(path => /\.json$/i.test(path));
  if (paths && !paths.length) return;
  const files = await workspaceSnapshotFiles(versions, snapshot, paths);
  for (const file of files) {
    if (!/\.json$/i.test(file.path) || file.content.size > maxJsonBytes || (paths ? !paths.includes(file.path)
      : /^(inputs\/|tracks\/|subagents\/|handoff\.json$)/.test(file.path))) continue;
    const doc = parseJson((await versions.readData(file.content)).toString("utf8"));
    if (record(doc) && (doc.sources || doc.observations || doc.sources_without_usable_estimates)) yield doc;
  }
}

export async function deliveredReferences(versions: VersionStore, handoff: SubagentHandoff) {
  const packages: unknown[] = [];
  for (const receipt of [...handoff.sourceSnapshots ?? [], handoff.parentSnapshot]) {
    if (!receipt) continue;
    for await (const doc of readPackages(versions, receipt.snapshot, receipt.paths)) {
      if (Array.isArray(doc.sources)) packages.push(doc);
    }
  }
  return evidenceIndex(packages);
}

export async function evidenceConflict(versions: VersionStore, root: string, check: ReturnType<typeof evidenceIndex>) {
  if (!check) return;
  for await (const doc of readPackages(versions, await committedWorkspaceSnapshot(versions, root))) {
    const conflict = check(doc);
    if (conflict) return conflict;
  }
}

/** An explicitly selected checkpoint can predate the extractor's final correction. */
export async function assertPlanningEvidence(versions: VersionStore, handoff: SubagentHandoff, getTask: (id: string) => Subagent | undefined) {
  for (const receipt of handoff.sourceSnapshots ?? []) {
    const task = getTask(receipt.subagentId);
    if (!task?.handoff || (task.specialistId ?? task.input.specialistId) !== "builtin-evidence-extractor") continue;
    const check = await deliveredReferences(versions, task.handoff);
    if (!check) continue;
    for await (const doc of readPackages(versions, receipt.snapshot, receipt.paths)) {
      if (check(doc)) throw new Error(`Selected evidence from ${task.id} conflicts with its source identifiers. Select the corrected extraction before planning.`);
    }
  }
}

function timeWeight(role: string) {
  if (role === "builtin-literature-searcher") return 2;
  if (role === "builtin-evidence-extractor") return 1.5;
  return 1;
}

/** Soft allowance at dispatch. Include the current role once, even on a repair of a completed stage. */
export function researchTimeShareMs(remainingMs: number, role: string, pendingRoles: readonly string[]) {
  const roles = new Set(pendingRoles);
  roles.add(role);
  let totalWeight = 0;
  for (const pending of roles) totalWeight += timeWeight(pending);
  return Math.max(1, remainingMs) * timeWeight(role) / totalWeight;
}

// Gateway hints live for one request. Recompute both budgets on every eligible request.
function deliveryPhase(ratio: number) {
  return ratio >= 0.95 ? 95 : ratio >= 0.85 ? 85 : ratio >= 0.70 ? 70 : ratio >= 0.50 ? 50 : 0;
}

/**
 * One execution-local state machine. Milestones are suggestions, never tool restrictions or proof of correctness.
 * `budget` reports the model turns of the running leg, spent and allowed, for the delivery hints.
 */
export function researchProgress(contract: WorkflowContract | undefined, role: string | undefined,
  input: SubagentInput, check?: ReturnType<typeof evidenceIndex>, recheck?: () => Promise<string | undefined>,
  budget?: () => { used: number; total: number; elapsedMs?: number; shareMs?: number },
  outputFiles?: () => Promise<ReadonlyMap<string, number>>,
  publications: readonly string[] = []) {
  if (!role || !contract?.required.includes(role)) return;
  const planning = input.analysisPhase === "plan" || input.analysisPhase === "review-plan";
  const search = role === "builtin-literature-searcher";
  const extract = role === "builtin-evidence-extractor";
  const engineer = !planning && role === (contract.analysisPreflight?.engineerId ?? "builtin-code-engineer");
  const evaluator = role === (contract.analysisPreflight?.reviewerId ?? "builtin-result-evaluator");
  const writer = role === "builtin-report-writer";
  const seen = new Set<string>();
  const sent = new Set<string>();
  const messages = new Map<string, string>();
  let repeated = 0;
  let reads = 0;
  let published = false;
  // The brief has the resolved round number. A preflight never delivers implementation files.
  const pendingPublications = new Set(planning ? [] : publications.length ? publications
    : Object.keys(contract.outputs?.get(role) ?? {}).filter(path => !path.includes("{round}")));
  // Unclassified custom specialists retain their own response contract and get only late reminders.
  const firstReminder = input.analysisPhase === "review-plan" ? 85
    : input.analysisPhase === "plan" || engineer ? 70
    : search || extract || writer ? 50 : 85;
  let changed = false;
  /** Turns spent when the latest tool result arrived. */
  let spent = 0;
  let checkedPhase = 0;
  let saved: ReadonlyMap<string, number> | undefined;
  function suggest(key: string, message: string) {
    if (!sent.has(key) && !published) messages.set(key, message);
  }
  async function deliveryBand(suggestion?: string) {
    if (!budget || published) return suggestion;
    const { total, elapsedMs, shareMs } = budget();
    if (!(total > 0)) return suggestion;
    const used = spent + 1;
    const turns = deliveryPhase(used / total);
    const time = deliveryPhase(shareMs && elapsedMs ? elapsedMs / shareMs : 0);
    const phase = Math.max(turns, time);
    if (phase < firstReminder) return suggestion;
    // A slow connector can use up the stage allowance with many turns still on the clock.
    const notice = time > turns ? "The time allowance for this stage is running down. Reserve time for downstream work. "
      : `Turn budget: ${used} of ${total} model turns used. `;
    if (input.analysisPhase === "plan") {
      if (phase === 70) return notice + "Check the grouping proposal against the required dimensions and representative evidence.";
      if (phase === 85) return notice + "Stop optional refinements to the grouping proposal. Verify the required checks and source locators.";
      return notice + "Finish the necessary checks and return the grouping proposal in the required format. Record evidence gaps honestly.";
    }
    if (input.analysisPhase === "review-plan") {
      return notice + (phase === 85
        ? "Reserve time for the remaining independent plan review checks."
        : "Return the independent plan review now. ACCEPT only if every check passed. Use REVISE with concrete corrections for failed or uncertain checks.");
    }
    if (phase === 50) {
      const save = "Check what is already saved. Save verified results incrementally in the requested files.";
      return notice + save + (suggestion ? ` ${suggestion}` : "");
    }

    // Snapshot once per phase and after relevant writes, never on every read or model retry.
    if (outputFiles && pendingPublications.size && checkedPhase !== phase) {
      saved = await outputFiles().catch(() => undefined);
      checkedPhase = phase;
    }
    const snapshot = saved;
    const missing = snapshot && [...pendingPublications].filter(path => !snapshot.get(path));
    const status = !missing ? "" : missing.length
      ? ` Missing or empty required files: ${JSON.stringify(missing)}.`
      : " Required files are present.";
    if (engineer) {
      if (phase === 70) return notice + "Check implementation progress, execution results and outstanding validation." + status;
      if (phase === 85) return notice + "Stop optional optimization. Run necessary checks and repair concrete failures." + status;
      return notice + "Complete essential validation and submit the required result. Report failed or unfinished checks. File presence alone does not prove successful execution." + status;
    }
    if (evaluator) {
      if (phase === 85) return notice + "Reserve time for the remaining independent evaluation checks." + status;
      const properties = input.brief?.outputJsonSchema?.properties;
      const disposition = record(properties) ? properties.disposition : undefined;
      const blocked = record(disposition) && Array.isArray(disposition.enum) && disposition.enum.includes("BLOCKED")
        ? " Use BLOCKED for unresolved prerequisites." : "";
      return notice + "Return the evaluation in the required format based on actual checks. Never approve unverified results." + blocked + status;
    }
    if (!search && !extract && !writer) {
      return notice + (phase === 85 ? "Reserve time for mandatory checks."
        : "Return the assigned result in the required format. Report any unresolved checks honestly.") + status;
    }
    if (phase === 95) {
      return notice + "Finish with your final result now. Do not call any more tools. Use the required response format and report any missing outputs honestly." + status;
    }
    const stop = writer ? "Finalize the report from verified sources. Start no new research or analysis."
      : "Start no new searches or fetches. This includes MCP, web, sandbox network requests and scripts run through shell or Python.";
    if (phase === 85) return notice + stop + " Only save existing results or repair a specific delivery defect." + status;
    if (missing?.length === 0) return notice + stop + status + " Report gaps and finish unless a concrete defect needs repair.";
    if (writer) return notice + "Save a complete report draft from verified sources now and identify unresolved gaps." + status;
    return notice + "Write the requested output files now from verified results. Your next action must save the deliverables. Document gaps instead of expanding scope." + status;
  }
  return {
    observe(step: SubagentStep) {
      // A turn start and its model request are reported in either order, but every runtime has counted
      // the turn of a tool result by the time that result ends.
      if (budget && step.kind === "tool") spent = Math.max(spent, budget().used);
      if (step.kind !== "tool" || step.status !== "completed") return;
      const name = step.toolName;
      const detail = record(step.details) ? step.details : {};
      if (name === "declare_artifact") {
        if (typeof step.args?.path === "string") pendingPublications.delete(step.args.path.replace(/^\.\//, ""));
        published = pendingPublications.size === 0;
        if (published) messages.clear();
      }
      if (search && name?.startsWith("mcp__") && Array.isArray(detail.records)) {
        const before = seen.size;
        for (const row of detail.records) {
          if (record(row) && typeof row.identifier === "string" && row.identifier) {
            seen.add(`${row.identifierType}:${row.identifier.toLowerCase()}`);
          }
        }
        repeated = before === seen.size ? repeated + 1 : 0;
        if (seen.size >= 5) suggest("coverage", "Screen the retrieved candidates now and save verified keepers with identifiers. Continue only for a named evidence gap or explicit user minimum. Candidate count alone does not establish coverage.");
        if (seen.size && repeated >= 2) suggest("overlap", "Successive searches added no new indexed identifiers. Consolidate the shortlist and document gaps before further targeted searches.");
      }
      const shell = name === "run_shell" || name === "execute_python";
      const successful = shell && detail.exitCode === 0 && (detail.outcome === undefined || detail.outcome === "succeeded");
      const files = successful && Array.isArray(detail.createdFiles) ? detail.createdFiles : [];
      if (extract && (successful || name === "read_file" || name === "fetch_webpage") && ++reads >= 5 && !sent.has("delivery")) {
        suggest("capture", "Record verified observations incrementally now, keyed by delivered source IDs. Reuse the source identifiers verbatim. Batch remaining checks and pursue only missing evidence.");
      }
      if (engineer && successful && files.some(path => typeof path === "string" && /\.(csv|tsv|json|xlsx|parquet|rds)$/i.test(path))) {
        suggest("outputs", "Execution produced data files. Verify the results and save a checkpoint before further edits.");
      }
      if (engineer && name === "subagent_files" && step.args?.operation === "checkpoint") {
        messages.delete("outputs");
        suggest("checkpoint", "Checkpoint saved. Confirm the required files, summary and validation agree. Publish remaining requested artifacts after successful validation.");
      }
      const modified = successful && Array.isArray(detail.modifiedFiles) ? detail.modifiedFiles : [];
      const writes = name === "write_file" || name === "edit_file" ? [step.args?.path] : [...files, ...modified];
      if (writes.some(path => typeof path === "string" && pendingPublications.has(path.replace(/^\.\//, "")))) checkedPhase = 0;
      if (extract && check && (name === "edit_file" && typeof step.args?.path === "string" && /\.json$/i.test(step.args.path)
        || [...files, ...modified].some(path => typeof path === "string" && /\.json$/i.test(path)))) changed = true;
      if ((search || extract) && name === "write_file" && typeof step.args?.path === "string") {
        const doc = parseJson(step.args.content);
        if (extract && !doc && typeof step.args.content === "string" && /"observations"\s*:/.test(step.args.content)
          && /\.json$/i.test(step.args.path)) {
          suggest("syntax", "Check the evidence JSON syntax before publication. Preserve the observations and repair only malformed fields.");
        }
        if (record(doc) && (search && Array.isArray(doc.sources) || extract && Array.isArray(doc.observations))) {
          messages.clear();
          const conflict = check?.(doc);
          if (conflict) messages.set("conflict", conflict);
          else suggest("delivery", "The structured package was written. Check required fields and source links, publish the requested files and report remaining gaps. Avoid reopening completed searches.");
        }
      }
    },
    async take() {
      if (changed && recheck) {
        changed = false;
        messages.delete("syntax");
        messages.delete("conflict");
        const conflict = await recheck();
        if (conflict) return conflict;
      }
      // Keep correctness warnings ahead of delivery. Never invite more exploration during closeout.
      const next = messages.entries().next().value;
      if (!next) return deliveryBand();
      const [key, message] = next;
      messages.delete(key);
      sent.add(key);
      if (key === "conflict" || key === "syntax") return message;
      return deliveryBand(message);
    },
  };
}
