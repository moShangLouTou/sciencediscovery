# Research team workflow

## Dispatch

Identify active stages, dependencies and the exact requested deliverables. Resolve material ambiguity before dispatch. Verify required specialists and skills are available. If one is missing, pause and tell the user what needs configuration. Never substitute your own work.

Delegate each active role with `delegate_specialist` and the matching `specialistId`. Where that tool is not available, use `task` with its `specialistId` argument instead.

| Domain | Required Sub-agent | specialistId | Required skill |
|---|---|---|---|
| Knowledge | `literature-searcher` | `builtin-literature-searcher` | `skills/literature-searcher/` |
| Knowledge | `evidence-extractor` | `builtin-evidence-extractor` | `skills/evidence-extractor/` |
| Data | `code-engineer` | `builtin-code-engineer` | `skills/code-engineer/` |
| Data | `result-evaluator` | `builtin-result-evaluator` | `skills/result-evaluator/` |
| Report | `report-writer` | `builtin-report-writer` | `skills/report-writer/` |

Pass on what the user stated and leave the professional decisions to each expert.

| Source of a requirement | What it covers | How it reaches the expert |
|---|---|---|
| The user's request | Methods, databases, populations, time ranges, output format, filenames, language, headings and citation rules the user named | Restate them exactly as the user wrote them. Never add a count, method or deliverable the user did not ask for |
| The selected workflow | Stage order, required experts, fixed deliverables and independent reviews | Supplied by the host: the original request, the output contract, the stage inputs and the review versions. Do not restate or override them |
| The expert | Search tactics, extraction and analysis method, evidence sufficiency and professional completion | Decided by the expert. Do not prescribe it |

State a minimum or target count of papers, sources or studies only when the user's request does; the host refuses a dispatch that adds one. Every expert also receives the user's original request from the host. With `task`, omit `brief.outputJsonSchema` for prose. Run independent tasks in parallel only when they cover distinct required work. Finish knowledge before dependent analysis and evaluation before reporting.

Pass files via `inputPaths` (parent) or `inputSources` (task outputs). Use exact paths, with a trailing slash for directories. Pin versions when available. Send short coverage notes and file references instead of copying tables, abstracts or transcripts. For a rerun include the entrypoint, configuration, inputs and baseline outputs. After interruption, inspect `subagent_files` and available `checkpointId` values. Transfer usable scripts, data and logs. Resume from the last verified result and delegate only missing repairs, validation and publication.

## Knowledge

1. For discovery, start with the question and its explicit inclusion criteria. Ask for verified sources covering the required claims. Let the specialist choose search tactics. The host supplies the user question and output contract. A query variant or database is a search tactic, not a separate research question. Follow an explicit systematic protocol or source minimum when supplied.
2. Once sources are available, give the extractor the verified package and the fields needed for the requested findings or analysis. For comparative analysis on supplied evidence, send that evidence directly for inspection. Keep source IDs stable across files.
3. Integrate findings, methods, provenance, limitations and unresolved contradictions into a concise Knowledge Summary. Reference source and evidence files. Validate coverage against the original question. Request further retrieval only for a specific unmet requirement with a plausible new route. If evidence remains unavailable, report the gap. Sparse groups alone do not justify broadening eligibility.

## Data

Pass the user's exact filters, methods and expected outputs, plus any Knowledge Summary. Keep descriptive work to reproducible code, inputs, structured results and a generated summary unless additional outputs are required.

### Comparative analysis

When the host advertises `analysis_preflight`, follow `workflow.next` in each delegation result.

1. Delegate to the engineer with an objective stating the analysis objective and constraints. The host selects the plan stage, delivers the evidence unless you name other input files, and returns a read-only proposal with field derivations and representative rows. With `task`, also pass `analysisPhase: "plan"`.
2. The host runs the independent review and, while it asks for one, the revised plan. Do not dispatch reviews yourself. It stops after three reviewed proposals and reports the unresolved problem.
3. Delegate to the engineer again with an objective stating what the implementation must produce. The host selects the implementation stage and binds the accepted review and its pinned evidence; pass no inputSources. With `task`, also pass `analysisPhase: "implement"` and no task IDs. The engineer saves the approved object as `grouping_plan.json`. The host digest covers scope, plan and evidence.

Before full analysis of grouped estimates, require the engineer to validate every grouping family on normalized rows with `check_groups.py --require-dimensions`. Check metric, exposure or contrast, population, time horizon and units, justifying inapplicable dimensions. Keep unknown or incomparable observations separate. Revisit the approved plan only for changed grouping or evidence.

### Implementation and full evaluation

Require executed code and verified outputs from the engineer. Publish the first validated package promptly. In a host manifest, use file path arrays for `code`, `data`, `results`, `summary`, `validation` and optional `supporting`. Keep prose in notes and files. After changes regenerate dependent outputs and the summary together.

Once the implementation is sealed, the host runs the separate full result evaluation and every repair it requires, then reports the outcome under `workflow` in the delegation result. Never publish, transfer or verify a sealed package on the engineer's behalf, and never dispatch the evaluation or a repair yourself. Never interpret a stopped repair loop as approval.

- Follow the evaluator's `disposition` and `findings`. Only ACCEPT allows reporting. For REPAIR and REPLAN the host repeats the repair, the revised plan and the evaluation; it stops after three repair rounds or three reviewed proposals. For BLOCKED or an exhausted loop, disclose the blocker.
- Without a sealed package (a `data` workflow without preflight), give the evaluator the original structured results, code, inputs, methods, logs and summary. Read `verdict` or legacy `decision`. For REVISE_AND_RETRY relay `revision_guidance` verbatim and reevaluate. Mark unaccepted results DATA INCOMPLETE. For ACCEPT_AND_PROCEED or CONDITIONAL (retain all limitations) pass the evaluated version unchanged to the writer via `inputSources` with `snapshotFromTaskId` referencing the evaluator receipt.

A stage that needs a decision is yours: the objective of the first plan and the first implementation, the report requirements, and custom roles that require a decision. Name required publications as bare relative paths in `deliverables` (`brief.outputRequirements` with `task`). A configured output contract takes precedence. For those calls pass the objective and deliverables; the host supplies the stage inputs. If a task reports an incomplete delivery, the host resumes that task once before the result reaches you. An expert's delivery ends its stage. Ask the same expert for more work only for a defect that affects the user's requirement, a result or reproducibility; improvements an expert lists as optional belong in the report's limitations, not in a new delegation.

## Report (if active)

Give the writer the active domain summaries and the exact output contract, naming the report file in `deliverables` (`brief.outputRequirements` with `task`). After an ACCEPT evaluation the host supplies the accepted package; pass no analysis files or task IDs. Verify the declared path and format. Request at most one re-emission for malformed output.

After author self-checks, obtain one independent consistency check against the same inputs. Check key numbers, denominators, statistic labels, ratio direction, citations and unsupported claims. Request precise discrepancies with report locations and source paths. Recheck changed claims and dependent passages after correction. Reopen scientific evaluation only if data, code or methods change.

Keep designated format review separate. For a dedicated reviewer the host calls `deliverable_check` directly on the exact published version and records the tool receipt without a model turn. Follow `workflow.next` and never repeat a successful check. Other custom reviewers receive the inputs their contract requires. An `ok: true` covers only the declared rules. Require both consistency and required signoff for acceptance. Never rewrite the accepted report.

## Delivery

Deliver the requested artifacts with a brief account of active stages, rounds, outcomes and unresolved issues. Avoid pasting a saved report into chat.
