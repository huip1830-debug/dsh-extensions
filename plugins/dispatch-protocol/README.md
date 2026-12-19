# dispatch-protocol

把「派发纪律」注入 DSH 系统提示词：`full` 档下主控只做控制面、执行面一律派发、契约先冻结，并在工具边界拦住越界写入；默认 `auto` 只注入一段提级提示，由用户确认后再升档。0.29.0 起 `full` 根代理用 `dispatch_collect` 一次收齐同一波子代理，正常生效时不再逐个调用 `wait_agent` 等待；0.30.0 起 `full` 根代理还默认可见精简执行角色 `subagent_exec`（`dispatch-executor` preset），普通编码 / 文档 / 窄验证 / 失败修复批默认走它，需要特殊能力时显式回退原 `subagent` + `standard`；三类 dispatch preset 同时用官方 `tool-registry-native.allow` 静态冻结工具面（2026-12-19 按用户指示「按照 dsh 最佳实践」修订）。0.31.0 起默认对多代理树做只读预算观测：已观测的 token 四桶、有效步、尝试、墙钟与委派结果只记在进程内存，用人类命令 `/dispatch-budget` 查看；不发提醒、不拦截调用、默认不落盘。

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

**成本**：`auto` 的提示段每请求约 0.5K token（可随 KV 缓存复用）；`full` 正文约 3K token，真正的成本大头是 `full` 引起的派发 / 评审 / 提醒轮次（经验值 3–10 倍），小改动尤其明显，大任务可能反而省（少返工）。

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

**从 0.29.0 升级到 0.30.0**：新增精简执行角色——`cordis.patch.yml` 增加唯一 insert 行 `preset-dispatch-executor`（`config.id: dispatch-executor`、`order: 92`）与 `tool-subagent-exec`（`provider: spawn`、`toolName: subagent_exec`、`agentPreset: dispatch-executor`、`modelSelection: true`、`modelDiscovery: false`，**不写** `agentOptions` / `allowedAgentPresets`，不钉仓库级 provider / model / effort / maxTokens）。`full` 根代理由 root visibility 协调器放行 `subagent_exec`，其它 Agent（所有子代理、`auto` / `off` / `shadow` 根代理与 `executor.enabled: false`）默认安装 `restrict({ deny: ['subagent_exec'] })`；协调器只撤销自己保存的 deny，不重写官方 spawn 工具，也不碰第三方 restriction。2026-12-19 按用户指示「按照 dsh 最佳实践」修订：`dispatch-readonly` / `dispatch-spike` / `dispatch-executor` 三个 preset 的 `plugins:` 直接层首项各声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），以官方 `config.allow` 静态白名单过滤 own + inherited 的工具声明与执行——readonly 为 `[read, read_image, glob, grep]`，spike 为 `[read, read_image, glob, grep, bash, pwsh]`，executor 为 `EXECUTOR_REQUIRED_TOOLS` + `bash` / `pwsh`（双 allow 不代表双提供，官方平台条件仍保证当前平台恰好一种 shell）。CUA 与所有未列工具在 preset root 层消失、实际调用 `UNKNOWN_TOOL`；原 Agent 级动态角色 deny 仍保留，仅在 `executor.enabled` + `full` + `origin=subagent` + 结构 preset 命中时叠加为 inherited 深度防御（readonly / spike 额外移除 `cua_run_code` 与委派 / workflow，executor 移除全部非执行工具，不 deny 必需工具 / `send_message` / `job_*` / `bash` / `pwsh`）。本次同时修正 `dispatch-spike` 的 shell 双挂为官方条件 `disabled: !!js process.platform === 'win32'` / `disabled: !!js process.platform !== 'win32'`（逐字与 stock standard 一致），spike 不再在任何平台同时挂两种 shell；executor 不加入 `readonlySandbox.presets`，它是写角色，沙箱继承委派权限。

规则面只在 `DEFAULT_RULES` / `BUSINESS_RULES` 的**既有派发条款**（规则 1）补一句：普通编码 / 文档 / 窄验证 / 失败修复批默认用 `subagent_exec`；需要 CUA、Office 工作区依赖、Web、插件管理或其它特殊能力时显式用原 `subagent` + `standard`，回退不违规且不减少评审。`AUTO_TEXT` 逐字节不变，自定义 `rules` 不被覆写；`DEFAULT_DELEGATION_TOOLS` 自动加入 `subagent_exec` 并继承到默认 `writePolicy.delegationTools`，用户自定义的 `delegationTools` 列表不被自动扩写。观测行新增 `executorDelegations`：默认名单下每次 `subagent_exec` 调用同时让 `delegations` 与 `executorDelegations` 各加 1（失败调用也计），不计 `collectCalls`；自定义名单排除它时 `executorDelegations` 仍独立计数并让该回合写观测行。旧观测行没有 `executorDelegations`，按「未记录」处理，不是零。`waveWait.enabled` 与 `executor.enabled` 两个开关及各自状态表 / disposer / 决定日志完全独立；`executor.enabled: false` 只隐藏 `subagent_exec`、撤销动态角色 deny 并保留阶段 A 的 `dispatch_collect` / `wait_agent` 行为，**不**恢复 0.29 的 readonly / spike CUA / 委派工具面（静态 native allow 是 preset 固有属性，在 `auto` / `off` / `shadow` 与 disabled 下始终生效；完整恢复旧角色须退到 0.29.0）。`verify-install.mjs` 的 `executor-bundle` 核验 executor 唯一 insert、五字段无钉路、stock 组合与 native root / 精确 allow / direct 层唯一（`scripts/verify-install.mjs#assessExecutorBundle`），新增 `readonly-spike-roots` 核验 readonly / spike native root、name、精确 allow 与直接层唯一（`scripts/verify-install.mjs#assessReadonlySpikeRoots`）；不改既有 `readonly-tool` / `spike-tool` / `route-coverage` 的真相源。2026-12-19 修订后的最终离线、独立评审、stock 与真机验收已完成，已执行结果见「验证」节；不承诺固定百分比，可选负向 allowlist 未做。

**从 0.30.0 升级到 0.31.0**：新增多代理预算治理阶段 1，默认 `budget.enabled: true`、`budget.mode: observe`。它只在内存里维护每个 root 会话树的只读观测账本，并新增人类命令 `/dispatch-budget`；不新增模型可见工具或预设行，不改变系统提示词、`AUTO_TEXT`、四档、写入守卫、`checkpoint`、`waveWait` 或 `executor`，不发提醒、不拦截、默认不写预算文件。旧配置不写 `budget` 段时按默认值启用观测；profile 覆盖仍按整段 `config` 替换，需要定制时把整段 `budget` 抄全。`remind` / `enforce` / `breaker` 属阶段 2，本版未实现且不可配置；非法预算配置在加载期报可读错误。阶段 1 的离线回归、stock 与真机验收分别记录，后两者以实际执行结果为准，本文不声称它们已经通过。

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

默认 `auto` 只注入 `AUTO_TEXT`（约 510 字）：中性陈述当前档位、说明 `full` 的四件事（契约冻结 / 执行面派发 / 独立评审 / 一次性集成）与代价，让模型判断需求会不会显著受益，并设证据门槛——**请示只在能说出具体受益点时提出，说不出就直接做**。用户确认后调用 `dispatch_upgrade_full`。

以下六条只在 `full` / `shadow` 注入，渲染进系统提示词 section `## 派发纪律（DSH）`（`order: 500`、`interpolate: false`）：

1. **主控只做控制面，不做执行面**——七类动作之外一律派发；用户显式要求主控亲做时，先写 `dispatch/override.json`。0.30.0 起本条补一句：普通编码 / 文档 / 窄验证 / 失败修复批默认用 `subagent_exec`，需要 CUA、Office 工作区依赖、Web、插件管理或其它特殊能力时显式用原 `subagent` + `standard`，回退不违规且不减少评审。
2. **执行类派发必须自包含**——现状、白名单、唯一一条窄验证、预算、输出格式缺一不可，派发即冻结。
3. **验收与等待**——执行性验证只付一次：窄验证归子代理、集成命令归派发方；同一波独立委派一起发出，只剩等待时调用一次 `dispatch_collect`，工具不可用时直接结束回合等完成事件，即使降级恢复 `wait_agent` 也不用它或 shell sleep 连续轮询。
4. **评审只审变更集，不审仓库**——输入是本批白名单并集的 diff，不是工作区快照。
5. **提交权归派发方**——子代理不得 commit / push / reset / clean，除非派发中显式授权；提交前不得整目录清理 `dispatch/`（`protocol.json` 是项目激活文件，删了即回 auto）。
6. **并行只读，互斥并行写**——白名单按文件 / 模块互斥，契约在派发前定死，不得并发跑共享产物的全量构建。

收口段（`DEFAULT_FOOTER`）回答「谁来做、什么可以直接做、怎么判级」：产出物归属、交付通道按风险缩放、循环批与 `NEEDS_DECISION`、外部未知先派只读 spike、对称预算。规则细则以 `lib/config.mjs` 为准。

`AUTO_TEXT` 逐字节不变，自定义 `rules` 不被覆写；默认规则第 3 条与 `business` 预设第 3 条写入同一等待纪律，`dispatch_collect` 的工具 description 自身说明使用时机，不依赖默认规则才可用。0.30.0 只在 `DEFAULT_RULES` / `BUSINESS_RULES` 的既有派发条款（规则 1）补普通批默认 `subagent_exec` 与特殊能力显式回退原 `subagent` + `standard` 的一句；`AUTO_TEXT` 仍逐字节不变，自定义 `rules` 仍不被覆写。

## 多代理预算观测（0.31.0 阶段 1：observe）

**用户收益**：多代理一批跑下来，主控和子代理各消耗了多少 token、走了多少步、等了多久，过去只能事后翻日志拼。0.31.0 默认在进程内存里给每个 root 会话树记一本只读账：把已提交的助手用量、工具结果、委派与活跃边界归约到树根，用人类命令 `/dispatch-budget` 随时查看哪一轴接近或越过待校准的初值、哪些 token 桶其实是 `unknown`。它只让用量可见，不会自动省钱、发提醒或拦住任何调用；下面的上限与阈值都是待校准的 stock 可调初值，不是普适最佳值，也不是质量判据。

