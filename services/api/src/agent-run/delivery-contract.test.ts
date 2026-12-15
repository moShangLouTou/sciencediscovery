// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VersionStore } from "@sciencediscovery/cas";
import type { Subagent } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { normalizeSubagentBrief } from "../subagent-brief.js";
import { publishRequestedFiles, workspaceOutputFiles } from "./analysis-delivery.js";
import { assessDelivery, deliveredManifest, deliveryManifestRole, redeliveryPrompt, withDeliveryManifest } from "./delivery-contract.js";
import type { WorkflowContract } from "./workflow-contract.js";
import { selectedWorkflowContract } from "./workflow-contract.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const searcher = "builtin-literature-searcher";
const extractor = "builtin-evidence-extractor";
const engineer = "builtin-code-engineer";
const evaluator = "builtin-result-evaluator";
const writer = "builtin-report-writer";
const selected = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: { version: 1,
  required_specialist_ids: [searcher, extractor, engineer, evaluator, writer], after: { [engineer]: [extractor] },
  analysis_preflight: { engineer_id: engineer, reviewer_id: evaluator } } } }]);
assert.ok(selected);
const contract: WorkflowContract = selected;

type Extra = Partial<Pick<Subagent, "handoff" | "resultValidation" | "status">> & { brief?: Subagent["input"]["brief"]; result?: unknown };
function task(role: string, extra: Extra = {}): Subagent {
  const { brief, result, ...rest } = extra;
  return { id: `task-${role}`, specialistId: role, sessionId: "session", parentTurnId: "run", createdAt: "2026-12-14T00:00:00.000Z",
    input: { description: `${role} task`, prompt: "Do the work", specialistId: role, ...(brief ? { brief } : {}) },
    status: "completed", turnCount: 5, maxTurns: 60, timeoutSeconds: 600, steps: [],
    ...(result !== undefined ? { structuredResult: result, resultValidation: { status: "passed", errors: [], validatedAt: "2026-12-14T00:00:00.000Z" } } : {}),
    ...rest };
}
const facts = (paths: string[], artifacts: Array<{ artifactId: string; version: number }> = []) =>
  ({ files: new Map(paths.map(path => [path, 120])), artifacts });
const manifest = (status: string, files: string[], missing: string[] = []) => ({ status, files, missing, summary: "Coverage notes" });

test("a package-delivering role ends with the host delivery result and keeps its objective", () => {
  assert.equal(deliveryManifestRole(searcher, contract), true);
  assert.equal(deliveryManifestRole(engineer, contract), false);
  assert.equal(deliveryManifestRole(searcher, undefined), false, "outside an active workflow the role keeps its own contract");
  assert.equal(deliveryManifestRole("custom-role", contract), false);
  const prepared = withDeliveryManifest({ description: "Retrieve BRCA1 evidence", prompt: "Find sources", specialistId: searcher,
    brief: { goal: "Verified sources", constraints: ["2020-2025 only"], collaborationRules: ["Report gaps"], outputRequirements: ["literature_sources.json"] } });
  assert.ok(prepared.brief);
  assert.equal(prepared.brief.goal, "Verified sources");
  // The host rules are appended to the caller's own: a brief that carries its own constraints does not lift them.
  assert.deepEqual(prepared.brief.constraints, ["2020-2025 only",
    "Use the stated criteria and source restrictions. Never invent a source quota or a minimum number of results."]);
  assert.deepEqual(prepared.brief.collaborationRules, ["Report gaps", "Report evidence gaps honestly."]);
  assert.deepEqual(prepared.brief.outputRequirements.map(item => item.slice(0, 40)), ["literature_sources.json",
    "Write the complete package to the worksp", "Return only the host delivery result: ex"]);
  assert.equal(prepared.prompt, "Find sources");
  assert.deepEqual(Object.keys(prepared.brief.outputJsonSchema?.properties as object).sort(), ["files", "missing", "status", "summary"]);
  // The lead's own requirements stay: a bare path among them is an output the host checks.
  const named = withDeliveryManifest({ description: "Extract", prompt: "Extract", specialistId: extractor,
    brief: { goal: "Table", constraints: ["Traceable"], collaborationRules: ["Report gaps"], outputRequirements: ["evidence_table.csv", "Use 26 columns"] } });
  assert.deepEqual(named.brief?.outputRequirements.slice(0, 2), ["evidence_table.csv", "Use 26 columns"]);
  assert.equal(named.brief?.outputRequirements.length, 4);
  assert.doesNotThrow(() => normalizeSubagentBrief(prepared.brief), "the host result stays within the public Brief limits");
  const bare = withDeliveryManifest({ description: "Extract effect sizes", prompt: "Extract", specialistId: extractor });
  assert.equal(bare.brief?.goal, "Extract effect sizes");
});

