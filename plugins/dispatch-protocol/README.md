# dispatch-protocol

把「派发纪律」注入 DSH 系统提示词：`full` 档下主控只做控制面、执行面一律派发、契约先冻结，并在工具边界拦住越界写入；默认 `auto` 只注入一段提级提示，由用户确认后再升档。0.29.0 起 `full` 根代理用 `dispatch_collect` 一次收齐同一波子代理，正常生效时不再逐个调用 `wait_agent` 等待；0.30.0 起 `full` 根代理还默认可见精简执行角色 `subagent_exec`（`dispatch-executor` preset），普通编码 / 文档 / 窄验证 / 失败修复批默认走它，需要特殊能力时显式回退原 `subagent` + `standard`；三类 dispatch preset 同时用官方 `tool-registry-native.allow` 静态冻结工具面（2026-12-19 按用户指示「按照 dsh 最佳实践」修订）。0.30.1 为补丁版：内部删除经公开 SDK rc.4 隔离 lab 消融证明与静态 native allow 重复的三类动态角色层，无默认配置 / schema 变化；角色工具面只由官方 native allow 决定，`executor.enabled` 仍只控制 `subagent_exec` 的根可见性，`waveWait` 独立。0.30.2 修复观测行在两个 provider 错误结束的回合缺失（`session/event` 的 `turn/end` 补写，并覆盖 abort/blocked），并把 `dispatch_collect` 的 `message` 提示改为先停止调用工具、待宿主投递消息后再处理，避免立即重复 collect。0.31.0 起 full 根代理的 `cua_run_code` 也由工具边界守卫拦住（`executionGuard`，默认仅此工具；子代理、auto/off 不受影响，shadow 只记日志，可配置关闭），不再只靠提示词“主控只做控制面”。0.32.0 起三类委派工具（`subagent_exec`、`subagent_readonly`、`subagent_spike`）的模型选择统一交给官方「子智能体」设置：默认路由取 `defaultModel`（未配继承父路由），显式路由走官方 `allowedModels` 授权，readonly / spike 不再用 `agentOptions` 钉死路由。0.33.0 起 full 规则与三类 dispatch preset 带**回执预算**（执行/验证 ≤2KB，只读评审/实测 ≤8KB；长证据落盘 `dispatch/reports/`）；主控不再把长篇契约/规划/派发词写进自己的历史（长文由规划子代理落盘 `dispatch/contracts/` 或 `dispatch/briefs/`，主控只审索引与差异），需求全文只通读一次；auto 升档补 3–10 倍 token 成本锚点与强受益门槛（仅触及契约面不算）。

## 适用场景

**值得开**：

| 场景 | 纪律帮在哪 |
|---|---|
| 多文件 / 跨端改动 | 白名单按文件互斥，并行批次不会互相覆盖 |
| 共享契约（schema / 类型 / 接口 / 路由） | 派发即冻结，契约在批运行期间只读 |
| 需要并行 | 只读子问题并行发，写批次按文件切 |
| 要交给别人接手 | spec、台账、交接文件都留在仓库里 |
| 核心链路（钱 / 权限 / 多租户） | 评审 + 一次性集成验证降低返工 |

**不值得开**：单文件 ≤20 行的小改、机械重命名、改文档 / 配置、陌生代码库探查、紧急热修、一次性数据修复、原型。这些拿不到纪律的收益，只付流程成本。

**成本**：`auto` 的提示段每请求约 0.6K token（可随 KV 缓存复用）；`full` 正文约 3K token，真正的成本大头是 `full` 引起的派发 / 评审 / 提醒轮次（经验值 3–10 倍），小改动尤其明显，大任务可能反而省（少返工）。0.33.0 的回执预算与主控上下文减负不改变评审义务，只压主控每一步重复回放的长文本；`totalTokens` 中缓存读取占大头，实际金额降幅小于 token 降幅。

**质量边界**：纪律保**过程**（上下文隔离、契约冻结、白名单、评审范围、一次性验证）；**结果**靠项目自己的 CI（typecheck / test / lint）。评审只做语义核对，抓不到运行时装配错误与视觉问题——必须有 E2E 或真机验收。

**常见误用**：

1. 给所有项目都写 `full`：小改动也要走派发 / 评审，轮次成本 3–10 倍；默认 `auto` 就是为了按任务升档。
2. 把本仓库的白名单默认值当通用值：`dispatch/`、`docs/superpowers/specs/` 是本仓库口径，业务项目要 `/dispatch init` 或手写策略，否则误拦。
3. 以为评审能替代测试：评审只看 diff 的语义，运行时装配和视觉问题不在判定面。
4. 把会受益的改动留在 `auto`：`auto` 没有守卫兜底，模型漏问就等同无纪律。

## 安装与升级

包已声明 `dsh.bundle.patch`，插件页可直接安装。桌面版或 Web 侧栏 **插件** → **添加插件** → **安装第三方插件**，填：

```
https://github.com/huip1830-debug/dsh-extensions.git#path:/plugins/dispatch-protocol
```

CLI 等价（profile 名按实际安装位置替换）：

```powershell
dsh plugin --profile desktop add "https://github.com/huip1830-debug/dsh-extensions.git#path:/plugins/dispatch-protocol"
```

装完在插件页启用，**完全退出并重启 DSH**（profile 层插件不支持热加载），再**新开会话**。升级 = 同地址重装，或 `dsh plugin --profile desktop update dispatch-protocol`；卸载 = 插件页移除，或 `dsh plugin --profile desktop remove dispatch-protocol`。

改默认值：在 profile 的 `cordis.patch.yml` 用同 id 覆盖；`config` 整体替换，不深合并，手写时抄全字段——只写 `waveWait: { enabled: false }` 或 `executor: { enabled: false }` 会让未抄的 `writePolicy`、`checkpoint`、`order` 等字段回到内置默认值。

**从 0.24.x 升级到 0.25.0**：spike 从「普通 `subagent` + label 前缀」改成独立工具 `subagent_spike`（`dispatch-spike` preset）。若 profile 覆盖过 `readonlySandbox.presets`，老配置里只有 `dispatch-readonly`，spike **不会被收窄**（fail-open，继承父沙箱）——在覆盖里自行加上 `dispatch-spike`；`verify-install.mjs` 的 `presets-override` 项会 WARN 提醒。model-pin 的 `roles` 表已退役，两插件不再共享任何 label 前缀约定。`subagent_spike` 只在新会话可派发（纪律文本按会话冻结，旧会话行为不变）。

**从 0.26.0 升级到 0.27.0**：`engines.dsh` 门要求 DSH `^0.3.0-rc.1`，更旧的 DSH 会在加载前拒绝本插件而不是运行期断裂；升级顺序是先升级 DSH，再更新插件并**完全退出重启**。升级工具的可见性改用宿主 `AgentToolRegistry`（`@deepseek-ai/dsh-tools/pipeline`）：不再使用已被移除的 `ctx.tools.register(definition, { when })`，可见性从「加载时一次性判定」变成按 Agent 刷新（加载时的历史 Agent、`agent/created`、preset 切换、`agent/pre-step`、`/dispatch` 与升级工具写档成功）。配置字段与 `/dispatch` 参数没有变化；旧会话在当前步骤已声明的工具表不追改，下一步重新准备时生效。

**从 0.27.0 升级到 0.28.0**：`engines.dsh` 与 `@deepseek-ai/dsh-tools` 的 peer 声明从 `^0.3.0-rc.1` 改为 `>=0.3.0-rc.1`，覆盖 `0.3.0-rc.1` 之后的正式版与 0.4+（`0.2.x` 仍在加载前被拒）；devDependency 保持 `^0.3.0-rc.1` 作为测试基线，lockfile 由 npm 重算、依赖版本不变。同时删除只为 0.2 宿主存在的回退分支：会话工作目录与创建时间只读 `session.header.cwd` / `session.header.createdAt`，不再回退到顶层 `session.cwd` / `session.createdAt`；宿主缺 `ctx.tools.include` 时不再静默跳过，而是在同一 `try/catch` 内 warn 一次并只放弃升级工具。当前实测 `0.3.0-rc.1`，行为不变（该宿主本来就只在 header 暴露这两个字段）；配置字段与 `/dispatch` 参数无变化。

**从 0.28.0 升级到 0.29.0**：`full` 项目新增整波收集工具 `dispatch_collect`（`waveWait.enabled` 默认 `true`），只给精确的 live 根代理；它等待当前子代理树全部收尾、用户 / 子代理消息到来或等待预算到期，默认 15 分钟（900000 ms），超时不会取消子代理。正常生效时根代理的 `wait_agent` 被隐藏；缺少 `subagents`、`rootOf`、`waitForTreeWork`、Agent 级 `tools.restrict` 或 collect 注册 / include 失败时严格降级为旧行为：不暴露 `dispatch_collect`、保留 `wait_agent`。阶段 A 的 `auto` / `off` / `shadow` 与子代理等待工具面不变（阶段 B 的三类 dispatch preset 静态 native allow 另见 0.29→0.30 说明）。`AUTO_TEXT` 逐字节不变，自定义 `rules` 不被覆写，不新增 UI 文案或 locale 键。观测行新增 `waitCalls` / `collectCalls`；决定日志只记 `wave-wait` 的 `applied` / `restored` / `unavailable` 状态迁移。工具面按 Agent 刷新，已经 capture 的步骤不追改，从下一步生效；宿主先撤回已声明的工具时旧调用可能返回 `UNKNOWN_TOOL`。

**从 0.29.0 升级到 0.30.0（历史）**：以下为 0.30.0 当时的发布事实；其中 Agent 级动态角色 deny 已于 0.30.1 删除，现行口径见下一条 0.30.0→0.30.1。当时新增精简执行角色——`cordis.patch.yml` 增加唯一 insert 行 `preset-dispatch-executor`（`config.id: dispatch-executor`、`order: 92`）与 `tool-subagent-exec`（`provider: spawn`、`toolName: subagent_exec`、`agentPreset: dispatch-executor`、`modelSelection: true`、`modelDiscovery: false`，**不写** `agentOptions` / `allowedAgentPresets`，不钉仓库级 provider / model / effort / maxTokens）。`full` 根代理由 root visibility 协调器放行 `subagent_exec`，其它 Agent（所有子代理、`auto` / `off` / `shadow` 根代理与 `executor.enabled: false`）默认安装 `restrict({ deny: ['subagent_exec'] })`；协调器只撤销自己保存的 deny，不重写官方 spawn 工具，也不碰第三方 restriction。2026-12-19 按用户指示「按照 dsh 最佳实践」修订：`dispatch-readonly` / `dispatch-spike` / `dispatch-executor` 三个 preset 的 `plugins:` 直接层首项各声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），以官方 `config.allow` 静态白名单过滤 own + inherited 的工具声明与执行——readonly 为 `[read, read_image, glob, grep]`，spike 为 `[read, read_image, glob, grep, bash, pwsh]`，executor 为 `EXECUTOR_REQUIRED_TOOLS` + `bash` / `pwsh`（双 allow 不代表双提供，官方平台条件仍保证当前平台恰好一种 shell）。CUA 与所有未列工具在 preset root 层消失、实际调用 `UNKNOWN_TOOL`；0.30.0 当时还保留 Agent 级动态角色 deny 作为 inherited 深度防御（已于 0.30.1 删除，当时细节见版本历史 0.30.0 行）。本次同时修正 `dispatch-spike` 的 shell 双挂为官方条件 `disabled: !!js process.platform === 'win32'` / `disabled: !!js process.platform !== 'win32'`（逐字与 stock standard 一致），spike 不再在任何平台同时挂两种 shell；executor 不加入 `readonlySandbox.presets`，它是写角色，沙箱继承委派权限。

规则面只在 `DEFAULT_RULES` / `BUSINESS_RULES` 的**既有派发条款**（规则 1）补一句：普通编码 / 文档 / 窄验证 / 失败修复批默认用 `subagent_exec`；需要 CUA、Office 工作区依赖、Web、插件管理或其它特殊能力时显式用原 `subagent` + `standard`，回退不违规且不减少评审。`AUTO_TEXT` 逐字节不变，自定义 `rules` 不被覆写；`DEFAULT_DELEGATION_TOOLS` 自动加入 `subagent_exec` 并继承到默认 `writePolicy.delegationTools`，用户自定义的 `delegationTools` 列表不被自动扩写。观测行新增 `executorDelegations`：默认名单下每次 `subagent_exec` 调用同时让 `delegations` 与 `executorDelegations` 各加 1（失败调用也计），不计 `collectCalls`；自定义名单排除它时 `executorDelegations` 仍独立计数并让该回合写观测行。旧观测行没有 `executorDelegations`，按「未记录」处理，不是零。`waveWait.enabled` 与 `executor.enabled` 两个开关及各自状态表 / disposer / 决定日志完全独立；`executor.enabled: false` 只对所有 Agent 隐藏 `subagent_exec` 并保留阶段 A 的 `dispatch_collect` / `wait_agent` 行为（0.30.1 起没有动态角色层需要撤销），**不**恢复 0.29 的 readonly / spike CUA / 委派工具面（静态 native allow 是 preset 固有属性，在 `auto` / `off` / `shadow` 与 disabled 下始终生效；完整恢复旧角色须退到 0.29.0）。`verify-install.mjs` 的 `executor-bundle` 核验 executor 唯一 insert、五字段无钉路、stock 组合与 native root / 精确 allow / direct 层唯一（`scripts/verify-install.mjs#assessExecutorBundle`），新增 `readonly-spike-roots` 核验 readonly / spike native root、name、精确 allow 与直接层唯一（`scripts/verify-install.mjs#assessReadonlySpikeRoots`）；不改既有 `readonly-tool` / `spike-tool` / `route-coverage` 的真相源。2026-12-19 修订后的最终离线、独立评审、stock 与真机验收已完成，已执行结果见「验证」节；不承诺固定百分比，可选负向 allowlist 未做。

**从 0.30.0 升级到 0.30.1**：补丁版，仅内部精简。经公开 SDK rc.4 隔离 lab 的三变体消融证明：native allow 正常覆盖时，0.30.0 的三类 Agent 级角色动态层对实际工具声明与调用面无观测增量；0.30.1 删除该层及重复名单、状态与决定日志，保留官方 `tool-registry-native.allow` 作为三类角色工具面的唯一来源。`executor.enabled`、`waveWait.enabled` 的默认值、类型与语义不变：`executor.enabled` 仍只控制 `subagent_exec` 的 root 可见性，`waveWait` 独立；无配置项、默认配置或 schema 变更，从 0.30.0 升级无需迁移 profile，也没有新增依赖。证据边界与复现方法见「开发期 stock 消融核验」。

**从 0.30.1 升级到 0.30.2**：补丁版，仅修复观测和提示词。观测行现在在正常收尾的 `agent/turn-stopping` 之外，还从 `session/event` 的 `turn/end` 补写 provider error / abort / blocked 回合（以已提交日志为准，同一 `(session, turn)` 仍只留首行）；`dispatch_collect` 的 `message` 返回文案改为停止调用工具、等待宿主投递消息，禁止立即再次收集。无配置字段、工具名、参数、输出枚举或默认值变化；从 0.30.1 升级无需迁移 profile，也没有新增依赖。已在 Windows 桌面真实会话日志上定位，并用离线回归覆盖；未改宿主。

**从 0.30.2 升级到 0.31.0**：新增 `executionGuard`（默认 `{ enabled: true, tools: ['cua_run_code'] }`）：只在项目 `full` 拦截根代理的 `cua_run_code`，拒绝文案给出派给 `subagent` + `standard` 或写 `dispatch/override.json` 两条出路；`shadow` 只记日志，`auto` / `off` 与所有子代理不变。`executionGuard.enabled: false` 只关这一分支；`writePolicy.enabled: false` 仍是工具边界守卫总闸。不改提示词、preset、工具声明或默认真实能力，升级无需迁移 profile，无新依赖。