**阶段 1 只做 observe**：默认 `budget.enabled: true`、`budget.mode: observe`。账本只订阅宿主的 `session/event`（只取宿主已提交的事件）与 `agent/status`、`agent/disposed`、`subagent/start`、`subagent/end`，不订阅 `agent/created`；只新增人类命令 `/dispatch-budget`。不新增模型可见工具或预设行，不改变系统提示词，不发 `steer` / `inject` / `followup`、不取消子代理、不注册工具 guard、不拒绝调用。默认不写任何预算文件：账本只在内存里，卸载、关闭或重启后清空。`budget.enabled: false` 时不探测预算能力、不注册监听、命令或诊断，也不影响提示词、四档、写入守卫、检查点、`waveWait` 与 `executor`。

**未实现、不可配置（阶段 2）**：`remind`、`enforce`、重复失败熔断 `breaker`、只读的 `wouldReject` 影子判定、根提醒、新增委派拒绝与探测许可都属后续阶段，本版没有实现，也没有可启用它们的配置值或开关；模型可见的预算查询工具同样未提供。`budget.mode` 只接受 `observe`，写入 `remind` / `enforce` 会在加载期报「阶段 1 未实现，请改 observe」；写入 `breaker` 或其它未知预算键也会在加载期报错，不会静默降级成 observe。阈值到达只记录在账本里，不会变成消息或拦截。

**只覆盖加载后的已观测事件**：`coverage` 固定为 `observed-only`。插件注册时不枚举现存 Agent、不订阅 `agent/created`，也不预热 root 缓存；不伪造加载前的活跃或历史，卸载重装或重启同样从零开始。root 只在真实事件到达时惰性解析并缓存：`session/event` 的已提交工作事件、`agent/status`、`subagent/start` 才用 `subagents.rootOf(liveAgent)` 解析结构 root；`agent/disposed` 只读 live 期间缓存的 root，缓存未命中直接跳过，绝不对已销毁的 Agent 调用 `rootOf`。只有宿主提交且可见的事件才计入，事件归属只认 `subagents.rootOf(liveAgent)` 给出的结构 root，归约进对应 root 树；root 无法解析的事件跳过并只留去重诊断，绝不按 label、cwd 或 parentSession 猜。出进程叶子、直接启动绕过宿主事件管线的调用、宿主不上报的 usage 都不可见或记为 `unknown`。因此它不是完整账单，也不是全局硬上限；`unknown` 只说明存在观测缺口，不能当作零，也不能据此断言没有消耗。子代理的委派关系只认 `subagent/start` / `subagent/end`：开始时用仍在运行的父代理解析 root 并缓存，结束时只读缓存，不在子代理销毁后补查。

### `/dispatch-budget`：人类命令

在会话里直接输入；它只把 `{kind, text}` 回执返回给用户，不向任何模型发消息，也不进入提示词。参数解析大小写不敏感，`reset` / `bind` 后的参数取该行剩余非空文本。

| 用法 | 行为 |
|---|---|
| `/dispatch-budget` | 无参或纯空白：返回当前 root 的中文可读账本；尚无已观测事件时明确显示「尚无已观测事件」与 `observed-only`，不显示一串假零 |
| `/dispatch-budget json` | 返回当前 root 快照的 JSON 文本，字段见下表；尚无快照时为 `null` |
| `/dispatch-budget reset <原因>` | 仅由用户显式重置当前 root 的 tree 账本：原因必须非空，开新 epoch，清计数、阈值、失败、collect 段、进展与活跃记录，并在内存审计里留下 `reset` 的旧 / 新 epoch 与原因；旧 epoch 的迟到或重放事件不会污染新 epoch，已见幂等身份与当前 requirement 绑定保留。其它 root 与已绑定的 requirement 独立账本不随之清零；当前 root 尚无已观测账本时返回错误 |
| `/dispatch-budget bind <requirement-id>` | 仅由用户显式把当前 root 绑定到需求 id；空 id 报错。绑定只保存显式绑定关系与 `bind` / `rebind` 审计，不物化尚无已应用事件的账本：在首个事件被应用之前，tree 与 requirement 快照均为 `null`，`reset` 报当前 root 尚无已观测账本；首个后续事件到达后两本账本才可见，并保留该绑定。绑定只影响此后到达的事件：它们同时进入 tree 与 requirement 两本独立账本，不把绑定时已有的 tree 历史回放进去，也不按文本猜归属。重复绑定同一 id 幂等；改绑另一 id 记 `rebind` 审计。其它 root 不受影响 |

示例（尖括号是占位符，不是实测数据；关键词不区分大小写）：

```text
/dispatch-budget
/dispatch-budget json
/dispatch-budget reset 用户确认：下一需求重开
/dispatch-budget bind REQ-2026-01
```

`reset` 成功回执会说明当前 root、新 epoch、所填原因与 `coverage: observed-only`；`bind` 成功回执会说明当前 root、需求 id，以及此后事件同时进入两本账本——即使当前 root 尚无已应用事件，`bind` 也只登记绑定与审计而不创建账本，待首个后续事件到达后两本快照才可见。未知子命令、缺少原因或 id、非字符串参数、无法确定调用命令的 Agent、`rootOf` 失败或未返回 root，都返回可读的 `{kind: 'error', text}`，不抛宿主错误。无参与 `json` 展示的都是当前 root 的 tree 快照；requirement 独立账本由纯模块 `snapshotRequirement(requirementId, now)` 读取，命令没有单独的 requirement 视图。

### 快照字段与 unknown 口径

快照是普通 JSON 的只读深拷贝副本，修改它不会回写账本；查询只加评估 `reached` / `exceeded` 的只读结果，不改变观测计数。

| 字段 | 含义 |
|---|---|
| `scope` | `{kind, id}`：`tree` 的 id 是 root 会话 id；`requirement` 的 id 是显式绑定的需求 id |
| `epoch` | 从 1 起，每次 `reset` 加 1；新 root 各自从 1 起，互不影响 |
| `coverage` | 固定 `observed-only`：只覆盖插件加载后观测到的事件，不含加载前历史 |
| `requirementId` | root 快照上的当前绑定；未绑定为 `null`。requirement 快照用 `scope.id` 标识，不带此字段 |
| `wallElapsedMs` | 树墙钟：从首个有 root 归属的工作事件到查询时刻，包含人类离开的空档；尚无工作事件或时间未知为 `null` |
| `rootActiveMs` | 根代理活跃时长：只累加有显式 `agent/status` 或 `turn/start`、`turn/end` 边界的区间；开端未知为 `null`，仍活跃时累加到当前时刻 |
| `agentActiveSum` | 所有已观测代理 `activeMs` 之和；尚无已观测代理或任一代理 `activeMs` 未知时为 `null`。它是活跃时间之和，可以超过墙钟，绝不是墙钟 |
| `agents` | 已观测代理列表，每项 `{id, active, activeMs}`；`active` 可为 `true` / `false` / `null`，活跃区间按显式 `agent/status` 与 `turn/start`、`turn/end` 两个来源取并集：`turn/end` 不会提前关闭仍为 running 的 status 区间，`agent/disposed` 强制清空全部来源并闭合活跃区间 |
| `effectiveSteps` | 已观测 `assistant/message` 条数，整棵树累计 |
| `attempts` | 已观测 `assistant/attempt` 尝试次数，与有效步分开；带显式 usage 的尝试只计尝试与对应 token，不增加有效步 |
| `usage` | `input` / `cacheRead` / `cacheWrite` / `output` 四桶各自独立，加宿主原样上报的 `totalTokens`；每项 `{status, value, observedSubtotal}` |
| `delegations` | `{started, completed, errored, aborted}`：只认显式的 `subagent/start` 与 `subagent/end`。`stopReason` 为 `completed` 计 completed，为 `aborted` 计 aborted，`error` / `max-tokens` / `refusal` / 缺失或其它值归 errored，未知不冒充 aborted；没有终态不推断 aborted。start / end 本身不是代理活跃时长边界 |
| `failures` | 真实工具失败指纹列表，每项 `{fingerprint, tool, arguments, error, consecutive, firstTime, lastTime}`；阶段 1 只观察连续次数，不熔断、不拒绝 |
| `collect` | `{timeoutStreak, reads, totalReads}`：`reads` 分别统计 `read` / `dispatch_collect` / `wait_agent` / `job_output`，`timeoutStreak` 只反映连续 `dispatch_collect` 超时，不是 breaker |
| `attribution` | 只按显式 `phase` 归因：`implementation` / `verification` / `integration` / `unknown` 各有 `effectiveSteps` / `attempts` / `usage`；`verificationToImplementationRatio` 只在实现与验证两侧四桶都 known 且实现四桶之和大于 0 时给出数值，否则为 `null` |
| `progress` | 只认显式进展证据：`status` 为 `known` 或 `unknown`，另有 `firstArtifactAt` / `firstArtifactBasis` / `lastProgressAt` / `lastProgressBasis`；不按工具名或参数猜产物 |
| `thresholds` | `{reached, exceeded, audit}`：按轴记录首次到达各配置阈值、达到或超过 100%，以及对应审计条目；observe 下不产生任何外部动作 |
| `interventions` | 显式干预记录：`reset` 带 `time` / `reason` / `fromEpoch` / `toEpoch`；`bind` / `rebind` 带 `time` / `requirementId` / `previousRequirementId` |
| `limits` | 当前生效的上限 `{wallElapsedMs, effectiveSteps, tokens}`；某轴为 `null` 表示不设该轴上限 |