test("a delivery resume asks only for the missing files and restates the delivery result", () => {
  const prompt = redeliveryPrompt(["literature_sources.json", "source_notes.md"]);
  assert.match(prompt, /- literature_sources\.json\n- source_notes\.md/);
  assert.match(prompt, /Do not repeat retrieval or extraction/);
  assert.match(prompt, /status INSUFFICIENT/);
  assert.match(prompt, /"required":\["status","files","summary"\]/);
  assert.match(redeliveryPrompt([]), /No package file was written/);
});

test("a delivered package is ready; an absent requested output makes it partial; nothing delivered is missing", () => {
  // Only a bare relative path is a deliverable identity; prose requirements are not (see declaredDeliverablePath).
  const brief = { goal: "Sources", constraints: ["Verified only"], collaborationRules: ["Report gaps"], outputRequirements: ["literature_sources.json"] };
  const ready = assessDelivery(task(searcher, { brief, result: manifest("SUFFICIENT", ["literature_sources.json"]) }), facts(["literature_sources.json", "build_package.py"]), contract);
  assert.deepEqual(ready?.status, "ready");
  assert.deepEqual(ready?.files, ["literature_sources.json"]);
  assert.equal(ready?.coverage, "SUFFICIENT");
  const partial = assessDelivery(task(searcher, { brief, result: manifest("SUFFICIENT", ["literature_candidates.jsonl"]) }),
    facts(["literature_candidates.jsonl"]), contract);
  assert.deepEqual(partial?.status, "partial");
  assert.deepEqual(partial?.missing, ["literature_sources.json"]);
  // The 2026-12-14 run: the search ended normally after 59 turns with no package file.
  const nothing = assessDelivery(task(searcher, { brief, result: manifest("PARTIAL", []) }), facts(["build_package.py"]), contract);
  assert.deepEqual(nothing?.status, "missing");
  assert.deepEqual(nothing?.files, []);
});