**从 0.31.0 升级到 0.32.0**：`subagent_readonly` 与 `subagent_spike` 退役 `modelSelection: false` + `agentOptions` 钉路，改为与 `subagent_exec` 相同的官方五字段（`provider: spawn`、`toolName`、`agentPreset`、`modelSelection: true`、`modelDiscovery: false`，不写 `agentOptions`）。行为变化：

- 默认模型改由官方设置页「子智能体」的 `defaultModel` 决定（未配 `defaultModel` 时继承父路由，与普通 `subagent` 一致），effort 取该模型默认档；不再固定跑 `deepseek-official/deepseek-flash`。
- 三个工具都暴露可选 `provider` / `model` / `reasoning_effort` 参数：官方白名单 `enabled: true` 时只允许 `allowedModels` 内的精确路由；`enabled: false` 或未挂载该设置服务时只允许父路由。`list_subagent_models` 仍只由原 `subagent` 提供（`modelDiscovery: false` 不重复注册）。
- **迁移（重要）**：profile 的 `cordis.patch.yml` 若覆盖过 `tool-subagent-readonly` 或 `tool-subagent-spike`（例如旧版本教程里手写的 `modelSelection: false` + `agentOptions`），因为 `config` 整体替换、profile 优先于 bundle，旧覆盖会继续生效、盖过新默认。想让它们跟随官方 `defaultModel`，**删除这两段 profile 覆盖行**（或改成上面五字段、去掉 `agentOptions`）；`tool-subagent-exec` 同理不要加 `agentOptions`。`verify-install.mjs` 的 `route-coverage` 项会对残留钉路覆盖给 WARN 和修法。刻意保留独立钉路的回滚写法见「回滚」节。
- 配套 `subagent-model-pin` 0.8.0 把这三类工具视同普通 `subagent`（官方工具直管，一律保留创建 / 恢复路由、不重选）。若只升级 `dispatch-protocol` 而保留 model-pin 0.7.0：日常无参委派仍正常用 `defaultModel`，但当某次显式传的 `provider`/`model` 恰好等于父路由且 `defaultModel` 不同时，model-pin 0.7.0 的 continuation 兜底可能把它改回 `defaultModel`；建议两插件一起升级。
- 工具面（三类 preset 的 `tool-registry-native.allow`）与沙箱（`readonlySandbox` 对 `dispatch-readonly` / `dispatch-spike` 默认 `read-only`）不变。提示词仅 `DEFAULT_FOOTER` 末尾归属句改为「preset 管工具面、readonlySandbox 管沙箱，模型随官方子智能体设置」，`DEFAULT_RULES` / `AUTO_TEXT` / `BUSINESS_*` 不动；旧会话纪律文本按会话冻结，新会话生效。无新依赖，无需改 `dispatch-protocol` 行的 `config`。

**从 0.32.0 升级到 0.33.0**：默认提示词与三类 dispatch preset 的 persona 变更，**没有新配置字段、工具、依赖或 profile 迁移**；完全退出并重启 DSH，新会话生效，旧会话按会话冻结的文本不变。

- 回执预算：执行/验证批 final message ≤2KB（完整报告/长日志/证据写 `dispatch/reports/<批次>.md`）；只读评审/实测 ≤8KB（PASS 一行一条、注明验证方式；FAIL 逐条 `文件:行号` + 证据 + 修改方向；不贴长篇通过推理）。主控按需定点读报告，不全文回读。预算写在 `DEFAULT_RULES` / `BUSINESS_RULES` 与 `dispatch-executor` / `dispatch-readonly` / `dispatch-spike` 的 persona，**不是**宿主级截断。
- 契约与需求文档：冻结契约只写跨批接口增量，细节用 `文件:行号` 引用需求原文；需求全文只通读一次。契约/规划正文超过约 20KB 时，先派规划子代理把正文落盘 `dispatch/contracts/` 或 `dispatch/briefs/`，主控只审索引与差异；派发词超过约 4KB 时只发路径 + 差异，让子代理先读文件。
- `AUTO_TEXT`：加「3–10 倍 token」成本锚点与强受益门槛——至少一个强受益点（多个互不碰文件的并行写批；写生产数据/迁移/权限/资金且需要独立评审兜底；用户明确要求过程纪律/可追溯），仅触及契约面且有多个调用方随动不再单独成立；保留每需求最多一次、用户确认后 `dispatch_upgrade_full`、说不出就不问；明确评审不能替代真机/E2E。
- 规则条数仍为六条；`writePolicy`、`readonlySandbox`、`executionGuard`、`waveWait`、`executor`、native allow 名单与模型路由均不变。`DEFAULT_RULES` 增加约 394 字符，`BUSINESS_RULES` 约 1568 → 1962 字符，`AUTO_TEXT` 约 508 → 631 字符；默认提示词变长是一次性固定成本，换来的是根历史回放减少。
- 回滚：退回 0.32.0 安装副本并重启 DSH 即可；无字段需要清理。自定义 `rules` / `footer` 的项目保持原文（不会被 0.33.0 覆写）。

## 四档与项目策略

| 档位 | 提示词段 | 写入守卫 | 完成检查点 | 观测行 |
|---|---|---|---|---|
| `off` | 不注入 | 直接放行 | 不投递 | 不写 |
| `auto`（默认） | 根代理注入提级提示，子代理为空 | 放行，不写日志 | 不投递 | 不写 |
| `shadow` | 注入全文 | 判定照跑，只记不拦 | 照常 | 照常 |
| `full` | 注入全文 | 照常拦 | 照常 | 照常 |

`full` 档的根代理在能力齐全时额外获得 `dispatch_collect` 并隐藏 `wait_agent`（见「整波收集」），并在 `executor.enabled` 时可见 `subagent_exec`（见「精简执行角色」）；`off` / `auto` / `shadow` 与子代理的等待工具不变，且除 `executor.enabled` + `full` 的精确 live 根代理外，所有 Agent 默认隐藏 `subagent_exec`。注意三类 dispatch preset 的官方 `tool-registry-native.allow` 静态白名单是 preset 固有属性，与项目档位无关：`off` / `auto` / `shadow` 与 `executor.enabled:false` 下 readonly / spike 仍只有静态 allow 的工具（不含 CUA / 委派 / workflow），不回退 0.29 的旧角色工具面。

**切档入口**（读写同一个标记文件 `dispatch/protocol.json`）：

- `/dispatch`：无参查询；`/dispatch off|auto|shadow|full` 切换；`/dispatch init` 按项目检测生成策略文件。
- 输入框上方的 **派发纪律** 控件：已初始化显示四档按钮；没有标记文件的项目显示「未激活 + 激活」，激活即执行 `/dispatch init`。激活失败会先重读状态：并发下别的会话已先建好文件就按已初始化展示，仍为未初始化才在行内显示错误。
- 手改文件：与命令、控件等价。判定在每个工具调用与回合收尾时实时读文件，**不需要重启 DSH**，只按会话 cwd 查找。

**auto 与升级工具**：`dispatch_upgrade_full` 只在「根代理 + 当前 `auto`」可见（`off` / `shadow` / `full` 与子代理都看不到）。`confirmed: false` 直接抛错；`confirmed` 是模型自证，不是安全边界——真正的门是请示文本与用户回复。工具只做 `auto → full` 单向升级，降档仍由用户 `/dispatch auto` 或点控件完成。cwd 缺失、当前不是 auto、写盘失败都返回 `Error: …`，回合继续；提示段同时给出「点 full 按钮 / 输入 `/dispatch full`」的兜底。可见性由宿主 `AgentToolRegistry` 按 Agent 维护：插件加载前的历史 Agent、`agent/created`、`session/event` 的 `agent-preset/selected`、`agent/pre-step`、`/dispatch` 与升级工具成功写档都会重算；写档失败不刷新，`full` 的幂等早退既不写档也不刷新。

**项目策略文件**的字段：

| 字段 | 缺省回落 | 作用 |
|---|---|---|
| `mode` | `auto` | 四档；`enabled:false` 等价 `off`，`enabled:true` 等价 `full` |
| `rules` | 默认六条 + 默认收口 | `"plugin"` 同上；`"business"` 用约 1.1K 的精简预设 |
| `allowlist` | `writePolicy.allowlist` | 主控可直接写的 cwd 相对前缀 |

字段级 fail-open：某字段非法只丢该字段、回落 profile；整个文件坏 JSON 或缺失则全部回落（`mode` 取 `auto`）。`/dispatch init` 的检测规则：有 `docs/` → 白名单 `["dispatch/", "docs/"]`，否则 `["dispatch/"]`；`package.json` 含 `dsh.bundle` / `dsh.client` → `plugin` 预设，否则 `business`；生成 `{ mode: "full", rules, allowlist }`，已存在则拒绝覆盖。切换 mode 只替换 `mode`，保留手写的 `rules` / `allowlist`。

兼容性：旧的 `{"mode":…}` 与 `{"enabled":…}` 语义不变；没有标记文件的项目按 `auto` 处理（不是 `full`），需要全文纪律时显式写 `{"mode":"full"}`。

## 注入内容

默认 `auto` 只注入 `AUTO_TEXT`（约 630 字）：中性陈述当前档位、说明 `full` 的四件事（契约冻结 / 执行面派发 / 独立评审 / 一次性集成）与代价（实测通常 3–10 倍 token），让模型判断需求会不会显著受益，并设证据门槛——**请示只在能说出具体受益点时提出，说不出就直接做**。0.33.0 起要求至少命中一个强受益点：多批文件互斥、可并行的写批；或写生产数据 / 迁移 / 权限 / 资金等高风险变更需要独立评审兜底；或用户明确要求过程纪律 / 可追溯。仅触及契约面且有多个调用方随动不再单独成立；并明确独立评审不能替代真机 / E2E 验收。用户确认后调用 `dispatch_upgrade_full`。

以下六条只在 `full` / `shadow` 注入，渲染进系统提示词 section `## 派发纪律（DSH）`（`order: 500`、`interpolate: false`）：

1. **主控只做控制面，不做执行面**——七类动作之外一律派发；用户显式要求主控亲做时，先写 `dispatch/override.json`。0.30.0 起本条补一句：普通编码 / 文档 / 窄验证 / 失败修复批默认用 `subagent_exec`，需要 CUA、Office 工作区依赖、Web、插件管理或其它特殊能力时显式用原 `subagent` + `standard`，回退不违规且不减少评审。
2. **执行类派发必须自包含**——现状、白名单、唯一一条窄验证、预算、输出格式缺一不可，派发即冻结；0.33.0 起输出格式含回执预算（执行/验证 ≤2KB、只读评审/实测 ≤8KB，详细证据落盘 `dispatch/reports/`；主控按需定点读报告，不全文回读）。
3. **验收与等待**——执行性验证只付一次：窄验证归子代理、集成命令归派发方；同一波独立委派一起发出，只剩等待时调用一次 `dispatch_collect`，工具不可用时直接结束回合等完成事件，即使降级恢复 `wait_agent` 也不用它或 shell sleep 连续轮询。
4. **评审只审变更集，不审仓库**——输入是本批白名单并集的 diff，不是工作区快照；0.33.0 起回执 ≤8KB，PASS 项一行一条，FAIL 项逐条给 `文件:行号`、证据与修改方向，不贴长篇通过推理。
5. **提交权归派发方**——子代理不得 commit / push / reset / clean，除非派发中显式授权；提交前不得整目录清理 `dispatch/`（`protocol.json` 是项目激活文件，删了即回 auto）。
6. **并行只读，互斥并行写**——白名单按文件 / 模块互斥，契约在派发前定死，不得并发跑共享产物的全量构建。

收口段（`DEFAULT_FOOTER`）回答「谁来做、什么可以直接做、怎么判级」：产出物归属、交付通道按风险缩放、循环批与 `NEEDS_DECISION`、外部未知先派只读 spike、对称预算。规则细则以 `lib/config.mjs` 为准。

自定义 `rules` / `footer` 不被覆写；默认规则第 3 条与 `business` 预设第 3 条写入同一等待纪律，`dispatch_collect` 的工具 description 自身说明使用时机，不依赖默认规则才可用。0.30.0 只在 `DEFAULT_RULES` / `BUSINESS_RULES` 的既有派发条款（规则 1）补普通批默认 `subagent_exec` 与特殊能力显式回退原 `subagent` + `standard` 的一句；0.33.0 在规则 1/2/4 的既有条款追加根上下文卫生、回执预算与评审回执格式（`ROOT_CONTEXT_HYGIENE` / `RECEIPT_BUDGET` / `REVIEW_RECEIPT`，仍是六条规则），并把同样要求写进三类 dispatch preset 的 persona。

**根上下文卫生（0.33.0）**：冻结契约只写跨批接口增量（类型、签名、字段、错误码、不变量），需求细节用 `文件:行号` 引用原文；需求全文只通读一次，之后按需定点读。契约/规划正文超过约 20KB 时，先派一次规划子代理把正文落盘 `dispatch/contracts/` 或 `dispatch/briefs/`，主控只审索引与差异；派发词超过约 4KB 时只发路径与差异，让子代理先读文件。执行/验证批的完整报告、长日志与证据写 `dispatch/reports/<批次>.md`，final message ≤2KB；只读评审/实测 final message ≤8KB（它们没有写工具，不要求落盘）。主控按需定点读报告，不全文回读；这些是提示词约定，不是宿主级截断。

## 机制

| 机制 | 位置 | 拦不拦 |
|---|---|---|
| 注入 | 系统提示词 section，主控与每个子代理的每次请求都带着（`lib/config.mjs#resolveConfig`） | 不拦 |
| 写入守卫 | `ctx.tools.guard`，工具调用边界（`plugin.mjs#makeGuard`） | **拦**：拒绝这一次 `write` / `edit`，回合继续 |
| 执行工具守卫 | 同一个 `ctx.tools.guard`（`lib/execution-guard.mjs`、`plugin.mjs#makeGuard`） | **拦**：只对 `full` 根代理拒绝 `executionGuard.tools`（默认 `cua_run_code`），回合继续；子代理 / `auto` / `off` 放行，`shadow` 只记日志 |
| 检查点与观测 | 子代理 settle 登记 → 父代理回合收尾判定；根代理收尾写观测行（`plugin.mjs#registerReminders`、`plugin.mjs#drain`、`plugin.mjs#observeTurn`） | 不拦 |
| 文档校验 | `scripts/docs-check.mjs`，只判语法 / 围栏 / 表格列数 / 相对链接 / 配置表键名 | 不拦 |
| 项目级开关 | 每个工具调用 / 回合收尾按会话 cwd 实时读标记文件（`lib/project.mjs#readProjectPolicy`） | 按项目分四档 |
| 升级工具 | `dispatch_upgrade_full`，只在「根代理 + 当前 `auto`」可见；宿主 `AgentToolRegistry` + `ctx.tools.include` 按 Agent 维护集合（`plugin.mjs#registerUpgradeTool`、`plugin.mjs#upgradeVisibility`） | 不拦：用户确认后把 `mode` 写成 `full` |
| 整波收集 | `dispatch_collect` 只给能力齐全的 `full` 根代理；独立 `AgentToolRegistry` 持有可见性，生效时经 Agent 级 `tools.restrict` 隐藏 `wait_agent`，等待状态机在 `lib/wave-wait.mjs#runWaveWait`（`plugin.mjs#registerWaveWait`） | 不拦：只等待当前树或提前返回消息，不取消子代理 |
| 精简执行角色 | `subagent_exec` + `dispatch-executor` preset；三类 preset 直接层首项用官方 `@deepseek-ai/dsh-tool-registry-native` 的 `config.allow` 静态过滤 own + inherited 工具（`lib/executor.mjs#READONLY_NATIVE_ALLOW`、`lib/executor.mjs#SPIKE_NATIVE_ALLOW`、`lib/executor.mjs#EXECUTOR_NATIVE_ALLOW`）；`subagent_exec` 的 root 可见性独立由 `plugin.mjs#registerExecutorVisibility` 协调 | 不拦：静态 allow 在 preset root 层移除未列工具（含 CUA / 委派 / workflow），是角色工具面的唯一来源；可见性协调器只控制 `subagent_exec` 本身，默认隐藏非 full 根 / 子代理，`executor.enabled` 只控制这一可见性 |
| 子代理模型路由（0.32.0 起三类统一） | `subagent_exec` / `subagent_readonly` / `subagent_spike` 均为官方 `@deepseek-ai/dsh-tool-subagent` 五字段实例（`modelSelection: true`、`modelDiscovery: false`、无 `agentOptions`） | 不拦：默认模型取官方「子智能体」`defaultModel`（未配继承父路由），显式 `provider` / `model` / `reasoning_effort` 走官方 `allowedModels` / 父路由授权；`list_subagent_models` 仍由原 `subagent` 提供 |

