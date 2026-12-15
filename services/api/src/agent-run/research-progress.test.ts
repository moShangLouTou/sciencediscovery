// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { committedWorkspaceSnapshot, VersionStore } from "@sciencediscovery/cas";
import type { SubagentStep } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { assertPlanningEvidence, deliveredReferences, evidenceConflict, evidenceIndex, researchProgress, researchTimeShareMs } from "./research-progress.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const engineer = "builtin-code-engineer";
const extractor = "builtin-evidence-extractor";
const searcher = "builtin-literature-searcher";
const contract = { required: [engineer, extractor, searcher], after: new Map() };
const input = { description: "Analyze", prompt: "Review sources" };
function tool(toolName: string, details: unknown = {}, args: Record<string, unknown> = {}): SubagentStep {
  return { kind: "tool", toolName, details, args, id: "step", content: "", status: "completed", createdAt: new Date().toISOString() };
}

test("network-dependent roles share the remaining time by weight and release it on completion", () => {
  const downstream = [engineer, "builtin-result-evaluator", "builtin-report-writer", "custom-reviewer"];
  const pending = [searcher, extractor, ...downstream];
  assert.deepEqual(pending.map(role => researchTimeShareMs(7500, role, pending)), [2000, 1500, 1000, 1000, 1000, 1000]);
  assert.equal(researchTimeShareMs(6600, extractor, [extractor, ...downstream]), 1800);
  assert.equal(researchTimeShareMs(4000, engineer, downstream), 1000);
  assert.equal(researchTimeShareMs(6000, searcher, downstream), 2000, "a repair shares time with pending roles");
  assert.equal(researchTimeShareMs(500, extractor, []), 500);
});

test("the larger search allowance delays time-based closeout without extending the turn limit", async () => {
  const clock = { used: 47, total: 80, elapsedMs: 1000, shareMs: researchTimeShareMs(4500, searcher, contract.required) };
  const progress = researchProgress(contract, searcher, input, undefined, undefined, () => clock);
  assert.ok(progress);
  progress.observe(tool("read_file"));
  assert.match(await progress.take() ?? "", /Check what is already saved/);
  clock.used = 75;
  progress.observe(tool("read_file"));
  assert.match(await progress.take() ?? "", /76 of 80.*Finish with your final result/);
});

/** A run whose latest tool result, one no milestone watches, arrived after `spent` of the leg's turns. */
function leg(total: number, role: string) {
  const state = { used: 0 };
  const progress = researchProgress(contract, role, input, undefined, undefined, () => ({ used: state.used, total }));
  assert.ok(progress);
  return { async after(spent: number) { state.used = spent; progress.observe(tool("list_files")); return progress.take(); } };
}

test("each tool result renews the current delivery instruction until the leg ends", async () => {
  const run = leg(60, searcher);
  assert.equal(await run.after(28), undefined, "29 of 60 turns is still the first half");
  assert.match(await run.after(29) ?? "", /^Turn budget: 30 of 60 model turns used\. Check what is already saved/);
  assert.match(await run.after(40) ?? "", /Check what is already saved/);
  assert.match(await run.after(41) ?? "", /^Turn budget: 42 of 60 model turns used\. Write the requested output files now/);
  assert.match(await run.after(49) ?? "", /Write the requested output files now/);
  assert.match(await run.after(50) ?? "", /^Turn budget: 51 of 60 model turns used\. Start no new searches or fetches\./);
  assert.match(await run.after(55) ?? "", /Start no new searches/);
  assert.match(await run.after(56) ?? "", /^Turn budget: 57 of 60 model turns used\. Finish with your final result/);
  assert.match(await run.after(59) ?? "", /Do not call any more tools/);
});

test("a delivery resume gets the same steps on its own 20-turn budget", async () => {
  const run = leg(20, extractor);
  assert.equal(await run.after(8), undefined);
  assert.match(await run.after(9) ?? "", /10 of 20.*Check what is already saved/);
  assert.match(await run.after(13) ?? "", /14 of 20.*Write the requested output files now/);
  assert.match(await run.after(16) ?? "", /17 of 20.*Start no new searches or fetches/);
  assert.match(await run.after(18) ?? "", /19 of 20.*Finish with your final result/);
  assert.match(await run.after(19) ?? "", /Do not call any more tools/);
});

