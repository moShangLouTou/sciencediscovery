// Copyright (C) 2026 Huawei Technologies Co, Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { SubagentInput } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { originalRequestContext, roleScopeContext, unstatedMethod, unstatedQuantity } from "./delegation-scope.js";
import { selectedWorkflowContract, type WorkflowContract } from "./workflow-contract.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const searcher = "builtin-literature-searcher";
const contract: WorkflowContract = { required: [searcher, "builtin-evidence-extractor"], after: new Map() };
/** The request of TC-E2E-01 as the product sends it, with the concurrency limit the journey adds. */
const REQUEST = "/science-research-team\n综述 2020—2025 年 BRCA1 致病性或可能致病性胚系变异与女性乳腺癌风险的证据。提取可追溯的风险比或效应量，"
  + "按指标类型及可比研究条件分组，进行小规模描述性统计，不进行合并效应估计；提供输入数据、可复现代码和结果。"
  + "输出证据简报：Methods、Results、References 三节都必须使用代码块之外的 Markdown ATX 标题，无编号的 `## Methods` 和带章节号的 `## 3. Methods` 都算。"
  + "完成团队配置的交付审核。证据不足时明确说明，不得补造数据。\n成本控制：保留全部必需专家角色，但任意时刻最多并发执行2个子agent。";
const task = (prompt: string, brief?: SubagentInput["brief"]): SubagentInput => ({ specialistId: searcher, description: "Search", prompt, ...(brief ? { brief } : {}) });