收尾只剩完成检查点一个提醒；写入约束不在收尾，而在动作之前。五个收尾状态闸门已删除——它们逐回合复述「刚发生了什么」，实测几乎不改变下一步动作，却每次多一次模型步进与一条消息。

### 整波收集：dispatch_collect

`full` 档的根代理用 `dispatch_collect` 把同一波的等待合成一次，避免逐个 `wait_agent` 反复进入模型。适用时机：

1. 在同一助手消息里发出互相独立的委派，组成一波；
2. 主控继续做不依赖这些结果的现有工作；
3. 只剩这一波结果要等时，调用一次 `dispatch_collect`；也可以直接结束回合，由宿主完成通知唤醒（它是降本通道，不是结果送达的唯一机制）。

工具只等待当前根代理的子树，等待范围不按任务名单过滤，同根多个无关波次会一起等；它不接收任务描述、不创建或取消子代理、不执行集成命令、不携带子代理最终正文；完成通知仍由宿主 `@deepseek-ai/dsh-subagent` 的 parent delivery 送达。可选参数 `timeout_ms` 是整数，范围 10000–3600000，默认 900000（15 分钟）；超时只是一次停滞检查点，**不取消子代理**。返回只有 `status`：

| `status` | 含义 | 模型侧下一步 |
|---|---|---|
| `settled` | 等待期间当前子代理树的全部工作已收尾 | 统一读取完成通知并验收 |
| `message` | 用户或子代理消息先到（`source.kind` 为 `user` / `agent-message`） | 先停止调用工具，让宿主把消息投递到上下文后再处理；不要立即再次调用 `dispatch_collect` |
| `timeout` | 达到等待预算，子代理未取消 | 检查一次状态或处理停滞 |
| `idle` | 调用时没有进行中的树工作 | 读取已有结果或继续现有工作，不重复收集 |

可见性与工具面：

- 仅在 `waveWait.enabled` 为 `true`、项目为 `full`、代理为精确 live 根代理且 `subagents.rootOf` / `waitForTreeWork` 与 Agent 级 `tools.restrict` 等能力齐全时可见；`auto` / `off` / `shadow` 与子代理不可见，也不改变它们原有的 `wait_agent`。
- 正常生效时，根代理有 `dispatch_collect`、没有 `wait_agent`；只限制本机制安装的那一次 deny，不碰第三方 restriction。切回 `auto` / `off` / `shadow`、关闭 `waveWait` 或卸载插件时恢复 `wait_agent` 并隐藏 `dispatch_collect`。
- 严格降级：缺少 `subagents`、`rootOf`、`waitForTreeWork`、Agent 级 `tools.restrict`，或 collect 工具注册 / `ctx.tools.include` 失败时，不暴露 `dispatch_collect` 并保留 `wait_agent`，只记去重诊断；不会出现两个等待通道都没有，也不要求用户面对双通道。
- 刷新沿用既有复合入口（历史 Agent、`agent/created`、preset 选择、`agent/pre-step`、`/dispatch init|mode` 与升级工具写档成功）。已经 capture 的步骤不追改，变化从下一步生效；若宿主先撤回已声明的工具，旧调用可能得到 `UNKNOWN_TOOL`，这是宿主边界。已捕获的 `dispatch_collect` 若仍被分发，切出 `full`、关闭 `waveWait` 或在子代理上执行时会收到清晰的错误，不会在非 `full` 继续等待。
- 决定日志只记录每 Agent 的 `applied` / `restored` / `unavailable` 状态迁移（按原因去重），不记录每次等待的 `status` 或消息内容。

### 精简执行角色：subagent_exec

`full` 根代理默认可用的精简执行工具。普通编码、文档、窄验证与失败修复批默认用它；需要 CUA、Office 工作区依赖、Web、插件管理或其它特殊能力时，派发方显式使用原 `subagent` + `standard`，回退不违规、也不减少评审义务。规则 1 只在 `DEFAULT_RULES` / `BUSINESS_RULES` 的既有派发条款补这一句；`AUTO_TEXT` 逐字节不变，自定义 `rules` 不被覆写。

**preset 与工具结构**：`cordis.patch.yml` 用两条唯一 insert 行声明 `preset-dispatch-executor`（`config.id: dispatch-executor`、`order: 92`）与 `tool-subagent-exec`。`tool-subagent-exec` 属于官方 `@deepseek-ai/dsh-tool-subagent`，config 只有五个字段：`provider: spawn`、`toolName: subagent_exec`、`agentPreset: dispatch-executor`、`modelSelection: true`、`modelDiscovery: false`；不写 `agentOptions`、`allowedAgentPresets`，不钉仓库级 provider / model / effort / maxTokens。模型选择沿用官方 `defaultModel` 与显式路由授权，不钉本机 provider / model；`modelDiscovery: false` 让 `list_subagent_models` 继续由原 `subagent` 实例提供。官方 spawn 工具仍全局注册，插件不重写启动、路由或可见性注册。

**官方 native allow（2026-12-19 用户指示「按照 dsh 最佳实践」修订）**：stock 实测发现 `cua_run_code` 由宿主 `dsh-cua` 在各 Agent own scope include 私有 PTC registry，`ToolsService` 的 Agent 级 `restrict` 只过滤 inherited（`dsh-tools`），所以早期 Agent 级动态角色 deny 无法隐藏 own-scope CUA（该动态层已在 0.30.1 删除）。修订采用官方 Chat preset 先例：`dispatch-readonly` / `dispatch-spike` / `dispatch-executor` 的 `plugins:` 直接层首项各声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），用静态 `config.allow` 过滤 own + inherited 的声明与执行（不用私有 disposer / monkey-patch）。`READONLY_NATIVE_ALLOW = ['read','read_image','glob','grep']`、`SPIKE_NATIVE_ALLOW = ['read','read_image','glob','grep','bash','pwsh']`、`EXECUTOR_NATIVE_ALLOW = [...EXECUTOR_REQUIRED_TOOLS,'bash','pwsh']`（`lib/executor.mjs`）；`bash` / `pwsh` 同时 allow 不代表同时提供，官方平台条件仍保证当前平台恰好一种 shell。未列入 allow 的 CUA、委派 / workflow、目标定时、插件管理、Web、ask-user、present、`cordis_inspect` 等在 preset root 层消失，实际调用返回 `UNKNOWN_TOOL`。0.30.1 起不再有 Agent 级动态角色层：三类角色的工具声明与执行面只由上述静态 native allow 决定，没有第二份动态 deny 名单、状态或日志。readonly / spike 的静态窄工具面在 `auto` / `off` / `shadow` 与 `executor.enabled:false` 下同样生效；完整恢复 0.29 旧角色工具面须退到 0.29.0。CUA 独立 prompt guidance 可能仍有残留，判据是实际 request/header 与 `UNKNOWN_TOOL`，不宣称 prompt 零残留。

**必需能力（stock 插件组合）**：

- 静态白名单根：`tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`）位于 `plugins:` 直接层首项且唯一；executor 的 `config.allow` 精确覆盖 `EXECUTOR_REQUIRED_TOOLS` + `bash` + `pwsh`。
- 文件与检索：`tool-fs`（read / readImage / write / edit / applyPatch 全开，真实工具 `read` / `read_image` / `write` / `edit` / `apply_patch`）、`tool-fs-search`（`sampleOverCapGlobResults: false`，真实 `glob` / `grep`）。
- shell：`tool-bash` / `tool-pwsh` 双挂并逐字采用官方平台条件（`disabled: !!js process.platform === 'win32'` / `disabled: !!js process.platform !== 'win32'`），任一平台恰好一种可用；`dispatch-spike` 同步同一条件并保留其 shell。
- 后台与技能：`tool-jobs`（`job_list` / `job_output` / `job_kill`）、`skill-filesystem`（逐字复制官方 `customSkillDirs` 的 dsh-doc 表达式，保留 `baseUrl` 语义）+ `tool-skill`（真实 `skill`）、`agent-instructions`（`maxBytes: 65536`）。
- 协作与压缩：`tool-subagent-control`（`interrupt: false`，提供 `send_message`；`wait_agent` / `list_agents` 不在 executor 的 `EXECUTOR_NATIVE_ALLOW` 中，由静态 native allow 从工具声明与执行面排除，不依赖动态 deny）、compaction isolate 组（`compaction-basic` + `tool-result-pruner`，`thresholdChars: 8192` / `headChars: 4096` / `tailChars: 1024`，`isolate.compaction` 与 `isolate.toolResultPruner` 同时为 `true`）。
- persona：普通执行批角色；缺任一必需能力或需要特殊工具 / 特殊能力时停止并 `send_message` 主控 `NEEDS_CONTEXT`，由主控显式改用 `standard`，不得自行扩大工具面。子代理不能把主控改用 `standard` 当成自动修复：缺 `read_image` 这类宿主共享能力时，切 `standard` 也未必恢复，子代理必须停报，不能假装回退能解决环境缺失。

必需模型工具基线（`lib/executor.mjs#EXECUTOR_REQUIRED_TOOLS`）：`read` / `write` / `edit` / `apply_patch` / `read_image` / `glob` / `grep` / `job_list` / `job_output` / `job_kill` / `skill` / `send_message`，加当前平台可用的 `bash` 或 `pwsh` 恰好一种。executor preset 不含 goal / schedule / todo / web / CUA / Office / present / plugin-manager / workflow / 嵌套委派 / ask-user / `cordis_inspect` 等插件。

**root 可见性（默认 deny 协调器）**：

- 每个 Agent 默认由 `plugin.mjs#registerExecutorVisibility` 安装一次 `restrict({ deny: ['subagent_exec'] })`；仅 `executor.enabled === true`、项目 `full`、精确 live root（`subagents.rootOf(agent) === agent`）时允许可见，并撤销本协调器保存的 deny。子代理先按 `session.header.origin === 'subagent'` 排除，不在 `agent/created` 早期调用 `rootOf`；`auto` / `off` / `shadow`、所有子代理与 `executor.enabled: false` 都保持隐藏。
- 初始隐藏不写决定日志；从可见切到隐藏记 `restored`（带 `project-auto` / `project-shadow` / `project-off` 等原因），从隐藏切到 `full` 根可见记 `applied`，`kind` 为 `executor-visibility`。重复刷新不叠加 disposer；`agent/disposed` 与插件卸载释放本机制保存的 disposer 并清 Map，第三方 restriction 不动。
- `rootOf` 缺失 / 失败时保持隐藏并记 `unavailable`；`restrict` 缺失或抛错时 fail-open：warn + `unavailable` 去重，官方全局注册的 `subagent_exec` 可能仍可见，绝不阻断会话，也不能据此宣称绝对可见性边界。`blockedKey` 阻止每次 `agent/pre-step` 重试同一个失败。已经 capture 的步骤不追改，沿用宿主 UNKNOWN_TOOL 边界；其他插件在同一 Agent scope 直接注册同名工具属不承诺的例外。
- 注意：`tool-subagent-control` 的 stock identity context 仍可能在提示里提及 `list_agents`；判据是实际 request/header 的工具表：executor 的 `list_agents` / `wait_agent` 由静态 native allow 排除，不是由动态 deny 隐藏，不另造专用包装器。

**0.30.1 角色工具面：无 Agent 级动态角色 deny**：

- 0.30.1 已删除 0.30.0 的 readonly / spike / executor 三类 Agent 级动态角色层及其重复名单、状态机与决定日志。`plugin.mjs#registerExecutorVisibility` 只负责 `subagent_exec` 的可见性；复合 refresh 只注册升级工具、`waveWait` 与 executor 可见性，不再有角色刷新入口（`plugin.mjs#registerAgentVisibilityRefresh`）。
- 三类角色的工具声明与执行面只由各自 preset 直接层的官方 `tool-registry-native.allow` 决定（`cordis.patch.yml:48-58,103-113,172-182`；名单来源 `lib/executor.mjs#READONLY_NATIVE_ALLOW` / `lib/executor.mjs#SPIKE_NATIVE_ALLOW` / `lib/executor.mjs#EXECUTOR_NATIVE_ALLOW`）：native allow 过滤 own + inherited，未列工具在 preset root 层不出现，调用得到 `UNKNOWN_TOOL`。executor 的 `list_agents` / `wait_agent` 即因不在 `EXECUTOR_NATIVE_ALLOW` 中被排除，不是由动态 deny 隐藏。
- readonly / spike / executor 都受静态 native allow 约束，与项目档位、`executor.enabled` 无关。`readonlySandbox` 仍只负责沙箱收窄；executor 是写角色，不加入 `readonlySandbox.presets`（默认 `['dispatch-readonly', 'dispatch-spike']`）。

**观测与回滚**：

- `DEFAULT_DELEGATION_TOOLS` 加入 `subagent_exec`，默认 `writePolicy.delegationTools` 自动继承；用户自定义 `delegationTools` 语义不变、不被自动扩写。
- `lib/tool-calls.mjs#summarizeTurn` 在 delegation 分支前独立累计 `executorDelegations`（失败调用也计）；默认名单下同一调用 `delegations` 与 `executorDelegations` 各加 1，不计 `waitCalls` / `collectCalls`。`plugin.mjs#observeTurn` 把 `executorDelegations` 计入写行门槛并输出到新行，因此自定义名单排除它时也不会漏行；同一 `(session, turn)` 只留首行，旧观测行缺该字段 = 未记录，按未记录分析而非零。
- `executor.enabled: false` 只对所有 Agent 隐藏 `subagent_exec`，保留阶段 A 的 `dispatch_collect` / `wait_agent` 行为；0.30.1 起没有动态角色层可撤，静态 native allow 也不随此开关撤销，**不**恢复 0.29 readonly / spike 的 CUA / 委派工具面，完整恢复旧角色须退到 `0.29.0`。`waveWait.enabled` 与 executor 完全独立，只关 `waveWait.enabled: false` 时 executor 仍工作。

### 写入守卫

主控用 `write` / `edit` 写控制面名单（默认 `dispatch/`、`docs/superpowers/specs/`）之外的文件时，DSH 在工具边界拒绝**这一次**调用：模型收到 `Error: <reason>`，回合继续。纠正点因此从「回合收尾」前移到「动作之前」，零模型步进。

- **判定顺序**：① 名单内 → 放行且不写日志；② `dispatch/override.json` 有效 → 放行，日志 `reason: 'override'`；③ 否则拒绝，`reason` 为 `no-override` / `stale` / `invalid`；`mode: shadow` 只记日志（`lib/write-policy.mjs#evaluateWritePolicy`）。
- **豁免**：没有 `agent`；子代理（`session.header.origin === 'subagent'`）；工具不在 `writePolicy.tools`；参数里既无 `file_path` 也无 `path`。子代理放行是有意的——派发要的正是它在 `src` / `tests` / `scripts` 里写。
- **路径口径**：`\` → `/`、去 `./`、折叠 `..`；相对路径相对 `session.header.cwd`（创建时原始项目目录），绝对路径先转 cwd 相对，cwd 外一律视为不在名单；名单大小写不敏感，带尾 `/` 按前缀匹配，无尾 `/` 按词边界（`lib/write-policy.mjs#normalizePath`、`lib/write-policy.mjs#isAllowedPath`）。
- **override 是唯一凭据**：默认 `<cwd>/dispatch/override.json`；schema 为 `{"reason":"…","source":"…","createdAt":"…"}`，代码只校验 `reason` 非空；有效 = JSON 可解析 + `reason` 非空 + **本会话写下**（`mtimeMs >= session.header.createdAt`），新会话必须重写；取不到会话开始时间时跳过新鲜度判断（fail-open，日志 `override-unbounded`，`lib/write-policy.mjs#readOverride`）。
- **只拦 `write` / `edit` 的参数路径**：`pwsh` 里的 `Set-Content` / `Remove-Item` 不拦，只在观测口径里计为写入。
- **fail-open**：守卫内部异常一律按放行处理，日志写失败也不影响调用；拒绝串说清「拦了什么、不在哪份名单」，并给两条出路——派给执行批，或按用户明确授权先写 override 再重试（`lib/write-policy.mjs#renderDenyText`）。