**token 口径（unknown 不补零）**：只有贡献事件明确给出非负有限数值才算该桶已知，明确的上报 `0` 是 known；缺失、非法或未上报的桶记为 `unknown`，不补零。缺少 usage 的 `assistant/attempt` 仍计一次尝试，其各 token 桶按未知贡献处理，不伪造 `token=0`。一个桶只要有任何贡献未知，整桶 `status` 就是 `unknown`、`value` 为 `null`，但 `observedSubtotal` 仍保留已观测到的 known 部分供诊断；全部贡献已知后 `value` 等于该小计。宿主 `inputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `outputTokens` 分别映射为 `input` / `cacheRead` / `cacheWrite` / `output`；`reasoningTokens` 不并入 `output`。`totalTokens` 独立同构展示，不填补四个逻辑桶，不参与阈值；某桶未知或未配置上限时不评估该轴。

**工具结果、取消与 collect 的纯文本边界**：`tool/call` 只缓存原始参数，`tool/result` 用 `message.toolCallId` 优先配对，配对不到的结果直接忽略，不按结果文本猜工具名。真实失败的主要信号是宿主 `message.isError === true`（或结果顶层 `isError === true`），或结构化 `status` / `outcome` 明确为 `failure`；失败指纹由工具身份、规范化参数与抹去时间戳 / 随机 id 等易变装饰后的错误文本组成，不同错误原因不合并。同一工具身份加同一规范化参数的真实成功清除该调用的失败证据，无关调用不清零。取消或策略拒绝只认结构化标记（如 `cancelled` / `rejected` / `source.kind` 等）、开头为已知错误名 `AbortError` / `CancelledError` / `CanceledError` 的结果，以及本插件写入守卫固定的 `[dispatch-protocol] 拦截：` 前缀；**不会**因为普通输出文本里出现 cancelled、取消、denied 等词就当作取消，文本里出现 timeout 也不影响 collect 计数。`read` / `dispatch_collect` / `wait_agent` / `job_output` 是合法重复读取，只在 `collect.reads` 计数，即使失败也不进入 `failures`。对 `dispatch_collect`，只有明确超时证据才递增 `timeoutStreak`：结构化 `timeout: true` / `timedOut: true` / `status: 'timeout'`，或本插件渲染文本 `dispatch_collect status: timeout`；明确非超时的成功 `settled` / `message` / `idle`、非错误的 `timeout: false` / `timedOut: false`，以及明确的取消 / 策略拒绝会把它清零；普通失败或没有状态证据的纯文本不改变计数，既不递增也不清零，其它工具的任何结果也不清零。它还只是观测计数，不会因此提醒或取消子代理。

**阈值、归因与进展只记录不行动**：`thresholds` 只对已配置非空上限且结果为 known 的轴计算比例；到达每个配置阈值记入 `reached` 与 `audit`，达到或超过 100% 另记 `exceeded`，同一轴同一阈值在每个 epoch 只记一次。50% 只记 `reached` 且不发消息，本版 observe 下 80% / 100% / 超过 100% 同样只更新账本，未知轴不评估。`attribution` 只认事件上显式的 `phase` 字段，未标记或无法识别的归 `unknown`，不按工具名猜实现 / 验证；`progress` 只认显式的 `progress` / `artifact` 等证据字段，没有显式证据时保持 `unknown`，不按工具调用数冒充进展。阈值是被观测到的到达事实，不是质量结论。

**诊断只在显式开启时落系统临时目录**：默认 `budget.diagnostics: false`，账本不触碰任何文件，`reset` / `bind` 也只留内存审计。设为 `true` 时仅向 `os.tmpdir()` 下的插件命名文件 `dispatch-protocol-budget-diagnostics.jsonl` 追加 JSONL，每行一条带 `time` 与 `kind` 的记录，内容限于注册 / 卸载生命周期、`reset` / `bind` 显式干预与降级诊断，不逐事件倾倒账本或 token。写入失败只 warn 一次并保留内存账本，绝不改写 cwd；该文件与顶层 `log` 的决定日志是两套文件，由系统临时目录管理，不随仓库版本化。

## 机制

| 机制 | 位置 | 拦不拦 |
|---|---|---|
| 注入 | 系统提示词 section，主控与每个子代理的每次请求都带着（`lib/config.mjs#resolveConfig`） | 不拦 |
| 写入守卫 | `ctx.tools.guard`，工具调用边界（`plugin.mjs#makeGuard`） | **拦**：拒绝这一次 `write` / `edit`，回合继续 |
| 检查点与观测 | 子代理 settle 登记 → 父代理回合收尾判定；根代理收尾写观测行（`plugin.mjs#registerReminders`、`plugin.mjs#drain`、`plugin.mjs#observeTurn`） | 不拦 |
| 文档校验 | `scripts/docs-check.mjs`，只判语法 / 围栏 / 表格列数 / 相对链接 / 配置表键名 | 不拦 |
| 项目级开关 | 每个工具调用 / 回合收尾按会话 cwd 实时读标记文件（`lib/project.mjs#readProjectPolicy`） | 按项目分四档 |
| 升级工具 | `dispatch_upgrade_full`，只在「根代理 + 当前 `auto`」可见；宿主 `AgentToolRegistry` + `ctx.tools.include` 按 Agent 维护集合（`plugin.mjs#registerUpgradeTool`、`plugin.mjs#upgradeVisibility`） | 不拦：用户确认后把 `mode` 写成 `full` |
| 整波收集 | `dispatch_collect` 只给能力齐全的 `full` 根代理；独立 `AgentToolRegistry` 持有可见性，生效时经 Agent 级 `tools.restrict` 隐藏 `wait_agent`，等待状态机在 `lib/wave-wait.mjs#runWaveWait`（`plugin.mjs#registerWaveWait`） | 不拦：只等待当前树或提前返回消息，不取消子代理 |
| 精简执行角色 | `subagent_exec` + `dispatch-executor` preset；三类 preset 直接层首项用官方 `@deepseek-ai/dsh-tool-registry-native` 的 `config.allow` 静态过滤 own + inherited 工具（`lib/executor.mjs#READONLY_NATIVE_ALLOW`、`lib/executor.mjs#SPIKE_NATIVE_ALLOW`、`lib/executor.mjs#EXECUTOR_NATIVE_ALLOW`）；root 可见性协调器与动态角色 deny 由同一个复合刷新驱动（`plugin.mjs#registerExecutorVisibility`、`plugin.mjs#registerExecutorRoles`、`lib/executor.mjs#EXECUTOR_DENY_TOOLS`） | 不拦：静态 allow 在 preset root 层移除未列工具（含 CUA / 委派 / workflow）；动态层默认隐藏非 full 根 / 子代理的 `subagent_exec`，并在 full + executor enabled 的 inherited 面收紧 readonly / spike / executor 工具 |
| 多代理预算观测 | 默认 `observe` 的纯内存账本与人类命令 `/dispatch-budget`；注册在 `plugin.mjs#registerBudget`，归约在 `lib/budget-ledger.mjs#createBudgetBook`，宿主映射与文本在 `lib/budget-runtime.mjs` | 不拦：不注入、不提醒、不拒绝、不取消；只有用户的 `reset` / `bind` 显式改变账本 |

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
| `message` | 用户或子代理消息先到（`source.kind` 为 `user` / `agent-message`） | 先处理消息，不要立即盲目续等 |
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

**官方 native allow（2026-12-19 用户指示「按照 dsh 最佳实践」修订）**：stock 实测发现 `cua_run_code` 由宿主 `dsh-cua` 在各 Agent own scope include 私有 PTC registry，`ToolsService` 的 Agent 级 `restrict` 只过滤 inherited（`dsh-tools`），所以原动态 role deny 无法隐藏 own-scope CUA。修订采用官方 Chat preset 先例：`dispatch-readonly` / `dispatch-spike` / `dispatch-executor` 的 `plugins:` 直接层首项各声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），用静态 `config.allow` 过滤 own + inherited 的声明与执行（不用私有 disposer / monkey-patch）。`READONLY_NATIVE_ALLOW = ['read','read_image','glob','grep']`、`SPIKE_NATIVE_ALLOW = ['read','read_image','glob','grep','bash','pwsh']`、`EXECUTOR_NATIVE_ALLOW = [...EXECUTOR_REQUIRED_TOOLS,'bash','pwsh']`（`lib/executor.mjs`）；`bash` / `pwsh` 同时 allow 不代表同时提供，官方平台条件仍保证当前平台恰好一种 shell。未列入 allow 的 CUA、委派 / workflow、目标定时、插件管理、Web、ask-user、present、`cordis_inspect` 等在 preset root 层消失，实际调用返回 `UNKNOWN_TOOL`。原动态角色 deny 保留为 inherited 深度防御（仅 `executor.enabled` + `full` + `origin=subagent` + 结构 preset 命中时生效）。readonly / spike 的静态窄工具面在 `auto` / `off` / `shadow` 与 `executor.enabled:false` 下同样生效；完整恢复 0.29 旧角色工具面须退到 0.29.0。CUA 独立 prompt guidance 可能仍有残留，判据是实际 request/header 与 `UNKNOWN_TOOL`，不宣称 prompt 零残留。

**必需能力（stock 插件组合）**：

- 静态白名单根：`tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`）位于 `plugins:` 直接层首项且唯一；executor 的 `config.allow` 精确覆盖 `EXECUTOR_REQUIRED_TOOLS` + `bash` + `pwsh`。
- 文件与检索：`tool-fs`（read / readImage / write / edit / applyPatch 全开，真实工具 `read` / `read_image` / `write` / `edit` / `apply_patch`）、`tool-fs-search`（`sampleOverCapGlobResults: false`，真实 `glob` / `grep`）。
- shell：`tool-bash` / `tool-pwsh` 双挂并逐字采用官方平台条件（`disabled: !!js process.platform === 'win32'` / `disabled: !!js process.platform !== 'win32'`），任一平台恰好一种可用；`dispatch-spike` 同步同一条件并保留其 shell。
- 后台与技能：`tool-jobs`（`job_list` / `job_output` / `job_kill`）、`skill-filesystem`（逐字复制官方 `customSkillDirs` 的 dsh-doc 表达式，保留 `baseUrl` 语义）+ `tool-skill`（真实 `skill`）、`agent-instructions`（`maxBytes: 65536`）。
- 协作与压缩：`tool-subagent-control`（`interrupt: false`，提供 `send_message`；`wait_agent` / `list_agents` 由角色 deny 隐藏）、compaction isolate 组（`compaction-basic` + `tool-result-pruner`，`thresholdChars: 8192` / `headChars: 4096` / `tailChars: 1024`，`isolate.compaction` 与 `isolate.toolResultPruner` 同时为 `true`）。
- persona：普通执行批角色；缺任一必需能力或需要特殊工具 / 特殊能力时停止并 `send_message` 主控 `NEEDS_CONTEXT`，由主控显式改用 `standard`，不得自行扩大工具面。子代理不能把主控改用 `standard` 当成自动修复：缺 `read_image` 这类宿主共享能力时，切 `standard` 也未必恢复，子代理必须停报，不能假装回退能解决环境缺失。

必需模型工具基线（`lib/executor.mjs#EXECUTOR_REQUIRED_TOOLS`）：`read` / `write` / `edit` / `apply_patch` / `read_image` / `glob` / `grep` / `job_list` / `job_output` / `job_kill` / `skill` / `send_message`，加当前平台可用的 `bash` 或 `pwsh` 恰好一种。executor preset 不含 goal / schedule / todo / web / CUA / Office / present / plugin-manager / workflow / 嵌套委派 / ask-user / `cordis_inspect` 等插件。

