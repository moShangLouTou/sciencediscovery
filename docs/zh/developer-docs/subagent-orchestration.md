# Subagent 编排与治理

本文说明 ScienceDiscovery 当前的 lead agent + subagent 编排模型。重点不是“如何从零实现 subagent”，而是解释主 Agent 如何拆解、委托、回收结果，并在长上下文、多工具、多子任务场景下避免失控。

## 1. 总体模型

ScienceDiscovery 默认由平台的 `task` 工具分发子任务，每个子任务创建独立的 AgentRun。
执行器与分发方式是两个不同的选择：使用 JiuwenSwarm 执行器时，主 Agent 和平台分发的子 Agent
都由 Swarm 执行；使用内置执行器时，则运行 Node 原生 loop。

```text
主 Agent（Swarm 执行）
        │ task
        ▼
平台创建、治理子 AgentRun
        │
        ▼
子 Agent（Swarm 执行）
        │ finalMessages + 结果摘要
        ▼
平台 task 工具将结果交回主 Agent
```

`SCIENCE_AGENT_EXECUTOR=jiuwenswarm` 时，子任务链路配置如下（修改后重启服务）：

| 环境变量 `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | 行为 |
| --- | --- |
| 未设置、空值或 `task` | 默认：平台分发，Swarm 执行；保留平台权限、沙箱、产物交接与审计 |
| `jiuwenswarm` | Swarm 原生 `subagent_spawn` / `subagent_wait`；不经过平台 `task` 生命周期 |

未知值会在启动时被拒绝。直接启动 API 与启动脚本使用相同默认值。
Swarm 原生模式仍需开放其原生工具（`SCIENCE_AGENT_JIUWENSWARM_TOOLS` 不设为 `ours`）。
原生子 Agent 使用 Swarm 自身的工具与生命周期，不保证平台 task 链路的工作区、审批与溯源一致性。
这个开关不会把执行器切回 Node 原生 loop。

主 Agent 与子 Agent 之间**不共享一份可变 state**：每个 AgentRun 拥有自己的历史、自己的工具表、自己的时间预算，交接点是显式的 `finalMessages` 与结构化的 `task` 结果。权威会话历史、权限、工作区、工具实现和审计始终由 Node 控制面持有。

这个选择带来两个约束：

- 子 Agent 是独立 AgentRun，不支持再次调用 `task` 嵌套子 Agent。
- 跨 AgentRun 的历史交接依赖上一轮返回的 `finalMessages` 和 Node 保存的运行状态。

好处是权限、Runner sandbox、工具处理器、文件溯源和 UI 时间线对主/子 Agent 完全一致，不存在两套实现。

## 2. Lead prompt 编排

主 Agent 可使用委派工具（`task` 或 `delegate_specialist`）时，workspace system prompt 会注入 `<subagent_system>` 段。该段把主 Agent 明确塑造成编排者：

- `DECOMPOSE`：把复杂请求拆成互相独立的子任务。
- `DELEGATE`：用同一轮多个委派调用并行委托。
- `SYNTHESIZE`：等待子任务回流后综合结论。

默认硬性运行限制与提示词保持一致：

| 限制 | 默认值 | 执行位置 |
|------|--------|----------|
| 单个模型响应最多委派调用数（`task` 与 `delegate_specialist` 合计） | 10 | prompt + API 硬限制 |
| 单个用户请求最多启动子 Agent 数 | 50 | prompt + API 硬限制 |

提示词只鼓励把“有两个或更多独立分支”的非平凡任务交给子 Agent。单文件读取、单个命令、小编辑、直接计算、必须先向用户澄清的请求，仍应由主 Agent 直接处理。

## 3. 子 Agent 运行合约

主 Agent 的首次用户输入会固定为 `runContract`，并注入系统提示的 `<run_contract>` 段。子 Agent 运行时，delegated prompt、Brief 和 handoff 信息也会作为该子运行的 `runContract` 注入。

`runContract` 是请求或任务合约，不是普通历史消息：

- 不进入发给模型的 `messages`。
- 不会被 Node 原生 loop 的历史压缩当作旧对话压缩掉。
- 用来固定目标、边界、约束和交付要求。

这保证了长上下文或多批次子任务中，原始用户约束和子任务委托范围不会只依赖可压缩历史保存。

### 3.1 模型侧 task 参数

`description` 是简短 UI 标签，必填的 `prompt` 提供自包含的执行指令。可选 `brief` 定义验收要求，与 prompt 冲突时以 brief 为准。需要校验的输出文件在 `brief.outputRequirements` 中写为带目录的纯相对路径，例如 `output/report.md`；Reviewer 检查文件存在且非空。`brief.version` 由服务端管理，不再暴露给模型填写；旧客户端传入的值仍兼容接收，由存储规范化时忽略。

启动子 Agent 的工具有两个。`task` 运行通用子 Agent，执行由主 Agent 指定步骤的工作，使用上文介绍的 `description`、`prompt`、可选 `brief` 以及预算和工具参数。`delegate_specialist` 把目标交给已注册的专家（第 16 节），在运行列出了至少一个已启用的专家、且没有工具白名单排除它时提供。

专家目录只在选择专家的那个入口的 `specialistId` 参数中展示一次，保留稳定 ID、用途、技能与连接器；系统提示不再重复列举。提供 `delegate_specialist` 时，`task` 不再有 `specialistId` 参数。工具策略未开放该入口且仍有已启用专家时，`task` 保留该参数。显式 `specialistId` 选择专家指令、能力和运行后端，省略则继承会话专家。`subagent_type` 保留兼容的预设／技能标签语义：`general` 和 `general-purpose` 选择通用预设，其他标签也使用通用预设，并可能匹配范围内可用的技能；未知标签不会创建角色，也不能作为已应用专家或技能的凭据。

`tools` 省略时使用预设，`null` 不添加调用方白名单限制，`[]` 不允许任何工具；会话权限、专家范围和禁止嵌套限制仍然生效。`max_turns` 限制模型轮数，`timeout_seconds` 限制包含模型和工具等待的总时长。单次调用等待终态，独立调用可并发。通过 `inputPaths` 交付父工作区文件；长篇输出要求声明产物并返回 ID／版本，子工作区路径不能当作父工作区本地路径。

## 4. 结果回流契约

两个委派工具返回相同的结果：不是一段自由文本，而是带状态字段的结构化结果。主 Agent 可以据此判断是否继续派单、补救或综合：

| 字段 | 作用 |
|------|------|
| `subagent_status` | 子 Agent 最终状态，例如 completed、failed、timed_out |
| `subagent_stop_reason` / `stopReason` | 停止原因，例如完成、超时、轮数上限、取消 |
| `subagent_token_usage` | 子 Agent 模型 token 使用量 |
| `subagent_model_name` | 子 Agent 使用的模型 |
| `subagent_result_brief` | 已移除：正文只由 `finalText` 承载（同一串此前被写了三次）。 |
| `subagent_result_sha256` | **已交付**文本的 hash；内容被截断时另见 `subagent_result_truncated`、`subagent_result_chars`、`subagent_result_ref`。 |
| `resultValidation` | Brief 结构化输出校验结果 |
| `structuredResult` / `rawStructuredResult` | 通过校验的结构化输出或原始待诊断输出 |

当 Brief 带 `outputJsonSchema` 时，服务端会校验子 Agent 最后一个非空 assistant 输出。校验失败会标记为失败结果，不会把未通过校验的内容当成正常结构化结果交给主 Agent。

### 4.1 Subagent Brief v1 契约

`task` 工具可携带 `brief`，用于给子智能体传递结构化治理输入。服务端负责最终规范化和版本所有权：

| 字段 | 约束 |
|------|------|
| `goal` | 必填，1-2000 字符 |
| `constraints[]` | 必填，1-20 项，每项 1-1000 字符 |
| `outputRequirements[]` | 必填，1-20 项，每项 1-1000 字符 |
| `collaborationRules[]` | 必填，1-12 项，每项 1-1000 字符 |
| `outputJsonSchema` | 可选，JSON Schema draft 2020-12；序列化后最多 20000 字节，深度最多 64 |
| `version` | 服务端所有；创建时为 `1`，PATCH 每次递增，客户端传入值会被忽略 |

`outputJsonSchema` 在创建和 PATCH 时会先编译，非法 schema、未知关键字或超限 schema 返回 400。子智能体结束时只校验最后一个非空 assistant step，且该 step 必须是单个 JSON object；校验失败时子智能体状态为 `failed`，保留 `resultValidation` 和 `rawStructuredResult` 供诊断，不把未通过校验的值写入 `structuredResult`。

`PATCH /api/sessions/:sessionId/subagents/:subagentId/brief` 状态矩阵：

| 子智能体状态 | PATCH 行为 |
|--------------|------------|
| `completed` / `failed` | 可更新，返回递增后的 Brief 版本 |
| `running` | 409 |
| `cancelled` / `timed_out` | 409 |
| 未找到 | 404 |
| Brief 或 schema 非法 | 400 |

## 5. 工具循环保护

ScienceDiscovery 在 Node 原生 loop 的工具调度层检测“同一工具 + 相同参数”的重复调用。由于主 Agent 和子 Agent 走的是同一套 `executeTool` 路径，这个保护对两者同时生效。

| 次数 | 行为 |
|------|------|
| 第 10 次 | 返回 `REPEATED_TOOL_CALL` 警告，提示模型复用已有结果或改变策略 |
| 第 20 次 | 返回 `TOOL_LOOP_DETECTED` 硬停错误 |

这层保护不依赖模型遵守提示词，是防止重复读文件、重复查同一检索、重复执行同一命令导致 token 和时间失控的兜底。

## 6. 历史摘要与 handoff

历史压缩由 Node 原生 loop 自己完成（`packages/context/src/compaction.ts`）。一次 AgentRun 内部，历史超过阈值时旧消息会被摘要成一条隐藏的 summary checkpoint，并在后续模型调用中继续注入；下一次压缩会把上一份摘要合并进来，因此摘要是滚动更新而不是层层叠加。细节见 [agent-backend.md](agent-backend.md) §7。

历史 handoff 的原则是：

- 单次 AgentRun 内部由 loop 自己做上下文瘦身，只有一层摘要，不存在双层叠加。
- 跨 AgentRun 历史以上一轮返回的 `finalMessages` 为准，Node 不再做额外预压缩。
- 不可丢失的请求边界放在 `runContract`，不放在可压缩历史里。

## 7. 子 Agent 工作区

每个子 Agent 在每个 Runner 上有独立的 Workspace 身份。本地子 Agent 的物理目录与主 Workspace 并列，不位于主 Workspace 内；审计和文件引用仍使用逻辑前缀：

```text
subagents/<subagentId>/
```

新子 Agent 不再默认挂载父 Workspace。子 Agent 只能使用已显式复制到自己 Workspace 的输入，不能通过父目录读取主 Agent 文件。Runner 的可选只读挂载能力仍保留，但子 Agent 启动不会传入父 Workspace。

当 `inputPaths` 显式指定，或 delegated prompt / Brief 明确提到父 workspace 路径时，API 会复制输入快照：

- `inputs/<原路径>`：审计用输入快照。
- `<原路径>`：镜像路径，方便子 Agent 按 prompt 中的相对路径读取。

文件数量、单文件大小和总大小仍受限制。超限文件会进入 `skippedInputPaths`，不会直接中断子 Agent 初始化。

## 8. 能力边界

| 能力 | 当前状态 | 说明 |
|------|----------|------|
| `task` 工具 | 已有 | 由 Node 真实执行子 AgentRun |
| `<subagent_system>` 编排提示 | 已有 | 明确要求主 Agent 拆解、并行委托、综合 |
| 并发/总量限制 | 已有 | API 层硬限制 10/50 |
| 结构化结果回流 | 已有 | 状态、停止原因、usage、Brief 校验结果回流 |
| 重复工具调用检测 | 已有 | 原生 loop 工具调度层警告和硬停 |
| 运行时摘要 | 已有 | 原生 loop 内的 summary checkpoint + `finalMessages` handoff |
| 独立子 Workspace | 已有 | 物理根与主 Workspace 分离；输入经显式复制交接，不默认挂载父目录 |
| 主/子共享一份可变 state | 未接入 | 每个 AgentRun 独立历史，交接点是显式 `finalMessages` |
| 子 Agent 再嵌套 | 禁用 | API 明确拒绝 nested subagents |
| per-run token 硬预算 | 未接入 | 当前只做 usage 回流和运行超时/轮数限制 |

共享 state 与再嵌套会带来更强的编排表达力，但也要求引入共享 checkpointer 和跨 run 的可变状态。当前实现选择保留「Node 是唯一事实来源、每个 run 独立」的边界，先补齐最影响效果的 prompt、限流、结果契约、摘要和循环保护。

## 9. 相关入口

- [agent-backend.md](agent-backend.md) — Node 原生 loop 的模块结构、历史压缩与工具调度
- [builtin-tools.md](../reference/builtin-tools.md) — `task`、`read_skill` 等模型可见工具
- [skill-progressive-disclosure.md](skill-progressive-disclosure.md) — skill 渐进式披露与 frozen snapshot
- `packages/workspace/src/prompt.ts` — `<subagent_system>` 与 prompt 版本
- `packages/workspace/src/workspace.ts` — `task` 工具入口
- `packages/orchestration/src/subagents.ts`、`run-profile.ts` — 子 Agent 配置与运行契约
- `services/api/src/runs/index.ts` — 子 Agent 限流、handoff、Brief 校验、嵌套禁用
- `services/api/src/native-agent/index.ts` — run contract 注入、工具循环检测、超时与取消
- `packages/context/src/compaction.ts` — summary checkpoint 与历史压缩
- `services/api/src/subagents/index.ts`、`workspace-copy.ts` — 独立 Workspace 输入交接和文件复制
- `services/runner/src/executor.ts` — 执行 Workspace 的沙箱边界

## 10. 按 Agent 隔离审计快照

无论执行器是 native loop 还是 JiuwenSwarm，任务目录均由 native task 分发层管理。采集快照时显式传入会话 ID、当前请求的执行 ID，以及子任务 ID（如有）。子 Agent 只采集自身任务记录、执行溯源、通知收件箱、定时器、shell 执行和文件传输，不采集兄弟任务目录。主 Agent 采集任务目录及自身执行状态；权限、artifact 和环境记录仍属于会话共享资源。

任务目录条目通过不可变的 `SubagentAuthority` 引用关联完整记录，不再内嵌轨迹。引用保留采集时的完整任务记录及继续执行所需的上下文引用。未变化的目录对象复用引用，任务或 Brief 更新后生成新版本。UI 和 native task API 仍从目录读取完整记录。历史快照继续可读，无需迁移持久化目录。

本次隔离的是快照内容，不改变模型提示词或授权策略。State Pool 闭包校验仍检查引用对象，包括继续执行的历史。历史闭包遍历和其他共享资源快照的重复保存属于后续性能优化，不能仅凭此改动认定真实 E2E 超时已经修复。

`finalText` 的语义是「子 Agent **最后一段连续的 assistant 输出**」：流式运行时会把一次回答拆成相邻的多个 assistant step，这些相邻分片会合并后交付；被工具步骤隔开的更早内容不会进入结果。需要完整产出时，子 Agent 应在结束前自行收口，或由调用方按 `subagent_result_ref` 读取全文（仅在内容被截断时才发布）。

## 11. 显式工作流完成契约

工作流包可在 metadata 中声明必需专家和派发前置条件：

```json
{
  "execution_contract": {
    "version": 1,
    "required_specialist_ids": ["builtin-evidence-extractor", "builtin-code-engineer"],
    "after": {"builtin-code-engineer": ["builtin-evidence-extractor"]}
  }
}
```

仅显式选择或附加的冻结包会启用契约；全局 `all` 目录可用性不会自动启用。应只用于始终要求这些角色的专用工作流。循环依赖、不可用角色和错误声明会在模型工作前报错。前置专家必须在当前请求或服务端记录的续跑链中完成非空任务，其他历史用户问题的任务不能充数。必需贡献尚未完成时，子任务只能派给契约中声明的专家；省略专家或改用契约之外的专家都不能绕过流程，包括没有后继节点的最后一个审核角色。未启用契约的普通任务不受此限制。

主 agent 提前结束且缺少角色时，服务端在同一请求内最多追加两次纠正，保留标准历史、原始用户目标和已有产物，只要求补齐缺失贡献。配置暂停时暂不检查，恢复后再检查；取消后不再发起纠正调用。仍不满足时明确失败，不会无限重启。状态检查只读取生命周期字段，不复制完整轨迹。

这些检查仅确认角色执行和前置顺序，不能证明科学方法、统计可比性或产物版本一致；独立评估和固定版本的输入交接仍然必需。

## 12. 实施前的分析方案审查

显式选择的执行契约可增加独立分组方案审查：

```json
{
  "analysis_preflight": {
    "engineer_id": "builtin-code-engineer",
    "reviewer_id": "builtin-result-evaluator"
  }
}
```

两个不同角色均须列入 `required_specialist_ids`。当契约已启用或可选工作流阶段声明了前置审核时，任务工具显示以下参数；执行时仍须先启用相应契约：

1. 工程专家使用 `analysisPhase: "plan"`，通过 `inputPaths`、已完成任务的 `inputSources` 或两者组合接收证据。只读工具和服务端 JSON 契约将此阶段限制为字段推导、代表行、可比分组、单例策略和统计方案，不能写文件或运行脚本。输入须有不可变交接凭据且不超过 50 个文件路径；方案以 12 KB 为目标、硬上限 16 KB，在任务完成前检查。每个工作流请求最多提交三个通过格式校验的方案；格式或执行失败另有最多三个失败任务的限制，不占科学修订次数。同一方案和证据复用已验证的审核结果；引用错误会返回可用的精确审核 ID。任务返回 `analysis_handoff`，提供下一阶段及固定版本的工程输入。完整评估后的摘要或元数据修正留在工程修复阶段。方案摘要绑定 `{plan,scope,evidence}`，不是文件字节哈希；审核者会收到权威格式及哈希输入。
   父工作区输入会记录真实 Workspace、已提交快照及实际交付路径，保存在 `handoff.parentSnapshot`。审核和工程通过宿主填写的 `inputSnapshotFromTaskId` 复用该回执，不跟随父文件后续修改。子任务输入沿用原有回执和哈希格式。缺少回执、跨会话引用及超出已交付范围的请求在模型执行前失败。

2. 评估专家使用 `analysisPhase: "review-plan", planTaskId: "..."`。服务端提供方案、其科学任务上下文及规划者实际收到的证据快照。指标、暴露、人群、时间跨度、单位、统计用途和相关性检查均为 PASS，才能 ACCEPT；不确定时修订或明确证据缺口，不能编造可比性。
3. 工程专家使用 `analysisPhase: "implement", planReviewTaskId: "..."`。批准绑定方案、科学任务上下文和证据版本；服务端固定证据交接版本。工程专家保存并使用批准的 `grouping_plan.json`，完成时会检查文件是否变更。

上述阶段参数和任务引用参数属于 `task`。`delegate_specialist` 没有这些参数：方案阶段与实现阶段由宿主根据工作流位置选定，方案和审核引用由宿主绑定。

启用方案预审后，宿主在当前请求内补全缺失的阶段和唯一任务引用。省略文件输入时，仅从唯一已完成的前置任务或工程任务中选取已发布文件。有多个候选时需明确指定任务 ID 或文件来源。同一次主执行中，若分析没有进展且没有其他子任务运行，第三次遇到同类分派错误时终止。续跑任务保留原绑定。

工程专家以清单列出代码、数据、结果、摘要和可选辅助文件。宿主将清单中的文件和获批分组方案一起保存为不可变检查点。评估专家读取该版本，只有 ACCEPT 才允许内置报告作者复用该次评估的交接回执。REPAIR 沿用原方案返修，REPLAN 需要新方案，BLOCKED 表示缺少前置条件。任务中断后优先恢复已保存的检查点，否则尝试接管限定范围内的保留文件。快照保证文件版本一致，科学内容仍需独立评估。

在启用工作流的 Hyperbot 网关中，检索、提取和工程专家可在完成工具调用后收到一次性的进度提示。检索累计发现 5 个不同标识符后会提示筛选，连续两次检索没有新增标识符时提示核对缺口。提取累计 5 次成功读取或执行后提示保存已核对的观察。工程成功生成数据文件、保存检查点后提示验证和发布。阈值仅用于提醒，不决定证据是否充分，也不调整轮次或工具权限。

内置提取专家使用交接快照中实际收到的 JSON 来源清单，按唯一的来源 ID 对照观察记录和未采用来源中的 PMID、DOI。单个文件上限为 4 MiB。只有两侧标识符都明确且不一致时才报告冲突。任务完成时仍有冲突会导致提取失败，分组规划也会复查显式选用的提取快照。未识别的结构、缺失的标识符、歧义映射和超限文件不在校验范围内。该检查仅验证上下游一致性。

方案与方案审查不能充当实施和最终评估。正常评估任务须收到已完成实施任务的输出及方案文件，仍需检查代码、结果和复现；方案文件一致不能证明任意代码都正确采用了方案。方案或证据变更需要重新审查。这两个只读阶段要求原生专家；Hyperbot 通过模型网关执行工具上限。

## 13. 按请求选择工作流阶段

工作流包可在 `metadata.execution_profiles` 中声明 `version: 1`、`profiles` 和可选的 `after`。每个 profile 包含 `description` 和上述 `execution_contract`。外层 `after` 声明跨阶段依赖，仅当两端角色都启用时才生效；运行时会合并、去重并检查循环依赖。不依赖具体题目、工作流名称或固定角色 ID。

内置 `science-research-team` 提供以下正式配置：

| Profile | 必需贡献 | 分组前置审核 |
| --- | --- | --- |
| `knowledge` | 文献检索、证据提取 | 否 |
| `data` | 工程分析、独立结果评估 | 否 |
| `comparative-data` | 证据检查、工程分析、独立结果评估 | 是 |
| `report` | 报告撰写 | 否 |

主 Agent 根据用户请求，在首次 `task` 调用中一并传入 `workflow: {skillId: "science-research-team", profiles: ["knowledge", "comparative-data", "report"]}`。这是比较性文献分析报告的示例，不是默认组合。普通计算、转换和画图不应升级为团队任务；团队内普通计算选 `data`，只有比较研究估计值的科学可比性需要审查时才选 `comparative-data`。使用自带数据时，后者先检查证据，不要求补做检索。初始并行派发应携带相同声明，不增加独立的规划模型调用。

目录或会话白名单可用性不会启用任何阶段；本次请求通过 `/` 附加或 Skill Library 引入配置了 profiles 的工作流时，必须先声明所需阶段。模型按用户要求采用工作流时也可直接声明。声明通过角色可用性检查并保存到 `SessionRun.workflowSelection` 后才允许派发。阶段在本次请求内固定，重复相同声明幂等，删减或替换会拒绝；服务端续跑链继承所选阶段和工作流包 hash，新用户请求重新选择。可与专用扩展的静态契约合并，例如扩展只追加报告之后的交付审核，无需复制内置科研流程。

结构化输出格式失败时，原生子任务可在原任务内复用历史进行最多两次修复。每次禁用工具、限制为一轮且最多 60 秒，同时遵守原任务剩余轮数和时间；不会重新读取证据，也不会延长原任务预算。修复调用自身失败时保留原始校验失败，不把整个任务误记成耗尽一轮预算。前置审核的格式修复不能改变已有 verdict/checks，也不能把缺少明确原始批准或绑定不同方案的输出改成 ACCEPT；科学结论变更需要新的独立审核。外部专家运行时不自动进入该修复。

## 14. 由宿主执行的工作流阶段

宿主仅根据任务记录推导工作流位置（`workflow-state.ts`）：当前阶段、已完成的贡献、正在运行的任务、仍允许执行的步骤，以及无法继续的原因。位置不落盘，每次都从各派发守卫读取的同一批记录重新推导。

执行与交付是两个独立的事实。任务结束时，宿主评估它实际交付了什么，并把评估结果保存在任务记录上（`Subagent.delivery`）：

| 激活合同中的角色 | 评估方式 | 就绪条件 |
| --- | --- | --- |
| `builtin-literature-searcher`、`builtin-evidence-extractor` | 宿主拥有的交付结果：覆盖结论、已交付文件和缺失输出 | 声明的每个文件都存在于工作区快照中，且没有缺失的被要求文件；或在被要求的文件都不缺失时，角色报告 INSUFFICIENT |
| `builtin-code-engineer`，带 `analysis_preflight` 的实现 | 封存包 | manifest 已封存，并列出代码、数据、结果、摘要和验证记录，且都是已存在的文件 |
| `builtin-code-engineer`、`builtin-report-writer`（其他工作流） | 结构检查 | 交付了 Artifact 或输出文件 |
| 自定义角色 | 不评估 | 任务正常结束 |

只有交付就绪的已完成任务才计为贡献。交付契约出现之前写入的记录仍然有效。

不需要决策的阶段由宿主执行（`workflow-controller.ts`），不再要求主 Agent 重新发起：独立的方案审核、审核要求修改时的方案修订、封存实现的完整评估，以及评估要求的修复。一次连续执行最多 8 步、3 轮修复，并受已有的 3 个方案上限约束；宿主执行的阶段失败两次后会报告出来，而不再尝试。其他工作流任务运行期间不会启动新阶段。

主 Agent 仍然负责撰写首个分组方案、首次实现和报告的目标，并派发需要判断的自定义角色。对这些调用，阶段输入由宿主掌握：证据、方案、审核和实现包的引用都由宿主提供，因此使用 `task` 时主 Agent 只传 `description`、`prompt` 和 `brief`，使用 `delegate_specialist` 时只传 `objective` 和 `deliverables`，都不传 `inputSources` 和任务 ID。主 Agent 调用本应由宿主执行的阶段时，该调用按宿主阶段的输入执行。

激活工作流中的每个委派结果都带有 `workflow` 对象：当前阶段、宿主已执行的阶段、下一步允许的动作及其调用说明，以及阻塞项。完成检查先把到期的阶段执行完，再向主 Agent 返回反馈。

交付不完整时续跑一次：宿主在同一任务已保存的上下文上继续，最多 20 轮，只要求补写缺失的文件。第二次仍不完整时报告为阻塞项，不再续跑。以 `failed` 或 `timed_out` 结束的任务按同样的方式评估，依据是它的工作区保留下来的内容。其自身上下文已保存时，按同样方式续跑一次，并告知它上次为何中止；上下文未保存时续跑等于重新开始，因此该角色改为重新派发。已取消的任务不会续跑。INSUFFICIENT 描述的是证据，而不是工作进度：它不能代替被要求却没有写出的文件；并且只有当它是该角色最近一次交付时才会被报告。

被拒绝的委派调用会连同仍可派发的阶段一起返回给主 Agent；没有可派发的阶段时，返回的提示是停止并向用户报告阻塞项。

控制器只接纳当前允许执行的阶段。报告作者交付后，若指定审核专家只允许调用 `deliverable_check`，宿主直接通过原有 MCP 权限和执行接口传入唯一确定的报告版本全文。审核任务记录工具回执，模型轮次为零。只有结构化的缺失章节清单才会触发修订，工具调用异常不会要求作者重写。审核记录绑定作者任务、产物、版本及内容哈希。版本变化后原审核失效。章节缺失时允许作者定向修订一次，并重新审核。

可选的 `execution_contract.outputs` 按专家 ID 配置相对文件路径和格式说明。文件名可包含 `{round}` 表示轮次。宿主核对交付清单，使用专家原有产物声明接口补齐发布，并分别记录内部快照和发布状态。可选的 `budget_ms` 约束原请求和续跑的总耗时。配置合并时采用最短预算。宿主根据剩余角色分摊时间，提前提醒专家交付。

## 15. 委派范围与轮次预算内的交付

在激活的工作流中，每个专家都会收到用户的原始请求。它由宿主提供，与主 Agent 撰写的任务文本分开传递（`delegation-scope.ts`）。原始请求是科学目标和用户约束的来源，主 Agent 的任务是对其中一部分的委派。既不是原始请求要求的、也不是专家自身角色要求的数量、范围或方法，不构成验收条件。每个必需的内置角色还会收到宿主声明的职责范围：它自身负责什么，以及哪些工作属于其他必需角色。该范围优先于任务文本，因此要求某角色承担其他角色工作的委派不会被执行；只有其他必需角色负责的工作才会被点名，自定义角色保留其自身定义给出的边界。

对于保留主 Agent 指令的阶段，如果在指令文本（`task` 的 `prompt` 或 `brief`，`delegate_specialist` 的 `objective` 或 `deliverables`）中写明了用户原始请求没有提出的证据数量下限或目标，这次派发会被拒绝，例如 “at least 12 papers”“no fewer than 10 studies”“target 18–30 papers” 或 “至少 12 篇文献”。用户请求中出现过的同一数量可以由主 Agent 原样传递。描述性的数量、上限、年份范围，以及列数、页大小、并发数等其他对象的数量不受影响。拒绝信息会指出是哪一句以及如何改正，联合检索任务以及已配置输出的联合证据提取任务由宿主根据原始问题和交付清单构建，替换主 Agent 的操作指令。原始问题最多保留 20,000 个字符，超长时保留首尾。宿主自己执行的阶段不做这项检查，因为那时运行的并不是主 Agent 的文本。

检索、提取和实现任务分阶段把轮次预算用于交付（`research-progress.ts`）。每条提示只发送一次，在本次执行已用的模型轮次达到下列比例时触发：

| 已用比例 | 提示 |
| --- | --- |
| 50% | 检查工作区中已保存的内容，核对一项就把结果写入被要求的输出文件 |
| 70% | 用已有结果写出被要求的输出文件，此后只针对能说明的具体缺口补充 |
| 85% | 不再开始新的检索或分析，核对每个被要求的输出文件是否存在 |
| 95% | 给出最终结果：交付了什么、缺少什么、哪些问题仍未解决 |

这些提示不限制工具，也不改变轮次上限；专家发布产物之后不再发送。交付续跑使用同样的步骤，预算为它自己的 20 轮。这些比例是初始值，之后根据真实运行校准。

## 16. 专业委派

`delegate_specialist` 让主 Agent 只说明专家需要完成什么，由专家决定如何完成。两个入口启动的是同一种子 AgentRun，走同一条派发路径：准入、权限、输入绑定、版本核验、预算、交付评估、停止与恢复都由宿主负责，不因入口不同而变化。

| 参数 | 含义 |
| --- | --- |
| `specialistId`（必填） | 本会话中已启用的专家。参数说明中列出各专家的技能、连接器和工具上限 |
| `objective`（必填） | 专家需要回答或产出什么，用户明确提出的要求按原话写入 |
| `deliverables` | 专家必须交付的文件，使用带扩展名、不含空格的相对路径，每个路径最多 200 个字符。宿主检查已提交快照中的文件是否非空，单独返回交付状态、已交付路径和缺失路径。配置了输出契约的角色使用契约中的清单 |
| `inputPaths`、`inputSources` | 父工作区文件和已完成任务的文件，与 `task` 相同。`inputPaths` 中列出的父文件是必需输入：文件缺失时，交接在专家启动前即被拒绝 |
| `workflow` | 工作流阶段声明，与 `task` 相同 |

该工具不提供自由文本 prompt、Brief、预算、工具清单或分析阶段参数。宿主根据调用生成 Brief：`objective` 作为任务指令，`deliverables` 作为输出要求，另有两条固定要求，请专家在自身角色内选择方法并如实报告缺口。轮次预算、时长预算、工具范围和工具上限使用专家与会话的默认值。普通委派和工作流委派都会收到宿主提供的用户原始请求。长请求保留首尾并标明省略长度。工作流必需角色还会收到适用的职责范围（第 15 节）。

只有存在可委派的专家时才提供该工具：至少列出一个已启用的专家，且没有工具白名单排除它。此时 `task` 不再选择专家；对带有 `specialistId` 的 `task` 调用，会返回改用 `delegate_specialist` 的说明，因此无法通过接受主 Agent 指令的入口调用专家。工具策略未开放 `delegate_specialist` 时，`task` 只能选择已启用的专家。没有可用专家时，`task` 隐藏 `specialistId` 并拒绝显式选择。宿主内部的派发、工作流续跑和已存储的任务记录使用同一份内部表示，与入口无关。子 Agent 内两个入口都不可用。

在激活的工作流中，需要主 Agent 派发的阶段，其调用说明会指明本次运行提供的入口。使用 `delegate_specialist` 时只要求给出目标和交付物：方案阶段与实现阶段由宿主根据工作流位置选定，方案和审核引用由宿主绑定。

## 17. 完成条件、必要修复与可选改进

每个内置研究专家的指令都区分三类判断，其 Skill 在“Completion and repair scope”一节中重复同样的规则：

- **完成条件**：达到即交付。检索在用户要求的证据已由可追溯来源覆盖，或缺口已写明时完成；提取在要求的观测值都带有来源定位时完成；实现在代码可运行，且交付的输入、结果和摘要来自同一次运行时完成；评估在已对给定版本检查方法、统计和可复现性时完成；报告撰写在报告使用已接受的分析版本，且数字和引用已核对时完成。
- **必要修复**：影响用户要求、科学正确性或可复现性的缺陷，例如无法追溯的来源、没有来源定位的数值、与结果不一致的摘要、与来源不一致的数字。
- **可选改进**：其余事项，记录为局限或建议，不变成新的工作，例如更多数据库或查询变体、额外字段、额外图表、敏感性分析、排版或重构。评估专家把可选扩展单独列出，它们本身不构成要求修订的理由。

主 Agent 遵循同一条规则：专家交付即结束其阶段，只有在必要时才要求同一专家继续修复。该规则不改变宿主的强制项：阶段准入、版本绑定、交付评估、确定性章节检查、独立评估以及轮次和时间预算都保持不变；证据不足时如实说明局限，而不是补造。