test("the request of 2026-12-14 names the count the lead added and how to correct it", () => {
  // The lead wrote this for the request above, which states no count; the search then spent all 60 of its turns.
  const reason = unstatedQuantity(task("Deliverable: a source package with\n- A ranked list of the most relevant primary papers "
    + "(target 18–30 papers, at minimum 12) with full citation metadata: first author, year, title, journal, DOI, PMID/PMCID."), REQUEST);
  assert.match(reason ?? "", /^The task's prompt says "[^"]*primary papers \(target 18–30 papers, at minimum 12\)[^"]*"\. That is a minimum or target number of papers which the user's request does not state\. /);
  assert.match(reason ?? "", /Remove the count, or state it exactly as the user's request does, and describe the evidence gaps to cover instead\./);
});

test("a count the user stated is the lead's to pass on, in either language and with any evidence noun", () => {
  const asked = (request: string, prompt: string) => assert.equal(unstatedQuantity(task(prompt), request), undefined, prompt);
  asked("Find at least 12 papers on BRCA1.", "Return at least 12 studies with a DOI.");
  asked("综述 2020—2025 年的文献，至少 12 篇。", "Return at least 12 papers.");
  asked("综述 2020—2025 年的文献，至少 12 篇。", "文献至少 12 篇，不少于 12 篇论文。");
  asked("Collect 10–20 sources.", "Target 10–20 records.");
  asked("Collect 10–20 sources.", "A table of 10 to 20 references is expected.");
  asked("综述 2020—2025 年的文献，至少 20 篇。", "至少检索 20 篇文献，20 篇以上。");
  // A count the user did not state stays refused even when the user stated another one.
  assert.match(unstatedQuantity(task("Return at least 15 papers."), "Find at least 12 papers on BRCA1.") ?? "", /at least 15 papers/);
});

test("descriptive counts, upper bounds, years, dimensions and counts of other things are not requirements", () => {
  const allowed = [
    "PubMed returned 200 records. Use the 12 papers listed below.",
    "Cover studies published 2020–2025. Include 2015–2020 publications only as context.",
    "The table needs at least 3 columns and at most 25 rows.",
    "Read the first 10 records of each page; page size 20.",
    "Make at most 5 connector calls and at least 2 retries per source. Do not exceed 30 papers.",
    "Search at least 3 databases: PubMed, Europe PMC and arXiv.",
    "Merge at least 3 data sources and at least 2 input sources.",
    "Record at least 2 quotes per study and at least 2 sources for each claim.",
    "Cohorts must have at least 500 participants; exclude fewer than 3 time points.",
    "Use at least 2 sub-agents concurrently, 2020 to 2025 as the year range.",
    "提取 2020—2025 年的文献。表格至少 3 列，并发最多 2 个子agent。",
    "检索至少 3 个数据库。研究至少 3 个队列。",
    "每篇论文至少 2 条引用；第 3-5 篇文献已由上游给出。",
    "至少 3 个研究方案和 2 个研究的效应量，交付 3-5 个研究分组。",
    "至少检索 3 个数据库，至少纳入 3 个研究方案，每篇至少 2 条引用。",
    "至少在 3 个数据库中检索；检索至少 5 年文献，目标 3 项研究设计。",
    "第 20 篇以上已由上游给出；影响因子 20 分以上的文献不纳入。",
    "The abstract reports about 3 studies; more than 20 papers exist, and over 10 of them are reviews.",
  ];
  for (const prompt of allowed) assert.equal(unstatedQuantity(task(prompt), REQUEST), undefined, prompt);
});

test("other wordings of a minimum or a target are caught in the prompt and in every brief field", () => {
  const caught: Array<[SubagentInput, RegExp]> = [
    [task("Return no fewer than 10 studies and 15 or more articles."), /no fewer than 10 studies/],
    [task("Return 12 papers minimum, with ≥5 sources and 6+ records."), /12 papers minimum/],
    [task("Ranked papers (at minimum 12) with metadata."), /papers \(at minimum 12\)/],
    [task("Aim for 20 studies, with a goal of 15 publications."), /Aim for 20 studies/],
    [task("Return between 12 and 25 papers."), /between 12 and 25 papers/],
    [task("交付 12–25 篇文献，来源不少于 5 个，最少 3 项研究。"), /12–25 篇文献/],
    // A verb, an auxiliary or a place between the minimum and its count does not hide it.
    [task("至少检索 20 篇文献，至少需要纳入 3 项研究，至少在 PubMed 上检索 5 个来源。"), /至少检索 20 篇文献/],
    [task("文献至少查找 12 篇。"), /文献至少查找 12 篇/],
    [task("检索 20 篇以上文献，20 个来源及以上，目标 30 篇论文。"), /20 篇以上文献/],
    [task("来源至少 5 个。"), /来源至少 5 个/],
    [task("Find sources.", { goal: "Cover the evidence gap", constraints: ["Use PubMed"], outputRequirements: ["sources.json"],
      collaborationRules: ["Include at least 8 records"] }), /brief\.collaborationRules\[0\] says "Include at least 8 records"/],
    [task("Find sources.", { goal: "Collect at least 30 papers", constraints: [], outputRequirements: [], collaborationRules: [] }), /brief\.goal says "Collect at least 30 papers"/],
    [task("Find sources.", { goal: "Cover", constraints: [], outputRequirements: ["A list with 20 or more sources"], collaborationRules: [] }),
      /brief\.outputRequirements\[0\] says "A list with 20 or more sources"/],
  ];
  for (const [input, expected] of caught) assert.match(unstatedQuantity(input, REQUEST) ?? "", expected);
});

test("a research method the user did not ask for is refused; the user's own method is passed on", () => {
  // REQUEST asks for a descriptive analysis and rules pooled effects out: "不进行合并效应估计".
  const caught: Array<[SubagentInput, RegExp]> = [
    [task("Conduct a systematic review and meta-analysis of the evidence."), /That is a systematic review, a research method/],
    [task("按系统综述流程，全面检索并合并效应。"), /That is a systematic review, a research method/],
    [task("Perform a pooled random-effects meta-analysis and draw a forest plot."), /That is a random- or fixed-effects model, a research method/],
    [task("Write a systematic review of BRCA1."), /That is a systematic review, a research method/],
    [task("计算合并风险比，采用随机效应模型。"), /That is pooled effect estimation, a research method/],
    [task("Find sources.", { goal: "A meta-analysis of the evidence", constraints: [], outputRequirements: [], collaborationRules: [] }), /brief\.goal says "A meta-analysis of the evidence"\. That is a meta-analysis/],
  ];
  for (const [input, expected] of caught) assert.match(unstatedMethod(input, REQUEST) ?? "", expected);
  const allowed = [
    // What the request itself rules out stays ruled out.
    "Implement the approved grouping plan; do not perform a meta-analysis.",
    "不进行合并效应估计，只做描述性统计。",
    "A systematic review is not required; report descriptive statistics.",
    "不同研究的合并效应不可比，因此不做合并。",
    // A review or a pooled estimate named as a kind of source is not a method to conduct.
    "Retrieve systematic reviews and meta-analyses on BRCA1.",
    "Include studies reporting pooled effect estimates.",
    "The evidence base includes 3 systematic reviews and 2 cohorts.",
    "Use the Prisma ORM for the database.",
  ];
  for (const prompt of allowed) assert.equal(unstatedMethod(task(prompt), REQUEST), undefined, prompt);
  // A method the user asked for is the lead's to pass on, with the artifacts that follow from it.
  const synthesis = "请做系统综述和 Meta 分析，合并效应并绘制森林图。";
  for (const prompt of ["Conduct a systematic review and meta-analysis.", "合并效应估计，森林图，漏斗图，PRISMA", "异质性检验，随机效应模型"]) {
    assert.equal(unstatedMethod(task(prompt), synthesis), undefined, prompt);
  }
  assert.match(unstatedMethod(task("Conduct a systematic review."), "请做 Meta 分析。") ?? "", /That is a systematic review/,
    "a method the user did not name stays refused even when the user named another one");
});

test("the user's request reaches explicit delegations and required workflow roles, apart from the lead's task", () => {
  assert.equal(originalRequestContext(searcher, undefined, REQUEST), undefined, "a legacy task retains its own instructions");
  assert.ok(originalRequestContext("custom-reviewer", undefined, REQUEST, true)?.endsWith(REQUEST));
  assert.equal(originalRequestContext(undefined, undefined, REQUEST, true), undefined);
  assert.equal(originalRequestContext("custom-reviewer", contract, REQUEST), undefined, "the role is not part of the workflow");
  assert.equal(originalRequestContext(searcher, contract, "  "), undefined, "nothing was asked");
  const context = originalRequestContext(searcher, contract, `  ${REQUEST}  `)!;
  assert.match(context, /^Original user request\. The host supplies it; the lead agent did not write it\./);
  assert.match(context, /the source of the scientific objective and of the user's constraints/);
  assert.match(context, /is not an acceptance condition\./);
  assert.ok(context.endsWith(REQUEST), "the request is passed on unchanged");
  const coordinated = { ...contract, required: [searcher, "builtin-evidence-extractor"] };
  const request = "甲".repeat(19_900) + "Only prospective cohorts";
  assert.ok(originalRequestContext(searcher, coordinated, request)?.endsWith(request));
  const long = originalRequestContext(searcher, coordinated, "甲".repeat(40_000) + "END")!;
  assert.match(long, /Truncated by the host: 20003 characters omitted/);
  assert.ok(long.endsWith("END"));
  const ordinary = originalRequestContext(searcher, { ...contract, required: [searcher] }, "甲".repeat(20_000))!;
  assert.equal(ordinary.split("甲").length - 1, 4_000);
});

test("a required role is told what it owes and what belongs to the other required roles", () => {
  const scope = roleScopeContext(searcher, contract)!;
  assert.match(scope, /^Host scope\. This role is responsible for retrieving and screening sources and delivering a source package/);
  // The 2026-12-14 overreach: extraction was asked of the searcher while the extractor was part of the workflow.
  assert.match(scope, /It is not responsible for extracting effect sizes, risk ratios or other quantitative estimates from the delivered sources and building the evidence table\./);
  assert.match(scope, /The host scope outranks the task text: when the task text asks for work that belongs to another role of this workflow, do not perform it/);
  assert.match(scope, /Widening the search for a named evidence gap is part of this role\./);
  // Only a required role's work is named: this workflow has no report writer.
  assert.doesNotMatch(scope, /writing the report/);
  const team = selectedWorkflowContract([{ id: "team", metadata: { execution_contract: { version: 1,
    required_specialist_ids: ["builtin-literature-searcher", "builtin-code-engineer", "builtin-report-writer"],
    after: { "builtin-report-writer": ["builtin-code-engineer"] } } } }]);
  assert.ok(team);
  assert.match(roleScopeContext("builtin-report-writer", team) ?? "", /This role is responsible for writing the report from the evaluated package\. It is not responsible for retrieving and screening sources[^;]*; implementing the approved grouping plan/);
  assert.equal(roleScopeContext("builtin-report-writer", team)?.includes("evaluating the sealed implementation"), false, "an absent role owns nothing");
  assert.equal(roleScopeContext("custom-reviewer", contract), undefined, "a custom role keeps the boundary its own definition gives it");
  assert.equal(roleScopeContext(searcher, undefined), undefined, "no workflow is active");
  assert.equal(roleScopeContext(undefined, contract), undefined);
});
