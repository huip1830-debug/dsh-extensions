# Stock 消融与动态角色层精简设计

> 日期：2026-12-19
> 状态：0.30.1 的设计、实施与终验事实均已落地。运行代码已由实现批落地并集成；本文记录已冻结的问题、证据边界、删留面、runner 契约、回滚与已取得的终验事实，不改写旧 spec；最终独立复审结论以主控实际记录为准，本文不预写 PASS。
> 范围：`plugins/dispatch-protocol` 的三类子代理角色；不涉及用户项目、正式 desktop / web profile 或其它插件。

## 1. 问题与决策

0.30.0 为 `dispatch-readonly`、`dispatch-spike`、`dispatch-executor` 同时保留两套工具面机制：preset 直接层的官方 `tool-registry-native.allow` 静态白名单，以及 Agent 级 inherited 动态角色 deny。静态层过滤 own + inherited 的声明与执行，动态层却只能过滤 inherited，因此既漏掉 own-scope 工具，又维护第二份容易漂移的名单、状态机与日志。

决策：0.30.1 作为 patch，只删除经真实消融证明冗余的动态角色层及重复名单、状态与日志；静态 native allow 是角色工具面的唯一真相。无默认配置、schema 或用户行为语义变化。

## 2. 真实证据与边界

- 环境：公开 `@deepseek-ai/dsh-sdk-client@0.3.0-rc.4` 驱动同版本 npm `@deepseek-ai/dsh@0.3.0-rc.4`，Node v24.22.3，Windows；隔离 `DSH_HOME`、workspace、三个独立 profile 与临时变体包，真实运行了 rc.4 的请求装配、角色工具面、工具分发与结果管道。
- 模型与工具探针：模型侧是公开 `LlmAdapter` 注册的确定性 `lab-fake` 测试 adapter，不是真实模型；`cua_run_code` 用公开 `createScope(agent.ctx, agent)` 与 own-scope `scope.ctx.tools.register` 测试 fixture 复刻 CUA program-mode 的注册缝，不操作桌面、schema 自定义；`lab_unlisted` 是故意不列入任何名单的全局测试 fixture。
- `both` 与 `native-only`：0.30.0 源码上 `native-only` 仅把 `registerExecutorRoles` 装配替换为无副作用空函数；两变体三角色的实际 `request/header.tools` 原始定义逐字节等价，`schemaBytes` 2284 / 5792 / 10919 逐角色相同，正向调用成功（executor 为 `read` 与 `write` 双正向）且负向调用结果一致。
- `dynamic-only`：仅从副本 `cordis.patch.yml` 删除三个 preset 的 native allow；三角色 header 均出现 `cua_run_code` 与 `lab_unlisted` 且实际调用成功，`schemaBytes` 2896 / 6404 / 11531。这证明动态黑名单挡不住 own-scope 工具也漏掉未列工具，只证明两层差异，不证明动态层更安全。`workflow` / `todo_write` 在全部变体都不存在，不能当作动态 deny 单独生效的证据。
- 最终 0.30.1 新采：在保留的 rc.4 隔离 lab 新建 `final-out` 与三个 `final-*` profile，对采集时的当前工作区 0.30.1 原样源码（`dispatch-protocol@0.30.1`）重新启动真实 Host、运行真实工具管道并新采公开订阅原始通知。三角色实际 `request/header.tools` 与旧 `both` / `native-only` 原始 schema 逐字节相同，`schemaBytes` 仍为 2284 / 5792 / 10919，完整 schema 深比较相等，header 与 adapter 实际请求 `options.tools` 一致；正向 readonly `read`（`LAB_READ_OK`）、spike `pwsh`（stdout `LAB_SPIKE_OK`、`isError=false`）、executor `read` 与 `write`（实际新建 22 bytes 文件，内容 `LAB_WRITE_OK original\n`）均成功；三角色四条负向 `cua_run_code` / `lab_unlisted` / `workflow` / `todo_write` 全部 `UNKNOWN_TOOL`。三个运行命令 exit 0、`closed: true`、`stderrTail` 为空，Host 全停证明 `matchingHostCount=0`。机器可读证据为 `dispatch/stock-ablation-final-evidence.json`（90489 bytes，SHA-256 `2A7B7FACD181B6B43B16E740795934FDE784E4A66951D18D54A3F06980FFC661`），旧 `dispatch/stock-ablation-live-evidence.json` 只作 schema 对照 oracle、未修改。
- root 可见性：最终 lab 已实测三种 `request/header`。默认 `full`：有 `dispatch_collect` 与 `subagent_exec`、无 `wait_agent`，root 37 工具；`executor.enabled=false`：有 `dispatch_collect`、无 `subagent_exec` 与 `wait_agent`，root 36 工具；`waveWait.enabled=false`：无 `dispatch_collect`、有 `subagent_exec` 与 `wait_agent`，root 37 工具。后两者为 header-only，spawn 0 子代理，只证明 root 头可见性，不等价于整套旧降级矩阵，也不是官方 Desktop CUA 证据。root visibility 撤销与 waveWait 的 `wait_agent` deny 属白名单外独立机制，本补丁未修改其运行代码，仍由回归保护。
- 独立原始复核：未参与实现 / 采集的独立只读代理 `subagent_spike` 不写文件、不启动 Host，从公开 SDK 原始通知独立复算，摘要见 `dispatch/stock-ablation-raw-audit.md`：旧三变体与 final original 各 175 条通知、4 个 request/header，executor-off / wavewait-off 各 20 条、仅 root header；独立重算 `both` / `native-only` 三角色完整 schema 深相等且 UTF-8 字节相等，final original 与二者逐角色相等，dynamic-only 只额外出现 `cua_run_code` 与 `lab_unlisted`；独立配对原始 tool/call 与 tool/result，四个完整运行各 19/19 一对一；原始 adapter-requests 与 header tools 50/50 深相等且字节相等；final root 三种原始 header 与上一条一致；六个冻结 bundle / profile 副本与证据 bundleHash / source 指纹独立重算一致，36 个 rawEvidence 文件大小 / SHA-256 一致。这是原始记录内部一致性复核，不是独立重跑 Host，也不证明记录不可伪造。
- source 指纹时点：采集后仓内唯一 source 漂移为开发期 `lib/stock-ablation.mjs` 的 oracle 强化（final 采集后经评审修复），门槛见第 4 节；`plugin.mjs`、`cordis.patch.yml`、`lib/executor.mjs` 等其余 12 个运行文件与 final 冻结副本逐字节一致，且该 oracle 不被运行时 import，不推翻原始 header / 调用结论；但最终证据记录的 source 指纹（canonical runtime fingerprint `F28EDC30807E6D85EF1A6E84BC756B814C5F4AB13B736F8B8AB45D07320DE6D9`）只代表采集时点，不代表之后仓内源码的实时指纹。
- 记录：旧三变体 live notes / evidence 为 `dispatch/stock-ablation-live-notes.md` 与 `dispatch/stock-ablation-live-evidence.json`，最终新采为 `dispatch/stock-ablation-final-notes.md` 与 `dispatch/stock-ablation-final-evidence.json`，独立复核为 `dispatch/stock-ablation-raw-audit.md`；均为工作区采集与复核记录，不随插件包分发，主控实际校验器对适用的 lab 证据结论为 PASS，范围仅限上述 lab。
- 边界：以上只证明该公开 SDK rc.4、Windows 隔离 lab、`lab-fake` 与 own-scope 测试 fixture 下的三角色工具声明 / 调用面及有限的 root 头可见性；不是官方 Windows CUA 原生 provider、不是 Electron Desktop Host、不是真实模型自然产生的 `tool_calls`，不宣称全平台、其它 provider 或未来宿主版本同样成立，也不宣称时间、token 或质量上的节省。