test("a leg that crosses several bands between two tool results is told the latest step only", async () => {
  const run = leg(60, engineer);
  assert.match(await run.after(54) ?? "", /55 of 60.*Stop optional optimization/, "an engineer is not told to stop searching");
  assert.match(await run.after(59) ?? "", /60 of 60 model turns used\. Complete essential validation/);
});

test("publication ends persistent hints and the initial saving reminder preserves queued suggestions", async () => {
  let used = 0;
  const progress = researchProgress(contract, searcher, input, undefined, undefined, () => ({ used, total: 60 }));
  assert.ok(progress);
  progress.observe(tool("mcp__index__search", { records: Array.from({ length: 5 }, (_, i) => ({ identifier: String(i) })) }));
  used = 29;
  progress.observe(tool("read_file"));
  assert.match(await progress.take() ?? "", /^Turn budget: 30 of 60.*Candidate count alone/);
  assert.doesNotMatch(await progress.take() ?? "", /Candidate count alone/);
  progress.observe(tool("declare_artifact"));
  used = 56;
  progress.observe(tool("read_file"));
  assert.equal(await progress.take(), undefined);
});

test("an identifier conflict is reported before the delivery schedule", async () => {
  let used = 0;
  const check = evidenceIndex([{ sources: [{ ref: "A1", pmid: 1234 }] }]);
  const progress = researchProgress(contract, extractor, input, check, undefined, () => ({ used, total: 60 }));
  assert.ok(progress);
  used = 29;
  progress.observe(tool("write_file", {}, { path: "evidence.json", content: '{"observations":[{"source_id":"A1","pmid":8888}]}' }));
  assert.match(await progress.take() ?? "", /^Evidence identifier conflict/);
  assert.match(await progress.take() ?? "", /^Turn budget: 30 of 60/);
});

test("search notices distinguish fresh identifiers from overlap and never claim sufficient coverage", async () => {
  const progress = researchProgress(contract, searcher, input);
  assert.ok(progress);
  const batch = tool("mcp__index__search", { records: Array.from({ length: 5 }, (_, i) => ({ identifier: String(i) })) });
  progress.observe(batch);
  assert.match(await progress.take() ?? "", /Candidate count alone/);
  progress.observe(batch);
  progress.observe(tool("mcp__index__search", { records: [{ identifier: "6" }] }));
  assert.equal(await progress.take(), undefined);
  progress.observe(batch);
  progress.observe(batch);
  assert.match(await progress.take() ?? "", /no new indexed/);
  progress.observe(batch);
  assert.equal(await progress.take(), undefined);
});

test("only active engineering milestones prompt checkpoint and publication without changing task scope", async () => {
  assert.equal(researchProgress(undefined, engineer, input), undefined);
  assert.equal(researchProgress(contract, "outside-workflow", input), undefined);
  const progress = researchProgress(contract, engineer, input);
  assert.ok(progress);
  const success = tool("run_shell", { exitCode: 0, outcome: "succeeded", createdFiles: ["data.csv"] });
  progress.observe({ ...success, status: "failed" });
  progress.observe(tool("run_shell", { exitCode: 1, createdFiles: ["partial.csv"] }));
  progress.observe(tool("run_shell", { exitCode: 0, createdFiles: ["out.log"] }));
  assert.equal(await progress.take(), undefined);
  progress.observe(success);
  assert.match(await progress.take() ?? "", /save a checkpoint/);
  progress.observe(success);
  assert.equal(await progress.take(), undefined);
  progress.observe(tool("subagent_files", {}, { operation: "checkpoint" }));
  assert.match(await progress.take() ?? "", /Publish remaining/);
  const published = researchProgress(contract, engineer, input);
  published?.observe(success);
  published?.observe(tool("declare_artifact"));
  assert.equal(await published?.take(), undefined);
});

test("only unambiguous explicit source identifiers trigger conflicts, including excluded studies", () => {
  const ref = { id: "A1", pmid: 1234, doi: "https://doi.org/10.1234/EXAMPLE" };
  const check = evidenceIndex([{ sources: [ref] }]);
  assert.ok(check);
  assert.equal(check({ observations: [{ source_id: "A1", citation: "PMID: 1234, doi:10.1234/example." }] }), undefined);
  const mismatch = { observations: [{ source_id: "A1", doi: "10.1234/different" }] };
  assert.match(check(mismatch) ?? "", /A1.*DOI/);
  assert.equal(evidenceIndex([{ sources: [ref, { ...ref, pmid: 4444 }] }])?.(mismatch), undefined);
  assert.equal(check({ observations: [{ source_id: "A2", pmid: 5555 }, { source_id: "A1", citation: "year 2026" }] }), undefined);
  assert.equal(check({ observations: [{ source_id: "A1", citation: "PMID 1234 and PMID 8888" }] }), undefined);
});