### 执行工具守卫：executionGuard（0.31.0）

`full` 根代理把“主控只做控制面”落到工具边界：默认只拦 `cua_run_code`，在执行前返回一次工具错误，模型下一步应改为派给 `subagent` + `standard`（带 CUA 的子代理）或按用户明确授权写 override。它不增加提醒、模型步数或提示词正文。

- **仅 full 根代理**：子代理（`session.header.origin === 'subagent'`）全部放行；项目 `auto` / `off` 不拦；`shadow` 只写 `execution-guard` 决定日志（`project-shadow`）。`full` 下的 `write` / `edit` 仍走写入守卫。
- **按工具名匹配**：`executionGuard.tools` 默认 `['cua_run_code']`；`pwsh`、`web_fetch`、`read`、`dispatch_collect`、`subagent*` 等其它工具不拦，不解析 arguments、不猜命令文本。
- **override 同一凭据**：复用 `writePolicy.overridePath` 与 `readOverride`；本会话有效（`reason` 非空、mtime 不早于会话开始）则放行并记 `execution-guard` `allowed` / `override`；缺失 / 过期 / 非法分别拒绝并在决定日志记 `no-override` / `stale` / `invalid`。
- **配置与判定**：`lib/execution-guard.mjs#resolveExecutionGuard` 加载期校验；`evaluateExecutionGuard` 是纯判定，`renderExecutionDenyText` 给出两条出路。`writePolicy.enabled:false` 仍是写入守卫与执行工具守卫的总闸（都不注册）；`executionGuard.enabled:false` 只关闭本守卫。
- **fail-open**：守卫内部异常按放行处理；缺 `cwd`、缺 `agent`、非目标工具直接放行。决定日志新增 `kind:'execution-guard'`，只记 `tool` / `decision` / `reason` / `mode`，不记参数正文。
- **不改工具面**：没有新增工具、preset、native allow 或提示词文本；`subagent` + `standard` 的 CUA 能力保持不变。

### 完成检查点与观测

三处记录各写各的、互不回读：检查点提醒父代理验收，观测行记回合事实，决定日志记判定。

**完成检查点**：子代理 `subagent/end` 且 `stopReason === 'completed'` 才登记「待验收」，每个子代理只登记一次，失败 / 中止不登记；判定挪到父代理的 `agent/turn-stopping`。父代理已按汇报动过手 → 静默（`handled`）；子代理整个会话零写入 → 静默（`read-only`）；其余投一条 `steer`，同回合多个 pending 合并成波次消息。父代理没有 hook 作用域时回退为 settle 时 `followup`，判定顺序不变。

**回合观测行**：根代理回合只要有写入、`pwsh` 变更、派发或等待 / 收集（`writes` / `shellWrites` / `delegations` / `executorDelegations` / `waitCalls` / `collectCalls` 任一非零），收尾时往 `<cwd>/dispatch/runs/<sessionId>.jsonl` 追加一行，含 `time` / `session` / `turn` / `writes` / `files` / `shellWrites` / `failedWrites` / `delegations` / `executorDelegations` / `waitCalls` / `collectCalls`；同一 `(session, turn)` 只保留首行。正常收尾在 `agent/turn-stopping` 写；0.30.2 起 `session/event` 的 `turn/end` 再对所有根回合补写（含没有 `turn-stopping` 的 provider error / abort / blocked 回合），仍按 `lastObservedTurn` 去重，缺 `ctx.agents` 句柄时也能从已提交会话日志判定。`waitCalls` / `collectCalls` 分别统计本回合已提交的 `wait_agent` / `dispatch_collect` 工具调用数（含失败的调用），不计入 `delegations`。`executorDelegations` 统计本回合 `subagent_exec` 调用数（失败也计），默认 `delegationTools` 包含它时同一调用同时让 `delegations` 与 `executorDelegations` 各加 1，不计 `collectCalls`；自定义 `delegationTools` 排除它时 `executorDelegations` 仍独立计数并让该回合写观测行。旧观测行没有 `executorDelegations` / `waitCalls` / `collectCalls` 这些字段，分析时按「未记录」处理，不能当作零。控制面路径的写入不计入；`write` / `edit` 以失败结果为准排除，没有结果照算（回合被打断时不能把写入抹掉）；`pwsh` 命中变更动词才算 `shellWrites`，`git commit` 不计。观测行**不参与判定**，写盘失败静默吞掉（`plugin.mjs#observeTurn`、`lib/tool-calls.mjs#summarizeTurn`）。

**决定日志**：键是顶层 `log`，默认 `%TEMP%\dispatch-protocol-decisions.jsonl`，`false` 时全部不记。checkpoint 每个子代理一行（含 `reason: 'handled' | 'read-only'`）、写入守卫每次判定一行（控制面放行不写）、项目开关与升级切换各记事实，便于事后分辨「没触发」与「触发后被静默」。整波收集只记每 Agent 的 `wave-wait` 状态迁移 `applied` / `restored` / `unavailable`（按原因去重），不记录每次等待的 `status` 或消息内容，普通等待结果与消息内容不写决定日志。精简执行角色只记 `executor-visibility` 的 `applied` / `restored` / `unavailable` 状态迁移（按迁移与原因去重），初始隐藏不记日志，不记录工具调用内容；0.30.1 删除动态角色层后不再写角色层日志（旧版本日志中的历史角色行不代表现行机制）。

### 交接与多会话

模型失稳（连续空回合、`/compact` 之后丢了上下文）时不要在旧会话里硬撑：先写 `dispatch/state/<需求>.md`，再开新会话接力。模板保持最小：

```text
需求：<slug>
进行中：<批次 / 文件:行号>
下次开工：<一条命令或一次派发>
```

一个工作区同时开多个会话时，机制只兜三件事：

- **台账按需求分文件**：`dispatch/state/<需求>.md` 与 `dispatch/ledger/<需求>.md`，两处同一个 slug；只写自己需求那份。
- **开工先看 `dispatch/state/`**：同一需求已有进行中的文件时先问用户是否接手；遗留 `dispatch/state.md` 只读。
- **`dispatch/override.json` 仍是单文件**：它按 mtime 判本会话新鲜度，并行会话里 A 的直改豁免可被 B 复用；需要隔离时手动删除该文件再各自重写。

## 评审

评审是独立的一步，不是通读仓库。只审变更集，是因为一次跨切面改动的正确性挂在「这批 diff 是否满足这条需求」上，而仓库通读产不出可裁决的结论。

- **触发与节奏**：gated 需求同一需求合并判级，任一批次命中并行写或契约面就整体按 gated 处理，不得按子代理切分绕过。默认**一个变更集一个评审包、终评一次**：全部实现批落地且跑过集成命令后再派，禁止每批一评。唯一例外：被后续批次依赖的契约批，在后续批启动前做一次只读契约复核。规模轴判为轻批的批次免独立评审：子代理跑窄命令，主控复跑 + diff 自查留证。
- **输入四项**：需求原文、冻结契约、本批**白名单并集**的 diff、派发方复跑的集成结果（退出码与输出全文）。评审对象是这份 diff，**不是工作区快照**。
- **不做的部分**：不逐文件通读未改动文件；默认只回答「这批改动是否满足这条需求」。
- **全仓不变量核查**：需求本身是全局不变量（「彻底统一」「不得残留」「所有调用方」）时另开一栏：给定检索词与目录，输出命中点排除表，每个命中点标注满足或遗漏，**用户可见的遗漏判 FAIL**。
- **切片上限**：一个评审包超过 **20 个文件或 3 个契约面**才按契约面切片；跨切片一致性包只在切片确实独立时开。
- **方法**：只做 read / grep 语义核对——`git diff`、`Select-String`、程序化比对都算；禁止重跑构建 / 测试 / 集成命令。
- **不采信自述**：实现者的说明、以及它自己的测试通过，都不算证据。
- **输出**：逐条 `PASS|FAIL + 文件:行号`；全 PASS 须说明每条例子的验证方式。可以给建议，但不得改文件；裁决归派发方。改完只重开被判 FAIL 的那一片及其直接影响面。

### 只读组合：评审与 spike

评审 / 复审 / 勘察（`subagent_readonly`）与只读实测 spike（`subagent_spike`）各有自己的 preset 与工具实例：工具面与沙箱挂在结构上固定，模型路由从 0.32.0 起交给官方「子智能体」设置统一决定：

- **工具面（2026-12-19 官方 native allow 修订）**：`cordis.patch.yml` 声明两个 agent preset——`dispatch-readonly`：`dsh-tool-fs` 的 `write` / `edit` 关闭、不挂 shell；`dispatch-spike`：同样没有写工具，但**双挂** `tool-bash` + `tool-pwsh`（0.30.0 起逐字采用官方 standard 平台条件 `disabled: !!js process.platform === 'win32'` / `disabled: !!js process.platform !== 'win32'`，各平台恰好一种可用，spike 保留 shell）。两个 preset 的 `plugins:` 直接层首项各声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），静态 `config.allow` 分别为 `READONLY_NATIVE_ALLOW = [read, read_image, glob, grep]` 与 `SPIKE_NATIVE_ALLOW = [read, read_image, glob, grep, bash, pwsh]`，过滤 own + inherited 的声明与执行；未列工具（含 `cua_run_code`、全部委派 / workflow 等）在 preset root 层消失、实际调用 `UNKNOWN_TOOL`。同时注册两个 Host 全局委派工具：`subagent_readonly`（`provider: spawn` + `agentPreset: dispatch-readonly` + `modelSelection: true` + `modelDiscovery: false`）与 `subagent_spike`（同款，`agentPreset: dispatch-spike`）。评审想写文件或重跑构建时得到的是「工具不存在」，而不是沙箱拒绝。
- **无动态角色 deny（0.30.1）**：只读 / 实测组合的工具面完全由上述两类 preset 的静态 native allow 决定，过滤 own + inherited，与项目档位、`executor.enabled` 无关；0.30.0 的 Agent 级动态角色层已删除。原 `read` / `grep` / `glob`、spike 平台 shell 与只读沙箱保留，`cua_run_code` / 委派 / workflow 由 native allow 排除。
- **路由面（0.32.0 起统一官方设置）**：两个工具与 `subagent_exec` 一样不写 `agentOptions`、开启 `modelSelection: true`，由官方工具在 `startActivation` 之前解析创建路由（子会话物化前完成模型解析与校验，冷恢复优先读子会话自身日志记录的模型选择，不存在 `agent/created` 事后 `select()` 的时序差）。默认取官方「子智能体」`defaultModel`（该值独立于白名单 `enabled` 读取；未配 `defaultModel` 则继承父路由），采用该模型的默认 effort、不 pin effort；调用显式传 `provider` / `model` / `reasoning_effort` 时按官方 `allowedModels` 授权（白名单未启用时只允许父路由）。换默认模型直接在设置页改 `defaultModel`，下一次委派即生效，不用改插件文件。若个别场景确需独立钉路，可在 profile 覆盖回 `agentOptions`（见「回滚」节）。
- **沙箱面**：`readonlySandbox` 机制按子会话的 preset 记录（`header.agentPreset` / `agent-preset/selected` 事件）把命中 preset 的子代理沙箱收窄——`agent/created` 时追加一条 `sandbox/mode` 事件，幂等共存、监听顺序无关。默认收窄 `['dispatch-readonly', 'dispatch-spike']`：spike 有 shell，native allow 管不住 `echo > file` 的 shell 写副作用，沙箱是它唯一的写约束。executor 是写角色，**不加入** `readonlySandbox.presets`，沙箱继承委派时权限。
- **分工一句**：只审不跑命令用 `subagent_readonly`；要跑命令实测外部环境（版本 / 端口 / 库表 / 接口形状）用 `subagent_spike`。
- **谁必须走它**：评审、复审、勘察一律用 `subagent_readonly`；要跑命令实测的 spike 一律用 `subagent_spike`。**工具按产出物而非批次名选择**：要新建或修改任何文件的批次（含**评审修复批**）一律用普通 `subagent`——批次名含「评审/复审」不改变工具选择，拿不准时用 `subagent`（评审误走只读工具只损失一层沙箱保险；修复批误走 `subagent_readonly` 会被无写工具的 preset 整批钉死）。**label 前缀契约已退役**：不再有任何机制消费 label 前缀，派发时写不写「勘察 / 只读」都不影响工具选择与沙箱收窄（checkpoint 的只读判定走行为信号，不读 label）。
- **派发方职责**：两个组合都没有写工具——本批 diff 与集成命令输出由派发方先落盘到 `dispatch/` 再交评审读取；spike 的产物（实测契约表：事实 + 命令 + 退出码 + 输出摘录）以 final message 回传。
- **成本**：两个工具常驻所有会话（每个约数百 token/请求），是本版显式接受的取舍。
- **安装后验证**：重启 DSH → 新会话派一个「只读评审：…」任务，确认 ① 子代理工具列表里没有 write / edit / pwsh / `cua_run_code` / 委派 / workflow；② `list_agents` 能看到它；③ 尝试写文件或调用未列工具时得到「工具不存在 / `UNKNOWN_TOOL`」；④ `agent-preset/selected` = `dispatch-readonly`、子代理首请求 `request/header` 的 `provider` / `model` = 官方 `defaultModel`（未配 `defaultModel` 时为父路由；descriptor 本身不记 `agentModel` 字段）、`sandbox/mode` 末态为 `read-only`，改一次设置页 `defaultModel` 后新派子代理即跟随新值；⑤ 再派一个 spike 任务确认工具列表里有当前平台的一种 shell、无 CUA / 委派，`agent-preset/selected` = `dispatch-spike`；⑥ `verify-install.mjs` 的 `readonly-tool` / `spike-tool` / `readonly-spike-roots` / `executor-bundle` / `route-coverage` 项 PASS 或按提示 WARN。CUA 独立 prompt guidance 可能仍有残留，判据是实际 header 与调用 `UNKNOWN_TOOL`，不宣称 prompt 零残留。

### readonlySandbox：按 preset 收窄沙箱

默认 `readonlySandbox.presets = ['dispatch-readonly', 'dispatch-spike']`、`mode = read-only`（`lib/config.mjs#DEFAULT_READONLY_SANDBOX_PRESETS`）。判定键是子会话的 preset 记录，不是 label 文本；命中后追加一条 `sandbox/mode` 事件，已是目标档位则跳过、不产生重复事件。

**已知坑（spike 的 read-only 沙箱）**：spike 在 `read-only` 下写不了临时探测脚本文件，沙箱直接拒绝写盘，探测命令会失败。用内联命令（`node -e "…"` / `pwsh -Command "…"`）或把内容打到 stdout 回传；确需落盘时在 profile 层覆盖 `readonlySandbox.mode: workspace-write`——`config` 整体替换，`presets` / `enabled` 等字段要抄全。

