# full 档结构性降本：整波收集与执行角色工具面

> 日期：2026-12-18（2026-12-19 按用户指示「按照 dsh 最佳实践」修订）
> 状态：阶段 A（`0.29.0`）已完成离线回归、stock / 真机验收并闭合；阶段 B（`0.30.0`）已完成实现、官方 `tool-registry-native` 静态 allow 修订（2026-12-19 用户指示「按照 dsh 最佳实践」）、独立评审与最终 stock / 真机验收。最终代码提交 `1ec19bb`（后续仅本文档批）；离线 197/197、docs-check / check-anchors `fail=0`、独立 native 修订评审 PASS、安装核验 17 文件与 `executor-bundle` / `readonly-spike-roots` 全 PASS；核心 stock 111/111、强路由 45/45、回滚 / 静态档位 42/42；所有临时 Host 已停止。结果与边界见 §7.4 / §11，不承诺固定百分比。
> 基线：dispatch-protocol `0.28.0`；实测宿主 DSH `0.3.0-rc.4`。
> 范围裁决：本次只优化 `full` 的提示词 / 等待机制；`balanced` 中间档是后续独立项目。两个机制分阶段交付，分别测试、验收与回滚；阶段 B 的 2026-12-19 native allow 修订属于同一 `0.30.0` 行为主题，不另起版本。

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

样本中的只读 / spike 工具面是修订前状态；0.30.0 stock 复测确认 CUA 由宿主在各 Agent own scope 直接 include，Agent 级 `restrict` 无法过滤，最终修订为官方 `tool-registry-native.allow` 静态白名单（§5.3 / §11），不在本文预写修订后的 schema 数字或 stock 通过结论。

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
4. 两个机制分别证明收益、分别回滚：阶段 A 的 `waveWait.enabled` / 阶段 B 的 `executor.enabled` 独立；阶段 A 保留 `auto` / `off` / `shadow` 的等待行为不变。阶段 B 的三类 dispatch preset 使用静态官方 `tool-registry-native.allow`，readonly / spike 的窄工具面在 `auto` / `off` / `shadow` 与 `executor.enabled: false` 下同样生效，不回退 0.29 的 CUA / 委派面（完整恢复旧角色须退到 `0.29.0`）。

### 2.2 非目标

- 不新增或实现 `balanced`，不改 `auto` 默认档及升级工具语义。
- 不压缩既有规则正文，不设子代理硬步数上限，不提高 compaction 激进程度。
- 不减少必要的执行批、勘察、独立评审、测试或集成验证。
- 不强制 `agent/pre-step` 拒绝回合，不取消正常长回合，不吞并或改写完成通知。
- 不接管官方子代理创建、模型路由与 preset 恢复语义；不对工具注册表做私有 disposer 或 monkey-patch。三类 dispatch preset 的静态工具面按官方先例使用 `@deepseek-ai/dsh-tool-registry-native` 的 `config.allow` 白名单。
- 不缓存或禁止代码变化后的集成复跑，不自动执行用户项目的集成命令。

## 3. 分阶段交付

| 阶段 | 目标版本 | 唯一行为主题 | 回滚开关 |
|---|---|---|---|
| A | `0.29.0` | 整波收集 `dispatch_collect` + `full` 根代理隐藏 `wait_agent` | `waveWait.enabled: false` |
| B | `0.30.0` | `dispatch-executor` / `subagent_exec` + 三类 dispatch preset 官方 `tool-registry-native.allow` 静态白名单与动态角色 deny（inherited 防御） | `executor.enabled: false`（只隐藏 `subagent_exec`、撤动态角色 deny、保留 `waveWait`；不恢复 0.29 readonly / spike 的 CUA / 委派面；完整恢复旧角色须退 `0.29.0`） |

阶段 A 已按本协议完成离线回归、stock 冒烟与真机波次验收并闭合。阶段 B 首次集成与独立终评通过后，stock 实测发现 CUA own-scope 不受 `restrict` 过滤；2026-12-19 按用户指示修订为官方 native allow（§5.3 / §11），随后完成最终离线、独立评审与 stock / 真机验收（最终代码提交 `1ec19bb`，结果见 §7.4 / §11）。两类机制仍按原定开关独立回滚，阶段 B 的静态 native allow 语义与回滚边界不变。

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

