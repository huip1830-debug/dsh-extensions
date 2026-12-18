# full 档结构性降本：整波收集与执行角色工具面

> 日期：2026-12-18
> 状态：设计已获用户确认，待书面 spec 审阅；尚未进入实现。
> 基线：dispatch-protocol `0.28.0`；实测宿主 DSH `0.3.0-rc.4`。
> 范围裁决：本次只优化 `full`；`balanced` 中间档是后续独立项目。两个机制分阶段交付，分别测试、验收与回滚。

## 1. 问题与证据

用户反馈：开启派发纪律后，一个功能的墙钟时间与 token 消耗明显高于不使用纪律。目标不是继续压缩提示词，而是通过插件结构降低成本，同时不牺牲 `full` 的质量保障。

样本 `session-02ece934-13d4-4e71-9239-27cabe937610` 的主会话与 17 个子会话完整日志显示：

| 指标 | 实测 |
|---|---:|
| 主控有效模型步进 | 217 |
| 主控工具调用 | 261 |
| 主控 `wait_agent` 调用 | 94 |
| 全部有效模型步进 | 约 945，不含失败重试 |
| 全部工具调用 | 约 1429 |
| 全部 `totalTokens` | 约 1.55 亿 |
| 其中缓存读取 | 约 1.49 亿 |
| 未缓存输入 / 输出 | 约 545 万 / 126 万 |
| 主控三个回合起止时间合计 | 约 200 分钟 |

这些数字用于定位结构成本，不把 `totalTokens` 直接等同于账单：缓存读取、未缓存输入、输出及不同路由的价格不同。

### 1.1 根因 A：等待被实现为重复模型步

94 个包含 `wait_agent` 的主控步进合计约 1779 万 `totalTokens`，其中约 1768 万为缓存读取。等待结果或新消息返回后，主控重新进入模型，历史与工具定义再次进入请求。

现有规则与宿主委派 guidance 都已要求“只剩等待时结束回合”，但样本仍出现 94 次等待。继续增加提醒不是可靠修复；需要提供整波收集工具，并让旧等待工具退出 `full` 根代理的工具面。

### 1.2 根因 B：角色工具面与任务不匹配

样本首份 `request/header` 的工具面实测：

| 角色 | 工具数 | 工具 schema JSON 大小 | 明显无关工具 |
|---|---:|---:|---|
| 主控 / 普通 `standard` 子代理 | 37 | 约 41.5 KB | 执行子代理仍携带目标、定时任务、工作流、插件管理、CUA 等 |
| `dispatch-readonly` | 8 | 约 10.5 KB | `cua_run_code`、`subagent_readonly`、`subagent_spike` |
| `dispatch-spike` | 10 | 约 16.3 KB | `cua_run_code`、嵌套委派工具 |

完全相同的 read / grep / glob / pwsh 调用在样本中很少，不能把“重复读取”当成主因。子代理的大量读取、修改、测试与评审多数是真实工作；本设计不硬砍这些动作。

### 1.3 与既有成本设计的关系

`2026-10-27-dispatch-cost-redesign.md` 已通过规则调整处理评审重跑、微批启动与长输出问题。本设计处理其后仍存在的两个结构缺口：主控等待仍消耗模型步，执行角色仍继承过宽工具面。既有权责、契约、评审与集成语义不变。

### 1.4 实测宿主的契约锚点

| 事实 | DSH `0.3.0-rc.4` 安装内位置 |
|---|---|
| Agent 级 deny 可限制继承工具并返回 disposer | `dsh-tools/src/index.ts:263-295` |
| 当前步骤先 capture 工具，再运行 pre-step；变化从后续步骤生效 | `dsh-agent-loop/src/agent.ts:286-311` |
| `waitForTreeWork(root)` 的公开入口 | `dsh-subagent/src/index.ts:361-369` |
| 树工作 join、idle parked input 与新发布子代理复查 | `dsh-subagent/src/manager.ts:267-303` |
| parent completion notice 的内容与唤醒语义 | `dsh-subagent/README.md:201-213` |
| 委派工具的官方 `defaultModel` 与显式路由规则 | `dsh-tool-subagent/README.md:77-81` |

这些锚点用于确认扩展点存在，不据此假设所有 `>=0.3.0-rc.1` 宿主都有相同方法；运行期能力检测与降级仍是必备路径。

## 2. 目标与非目标

### 2.1 目标