## 配置

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关：`false` 时完全不加载——不注入提示词、不注册写入守卫、不投递任何提醒 |
| `order` | `500` | 在系统提示词中的排序（必须有限数字） |
| `rules` | 六条默认 | 非空字符串数组，整体替换默认规则 |
| `footer` | 白名单与循环批 | 追加在规则之后；`''` 关闭该段 |
| `checkpoint.enabled` | `true` | 子代理完成后是否给父代理发检查点 |
| `checkpoint.text` | 内置模板 | 覆盖检查点文案，支持 `{childId}` / `{label}` |
| `checkpoint.waveText` | 内置模板 | 波次聚合文案，支持 `{count}` / `{labels}` |
| `observation.enabled` | `true` | 是否写回合观测行（不是门禁） |
| `observation.dir` | `dispatch/runs` | 观测行目录（相对会话 cwd）；`false` 关闭 |
| `readonlySandbox.enabled` | `true` | 是否按子会话 preset 收窄沙箱 |
| `readonlySandbox.presets` | `['dispatch-readonly', 'dispatch-spike']` | 收窄哪些 preset 的子代理（非空字符串数组） |
| `readonlySandbox.mode` | `read-only` | 收窄目标档位（`read-only` / `workspace-write` / `danger-full-access`） |
| `log` | `%TEMP%\dispatch-protocol-decisions.jsonl` | checkpoint / 写入守卫 / 沙箱收窄共用的决定日志；`false` 都不记 |
| `projectSwitch.enabled` | `true` | 项目级开关总闸；`false` 时完全回到旧行为（不读标记文件） |
| `projectSwitch.path` | `dispatch/protocol.json` | 项目标记文件，cwd 相对 |
| `waveWait.enabled` | `true` | `full` 根代理是否启用整波收集 `dispatch_collect` 并隐藏 `wait_agent`；`false` 回滚到 0.28.0 的等待行为；与 `executor.enabled` 独立，关闭它不影响 executor |
| `executor.enabled` | `true` | 只控制 `subagent_exec` 的可见性：`true` 时仅 `full` 项目的精确 live 根代理可见；`false` 对所有 Agent 隐藏它，并保留独立的 `waveWait` / `dispatch_collect` / `wait_agent` 行为。不撤销 preset 的静态 native allow，不恢复 0.29 readonly / spike 的 CUA / 委派工具面；0.30.1 无动态角色层可撤，改此值不需要迁移配置 |
| `writePolicy.enabled` | `true` | 工具边界守卫总闸：`false` 时写入守卫与 `executionGuard` 都不注册（宿主没有 `ctx.tools.guard` 时静默跳过） |
| `writePolicy.mode` | `enforce` | `enforce` 拦截并返回拒绝串；`shadow` 只记日志、不拦 |
| `writePolicy.allowlist` | `['dispatch/','docs/superpowers/specs/']` | 主控可直接写的前缀（cwd 相对、大小写不敏感；尾 `/` 前缀匹配，无尾 `/` 词边界）；命中放行且不写日志 |
| `writePolicy.overridePath` | `dispatch/override.json` | 唯一豁免凭据（cwd 相对）；`reason` 非空且本会话写下才有效 |
| `writePolicy.tools` | `['write','edit']` | 守卫检查的工具名 |
| `writePolicy.delegationTools` | `['subagent','subagent_fork','workflow','subagent_readonly','subagent_spike','subagent_exec']` | 观测行复用的「已派发」工具名；自定义列表原样采用、不自动扩写，`executorDelegations` 计数独立于该列表 |
| `executionGuard.enabled` | `true` | `full` 根代理是否启用执行工具拦截；`false` 只关此守卫，写入守卫仍在；受 `writePolicy.enabled` 总闸约束 |
| `executionGuard.tools` | `['cua_run_code']` | 要拦截的 `full` 根工具名（非空字符串数组）；子代理 / `auto` / `off` 不拦，`shadow` 只记日志 |

非法配置在插件加载时直接报错，不会静默降级：`order` 非有限数字、`rules` 为空 / 非数组、`footer` 或 `checkpoint.*` 非字符串、`log` 既非非空路径也非 `false`、`observation.dir` 非非空字符串也非 `false`、`nudge` / `gates` 段出现、`writePolicy.mode` 不是 `enforce` / `shadow`、`writePolicy.allowlist` / `tools` / `delegationTools` 为空数组或含空白串、`writePolicy.overridePath` 空白、`executionGuard` 非对象 / `executionGuard.enabled` 非布尔 / `executionGuard.tools` 为空数组或含空白串、`projectSwitch` 非对象 / `projectSwitch.enabled` 非布尔 / `projectSwitch.path` 空白、`readonlySandbox` 非对象 / `readonlySandbox.enabled` 非布尔 / `readonlySandbox.presets` 为空数组或含空白串 / `readonlySandbox.mode` 不在三值档位内、`waveWait` 非普通对象 / `waveWait.enabled` 非布尔、`executor` 非普通对象 / `executor.enabled` 非布尔（错误信息含字段名）。`gates` 段已在旧版本移除：出现即加载期报错，迁移提示指向 `dispatch/runs` 与决定日志。

`writePolicy.*` / `executionGuard.*` 的键名分别由 `resolveWritePolicy({})` / `resolveExecutionGuard({})` 的叶子键定义；docs-check 的 DOC005 逐字校验配置表行首键。

## 验证

| 命令 | 期望 |
|---|---|
| `npm ci`（在 `plugins/dispatch-protocol` 执行） | 安装 `@deepseek-ai/dsh-tools` 的 devDependency 副本，exit 0；lockfile 已提交，`node_modules/` 不入包 |
| `node plugins/dispatch-protocol/test.mjs` | 全绿（fail 0、exit 0）；同时运行由它 import 的 stock 消融离线回归 |
| `node plugins/dispatch-protocol/test-stock-ablation.mjs` | 单独运行生成器 / oracle / 校验 CLI 的离线回归，全绿（fail 0、exit 0）；不启动 Host、不采真实证据 |
| `node plugins/dispatch-protocol/scripts/docs-check.mjs` | 无参扫仓库根，`fail=0`，exit 0 |
| `node plugins/dispatch-protocol/scripts/check-anchors.mjs` | 无参扫 `README.md` 与 `plugins/*/README.md`，`fail=0`，exit 0 |
| `node plugins/dispatch-protocol/scripts/docs-check.mjs --self-test` | `fail=0`，exit 0 |
| `node plugins/dispatch-protocol/scripts/verify-install.mjs --profile <profile>` | 安装副本与仓库一致；`executor-bundle` 单项（`scripts/verify-install.mjs#assessExecutorBundle`）核验 `preset-dispatch-executor` / `tool-subagent-exec` 唯一 insert、五字段无钉路、stock 组合 / 条件 shell / persona / compaction 与 executor native root / 精确 allow / 直接层唯一；`readonly-spike-roots` 单项（`scripts/verify-install.mjs#assessReadonlySpikeRoots`）核验 readonly / spike native root、name、精确 allow 与直接层唯一；`readonly-tool` / `spike-tool` 分别由 `scripts/verify-install.mjs#assessReadonlyTool` 与 `scripts/verify-install.mjs#assessSpikeTool` 核五字段无钉路；`route-coverage`（`scripts/verify-install.mjs#assessRouteCoverage`）检查 profile 覆盖是否钉路绕开官方 `defaultModel` |

`docs-check.mjs` 是插件自带的确定性检查器：纯 Node、零依赖、只读。无参时从 cwd 扫「当前事实文档」——`AGENTS.md`、`README.md`、`docs/agent/**`、`plugins/*/README.md`、`docs/superpowers/specs/**`；跳过 `docs/reviews/`、`docs/superpowers/plans/`、`node_modules/`、`.git/`、`tmp/`。检查项：

- **DOC001** 括号平衡；**DOC002** 三反引号围栏成对闭合；**DOC003** 同一表格块列数一致；**DOC004** 行内相对链接目标存在；**DOC005** 配置表行首的 `writePolicy.*` / `executionGuard.*` 必须逐字命中输入键集合。

`verify-install.mjs` 的 `executor-bundle` 单项只看 bundle 的 `cordis.patch.yml`：重复目标 insert id → `duplicate`；缺 preset/tool 块 → `missing`；工具字段错、额外 `agentOptions` / `allowedAgentPresets` / provider-model-effort-maxTokens 钉路、缺必需 stock 插件、条件 shell 偏差、persona 缺 `NEEDS_CONTEXT` / `send_message` / 回执预算 ≤2KB / `dispatch/reports/`、compaction / pruner 配置漂移、executor native root 缺失 / name 错 / 重复 / `config.allow` 不精确 → `incomplete` 且 FAIL detail 逐项点名。`readonly-spike-roots` 单项核 `preset-dispatch-readonly` / `preset-dispatch-spike` 直接层唯一 `tool-registry-native`、name 与精确 allow；偏离返回 `missing` / `incomplete` 且 FAIL detail 点名角色与原因。0.32.0 起 `readonly-tool` 与 `spike-tool` 改为核验与 executor 同款的五字段（`provider: spawn` / `toolName` / `agentPreset` / `modelSelection: true` / `modelDiscovery: false`）且无 `agentOptions` 等钉路字段，缺失或含钉路字段即 FAIL；`route-coverage` 不再比对两处钉路是否一致，而是检查 profile 的 `cordis.patch.yml` 里 `tool-subagent-readonly` / `tool-subagent-spike` / `tool-subagent-exec` 覆盖块是否含 `agentOptions`、`modelSelection: false` 或顶层 `model` / `reasoningEffort` / `maxTokens` 钉值：有才 WARN（`override-pin`），不 FAIL；仅 model-pin 退役顶层 `provider` / `model` 仍在时给 `model-pin-retired` WARN；干净时 PASS（`official-default`）。

机器判不了「这句话与它引用的代码是否一致」，所以文档批要交「断言 → 代码位置」表：表空（纯措辞 / 格式 / 排版）→ docs-check 绿即收口；表非空 → 派 1 次有界只读评审。`AGENTS.md` 与 `docs/agent/*` 属注入面，断言表强制非空。

真机口径另走临时 profile：`dsh plugin --profile <临时profile> add "link:<仓库根>/plugins/dispatch-protocol"`；无标记项目应看到 `auto` 提级提示，写 `{"mode":"full"}` 的项目再 headless 问系统提示词「派发纪律」里的六条，模型应逐条复述。

### 0.30.0 最终验收记录（历史）

> 以下是 0.30.0 当时已执行的结果与当时机制，保留原文；其中 Agent 级动态角色层已于 0.30.1 删除，历史记录不代表 0.30.1 的现行行为，也不是 0.30.1 的验收数字。

最终代码提交 `1ec19bb`（后续仅文档批）。以下为已执行结果，不承诺固定百分比：

- 离线：`test.mjs` 197/197；`docs-check.mjs` 与 `check-anchors.mjs` `fail=0`；native allow 修订独立评审 PASS。
- 安装核验：安装副本 17 个文件一致；`executor-bundle` 与 `readonly-spike-roots` 全 PASS。
- 核心 stock 111/111：executor `request/header` 13 工具 / 10919 B；readonly 4 工具 / 2284 B；spike 5 工具 / 5792 B；standard 36 工具 / 40906 B（原样本对照 41539 B）。三类 dispatch 角色 header 均无 `cua_run_code` / 未列工具，CUA 探针返回 `UNKNOWN_TOOL`；standard 上 `cordis_inspect` 可用。
- 真实执行：executor 完成真实小文件写入 + 窄断言测试，root 集成命令 exit 0，最终正文自动回传。
- 强路由 45/45：root 使用 flash；无参 executor child 以 v4-pro `completed`，证明采用官方 `defaultModel`；显式 flash 覆盖 PASS；可选负向 allowlist 未做。
- 回滚 / 静态档位 42/42：`auto` / `off` / `shadow` 下 readonly 均 4 工具；`executor.enabled:false` 时 full root 有 `dispatch_collect`、无 `subagent_exec` 与 `wait_agent`，readonly / spike 仍为 4 / 5 工具；恢复开关后 `subagent_exec` 与动态角色 deny 恢复；profile patch 逐字节恢复。所有临时 Host 已停止。
- 平台与提示词边界：Windows 实测得到 `pwsh`；Linux 只验证官方平台条件表达式与离线测试，未宣称 Linux 真机 header。CUA 独立 prompt guidance 可能仍有残留，判据是实际 `request/header` 与调用 `UNKNOWN_TOOL`，不宣称 prompt 零残留。

### 开发期 stock 消融核验（0.30.1）

这是开发期的证据工具，不是用户运行功能：生成脚本、oracle 与校验 CLI 都不随插件装载，不注册 Host 工具，不订阅会话事件，不启动 Host，也不读取用户会话；它们只处理插件源码的临时副本与已采集的离线 JSON，无新增依赖。仓内 `test-stock-ablation.mjs` 是这些纯函数、生成器与校验 CLI 的离线回归，不启动 Host，也不属于真实消融证据。

**1. 生成隔离变体：`create-stock-ablation-variant.mjs`**

```powershell
node plugins/dispatch-protocol/scripts/create-stock-ablation-variant.mjs --source <pluginDir> --variant both|native-only|dynamic-only --output <newDir>
```

- `--output` 必须是尚不存在的新目录；脚本永不写 `--source`，输出落在源目录内、参数错误、源形状漂移、读写失败或输出已存在时拒绝且不覆盖既有文件；只接受普通文件与目录，复制时跳过任意层级的 `node_modules` 与已有 `variant-manifest.json`。
- `both`：原样复制。`native-only`：旧源里把唯一角色装配行替换为无副作用的 `const refreshExecutorRoles = () => {}`，保留函数定义、refresh 列表、root visibility 与 waveWait；0.30.1 新基线已无活动角色装配时原样复制，并在 manifest 标 `alreadyNativeOnly: true`、`changeList: []`。`dynamic-only`：只删除副本 `cordis.patch.yml` 中 readonly / spike / executor 三个 preset 直接层各自的 `tool-registry-native` 节点（全文件恰三块且逐行匹配冻结形状），其余字节原样保留。
- 每个输出带 `variant-manifest.json`：`schemaVersion: 1`、`variant`、`sourceFingerprint`、`outputFingerprint`、`changeList`，新基线零改动时另有 `alreadyNativeOnly: true`。指纹为确定性 SHA-256：跳过 `node_modules` 与 `variant-manifest.json`，按相对 POSIX 路径的 UTF-16 code unit 升序，对每个普通文件依次哈希 `<pathUtf8ByteLength>:<contentByteLength>:` 加相对路径 UTF-8 字节与文件原始字节；无时间戳、绝对路径或平台信息，manifest 自身不参与指纹。因此新基线上 `both` 与 `native-only` 的源 / 输出指纹相同，但 manifest 的 `variant` 与可选标记不同。退出码：0 已生成，1 拒绝或失败，2 参数错误。

**2. 校验已采集证据：`verify-stock-ablation.mjs` 与 `lib/stock-ablation.mjs`**

```powershell
node plugins/dispatch-protocol/scripts/verify-stock-ablation.mjs <evidence.json>
```

