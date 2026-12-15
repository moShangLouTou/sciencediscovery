# Subagent Orchestration and Governance

## 1. Overall model

ScienceDiscovery defaults to platform `task` dispatch: each child receives an independent
AgentRun. Dispatch and execution are separate choices. With the JiuwenSwarm executor,
both the main and platform-dispatched children execute through Swarm; the built-in
executor instead uses the Node agent loop.

```text
main (Swarm) → platform task / child AgentRun → child (Swarm)
             ← finalMessages + result summary ← child
```

With `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`, set
`SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` and restart the service:

| Value | Behavior |
| --- | --- |
| Unset, empty or `task` | Default: platform dispatch with Swarm execution, platform sandbox/permissions/artifact handoff/audit |
| `jiuwenswarm` | Swarm-native `subagent_spawn` / `subagent_wait`, outside the platform task lifecycle |

Unknown values are rejected at startup. Direct API startup and launcher scripts share
the same default. Swarm-native mode also requires its native tools to remain enabled
(`SCIENCE_AGENT_JIUWENSWARM_TOOLS` must not be `ours`). Native children use Swarm's own
tools and lifecycle, without platform task workspace/approval/provenance parity.
This setting does not switch the executor back to the Node loop.

Main and child share **no mutable state**: each AgentRun owns its history, tool table, and time budget, and the handoff points are an explicit `finalMessages` plus the structured `task` result. Node retains authoritative history, permissions, workspace, tools, and audit. A child cannot call `task` again, and cross-run handoff relies on the previous run's `finalMessages` plus Node state.

## 2. Lead-prompt orchestration

When a delegation tool (`task` or `delegate_specialist`) is available, `<subagent_system>` tells the main Agent to decompose independent work, delegate multiple calls in one turn, then synthesize results. API and prompt cap delegation calls at 10 per model response and 50 child Agents per user request. The section names only the entries the run offers and how to choose between them: `task` for work the lead directs, `delegate_specialist` for a registered specialist. Small reads/commands/edits/calculations and requests needing clarification stay with the main Agent.

## 3. Child run contract

The main first-user input and each child's delegated prompt/Brief/handoff are injected as `<run_contract>`, not ordinary messages. They therefore are not summarized away and keep goal, scope, constraints, and deliverables fixed across long contexts.

### 3.1 Model-facing task parameters

`description` is a short UI label; `prompt` is required, self-contained execution
instructions. Optional `brief` defines acceptance criteria and takes precedence
when the two conflict. Put required output files in `brief.outputRequirements` as
bare relative paths with directories (for example `output/report.md`); the reviewer
checks their existence and non-empty content. `brief.version` is server-owned and
is omitted from the model schema; legacy client values remain accepted and ignored
by storage normalization.

Two tools start a child Agent. `task` runs a general subagent for work the lead
directs, with `description`, `prompt`, an optional `brief` and the budget and tool
arguments described here. `delegate_specialist` hands an objective to a registered
specialist (section 16) and is offered when the run lists at least one enabled
Specialist and no tool allowlist withholds it.

The specialist catalog appears once, with stable IDs, descriptions, skills and
connectors, in the `specialistId` argument of whichever entry selects a
specialist. The system prompt does not repeat the roster. Where
`delegate_specialist` is offered, `task` has no `specialistId` argument. When policy
withholds the tool and enabled specialists remain, `task` keeps that argument.
An explicit `specialistId` selects specialist
instructions, capabilities and runtime, and omission inherits the session
specialist. `subagent_type` remains a compatible
preset/skill label: `general` and `general-purpose` select the general preset;
other labels also use that preset and may match an available skill within scope.
An unknown label does not create or prove application of a specialist or skill.

`tools` omitted uses the preset; `null` adds no caller allowlist; `[]` allows no
tools. Session permissions, specialist scope and nesting restrictions still apply.
`max_turns` bounds model turns; `timeout_seconds` bounds wall-clock time including
model and tool waits. One call waits for a terminal result; independent calls can
run concurrently. Deliver parent files through `inputPaths`. For long outputs,
request declared artifacts and an ID/version handoff; child workspace paths are
not parent-local paths.

## 4. Result contract

Both delegation tools return the same result: status/stop reason, token usage, model name, the child's delivered final text (`finalText`) and its SHA256, validation, and validated/raw structured results. With `outputJsonSchema`, the server validates the last non-empty assistant output as one JSON object. Failure marks the child failed rather than treating invalid content as normal structured output.