三类 dispatch preset（readonly / spike / executor）均按 §5.3 在 preset 根层用官方 `tool-registry-native.allow` 固定工具面；`executor.enabled` 只控制 `subagent_exec` 的 root 可见性与动态角色 deny，不改变 readonly / spike 的静态白名单。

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

2026-12-19 修订：executor preset 的 `plugins:` 直接层首项声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），`config.allow` 精确为 `EXECUTOR_NATIVE_ALLOW = EXECUTOR_REQUIRED_TOOLS + bash + pwsh`（`lib/executor.mjs` 导出；`verify-install` 核验）。该官方静态 allow 过滤 own + inherited 的声明与执行，未列工具（含 CUA、嵌套委派、workflow、goal / schedule / todo / web / plugin-manager / ask-user / present / cordis_inspect 等）在 preset 根层即不可用，调用返回 `UNKNOWN_TOOL`。`bash` / `pwsh` 同时 allow 不代表同时提供，官方平台条件仍保证当前平台恰好一种 shell 可用。缺任一必需工具或宿主共享能力（如 `read_image`）时子代理停报 `NEEDS_CONTEXT`；切 `standard` 也未必恢复该宿主共享能力，不能假装环境缺失已被回退解决。

### 5.3 官方 native allow 与动态角色 deny（2026-12-19 修订）

**根因与决定**：0.30.0 stock 实测三类 dispatch preset 的 `request/header` 仍出现 `cua_run_code`。宿主 `dsh-cua` 在各 Agent own scope include 私有 PTC registry（`dsh-cua/src/tool-registration.ts:108-139`），而 `ToolsService` restrictions 只过滤 inherited（`dsh-tools/src/index.ts:305-319,347-360`），因此 Agent 级 role deny 对 own-scope CUA 无效。按用户 2026-12-19 指示「按照 dsh 最佳实践」，采用官方 Chat preset 先例（`dsh-web-app/presets/chat.patch.yml:23-26`）：三个 dispatch preset 的 `plugins:` 直接层首项各声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），用静态 `config.allow` 过滤 own + inherited 的声明与执行；不使用私有 disposer 或 monkey-patch。

| preset | 官方 native allow（静态冻结名单，`lib/executor.mjs` 导出） |
|---|---|
| `dispatch-readonly` | `READONLY_NATIVE_ALLOW`：`read`、`read_image`、`glob`、`grep` |
| `dispatch-spike` | `SPIKE_NATIVE_ALLOW`：`read`、`read_image`、`glob`、`grep`、`bash`、`pwsh` |
| `dispatch-executor` | `EXECUTOR_NATIVE_ALLOW`：`EXECUTOR_REQUIRED_TOOLS`（§5.2）+ `bash` + `pwsh` |

`bash` / `pwsh` 同时出现在 spike / executor 的 allow 列表不代表同时提供：官方 `disabled: !!js process.platform === 'win32'` / `disabled: !!js process.platform !== 'win32'` 平台条件仍保证当前平台恰好一种 shell 可用。

**影响**：CUA 与所有未列入 allow 的工具（委派 / workflow / 目标与定时任务 / 插件管理 / Web / ask-user / present / `cordis_inspect` 等）在 preset root 层消失，实际调用亦返回 `UNKNOWN_TOOL`。readonly / spike 的静态窄工具面是 preset 固有属性，在 `auto` / `off` / `shadow` 与 `executor.enabled: false` 下同样生效，不再恢复 0.29 的 CUA / 委派面。`executor.enabled: false` 只隐藏 `subagent_exec`、撤销动态角色 deny 并保留阶段 A `waveWait`；完整恢复 0.29 的三类角色工具面必须退回 `0.29.0` 版本。CUA 独立 prompt guidance 可能仍有残留，本机制判据是真机请求 header 与实际调用结果（`UNKNOWN_TOOL`），不宣称 prompt 零残留。

**动态角色 deny（保留为 inherited 防御，不作为 CUA own-scope 的依赖）**：复用 `readChildPreset(agent)` 的结构判定（`header.agentPreset` 优先、最新 `agent-preset/selected` 事件回退，不读 label）。仅在 `executor.enabled === true`、项目 `full`、`origin === 'subagent'` 且 preset 命中时安装：