## 3. 冻结的保留面与删除面

**保留，不得误删：**

- 三个 preset 直接层唯一 `tool-registry-native` 及静态 allow：readonly `[read, read_image, glob, grep]`、spike `[read, read_image, glob, grep, bash, pwsh]`、executor `EXECUTOR_REQUIRED_TOOLS + bash + pwsh`；平台条件仍只提供一个 shell，名单来源 `lib/executor.mjs`，`executor.enabled` 与项目档位不撤销它。
- `subagent_exec` 的 root visibility 独立 deny / 撤销：`plugin.mjs#registerExecutorVisibility` 对每个 Agent 默认 `restrict({ deny: ['subagent_exec'] })`，仅 `executor.enabled && full && 精确 live root` 撤销自己保存的 deny；`executor-visibility` 决定日志与 fail-open 边界保留。
- waveWait 对根 `wait_agent` 的独立 deny：`plugin.mjs#registerWaveWait` 仅在能力齐全的 full 根安装一次 `restrict({ deny: ['wait_agent'] })`，降级保留 `wait_agent`；`wave-wait` 日志与独立开关保留。
- `executor.enabled` 默认 `true`：仍只控制 `subagent_exec` 可见性，`false` 对所有 Agent 隐藏它；不撤静态 native allow、不恢复 0.29 旧角色工具面、不影响 waveWait。`waveWait.enabled` 默认 `true`，两者独立。
- 三 preset、两个新 insert、规则文本、`AUTO_TEXT`、观测字段、已发布配置字段与 schema 全部不变；`subagent_exec` / `dispatch-executor` 的普通批默认与特殊能力显式回退原 `subagent` + `standard` 规则不变。