**root 可见性（默认 deny 协调器）**：

- 每个 Agent 默认由 `plugin.mjs#registerExecutorVisibility` 安装一次 `restrict({ deny: ['subagent_exec'] })`；仅 `executor.enabled === true`、项目 `full`、精确 live root（`subagents.rootOf(agent) === agent`）时允许可见，并撤销本协调器保存的 deny。子代理先按 `session.header.origin === 'subagent'` 排除，不在 `agent/created` 早期调用 `rootOf`；`auto` / `off` / `shadow`、所有子代理与 `executor.enabled: false` 都保持隐藏。
- 初始隐藏不写决定日志；从可见切到隐藏记 `restored`（带 `project-auto` / `project-shadow` / `project-off` 等原因），从隐藏切到 `full` 根可见记 `applied`，`kind` 为 `executor-visibility`。重复刷新不叠加 disposer；`agent/disposed` 与插件卸载释放本机制保存的 disposer 并清 Map，第三方 restriction 不动。
- `rootOf` 缺失 / 失败时保持隐藏并记 `unavailable`；`restrict` 缺失或抛错时 fail-open：warn + `unavailable` 去重，官方全局注册的 `subagent_exec` 可能仍可见，绝不阻断会话，也不能据此宣称绝对可见性边界。`blockedKey` 阻止每次 `agent/pre-step` 重试同一个失败。已经 capture 的步骤不追改，沿用宿主 UNKNOWN_TOOL 边界；其他插件在同一 Agent scope 直接注册同名工具属不承诺的例外。
- 注意：`tool-subagent-control` 的 stock identity context 仍可能在提示里提及 `list_agents`；实际工具表 / 请求 header 的 deny 才是真相，不另造专用包装器。

**三类角色动态 deny（inherited 防御）**（`plugin.mjs#registerExecutorRoles`，常量在 `lib/executor.mjs`）：

- 仅在 `executor.enabled === true`、项目 `full`、`session.header.origin === 'subagent'` 且 `readChildPreset` 命中时安装；判定键是子会话的 `header.agentPreset` 优先、最新 `agent-preset/selected` 事件回退，不读 label。root 不按 preset 被 deny，`standard` 子代理不受角色 deny，保留原 `subagent` + `standard` 通道。动态 deny 仅过滤 inherited 工具面，是深度防御，不承担 own-scope CUA 过滤（后者由官方 native allow 负责）。
- `dispatch-readonly` / `dispatch-spike` 使用 `READONLY_SPIKE_DENY_TOOLS`：对 inherited 额外移除 `cua_run_code` 与全部委派 / workflow 工具（`subagent` / `subagent_fork` / `subagent_readonly` / `subagent_spike` / `subagent_exec` / `workflow`）；保留原 `read` / `grep` / `glob`、spike 平台 shell 与 `readonlySandbox` 沙箱（0.30.0 起 spike 的 shell 条件与官方 standard 一致）。own-scope 工具面已由静态 `READONLY_NATIVE_ALLOW` / `SPIKE_NATIVE_ALLOW` 在 preset root 层限定。
- `dispatch-executor` 使用 `EXECUTOR_DENY_TOOLS`：对 inherited 移除 CUA（`cua_run_code`）、目标与定时任务（`create_goal` / `get_goal` / `update_goal`、`schedule_*`）、`todo_write`、`plugin_manager`、`workflow`、全部嵌套委派工具（`subagent` / `subagent_fork` / `subagent_readonly` / `subagent_spike` / `subagent_exec`）、`list_subagent_models`、`dispatch_collect` / `dispatch_upgrade_full`、`wait_agent` / `list_agents` / `interrupt_agent`、`ask_user_question`、`web_search` / `web_fetch`、`present` / `load_workspace_dependencies` / `cordis_inspect`。绝不 deny `EXECUTOR_REQUIRED_TOOLS`、`send_message`、`job_*` 与 `bash` / `pwsh`，也不从用户可配置的 `writePolicy.delegationTools` 生成安全名单。own-scope 工具面由静态 `EXECUTOR_NATIVE_ALLOW` 在 preset root 层限定。
- 每个 Agent 每角色至多一层；preset 改变先撤旧再装新，离开 `full`、`executor.enabled: false`、`agent/disposed` 与插件卸载恢复动态层（静态 native allow 始终生效、不撤销）。`kind` 为 `executor-role`，`applied` / `restored` / `unavailable` 按迁移与原因去重；`restrict` 不可用只降级并诊断，不影响原 `subagent`。角色状态与 disposer 和 `waveWait`、root visibility 完全分开。
- 角色 deny 只约束 Agent 可见工具面，不是沙箱；executor 是写角色，不加入 `readonlySandbox.presets`（默认仍为 `['dispatch-readonly', 'dispatch-spike']`）。

**观测与回滚**：

- `DEFAULT_DELEGATION_TOOLS` 加入 `subagent_exec`，默认 `writePolicy.delegationTools` 自动继承；用户自定义 `delegationTools` 语义不变、不被自动扩写。
- `lib/tool-calls.mjs#summarizeTurn` 在 delegation 分支前独立累计 `executorDelegations`（失败调用也计）；默认名单下同一调用 `delegations` 与 `executorDelegations` 各加 1，不计 `waitCalls` / `collectCalls`。`plugin.mjs#observeTurn` 把 `executorDelegations` 计入写行门槛并输出到新行，因此自定义名单排除它时也不会漏行；同一 `(session, turn)` 只留首行，旧观测行缺该字段 = 未记录，按未记录分析而非零。
- `executor.enabled: false` 只隐藏 `subagent_exec` 并撤销三类动态角色 deny，保留阶段 A 的 `dispatch_collect` / `wait_agent` 行为；**不**恢复 0.29 readonly / spike 的 CUA / 委派工具面（preset 静态 native allow 仍在），完整恢复旧角色须退到 `0.29.0`。`waveWait.enabled` 与 executor 完全独立，只关 `waveWait.enabled: false` 时 executor 仍工作。

### 写入守卫

主控用 `write` / `edit` 写控制面名单（默认 `dispatch/`、`docs/superpowers/specs/`）之外的文件时，DSH 在工具边界拒绝**这一次**调用：模型收到 `Error: <reason>`，回合继续。纠正点因此从「回合收尾」前移到「动作之前」，零模型步进。

- **判定顺序**：① 名单内 → 放行且不写日志；② `dispatch/override.json` 有效 → 放行，日志 `reason: 'override'`；③ 否则拒绝，`reason` 为 `no-override` / `stale` / `invalid`；`mode: shadow` 只记日志（`lib/write-policy.mjs#evaluateWritePolicy`）。
- **豁免**：没有 `agent`；子代理（`session.header.origin === 'subagent'`）；工具不在 `writePolicy.tools`；参数里既无 `file_path` 也无 `path`。子代理放行是有意的——派发要的正是它在 `src` / `tests` / `scripts` 里写。
- **路径口径**：`\` → `/`、去 `./`、折叠 `..`；相对路径相对 `session.header.cwd`（创建时原始项目目录），绝对路径先转 cwd 相对，cwd 外一律视为不在名单；名单大小写不敏感，带尾 `/` 按前缀匹配，无尾 `/` 按词边界（`lib/write-policy.mjs#normalizePath`、`lib/write-policy.mjs#isAllowedPath`）。
- **override 是唯一凭据**：默认 `<cwd>/dispatch/override.json`；schema 为 `{"reason":"…","source":"…","createdAt":"…"}`，代码只校验 `reason` 非空；有效 = JSON 可解析 + `reason` 非空 + **本会话写下**（`mtimeMs >= session.header.createdAt`），新会话必须重写；取不到会话开始时间时跳过新鲜度判断（fail-open，日志 `override-unbounded`，`lib/write-policy.mjs#readOverride`）。
- **只拦 `write` / `edit` 的参数路径**：`pwsh` 里的 `Set-Content` / `Remove-Item` 不拦，只在观测口径里计为写入。
- **fail-open**：守卫内部异常一律按放行处理，日志写失败也不影响调用；拒绝串说清「拦了什么、不在哪份名单」，并给两条出路——派给执行批，或按用户明确授权先写 override 再重试（`lib/write-policy.mjs#renderDenyText`）。

### 完成检查点与观测

三处记录各写各的、互不回读：检查点提醒父代理验收，观测行记回合事实，决定日志记判定。

**完成检查点**：子代理 `subagent/end` 且 `stopReason === 'completed'` 才登记「待验收」，每个子代理只登记一次，失败 / 中止不登记；判定挪到父代理的 `agent/turn-stopping`。父代理已按汇报动过手 → 静默（`handled`）；子代理整个会话零写入 → 静默（`read-only`）；其余投一条 `steer`，同回合多个 pending 合并成波次消息。父代理没有 hook 作用域时回退为 settle 时 `followup`，判定顺序不变。

**回合观测行**：根代理回合只要有写入、`pwsh` 变更、派发或等待 / 收集（`writes` / `shellWrites` / `delegations` / `executorDelegations` / `waitCalls` / `collectCalls` 任一非零），收尾时往 `<cwd>/dispatch/runs/<sessionId>.jsonl` 追加一行，含 `time` / `session` / `turn` / `writes` / `files` / `shellWrites` / `failedWrites` / `delegations` / `executorDelegations` / `waitCalls` / `collectCalls`；同一 `(session, turn)` 只保留首行。`waitCalls` / `collectCalls` 分别统计本回合已提交的 `wait_agent` / `dispatch_collect` 工具调用数（含失败的调用），不计入 `delegations`。`executorDelegations` 统计本回合 `subagent_exec` 调用数（失败也计），默认 `delegationTools` 包含它时同一调用同时让 `delegations` 与 `executorDelegations` 各加 1，不计 `collectCalls`；自定义 `delegationTools` 排除它时 `executorDelegations` 仍独立计数并让该回合写观测行。旧观测行没有 `executorDelegations` / `waitCalls` / `collectCalls` 这些字段，分析时按「未记录」处理，不能当作零。控制面路径的写入不计入；`write` / `edit` 以失败结果为准排除，没有结果照算（回合被打断时不能把写入抹掉）；`pwsh` 命中变更动词才算 `shellWrites`，`git commit` 不计。观测行**不参与判定**，写盘失败静默吞掉（`plugin.mjs#observeTurn`、`lib/tool-calls.mjs#summarizeTurn`）。