test("extraction checks corrections against delivered CAS bytes and never reads unselected references", async context => {
  const dir = await mkdtemp(join(tmpdir(), "sd-evidence-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const versions = new VersionStore(dir);
  const original = join(dir, "source");
  const root = join(dir, "extract");
  await mkdir(original);
  await mkdir(root);
  const sources = JSON.stringify({ sources: [{ ref: "S05", pmid: "34042955" }, { ref: "S11", pmid: "33630024" }] });
  await writeFile(join(original, "sources.json"), sources);
  await writeFile(join(original, "hidden.json"), sources);
  const snapshot = await committedWorkspaceSnapshot(versions, original);
  await writeFile(join(original, "sources.json"), "{}");
  const handoff = { inputPaths: [], privateWorkspacePath: "private", manifestPath: "handoff.json",
    sourceSnapshots: [{ snapshot, paths: ["sources.json"], workspaceId: "src", subagentId: "search" }] };
  const check = await deliveredReferences(versions, handoff);
  const verify = () => evidenceConflict(versions, root, check);
  const progress = researchProgress(contract, extractor, input, check, verify);
  assert.ok(progress);
  for (let i = 0; i < 5; i++) progress.observe(tool("read_file"));
  assert.match(await progress.take() ?? "", /incrementally/);
  progress.observe(tool("write_file", {}, { path: "evidence.json", content: '{"observations":[' }));
  assert.match(await progress.take() ?? "", /syntax/);
  const contents = JSON.stringify({ observations: [], sources_without_usable_estimates: [{ source_id: "S05", citation: "PMID 33630024" }] });
  const path = join(root, "evidence.json");
  await writeFile(path, contents);
  progress.observe(tool("edit_file", {}, { path: "evidence.json" }));
  assert.match(await progress.take() ?? "", /S05.*33630024.*34042955/);
  assert.match(await verify() ?? "", /S05/);
  const stale = await committedWorkspaceSnapshot(versions, root);
  await writeFile(path, contents.replace("33630024", "34042955"));
  progress.observe(tool("run_shell", { exitCode: 0, modifiedFiles: ["evidence.json"] }));
  assert.equal(await progress.take(), undefined);
  assert.equal(await verify(), undefined);
  const source = { id: "extract", sessionId: "session", parentTurnId: "request", specialistId: extractor,
    input, createdAt: new Date().toISOString(), turnCount: 1, timeoutSeconds: 60, maxTurns: 80, steps: [], status: "completed" as const, handoff };
  const selected = (tree: typeof stale) => assertPlanningEvidence(versions, { ...handoff, sourceSnapshots: [
    { workspaceId: "child", subagentId: source.id, paths: ["evidence.json"], snapshot: tree },
  ] }, () => source);
  await assert.rejects(selected(stale), /corrected extraction/);
  await selected(await committedWorkspaceSnapshot(versions, root));
});

test("a slow stage starts delivery before its turn limit and keeps going after the first publication", async () => {
  const outputs = new Map([[engineer, { "code.py": "Code", "results.json": "Results" }]]);
  const clock = { used: 1, total: 60, elapsedMs: 700, shareMs: 1000 };
  const progress = researchProgress({ ...contract, outputs }, engineer, input, undefined, undefined, () => clock);
  assert.ok(progress);
  progress.observe(tool("declare_artifact", {}, { path: "code.py" }));
  assert.match(await progress.take() ?? "", /time allowance.*Check implementation progress/);
  assert.match(await progress.take() ?? "", /time allowance.*Check implementation progress/);
  clock.elapsedMs = 900;
  progress.observe(tool("declare_artifact", {}, { path: "results.json" }));
  assert.equal(await progress.take(), undefined);
});

test("a slow search stays in closeout after a failed tool and cannot spend a fresh allowance on scripts", async () => {
  const clock = { used: 46, total: 80, elapsedMs: 850, shareMs: 1000 };
  const progress = researchProgress(contract, searcher, input, undefined, undefined, () => clock);
  assert.ok(progress);
  progress.observe(tool("execution_status"));
  assert.match(await progress.take() ?? "", /Start no new searches.*sandbox network.*scripts/);
  clock.elapsedMs = 960;
  clock.used = 47;
  progress.observe(tool("execution_logs"));
  const first = await progress.take();
  assert.match(first ?? "", /time allowance.*Finish with your final result.*Do not call any more tools/);
  assert.doesNotMatch(first ?? "", /32 remaining|of 80/);
  assert.equal(await progress.take(), first, "a gateway retry preserves the final instruction");
  clock.used++;
  progress.observe({ ...tool("execution_logs"), status: "failed" });
  assert.match(await progress.take() ?? "", /Do not call any more tools/);
  for (const used of [49, 55, 67, 75]) {
    clock.used = used;
    progress.observe(tool("request_sandbox_network"));
    assert.match(await progress.take() ?? "", /Do not call any more tools/);
  }
});

test("extraction requires its declared package, not notes, an empty file or a successful script", async () => {
  const outputs = new Map([[extractor, { "evidence.json": "observations" }]]);
  const clock = { used: 55, total: 80 };
  let snapshots = 0;
  let bytes = 0;
  const progress = researchProgress({ ...contract, outputs }, extractor, input, undefined, undefined, () => clock,
    async () => { snapshots++; return new Map([["work/digest.txt", 500], ["evidence.json", bytes]]); });
  assert.ok(progress);
  progress.observe(tool("run_shell", { exitCode: 0, createdFiles: ["work/digest.txt"] }));
  assert.match(await progress.take() ?? "", /Write the requested output files now.*Missing.*evidence.json/);
  clock.used++;
  progress.observe(tool("read_file"));
  assert.match(await progress.take() ?? "", /Missing.*evidence.json/);
  assert.equal(snapshots, 1);
  bytes = 120;
  clock.used++;
  progress.observe(tool("run_shell", { exitCode: 0, modifiedFiles: ["evidence.json"] }));
  assert.match(await progress.take() ?? "", /Start no new searches.*Required files are present/);
  assert.equal(snapshots, 2);
  clock.used = 75;
  progress.observe(tool("write_file", {}, { path: "evidence.json", content: '{"observations":[]}' }));
  assert.match(await progress.take() ?? "", /Do not call any more tools.*Required files are present/);
});

test("a nonempty search file prompts immediate handoff when time runs out, even after an MCP suggestion", async () => {
  const outputs = new Map([[searcher, { "literature_sources.json": "sources" }]]);
  const clock = { used: 47, total: 80, elapsedMs: 970, shareMs: 1000 };
  const progress = researchProgress({ ...contract, outputs }, searcher, input, undefined, undefined, () => clock,
    async () => new Map([["literature_sources.json", 1024]]));
  assert.ok(progress);
  progress.observe(tool("mcp__index__search", { records: Array.from({ length: 5 }, (_, i) => ({ identifier: String(i) })) }));
  const result = await progress.take();
  assert.match(result ?? "", /Do not call any more tools/);
  assert.doesNotMatch(result ?? "", /Candidate count|remaining|more tool turns/);
  clock.used = 55;
  progress.observe(tool("request_sandbox_network"));
  assert.match(await progress.take() ?? "", /Do not call any more tools/);
});

test("preflight plans and reviews stay read-only throughout delivery, even with configured files", async () => {
  const reviewer = "builtin-result-evaluator";
  for (const phase of ["plan", "review-plan"] as const) {
    const role = phase === "plan" ? engineer : reviewer;
    const outputs = new Map([[role, { "implementation.json": "results" }]]);
    const clock = { used: 0, total: 20 };
    let scans = 0;
    const progress = researchProgress({ ...contract, required: [role], outputs }, role, { ...input, analysisPhase: phase },
      undefined, undefined, () => clock, async () => { scans++; return new Map(); });
    assert.ok(progress);
    for (const used of [9, 13, 16, 18]) {
      clock.used = used;
      progress.observe(tool("run_shell", { exitCode: 0, createdFiles: ["data.csv"] }));
      const hint = await progress.take();
      if (used < (phase === "plan" ? 13 : 16)) {
        assert.equal(hint, undefined);
        continue;
      }
      const message = hint ?? "";
      assert.match(message, phase === "plan" ? /grouping proposal/ : /independent plan review/);
      assert.doesNotMatch(message, /files|checkpoint|publish|implementation.json/i);
      if (used === 18) assert.match(message, phase === "plan" ? /necessary checks/ : /REVISE.*uncertain/);
    }
    assert.equal(scans, 0);
  }
});

test("result evaluation and report writing finish their own current-round deliverables", async () => {
  const reviewer = "builtin-result-evaluator";
  const writer = "builtin-report-writer";
  for (const role of [reviewer, writer]) {
    const template = role === reviewer ? "evaluation-{round}.json" : "evidence_brief.md";
    const path = template.replace("{round}", "2");
    const outputs = new Map([[role, { [template]: "required" }]]);
    const clock = { used: 13, total: 20 };
    const progress = researchProgress({ ...contract, required: [role], outputs }, role, input,
      undefined, undefined, () => clock, async () => new Map([["evaluation-1.json", 50]]), [path]);
    assert.ok(progress);
    progress.observe(tool("read_file"));
    const early = await progress.take();
    if (role === reviewer) assert.equal(early, undefined);
    else assert.match(early ?? "", /Save a complete report draft.*evidence_brief.md/);
    clock.used = 16;
    progress.observe(tool("read_file"));
    const message = await progress.take() ?? "";
    assert.match(message, role === reviewer ? /remaining independent evaluation checks/ : /Finalize the report/);
    assert.ok(message.includes(path));
    assert.doesNotMatch(message, /\{round\}|evaluation-1/);
    clock.used = 18;
    progress.observe(tool("read_file"));
    const final = await progress.take() ?? "";
    assert.ok(final.includes(path));
    assert.match(final, role === reviewer ? /Never approve unverified results/ : /Do not call any more tools/);
    if (role === reviewer) assert.doesNotMatch(final, /BLOCKED/);
    progress.observe(tool("declare_artifact", {}, { path }));
    assert.equal(await progress.take(), undefined);
  }
});

test("a workflow-defined specialist without file outputs keeps its response contract", async () => {
  const role = "custom-reviewer";
  const clock = { used: 0, total: 80, elapsedMs: 960, shareMs: 1000 };
  const progress = researchProgress({ ...contract, required: [role] }, role, input, undefined, undefined, () => clock);
  assert.ok(progress);
  progress.observe(tool("read_file"));
  const message = await progress.take() ?? "";
  assert.match(message, /assigned result.*required format.*unresolved checks/);
  assert.doesNotMatch(message, /files|checkpoint|publish/i);
});

test("existing code files never replace execution and validation at any budget threshold", async () => {
  const clock = { used: 0, total: 20 };
  const progress = researchProgress(contract, engineer, input, undefined, undefined, () => clock,
    async () => new Map([["analysis.py", 256]]), ["analysis.py"]);
  assert.ok(progress);
  for (const used of [9, 13, 16, 18]) {
    clock.used = used;
    progress.observe(tool("run_shell", { exitCode: 1 }));
    const message = await progress.take();
    if (used === 9) {
      assert.equal(message, undefined);
      continue;
    }
    assert.match(message ?? "", /Required files are present/);
    assert.match(message ?? "", used === 13 ? /Check implementation progress/ : used === 16 ? /repair concrete failures/ : /Complete essential validation/);
    assert.doesNotMatch(message ?? "", /Do not call any more tools|finish unless/);
  }
});

test("a slow comparative evaluation preserves the independent verdict and may be blocked", async () => {
  const reviewerId = "configured-evaluator";
  const workflow = { ...contract, required: [engineer, reviewerId], analysisPreflight: { engineerId: engineer, reviewerId } };
  const clock = { used: 3, total: 80, elapsedMs: 840, shareMs: 1000 };
  const brief = { goal: "Evaluate results", constraints: [], collaborationRules: [], outputRequirements: [],
    outputJsonSchema: { properties: { disposition: { enum: ["ACCEPT", "REPAIR", "REPLAN", "BLOCKED"] } } } };
  const progress = researchProgress(workflow, reviewerId, { ...input, brief }, undefined, undefined, () => clock);
  assert.ok(progress);
  progress.observe(tool("read_file"));
  assert.equal(await progress.take(), undefined);
  clock.elapsedMs = 850;
  assert.match(await progress.take() ?? "", /time allowance.*remaining independent evaluation checks/);
  clock.elapsedMs = 950;
  assert.match(await progress.take() ?? "", /Never approve unverified results.*BLOCKED/);
  const plain = researchProgress(workflow, reviewerId, input, undefined, undefined, () => clock);
  assert.ok(plain);
  assert.doesNotMatch(await plain.take() ?? "", /BLOCKED/);
});