- CLI 只接收一份已经采集好的证据 JSON，不启动 Host、不采会话、不写文件；模块 API `evaluateAblation(evidence)`（`lib/stock-ablation.mjs#evaluateAblation`）是纯离线确定性 oracle，返回 `{ status, reasons, comparisons }`。证据 `schemaVersion` 必须精确为 `1`；`hostVersion` 只接受精确的 `0.3.0-rc.4`（不做前缀、大小写或空白归一）；`platform` 必须能判定平台 shell（`win32` → `pwsh`，`linux` / `darwin` / `freebsd` / `openbsd` / `sunos` / `aix` → `bash`）；`both` / `native-only` / `dynamic-only` 三变体与每变体 readonly / spike / executor 三角色必须各出现且仅出现一次；每变体 `bundleHash` 必须是 64 位十六进制 SHA-256 形状，大小写 hex 等价。每角色仅接受 `source: 'request/header'` 的原始 `toolSchemas` / `toolNames` / `schemaBytes` 及正负向调用结果（`positiveCalls` / `negativeCalls`）；`toolNames` 与 `toolSchemas.name` 必须为非空、无重复且集合一致，`schemaBytes` 必须是非负整数且等于 `Buffer.byteLength(JSON.stringify(toolSchemas), 'utf8')`，`positiveCalls` / `negativeCalls` 必须非空、形状合法且同名不重复；缺 header、重复、冲突或形状非法一律 `INCONCLUSIVE`。
- 退出码：`0` = `PASS`，证据完整且全部符合判定门槛；`1` = `FAIL`，证据完整但不符合预期；`2` = `INCONCLUSIVE`，证据缺失 / 冲突 / 重复 / 非 header / 版本或平台不符，或输入错误。有任何 `INCONCLUSIVE` 原因时优先于 `FAIL`。缺 `request/header`、缺角色、缺探针或只有 registry 快照 / 静态 allow 名单都不能判 PASS；`comparisons[].staticAllow` 只作辅助诊断，不能替代原始 header 或作为通过证据。stdout 首行 `stock-ablation: <STATUS>`，每个原因一行 `[FAIL|INCONCLUSIVE] <code> — <message>`；输入错误写 stderr，格式同口径。生成脚本、oracle 与 `verify-stock-ablation.mjs` 被 import 时均无副作用。
- 强化后的判定门槛不再只比工具名集合：
  - **全部正负向探针**：`positiveCalls` 每条已报告记录必须 `ok: true` 且工具已在 header 声明；每角色必需正向为 readonly `read`、spike 当前平台唯一 shell（本 lab 为 `pwsh`）、executor `read` 与 `write`；缺必需正向为 `INCONCLUSIVE`，已报告正向失败或未在 header 声明为 `FAIL`。`both` / `native-only` 每角色必须记录 `cua_run_code` / `lab_unlisted` / `workflow` / `todo_write` 四条负向，全部 `code: 'UNKNOWN_TOOL'`、`ok !== true` 且不得出现在 header；`dynamic-only` 每角色必须实际成功执行 `cua_run_code` 与 `lab_unlisted`（`ok: true` 且被 header 声明），`workflow` / `todo_write` 仍须 `UNKNOWN_TOOL` 且未声明；缺必需负向为 `INCONCLUSIVE`，结果不符为 `FAIL`，任何 `ok: true` 与 `code: 'UNKNOWN_TOOL'` 同时出现即 `FAIL`。
  - **shell 与 header 禁用声明**：spike / executor 的 header 必须恰有一个平台 shell 且等于预期（缺失、多个或非预期均为 `FAIL`）；`both` / `native-only` 的 header 声明任一负向探针工具、或 `dynamic-only` 声明 `workflow` / `todo_write` 均为 `FAIL`。
  - **删除门槛（both 对 native-only，逐角色）**：工具集合相等（顺序无关）；完整 `toolSchemas` 按 `schema.name` 对齐后用 `isDeepStrictEqual` 深比较相等（数组顺序无关）；`schemaBytes` 相等；正向与负向调用结果摘要按 name 对齐比较 `ok` 与归一 `code` 相等（忽略 `outputExcerpt` / `filePath` / `fileContent` 等变体特定字段）。任一不等即 `FAIL`。`dynamic-only` 至少一个角色 header 实际含 `cua_run_code`，用来复现静态 allow 与动态层差异，否则 `FAIL`。
  - 任何一项不满足只判 `FAIL` / `INCONCLUSIVE`，不据此删代码；静态 allow 名单只作辅助诊断，不能替代原始 header 证据。

**3. rc.4 实测范围与结论**

2026-12-19 主控以实际校验器评估旧三变体已采集证据，结论 `PASS`；其后在保留的 rc.4 隔离 lab 中对当前工作区 0.30.1 原样源码重新采集最终证据，三角色新采结果与旧 `both` / `native-only` 原始 schema 逐字节一致，结论同样 `PASS`。范围仅限公开 SDK rc.4 隔离 lab 的三角色工具面 / 调用消融与下面列出的 root 头可见性，不随包分发，也不宣称时间、token 或质量上的节省。

记录（均为工作区文件，不随插件包分发）：旧三变体 live notes / evidence 为 `dispatch/stock-ablation-live-notes.md` 与 `dispatch/stock-ablation-live-evidence.json`；最终 0.30.1 新采为 `dispatch/stock-ablation-final-notes.md` 与 `dispatch/stock-ablation-final-evidence.json`（90489 bytes，SHA-256 `2A7B7FACD181B6B43B16E740795934FDE784E4A66951D18D54A3F06980FFC661`），旧 evidence 只作 schema 对照 oracle、未修改；独立原始复核见 `dispatch/stock-ablation-raw-audit.md`。

- 环境：公开 `@deepseek-ai/dsh-sdk-client@0.3.0-rc.4` 与同版本 npm `@deepseek-ai/dsh@0.3.0-rc.4`（Windows / win32，便携 Node v24.22.3），隔离 `DSH_HOME`、workspace、独立 profile 与临时 dispatch 变体包；模型侧是公开 `LlmAdapter` 注册的确定性 `lab-fake` 测试 adapter，不是真实模型、也不需要真实凭据。
- 旧三变体 `both` 与 `native-only`：0.30.0 源码上 readonly / spike / executor 的实际 `request/header.tools` 原始定义逐字节等价，工具名与 `schemaBytes`（2284 / 5792 / 10919）逐项相同；正向调用成功（executor 的 `read` 与 `write` 双正向均成功），负向调用结果一致。`native-only` 只停用角色动态层，故在 native allow 正常覆盖时，动态层对这套实测声明 / 执行面无观测增量。
- 旧 `dynamic-only`：去掉三个 preset 的 native allow 后，`cua_run_code` 与全局未列 fixture `lab_unlisted` 在三角色 header 中均出现且实际执行成功（`isError=false`，`schemaBytes` 2896 / 6404 / 11531）；`workflow` / `todo_write` 在全部变体都不存在。动态黑名单既不能隐藏 own-scope 工具，也漏掉未列工具；这复现了两层差异，不证明动态层本身更安全。
- 最终 0.30.1 新采：在保留的 lab 新建 `final-out` 与三个 `final-*` profile，对采集时的当前工作区 0.30.1 原样源码（`dispatch-protocol@0.30.1`）重新启动真实 Host、运行真实工具管道并新采公开订阅原始通知，不以旧证据充当新结果。三角色实际 `request/header.tools` 与旧 `both` / `native-only` 原始 schema 逐字节相同（`schemaBytes` 仍为 2284 / 5792 / 10919，完整 schema 深比较也相等，且 header 与 adapter 实际请求 `options.tools` 一致）；正向 readonly `read`（`LAB_READ_OK`）、spike `pwsh`（stdout `LAB_SPIKE_OK`、`isError=false`）、executor `read` 与 `write`（实际新建 22 bytes 文件，内容 `LAB_WRITE_OK original\n`）均成功；三角色四条负向 `cua_run_code` / `lab_unlisted` / `workflow` / `todo_write` 全部 `UNKNOWN_TOOL`。三个运行命令 exit 0、`closed: true`、`stderrTail` 为空，Host 全停证明 `matchingHostCount=0`。
- root 头可见性：三种配置的 `request/header` 已实测。默认 `full` 有 `dispatch_collect` 与 `subagent_exec`、无 `wait_agent`（root 37 工具）；`executor.enabled=false` 有 `dispatch_collect`、无 `subagent_exec` 与 `wait_agent`（36 工具）；`waveWait.enabled=false` 无 `dispatch_collect`、有 `subagent_exec` 与 `wait_agent`（37 工具）。后两者为 header-only，spawn 0 子代理，只证明 root 头可见性。root visibility 撤销与 waveWait 的 `wait_agent` deny 是白名单外独立机制，本补丁未修改其运行代码；上述实测不等价于整套旧降级矩阵，也不是官方 Desktop CUA 证据。
- 独立原始复核：未参与实现 / 采集的独立只读代理（`subagent_spike`，不写文件、不启动 Host）从公开 SDK 原始通知独立复算，详见 `dispatch/stock-ablation-raw-audit.md`：旧三变体与最终 original 各 175 条通知、4 个 request/header，executor-off / wavewait-off 各 20 条、仅 root header；独立重算 `both` / `native-only` 三角色完整 schema 深相等且 UTF-8 字节相等，最终 original 与二者逐角色相等；独立配对原始 tool/call 与 tool/result，四个完整运行各 19/19 一对一；原始 adapter-requests 与 header tools 50/50 深相等且字节相等；final root 三种原始 header 与上一条一致；六个冻结 bundle / profile 副本与证据 bundleHash / source 指纹重算一致，36 个 rawEvidence 文件大小 / SHA-256 一致。这是原始记录内部一致性复核，不是独立重跑 Host，也不证明记录不可伪造。
- source 指纹时点：采集后仓内唯一 source 漂移为开发期 oracle 强化（`lib/stock-ablation.mjs`，即上节判定门槛）；`plugin.mjs`、`cordis.patch.yml`、`lib/executor.mjs` 等其余 12 个运行文件与 final 冻结副本逐字节一致，且该 oracle 不被插件运行时 import，不推翻原始 header / 调用结论；但最终证据记录的 source 指纹（canonical runtime fingerprint `F28EDC30807E6D85EF1A6E84BC756B814C5F4AB13B736F8B8AB45D07320DE6D9`）只代表采集时点，不代表之后仓内源码的实时指纹。
- 边界：`cua_run_code` 是测试用 own-scope fixture（经公开 `createScope(agent.ctx, agent)` 与 `scope.ctx.tools.register` 注册，不操作桌面、schema 自定义），**不是**官方 Windows CUA 原生 provider；本证据不是 Electron Desktop Host 证据，也不是真实模型自然产生的调用，不宣称全平台、未来宿主版本、其它 provider 或官方 Desktop CUA 同样成立。

### 0.30.2 / 0.31.0 离线验收记录（2026-12-20）

- `0.30.2`：回归覆盖 `session/event` 的 `turn/end` 补写正常 / provider error / abort 回合、正常回合去重、无 `ctx.agents` 句柄、子会话跳过；`dispatch_collect` 的 `message` 渲染文案与工具 description 断言。
- `0.31.0`：回归覆盖默认 `executionGuard = {enabled:true, tools:['cua_run_code']}`、full 根拒绝文案与 `execution-guard` 决定日志、子代理 / `auto` / `off` / `shadow` 行为、`executionGuard.enabled:false` 与 `writePolicy.enabled:false` 回滚、有效 / stale / invalid override、`pwsh` / `web_fetch` / `read` 不受影响、配置加载期校验。
- 主控实际执行：`node plugins/dispatch-protocol/test.mjs` → `tests 242 / pass 242 / fail 0`；`docs-check.mjs` → `files=48 fail=0`；`docs-check.mjs --self-test` → `pass=21 fail=0`；`check-anchors.mjs` → `files=5 fail=0`。这是离线 harness 证据，不代表真实 Desktop CUA 已验收。

### 0.32.0 离线验收记录（2026-12-23）

- `node plugins/dispatch-protocol/test.mjs`：`tests 242 / pass 242 / fail 0`（含 stock 消融离线回归；`test-stock-ablation.mjs` 中 `dynamic-only` 行号期望随 `cordis.patch.yml` 五字段化同步更新为 `[56,59] / [104,107] / [166,169]`）。
- `node plugins/subagent-model-pin/test.mjs`：`tests 47 / pass 47 / fail 0`（覆盖三类 dispatch 工具在 `defaultModel` 命中、显式路由 == 父路由、`defaultModel` 未配、profile 回滚钉路四种场景下 model-pin 均不覆盖、不读 `defaultRoute`、不误告警）。
- `docs-check.mjs`：`files=49 fail=0`；`docs-check.mjs --self-test`：`pass=21 fail=0`；`check-anchors.mjs`：`files=5 fail=0`。
- 本机 desktop 安装核验（2026-12-23）：清理 profile 里旧的 `tool-subagent-readonly` / `tool-subagent-spike` 两段 `agentOptions` 覆盖后，用本地目录链接安装 `subagent-model-pin@0.8.0` 与 `dispatch-protocol@0.32.0`（`link:` 指向仓库目录，HMR 即时生效）；`verify-install.mjs --profile desktop` **11/11 全 PASS**（0 WARN / 0 FAIL）。
- 真机冒烟（同一运行中的 Host，`cordis_inspect` + 会话持久化日志核验）：`Tool.listTools` 中 `subagent_readonly` / `subagent_spike` 已带 `provider` / `model` / `reasoning_effort` 可选参数，`list_subagent_models` 仍只有一份。从父路由为 `kimi-coding/k3.2-flash` 的根代理分别无参派出 `subagent_readonly` 与 `subagent_spike`：两者 `model/selection` 与首个 `request/header` 均为官方 `defaultModel`（`opencode-go/deepseek-v4.1-flash`、无钉 effort），各只有一条 `model/selection`（model-pin 未追加覆盖），`sandbox/mode` 末态均为 `read-only`，工具数分别为 4 / 5，`turn/end` 均 `completed`，正确回传探针串。边界：尚未做一次完全退出 DSH 后的冷启动复核（留待用户下次手动重启后进行；本机 profile 依赖现为 `link:` 本地链接，切回 Git URL 安装见升级节）。

### 0.33.0 离线验收记录（2026-12-25）

- `node plugins/dispatch-protocol/test.mjs`：**tests 244 / pass 244 / fail 0**（含 stock 消融回归；更新 `AUTO_TEXT` hash、business 长度区间、default 规则 delta、native root 行号 `[106, 109]` / `[169, 172]`；新增回执预算、长文落盘、强受益门槛、成本锚点、persona 文本与 `verify-install` 回执检查回归）。
- `node plugins/subagent-model-pin/test.mjs`：**tests 47 / pass 47 / fail 0**（本版未改模型路由，仅作配套回归）。
- `node plugins/dispatch-protocol/scripts/docs-check.mjs`：`files=50 fail=0`；`docs-check.mjs --self-test`：`pass=21 fail=0`；`check-anchors.mjs`：`files=5 fail=0`。
- 本机 desktop 安装核验：profile 用 `link:` 指向仓库，包版本已随 `package.json` 为 **0.33.0**；`verify-install.mjs --profile desktop` **11/11 全 PASS**（`installed 0.33.0 = 仓库 0.33.0`、22 个文件与 installed 一致、五字段路由 / native allow / executor persona 回执与报告路径检查通过）。
- 证据边界：**尚未做一次完全退出 DSH 后新会话的真机冒烟**；当前运行中的会话按会话冻结的旧提示词，新文本要在新会话（或重启后新会话）才注入。回执预算与长文落盘是提示词约定，不能用离线测试证明模型实际遵守率。

## 已知坑