### 4.1 Subagent Brief v1 contract

`brief` requires a 1–2000-character `goal`, 1–20 constraints, 1–20 output requirements, and 1–12 collaboration rules (each 1–1000 characters). An optional JSON Schema 2020-12 is at most 20,000 serialized bytes and depth 64. The server owns `version`, starting at 1 and incrementing on PATCH; a client-supplied value is ignored.

The schema compiles on create and PATCH; invalid, unknown-keyword, or oversized input returns 400. Completion validates the last non-empty assistant step as one JSON object. Failure marks the subagent `failed` and retains `resultValidation` / `rawStructuredResult` without setting `structuredResult`.

`PATCH /api/sessions/:sessionId/subagents/:subagentId/brief` is allowed for `completed` / `failed`, returns 409 for `running` / `cancelled` / `timed_out`, 404 when absent, and 400 for an invalid Brief or schema.

## 5. Tool-loop protection

The native loop's tool dispatch detects the same tool with identical arguments; main and child share the same `executeTool` path, so both are covered. Call 10 returns `REPEATED_TOOL_CALL`; call 20 returns hard-stop `TOOL_LOOP_DETECTED`. This does not depend on prompt compliance.

## 6. History summarization and handoff

Compaction happens inside the native loop (`packages/context/src/compaction.ts`). Within a run, older messages are summarized into one hidden checkpoint message, and the next compaction merges the previous summary forward rather than stacking layers; see [agent-backend.md](agent-backend.md) §7. There is only one summarization layer, `finalMessages` controls cross-run handoff with no extra pre-summarization, and non-droppable boundaries live in `runContract`.

## 7. Child workspace

Each child has a separate Workspace identity on each Runner. Its local physical root is a sibling of the main Workspace, not a directory inside it; `subagents/<subagentId>/` remains a logical audit/file-reference prefix. New children do not mount the parent Workspace, even read-only. Explicit `inputPaths`, or paths mentioned in prompt/Brief, are copied to `inputs/<original>` for audit and mirrored at `<original>` for relative access. Unselected parent files are not available to the child. Count/file/total limits apply; skipped excess files are recorded without aborting initialization. The Runner retains optional read-only mount support, but child startup does not pass the parent root.

## 8. Capability boundary

ScienceDiscovery has the Node-executed `task` tool, lead orchestration prompt, API 10/50 limits, structured result contract, repeated-call guard, runtime summary checkpoint, and independent child Workspaces with explicit input copying. It deliberately does not share one mutable state across main and child, and child nesting stays disabled. Per-run token hard budgets are also absent; usage, timeout, and turn limits are returned/enforced instead.

Shared state and re-nesting would add orchestration power but require a shared checkpointer and cross-run mutable state. Keeping "Node is the only source of truth, each run is independent" retains the most important prompt, limit, result, summary, and loop protections.

## 9. Related entry points

- [Agent backend](agent-backend.md)
- [Built-in tools](../reference/builtin-tools.md)
- [Skill progressive disclosure](skill-progressive-disclosure.md)
- `packages/workspace/src/prompt.ts`
- `packages/workspace/src/workspace.ts`
- `packages/orchestration/src/subagents.ts`, `run-profile.ts`
- `services/api/src/runs/index.ts`
- `services/api/src/native-agent/index.ts`, `packages/context/src/compaction.ts`
- `services/runner/src/executor.ts`

## 10. Agent-scoped audit snapshots

Native task dispatch owns the task catalog whether the executor is the native loop or JiuwenSwarm. Snapshot collection receives the session ID, the current request execution ID, and the child task ID when applicable. A child captures its own task record, execution provenance, notification inbox, timers, shell executions, and transfers. It does not capture the sibling task catalog. The main Agent captures the task directory and its own execution authorities; shared permissions, artifacts and environment records remain session resources.

Task directory entries contain immutable `SubagentAuthority` references rather than inline transcripts. Each reference preserves the complete task record at capture time, including its continuation context reference. Unchanged catalog objects reuse their reference; updating a task or its Brief creates a new revision. UI and native task APIs continue to read full records from the catalog. Existing snapshots remain readable; no persisted catalog migration is required.

This isolates snapshot contents, not model prompts or authorization policy. State Pool closure validation still checks referenced objects, including continuation history. Historical closure traversal and duplication of other shared resource snapshots remain separate performance work; this change alone does not establish an end-to-end timeout fix.