**删除，仅内部机制：**

- `plugin.mjs#registerExecutorRoles` 及 readonly / spike / executor 三类 Agent 级动态角色 deny 的装配、名单、preset 跟踪状态、disposer 与 `executor-role` 决定日志；复合 refresh 只保留升级工具、waveWait、executor visibility。
- `lib/executor.mjs` 中重复的 `DELEGATION_AND_WORKFLOW_TOOLS`、`READONLY_SPIKE_DENY_TOOLS`、`EXECUTOR_DENY_TOOLS`；executor 的 `list_agents` / `wait_agent` 由 `EXECUTOR_NATIVE_ALLOW` 的静态排除决定，不再解释成动态 deny。
- 上述删除只影响内部实现与日志种类，不删任何配置字段，不需要用户迁移；回退到 0.30.0 只恢复冗余动态层，不能据此宣称获得实测缺失的 own-scope 或未列工具拦截。

## 4. 开发期 runner 契约

以下能力只在仓库开发期用于复现与判定，不进入插件运行路径：不注册 Host 工具、不订阅会话、不随插件装载、不读用户会话、不写用户项目、不启动 Host、不新增依赖。

- **纯 oracle** `lib/stock-ablation.mjs#evaluateAblation(evidence)`：不启动 Host、不读会话、不写文件的确定性判定，返回 `{ status, reasons, comparisons }`。顶层只接受 `schemaVersion: 1`、精确 `hostVersion: '0.3.0-rc.4'`（不做前缀 / 大小写 / 空白归一）与可判定平台 shell 的 `platform`（`win32` → `pwsh`，`linux` / `darwin` / `freebsd` / `openbsd` / `sunos` / `aix` → `bash`）；`both` / `native-only` / `dynamic-only` 三变体与每变体 readonly / spike / executor 三角色必须各出现且仅一次；每变体 `bundleHash` 必须是 64 位十六进制 SHA-256 形状，大小写 hex 等价。每角色只接受 `source: 'request/header'`；`toolNames` 与 `toolSchemas.name` 必须非空、无重复且集合一致；`schemaBytes` 必须是非负整数且等于 `Buffer.byteLength(JSON.stringify(toolSchemas), 'utf8')`；`positiveCalls` / `negativeCalls` 必须非空、形状合法且同名不重复。
- **探针门槛**：`positiveCalls` 每条已报告记录必须 `ok: true` 且工具已在 header 声明；每角色必需正向为 readonly `read`、spike 当前平台唯一 shell（本 lab 为 `pwsh`）、executor `read` 与 `write`；缺必需正向为 `INCONCLUSIVE`，已报告正向失败或未在 header 声明为 `FAIL`。`both` / `native-only` 每角色必须记录 `cua_run_code` / `lab_unlisted` / `workflow` / `todo_write` 四条负向，全部 `code: 'UNKNOWN_TOOL'`、`ok !== true` 且不得出现在 header；`dynamic-only` 每角色必须实际成功执行 `cua_run_code` 与 `lab_unlisted`（`ok: true` 且已出现在 header），`workflow` / `todo_write` 仍须 `UNKNOWN_TOOL` 且未声明；缺必需负向为 `INCONCLUSIVE`，结果不符为 `FAIL`；任何 `ok: true` 与 `code: 'UNKNOWN_TOOL'` 同时出现即 `FAIL`。spike / executor 的 header 必须恰有一个平台 shell 且等于预期（缺失、多个或非预期均为 `FAIL`）；`both` / `native-only` 的 header 声明任一负向探针工具、或 `dynamic-only` 声明 `workflow` / `todo_write` 均为 `FAIL`。
- **删除门槛与状态口径**：`both` 对 `native-only` 逐角色比较工具集合（顺序无关）、完整 `toolSchemas`（按 `schema.name` 对齐后用 `isDeepStrictEqual` 深比较，数组顺序无关）、`schemaBytes` 相等，以及正负向调用结果摘要按 name 对齐比较 `ok` 与归一 `code` 相等（忽略 `outputExcerpt` / `filePath` / `fileContent` 等变体特定字段），任一不等即 `FAIL`，不只比较工具名集合。`dynamic-only` 至少一个角色 header 实际含 `cua_run_code`，否则 `FAIL`；`comparisons[].staticAllow` 只作辅助诊断，不能替代 header 证据。缺 header、非 `request/header` 来源、重复或冲突条目、缺变体 / 角色 / 探针、证据版本 / 平台不可判、`schemaBytes` 自报与重算不符均为 `INCONCLUSIVE`；证据完整但不符合预期为 `FAIL`；任何 `INCONCLUSIVE` 优先于 `FAIL`，全部硬门槛通过才 `PASS`，绝不把「没看到」当 PASS。
- **变体生成 CLI** `scripts/create-stock-ablation-variant.mjs --source <pluginDir> --variant both|native-only|dynamic-only --output <newDir>`：输出必须是尚不存在的新目录，永不写源，源形状漂移、输出已存在、参数错误或读写失败拒绝且不覆盖；仅普通文件与目录，跳过 `node_modules` 与已有 `variant-manifest.json`。`both` 原样复制；`native-only` 旧源只停用唯一角色装配并保留函数定义、refresh 列表、root visibility、waveWait，新基线无活动角色装配时原样复制并标 `alreadyNativeOnly: true`、`changeList: []`；`dynamic-only` 只删副本 cordis 中三个 preset 各自的 native allow 节点。输出写确定性 `variant-manifest.json`，含 `schemaVersion`、`variant`、`sourceFingerprint`、`outputFingerprint`、`changeList` 及可选 `alreadyNativeOnly`；指纹为 SHA-256，覆盖除 `node_modules` 与 manifest 自身外的普通文件，按相对 POSIX 路径 UTF-16 code unit 排序，按路径 / 内容字节长度加原始字节确定性哈希，无时间戳、绝对路径或平台信息。退出码 0 已生成、1 拒绝或失败、2 参数错误。
- **校验 CLI** `scripts/verify-stock-ablation.mjs <evidence.json>`：只读已经采集的离线 JSON，恰好一个参数，不启动 Host、不读会话、不写文件。stdout 首行 `stock-ablation: <STATUS>`，随后每个原因一行 `[FAIL|INCONCLUSIVE] <code> — <message>`；输入错误写 stderr，格式同口径。退出码 0 = PASS（证据完整且全部符合门槛）、1 = FAIL（证据完整但不符合预期）、2 = INCONCLUSIVE（不可判定 / 输入错误）。脚本与模块被 import 时无副作用。
- **离线回归** `test-stock-ablation.mjs`：只做纯 oracle、生成器、校验 CLI 的临时文件与假证据测试，不启动 Host；覆盖三种变体、缺 header / 证据、own-scope CUA、shell、`UNKNOWN_TOOL`，以及生成器对 root visibility、waveWait 等独立保护面缺失时拒绝漂移。真实采集脚本、临时 `lab-fake` adapter 与 lab 目录不属于发布包运行面。