1. 多个必要子代理仍完整执行，但主控按“波次”恢复，不再逐次等待通知。
2. 普通编码批使用与任务匹配的精简工具面；特殊能力任务保留 `standard` 通道。
3. 独立评审、窄验证、集成验收、写入约束与提交权不被跳过。
4. 两个机制可以独立证明收益、独立回滚；`auto` / `off` / `shadow` 行为不变。

### 2.2 非目标

- 不新增或实现 `balanced`，不改 `auto` 默认档及升级工具语义。
- 不压缩既有规则正文，不设子代理硬步数上限，不提高 compaction 激进程度。
- 不减少必要的执行批、勘察、独立评审、测试或集成验证。
- 不强制 `agent/pre-step` 拒绝回合，不取消正常长回合，不吞并或改写完成通知。
- 不接管官方子代理创建、模型路由、白名单与 preset 恢复语义。
- 不缓存或禁止代码变化后的集成复跑，不自动执行用户项目的集成命令。

## 3. 分阶段交付

| 阶段 | 目标版本 | 唯一行为主题 | 回滚开关 |
|---|---|---|---|
| A | `0.29.0` | 整波收集 `dispatch_collect` + `full` 根代理隐藏 `wait_agent` | `waveWait.enabled: false` |
| B | `0.30.0` | `dispatch-executor` / `subagent_exec` + 三类 dispatch 角色工具面收紧 | `executor.enabled: false` |

阶段 A 完成离线回归、stock 冒烟、真机波次验收后再进入阶段 B。两个阶段不合并提交，不用一次综合实测代替各自的归因验收。

## 4. 阶段 A：整波收集

### 4.1 模型侧流程

1. 主控在同一助手消息中发出互相独立的委派。
2. 主控继续处理不依赖这些结果的现有工作。
3. 只剩本波结果要等时，调用一次 `dispatch_collect`。
4. 工具等待期间不调用模型；全部工作收尾后，宿主既有完成通知随工具结果之后的下一步一次性进入历史。
5. 若用户或子代理发来真实消息，工具提前返回；主控先处理消息，再决定是否继续收集。
6. 主控也可以选择直接结束回合；宿主完成通知仍会唤醒它。`dispatch_collect` 是降本通道，不是结果送达的唯一机制。

`dispatch_collect` 只等待当前子代理树的工作，不接收任务描述、不创建子代理、不执行集成命令。

### 4.2 工具契约

名称：`dispatch_collect`。

参数：

```json
{
  "type": "object",
  "properties": {
    "timeout_ms": {
      "type": "integer",
      "minimum": 10000,
      "maximum": 3600000,
      "description": "Optional wait budget in milliseconds; defaults to 900000. Timeout never cancels children."
    }
  },
  "required": [],
  "additionalProperties": false
}
```

默认 15 分钟与既有子代理墙钟预算一致。超时是一次停滞检查点，不是自动续等循环。

结构化返回值：

```json
{
  "status": "settled | message | timeout | idle"
}
```

| 状态 | 含义 | 模型侧提示 |
|---|---|---|
| `settled` | 调用期间的树工作已全部收尾 | 统一读取完成通知并验收 |
| `message` | 用户或子代理消息先到 | 先处理消息，不要立即盲目续等 |
| `timeout` | 达到等待预算，子代理未取消 | 检查一次状态或处理停滞 |
| `idle` | 调用时没有进行中的树工作 | 读取已有结果或继续现有工作，不重复收集 |

工具结果不携带子代理最终正文，避免与宿主完成通知重复。完成通知继续由 `@deepseek-ai/dsh-subagent` 的 parent delivery 负责。

### 4.3 宿主实现面

- 通过可选 `ctx.subagents` 获取宿主能力；根代理由 `ctx.subagents.rootOf(agent)` 校验。
- 调用公开的 `ctx.subagents.waitForTreeWork(root)` 等待当前树工作。该 API 在实测宿主中的契约为：进行中的工作会被 join，只有 parked input 的 idle 成员不阻塞。
- 通过 `agent.ctx.on('agent/inbox/inserted', …)` 监听当前根代理的消息。`source.kind === 'user'` 或 `'agent-message'` 触发 `message`；`subagent-settled` 不触发提前返回。
- 监听安装后立即检查 `agent.inbox.nextStep` 与 `nextTurn` 中是否已有上述消息，再进入等待；监听器先于检查安装，关闭“消息先到、监听后装”的竞态。该检查只读，不 claim、不 remove。
- `waitForTreeWork()` 没有 cancellation 参数：用 `exec.signal` 参与 race，取消时在 `finally` 清理插件监听器与计时器并抛出取消原因。宿主内部只读 wait Promise 可自然 settle，必须挂拒绝消化，且不得再产生模型消息或副作用。
- 所有路径都移除 inbox 监听与计时器；等待失败不取消子代理。
- 不使用私有 Activation 表，不从会话文件猜运行状态。