`finalText` means **the child's last contiguous run of assistant output**: the streaming runtime splits one answer across adjacent assistant steps and those adjacent fragments are merged, while earlier content separated from it by a tool step is not delivered. A child that needs its whole output to reach the parent must close the answer itself, or the parent reads the full text through `subagent_result_ref`, which is published only when the body was cut.

## 11. Explicit workflow completion contracts

A workflow package can declare required experts and dispatch prerequisites in its metadata:

```json
{
  "execution_contract": {
    "version": 1,
    "required_specialist_ids": ["builtin-evidence-extractor", "builtin-code-engineer"],
    "after": {"builtin-code-engineer": ["builtin-evidence-extractor"]}
  }
}
```

This contract applies only to explicitly selected or attached frozen packages; global `all` catalog availability alone does not activate it. Use it on dedicated workflows that always require the declared roles. Cycles, unavailable roles and malformed declarations fail before model work. A prerequisite must have a completed, nonempty task in this request or its host-recorded continuation lineage. Ordinary older user questions do not satisfy it. While required contributions remain incomplete, child tasks must name Specialists declared by the contract. Neither omitted nor unrelated Specialists can bypass it, including the last review role with no downstream dependency. Ordinary tasks without an active contract retain their existing admission behavior.

Before final completion, the host checks role execution. Missing contributions trigger at most two corrective AgentRuns within the same request, retaining canonical history, the original user contract and existing artifacts. Suspended configuration waits bypass this check until resumed; cancellation prevents further corrective calls. An unmet contract then fails explicitly rather than starting an unbounded restart. Lifecycle checks do not copy task trajectories.

These checks establish role execution and prerequisite order, not scientific approval, statistical comparability or artifact-version consistency. The evaluator and pinned input handoffs remain necessary.

## 12. Analysis preflight before implementation

An explicitly selected execution contract can opt into an independent grouping-plan review:

```json
{
  "analysis_preflight": {
    "engineer_id": "builtin-code-engineer",
    "reviewer_id": "builtin-result-evaluator"
  }
}
```

Both distinct roles must appear in `required_specialist_ids`. Task arguments are disclosed when the contract is active or an available profile declares preflight; execution still requires activating that contract:

1. Engineer: `analysisPhase: "plan"`, with explicit evidence files through `inputPaths`, `inputSources` from finished tasks, or both. Read-only tools and a host-owned JSON schema limit this phase to a compact proposal with field derivations, representative source rows, comparable groups, singleton policy and intended statistics. It cannot write files or execute scripts. Evidence must have immutable delivery receipts and fit 50 file paths; the proposal is targeted at 12 KB with a hard limit of 16 KB and checked before task completion. A request allows at most three schema-valid proposals and, separately, three failed planning tasks. Formatting/execution failures do not consume scientific revision slots. Repeated review of an unchanged plan and evidence reuses the validated result; dispatch errors include exact eligible review references. Task results provide `analysis_handoff` with the next phase and pinned implementation inputs. Prose or metadata corrections after full evaluation remain implementation repairs. The plan digest binds `{plan,scope,evidence}`, not file bytes; reviewers receive the authoritative schema and hash inputs.
   Parent inputs receive a host-recorded `handoff.parentSnapshot` containing their actual Workspace, committed snapshot and delivered paths. Review and implementation reuse this receipt through the host-owned `inputSnapshotFromTaskId`; later parent edits cannot change approved evidence. Task inputs keep their existing receipts and hash format. Missing receipts, cross-session references and requests outside the recorded delivery fail before model execution.

2. Evaluator: `analysisPhase: "review-plan", planTaskId: "..."`. The host supplies the proposal, its scientific task context and the exact evidence snapshots seen by the planner. ACCEPT requires PASS on measure, exposure, population, horizon, units, statistical usefulness and dependence. Uncertainty requires revision or an explicit evidence-gap strategy; it must not be resolved by fabricating equivalence.
3. Engineer: `analysisPhase: "implement", planReviewTaskId: "..."`. Approval binds the plan, scientific task context and evidence versions. The host pins evidence delivery to the review. The engineer saves and uses the approved object as `grouping_plan.json`; completion rejects a changed plan file.

The phase and task-reference arguments above belong to `task`. `delegate_specialist` has none: the host selects the plan or implementation stage from the workflow position and binds the plan and review references itself.

For active preflight workflows, the host infers missing phases and unique task references within the request. When inputs are omitted, only one completed prerequisite or implementation with published files can supply them. Resolve ambiguity with explicit task IDs or file sources. The host stops a main execution on the third equivalent dispatch failure without analysis progress when no sibling is running. Continuations keep their original bindings.