test("an explicit no-evidence conclusion is delivered unless a file that was asked for is missing", () => {
  const insufficient = assessDelivery(task(searcher, { result: manifest("INSUFFICIENT", []) }), facts([]), contract);
  assert.equal(insufficient?.status, "ready");
  assert.equal(insufficient?.coverage, "INSUFFICIENT");
  // The 2026-12-14 23:58 run: an extraction reported INSUFFICIENT because it ran out of turns before
  // writing its three files, first after staging its sources and then without any file at all.
  const table = ["evidence_table.csv", "extraction_notes.md", "extraction_gaps.md"];
  const staged = assessDelivery(task(extractor, { result: manifest("INSUFFICIENT", ["extraction/txt/barnes2020.txt"], table) }),
    facts(["extraction/txt/barnes2020.txt"]), contract);
  assert.equal(staged?.status, "partial");
  const nothing = assessDelivery(task(extractor, { result: manifest("INSUFFICIENT", [], table) }), facts([]), contract);
  assert.deepEqual(nothing?.status, "missing");
  assert.deepEqual(nothing?.missing, table);
  const named = { goal: "Table", constraints: ["Traceable"], collaborationRules: ["Report gaps"], outputRequirements: ["evidence_table.csv"] };
  assert.equal(assessDelivery(task(extractor, { brief: named, result: manifest("INSUFFICIENT", ["notes.md"]) }), facts(["notes.md"]), contract)?.status,
    "partial", "INSUFFICIENT never excuses a requested file");
  // Prose gaps are not undelivered files: this search delivered its package.
  const search = assessDelivery(task(searcher, { result: manifest("PARTIAL", ["literature_sources.jsonl", "source_package_brca1.md"],
    ["Any UK Biobank BRCA1 breast-cancer OR/HR", "Full author/title metadata for Ann Oncol 2025"]) }),
    facts(["literature_sources.jsonl", "source_package_brca1.md"]), contract);
  assert.equal(search?.status, "ready");
  assert.equal(search?.coverage, "PARTIAL");
  const phantom = assessDelivery(task(extractor, { result: manifest("SUFFICIENT", ["data/evidence.json", "coverage.md"]) }), facts(["coverage.md"]), contract);
  assert.equal(phantom?.status, "partial");
  assert.deepEqual(phantom?.files, ["coverage.md"]);
  assert.deepEqual(phantom?.missing, ["data/evidence.json"]);
  assert.match(phantom?.note ?? "", /1 declared file\(s\) do not exist/);
  // A gap the role reports in prose is information for the reader, not an undelivered file.
  const gap = assessDelivery(task(extractor, { result: manifest("PARTIAL", ["data/evidence.json"], ["abstracts for two sources"]) }), facts(["data/evidence.json"]), contract);
  assert.equal(gap?.status, "ready");
  assert.deepEqual(gap?.missing, ["abstracts for two sources"]);
  // A source that could not be read is not an output that was not written: URLs, DOIs and other identifiers stay readable gaps.
  const unread = ["https://example.com/full-text.html", "10.1038/s41586-020-1234", "arXiv:2101.12345", "PMID:12345678"];
  const sources = assessDelivery(task(extractor, { result: manifest("PARTIAL", ["data/evidence.json"], unread) }), facts(["data/evidence.json"]), contract);
  assert.equal(sources?.status, "ready");
  assert.deepEqual(sources?.missing, unread);
  const absent = assessDelivery(task(extractor, { result: manifest("PARTIAL", ["data/evidence.json"], ["data/gaps.md", ...unread]) }), facts(["data/evidence.json"]), contract);
  assert.equal(absent?.status, "partial", "a reported path that was not written still makes the delivery incomplete");
  assert.equal(assessDelivery(task(extractor, { status: "failed", result: manifest("SUFFICIENT", []) }), facts([]), contract)?.status, "missing",
    "a task that failed is assessed like any other; a cancelled one is not");
  assert.equal(assessDelivery(task(extractor, { status: "cancelled", result: manifest("SUFFICIENT", []) }), facts([]), contract), undefined);
});

test("a task that was cut off is assessed on what it retained; a cancelled one is not assessed", () => {
  const named = { goal: "Table", constraints: ["Traceable"], collaborationRules: ["Report gaps"], outputRequirements: ["evidence_table.csv"] };
  // The budget ran out after the extractor staged its sources: no delivery result says which files are the package.
  const cutOff = assessDelivery(task(extractor, { status: "timed_out", brief: named }),
    facts(["extraction/txt/barnes2020.txt", "build_package.py", "inputs/sources.json"]), contract);
  assert.equal(cutOff?.status, "partial");
  assert.deepEqual(cutOff?.files, ["extraction/txt/barnes2020.txt", "build_package.py"]);
  assert.deepEqual(cutOff?.missing, ["evidence_table.csv"]);
  assert.match(cutOff?.note ?? "", /ended before it returned a delivery result/);
  assert.equal(assessDelivery(task(extractor, { status: "failed" }), facts([]), contract)?.status, "missing");
  assert.equal(assessDelivery(task(extractor, { status: "cancelled", brief: named }), facts(["evidence_table.csv"]), contract), undefined,
    "a task the user cancelled is never resumed");
  // A file-delivering role is judged by the outputs that exist, whether or not the task concluded.
  const brief = { goal: "Brief", constraints: [], collaborationRules: [], outputRequirements: ["evidence_brief.md"] };
  assert.equal(assessDelivery(task(writer, { status: "timed_out", brief }), facts(["evidence_brief.md"]), contract)?.status, "ready");
  assert.equal(assessDelivery(task(writer, { status: "failed", brief }), facts(["draft.md"]), contract)?.status, "missing");
  const interrupted = redeliveryPrompt(["evidence_table.csv"], "Subagent exceeded maxTurns=60");
  assert.match(interrupted, /^Your previous run did not finish: Subagent exceeded maxTurns=60\. Its workspace, files and saved context are intact\.\nThese requested outputs were not delivered:\n- evidence_table\.csv\n/);
  assert.match(interrupted, /Finish the delivery from the results already in your context or on disk/);
});