**决定日志**：键是顶层 `log`，默认 `%TEMP%\dispatch-protocol-decisions.jsonl`，`false` 时全部不记。checkpoint 每个子代理一行（含 `reason: 'handled' | 'read-only'`）、写入守卫每次判定一行（控制面放行不写）、项目开关与升级切换各记事实，便于事后分辨「没触发」与「触发后被静默」。整波收集只记每 Agent 的 `wave-wait` 状态迁移 `applied` / `restored` / `unavailable`（按原因去重），不记录每次等待的 `status` 或消息内容，普通等待结果与消息内容不写决定日志。精简执行角色独立记 `executor-visibility` 与 `executor-role` 的 `applied` / `restored` / `unavailable` 状态迁移（按迁移与原因去重），初始隐藏不记日志，不记录工具调用内容。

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

评审 / 复审 / 勘察（`subagent_readonly`）与只读实测 spike（`subagent_spike`）各有自己的 preset 与工具实例，三层保障都挂在结构上，任一层失效其余仍在：

- **工具面（2026-12-19 官方 native allow 修订）**：`cordis.patch.yml` 声明两个 agent preset——`dispatch-readonly`：`dsh-tool-fs` 的 `write` / `edit` 关闭、不挂 shell；`dispatch-spike`：同样没有写工具，但**双挂** `tool-bash` + `tool-pwsh`（0.30.0 起逐字采用官方 standard 平台条件 `disabled: !!js process.platform === 'win32'` / `disabled: !!js process.platform !== 'win32'`，各平台恰好一种可用，spike 保留 shell）。两个 preset 的 `plugins:` 直接层首项各声明唯一 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），静态 `config.allow` 分别为 `READONLY_NATIVE_ALLOW = [read, read_image, glob, grep]` 与 `SPIKE_NATIVE_ALLOW = [read, read_image, glob, grep, bash, pwsh]`，过滤 own + inherited 的声明与执行；未列工具（含 `cua_run_code`、全部委派 / workflow 等）在 preset root 层消失、实际调用 `UNKNOWN_TOOL`。同时注册两个 Host 全局委派工具：`subagent_readonly`（`provider: spawn` + `agentPreset: dispatch-readonly` + `modelSelection: false`）与 `subagent_spike`（同款，`agentPreset: dispatch-spike`）。评审想写文件或重跑构建时得到的是「工具不存在」，而不是沙箱拒绝。
- **动态角色 deny（inherited 防御）**：在 `executor.enabled` + 项目 `full` 下，`plugin.mjs#registerExecutorRoles` 按子会话结构 preset（`header.agentPreset` / `agent-preset/selected`，不读 label）给 `dispatch-readonly`、`dispatch-spike` 再装一层 Agent 级 deny（`READONLY_SPIKE_DENY_TOOLS`），对 inherited 额外移除 `cua_run_code` 与全部委派 / workflow 工具（`subagent` / `subagent_fork` / `subagent_readonly` / `subagent_spike` / `subagent_exec` / `workflow`）；own-scope CUA 已由上面的 native allow 过滤，不依赖这层 deny。原 `read` / `grep` / `glob`、spike 平台 shell 与只读沙箱保留。非 full、`executor.enabled: false`、角色变化或卸载时撤掉动态层（静态 native allow 不撤销，因此在 `auto` / `off` / `shadow` 与 disabled 下 readonly / spike 仍没有 CUA / 委派 / workflow 面）；`restrict` 不可用只降级并诊断。
- **路由面**：两个工具都带 `agentOptions`，子代理路由在**创建时**钉死——`subagent/descriptor`、首请求、冷恢复三者一致，adapter 预检在委派调用时就报错，且不经会话白名单。默认路由是 stock 自带的 `deepseek-official/deepseek-flash`，不 pin effort。换路由要在 profile 层按 id 整段覆盖对应的 `tool-subagent-readonly` / `tool-subagent-spike` 行（`config` 整体替换，字段抄全）。
- **沙箱面**：`readonlySandbox` 机制按子会话的 preset 记录（`header.agentPreset` / `agent-preset/selected` 事件）把命中 preset 的子代理沙箱收窄——`agent/created` 时追加一条 `sandbox/mode` 事件，幂等共存、监听顺序无关。默认收窄 `['dispatch-readonly', 'dispatch-spike']`：spike 有 shell，native allow 管不住 `echo > file` 的 shell 写副作用，沙箱是它唯一的写约束。executor 是写角色，**不加入** `readonlySandbox.presets`，沙箱继承委派时权限。
- **分工一句**：只审不跑命令用 `subagent_readonly`；要跑命令实测外部环境（版本 / 端口 / 库表 / 接口形状）用 `subagent_spike`。
- **谁必须走它**：评审、复审、勘察一律用 `subagent_readonly`；要跑命令实测的 spike 一律用 `subagent_spike`。**工具按产出物而非批次名选择**：要新建或修改任何文件的批次（含**评审修复批**）一律用普通 `subagent`——批次名含「评审/复审」不改变工具选择，拿不准时用 `subagent`（评审误走只读工具只损失一层沙箱保险；修复批误走 `subagent_readonly` 会被无写工具的 preset 整批钉死）。**label 前缀契约已退役**：不再有任何机制消费 label 前缀，派发时写不写「勘察 / 只读」都不影响工具选择与沙箱收窄（checkpoint 的只读判定走行为信号，不读 label）。
- **派发方职责**：两个组合都没有写工具——本批 diff 与集成命令输出由派发方先落盘到 `dispatch/` 再交评审读取；spike 的产物（实测契约表：事实 + 命令 + 退出码 + 输出摘录）以 final message 回传。
- **成本**：两个工具常驻所有会话（每个约数百 token/请求），是本版显式接受的取舍。
- **安装后验证**：重启 DSH → 新会话派一个「只读评审：…」任务，确认 ① 子代理工具列表里没有 write / edit / pwsh / `cua_run_code` / 委派 / workflow；② `list_agents` 能看到它；③ 尝试写文件或调用未列工具时得到「工具不存在 / `UNKNOWN_TOOL`」；④ `agent-preset/selected` = `dispatch-readonly`、`subagent/descriptor.agentModel` = 钉死路由、`sandbox/mode` 末态为 `read-only`；⑤ 再派一个 spike 任务确认工具列表里有当前平台的一种 shell、无 CUA / 委派，`agent-preset/selected` = `dispatch-spike`；⑥ `verify-install.mjs` 的 `readonly-tool` / `spike-tool` / `readonly-spike-roots` / `executor-bundle` / `route-coverage` 项 PASS 或按提示 WARN。CUA 独立 prompt guidance 可能仍有残留，判据是实际 header 与调用 `UNKNOWN_TOOL`，不宣称 prompt 零残留。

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
| `executor.enabled` | `true` | 是否启用精简执行角色 `subagent_exec` / `dispatch-executor`：`full` 根可见并由动态角色 deny 收紧 inherited 面；`false` 只对所有 Agent 隐藏 `subagent_exec`、撤销三类动态角色 deny，并保留阶段 A `waveWait` 的 `dispatch_collect` / `wait_agent` 行为。不撤销 preset 的静态 native allow，不恢复 0.29 readonly / spike 的 CUA / 委派工具面；完整恢复旧角色须退到 `0.29.0` |
| `budget.enabled` | `true` | 阶段 1 预算观测总闸：`true` 时建立纯内存账本并尝试注册人类命令 `/dispatch-budget`；`false` 时不探测预算能力、不注册预算监听、命令、guard、工具或诊断，不影响其它机制 |
| `budget.mode` | `observe` | 阶段 1 只接受 `observe`：只订阅事件、维护内存账本与查询；`remind` / `enforce` 属阶段 2，写入即加载期报错，不会静默降级 |
| `budget.limits.wallElapsedMs` | `3600000` | 树墙钟上限的观察初值，单位毫秒；`null` 关闭该轴。墙钟含人类离开的空档，只作校准起点 |
| `budget.limits.effectiveSteps` | `300` | 整棵树有效步上限的观察初值，按 `assistant/message` 计数；`null` 关闭该轴，与 `attempts` 无关 |
| `budget.limits.tokens.input` | `null` | `input` 桶上限；`null` 关闭该轴，只有配置上限且该桶 known 才评估 |
| `budget.limits.tokens.cacheRead` | `null` | `cacheRead` 桶上限；`null` 关闭该轴，独立性同上 |
| `budget.limits.tokens.cacheWrite` | `null` | `cacheWrite` 桶上限；`null` 关闭该轴，独立性同上 |
| `budget.limits.tokens.output` | `null` | `output` 桶上限；`null` 关闭该轴，独立性同上；`reasoningTokens` 不并入 |
| `budget.thresholds` | `[0.5, 0.8, 1]` | 到达比例边界，必须是恰好 3 个严格递增的数，每项大于 0 且不超过 1；`observe` 只记录 `reached` / `exceeded` / `audit`，不发消息、不拦截 |
| `budget.diagnostics` | `false` | `false` 不写任何预算文件；`true` 仅向系统临时目录的 `dispatch-protocol-budget-diagnostics.jsonl` 追加生命周期、显式干预与降级诊断，写失败只 warn 一次并保内存，绝不写 cwd |
| `writePolicy.enabled` | `true` | 是否注册写入守卫（宿主没有 `ctx.tools.guard` 时静默跳过） |
| `writePolicy.mode` | `enforce` | `enforce` 拦截并返回拒绝串；`shadow` 只记日志、不拦 |
| `writePolicy.allowlist` | `['dispatch/','docs/superpowers/specs/']` | 主控可直接写的前缀（cwd 相对、大小写不敏感；尾 `/` 前缀匹配，无尾 `/` 词边界）；命中放行且不写日志 |
| `writePolicy.overridePath` | `dispatch/override.json` | 唯一豁免凭据（cwd 相对）；`reason` 非空且本会话写下才有效 |
| `writePolicy.tools` | `['write','edit']` | 守卫检查的工具名 |
| `writePolicy.delegationTools` | `['subagent','subagent_fork','workflow','subagent_readonly','subagent_spike','subagent_exec']` | 观测行复用的「已派发」工具名；自定义列表原样采用、不自动扩写，`executorDelegations` 计数独立于该列表 |

