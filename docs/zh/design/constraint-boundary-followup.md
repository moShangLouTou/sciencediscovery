# 约束边界改动撤出与后续问题

状态：约束改动仍从 `perf/jiuwenswarm-tool-discovery` 撤出。本分支已修复下述入口注册及错误传递回归，并补充定向测试；未恢复合入，也未重跑研究实验。撤出用于恢复工具发现实验的对照条件，不代表放弃执行、引用和交付约束。

## 保留位置与撤出范围

- 独立分支：`fix/constraint-execution-boundaries`，提交 `5ee3b637d75c30d527cab4cbb0059c3ec6a91574`。
- 原合并：`e4079d21`，第一父提交为 `869aaafc`。
- 撤出方式：新增提交反向撤销上述合并相对第一父提交的改动，保留提交历史。
- 保留后续 `06be038a` 的验证码失败反馈和隐藏工具恢复提示。
- 撤出后的产品代码树已核对为 `869aaafc` 加 `06be038a` 的完整改动；本记录为另外增加的文档。

## 2026-12-05 发现的确定回归

### 引用校验路由未在实际启动时注册

`5ee3b637` 在 `services/memory-graph/src/sciencediscovery_memory_graph/server.py` 的 `if __name__ == "__main__": main()` 之后新增 `/query/validate-citations` 路由。

启动器通过 `python -m sciencediscovery_memory_graph.server` 启动服务。`main()` 中 `uvicorn.run(app, ...)` 阻塞，因此实际服务器运行期间不会执行后面的路由定义。不是安装了另一份旧源码，也不是提高超时或重试能解决的问题。

已核对的证据：

- 现场进程加载当前工作树，但 OpenAPI 缺少该接口。
- 后端日志重复出现 `POST /query/validate-citations HTTP/1.1 404 Not Found`。
- 离线将 `uvicorn.run` 替换为路由捕获函数，再以 `runpy.run_module(..., run_name="__main__")` 执行：启动时只有 37 个路由，没有校验接口；模拟服务器返回后才注册第 38 个路由。该复现没有启动监听端口或访问数据库。

已修复：入口调用移到所有路由定义之后。新增测试以 `runpy.run_module(..., run_name="__main__", alter_sys=True)` 执行入口，在被替换的 `uvicorn.run` 中检查 OpenAPI 校验接口及认证依赖。未监听端口、运行 lifespan 或连接数据库。原测试仅 import 模块，确实无法发现入口顺序错误。

### 校验服务错误退化为不透明的工具错误

错误链为：

`declare_artifact → validateCitations → HTTP 404 → 抛出普通对象 → String(error) → [object Object]`

`MemoryGraphClient.postJsonWithBody` 抛出 `{status, code, message}` 对象；发布工具只针对 `ArtifactPublicationError` 保留结构化信息，其他错误在 ToolRegistry 中被转换成字符串。模型收到 `TOOL_EXECUTION_FAILED` 和 `[object Object]`，无法判断需要修复服务，转而重复改文件、参数或尝试发布探针文件。

已修复：底层请求抛出真正的 Error，引用客户端将基础设施故障转换为 `CitationValidationError`；原 declare_evidence/declare_claim 的 JSON 错误契约保持不变。发布边界输出 `ARTIFACT_CITATION_VALIDATION_UNAVAILABLE`，携带 HTTP 状态（如有）、原业务错误码、服务恢复提示，标记 `retryable: false` / `recovery: restore_service`。

该错误要求停止当前 run 的发布尝试，保留报告与待登记引用，由操作者恢复配套 API/sidecar 及认证接口后新开 run。同一发布作用域一旦发生服务故障会保留阻断，换路径或批量发布探针不会重复请求故障服务；该策略不是全局封禁。文稿缺引用及真实图节点/边未登记仍是可修正文稿/登记的 `retryable: true` 错误，修正后可在当前 run 重试。全部路径继续 fail-closed，没有跳过引用校验。

## 实验中的其他问题与变化

实验记录：本地 `.tmp/r/agent-nightly-only-v6/discovery`，标注版本 `06be038a`，三题各五次，单次上限 600 秒。对照 v5 为 `869aaafc`，每题一次。

- 15 次均超时。13 次已出现上述不透明发布错误；另两次主要消耗在检索，到临近超时才尝试发布，被引用段落检查拒绝，不能将全部超时都归因于 404。
- 15 个目标 Markdown 均已写出，但没有成功登记目标产物；成功登记的三个对象是排障时的 probe/test 文件，不能算作完成交付。
- 全批记录 40 次 `RATE_LIMITED`、12 次 `UNAUTHORIZED`、10 次 `TIMEOUT`；78 次 `TOOL_EXECUTION_FAILED` 包含其他工具错误，不能全部当作同一发布故障。
- 同一约束提交为运行安装 constraintPolicy，在 governed 模式隐藏 SDK 原生 Web/TODO 工具，转向平台 `web_search/web_fetch/update_plan`。两侧仍是 JiuwenSwarm executor，不能误判为切换到 Native executor。
- 因此 v6 从 SDK 的 `free_search/fetch_webpage` 转向 Brave/Jina 平台路径，遭遇 HTTP 429/403 等外部服务问题。v5 到 v6 不只包含最后两项反馈修复，不能直接用它们的耗时、token 或成功率评价延迟发现。
- 失败后改变参数仍可能反复调用发布，已有提醒没有让模型及时报告基础设施阻塞。恢复策略需区分可修正文稿的引用错误和无法通过修改文稿恢复的服务错误。