- **系统提示词改动会影响 KV 缓存前缀**：`order` 与正文变化会让后续请求失去前缀复用；规则固定后不要频繁改。
- **section 名重复会报错**：同一 profile 只能挂一个 `dispatch-protocol`；改配置用同 id 覆盖，不要重复插入。
- **守卫只覆盖两个面，不是所有执行面**：硬拦截只有根代理 `write` / `edit` 的参数路径越界，以及 `full` 根代理的 `executionGuard.tools`（默认 `cua_run_code`）；`pwsh` 里的 `Set-Content` / `Remove-Item`、`git` 操作、`web_fetch` 与其它工具都不拦，只在观测口径里计为写入。
- **executionGuard 按工具名匹配，不是沙箱**：只检查 `executionGuard.tools` 中的名字；它不会解析 CUA 代码或其他工具参数，不自动改派子代理，也不阻止子代理 standard 使用 CUA。`writePolicy.enabled: false` 会一并关闭它；只想关新守卫用 `executionGuard.enabled: false`。
- **整目录清理 `dispatch/` 会删掉项目激活文件**：`dispatch/protocol.json` 是档位/策略的唯一真相；`Remove-Item -Recurse dispatch`、`rm -rf dispatch`、`git clean -fdx` 会把项目降回 `auto`，控件随即显示「未激活」。清理工件时逐文件删除并保留该文件；误删后在该项目执行 `/dispatch init`（或点控件「激活」）重建，原手写字段会丢。
- **只识别 `file_path` / `path`**：参数里两个都没有时守卫直接放行，观测行按「未知路径」计数。
- **fail-open**：守卫内部异常按放行处理、日志写失败不影响调用；检查点判定与投递异常同样吞掉——「没提醒」不等于「没问题」，补救只能看决定日志。
- **回执预算与长文落盘是提示词约定（0.33.0）**：宿主不截断完成通知，插件也不拦截 `parent delivery`；子代理仍可能发回超长回执或主控仍直接写长契约。判据是实际 `request/header` / 会话日志里的回执与写工具参数；不遵守时按派发词判回执不合格、要求压缩或改用报告文件，但不阻塞任务。完整证据留在 `dispatch/reports/`，不因压缩回执而丢失。
- **override 是文件不是散文**：正文里写「豁免」「直接做」彻底无效；每会话有效、新会话必须重写；它仍是单文件，并行会话可互相复用；取不到会话开始时间时跳过新鲜度判断（日志 `override-unbounded`）。
- **记账在 TEMP 里**：`log` 默认落系统临时目录，不随仓库版本化；要长期留档就把路径指到固定位置，或写 `false` 全关。
- **观测计数与守卫是两套口径**：观测行按去重路径计、失败写入不计；检查点的只读判定按调用名、尝试即算（失败或被拒也算执行类）；守卫只看参数路径，不解析 `pwsh`。
- **控件只读默认标记路径**：浏览器控件拿不到 profile 的配置，读路径硬编码为 `dispatch/protocol.json`，丢弃 `projectSwitch.path`。自定义了该字段的项目**以 `/dispatch` 为准**；控件的显示会一直是「未激活」，点激活写的是自定义文件，控件仍读不到。
- **auto 没有兜底**：默认档只注入提示，模型漏问就等同无纪律；需要「保证不裸奔」的项目显式写 `{"mode":"full"}`。
- **升级工具依赖宿主工具面**：0.27.0 静态 import `@deepseek-ai/dsh-tools/pipeline` 的 `AgentToolRegistry`，并要求 `ctx.tools.include` 可用。模块解析失败会让整个插件行加载失败（stock 冒烟阻断项，`engines.dsh` 只能挡版本、不保证解析）；`include` 或 `registry.register` 抛错时只放弃升级工具并 warn，提示段、写入守卫、检查点、只读沙箱继续工作，模型可请用户点 dock 或输入 `/dispatch full`。插件**不会**退回无条件的 `ctx.tools.register`。
- **整波收集只在能力齐全的 `full` 根代理生效**：缺 `subagents` / `rootOf` / `waitForTreeWork` / Agent 级 `tools.restrict` 或 collect 注册失败时严格降级，不暴露 `dispatch_collect`、保留 `wait_agent`；`auto` / `off` / `shadow` 与子代理永远不提供 `dispatch_collect`，也不因本机制隐藏工具。
- **已 capture 的步骤不追改**：工具面变化从下一步生效；宿主先撤回已声明工具时旧调用可能返回 `UNKNOWN_TOOL`，这是宿主边界；已捕获的 `dispatch_collect` 若仍被分发，在切出 `full`、关闭 `waveWait` 或在子代理上执行后会得到清晰错误，不会继续等待。
- **观测行依赖已提交的 `turn/end`**：0.30.2 起 provider error / abort / blocked 等没有 `agent/turn-stopping` 的根回合，会由 `session/event` 的 `turn/end` 从已提交日志补写；正常回合仍不重复。进程崩溃、强杀等连 `turn/end` 都未提交的回合仍可能缺行；缺行不能证明本回合 `waitCalls` / `collectCalls` 为 0。
- **executor 可见性不是绝对边界**：本段只针对 `subagent_exec` 的动态 root visibility；工具面本身由三类 preset 的官方 `tool-registry-native.allow` 静态过滤 own + inherited。root visibility 只撤销自己保存的 Agent 级 deny；`restrict` 缺失或抛错时 fail-open（warn + `unavailable` 去重，官方全局注册的 `subagent_exec` 可能仍可见），`rootOf` 缺失 / 失败时保持隐藏并记 `unavailable`；其他插件在同一 Agent scope 直接注册同名工具、以及宿主已经 capture 的步骤都不会被追改，实际 request / header 工具表才是真相。`agent/disposed` 与卸载会释放本机制保存的 disposer 并清 Map，第三方 restriction 不动。
- **executor 是精简工具面，不是第二个沙箱**：静态 official native allow 是三类 dispatch preset 的固有属性：readonly `[read, read_image, glob, grep]`、spike `[read, read_image, glob, grep, bash, pwsh]`、executor `EXECUTOR_REQUIRED_TOOLS + bash + pwsh`，过滤 own + inherited 的声明与执行，在 `auto` / `off` / `shadow` 与 `executor.enabled:false` 下同样生效。0.30.1 起它就是角色工具面的唯一来源，没有 Agent 级动态角色层叠加；`executor.enabled` 只控制 `subagent_exec` 可见性，root 与 `standard` 子代理仍按各自 preset 工作。executor 不加入 `readonlySandbox.presets`，是写角色、沙箱继承委派权限；不要把它当只读角色或替代写入守卫与评审。
- **勿依赖 stock 提示扩面**：`tool-subagent-control` 的 stock identity context 仍可能在提示中提 `list_agents`，但 executor 的 `list_agents` / `wait_agent` 不在 `EXECUTOR_NATIVE_ALLOW` 中，由静态 native allow 从工具声明与执行面排除，实际 request/header 与调用结果 `UNKNOWN_TOOL` 为准；不要为它造专用包装。CUA 独立 prompt guidance 可能仍有残留，判据同为实际 request/header 与调用结果 `UNKNOWN_TOOL`，不宣称 prompt 零残留。缺任一必需工具或需要特殊能力时子代理停报 `NEEDS_CONTEXT`，由主控显式改 `standard`；缺 `read_image` 这类宿主共享能力时切 `standard` 也未必恢复，子代理必须停报，不能宣称回退解决了环境缺失。
- **三类 dispatch 工具路由都不在仓库钉死（0.32.0 起）**：`tool-subagent-exec`、`tool-subagent-readonly`、`tool-subagent-spike` 都没有 `agentOptions` / `allowedAgentPresets`，默认采用官方 `defaultModel`（未配继承父路由），显式路由走官方授权选择；三者 `modelDiscovery: false`，所以 `list_subagent_models` 仍由原 `subagent` 实例提供。要改默认模型用官方设置页，不要在 bundle 或 profile 随手加 provider / model / effort / maxTokens 钉路（bundle 加钉路会被 `executor-bundle` / `readonly-tool` / `spike-tool` FAIL；profile 覆盖加钉路会被 `route-coverage` WARN 提醒）。
- **两个开关与两套计数不要混用**：`waveWait.enabled` 与 `executor.enabled` 独立，状态表、disposer 与决定日志互不共享；`executor.enabled: false` 仍保留阶段 A 的 `dispatch_collect` / `wait_agent` 行为，`waveWait.enabled: false` 时 executor 仍工作。`executor.enabled: false` 只对所有 Agent 隐藏 `subagent_exec`，保留独立的 `waveWait` 行为；0.30.1 起没有动态角色层可撤，静态 native allow 不随开关撤销，也**不**恢复 0.29 readonly / spike 的 CUA / 委派工具面；完整恢复旧角色须退回 `0.29.0`。自定义 `delegationTools` 不会被自动加入 `subagent_exec`；即便列表排除它，`executorDelegations` 仍独立计数并触发观测行；同一 `subagent_exec` 调用在默认名单下同时计 `delegations` 与 `executorDelegations`，失败也计，不计 `collectCalls`；旧观测行缺这些字段按「未记录」处理，不是零。
- **`dispatch_collect` 超时不取消子代理**：它只结束本次等待，子代理继续运行；默认等待 15 分钟，`timeout_ms` 可设 10000–3600000。等待范围是当前根代理的整棵子树，同根多个无关波次会一起等；收到用户或子代理消息会提前返回，输入仍留在 inbox，插件不 claim、不 remove。
- **Linux 真机 header 未验**：0.30.0 当时的真机验收在 Windows 上实测得到 `pwsh`，Linux 只验证官方平台条件表达式与离线测试；0.30.1 的消融证据同样只来自 Windows（win32）的公开 SDK rc.4 隔离 lab，不宣称 Linux 真机或官方 CUA provider header 已实测。可选负向 allowlist 用例也未做。
- **无会话 / 会话未就绪时不显示控件**：该槽要求会话已打开且输入态就绪——还没选 / 建会话、会话打开中、打开失败时整行不渲染，属预期；空白新会话也算就绪；`/dispatch` 在这些状态下始终可用。
- **profile 插件不支持热加载**：装完必须重启 DSH；`dsh plugin update` 失败可能留下半残目录（被打开的子目录进入 delete-pending），只能重启 Windows 清——先完全退出 DSH 再 update。
- **旧 profile 的手写 `agentOptions` 覆盖会盖过统一默认**：从 0.31.0 或更早升级上来时，如果 profile 的 `cordis.patch.yml` 里还留着按旧文档写的 `tool-subagent-readonly` / `tool-subagent-spike` 覆盖段（`modelSelection: false` + `agentOptions`），profile 层优先且 `config` 整体替换，readonly / spike 会继续跑旧钉路、不读 `defaultModel`。修法见「从 0.31.0 升级到 0.32.0」：删掉整段覆盖（或改成五字段）。子代理默认路由的唯一真相源是官方「子智能体」设置的 `defaultModel`；model-pin 0.6.0 起顶层 `provider` / `model` 被运行时忽略，`verify-install.mjs` 对旧字段只给一条退役提示，**不要求保留**。model-pin 0.8.0 已把三类 dispatch 工具纳入「官方直管、一律保留」名单；仍用旧版 model-pin（≤0.7.0）时见升级节的已知边界。
- **spike 的 read-only 沙箱写不了临时文件**：见「readonlySandbox」节的已知坑；用内联命令或 stdout 回传，确需落盘走 profile 覆盖 `mode: workspace-write`。

## 回滚

- 临时停用：插件页关掉组合包，或在 profile 的 `cordis.patch.yml` 给该行加 `disabled: true`；重启 DSH 后规则段、写入守卫、检查点全部消失。
- 回滚 0.33.0 的提示词行为：退回 0.32.0 安装副本并重启 DSH；无新配置字段、无 profile 迁移。它在旧会话里按会话冻结的文本继续有效，新会话改用 0.32.0 的原文案。若只想恢复其中一项，可在 profile 同 id 的 `config` 里整体覆盖 `rules` / `footer`（`rules` 是整体替换，不是深合并）。
- 只关闭 0.31.0 的 full 根执行工具守卫：在 profile 的 `cordis.patch.yml` 同 id `config` 抄全字段后加 `executionGuard: { enabled: false }`，重启 DSH 生效；写入守卫和其它机制不变。项目级临时退出用 `/dispatch auto` 或控件降档。
- 只回滚 0.29.0 的整波收集：在 profile 的 `cordis.patch.yml` 给 `dispatch-protocol` 行的 `config` 加 `waveWait: { enabled: false }`（`config` 整体替换，抄全 `enabled`、`order`、`writePolicy`、`checkpoint` 等字段），重启 DSH 后 `dispatch_collect` 隐藏、`wait_agent` 保留，回到 0.28.0 的等待行为；规则段仍含等待条款，但工具不可用时按规则直接结束回合等完成事件。0.30.x（含 0.30.1）的 executor 独立于此开关，仍继续工作。
- 只关闭 executor 的 `subagent_exec` 可见性（0.30.0 / 0.30.1 通用）：在 profile 的 `cordis.patch.yml` 给 `dispatch-protocol` 行的 `config` 加 `executor: { enabled: false }`（`config` 整体替换，抄全 `enabled`、`order`、`writePolicy`、`checkpoint`、`waveWait` 等字段），重启 DSH 后 `subagent_exec` 对所有 Agent 隐藏，阶段 A 的 `waveWait` / `dispatch_collect` / `wait_agent` 行为保留。**它不撤销** 三类 preset 的静态 `tool-registry-native.allow`，所以 readonly / spike 仍没有 CUA / 委派 / workflow 面，也不是完整恢复 0.29 角色工具面。把 `enabled` 恢复为 `true` 即重新启用可见性。0.30.0 上同一开关还会撤销其三类动态角色 deny；0.30.1 已删除该层，没有额外角色状态可撤，行为只限于上述可见性，且不需要迁移配置。
- 只读 / spike 的收紧没有配置回滚开关：三类 preset 的静态 `tool-registry-native.allow` 不随 `executor.enabled: false` 撤销，也不存在可关闭它的配置；要让 readonly / spike 恢复 0.29 的 CUA / 委派工具面，只能退到 `0.29.0` 安装副本（0.29 没有 native allow、`subagent_exec` / `dispatch-executor`）。0.30.1 本身不需要迁移配置，保留默认即可。
- 只退只读评审：给 `preset-dispatch-readonly` / `tool-subagent-readonly` 两行加 `disabled: true`；单关沙箱收窄用 `readonlySandbox: { enabled: false }`。
- **恢复某个角色的独立钉路（0.32.0 回滚路由，不退版本）**：在 profile 的 `cordis.patch.yml` 按工具 id 整段覆盖（`config` 整体替换、字段抄全含 `name`）。以 `tool-subagent-readonly` 为例：

  ```yaml
  - id: tool-subagent-readonly
    name: "@deepseek-ai/dsh-tool-subagent"
    config:
      provider: spawn
      toolName: subagent_readonly
      agentPreset: dispatch-readonly
      modelSelection: false
      agentOptions:
        provider: deepseek-official
        model: deepseek-flash
  ```

  宿主规则是 `agentOptions` 优先于 `defaultModel`（`dsh-tool-subagent/src/index.ts` 的 `settingsDefaultRoute` 在 `config.agentOptions` 指定 `provider`/`model` 时不读官方默认），所以钉路立即生效且不 pin effort（需要 `reasoningEffort` 可在 `agentOptions` 内加）；spike 同理改三处 id / `toolName` / `agentPreset`（`tool-subagent-spike` / `subagent_spike` / `dispatch-spike`）。model-pin 0.8.0 对能匹配到委派 `tool/call` 的非 fork 调用一律保留，不会再覆盖这个钉路。`verify-install.mjs` 的 `route-coverage` 会对此给 `override-pin` WARN——这是刻意回滚的预期提示。删掉这段覆盖即恢复跟随官方 `defaultModel`；重启 DSH 后新会话生效。
- 停用 spike：profile 同 id 覆盖 `tool-subagent-spike` 与 `preset-dispatch-spike` 两段各加 `disabled: true`（或删除这两段覆盖行退回 bundle 默认）。
- 退到旧版本（含 0.28.0）：用对应旧提交的 Git 地址重新安装（本仓库不发 npm 包）；旧配置里的 `gates` 段要先删掉，否则加载期报错。从 0.29.0 退回 0.28.0 时，旧版本不识别 `waveWait`，建议同时从 profile 的 `config` 中删掉该字段；回滚后应确认根代理的 `wait_agent` 重新可见、`dispatch_collect` 消失。
- 从 0.30.1 退回 0.30.0：用 0.30.0 的旧提交重新安装并重启 DSH。两版配置字段、默认值、schema 相同，无需迁移 profile，也不要删 `executor` 或其他字段；回滚只会恢复经 rc.4 隔离 lab 消融证明冗余的三类 Agent 级动态角色层（readonly / spike / executor 的 inherited deny 与 `executor-role` 决定日志），不会因此获得实测中缺失的 own-scope 或未列工具拦截能力。**0.30.1 本身不需要迁移配置**；仅当退回 0.29.0 时才按下一条清理手写字段。
- 从 0.30.x（含 0.30.0 / 0.30.1）退回 0.29.0：用旧提交重新安装；旧版本不认识 `executor` 字段与 `subagent_exec` / `dispatch-executor` 两条 insert，也没有三类 preset 的 `tool-registry-native` 静态 allow，建议同时从 profile 手写的 `config` 中删掉 `executor` 字段；回滚后确认 full 根代理不再有 `subagent_exec`，native allow 与动态角色层都不存在（0.30.1 本来就没有动态层，readonly / spike 恢复 0.29 旧角色工具面），且阶段 A collect 行为仍正常。
- 从 0.27.0 回滚到 0.26.0：只恢复旧行为并接受已知缺陷——`{ when }` 在 DSH 0.3 被静默忽略，`ctx.tools.register` 退化为无条件注册，升级工具可能在 `off` / `shadow` / `full` 与子代理上仍可见（`execute` 的 auto 守卫仍拒绝非 auto 切换，不会真的写错档）。回滚后在 README 与台账标注「该版本在 DSH 0.3.x 上有已知可见性故障」，不要把它描述成可用修复。
- 回滚只需重启 DSH，不改用户项目；`dispatch/` 下的台账与观测文件可保留。