test("the manifest the lead reads moves a file that was never written to missing", () => {
  const extractor = task("builtin-evidence-extractor", { result: manifest("PARTIAL", ["analysis/input/evidence_table.csv", "analysis/input/extraction_gaps.md"]) });
  // The next stage was handed extraction_gaps.md and failed before its first turn.
  const truthful = deliveredManifest(extractor, ["analysis/input/evidence_table.csv"]);
  assert.deepEqual(truthful?.files, ["analysis/input/evidence_table.csv"]);
  assert.deepEqual(truthful?.missing, ["analysis/input/extraction_gaps.md"]);
  assert.equal(deliveredManifest(extractor, ["analysis/input/evidence_table.csv", "analysis/input/extraction_gaps.md"]), undefined);
});

test("file-delivering roles are checked structurally and custom roles keep their own contract", () => {
  const brief = { goal: "Brief", constraints: ["Cite sources"], collaborationRules: ["No new findings"], outputRequirements: ["evidence_brief.md"] };
  assert.equal(assessDelivery(task(writer, { brief }), facts(["evidence_brief.md", "inputs/evidence.json"]), contract)?.status, "ready");
  assert.deepEqual(assessDelivery(task(writer, { brief }), facts(["draft.md"], [{ artifactId: "a", version: 2 }]), contract)?.artifacts, [{ artifactId: "a", version: 2 }]);
  const undelivered = assessDelivery(task(writer, { brief }), facts(["draft.md"]), contract);
  assert.equal(undelivered?.status, "missing");
  assert.deepEqual(undelivered?.missing, ["evidence_brief.md"]);
  assert.deepEqual(assessDelivery(task(writer, { brief }), facts(["evidence_brief.md", "draft.md"]), contract)?.missing, []);
  const plain = { ...contract, analysisPreflight: undefined };
  assert.equal(assessDelivery(task(engineer), facts(["inputs/data.csv"]), plain)?.status, "missing", "delivered inputs are not outputs");
  assert.equal(assessDelivery(task(engineer), facts(["inputs/data.csv", "analysis.py"]), plain)?.status, "ready");
  assert.equal(assessDelivery(task("custom-checker"), facts([]), contract), undefined);
  assert.equal(assessDelivery(task(searcher), facts([]), undefined), undefined);
});

