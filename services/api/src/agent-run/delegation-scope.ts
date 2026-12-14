// Copyright (C) 2026 Huawei Technologies Co, Ltd
// SPDX-License-Identifier: Apache-2.0

import type { SubagentInput } from "@sciencediscovery/schema";
import type { WorkflowContract } from "./workflow-contract.js";

/**
 * The longest part of the user's request that travels with an expert's run contract. A task prompt may already
 * hold 20,000 characters and the runtime refuses an input of 64,000, so a long request is cut rather than whole.
 */
const REQUEST_LIMIT = 4_000;

/**
 * The user's request as host-owned context for a role the active workflow requires. It is kept apart
 * from the lead's task text: the task is the lead's account of the work, this is what was asked.
 */
export function originalRequestContext(role: string | undefined, contract: WorkflowContract | undefined, request: string): string | undefined {
  if (!role || !contract?.required.includes(role) || !request.trim()) return undefined;
  const text = request.trim();
  return [
    "Original user request. The host supplies it; the lead agent did not write it. It is the source of the scientific objective and of the user's constraints, and the task above is the lead agent's delegation of part of it.",
    "Use it to judge how much work the user asked for. A quantity, scope or method that neither this request nor your own role requires is not an acceptance condition. Your task, your role and the output format stated above still govern what you do now.",
    text.length > REQUEST_LIMIT ? `${text.slice(0, REQUEST_LIMIT)}\n[Truncated by the host; ${text.length - REQUEST_LIMIT} characters omitted.]` : text,
  ].join("\n\n");
}

const NUMBER = String.raw`\d{1,6}(?:,\d{3})*`;
const RANGE = String.raw`${NUMBER}\s*(?:[-–—~‐‑]|to|and)\s*${NUMBER}`;
const OBJECT = String.raw`papers?|articles?|stud(?:y|ies)|publications?|sources?|records?|references?`;
const ZH_OBJECT = String.raw`文献|论文|文章|研究|来源|记录`;
/** Words between a count and what it counts. A preposition or an infrastructure word means the count is of something else: "2 quotes per study". */
const GAP = String.raw`(?:(?!per\b|of\b|for\b|each\b|every\b|from\b|in\b|with\b|on\b|by\b|data\b|database\b|input\b|connector\b)[a-z][a-z-]*\s+){0,2}`;
/** A count required for each of something is a rule of thoroughness, not a total to reach: "2 sources for each claim". */
const NOT_PER = String.raw`(?!\s+(?:for\s+)?(?:each|every|per)\b)`;
const MINIMUM = String.raw`(?:(?:>=|≥)\s*|(?<![a-z])(?:at\s+least|at\s+(?:the\s+)?minimum|(?:a\s+|the\s+)?minimum\s+of|minimum|no\s+fewer\s+than|not\s+fewer\s+than|no\s+less\s+than|not\s+less\s+than)\s+)`;
const TARGET = String.raw`(?<![a-z])(?:target(?:s|ed|ing)?(?:\s+is\s+|\s*:\s*|\s+(?:of\s+)?)|aim(?:ing)?\s+(?:for|at)\s+|goal\s+of\s+)`;
const ZH_MINIMUM = String.raw`(?:至少|不少于|不低于|不小于|最少|起码|≥)`;
/**
 * What follows a Chinese count: a measure word for documents, or a measure word or nothing before the noun.
 * The noun has to end the phrase: "3 个研究方案" and "3 个研究的效应量" count something else.
 */
const ZH_COUNT = String.raw`篇|[个条项份]\s*(?:${ZH_OBJECT})(?!\s*[一-鿿])|(?:${ZH_OBJECT})(?!\s*[一-鿿])`;
/** The same count before a minimum that follows it, where the noun does not have to end the phrase: "20 个来源以上". */
const ZH_COUNT_OPEN = String.raw`篇|[个条项份]\s*(?:${ZH_OBJECT})|(?:${ZH_OBJECT})`;
/**
 * What may stand between a Chinese minimum and its count: "至少为 10 篇", "至少要达到 10 篇", "至少检索 20 篇",
 * "至少需要纳入 20 篇", "至少在 PubMed 上检索 20 篇". A digit, a comma or a sentence end stops it, so the count of
 * "至少在 3 个数据库中检索" is never read as a count of studies.
 */
const ZH_VERB = String.raw`(?:在[^，,。；;：:\d\n]{0,20}?(?:上|中|里|内|下)\s*)?[一-鿿]{0,8}\s*`;

type Groups = Record<string, string | undefined>;

interface Requirement {
  index: number;
  length: number;
  numbers: string[];
  object: string;
}