非法配置在插件加载时直接报错，不会静默降级：`order` 非有限数字、`rules` 为空 / 非数组、`footer` 或 `checkpoint.*` 非字符串、`log` 既非非空路径也非 `false`、`observation.dir` 非非空字符串也非 `false`、`nudge` / `gates` 段出现、`writePolicy.mode` 不是 `enforce` / `shadow`、`writePolicy.allowlist` / `tools` / `delegationTools` 为空数组或含空白串、`writePolicy.overridePath` 空白、`projectSwitch` 非对象 / `projectSwitch.enabled` 非布尔 / `projectSwitch.path` 空白、`readonlySandbox` 非对象 / `readonlySandbox.enabled` 非布尔 / `readonlySandbox.presets` 为空数组或含空白串 / `readonlySandbox.mode` 不在三值档位内、`waveWait` 非普通对象 / `waveWait.enabled` 非布尔、`executor` 非普通对象 / `executor.enabled` 非布尔（错误信息含字段名）。`gates` 段已在旧版本移除：出现即加载期报错，迁移提示指向 `dispatch/runs` 与决定日志。

**预算配置的加载期错误**：`budget` 必须是普通对象，`null`、数组或字符串都拒绝；允许的键只有 `enabled` / `mode` / `limits` / `thresholds` / `diagnostics`。`budget.enabled` 与 `budget.diagnostics` 必须是布尔值；`budget.mode` 为 `remind` 或 `enforce` 时报「阶段 1 未实现，请改 observe」，其它非 `observe` 值报只支持 `observe`。`budget.breaker` 明确报「属阶段 2，阶段 1 未实现；请删除 breaker 段」，任何其它未知预算键也报错并列出允许字段。`budget.limits` 必须是普通对象且只允许 `wallElapsedMs` / `effectiveSteps` / `tokens`；前两者为 `null` 或正安全整数，`0`、负数、小数、字符串、非有限数和超出安全整数范围都拒绝。`budget.limits.tokens` 必须是普通对象且只允许 `input` / `cacheRead` / `cacheWrite` / `output` 四个桶，每桶为 `null` 或正安全整数，`totalTokens` 不是可选桶并会报错。`budget.thresholds` 必须是恰好 3 项的数组，每项是大于 0 且不超过 1 的有限数字，并严格递增；缺项、多项、字符串、`0`、负数、超过 1、`NaN`、重复或乱序都拒绝。错误信息包含具体字段名或索引与允许范围，便于直接修正。

`writePolicy.*` 的键名由 `resolveWritePolicy({})` 的叶子键定义；docs-check 的 DOC005 逐字校验配置表行首键。

## 验证

| 命令 | 期望 |
|---|---|
| `npm ci`（在 `plugins/dispatch-protocol` 执行） | 安装 `@deepseek-ai/dsh-tools` 的 devDependency 副本，exit 0；lockfile 已提交，`node_modules/` 不入包 |
| `node plugins/dispatch-protocol/test.mjs` | 全绿（fail 0、exit 0） |
| `node plugins/dispatch-protocol/test-budget-ledger.mjs` | 纯账本离线回归：配置、unknown、幂等、阈值审计、委派、活跃时间、失败指纹、collect、归因、进展、requirement、reset 与 dispose，全绿（fail 0、exit 0） |
| `node plugins/dispatch-protocol/test-budget-runtime.mjs` | 阶段 1 适配离线回归：默认 observe、宿主事件映射、`/dispatch-budget`、无新增工具 / 消息 / guard、降级、卸载与诊断文件，全绿（fail 0、exit 0） |
| `node plugins/dispatch-protocol/scripts/docs-check.mjs` | 无参扫仓库根，`fail=0`，exit 0 |
| `node plugins/dispatch-protocol/scripts/check-anchors.mjs` | 无参扫 `README.md` 与 `plugins/*/README.md`，`fail=0`，exit 0 |
| `node plugins/dispatch-protocol/scripts/docs-check.mjs --self-test` | `fail=0`，exit 0 |
| `node plugins/dispatch-protocol/scripts/verify-install.mjs --profile <profile>` | 安装副本与仓库一致；`executor-bundle` 单项（`scripts/verify-install.mjs#assessExecutorBundle`）核验 `preset-dispatch-executor` / `tool-subagent-exec` 唯一 insert、五字段无钉路、stock 组合 / 条件 shell / persona / compaction 与 executor native root / 精确 allow / 直接层唯一；`readonly-spike-roots` 单项（`scripts/verify-install.mjs#assessReadonlySpikeRoots`）核验 readonly / spike native root、name、精确 allow 与直接层唯一 |

`docs-check.mjs` 是插件自带的确定性检查器：纯 Node、零依赖、只读。无参时从 cwd 扫「当前事实文档」——`AGENTS.md`、`README.md`、`docs/agent/**`、`plugins/*/README.md`、`docs/superpowers/specs/**`；跳过 `docs/reviews/`、`docs/superpowers/plans/`、`node_modules/`、`.git/`、`tmp/`。检查项：

- **DOC001** 括号平衡；**DOC002** 三反引号围栏成对闭合；**DOC003** 同一表格块列数一致；**DOC004** 行内相对链接目标存在；**DOC005** 配置表行首的 `writePolicy.*` 必须逐字命中输入键集合。

`verify-install.mjs` 的 `executor-bundle` 单项只看 bundle 的 `cordis.patch.yml`：重复目标 insert id → `duplicate`；缺 preset/tool 块 → `missing`；工具字段错、额外 `agentOptions` / `allowedAgentPresets` / provider-model-effort-maxTokens 钉路、缺必需 stock 插件、条件 shell 偏差、persona 缺 `NEEDS_CONTEXT` / `send_message`、compaction / pruner 配置漂移、executor native root 缺失 / name 错 / 重复 / `config.allow` 不精确 → `incomplete` 且 FAIL detail 逐项点名。`readonly-spike-roots` 单项核 `preset-dispatch-readonly` / `preset-dispatch-spike` 直接层唯一 `tool-registry-native`、name 与精确 allow；偏离返回 `missing` / `incomplete` 且 FAIL detail 点名角色与原因。既有 `readonly-tool`、`spike-tool` 与 `route-coverage` 判定不变。

机器判不了「这句话与它引用的代码是否一致」，所以文档批要交「断言 → 代码位置」表：表空（纯措辞 / 格式 / 排版）→ docs-check 绿即收口；表非空 → 派 1 次有界只读评审。`AGENTS.md` 与 `docs/agent/*` 属注入面，断言表强制非空。

真机口径另走临时 profile：`dsh plugin --profile <临时profile> add "link:<仓库根>/plugins/dispatch-protocol"`；无标记项目应看到 `auto` 提级提示，写 `{"mode":"full"}` 的项目再 headless 问系统提示词「派发纪律」里的六条，模型应逐条复述。

0.31.0 的阶段 1 新回归拆为两份独立文件：`test-budget-ledger.mjs` 覆盖纯账本归约，`test-budget-runtime.mjs` 覆盖宿主适配、用户命令、降级与诊断。唯一集成入口 `node plugins/dispatch-protocol/test.mjs` 在文件头用两行 side-effect import 同时引入它们，因此一次运行覆盖旧测试与两份新测试；旧测试断言未改。两份文件也可用上表命令单独运行。离线回归只证明纯逻辑与假宿主契约；阶段 1 的 stock / 真机验收按上面的真机口径另行执行并记录实际结果，不能用离线结果替代，本文不预写其通过结论或计数。

### 0.30.0 最终验收记录

最终代码提交 `1ec19bb`（后续仅文档批）。以下为已执行结果，不承诺固定百分比：

- 离线：`test.mjs` 197/197；`docs-check.mjs` 与 `check-anchors.mjs` `fail=0`；native allow 修订独立评审 PASS。
- 安装核验：安装副本 17 个文件一致；`executor-bundle` 与 `readonly-spike-roots` 全 PASS。
- 核心 stock 111/111：executor `request/header` 13 工具 / 10919 B；readonly 4 工具 / 2284 B；spike 5 工具 / 5792 B；standard 36 工具 / 40906 B（原样本对照 41539 B）。三类 dispatch 角色 header 均无 `cua_run_code` / 未列工具，CUA 探针返回 `UNKNOWN_TOOL`；standard 上 `cordis_inspect` 可用。
- 真实执行：executor 完成真实小文件写入 + 窄断言测试，root 集成命令 exit 0，最终正文自动回传。
- 强路由 45/45：root 使用 flash；无参 executor child 以 v4-pro `completed`，证明采用官方 `defaultModel`；显式 flash 覆盖 PASS；可选负向 allowlist 未做。
- 回滚 / 静态档位 42/42：`auto` / `off` / `shadow` 下 readonly 均 4 工具；`executor.enabled:false` 时 full root 有 `dispatch_collect`、无 `subagent_exec` 与 `wait_agent`，readonly / spike 仍为 4 / 5 工具；恢复开关后 `subagent_exec` 与动态角色 deny 恢复；profile patch 逐字节恢复。所有临时 Host 已停止。
- 平台与提示词边界：Windows 实测得到 `pwsh`；Linux 只验证官方平台条件表达式与离线测试，未宣称 Linux 真机 header。CUA 独立 prompt guidance 可能仍有残留，判据是实际 `request/header` 与调用 `UNKNOWN_TOOL`，不宣称 prompt 零残留。

## 已知坑