### 4.4 可见性与旧等待工具

使用 `AgentToolRegistry` 按 Agent 提供 `dispatch_collect`。仅当以下全部成立时可见：

1. `waveWait.enabled === true`；
2. Agent 是根代理；
3. 当前项目为 `full`；
4. 当前宿主具有 `subagents.rootOf` 与 `waitForTreeWork`。

仅当 `dispatch_collect` 已对该 Agent 生效，且 `agent.ctx.tools.restrict` 可用时，才安装：

```js
agent.ctx.tools.restrict({ deny: ['wait_agent'] })
```

如果收集工具或工具限制不可用，保留旧 `wait_agent`，记录一次诊断，不进入“两个等待通道都没有”的状态。

刷新时机与现有升级工具一致：插件加载时枚举历史 Agent、`agent/created`、`agent/pre-step`、`/dispatch` 写档成功。限制与可见集合按 Agent 幂等缓存；模式不变时不重复安装或移除工具。

- `full → auto/off/shadow`：移除 deny 并隐藏 `dispatch_collect`。
- 子代理：永远不提供 `dispatch_collect`，也不因本机制隐藏自己的工具。
- 当前已经 capture 的 `ToolStep` 不追改；变化从下一步生效。
- 插件卸载：恢复所有由本机制修改的工具面。

### 4.5 纪律文本

只修改 `DEFAULT_RULES` 与 `BUSINESS_RULES` 的既有“验收与等待”条款：

- 同一波独立委派一起发出；
- 只剩等待时调用一次 `dispatch_collect`；
- 工具不可用时直接结束回合等完成事件；
- 正常生效时 `full` 根代理的工具表没有 `wait_agent`；即使降级恢复了旧工具，也不得用它或 shell sleep 连续轮询。

`AUTO_TEXT` 不变。自定义 `rules` 不被覆写；工具 description 自身必须足以表达使用时机，不能依赖默认规则才可用。

## 5. 阶段 B：精简执行角色

### 5.1 新 preset 与委派工具

新增：

- preset id：`dispatch-executor`；
- 委派工具：`subagent_exec`；
- provider：`spawn`；
- `agentPreset: 'dispatch-executor'`；
- `modelSelection: true`，沿用官方 `defaultModel` 与显式路由选择；
- `modelDiscovery: false`，复用现有 `subagent` 的模型发现入口；
- 不配置仓库级 `agentOptions`，不钉本机 provider / model / effort。

`subagent_exec` 只给 `executor.enabled === true` 的 `full` 根代理；其它 Agent 隐藏。它加入 `writePolicy.delegationTools` 的默认值，计入既有 `delegations`，但不计入 `collectCalls`。

普通编码、文档、窄验证与失败修复批默认走 `subagent_exec`。需要 CUA、Office 工作区依赖、Web、插件管理或其它特殊能力的批次，派发方显式使用原 `subagent` + `standard`；该回退不是违规，也不减少评审义务。

### 5.2 executor 工具边界

preset 使用 stock 自带插件组合，保留：

| 能力 | 工具 |
|---|---|
| 文件与检索 | `read`、`write`、`edit`、`read_image`、`glob`、`grep` |
| 多 hunk 修改 | `apply_patch` |
| 跨平台 shell | 当前平台可用的 `pwsh` 或 `bash` |
| 后台命令 | `job_list`、`job_output`、`job_kill` |
| 项目与技能约定 | `skill` 及既有 instructions / skill 服务 |
| 决策上报 | `send_message`；完成正文仍走自动 parent delivery |
| 历史治理 | 既有 `compaction-basic` 与 tool-result pruning |

执行角色不提供：

`cua_run_code`、目标与定时任务工具、插件管理、`workflow`、所有嵌套委派工具、`dispatch_collect`、`wait_agent`、`list_agents`、`ask_user_question`、`web_search`、`web_fetch`、`present`、`load_workspace_dependencies`、`cordis_inspect`。

缺任一特殊能力时返回主控，不得让子代理自行扩大工具面。需要这些能力的任务从一开始就走 `standard`。

### 5.3 既有 readonly / spike 收紧