interface Rule {
  pattern: RegExp;
  numbers: (groups: Groups) => string[];
  object: (groups: Groups) => string;
  /** True when the match counts something other than evidence. */
  except?: (groups: Groups) => boolean;
}

const plain = (value: string | undefined) => value?.replace(/,/g, "");
const isYear = (value: string | undefined) => !!value && /^\d{4}$/.test(value) && +value >= 1900 && +value <= 2099;
/** "2020–2025 publications" bounds when the evidence was published, not how much of it there is. */
const years = (...values: Array<string | undefined>) => values.length > 1 && values.every(isYear);
const counted = (groups: Groups) => (groups.count ?? "").split(/\s*(?:[-–—~‐‑]|to|and)\s*/).map(value => plain(value)!);
const both = (groups: Groups) => [plain(groups.first), plain(groups.second)].filter((value): value is string => !!value);

/**
 * A minimum or target count of evidence objects. A descriptive count ("PubMed returned 200 records"),
 * an upper bound, a range of years and a count of anything else are left alone: only what becomes an
 * acceptance condition is the lead's to justify.
 */
const RULES: ReadonlyArray<Rule> = [
  // A minimum or a target before the count: "at least 12 papers", "target 18–30 papers", "≥10 studies".
  { pattern: new RegExp(String.raw`(?:${MINIMUM}|${TARGET})(?<count>${RANGE}|${NUMBER})\s+${GAP}(?<object>${OBJECT})\b${NOT_PER}`, "gi"),
    numbers: counted, object: groups => groups.object! },
  // The count before its minimum: "12 or more papers", "12 papers or more", "12 papers minimum", "10+ papers".
  { pattern: new RegExp(String.raw`\b(?<count>${NUMBER})\s+or\s+more\s+${GAP}(?<object>${OBJECT})\b${NOT_PER}`, "gi"),
    numbers: counted, object: groups => groups.object! },
  { pattern: new RegExp(String.raw`\b(?<count>${NUMBER})\s+${GAP}(?<object>${OBJECT})\b(?:\s*,?\s*(?:at\s+(?:the\s+)?minimum|minimum)\b|\s+or\s+more)`, "gi"),
    numbers: counted, object: groups => groups.object! },
  { pattern: new RegExp(String.raw`\b(?<count>${NUMBER})\s*\+\s+${GAP}(?<object>${OBJECT})\b${NOT_PER}`, "gi"),
    numbers: counted, object: groups => groups.object! },
  // A count in brackets right after what it counts: "papers (at minimum 12)".
  { pattern: new RegExp(String.raw`\b(?<object>${OBJECT})\s*\([^()]{0,80}?(?<![a-z])(?:at\s+least|at\s+(?:the\s+)?minimum|minimum(?:\s+of)?)\s+(?<count>${RANGE}|${NUMBER})\s*[),;]`, "gi"),
    numbers: counted, object: groups => groups.object! },
  // A range stated on its own: "12–25 papers", "between 12 and 25 papers".
  { pattern: new RegExp(String.raw`(?<![\d-–—~‐‑])(?<first>${NUMBER})\s*(?:[-–—~‐‑]|to|and)\s*(?<second>${NUMBER})\s+${GAP}(?<object>${OBJECT})\b${NOT_PER}`, "gi"),
    numbers: both, object: groups => groups.object!, except: groups => years(plain(groups.first), plain(groups.second)) },
  // A minimum before the count: "至少 12 篇", "不少于 5 个来源", "最少 3 项研究", "至少检索 20 篇文献".
  { pattern: new RegExp(String.raw`${ZH_MINIMUM}\s*${ZH_VERB}\s*(?<count>${NUMBER})(?:\s*[-–—~～至到]\s*(?<second>${NUMBER}))?\s*(?<object>${ZH_COUNT})`, "g"),
    numbers: groups => [plain(groups.count), plain(groups.second)].filter((value): value is string => !!value), object: groups => groups.object! },
  // A range on its own: "12–25 篇文献", "10 至 20 篇". An ordinal range names papers: "第 3-5 篇文献".
  { pattern: new RegExp(String.raw`(?<![第\d]\s*)(?<first>${NUMBER})\s*[-–—~～至到]\s*(?<second>${NUMBER})\s*(?<object>${ZH_COUNT})`, "g"),
    numbers: both, object: groups => groups.object!, except: groups => years(plain(groups.first), plain(groups.second)) },
  // What is counted, then its minimum: "文献至少 12 篇", "文献数量不少于 12", "研究不少于 3 项", "来源至少 5 个".
  // A noun after the count is what it counts instead: "论文至少 2 条引用", "研究至少 3 个数据库".
  { pattern: new RegExp(String.raw`(?<object>${ZH_OBJECT})\s*(?:数量|数)?\s*${ZH_MINIMUM}\s*${ZH_VERB}\s*(?<count>${NUMBER})\s*(?:篇|项|个|条|份)?\s*(?!\s*[\u4e00-\u9fff])`, "g"),
    numbers: counted, object: groups => groups.object! },
  // A target before the count: "目标 20 篇文献", "目标为 20 篇", "指标：20 篇".
  { pattern: new RegExp(String.raw`(?:目标|指标)\s*[:：]?\s*(?:是|为|定为|定|达到)?\s*(?<count>${NUMBER})(?:\s*[-–—~～至到]\s*(?<second>${NUMBER}))?\s*(?<object>${ZH_COUNT})`, "g"),
    numbers: groups => [plain(groups.count), plain(groups.second)].filter((value): value is string => !!value), object: groups => groups.object! },
  // The count before its minimum: "20 篇以上", "20 篇及以上", "20 个来源以上". An ordinal names a paper: "第 20 篇以上".
  { pattern: new RegExp(String.raw`(?<![第\d-–—~～至到]\s*)(?<count>${NUMBER})\s*(?<object>${ZH_COUNT_OPEN})\s*(?:或)?(?:以上|及以上)`, "g"),
    numbers: counted, object: groups => groups.object! },
];