- **系统提示词改动会影响 KV 缓存前缀**：`order` 与正文变化会让后续请求失去前缀复用；规则固定后不要频繁改。
- **section 名重复会报错**：同一 profile 只能挂一个 `dispatch-protocol`；改配置用同 id 覆盖，不要重复插入。
- **守卫只覆盖一个面**：唯一的硬拦截是根代理 `write` / `edit` 的参数路径越界；`pwsh` 里的 `Set-Content` / `Remove-Item`、`git` 操作与其它工具都不拦，只在观测口径里计为写入。
- **整目录清理 `dispatch/` 会删掉项目激活文件**：`dispatch/protocol.json` 是档位/策略的唯一真相；`Remove-Item -Recurse dispatch`、`rm -rf dispatch`、`git clean -fdx` 会把项目降回 `auto`，控件随即显示「未激活」。清理工件时逐文件删除并保留该文件；误删后在该项目执行 `/dispatch init`（或点控件「激活」）重建，原手写字段会丢。
- **只识别 `file_path` / `path`**：参数里两个都没有时守卫直接放行，观测行按「未知路径」计数。
- **fail-open**：守卫内部异常按放行处理、日志写失败不影响调用；检查点判定与投递异常同样吞掉——「没提醒」不等于「没问题」，补救只能看决定日志。
- **override 是文件不是散文**：正文里写「豁免」「直接做」彻底无效；每会话有效、新会话必须重写；它仍是单文件，并行会话可互相复用；取不到会话开始时间时跳过新鲜度判断（日志 `override-unbounded`）。
- **记账在 TEMP 里**：`log` 默认落系统临时目录，不随仓库版本化；要长期留档就把路径指到固定位置，或写 `false` 全关。
- **观测计数与守卫是两套口径**：观测行按去重路径计、失败写入不计；检查点的只读判定按调用名、尝试即算（失败或被拒也算执行类）；守卫只看参数路径，不解析 `pwsh`。
- **控件只读默认标记路径**：浏览器控件拿不到 profile 的配置，读路径硬编码为 `dispatch/protocol.json`，丢弃 `projectSwitch.path`。自定义了该字段的项目**以 `/dispatch` 为准**；控件的显示会一直是「未激活」，点激活写的是自定义文件，控件仍读不到。
- **auto 没有兜底**：默认档只注入提示，模型漏问就等同无纪律；需要「保证不裸奔」的项目显式写 `{"mode":"full"}`。
- **升级工具依赖宿主工具面**：0.27.0 静态 import `@deepseek-ai/dsh-tools/pipeline` 的 `AgentToolRegistry`，并要求 `ctx.tools.include` 可用。模块解析失败会让整个插件行加载失败（stock 冒烟阻断项，`engines.dsh` 只能挡版本、不保证解析）；`include` 或 `registry.register` 抛错时只放弃升级工具并 warn，提示段、写入守卫、检查点、只读沙箱继续工作，模型可请用户点 dock 或输入 `/dispatch full`。插件**不会**退回无条件的 `ctx.tools.register`。
- **整波收集只在能力齐全的 `full` 根代理生效**：缺 `subagents` / `rootOf` / `waitForTreeWork` / Agent 级 `tools.restrict` 或 collect 注册失败时严格降级，不暴露 `dispatch_collect`、保留 `wait_agent`；`auto` / `off` / `shadow` 与子代理永远不提供 `dispatch_collect`，也不因本机制隐藏工具。
- **已 capture 的步骤不追改**：工具面变化从下一步生效；宿主先撤回已声明工具时旧调用可能返回 `UNKNOWN_TOOL`，这是宿主边界；已捕获的 `dispatch_collect` 若仍被分发，在切出 `full`、关闭 `waveWait` 或在子代理上执行后会得到清晰错误，不会继续等待。
- **collect 回合并发 abort 时可能缺观测行（阶段 A 交互已知边界）**：`dispatch_collect` 所在回合被 abort 时，宿主 `agent/turn-stopping` 可能不触发，`dispatch/runs/` 中该回合可能没有观测行；缺行不能证明本回合 `waitCalls` / `collectCalls` 为 0。collect 的交互取消行为本身与 child 完成通知已验收；这是观测边界，不表示代码已修复。
- **executor 可见性不是绝对边界**：本段只针对 `subagent_exec` 的动态 root visibility；工具面本身由三类 preset 的官方 `tool-registry-native.allow` 静态过滤 own + inherited。root visibility 只撤销自己保存的 Agent 级 deny；`restrict` 缺失或抛错时 fail-open（warn + `unavailable` 去重，官方全局注册的 `subagent_exec` 可能仍可见），`rootOf` 缺失 / 失败时保持隐藏并记 `unavailable`；其他插件在同一 Agent scope 直接注册同名工具、以及宿主已经 capture 的步骤都不会被追改，实际 request / header 工具表才是真相。`agent/disposed` 与卸载会释放本机制保存的 disposer 并清 Map，第三方 restriction 不动。
- **executor 是精简工具面，不是第二个沙箱**：静态 official native allow 是三类 dispatch preset 的固有属性：readonly `[read, read_image, glob, grep]`、spike `[read, read_image, glob, grep, bash, pwsh]`、executor `EXECUTOR_REQUIRED_TOOLS + bash + pwsh`，过滤 own + inherited 的声明与执行，在 `auto` / `off` / `shadow` 与 `executor.enabled:false` 下同样生效。动态角色 deny（`plugin.mjs#registerExecutorRoles`）仅在 `executor.enabled` + `full` + `origin=subagent` + 结构 preset 命中时叠加为 inherited 深度防御；root 与 `standard` 子代理不受动态角色 deny。executor 不加入 `readonlySandbox.presets`，是写角色、沙箱继承委派权限；不要把它当只读角色或替代写入守卫与评审。
- **勿依赖 stock 提示扩面**：`tool-subagent-control` 的 stock identity context 仍可能在提示中提 `list_agents`，但 executor 的 `list_agents` / `wait_agent` 由动态角色 deny 隐藏，实际 header / 工具表为准；不要为它造专用包装。CUA 独立 prompt guidance 可能仍有残留，判据是实际 request/header 与调用结果 `UNKNOWN_TOOL`，不宣称 prompt 零残留。缺任一必需工具或需要特殊能力时子代理停报 `NEEDS_CONTEXT`，由主控显式改 `standard`；缺 `read_image` 这类宿主共享能力时切 `standard` 也未必恢复，子代理必须停报，不能宣称回退解决了环境缺失。
- **executor 路由不在仓库钉死**：`tool-subagent-exec` 没有 `agentOptions` / `allowedAgentPresets`，默认采用官方 `defaultModel`，显式路由走官方授权选择；`modelDiscovery: false`，所以 `list_subagent_models` 仍由原 `subagent` 实例提供。要改默认模型用官方设置，不要在 bundle 加 provider / model / effort / maxTokens 钉路（`executor-bundle` 会 FAIL）。
- **两个开关与两套计数不要混用**：`waveWait.enabled` 与 `executor.enabled` 独立，状态表、disposer 与决定日志互不共享；`executor.enabled: false` 仍保留阶段 A 的 `dispatch_collect` / `wait_agent` 行为，`waveWait.enabled: false` 时 executor 仍工作。`executor.enabled: false` 只隐藏 `subagent_exec` 并撤销动态角色 deny，**不**恢复 0.29 readonly / spike 的 CUA / 委派工具面（静态 native allow 不随开关撤销）；完整恢复旧角色须退回 `0.29.0`。自定义 `delegationTools` 不会被自动加入 `subagent_exec`；即便列表排除它，`executorDelegations` 仍独立计数并触发观测行；同一 `subagent_exec` 调用在默认名单下同时计 `delegations` 与 `executorDelegations`，失败也计，不计 `collectCalls`；旧观测行缺这些字段按「未记录」处理，不是零。
- **`dispatch_collect` 超时不取消子代理**：它只结束本次等待，子代理继续运行；默认等待 15 分钟，`timeout_ms` 可设 10000–3600000。等待范围是当前根代理的整棵子树，同根多个无关波次会一起等；收到用户或子代理消息会提前返回，输入仍留在 inbox，插件不 claim、不 remove。
- **Linux 真机 header 未验**：当前真机验收在 Windows 上实测得到 `pwsh`；Linux 只验证官方平台条件表达式与离线测试，不能据此宣称 Linux 真机 header 已实测。可选负向 allowlist 用例也未做。
- **无会话 / 会话未就绪时不显示控件**：该槽要求会话已打开且输入态就绪——还没选 / 建会话、会话打开中、打开失败时整行不渲染，属预期；空白新会话也算就绪；`/dispatch` 在这些状态下始终可用。
- **profile 插件不支持热加载**：装完必须重启 DSH；`dsh plugin update` 失败可能留下半残目录（被打开的子目录进入 delete-pending），只能重启 Windows 清——先完全退出 DSH 再 update。
- **两处钉路换路由要改两处**：只读评审的 `tool-subagent-readonly.agentOptions` 与 spike 的 `tool-subagent-spike.agentOptions` 各写一份；两者不一致只剩运维统一性问题，`verify-install.mjs` 的 `route-coverage` 项只 WARN。子代理默认路由的真相源是官方「子智能体」设置的 `defaultModel`：model-pin 0.6.0 起顶层 `provider` / `model` 被运行时忽略，`verify-install.mjs` 对旧字段只给一条退役提示，**不要求保留、也不拿它做一致性基准**。
- **spike 的 read-only 沙箱写不了临时文件**：见「readonlySandbox」节的已知坑；用内联命令或 stdout 回传，确需落盘走 profile 覆盖 `mode: workspace-write`。
- **预算数字是 observed-only 观察账本，不是完整账单**：只统计插件加载后宿主提交且可见的事件；加载前历史、出进程叶子、绕过事件管线的直接调用都看不到，注册时不枚举现存 Agent、不订阅 agent/created、不预热缓存，仅在真实事件上惰性解析并缓存 root。缺失的 usage 是 `unknown` 而不是零，`observedSubtotal` 只是已观测到的 known 小计；`totalTokens` 独立展示，不补四桶也不评估阈值。墙钟含人类离开时间，`agentActiveSum` 不能冒充墙钟；归因和进展只认显式证据。账本在内存里，重启、卸载或关闭即丢，不能把它当持久账单或全局硬上限。
- **阶段 1 没有提醒、拦截或熔断**：`observe` 的 `thresholds.reached` / `exceeded` / `audit`、`failures.consecutive`、`collect.timeoutStreak` 都只是观察记录，到了 50% / 80% / 100% 或同一失败反复出现，也不会发消息、拒绝新增委派、注册预算 guard、取消子代理或签发探测许可。`remind` / `enforce` / `breaker` / `wouldReject` 属阶段 2，没有配置项或开关；写 `mode: remind` / `mode: enforce` / `breaker` 会在加载期报错，不要照其它工具的习惯把它们写进 profile。
- **预算默认不落盘，`diagnostics: true` 只写系统临时目录**：默认 `budget.diagnostics: false` 时事件、`reset`、`bind` 与卸载都不会创建预算文件，账本只在内存；开启后只追加 `os.tmpdir()` 下的 `dispatch-protocol-budget-diagnostics.jsonl`，内容是生命周期、显式干预和降级诊断，不是逐事件账本或 token 流水，卸载也不会删除该临时文件。写失败只 warn 一次并保留内存，不会回落写 cwd；它与顶层 `log` 的决定日志、`dispatch/runs/` 回合观测行是三套独立产物。
- **collect 超时与取消要靠显式证据，不猜文本**：`dispatch_collect` 的 `timeoutStreak` 只由明确超时证据递增，普通失败、无状态标记的纯文本、其它工具都不改变它；取消 / 策略拒绝只认结构化标记、已知错误类名或本插件守卫的固定拦截前缀，普通输出写着 timeout / cancelled 不会被当成超时或取消。`read` / `wait_agent` / `job_output` / `dispatch_collect` 的失败也不进真实失败指纹。完整口径见「工具结果、取消与 collect 的纯文本边界」。