复用 `readChildPreset(agent)` 的结构判定，不读 label。仅在项目为 `full` 且 `executor.enabled` 时，对三类 dispatch 角色安装 Agent 级 deny：

| preset | 额外移除 |
|---|---|
| `dispatch-readonly` | `cua_run_code`、所有委派与 workflow 工具 |
| `dispatch-spike` | `cua_run_code`、所有委派与 workflow 工具 |
| `dispatch-executor` | §5.2 的非执行工具及宿主全局泄漏进来的同名工具 |

deny 接受尚未注册的名字，可覆盖后加载的宿主工具；但不承诺覆盖别的插件在同一 Agent scope 直接注册的同名定义。stock 冒烟必须检查实际 `request/header`，不能只检查 patch 文本。

`readonlySandbox` 不把 executor 加进只读 preset 列表：executor 是写角色，沙箱仍继承委派时的权限。文件白名单与写入纪律保持现有提示词口径，本阶段不新增第二套路径权限系统。

### 5.4 生命周期与降级

- preset 与 `subagent_exec` 通过本 bundle 的 `cordis.patch.yml` 新增 `insert` 行，id 唯一。
- 角色 deny 在 `agent/created`、恢复与 `agent/pre-step` 幂等刷新；离开 `full` 或 `executor.enabled:false` 时恢复旧工具面，最迟下一步生效。
- `subagent_exec` 不可见或 preset 加载失败时，原 `subagent` + `standard` 仍可用；记录诊断并继续会话。
- 缺少某个可选 deny 目标不是错误；缺少 executor 必需能力时该批停报，由主控改用 `standard`，不静默换路由。
- `executor.enabled:false` 恢复阶段 A 结束时的全部行为。

## 6. 观测与成本判定

`dispatch/runs/<session>.jsonl` 的既有回合行新增三个可选数值字段：

| 字段 | 计数口径 |
|---|---|
| `waitCalls` | 本回合根代理 `wait_agent` 工具调用数 |
| `collectCalls` | 本回合根代理 `dispatch_collect` 调用数 |
| `executorDelegations` | 本回合根代理 `subagent_exec` 调用数；同时计入既有 `delegations` |

旧观测行没有这些字段，分析时按“未记录”而不是证明为零。观测只用于验收，不回读、不提醒、不改变下一步动作。

决定日志只记录机制 applied / restored / unavailable 的一次性状态迁移，不记录每次等待内容。宿主 `request/header` 仍是实际工具名与 schema 大小的真相源；插件不自行估算账单。

阶段验收报告分别列出：主控步数、等待 / 收集次数、工具 schema 字节数、子代理真实工作是否完成、评审与集成是否保留。不用单次会话的总 token 降幅作为唯一通过条件。

## 7. 测试与真机验收

### 7.1 阶段 A 离线回归

1. 配置解析：`waveWait` 默认启用；非法 section / enabled 配置给出加载期可读错误；非法 `timeout_ms` 参数由工具 schema 拒绝。
2. 可见性：仅 full 根代理得到 `dispatch_collect`；auto/off/shadow 与子代理不可见。
3. 工具限制：收集工具可用时才隐藏 `wait_agent`；重复刷新不叠加；切档与卸载恢复。
4. 能力缺失：无 subagents、无 `waitForTreeWork` 或无 restrict 时保留旧行为。
5. 等待结果：工作收尾返回 settled；无工作返回 idle；超时返回 timeout 且不取消子代理。
6. 消息竞态：user / agent-message 提前返回；监听安装前已经 pending 的消息同样返回；subagent-settled 不提前返回；settle 与消息同时发生时输入仍留在 inbox。
7. 取消与异常：所有监听器和计时器清理；迟到的 wait rejection 不产生未处理拒绝。
8. 既有 checkpoint、写入守卫、路由和提示词测试全绿。

### 7.2 阶段 A stock / 真机

1. 临时 profile 安装本 bundle，使用 stock 路由，新会话进入 full。
2. 根代理工具表有 `dispatch_collect`、无 `wait_agent`；子代理工具面不因本机制改变。
3. 同时派两个只读任务：根代理零 `wait_agent`，一次正常收集后两份完成通知均送达。
4. 子代理发送决策消息时收集提前返回，主控能答复并继续；用户 steer 同样能提前返回。
5. 等待中取消只结束收集，不取消子代理；之后完成通知仍可送达。
6. 切回 auto 后 `wait_agent` 恢复、`dispatch_collect` 隐藏；切回 full 再生效。
7. 独立评审与集成验收仍按既有规则发生。

