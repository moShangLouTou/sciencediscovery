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
 * The user's request as host-owned context for a specialist delegation or a required workflow role. It is kept apart
 * from the lead's task text: the task is the lead's account of the work, this is what was asked.
 */
export function originalRequestContext(role: string | undefined, contract: WorkflowContract | undefined, request: string, specialistDelegation = false): string | undefined {
  if (!role || (!specialistDelegation && !contract?.required.includes(role)) || !request.trim()) return undefined;
  const text = request.trim();
  const coordinated = contract?.required.includes("builtin-literature-searcher") && contract.required.includes("builtin-evidence-extractor")
    && (role === "builtin-literature-searcher" || (role === "builtin-evidence-extractor" && contract.outputs?.has(role)));
  // Templated assignments replace a potential 20k lead prompt. Spend that space on the actual request.
  const limit = coordinated ? 20_000 : REQUEST_LIMIT;
  return [
    "Original user request. The host supplies it; the lead agent did not write it. It is the source of the scientific objective and of the user's constraints, and the task above is the lead agent's delegation of part of it.",
    "Use it to judge how much work the user asked for. A quantity, scope or method that neither this request nor your own role requires is not an acceptance condition. Your task, your role and the output format stated above still govern what you do now.",
    text.length > limit ? [text.slice(0, limit / 2), "[Truncated by the host: " + (text.length - limit) + " characters omitted.]",
      text.slice(-limit / 2)].join("\n") : text,
  ].join("\n\n");
}

/** What each built-in role of a research workflow owes, in the words its boundary is stated in. */
const ROLE_SCOPE: ReadonlyMap<string, string> = new Map([
  ["builtin-literature-searcher", "retrieving and screening sources and delivering a source package with their citations and identifiers"],
  ["builtin-evidence-extractor", "extracting effect sizes, risk ratios or other quantitative estimates from the delivered sources and building the evidence table"],
  ["builtin-code-engineer", "implementing the approved grouping plan on the delivered evidence and delivering the analysis package"],
  ["builtin-result-evaluator", "evaluating the sealed implementation and returning the disposition with concrete findings"],
  ["builtin-report-writer", "writing the report from the evaluated package"],
]);

/**
 * The boundary of a role the active workflow requires, as host-owned context. On 2026-12-14 the lead asked the
 * searcher to extract effect sizes from every full text, which is the extractor's work; a delegation must not
 * redefine what a role owes. Only work another required role owns is named, so a workflow without that role
 * leaves it free.
 */