function* requirements(text: string): Generator<Requirement> {
  for (const { pattern, numbers, object, except } of RULES) {
    for (const match of text.matchAll(pattern)) {
      const groups = match.groups ?? {};
      if (except?.(groups)) continue;
      yield { index: match.index, length: match[0].length, numbers: numbers(groups), object: object(groups) };
    }
  }
}

/**
 * Counts the user's request attaches to evidence, in either word order and within the same sentence.
 * Only these excuse the same count in a delegation.
 */
function statedCounts(request: string): Set<string> {
  const counts = new Set<string>();
  const sentenceEnd = /[。！？!?；;\n]/;
  for (const noun of request.matchAll(new RegExp(String.raw`(?:${OBJECT})\b|${ZH_OBJECT}|篇`, "gi"))) {
    const start = noun.index!;
    const end = start + noun[0].length;
    const before = request.slice(Math.max(0, start - 24), start).split(sentenceEnd).pop() ?? "";
    const after = request.slice(end, Math.min(request.length, end + 24)).split(sentenceEnd)[0] ?? "";
    for (const number of `${before}${after}`.matchAll(/\d{1,6}(?:,\d{3})*/g)) counts.add(plain(number[0])!);
  }
  return counts;
}

function label(object: string): string {
  return /篇|文献|论文|文章|paper|article|publication/i.test(object) ? "papers"
    : /研究|stud/i.test(object) ? "studies"
      : /来源|source/i.test(object) ? "sources"
        : /记录|record/i.test(object) ? "records" : "references";
}

/** The requirement with enough of its surroundings to be found in the field it came from. */
function excerpt(text: string, item: Requirement): string {
  const start = Math.max(0, item.index - 80);
  const end = Math.min(text.length, item.index + item.length + 80);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/**
 * Why a delegation may not run as written: it states a minimum or target count of evidence objects
 * that the user's request does not. On 2026-12-14 a search was told to "target 18–30 papers, at
 * minimum 12" for a request that named no count, and spent all 60 of its turns on it.
 *
 * The same count in the user's request makes it the lead's to pass on. The lead's text is never
 * rewritten: the delegation is refused and the sentence is named.
 */
export function unstatedQuantity(input: SubagentInput, request: string): string | undefined {
  const stated = statedCounts(request);
  const brief = input.brief;
  const fields: Array<[string, unknown]> = [
    ["prompt", input.prompt], ["brief.goal", brief?.goal],
    ...(brief?.constraints ?? []).map((item, index): [string, unknown] => [`brief.constraints[${index}]`, item]),
    ...(brief?.outputRequirements ?? []).map((item, index): [string, unknown] => [`brief.outputRequirements[${index}]`, item]),
    ...(brief?.collaborationRules ?? []).map((item, index): [string, unknown] => [`brief.collaborationRules[${index}]`, item]),
  ];
  for (const [field, value] of fields) {
    if (typeof value !== "string") continue;
    for (const item of [...requirements(value)].sort((first, second) => first.index - second.index)) {
      if (item.numbers.every(number => stated.has(number))) continue;
      return `The task's ${field} says "${excerpt(value, item)}". That is a minimum or target number of ${label(item.object)} `
        + "which the user's request does not state. A count of papers, sources or studies becomes an acceptance condition, "
        + "so state one only when the user asked for it. Remove the count, or state it exactly as the user's request does, "
        + "and describe the evidence gaps to cover instead. The specialist decides from the evidence how much to retrieve.";
    }
  }
  return undefined;
}