The engineer returns a manifest listing code, data, results, summary, validation and optional supporting files. The host seals these files and the approved grouping plan in a single checkpoint. Evaluation receives the checkpoint. Only ACCEPT on that version authorizes the built-in writer to reuse the evaluator’s receipt. REPAIR restores the package, REPLAN requires a revised plan and BLOCKED signals a missing prerequisite. Interrupted work can resume from a saved checkpoint or bounded retained files. A checkpoint proves file identity. Independent evaluation still checks scientific consistency.

In active workflows the Hyperbot gateway can send one-time progress hints after tool calls. Searchers are prompted to screen after five distinct identifiers and to check gaps after two searches with no new identifiers. Extractors are prompted to record observations after five successful reads or executions. Engineers receive validation and publication guidance after generating data files and saving checkpoints. These thresholds do not determine evidence sufficiency or change budgets or tool permissions.

The built-in extractor checks explicit PMID and DOI values in observations and excluded sources against JSON source lists delivered through snapshot receipts. Files up to 4 MiB are supported. Only unique source mappings with unambiguous identifiers on both sides can trigger a conflict. Unresolved conflicts fail extraction and selected extractor snapshots are checked again before grouping. Missing identifiers, unknown structures, ambiguous mappings and larger files are outside coverage. This checks internal consistency only.

Planning and plan review do not satisfy completed implementation/evaluation roles. The normal evaluator must receive outputs from a completed implementation, including its plan file. It still checks the code, results and reproducibility: matching a plan file does not prove that arbitrary code implements it correctly. Changes to the approved proposal or evidence require another plan review. These read-only phases require native Specialists; Hyperbot uses its model gateway to enforce the tool ceiling.

## 13. Request-scoped workflow stages

Packages may declare `metadata.execution_profiles` with `version: 1`, `profiles` and optional `after`. Each profile has a `description` and an `execution_contract` as above. Outer prerequisites apply only when both roles are active. Merged dependencies are deduplicated and cycle-checked; the runtime does not hard-code a benchmark, workflow name or Specialist IDs.

The built-in `science-research-team` declares production profiles:

| Profile | Required contributions | Grouping preflight |
| --- | --- | --- |
| `knowledge` | Literature retrieval, evidence extraction | No |
| `data` | Engineering, independent result evaluation | No |
| `comparative-data` | Evidence inspection, engineering, independent evaluation | Yes |
| `report` | Report writing | No |

The lead declares the requested stages in its first task dispatch, for example `workflow: {skillId: "science-research-team", profiles: ["knowledge", "comparative-data", "report"]}` for a comparative literature-and-analysis report. This is an example, not a default. Ordinary computations, transformations and plots should not become team workflows. Within a team, use `data` for ordinary computation and `comparative-data` when comparability of study estimates needs scientific review. Supplied-data comparisons start with evidence inspection without requiring literature retrieval. Initial parallel dispatches carry the same declaration; no separate planning model call is added.

Catalog availability and Session whitelists do not activate any stage. A profile workflow attached through `/` or imported from a Skill Library for this request requires a stage declaration before dispatch. The lead can also declare a workflow directly when following the user's request. The host validates Specialist availability and persists `SessionRun.workflowSelection` before accepting it. Identical declarations are idempotent; stages cannot be removed or replaced within the request. Host continuation lineages inherit the stages and package hash; a new user request starts a new selection. Dedicated extensions may add static contracts such as post-report delivery signoff without duplicating the scientific workflow.

For malformed structured output, native subagents may reuse their existing task history for at most two format-only repairs. Each disables tools, allows one model turn and at most 60 seconds, and stays within the original remaining task budget. Repairs neither reread evidence nor extend the task deadline. A failed repair invocation preserves the original validation failure rather than misclassifying the entire task as one-turn budget exhaustion. Preflight review repairs cannot change existing verdicts/checks or introduce ACCEPT without clear original approval bound to the same plan. Changed scientific conclusions require a new independent review. External Specialist runtimes do not enter this automatic repair.

## 14. Host-run workflow stages

The host derives the workflow position from task records alone (`workflow-state.ts`): the current stage, the finished contributions, the tasks that are running, the steps still allowed and the reasons none can proceed. Nothing is stored; the position is recomputed from the same records that every dispatch guard reads.

Execution and delivery are separate facts. When a task ends, the host assesses what it delivered and stores the assessment on the task record (`Subagent.delivery`):