## 执行约束与工具路径解耦（当前实现）

工具路径选择是独立边界：约束可以覆盖不全，但不得因未接齐而拒绝、隐藏或替换已选路径。未验证的 SDK 工具保持 SDK 自身契约。约束检查不再覆盖 Web/TODO 的路由配置。executor 仍为 JiuwenSwarm，`constraintMode` 只记录是否强制约束，`effectiveTools` 记录实际路径。

| 能力 | 独立选择 | 约束接入 |
|---|---|---|
| Web | `SCIENCE_AGENT_JIUWENSWARM_WEB=jiuwenswarm/platform`；未指定时跟随 TOOLS：jiuwenswarm 用 SDK，ours 用平台 | SDK 参数离开模型 gateway、交给 SDK 执行前，执行相同出境检查、普通 connector/host 授权及 public URL 检查；工具成功结果先等待来源登记，再更新共享必需操作状态。敏感出境不受 Always Allow 绕过，strict 模式同样有效。 |
| 计划 | `SCIENCE_AGENT_JIUWENSWARM_PLANNING=todo/update_plan`，默认 todo | SDK TODO 变更前检查任务/子代理交付义务，实际快照通过共享 PlanStore 和完成门持久化；随后同步计划收尾状态。失败不再静默忽略。 |
| 委派 | 按既有 `SUBAGENTS` 配置选择 `task` 或 SDK 原生路径 | 原生子代理的子运行策略和交付身份尚未接齐，但继续使用已选 SDK 路径；此时不套用缺少子运行归属信息的 SDK 约束钩子。平台 task 保留既有检查。 |

SDK 授权/登记端口缺失、未验证的 TODO 参数/动作和混合批次保留 SDK 原有执行方式，作为约束覆盖缺口，不强制换工具或串行执行。已覆盖调用的真实拒绝、持久化失败及结果缺失仍会反馈错误；计划清空/取消不撤销已登记任务义务。轨迹记录 SDK 约束适配是否可用及原生委派/其他工具的覆盖缺口。

工具白名单及 Session Web 开关继续生效；选择 SDK Web 不会启用原本禁用的 Web。SDK 工具实际执行仍使用 SDK 提供商，不通过调用平台搜索来伪装 SDK 路径。平台路径也保持原提供商配置。本地测试使用模拟 SDK/提供商，不证明当前外部服务线上可用性。

## 本轮解耦的定向验证

- agent 路由与 gateway/事件边界：16 项通过，覆盖 Web×计划的四种独立组合、原 SDK 兼容路径、授权先于 SDK 执行、拒绝授权无执行、TODO 快照/持久化错误、原生委派明确拒绝及环境变量校验。
- 策略、SDK 适配、共享 runner、真实权限存储：47 项通过，覆盖必需操作、最终计划门、子代理交付义务、未知执行及 SDK 出境授权等。
- API 与测试类型检查通过。日志位于 `.tmp/r/routes-*.log`。没有启动产品服务、调用真实模型/提供商或执行完整测试层。
- 原生子代理等价边界仍未实现；遵从原有路径选择，明确记录覆盖缺口。新增定向回归 19 项 agent 测试、10 项 SDK 适配测试通过，API 和测试类型检查通过（`.tmp/r/routing-preserve-*.log`）。验证约束开关前后默认/平台/SDK/委派配置的工具路径相同，以及未验证工具不被通用钩子拦截。

## 前轮路由/错误修复的定向验证

- 模块入口、真实本地图边/版本、图不可用：5 项通过。命令为 `.tmp/r/followup-python/bin/python -m pytest services/memory-graph/tests/test_citation_validation.py -q`（测试临时目录和缓存均指向 `.tmp/r/`）。
- 发布、注册表结构化错误、引用契约：26 项通过，涵盖 404、503、网络失败、矛盾响应、非法 JSON、单文件与批量错误、停止探针、引用保留及修正后成功保存版本/引用。
- 引用客户端及原 declare 错误契约：13 项通过，定向筛选 `packages/memory/src/memory-graph.test.ts`。
- governed 实际工具路由/轨迹及平台提供商故障：4 项通过；原 SDK Web/TODO 路由及禁用 Web 的兼容回归另 4 项通过，均定向筛选 SDK agent 与 WebBroker 测试。
- API typecheck 及 `tsconfig.tests.json` 类型检查通过；相关包构建通过。Node 测试使用 `node --import tsx --test`，详细命令/输出保存在本工作区 `.tmp/r/followup-*.log`。

仅做定向测试；未启动实际服务、调用真实提供商/模型、重跑三题或完整测试层。本次结果不等于整个约束提交的产品集成验收。

## 再次合入前的验证

1. 入口及错误传递的定向验证已完成；允许启动服务时，再按真实部署检查认证校验接口。
2. 本次定向测试已覆盖报告成功发布、缺引用拒绝、服务不可用拒绝及版本/引用保存；实际运行栈上的验收仍待授权。
3. governed 路径选择及故障回归已明确；实际所选提供商的线上可用性仍需单独验证。
4. 独立跑三题，检查研究内容、来源、最终产物以及失败恢复，不能仅检查文件已写出。
5. 比较时记录实际工具路径和约束模式，并匹配重复次数；不得把仅针对反馈修复的测试结果视作整个约束提交的集成验收。

再次合入需要新的显式提交操作：Git 已记录本次撤销合并，只重复合并原分支不会自动重新引入已撤销的祖先改动。届时应审查新增修复，再明确恢复相应改动。