## 版本历史

| 版本 | 要点 |
|---|---|
| `0.33.0` | 根上下文减负与 auto 升级校准：三类 dispatch preset 的 persona 与 `DEFAULT_RULES` / `BUSINESS_RULES` 的既有条款加入回执预算（执行/验证 ≤2KB，完整证据落盘 `dispatch/reports/`；只读评审/实测 ≤8KB，PASS 一行一条、FAIL 逐条证据与行号）与主控上下文卫生（契约只写跨批增量、需求全文只读一次、契约/规划 >20KB 交规划子代理落盘 `dispatch/contracts/` 或 `dispatch/briefs/`、派发词 >4KB 只发路径与差异）。`AUTO_TEXT` 增加 3–10 倍 token 成本锚点与强受益门槛（多个并行写批 / 生产数据、迁移、权限、资金风险需独立评审兜底 / 用户明确要求可追溯；仅触及契约面不再单独成立），并明确评审不能替代真机/E2E。仍六条规则，无新工具、配置字段、依赖或迁移；不改 native allow、写入守卫、沙箱、模型路由；自定义 `rules` / `footer` 不被覆写。 |
| `0.32.0` | 三类委派工具模型选择统一沿用 model-pin 模式、交给官方「子智能体」设置：`tool-subagent-readonly` 与 `tool-subagent-spike` 从 `modelSelection: false` + `agentOptions`（`deepseek-official/deepseek-flash` 钉路）改为与 `tool-subagent-exec` 相同的五字段（`modelSelection: true`、`modelDiscovery: false`、无 `agentOptions`）——默认路由取官方 `defaultModel`（未配继承父路由、取模型默认 effort），显式路由受官方 `allowedModels` / 父路由授权约束，不再 pin 仓库级 provider/model/effort。preset 工具面（native allow）、`readonlySandbox` 沙箱收窄、`subagent_exec` 可见性与 `config` schema 全部不变；`DEFAULT_FOOTER` 归属句同步（规则与 `AUTO_TEXT` 不动）。`verify-install` 的 `readonly-tool` / `spike-tool` 改核五字段无钉路（新增 `assessReadonlyTool` 与共用五字段检查），`route-coverage` 改为 WARN 级检查 profile 覆盖是否用 `agentOptions` / `modelSelection: false` 绕开 `defaultModel`（修掉 `roles-migration` 里「默认路由改用顶层 provider/model」的过时指引）。行为 / 默认值变更升 minor；profile 里旧的 readonly / spike 手写钉路覆盖需删除或改五字段才跟随官方设置（迁移与回滚见正文）。配套 `subagent-model-pin` 0.8.0 同步避免覆盖显式路由与误告警。 |
| `0.31.0` | 新增 `executionGuard`（默认 `{enabled:true, tools:['cua_run_code']}`）：`full` 根代理直接调用 `cua_run_code` 在执行前被 `ctx.tools.guard` 拒绝，拒绝串给出派给 `subagent` + `standard` 或写 `dispatch/override.json` 两条出路；`auto`/`off` 与全部子代理放行，`shadow` 只记 `execution-guard` 日志；复用 `readOverride` 新鲜度规则。`executionGuard.enabled:false` 只关此分支；`writePolicy.enabled:false` 仍为工具边界守卫总闸。不新增提示词 / preset / 模型工具，不改 native allow 或 `subagent_exec`；离线回归与文档检查见对应版本记录。 |
| `0.30.2` | 补丁版，修复两个真实 full 会话暴露的问题：① 宿主的 `agent/turn-stopping` 只在正常路径触发，provider error / abort / pre-step blocked 回合直接写 `turn/end`，导致 `dispatch/runs` 漏行；改为同时订阅 `session/event` 的 `turn/end` 由已提交日志补写观测行，同一 `(session, turn)` 仍只保留首行，不需要 live agent 句柄。② `dispatch_collect` 收到挂起消息时，旧提示让模型「先处理该消息」，但消息实际要到宿主投递后才进模型上下文，模型因此在同一回合连续两次零秒 collect；新提示明确先停止调用工具、等宿主投递后再处理、不要立即再次调用 `dispatch_collect`，工具描述同步。无配置字段 / 工具名 / 参数 / 输出枚举 / 默认值变化，升级无需迁移 profile，无新依赖；正常收尾路径与决定日志不变。 |
| `0.30.1` | 补丁版（仅内部精简与文档）：经公开 SDK rc.4 隔离 lab 的三变体消融，native allow 正常覆盖时 Agent 级动态角色层对三角色实际工具声明与调用面无观测增量；删除 readonly / spike / executor 三类角色动态 deny 及其重复名单、状态机与 `executor-role` 决定日志。保留三类 preset 官方 `tool-registry-native.allow` 静态工具面、root visibility 对 `subagent_exec` 的独立 deny / 撤销、`waveWait` 对根 `wait_agent` 的 deny；`list_agents` / `wait_agent` 由 executor 的静态 native allow 排除，不再依赖动态 deny。`executor.enabled` 仍只控制 `subagent_exec` 的可见性，`false` 隐藏它、不撤销静态 native allow、不影响 `waveWait`；无默认配置 / schema / 依赖变化，升级无需迁移配置；退 0.30.0 只恢复经证明冗余的动态层。新增开发期 `create-stock-ablation-variant.mjs` / `verify-stock-ablation.mjs` / `lib/stock-ablation.mjs` 与 `test-stock-ablation.mjs`；`files` 加入 `test-stock-ablation.mjs`，`lib/` 与 `scripts/` 已覆盖新模块与两个 CLI；lockfile 根两处版本同步 0.30.1，无新依赖。真实证据范围与边界见「开发期 stock 消融核验」。 |
| `0.30.0` | 历史版本（其中 Agent 级动态角色层已于 0.30.1 删除，以下为当时事实）：精简执行角色（阶段 B）：新增唯一 insert `preset-dispatch-executor` + `tool-subagent-exec`（stock 组合、官方条件 shell、persona `NEEDS_CONTEXT` / `send_message`、compaction / pruner、五字段无 `agentOptions` / 钉路）；`subagent_exec` 只给 `executor.enabled` + `full` 的精确 live 根代理，其它 Agent 默认 `restrict({ deny: ['subagent_exec'] })`，`rootOf` 不可用保持隐藏并记 `unavailable`，`restrict` 不可用 fail-open 并 warn / `unavailable` 去重；`dispatch-readonly` / `dispatch-spike` / `dispatch-executor` 在 full 子代理上按结构 preset 叠加动态角色 deny（readonly / spike 移除 CUA 与委派 / workflow，executor 移除全部非执行工具，不 deny 必需工具 / `send_message` / `job_*` / `bash` / `pwsh`）；`dispatch-spike` shell 改官方条件；规则 1 补普通批 `subagent_exec` 与特殊能力回退 `subagent` + `standard`，`AUTO_TEXT` 与自定义 `rules` 不变；默认 delegation 名单加 `subagent_exec`，观测行新增 `executorDelegations`（与 `delegations` 双计、失败也计、不计 collect，旧行未记录）；`executor.enabled` 与 `waveWait.enabled` 独立可回滚。2026-12-19 按用户指示「按照 dsh 最佳实践」修订：三类 preset 直接层首项各声明唯一官方 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），静态 `config.allow` 为 `READONLY_NATIVE_ALLOW` / `SPIKE_NATIVE_ALLOW` / `EXECUTOR_NATIVE_ALLOW`，过滤 own + inherited 工具声明与执行；CUA 与未列工具在 preset root 层消失、调用 `UNKNOWN_TOOL`；动态角色 deny 保留为 inherited 防御；readonly / spike 静态窄面在 `auto` / `off` / `shadow` 与 `executor.enabled:false` 下仍生效，`executor.enabled:false` 只隐藏 `subagent_exec` / 撤动态 deny / 保留 `waveWait`，完整恢复 0.29 旧角色须退版本；`verify-install` 新增 `readonly-spike-roots` 并把 native root / 精确 allow 纳入 `executor-bundle`，无新依赖 / UI 文案或 locale 键。最终验收（提交 `1ec19bb`）：离线 197/197、docs-check / check-anchors `fail=0`、独立 native 修订评审 PASS、安装 verify 17 文件与 `executor-bundle` / `readonly-spike-roots` PASS；核心 stock 111/111（executor 13 工具 / 10919 B、readonly 4 / 2284 B、spike 5 / 5792 B、standard 36 / 40906 B，原样本对照 41539 B），CUA 探针 `UNKNOWN_TOOL`；强路由 45/45（负向 allowlist 未做）；回滚 / 静态 42/42（profile patch 逐字节恢复、临时 Host 停止）；Windows 实测 `pwsh`，Linux 仅官方条件 / 离线验证。 |
| `0.29.0` | 整波收集（阶段 A）：`full` 根代理新增 `dispatch_collect`（`waveWait.enabled` 默认 `true`），同一波委派一次收集；等待当前子代理树、用户 / 子代理消息提前返回，默认 15 分钟，超时不取消子代理；正常生效时隐藏根代理 `wait_agent`，缺 `subagents` / `waitForTreeWork` / `restrict` 等能力严格降级为旧行为（不暴露 collect、保留 `wait_agent`）。`auto` / `off` / `shadow` 与子代理不变，`AUTO_TEXT` 与自定义 `rules` 不被覆写，无新增 UI 文案或 locale 键。观测行新增 `waitCalls` / `collectCalls`，决定日志只记 `wave-wait` 的 `applied` / `restored` / `unavailable` 状态迁移。 |
| `0.28.0` | 版本声明收紧为 `>=0.3.0-rc.1`：`engines.dsh` 与 `@deepseek-ai/dsh-tools` 的 peer 改为 `>=`，devDependency 保持 `^0.3.0-rc.1`，lockfile 由 npm 重算、依赖版本不变。删除只为 0.2 宿主存在的回退：会话工作目录与创建时间只读 `session.header.cwd` / `session.header.createdAt`（不再回退顶层字段，不升级成 effective 目录），宿主缺 `ctx.tools.include` 时改为在同一 `try/catch` 内 warn 一次并只放弃升级工具。行为在 `0.3.0-rc.1` 上不变。 |
| `0.27.0` | 适配 DSH 0.3：升级工具改用宿主 `AgentToolRegistry`（`@deepseek-ai/dsh-tools/pipeline`，先 `register` 再 `ctx.tools.include`，按 Agent `set`），不再使用已移除的 `ctx.tools.register(definition, { when })`，也不保留无条件注册回退；可见性刷新覆盖历史 Agent、`agent/created`、preset、`agent/pre-step`、`/dispatch` 与升级工具写档成功；新增 `engines.dsh: ^0.3.0-rc.1`、`@deepseek-ai/dsh-tools` 的 peer + dev 声明与 `package-lock.json`；`verify-install.mjs` 的 `whitelist-mode` / `route-coverage` 改以官方 `defaultModel` 为真相源，不再拿退役的 model-pin 顶层路由做基准。 |
| `0.26.0` | 规则 5 补「提交前不得清理 `dispatch/`」：`dispatch/protocol.json` 是项目激活/策略文件，整目录删除（含 `git clean -fdx`）会把项目降回 `auto`；README 已知坑同步，补回归断言。 |
| `0.25.0` | spike 工具化：新增 `dispatch-spike` preset（只读文件工具 + `tool-bash` / `tool-pwsh` 双挂）与 `subagent_spike` 工具（`modelSelection: false` + 钉死 stock 路由），`readonlySandbox.presets` 默认收窄两个 preset；label 前缀契约退役（roles 表在 model-pin 0.5.0 同步退役，不再有任何机制消费 label）；`DEFAULT_FOOTER` / 规则 1 / business 预设改指 `subagent_spike`；`writePolicy.delegationTools` 默认加 `subagent_spike`；`verify-install.mjs` 退役 `route-alignment`，改为 `route-coverage`（WARN）+ `roles-migration` / `presets-override` / `spike-tool` 检查。 |
| `0.24.0` | 规则 4 与 business 预设补工具消歧：派发工具按产出物（要不要写文件）而非批次名选择，评审修复批一律走 `subagent`，拿不准时用 `subagent`——修复「评审修复」类批次被误派到 `subagent_readonly` 后整批无写工具的问题。 |
| `0.23.2` | `verify-install.mjs` 新增 `route-alignment` 检查：model-pin 只读角色表与 `agentOptions` 钉路不一致即 FAIL 并给修法；README 修正两处「两份事实」交互的准确语义（R4 覆盖条件与漂移后果）。 |
| `0.23.1` | 修复：只读评审 preset 给 `tool-fs-search` 补必填的 `sampleOverCapGlobResults: false`；此前缺配导致子代理启动时报 `invalid config`，评审里的 glob/grep 不可用。 |
| `0.23.0` | 只读评审默认路由换 stock 自带的 `deepseek-official/deepseek-flash`，不 pin effort；`verify-install.mjs` 增加 `whitelist-mode` 提示项。 |
| `0.22.0` | `subagent_readonly` 用 `agentOptions` 在创建时钉死路由；新增 `readonlySandbox`，按子会话 preset 收窄沙箱，替代 label 前缀判定。 |
| `0.21.0` | 新增只读评审 preset 与 `subagent_readonly` 工具：没有写工具、没有 shell；纪律把评审 / 复审 / 勘察绑定到该工具。 |
| `0.20.0` | `AUTO_TEXT` 增加证据门槛：能说出具体受益点才请示升级。 |
| `0.19.0` | `AUTO_TEXT` 重框架：中性陈述当前档位，补三类典型受益情形，降调负例。 |
| `0.18.0` | 会话区控件新增未激活态与「激活」按钮；激活即写 `mode:"full"` 的策略文件。 |
| `0.17.1` | dock 行按宿主两级几何对齐输入框卡片，任意窗口宽度左右边缘重合。 |
| `0.17.0` | 删除五个收尾状态闸门，收尾只留完成检查点；`gates` 配置段移除。 |
| `0.16.0` | 默认档从 `full` 改为 `auto`；新增 `dispatch_upgrade_full` 工具；无标记项目回落 `auto`。 |
| `0.15.x` | 项目策略文件从 mode 扩成 `mode` / `rules` / `allowlist`；新增 `business` 预设与 `/dispatch init`；dock 迁到 `input.dock`。 |
| `0.14.x` | 会话区控件 + `/dispatch`；修客户端 inject 缺失、`files` 漏 `test.mjs`、选中态白底白字。 |
| `0.13.0` | 项目级开关：按会话 cwd 读标记文件，分 `off` / `full` / `shadow` 三档。 |
| `0.12.x` | 新增 `docs-check.mjs`；文档收口改为「断言表 + 有界评审」；规则补缺口，检查点去重，注入面禁止空表收口。 |
| `0.9.1` | 台账按需求分文件；新增多会话约定与交接模板。 |
| `0.9.0` | 删除漏派发 nudge，改为工具边界写入守卫；`dispatch/override.json` 成为唯一豁免凭据。 |

0.10.0–0.11.0 为未发布的中间提交，内容并入 0.12.0。更早的 0.1–0.8 见 git 历史与 `docs/superpowers/specs/`。