## 回滚

- 临时停用：插件页关掉组合包，或在 profile 的 `cordis.patch.yml` 给该行加 `disabled: true`；重启 DSH 后规则段、写入守卫、检查点全部消失。
- 只回滚 0.29.0 的整波收集：在 profile 的 `cordis.patch.yml` 给 `dispatch-protocol` 行的 `config` 加 `waveWait: { enabled: false }`（`config` 整体替换，抄全 `enabled`、`order`、`writePolicy`、`checkpoint` 等字段），重启 DSH 后 `dispatch_collect` 隐藏、`wait_agent` 保留，回到 0.28.0 的等待行为；规则段仍含等待条款，但工具不可用时按规则直接结束回合等完成事件。0.30.0 的 executor 独立于此开关，仍继续工作。
- 只回滚 0.30.0 的动态 executor 可见性与角色 deny：在 profile 的 `cordis.patch.yml` 给 `dispatch-protocol` 行的 `config` 加 `executor: { enabled: false }`（`config` 整体替换，抄全 `enabled`、`order`、`writePolicy`、`checkpoint`、`waveWait` 等字段），重启 DSH 后 `subagent_exec` 对所有 Agent 隐藏、三类动态角色 deny 撤销，阶段 A 的 `waveWait` / `dispatch_collect` / `wait_agent` 行为保留。**它不撤销** 三类 preset 的静态 `tool-registry-native.allow`，所以 readonly / spike 仍没有 CUA / 委派 / workflow 面，不是完整恢复 0.29 角色工具面。把 `enabled` 恢复为 `true` 即重新启用动态层。
- 只回滚 0.30.0 的只读 / spike 收紧（含静态 native allow 与动态角色 deny）：`executor.enabled: false` 只撤销动态角色 deny 并隐藏 `subagent_exec`，不会撤销 preset 的静态 `tool-registry-native.allow`；要让 readonly / spike 恢复 0.29 的 CUA / 委派工具面，必须退到 `0.29.0` 安装副本（0.29 没有 native allow、`subagent_exec` / `dispatch-executor` 与动态角色 deny）。若只需撤销动态层而保留静态窄面，用上一项的 `executor.enabled: false`。
- 只回滚 0.31.0 的预算观测：在 profile 的 `cordis.patch.yml` 给 `dispatch-protocol` 行的 `config` 加上 `budget: { enabled: false }`，并抄全其它字段（`config` 整体替换，不深合并；默认的 `enabled`、`order`、`writePolicy`、`checkpoint`、`waveWait`、`executor` 等都要保留，完整预算形状见 `cordis.patch.yml` 的注释示例）。重启 DSH 后不注册任何预算监听、命令或诊断，也不做预算能力探测或告警；提示词、四档、写入守卫、检查点、`waveWait`、`executor` 与观测行照常工作。内存账本随重启消失；把 `enabled` 改回 `true` 再重启即重新启用观测，默认不落盘，无需清理业务项目数据。
- 从 0.31.0 退回 0.30.0：用 0.30.0 对应旧提交的 Git 地址重新安装（本仓库不发 npm 包）；0.30.0 没有预算账本、预算诊断与 `/dispatch-budget`，观测功能随降级一起消失，建议同时从 profile 手写的 `config` 中删掉 `budget` 字段，避免留下旧版本不读取的死配置。默认账本只在内存，没有用户数据要迁移；曾显式开启 `budget.diagnostics` 的临时 JSONL 位于系统临时目录且卸载不删除，可按需手动清理。回滚后确认 `/dispatch-budget` 不再存在，原有 executor 与 `dispatch_collect` 行为仍正常。
- 只退只读评审：给 `preset-dispatch-readonly` / `tool-subagent-readonly` 两行加 `disabled: true`；单关沙箱收窄用 `readonlySandbox: { enabled: false }`。
- 停用 spike：profile 同 id 覆盖 `tool-subagent-spike` 与 `preset-dispatch-spike` 两段各加 `disabled: true`（或删除这两段覆盖行退回 bundle 默认）。
- 退到旧版本（含 0.28.0）：用对应旧提交的 Git 地址重新安装（本仓库不发 npm 包）；旧配置里的 `gates` 段要先删掉，否则加载期报错。从 0.29.0 退回 0.28.0 时，旧版本不识别 `waveWait`，建议同时从 profile 的 `config` 中删掉该字段；回滚后应确认根代理的 `wait_agent` 重新可见、`dispatch_collect` 消失。
- 从 0.30.0 退回 0.29.0：用旧提交重新安装；旧版本不认识 `executor` 字段与 `subagent_exec` / `dispatch-executor` 两条 insert，也没有三类 preset 的 `tool-registry-native` 静态 allow，建议同时从 profile 手写的 `config` 中删掉 `executor` 字段；回滚后确认 full 根代理不再有 `subagent_exec`、动态角色 deny 与 native allow 都消失（readonly / spike 恢复 0.29 旧角色工具面），且阶段 A collect 行为仍正常。
- 从 0.27.0 回滚到 0.26.0：只恢复旧行为并接受已知缺陷——`{ when }` 在 DSH 0.3 被静默忽略，`ctx.tools.register` 退化为无条件注册，升级工具可能在 `off` / `shadow` / `full` 与子代理上仍可见（`execute` 的 auto 守卫仍拒绝非 auto 切换，不会真的写错档）。回滚后在 README 与台账标注「该版本在 DSH 0.3.x 上有已知可见性故障」，不要把它描述成可用修复。
- 回滚只需重启 DSH，不改用户项目；`dispatch/` 下的台账与观测文件可保留。

## 版本历史

| 版本 | 要点 |
|---|---|
| `0.31.0` | 多代理预算治理阶段 1：默认 `budget.enabled: true`、`budget.mode: observe`，每个 root 会话树一本纯内存只读账本，纯账本归约与宿主适配拆在 `lib/budget-ledger.mjs`、`lib/budget-runtime.mjs`，`plugin.mjs#registerBudget` 薄注册；四桶 token 各自 `known` / `unknown` 且不补零，`totalTokens` 独立不评阈值，`effectiveSteps` 与 `attempts` 分开，委派 started / completed / errored / aborted 分开，墙钟、根活跃与活跃和分列，失败指纹与合法重复读取分开，collect 连续超时只认明确证据，归因与进展只认显式标记，阈值只在 `reached` / `exceeded` / `audit` 留观察记录。新增人类命令 `/dispatch-budget`：无参可读文本、`json`、`reset <原因>` 仅重置当前 root 并开新 epoch、`bind <requirement-id>` 仅显式绑定并只对之后事件生效；命令只返回用户回执，不发模型消息。默认不新增模型工具 / 预设、不改提示词、不提醒、不拦截、不取消、不落盘；`budget.enabled:false` 全部不注册，`budget.diagnostics:true` 才写系统 tmpdir 下插件命名 JSONL 且失败只 warn 保内存。配置校验覆盖 `enabled` / `mode` / `limits.*` / `thresholds` / `diagnostics` 并在加载期报可读错误；`remind` / `enforce` / `breaker` 属阶段 2，未实现且不可配置。包与 lock 根版本升 `0.31.0`，`files` 加入独立回归文件，`test.mjs` 以两行 side-effect import 接入同一集成入口；无新依赖。阶段 1 的 stock / 真机验收不在此条宣称通过，实际结果以发布记录为准。 |
| `0.30.0` | 精简执行角色（阶段 B）：新增唯一 insert `preset-dispatch-executor` + `tool-subagent-exec`（stock 组合、官方条件 shell、persona `NEEDS_CONTEXT` / `send_message`、compaction / pruner、五字段无 `agentOptions` / 钉路）；`subagent_exec` 只给 `executor.enabled` + `full` 的精确 live 根代理，其它 Agent 默认 `restrict({ deny: ['subagent_exec'] })`，`rootOf` 不可用保持隐藏并记 `unavailable`，`restrict` 不可用 fail-open 并 warn / `unavailable` 去重；`dispatch-readonly` / `dispatch-spike` / `dispatch-executor` 在 full 子代理上按结构 preset 叠加动态角色 deny（readonly / spike 移除 CUA 与委派 / workflow，executor 移除全部非执行工具，不 deny 必需工具 / `send_message` / `job_*` / `bash` / `pwsh`）；`dispatch-spike` shell 改官方条件；规则 1 补普通批 `subagent_exec` 与特殊能力回退 `subagent` + `standard`，`AUTO_TEXT` 与自定义 `rules` 不变；默认 delegation 名单加 `subagent_exec`，观测行新增 `executorDelegations`（与 `delegations` 双计、失败也计、不计 collect，旧行未记录）；`executor.enabled` 与 `waveWait.enabled` 独立可回滚。2026-12-19 按用户指示「按照 dsh 最佳实践」修订：三类 preset 直接层首项各声明唯一官方 `tool-registry-native`（`@deepseek-ai/dsh-tool-registry-native`），静态 `config.allow` 为 `READONLY_NATIVE_ALLOW` / `SPIKE_NATIVE_ALLOW` / `EXECUTOR_NATIVE_ALLOW`，过滤 own + inherited 工具声明与执行；CUA 与未列工具在 preset root 层消失、调用 `UNKNOWN_TOOL`；动态角色 deny 保留为 inherited 防御；readonly / spike 静态窄面在 `auto` / `off` / `shadow` 与 `executor.enabled:false` 下仍生效，`executor.enabled:false` 只隐藏 `subagent_exec` / 撤动态 deny / 保留 `waveWait`，完整恢复 0.29 旧角色须退版本；`verify-install` 新增 `readonly-spike-roots` 并把 native root / 精确 allow 纳入 `executor-bundle`，无新依赖 / UI 文案或 locale 键。最终验收（提交 `1ec19bb`）：离线 197/197、docs-check / check-anchors `fail=0`、独立 native 修订评审 PASS、安装 verify 17 文件与 `executor-bundle` / `readonly-spike-roots` PASS；核心 stock 111/111（executor 13 工具 / 10919 B、readonly 4 / 2284 B、spike 5 / 5792 B、standard 36 / 40906 B，原样本对照 41539 B），CUA 探针 `UNKNOWN_TOOL`；强路由 45/45（负向 allowlist 未做）；回滚 / 静态 42/42（profile patch 逐字节恢复、临时 Host 停止）；Windows 实测 `pwsh`，Linux 仅官方条件 / 离线验证。 |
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