| Role in the active contract | Assessment | Ready when |
| --- | --- | --- |
| `builtin-literature-searcher`, `builtin-evidence-extractor` | Host-owned delivery result: coverage, delivered files and missing outputs | Every declared file exists in the workspace snapshot and no requested file is missing; or, with nothing requested missing, the role reports INSUFFICIENT |
| `builtin-code-engineer`, implementation with `analysis_preflight` | Sealed package | The manifest was sealed and lists the code, data, results, summary and a validation record, each an existing file |
| `builtin-code-engineer`, `builtin-report-writer` (other workflows) | Structure | An Artifact or an output file was delivered |
| Custom roles | None | The task ended normally |

A finished task counts as a contribution only when its delivery is ready. Records written before delivery contracts existed still count.

Stages that need no decision are run by the host (`workflow-controller.ts`) instead of being requested from the lead again: the independent plan review, a revised plan while the review asks for one, the full evaluation of a sealed implementation and the repair an evaluation requires. A chain stops at eight steps, three repair rounds or the existing three-proposal ceiling, and a host-run stage that failed twice is reported instead of attempted again. Nothing runs while another workflow task is running.

The lead still writes the objective of the first grouping plan, the first implementation and the report, and dispatches custom roles that require a decision. For those calls the host owns the stage inputs: evidence, plan, review and package references are supplied by the host, so the lead passes `description`, `prompt` and `brief` with `task`, or the `objective` and `deliverables` with `delegate_specialist`, but no `inputSources` and no task IDs. A call for a stage the host runs itself is carried out as that stage.

Every task result of an active workflow carries a `workflow` object: the stage, the stages the host ran, the next allowed step with one instruction, and any blocker. The completion check runs due stages itself before it returns feedback to the lead.

An incomplete delivery is resumed once: the host continues the same task on its saved context for up to 20 model turns and asks only for the missing files. A second incomplete delivery is reported as a blocker instead of being resumed again. A task that ended as `failed` or `timed_out` is assessed the same way, on what its workspace retained. With its own context saved it is resumed once in the same way and told why it stopped; without a saved context a resume would start over, so the role is dispatched again. A cancelled task is never resumed. INSUFFICIENT describes the evidence, not the work: it never stands for a file that was asked for and not written, and it is reported for a role only while it is that role's latest delivery.

A refused delegation call reaches the lead together with the stages that may still be dispatched, or with the instruction to stop and report the blockers.

The controller admits only due stages. When a reviewer depends on the writer and its only tool is `deliverable_check`, the host calls that tool directly through the scoped MCP broker with the immutable text of a single published report. The review task records the tool receipt and uses zero model turns. Only structured missing sections trigger correction. A transport error never requests a rewrite. Approval records the writer, artifact, version and hash. A changed version invalidates approval. A missing section permits one writer correction and a fresh check.

An optional `execution_contract.outputs` maps specialist IDs to relative file paths and format descriptions. A path may include `{round}` for numbered outputs. The host checks these files and can publish missing declarations through the child's existing artifact binding. Internal checkpoints and publication are tracked independently. An optional `budget_ms` limits elapsed time across the original request and its continuations. The shortest configured limit wins. Remaining time is shared across pending roles for delivery reminders.

## 15. Delegation scope and delivery within the turn budget

In an active workflow every expert receives the user's original request as host-owned context, separate from the lead's task text (`delegation-scope.ts`). The request is the source of the scientific objective and of the user's constraints; the task is the lead's delegation of part of it. A quantity, scope or method that neither the request nor the expert's own role requires is not an acceptance condition. Every required built-in role also receives its host scope: what it owes, and what belongs to the other required roles. The scope outranks the task text, so a delegation that asks a role for another role's work is not performed; only work another required role owns is named, and a custom role keeps the boundary its own definition gives it.

For stages that retain lead-authored instructions, a dispatch is refused when its instructions (the `prompt` or `brief` of `task`, or the `objective` or `deliverables` of `delegate_specialist`) state a minimum or a target count of evidence that the user's request does not state, for example "at least 12 papers", "no fewer than 10 studies", "target 18–30 papers" or "至少 12 篇文献". The same count in the user's request is the lead's to pass on. Descriptive counts, upper bounds, year ranges and counts of other things, such as columns, page sizes or concurrent tasks, are not affected. The refusal identifies the offending sentence. In coordinated retrieval the host replaces lead instructions with the user objective and required outputs. This also applies to evidence extraction with configured outputs. These assignments receive up to 20,000 characters of the original request, keeping both ends of longer requests. A stage the host runs itself is not judged this way, because the lead's text is not what runs.