## 5. 回滚

- 0.30.1 本身不需要迁移配置；不想保留 0.30.1 时重新安装 0.30.0 旧提交并重启 DSH，字段与默认值相同，只会恢复经证明冗余的动态角色层，不恢复任何已证实的拦截收益。
- 只需关闭 `subagent_exec` 可见性：在 profile 的 `cordis.patch.yml` 同 id 的 `config` 整体抄全后设 `executor: { enabled: false }`；它不撤静态 native allow，也不影响 waveWait。
- 退回 0.29.0 才需要清理 profile 手写的 `executor` 字段：旧版不认识 `executor`、`subagent_exec` / `dispatch-executor` 与静态 native allow，将恢复 0.29 旧角色工具面；waveWait 属 0.29 功能，退回 0.28.0 时按 README 移除该字段。

## 6. 验收口径

- **真实证据**：主控实际校验器对旧三变体 rc.4 lab 证据为 PASS；最终 0.30.1 原样源码在保留的 rc.4 隔离 lab 新采的 `dispatch/stock-ablation-final-evidence.json` 也通过：三角色新采 schema 与旧 `both` / `native-only` 逐字节相同（2284 / 5792 / 10919 bytes），正向探针全部成功，四条负向全部 `UNKNOWN_TOOL`，root 默认 `full`、`executor.enabled=false`、`waveWait.enabled=false` 三种 `request/header` 可见性已实测，后两者 header-only、不 spawn 角色。详见 `dispatch/stock-ablation-final-notes.md`。
- **独立原始复核**：`dispatch/stock-ablation-raw-audit.md` 记录独立只读代理从公开 SDK 原始通知复算 schema、19/19 调用配对、50/50 adapter-header、root header 与 hash；这是原始记录内部一致性复核，不是独立重跑 Host。采集后唯一 source 漂移为开发期 oracle 强化，其余 12 个运行文件不变且该 oracle 不被运行时 import，source 指纹只代表采集时点。
- **强化 oracle 的真实 CLI**：主控在 oracle 强化后实际执行 `node plugins/dispatch-protocol/scripts/verify-stock-ablation.mjs dispatch/stock-ablation-live-evidence.json`，输出 `stock-ablation: PASS`，exit 0（记录见 `dispatch/stock-ablation-raw-audit.md`）。
- **离线集成**：最终 `node plugins/dispatch-protocol/test.mjs` 由主控离线集成执行，237/237 通过（`tests 237` / `pass 237` / `fail 0`），exit 0（日志 `dispatch/2026-12-19-stock-ablation-integration-v2.log`）。
- **文档闸门与复审**：此前 `node plugins/dispatch-protocol/scripts/docs-check.mjs` 已 `fail=0`；`node plugins/dispatch-protocol/scripts/check-anchors.mjs` 在修复锚点后 `fail=0`。本轮文档修订后的 docs-check 与最终独立复审结论由主控实际执行并记录，本文不预写新的 docs-check 数字或最终复审 PASS。
- **边界**：以上结论只限公开 SDK rc.4、Windows 隔离 lab、`lab-fake` 与 own-scope 测试 fixture，不是官方 Windows CUA 原生 provider、不是 Electron Desktop Host、不是真实模型；不证明全平台或未来宿主，不宣称时间、token 或质量节省。
- **发布语义**：版本 0.30.1；`package.json` `files` 含 `test-stock-ablation.mjs`，`lib/` 与 `scripts/` 已覆盖新模块与两个 CLI；无新依赖，`package-lock.json` 根两处版本同步；运行代码只删冗余角色动态层，独立 root visibility 与 waveWait 的 deny 仍保留并由回归保护。