### 7.3 阶段 B 离线回归

1. patch 中 executor preset / tool 均为唯一 insert；package files 与 verify-install 覆盖新增运行面；没有新增 UI 文案时不制造 locale 键。
2. `subagent_exec` 的 provider / preset / modelSelection 契约正确；无本机路由默认值。
3. executor 必需能力存在，禁用能力不出现在实际工具表；平台 shell 在 Windows / Linux 各有一种可用。
4. readonly / spike 的 CUA 与委派工具消失，原 read / grep / glob 及 spike shell 保留。
5. 非 full、子代理与 `executor.enabled:false` 不暴露 `subagent_exec`；切档与卸载恢复。
6. 观测计数去重正确，`subagent_exec` 同时进入 `delegations` 与 `executorDelegations`。
7. 阶段 A 全部回归继续通过。

### 7.4 阶段 B stock / 真机

1. 用 `subagent_exec` 完成一次真实小文件修改与窄测试，最终正文自动回传。
2. 检查 executor `request/header`：所需工具齐全，无 §5.2 禁用工具；记录 schema 字节数并与样本 standard 的 41539 字节对照。
3. 检查官方 `defaultModel` 被采用；显式路由仍按官方授权规则处理。
4. 用原 `subagent` + `standard` 启动特殊能力批，确认回退通道未被禁用。
5. readonly / spike 各启动一次，实际工具表符合 §5.3。
6. gated 变更仍使用 `subagent_readonly` 终评，主控仍跑集成命令并留存退出码。

### 7.5 每阶段集成检查

```text
node plugins/dispatch-protocol/test.mjs
node plugins/dispatch-protocol/scripts/docs-check.mjs
node plugins/dispatch-protocol/scripts/check-anchors.mjs
node plugins/dispatch-protocol/scripts/verify-install.mjs --profile <临时profile>
```

发布顺序沿用仓库约定：提交推送 → 更新临时 profile → 完全退出并重启 DSH → 新会话验收 → 安装副本核验 → 台账记录。每阶段单独提交、单独升 minor、单独记录回滚结果。

## 8. 风险与明确取舍

| 风险 | 处理 |
|---|---|
| `waitForTreeWork` 等待整棵树而非指定名单 | 工具文档限定“当前波次全部收尾”；同根多个互不相关波次会一起等，结果正确但粒度较粗 |
| 子代理等待主控决策导致整波死等 | agent-message 立即提前返回；不吞原消息 |
| 宿主 wait 不可取消 | 取消只脱离插件等待并清理本地监听；宿主只读 Promise 自然 settle，不取消子代理 |
| 隐藏 wait 后模型直接结束回合 | 这是允许路径；完成通知可唤醒，验收证明无结果丢失 |
| executor 缺特殊工具 | 派发方选择 standard；子代理停报而不是扩大范围 |
| 工具限制被同 scope 注册绕过 | stock 实测 request/header；文档只承诺 inherited 工具面，不声称绝对安全边界 |
| 精简工具面影响 KV 前缀 | 每个角色工具集在会话内稳定；模式切换只影响后续步骤，接受一次切换成本 |
| 总 token 降幅不稳定 | 以空调用消除、每波收集和工具面实测为证据，不承诺固定百分比 |

## 9. 已否决方案

1. **只隐藏 `wait_agent`**：只能处理根因 A 的一部分，用户已明确否决为完整方案；本设计保留它作为整波收集的配套。
2. **用 `agent/pre-step` 强制 reject**：会把回合标成 blocked，claimed 输入处理复杂，且会打断仍有独立工作的主控。
3. **插件重新实现子代理启动与 caller delivery**：需要复刻 defaultModel、模型授权、preset、恢复与取消语义，风险大于收益。
4. **缓存集成结果或禁止所有复跑**：代码变化后的复跑是质量保障，不能当作空转删除。
5. **硬限制子代理步数或加强 compaction**：样本未证明真实工作无效，直接限制会牺牲 full 质量。
6. **本次同时实现 balanced**：会扩大判级、写入守卫、UI 与验收面，用户已明确延期。

## 10. 设计冻结结论

本次 frozen scope 是阶段 A 与阶段 B 两项 full-only 结构优化；默认 auto 不变，balanced 不在本版。质量保障的数量与责任不因优化减少。后续实现计划必须先拆出阶段 A 的失败测试与最小实现，阶段 A 验收完成后才能开始阶段 B。