A search, an extraction or an implementation spends its turn budget on delivery in steps (`research-progress.ts`). Each hint is sent once, when the share of the execution's model turns that has been used reaches:

| Share used | Hint |
| --- | --- |
| 50% | Check what is already saved in the workspace, and write results to the requested output files as they are verified |
| 70% | Write the requested output files from the results at hand, and extend them only for a gap that can be named |
| 85% | Start no new search or analysis, and check that every requested output file exists |
| 95% | Finish with the final result: what was delivered, what is missing and which questions stay open |

The hints restrict no tool and do not change the turn limit, and none is sent after the expert has published. A delivery resume gets the same steps on its own budget of 20 turns. These shares are starting values, to be calibrated on real runs.

## 16. Specialist delegation

`delegate_specialist` exists so that the lead states what a specialist must achieve and the specialist decides how to do the work. Both entries start the same child AgentRun through the same dispatch path: admission, permissions, input binding, version checks, budgets, delivery assessment, stop and recovery belong to the host and do not depend on the entry.

| Argument | Meaning |
| --- | --- |
| `specialistId` (required) | A Specialist enabled in this Session. The argument's description lists them with their skills, connectors and any tool ceiling |
| `objective` (required) | What the specialist must answer or produce, with the user's explicit requirements stated as the user gave them |
| `deliverables` | Files the specialist must deliver, as relative paths with a file extension, no spaces and at most 200 characters each. The host checks the committed snapshot for non-empty files and returns delivery status, delivered paths and missing paths separately from execution status. A role with a configured output contract receives the contract's list |
| `inputPaths`, `inputSources` | Parent files and files of finished tasks, as for `task`. A parent file named in `inputPaths` is required: when it is missing, the handoff is refused before the specialist starts |
| `workflow` | The workflow stage declaration, as for `task` |

The tool offers no free-text prompt, Brief, budget, tool list or analysis-phase argument. The host writes the Brief from the call: the objective is the instruction, the deliverables are the output requirements, and two fixed lines ask the specialist to choose the method within its role and to report gaps. The turn and wall-clock budgets, the tool scope and any tool ceiling are the Specialist's and the Session's defaults. The host supplies the original user request even outside a workflow. Long requests retain both ends and a truncation notice. Required workflow roles also receive the applicable host scope (section 15).

The entry is offered only where a Specialist can be delegated to: at least one enabled Specialist is listed and no tool allowlist withholds the tool. `task` then stops selecting specialists and answers a call that sends `specialistId` with instructions to use `delegate_specialist`, so no specialist can be reached through the entry that accepts lead-written instructions. When policy withholds `delegate_specialist`, `task` can select only enabled Specialists. With an empty roster, `task` omits `specialistId` and rejects explicit selection. Internal host dispatches, workflow continuations and stored task records keep one internal representation and work with either entry. Neither entry is available inside a subagent.

In an active workflow, the instruction for a stage the lead dispatches names the entry the run offers. With `delegate_specialist` it asks for the objective and the deliverables only: the plan and implementation stages are selected from the workflow position, and the plan and review references are bound by the host.

## 17. Completion, necessary repair and optional improvement

Each built-in research Specialist states three classes of judgment in its instructions, and its Skill repeats them under "Completion and repair scope":

- **Completion** ends the work. Retrieval is complete when the requested evidence is covered by traceable sources or the gap is named; extraction when the requested observations carry their source locations; implementation when the code runs and the delivered inputs, results and summary come from the same run; evaluation when the supplied version is checked for method, statistics and reproducibility; report writing when the report uses the accepted analysis version and its numbers and citations are checked.
- **A necessary repair** is a defect that affects the user's requirement, scientific correctness or reproducibility, such as an untraceable source, a value without a supporting location, a summary that disagrees with the results, or a figure that disagrees with the sources.
- **An optional improvement** is everything else. It is recorded as a limitation or a suggestion and does not become new work: more databases or query variants, extra fields, extra plots, sensitivity analyses, presentation or refactoring. An evaluator lists optional extensions separately, so they do not by themselves require a revision.

The lead follows the same rule: an expert's delivery ends its stage, and the same expert is asked for more work only for a necessary repair. The rule does not change what the host enforces. Stage admission, version binding, delivery assessment, the deterministic section check, independent evaluation and the turn and time budgets stay as they are, and evidence that is insufficient is reported as a limitation rather than replaced.