| preset | 动态额外移除（inherited 防御） |
|---|---|
| `dispatch-readonly` | `READONLY_SPIKE_DENY_TOOLS`：`cua_run_code`、所有委派与 workflow 工具 |
| `dispatch-spike` | 同 readonly |
| `dispatch-executor` | §5.2 的非执行工具（`EXECUTOR_DENY_TOOLS`，不含必需工具 / `send_message` / `job_*` / `bash` / `pwsh`） |

动态 deny 接受尚未注册的 inherited 名字并覆盖后加载的 inherited 工具，但不承诺覆盖别的插件在同一 Agent scope 直接注册的同名定义；own-scope 的过滤由官方 native allow 负责。动态 deny 只约束 inherited 工具面，不是沙箱；`readonlySandbox` 不把 executor 加进只读 preset 列表——executor 是写角色，沙箱仍继承委派时权限；文件白名单与写入纪律保持现有提示词口径，本阶段不新增第二套路径权限系统。stock 冒烟必须检查实际 `request/header` 与 `UNKNOWN_TOOL`，不能只检查 patch 文本或 role deny 是否 applied。

### 5.4 生命周期与降级

- preset、`subagent_exec` 与 `tool-registry-native` 均通过本 bundle 的 `cordis.patch.yml` 新增 `insert` 行；各 preset 直接层 `tool-registry-native` 唯一且位于首项，静态 `config.allow` 由 `verify-install.mjs` 与 `lib/executor.mjs` 同一真相核验。
- 动态角色 deny 在 `agent/created`、恢复与 `agent/pre-step` 幂等刷新；离开 `full`、`executor.enabled:false`、角色变化、`agent/disposed` 或卸载时撤销动态角色 deny（恢复 inherited 面），最迟下一步生效；preset 静态 `tool-registry-native.allow` 始终生效，不随 `executor.enabled:false` 撤销。
- `subagent_exec` 不可见或 preset 加载失败时，原 `subagent` + `standard` 仍可用；记录诊断并继续会话。
- 缺少某个可选 deny 目标不是错误；缺少 executor 必需能力或宿主共享能力（如 `read_image`）时该批停报 `NEEDS_CONTEXT`，由主控显式改用 `standard`；切 `standard` 也未必恢复宿主共享能力，不静默换路由、不假装环境缺失已解决。
- `executor.enabled:false` 只隐藏 `subagent_exec`、撤销动态角色 deny、保留阶段 A 的 `dispatch_collect` / `wait_agent` 行为；不恢复 0.29 的 readonly / spike CUA / 委派工具面（静态 native allow 仍在）；完整恢复旧角色须退 `0.29.0`。

## 6. 观测与成本判定

`dispatch/runs/<session>.jsonl` 的既有回合行新增三个可选数值字段：

| 字段 | 计数口径 |
|---|---|
| `waitCalls` | 本回合根代理 `wait_agent` 工具调用数 |
| `collectCalls` | 本回合根代理 `dispatch_collect` 调用数 |
| `executorDelegations` | 本回合根代理 `subagent_exec` 调用数；同时计入既有 `delegations` |

旧观测行没有这些字段，分析时按“未记录”而不是证明为零。观测只用于验收，不回读、不提醒、不改变下一步动作。

**观测已知边界（阶段 A 交互发现）**：`dispatch_collect` 所在回合被 abort 时，宿主 `agent/turn-stopping` 可能不触发，因此该回合在 `dispatch/runs/` 中可能没有观测行；缺行不能证明本回合 `waitCalls` / `collectCalls` 为 0。交互取消行为本身与 child 完成通知已验收；这里只把它记录为已知观测边界，不表示代码已修复。（后续：0.30.2 已改为同时从 `session/event` 的 `turn/end` 补写，本条保留为阶段 A 历史边界。）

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