test("a sealed implementation is ready with its package; read-only phases and unsealed legacy work stay unassessed", () => {
  const bundle = { checkpointId: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d", digest: `sha256:${"c".repeat(64)}`, paths: ["analysis/run.py", "results/summary.csv"] };
  const sealed = task(engineer, { handoff: { workspaceId: "ws", inputPaths: [], manifestPath: "handoff.json", privateWorkspacePath: "subagents/x", analysisBundle: bundle },
    result: { code: ["analysis/run.py"], data: ["data.csv"], results: ["results/summary.csv"], summary: ["README.md"] } });
  sealed.input.analysisPhase = "implement";
  const delivered = assessDelivery(sealed, facts([]), contract);
  assert.equal(delivered?.status, "ready");
  assert.deepEqual(delivered?.files, bundle.paths);
  // A grouping plan is read-only: its proposal is the delivery, and judging it by files would stall the workflow.
  const grouping = task(engineer, { result: { group_by: ["metric"] } });
  grouping.input.analysisPhase = "plan";
  assert.equal(assessDelivery(grouping, facts([]), contract), undefined);
  // An implementation resumed from before sealing never meets the manifest check and keeps its earlier meaning.
  const legacy = task(engineer, { result: { code: ["analysis.py"], data: ["data.csv"], results: ["results.csv"], summary: ["summary.md"] },
    handoff: { workspaceId: "ws", inputPaths: [], manifestPath: "handoff.json", privateWorkspacePath: "subagents/x" } });
  legacy.input.analysisPhase = "implement";
  assert.equal(assessDelivery(legacy, facts(["analysis.py"]), contract), undefined);
});

test("workspace output sizes exclude handoff bookkeeping", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-delivery-files-"));
  const cas = await mkdtemp(join(tmpdir(), "sd-delivery-cas-"));
  context.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(cas, { recursive: true, force: true })]));
  await mkdir(join(root, "subagents", "child"), { recursive: true });
  await writeFile(join(root, "sources.json"), "{}");
  await writeFile(join(root, "handoff.json"), "{}");
  await writeFile(join(root, "subagents", "child", "notes.txt"), "x");
  await writeFile(join(root, "empty.csv"), "");
  const files = await workspaceOutputFiles(new VersionStore(cas), root);
  assert.deepEqual(Object.fromEntries(files), { "sources.json": 2, "empty.csv": 0 });
});

test("a requested file omitted from the model manifest still reaches the next stage", () => {
  const source = task(searcher, { brief: { goal: "Sources", constraints: [], collaborationRules: [], outputRequirements: ["evidence.json"] },
    result: manifest("SUFFICIENT", ["fetch.py"]) });
  const delivery = assessDelivery(source, facts(["fetch.py", "evidence.json"]), contract);
  assert.equal(delivery?.status, "ready");
  assert.deepEqual(delivery?.files, ["evidence.json", "fetch.py"]);
  assert.deepEqual(deliveredManifest(source, delivery.files)?.files, delivery.files);
});

test("publication reuses declarations and preserves sealed work on a missing or failed output", async () => {
  const input = task(engineer, { brief: { goal: "Analyze", constraints: [], collaborationRules: [],
    outputRequirements: ["code.py", "data.csv", "unavailable.md", "inputs/private.csv", "summary.md"] } });
  const calls: string[] = [];
  const result = await publishRequestedFiles(input, facts(["data.csv", "code.py", "summary.md", "debug.log"]).files,
    new Set(["code.py"]), async ({ path }) => {
      calls.push(path);
      if (path === "summary.md") throw new Error("Publication failed");
    });
  assert.deepEqual(calls, ["data.csv", "summary.md"]);
  assert.deepEqual(result.published, ["code.py", "data.csv"]);
  assert.deepEqual(result.missing, ["unavailable.md", "summary.md"]);
});

test("ordinary specialist delegations require every named output to be non-empty, independently of artifacts", () => {
  const child = task("custom-checker", { brief: { goal: "Check", constraints: [], collaborationRules: [],
    outputRequirements: ["result.csv", "notes.md"] } });
  const retained = facts(["result.csv"], [{ artifactId: "other", version: 1 }]);
  retained.files.set("notes.md", 0);
  assert.equal(assessDelivery(child, retained, undefined), undefined, "legacy task");
  child.input.specialistDelegation = true;
  const partial = assessDelivery(child, retained, undefined);
  assert.equal(partial?.status, "partial");
  assert.deepEqual(partial?.missing, ["notes.md"]);
  assert.deepEqual(partial?.files, ["result.csv"]);
  assert.equal(assessDelivery(child, facts([]), undefined)?.status, "missing");
  assert.equal(assessDelivery(child, facts(["result.csv", "notes.md"]), undefined)?.status, "ready");
  delete child.input.brief;
  assert.equal(assessDelivery(child, facts([]), undefined), undefined);
});