export function roleScopeContext(role: string | undefined, contract: WorkflowContract | undefined): string | undefined {
  if (!role || !contract?.required.includes(role)) return undefined;
  const own = ROLE_SCOPE.get(role);
  if (!own) return undefined;
  const others = contract.required.filter(other => other !== role && ROLE_SCOPE.has(other)).map(other => ROLE_SCOPE.get(other)!);
  return [
    `Host scope. This role is responsible for ${own}.`,
    others.length ? `It is not responsible for ${others.join("; ")}.` : "",
    "The host scope outranks the task text: when the task text asks for work that belongs to another role of this workflow, do not perform it; deliver what this role owes and name the request in your summary so the next stage can take it up.",
    role === "builtin-literature-searcher" ? "Widening the search for a named evidence gap is part of this role." : "",
  ].filter(Boolean).join(" ");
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

const CONDUCT = String.raw`(?<![a-z])(?:perform(?:s|ed|ing)?|conduct(?:s|ed|ing)?|carr(?:y|ies)\s+out|undertake|undertakes|do|does|complete|completes|write|produce|prepare|run|runs|apply|applies|implement|publish)`;
/** Determiners, adjectives and a conjunction that may stand between a conduct verb and the method it governs. */
const CONDUCT_GAP = String.raw`(?:(?:a|an|the|your|one|full|formal|rigorous|comprehensive|proper|systematic|review|and|or|&)\s+){0,5}`;
const ZH_CONDUCT = String.raw`(?:进行|开展|完成|做|实施|撰写|编写|执行|采用|按|按照|以)[^，,。；;：:！!？?\n]{0,6}?`;
const EN_REVIEW = String.raw`systematic\s+(?:literature\s+|evidence\s+)?reviews?`;
const EN_META = String.raw`meta[- ]analys(?:is|es)`;
const ZH_REVIEW = String.raw`系统(?:性)?(?:综述|评价)`;
const ZH_META = String.raw`(?:[Mm]eta|荟萃|元)\s*分析`;
/** A method named as a method, whatever verb precedes it: "systematic review protocol", "按系统综述流程". */
const EN_NAMED = String.raw`(?:method(?:ology)?|protocol|process|standards?|guidelines?|approach)\b`;
const ZH_NAMED = String.raw`(?:方法|流程|标准|规范|要求|方案)`;
/** The method named as the work itself, without a verb: "a systematic review of the evidence", "the meta-analysis on BRCA1". */
const EN_NAMED_REVIEW = String.raw`(?:a|an|the)\s+${EN_REVIEW}\s+(?:of|on|for|to)\b`;
const EN_NAMED_META = String.raw`(?:a|an|the)\s+${EN_META}\s+(?:of|on|for|to)\b`;
const CLAUSE = /[，,。；;：:！!？?\n]/;
/** "不进行", "无需", "不得采用": a negation governs the method that follows it within the clause. */
const ZH_NEGATION = /(?:不(?!同|断|时|妨|论|管|仅|止|足|当|稳|变|见|详|易|便|利)|无需|不需要|禁止|不得|严禁|避免|排除|拒绝|勿|别|非|没有|没)[^，,。；;：:！!？?\n]{0,4}$/;
const EN_NEGATION = /\b(?:no|not|never|without|avoid|avoiding|exclude|excluding|instead\s+of|rather\s+than|don't|do\s+not|doesn't|does\s+not)\b(?![^.;:!?\n]*\b(?:but|however|although|though|yet|whereas)\b)[^.;:!?\n]{0,24}$/i;
const EN_NEGATION_AFTER = /^\s*(?:is|are|was|were)?\s*(?:not|no\s+longer)\s+(?:required|needed|requested|expected|appropriate|applicable|necessary|the\s+goal|in\s+scope|wanted|part\s+of\s+the\s+request)\b/i;
const ZH_NEGATION_AFTER = /^\s*(?:不在|不是|不属于|不适用|不需要|无需|不要求|不可|不能|不应|非)/;

/**
 * Research methods that turn a descriptive analysis into an evidence synthesis. Conducting one is the user's
 * decision: a systematic review really does need an exhaustive search, a descriptive analysis does not. A
 * review or a meta-analysis named as a source to retrieve ("retrieve systematic reviews") is not a method.
 */
const METHODS: ReadonlyArray<{ key: string; label: string; core: boolean; pattern: RegExp }> = [
  { key: "systematic-review", label: "a systematic review", core: true,
    pattern: new RegExp(String.raw`${CONDUCT}\s+${CONDUCT_GAP}${EN_REVIEW}\b|${EN_NAMED_REVIEW}|${EN_REVIEW}\s+${EN_NAMED}|${ZH_CONDUCT}${ZH_REVIEW}|${ZH_REVIEW}${ZH_NAMED}`, "gi") },
  { key: "meta-analysis", label: "a meta-analysis", core: true,
    pattern: new RegExp(String.raw`${CONDUCT}\s+${CONDUCT_GAP}${EN_META}\b|${EN_NAMED_META}|${EN_META}\s+${EN_NAMED}|${ZH_CONDUCT}${ZH_META}|${ZH_META}${ZH_NAMED}`, "gi") },
  // A pooled estimate is the method when it is computed or spans studies; "studies reporting pooled effects" is a kind of source.
  { key: "pooled-effect", label: "pooled effect estimation", core: true,
    pattern: new RegExp(String.raw`\b(?:pool(?:s|ed|ing)?|comput(?:e|es|ed|ing)|calculat(?:e|es|ed|ing)|estimat(?:e|es|ed|ing)|deriv(?:e|es|ed|ing)|obtain(?:s|ed|ing)?|perform(?:s|ed|ing)?|conduct(?:s|ed|ing)?|run|runs)\s+(?:the\s+|a\s+|an\s+|overall\s+|summary\s+){0,2}pooled\s+(?:effects?|estimates?|analysis|analyses|odds\s+ratios?|hazard\s+ratios?|risk\s+ratios?|results?)\b`
      + String.raw`|\bpooled\s+(?:effects?|estimates?|analysis|analyses|odds\s+ratios?|hazard\s+ratios?|risk\s+ratios?|results?)\s+(?:of|across|between)\b`
      + String.raw`|合并(?:效应(?:估计|分析|值|量|模型|检验)?|风险比|比值比|风险)(?!的)`, "gi") },
  // The artifacts of a synthesis are the lead's to name once the user asked for the synthesis itself.
  { key: "effects-model", label: "a random- or fixed-effects model", core: false,
    pattern: new RegExp(String.raw`\b(?:random|fixed)[- ]effects?\s+(?:models?|meta[- ]analysis|analysis|analyses)\b|(?:随机|固定)效应(?:模型|分析)`, "gi") },
  { key: "forest-plot", label: "a forest plot", core: false, pattern: /\bforest\s+plots?\b|森林图/gi },
  { key: "funnel-plot", label: "a funnel plot", core: false, pattern: /\bfunnel\s+plots?\b|漏斗图/gi },
  { key: "heterogeneity-test", label: "a heterogeneity test", core: false,
    pattern: new RegExp(String.raw`\bCochran'?s\s+Q\b|\bI[- ]squared\b|\bI²\b|heterogeneity\s+(?:tests?|testing|statistic|analysis|assessment)\b|异质性(?:检验|分析|评估)`, "gi") },
  { key: "prisma", label: "PRISMA reporting", core: false, pattern: /\bPRISMA\b/g },
];

interface MethodRequirement { index: number; length: number; key: string; label: string; core: boolean }

/** A method the text names to exclude it is not a method it asks for. */
function negated(text: string, index: number, length: number): boolean {
  const before = text.slice(Math.max(0, index - 32), index).split(CLAUSE).pop() ?? "";
  const after = text.slice(index + length, index + length + 24);
  return ZH_NEGATION.test(before) || EN_NEGATION.test(before) || EN_NEGATION_AFTER.test(after) || ZH_NEGATION_AFTER.test(after);
}

function* methods(text: string): Generator<MethodRequirement> {
  for (const { pattern, key, label, core } of METHODS) {
    for (const match of text.matchAll(pattern)) {
      if (negated(text, match.index, match[0].length)) continue;
      yield { index: match.index, length: match[0].length, key, label, core };
    }
  }
}

/** The syntheses the user's request asks for. A request that only rules one out ("不进行合并效应估计") asks for none. */
function statedMethods(request: string): Set<string> {
  return new Set([...methods(request)].filter(method => method.core).map(method => method.key));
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
function excerpt(text: string, item: { index: number; length: number }): string {
  const start = Math.max(0, item.index - 80);
  const end = Math.min(text.length, item.index + item.length + 80);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/** Every text the lead authored for a task: the prompt and the fields of its Brief. */
function authoredFields(input: SubagentInput): Array<[string, unknown]> {
  const brief = input.brief;
  return [
    ["prompt", input.prompt], ["brief.goal", brief?.goal],
    ...(brief?.constraints ?? []).map((item, index): [string, unknown] => [`brief.constraints[${index}]`, item]),
    ...(brief?.outputRequirements ?? []).map((item, index): [string, unknown] => [`brief.outputRequirements[${index}]`, item]),
    ...(brief?.collaborationRules ?? []).map((item, index): [string, unknown] => [`brief.collaborationRules[${index}]`, item]),
  ];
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
  for (const [field, value] of authoredFields(input)) {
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

/**
 * Why a delegation may not run as written: it asks for a research method the user's request does not.
 * A descriptive analysis must not be escalated into a systematic review or a meta-analysis by the lead's
 * text alone; a request that rules the method out ("不进行合并效应估计") asks for none of it.
 *
 * The lead's text is never rewritten: the delegation is refused and the sentence is named.
 */
export function unstatedMethod(input: SubagentInput, request: string): string | undefined {
  const stated = statedMethods(request);
  for (const [field, value] of authoredFields(input)) {
    if (typeof value !== "string") continue;
    for (const item of [...methods(value)].sort((first, second) => first.index - second.index)) {
      // The artifacts of a synthesis follow from the synthesis the user asked for.
      if (item.core ? stated.has(item.key) : stated.size) continue;
      return `The task's ${field} says "${excerpt(value, item)}". That is ${item.label}, a research method the user's request `
        + "does not ask for. A method the user did not ask for is not an acceptance condition: keep the method the user's "
        + "request states and report what a broader method would need as a gap. Remove the method, or state it exactly as "
        + "the user's request does.";
    }
  }
  return undefined;
}