1. patch 中 executor preset / tool 均为唯一 insert；三类 preset 直接层首项各含唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`）；package files 与 verify-install 覆盖新增运行面与三份原生 allow；没有新增 UI 文案时不制造 locale 键。
2. `subagent_exec` 的 provider / preset / modelSelection 契约正确；无本机路由默认值。
3. executor 必需能力存在，禁用能力不出现在实际工具表；平台 shell 在 Windows / Linux 各有一种可用。`EXECUTOR_NATIVE_ALLOW` 精确覆盖全部必需工具 + `bash` + `pwsh`，不含 CUA / 委派 / workflow / 其它禁用项。
4. 三类 dispatch preset 的 `tool-registry-native.allow` 精确等于冻结名单：readonly 为 `read` / `read_image` / `glob` / `grep`，spike 另加 `bash` / `pwsh`，executor 为必需工具 + `bash` / `pwsh`；CUA 与所有未列工具在 preset root 层 / 实际 header 消失，实际调用 `UNKNOWN_TOOL`。
5. 动态角色 deny 仅在 full + `executor.enabled` 下叠加为 inherited 防御（readonly / spike 额外移除 `cua_run_code` 与委派 / workflow，executor 移除全部非执行工具，不 deny 必需工具 / `send_message` / `job_*` / `bash` / `pwsh`）；离开 full / `executor.enabled:false` / preset 变化 / disposed / unload 撤销动态 deny，但静态 native allow 在 `auto` / `off` / `shadow`、executor disabled 与子代理上始终生效。
6. 非 full、子代理与 `executor.enabled:false` 不暴露 `subagent_exec`；`executor.enabled:false` 保留阶段 A waveWait / collect 行为，不恢复 0.29 readonly / spike 的 CUA / 委派面；完整恢复旧角色须退 0.29。
7. 观测计数去重正确，`subagent_exec` 同时进入 `delegations` 与 `executorDelegations`（失败也计、不计 collect；自定义 `delegationTools` 排除时 `executorDelegations` 仍计数；旧行缺字段 = 未记录）。
8. 阶段 A 全部回归继续通过；`verify-install` 的 `executor-bundle` 与 `readonly-spike-roots` 核验 native root / name / 精确 allow / direct 层唯一，既有 `readonly-tool` / `spike-tool` / `route-coverage` 不变。

### 7.4 阶段 B stock / 真机

> 本节记录 2026-12-19 native allow 修订后的最终验收结果：最终代码提交 `1ec19bb`（后续仅本文档批）；离线测试 197/197、docs-check / check-anchors `fail=0`、独立 native 修订评审 PASS；安装副本 17 个文件及 `executor-bundle` / `readonly-spike-roots` 全 PASS；所有临时 Host 已停止。只记录已执行事项，不承诺固定百分比；可选负向 allowlist 未做；Linux 仅验证官方平台条件表达式与离线测试，未宣称 Linux 真机 header。

1. 用 `subagent_exec` 完成一次真实小文件修改与窄断言测试，root 集成命令 exit 0，最终正文自动回传。
2. 核心 stock 验收 111/111：executor `request/header` 13 工具 / 10919 B；readonly 4 工具 / 2284 B；spike 5 工具 / 5792 B；standard 36 工具 / 40906 B；原样本对照 41539 B。三类 dispatch 角色 header 均无 `cua_run_code` / 未列工具，CUA 探针返回 `UNKNOWN_TOOL`；standard 上 `cordis_inspect` 仍可用。
3. 强路由验收 45/45：root 使用 flash；无参 executor child 以 v4-pro `completed`，证明采用官方 `defaultModel`；显式 flash 覆盖 PASS；可选负向 allowlist 未做。
4. 原 `subagent` + `standard` 回退通道保持可用（`cordis_inspect` 在 standard 可用）。
5. readonly / spike / executor 实际 header 工具数与冻结 native allow 一致；Windows 实测得到 `pwsh`（恰好一种 shell）；Linux 只验证官方平台条件表达式与离线测试，不宣称 Linux 真机 header；动态 role deny 作为 inherited 防御仍生效；CUA 独立 prompt guidance 可能残留，判据是实际 header 与 `UNKNOWN_TOOL`，不宣称 prompt 零残留。
6. 回滚 / 静态档位验收 42/42：`auto` / `off` / `shadow` 下 readonly 均 4 工具；`executor.enabled:false` 时 full root 有 `dispatch_collect`、无 `subagent_exec` 与 `wait_agent`，readonly / spike 仍为 4 / 5 工具；恢复开关后 `subagent_exec` 与动态角色 deny 恢复；profile patch 逐字节恢复，所有临时 Host 停止。
7. gated 变更仍使用 `subagent_readonly` 终评，主控仍跑集成命令并留存退出码。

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
| executor 缺特殊工具或宿主共享能力 | 派发方从任务入口选择 standard；缺必需工具 / 共享能力（如 `read_image`）时子代理停报 `NEEDS_CONTEXT` 而不是扩大范围；切 standard 也未必恢复共享能力，不能假装已解决 |
| CUA own-scope 绕过 Agent 级 deny（原方案失效） | 2026-12-19 修订：三类 dispatch preset 直接层首项声明官方 `tool-registry-native`，静态 `config.allow` 过滤 own + inherited 声明与执行；动态 role deny 仅作 inherited 防御。判据为实际 `request/header` 与调用 `UNKNOWN_TOOL`，不宣称 CUA 独立 prompt guidance 零残留 |
| 动态 deny 被同 scope 注册绕过 | 动态 deny 不承诺覆盖别的插件在同一 Agent scope 直接注册的同名定义；own-scope 工具面由官方 native allow 负责，仍以实际 request/header 与执行结果为真相 |
| 精简工具面影响 KV 前缀 | 每个角色工具集在会话内稳定；静态 native allow 是 preset 固有属性，模式切换只影响后续步骤，接受一次切换成本 |
| `executor.enabled:false` 不能完整回滚 0.29 角色工具面 | 开关只隐藏 `subagent_exec`、撤销动态 role deny、保留阶段 A waveWait；readonly / spike 的静态 native allow 在 auto/off/shadow/disabled 下仍生效，完整恢复旧角色须退回 0.29 |
| 总 token 降幅不稳定 | 以空调用消除、每波收集和工具面实测为证据，不承诺固定百分比 |

## 9. 已否决方案

1. **只隐藏 `wait_agent`**：只能处理根因 A 的一部分，用户已明确否决为完整方案；本设计保留它作为整波收集的配套。
2. **用 `agent/pre-step` 强制 reject**：会把回合标成 blocked，claimed 输入处理复杂，且会打断仍有独立工作的主控。
3. **插件重新实现子代理启动与 caller delivery**：需要复刻 defaultModel、模型授权、preset、恢复与取消语义，风险大于收益。
4. **缓存集成结果或禁止所有复跑**：代码变化后的复跑是质量保障，不能当作空转删除。
5. **硬限制子代理步数或加强 compaction**：样本未证明真实工作无效，直接限制会牺牲 full 质量。
6. **本次同时实现 balanced**：会扩大判级、写入守卫、UI 与验收面，用户已明确延期。
7. **只靠动态 Agent 级 deny 收紧只读 / spike**：stock 实测证明 CUA 由宿主在各 Agent own scope include，ToolsService restrictions 只过滤 inherited，动态 deny 无法隐藏 CUA；按用户 2026-12-19 指示改用官方 `tool-registry-native.allow`，不采用私有 disposer 或 monkey-patch 截获工具注册。

## 10. 设计冻结结论

本次 frozen scope 是阶段 A 与阶段 B 两项结构优化：阶段 A 的 collect 可见性与等待改进仅作用于 full 根代理，阶段 A 已验收闭合；阶段 B 的 `subagent_exec` 可见性仍只给 `executor.enabled` + full 精确 live root，但其三类 dispatch preset 的官方 `tool-registry-native.allow` 是静态 preset 属性，在 auto/off/shadow 与 `executor.enabled:false` 下同样约束 readonly / spike 工具面。默认 auto 的提示词、提级与升级语义不变，balanced 不在本版。质量保障的数量与责任不因优化减少。2026-12-19 按用户指示对阶段 B 做官方 native allow 修订（§5.3 / §11），并已完成最终验收：最终代码提交 `1ec19bb`（后续仅文档批），离线 197/197、docs-check / check-anchors `fail=0`、独立评审 PASS、核心 stock 111/111、强路由 45/45、回滚 / 静态档位 42/42；所有临时 Host 已停止。可选负向 allowlist 未做；Linux 仅验证官方条件与离线测试，未宣称 Linux 真机 header；不承诺固定百分比。

## 11. 2026-12-19 用户指示修订：官方 native allow

- **触发与根因**：0.30.0 首次 stock 实测中，readonly / spike / executor 的 `request/header` 仍携带 `cua_run_code`。根因是 `dsh-cua` 在各 Agent own scope include 私有 PTC registry（`dsh-cua/src/tool-registration.ts:108-139`），而 `ToolsService` restrictions 只过滤 inherited 工具（`dsh-tools/src/index.ts:305-319,347-360`），因此原 Agent 级 role deny 无法隐藏 own-scope CUA。
- **用户指示**：2026-12-19「按照 dsh 最佳实践」。采用官方 Chat preset 先例（`dsh-web-app/presets/chat.patch.yml:23-26`）：`dispatch-readonly` / `dispatch-spike` / `dispatch-executor` 的 `plugins:` 直接层首项各声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），`config.allow` 分别精确为冻结名单 `READONLY_NATIVE_ALLOW`（`read` / `read_image` / `glob` / `grep`）、`SPIKE_NATIVE_ALLOW`（再加 `bash` / `pwsh`）、`EXECUTOR_NATIVE_ALLOW`（`EXECUTOR_REQUIRED_TOOLS` + `bash` / `pwsh`）。官方平台条件仍保证 spike / executor 当前平台恰好一种 shell；`bash` / `pwsh` 同时出现在 allow 中不代表同时提供。
- **语义**：`tool-registry-native.allow` 静态过滤 own + inherited 工具的声明与执行；CUA 与所有未列工具（委派 / workflow / 目标定时 / 插件管理 / Web / ask-user / present / `cordis_inspect` 等）在 preset root 层消失，实际调用返回 `UNKNOWN_TOOL`。动态角色 deny 保留，仅在 `executor.enabled` + full + origin=subagent + 结构 preset 命中时叠加为 inherited 防御。readonly / spike 的静态窄工具面在 `auto` / `off` / `shadow` 与 `executor.enabled:false` 下仍生效；`executor.enabled:false` 只隐藏 `subagent_exec`、撤销动态角色 deny、保留阶段 A `waveWait`，不恢复 0.29 的 CUA / 委派面；完整恢复 0.29 三类角色工具面须退回 `0.29.0`。CUA 独立 prompt guidance 可能仍有残留，判据是实际 `request/header` 与调用结果 `UNKNOWN_TOOL`，不宣称 prompt 零残留。
- **核验与最终结果**：`lib/executor.mjs` 新增 `READONLY_NATIVE_ALLOW` / `SPIKE_NATIVE_ALLOW` / `EXECUTOR_NATIVE_ALLOW` 三个导出（原六导出与名单不变）；`cordis.patch.yml` 三处直接层 native root；`verify-install.mjs` 的 `executor-bundle` 核 executor native root / name / 精确 allow / direct 层唯一，新增 `assessReadonlySpikeRoots(lines)` 与 `checkReadonlySpikeRoots` 单项 `readonly-spike-roots` 核 readonly / spike。最终代码提交 `1ec19bb`（后续仅本文档批）验收：离线 197/197、docs-check / check-anchors `fail=0`、独立 native 修订评审 PASS、安装 verify 17 文件与 `executor-bundle` / `readonly-spike-roots` 全 PASS；核心 stock 111/111（executor 13 工具 / 10919 B、readonly 4 / 2284 B、spike 5 / 5792 B、standard 36 / 40906 B，原样本对照 41539 B），executor 真实写文件 + 窄测试 / root 集成 exit 0 且正文自动回传，CUA 探针 `UNKNOWN_TOOL`，standard `cordis_inspect` 可用；强路由 45/45（root flash、无参 executor child v4-pro completed 证明 defaultModel、显式 flash 覆盖 PASS），可选负向 allowlist 未做；回滚 / 静态档位 42/42（auto/off/shadow readonly 均 4 工具，executor=false full root 有 collect 无 exec/wait，readonly/spike 仍 4/5，恢复后 exec 与动态 role 恢复，profile patch 逐字节恢复），所有临时 Host 停止；Windows 实测 pwsh，Linux 仅验证官方条件与离线测试，不宣称 Linux 真机 header。
