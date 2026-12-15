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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { readFile } from "node:fs/promises";

import { BUNDLED_SKILL_IDS } from "./skills.js";
import { BUILTIN_SPECIALISTS, validateBuiltinSpecialistSkills } from "./builtins.js";

test("literature Specialist instructions require governed MCP retrieval", () => {
  const literature = BUILTIN_SPECIALISTS.find(({ id }) => id === "builtin-literature-searcher");
  assert.ok(literature);
  assert.match(literature.instructions, /only the governed literature MCP tools/u);
  assert.match(literature.instructions, /Do not run retrieval scripts or call literature APIs directly/u);
  assert.doesNotMatch(literature.instructions, /Prefer available scripts and real API calls/u);
});

test("research roles follow the selected runtime's Skill-loading route", () => {
  for (const id of ["literature-searcher", "evidence-extractor", "code-engineer", "result-evaluator", "report-writer"]) {
    const role = BUILTIN_SPECIALISTS.find(role => role.id === `builtin-${id}`);
    assert.ok(role);
    assert.match(role.instructions, /Hyperbot requires native read_skill/);
    assert.match(role.instructions, /mounted-file reads only when the runtime explicitly supports/);
    assert.doesNotMatch(role.instructions, /instead of paging read_skill|fall back to read_skill only if unavailable/);
  }
});


test("all built-in specialist roles resolve their bundled methodology, including the stable screening alias", () => {
  assert.deepEqual(validateBuiltinSpecialistSkills(BUILTIN_SPECIALISTS, new Set(BUNDLED_SKILL_IDS)), []);
  const missing = new Set<string>(BUNDLED_SKILL_IDS);
  missing.delete("assessment-screening");
  assert.deepEqual(validateBuiltinSpecialistSkills(BUILTIN_SPECIALISTS, missing), ["builtin-assessment-screener: expected bundled skill assessment-screening"]);
  const drifted = BUILTIN_SPECIALISTS.map(item => ({ ...item, enabledSkillIds: ["unknown"] }));
  assert.equal(validateBuiltinSpecialistSkills(drifted, new Set(BUNDLED_SKILL_IDS)).length, BUILTIN_SPECIALISTS.length);
});

test("each research role states what completes its work, what needs a repair and what stays optional", async () => {
  const roles = ["literature-searcher", "evidence-extractor", "code-engineer", "result-evaluator", "report-writer"];
  for (const id of roles) {
    const role = BUILTIN_SPECIALISTS.find(item => item.id === `builtin-${id}`);
    assert.ok(role, id);
    // The three classes travel with the Specialist on every delegation, with or without a workflow.
    assert.match(role.instructions, /Your work is complete when/u, `${id} names its completion condition`);
    assert.match(role.instructions, /repair/iu, `${id} names what needs a repair`);
    assert.match(role.instructions, /optional/u, `${id} keeps optional improvements out of the work`);
    assert.ok(role.instructions.length <= 20_000, `${id} stays within the stored instruction limit`);
    // The role's Skill states the same three classes, so the methodology and the instructions agree.
    const skill = await readFile(new URL(`../../../skills/${id}/SKILL.md`, import.meta.url), "utf8");
    const scope = skill.split("## Completion and repair scope")[1]?.split("\n## ")[0] ?? "";
    assert.match(scope, /- Complete when/u, `${id} skill names its completion condition`);
    assert.match(scope, /- A necessary repair is|- A defect that affects/u, `${id} skill names what needs a repair`);
    assert.match(scope, /optional/iu, `${id} skill keeps optional improvements out of the work`);
  }
  // The roles that decide how much work is done never turn an optional extension into a task.
  const searcher = BUILTIN_SPECIALISTS.find(item => item.id === "builtin-literature-searcher")!.instructions;
  assert.match(searcher, /More databases, more query variants or a larger package are optional/u);
  const evaluator = BUILTIN_SPECIALISTS.find(item => item.id === "builtin-result-evaluator")!.instructions;
  assert.match(evaluator, /Require a repair only for a defect that affects the user's requirement, a result or reproducibility/u);
  const writer = BUILTIN_SPECIALISTS.find(item => item.id === "builtin-report-writer")!.instructions;
  assert.match(writer, /instead of redoing the analysis/u);
});
