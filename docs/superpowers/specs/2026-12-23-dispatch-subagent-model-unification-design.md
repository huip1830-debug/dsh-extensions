# dispatch-protocol 子智能体模型选择统一交给官方「子智能体」设置

日期：2026-12-23
状态：已确认（用户在会话中确认三项设计决策：三者统一、同步改 model-pin、清理本机覆盖并更新本机安装副本）
涉及插件：`dispatch-protocol`（0.31.0 → 0.32.0）、`subagent-model-pin`（0.7.0 → 0.8.0）
取代口径：0.22.0 / 0.25.0 对 `subagent_readonly` / `subagent_spike` 的 `agentOptions` 钉路（`2026-11-23-dispatch-readonly-route-sandbox.md`、`2026-11-25-subagent-route-structural-ownership-design.md` 中的钉路部分；两者的 preset 工具面与 `readonlySandbox` 沙箱收窄不变）

## 1. 背景与已核实宿主事实

DSH 0.2.x 时代没有官方「子代理默认模型」配置，因此 `dispatch-protocol` 在工具实例上用 `modelSelection: false` + `agentOptions` 把 `subagent_readonly` / `subagent_spike` 钉到 stock 路由 `deepseek-official/deepseek-flash`；`subagent-model-pin` 也在 0.6.0 收窄为只兜底 fork / workflow / 未记录 continuation。

DSH 0.3.x 已提供官方「子智能体」统一设置（`subagent-model-selection-settings`，服务 `subagentModelSelection`：`defaultModel` / `allowedModels` / `enabled`）。以下事实按本机运行版本 `0.3.0-rc.4` 源码逐行核实（均在安装目录 `node_modules/` 下）：

1. `modelSelection: true` 且不配 `agentOptions` 的 `@deepseek-ai/dsh-tool-subagent` 实例，在调用未传 `provider` / `model` / `reasoning_effort` 时读取 `subagentModelSelection.defaultRoute()`（`@deepseek-ai/dsh-tool-subagent/src/index.ts:203-208`、`:297`）；`defaultRoute()` 独立于 `enabled` 与 `allowedModels`（`src/model-selection-settings.ts:62-70`）。`modelSelection: false` 时 `settingsDefaultRoute` 恒为 `undefined`，工具忽略 `defaultModel`。
2. `defaultModel` 命中时走该模型自身默认 effort（`src/index.ts:306-308` 清掉继承 / 配置的 `reasoningEffort`）；未配 `defaultModel` 时保持原继承行为。
3. 显式传 `provider` / `model`（可带 `reasoning_effort`）时按 `allowedRoutes()` 授权（`src/index.ts:298-301`、`src/model-selection.ts:126-175`）：官方白名单 `enabled: true` 时只允许 `allowedModels` 内的精确路由；`enabled: false` 或未挂载服务时只允许当前父路由。
4. 路由在官方工具的 `execute` 里、调用 `startActivation` **之前**合并进 `agentOptions`（`src/index.ts:312-347`），在子会话物化前完成模型解析与校验（`@deepseek-ai/dsh-subagent/src/manager.ts:360-374`）。这与 `agentOptions` 一样属于创建期路由，不存在 `agent/created` 事后 `select()` 的时序差；冷恢复优先读子会话自身日志记录的模型选择（`@deepseek-ai/dsh-subagent/src/model-selection.ts:25-48`）。
5. 本地 spawn 子代理全部是 `continuable` 描述符（`@deepseek-ai/dsh-subagent/src/manager.ts:362-366`、`src/descriptor.ts:233-242` 只快照 `version` / `mode` / `provider` / `label`，不写 `agentProvider` / `agentModel`）。`subagent-model-pin` 旧注释与 README 把 `readonly` / `spike` 说成 `one-shot` / `tool-pinned` 是过时描述：它们此前被保留只是因为钉路通常不同于父路由。
6. `subagent-model-pin` 当前 `DELEGATION_TOOLS` 只有 `subagent` 与 `subagent_fork`（`plugins/subagent-model-pin/plugin.mjs#DELEGATION_TOOLS`）。`subagent_exec` 不在其中，因此今天已经存在两个边界缺陷：
   - 调用显式传的 `provider` / `model` 恰好等于父路由、而官方 `defaultModel` 不同时，`cur == parentRoute` 让子代理落入 `continuation` 分支，被 model-pin 用 `defaultRoute()` 覆盖掉显式路由。
   - 官方 `defaultModel` 未配置时，子代理继承父路由（`cur == parentRoute`），model-pin 走 `continuation` 兜底去读空 `defaultRoute()` 并误发一次「读不到官方默认模型」告警，而普通 `subagent` 因命中 `official-subagent` 分支不会告警。

## 2. 目标与非目标

**目标**

1. `dispatch-protocol` 的三类委派工具（`subagent_exec`、`subagent_readonly`、`subagent_spike`）模型选择口径完全一致：默认路由真相源是官方「子智能体」`defaultModel`（未配则继承父路由），显式选路走官方 `allowedModels` / 父路由授权。
2. 与 `subagent-model-pin` 同时安装时互不踩踏：model-pin 把这三类工具视同普通 `subagent`（官方工具直管），一律保留创建 / 恢复路由，不 `select`、不读 `defaultRoute()`、不发缺默认模型告警。
3. 保留 `dispatch-protocol` 的三类 preset 工具面（`tool-registry-native.allow`）与 `readonlySandbox` 沙箱收窄不变；`list_subagent_models` 仍只由原 `subagent`（`modelDiscovery: true`）提供，不重复注册。
4. 开源默认值无 provider / model / effort 钉死；给旧 profile 的手写覆盖明确迁移提示与回滚路径。

**非目标**

- 不给官方「子智能体」设置新增按角色分档的字段（官方只有一份 `defaultModel` 与一份 `allowedModels`）。
- 不改 `subagent_fork`、workflow、无委派调用可见的冷恢复 continuation 的 model-pin 兜底逻辑。
- 不自动启用或改写官方 `subagent-model-selection-settings` 配置。

## 3. 方案详设

### 3.1 dispatch-protocol 0.32.0

`cordis.patch.yml` 中 `tool-subagent-readonly` 与 `tool-subagent-spike` 改为与 `tool-subagent-exec` 完全相同的五字段形态（`config` 只有以下五个键）：

- `tool-subagent-readonly`：`provider: spawn`、`toolName: subagent_readonly`、`agentPreset: dispatch-readonly`、`modelSelection: true`、`modelDiscovery: false`
- `tool-subagent-spike`：`provider: spawn`、`toolName: subagent_spike`、`agentPreset: dispatch-spike`、`modelSelection: true`、`modelDiscovery: false`
- 删除两行的 `agentOptions` 与「钉死 stock 路由」注释，注释改为说明：默认路由取官方「子智能体」`defaultModel`，显式路由走官方授权，工具面与沙箱仍由 preset / `readonlySandbox` 保证。
- 三类 preset 的 `plugins:`、persona、`tool-registry-native.allow`、`readonlySandbox` 默认与 `plugin.mjs` 运行代码全部不变。

**提示词文本（最小改动）**：

- `lib/config.mjs#DEFAULT_FOOTER` 末两句中的 `` `subagent_readonly` 与 `subagent_spike` 的 preset 管工具面、路由与沙箱（结构钉死，不靠 label） `` 改为 `` `subagent_readonly` 与 `subagent_spike` 的 preset 管工具面、readonlySandbox 管沙箱（结构固定，不靠 label），模型随官方子智能体设置 ``。原句长度约 45 字，新句相近，累计字符增量仍落在测试区间 `[130, 610]` 内。
- `DEFAULT_RULES`、`BUSINESS_RULES`、`BUSINESS_FOOTER`、`AUTO_TEXT` 逐字节不动，自定义 `rules` / `footer` 不被覆写；`lib/config.mjs` 头部历史注释追加 0.32.0 说明。

**verify-install.mjs 核验同步**：

- 抽出内部共用的五字段工具检查（`provider` / `toolName` / `agentPreset` / `modelSelection: true` / `modelDiscovery: false`，`name` 与 `config` 各一次，`agentOptions` / `allowedAgentPresets` / `model` / `reasoningEffort` / `effort` / `maxTokens` 及其它额外 config 键拒绝），供 `assessExecutorBundle`、`assessSpikeTool` 与新增导出的 `assessReadonlyTool` 复用；`assessExecutorBundle` 的返回结构与文案保持不变。
- `readonly-tool`、`spike-tool` 两个 CLI 检查项改用上述五字段核验；检查项 id 不变。
- `route-coverage`（保留检查项 id 与导出符号 `assessRouteCoverage`，仍为 WARN 级、不 FAIL）语义改为「profile 覆盖是否绕开官方统一设置」：
  - 检查 profile `cordis.patch.yml` 中 `tool-subagent-readonly` / `tool-subagent-spike` / `tool-subagent-exec` 三行的覆盖块：含 `agentOptions`（或 config 内 `model` / `reasoningEffort` / `maxTokens` 钉路键）或 `modelSelection: false` 时返回 `level: 'warn'`、`status: 'override-pin'`，列出工具 id、行号与修法（删除整段 profile 覆盖，或删 `agentOptions` 并设 `modelSelection: true`）。
  - 无上述覆盖问题但 model-pin 仍有退役顶层 `provider` / `model` 时返回 `status: 'model-pin-retired'`（`warn`，沿用旧迁移提示）。
  - 其余情况返回 `level: 'pass'`、`status: 'official-default'`（含无任何 profile 工具覆盖的正常态）。返回值保留 `{ level, status, routes }` 外壳。
- `roles-migration` 文案去掉「只读路由由工具的 agentOptions 钉死」与过时的「默认路由改用顶层 provider/model」指引，统一指向官方「子智能体」`defaultModel`。

### 3.2 subagent-model-pin 0.8.0

- `DELEGATION_TOOLS` 扩为 `['subagent', 'subagent_fork', 'subagent_exec', 'subagent_readonly', 'subagent_spike']`。成员含义更新为「父会话中算委派调用的工具名」；其中 `subagent_fork` 是唯一不由官方消费 `defaultModel` 的成员。
- `readDelegationChoice` 逻辑不变（仍按 `description === label` 匹配父会话已提交 `tool/call`）。
- `agent/created` 分支表首支改为：`choice !== undefined && choice.name !== 'subagent_fork'` → `keep`（reason `official-subagent`，不读 `defaultRoute()`，不发告警）；`choice.name === 'subagent_fork'` 分支保持原样。
- 后续分支（`descriptor.agentProvider` 已记录、有 label 的 continuation、无 `mode` 或 `one-shot` 保留、无 label 的 workflow 兜底）与顶层 `sandbox` 收窄、`depth` 过滤完全不变。
- 文案与注释修正：
  - 退役 `roles` 的告警串改为「普通子代理与 dispatch 三类工具（exec/readonly/spike）的默认路由都由官方『子智能体』设置 defaultModel 决定；preset / readonlySandbox 只管工具面与沙箱」。
  - 分支 6（有 label、无匹配调用、非 `continuable`）注释去掉「readonly/spike 是 one-shot」的错误举例，改为「外部 / 非续作后端的 one-shot 子代理或缺失 `mode` 的非法描述符」；README 真相源表与判定表同步更新。
  - README 写明：凡父会话里能按 `description === label` 匹配到 `tool/call` 的非 fork 委派工具（`subagent` 及上述三类 dispatch 工具），model-pin 一律保留创建 / 恢复路由（不 `select`、不读 `defaultRoute`）。只有匹配不到委派调用时（如无委派 `tool/call` 可见的冷恢复）才落入原 continuation 分支——这与普通 `subagent` 的既有边界完全一致。用户在 profile 里把这三类工具覆盖回 `modelSelection: false` + `agentOptions` 时，只要匹配到 `tool/call` 也同样保留其钉路（回滚路径因此可靠），但官方推荐形态仍是五字段交给官方设置。

### 3.3 本机 desktop profile 处理（用户已确认）

1. 编辑 `C:\Users\Administrator\.dsh\profiles\desktop\cordis.patch.yml`：只删除 `- id: tool-subagent-readonly` 与 `- id: tool-subagent-spike` 两段顶层覆盖块（含各自上方注释块），其余所有行（含 `subagent-model-selection-settings`、`subagent-model-pin`、provider 配置等）保持原样；改前在系统临时目录留一份 `.bak` 备份用于回滚。
2. 安装副本更新（两包均为 git 源已安装状态，`plugin_manager` 的 `install_bundle` 对已安装包返回 `already-installed`，按 `dsh-plugin-manager/src/tools.ts:18` 指引先 `remove_bundle` 再 `install_bundle`）：
   - 用 `plugin_manager` 对本机 workspace 目录执行 `remove_bundle` → `install_bundle`（`target` 传 `G:\www\ziyou\dsh-extensions\plugins\subagent-model-pin` 与 `...\dispatch-protocol`）。
   - 这会按官方本地目录安装语义在 profile `package.json` 写成指向本地目录的链接依赖（checkout 链接），本机后续改仓库即同步安装副本；将来推送 GitHub 后若要回到 git 源安装，用原 Git URL `add` 一次即可（README 与本会话交付说明写明）。
3. 跑 `node plugins/dispatch-protocol/scripts/verify-install.mjs --profile desktop`：要求全部 `[PASS]`（`route-coverage` 清理后应为 PASS），无 `[FAIL]` / `[WARN]`（除脚本固有恒 PASS 提示外）。
4. DSH 完全退出重启由用户手动执行（重启会终止当前 agent 会话，agent 不自行杀宿主进程）；重启后新开会话验证。

## 4. 行为对照与回滚

| 场景 | 0.31.0 + model-pin 0.7.0 | 0.32.0 + model-pin 0.8.0 |
|---|---|---|
| 不配 `defaultModel`（官方默认） | readonly / spike 跑钉死 `deepseek-flash`；exec 继承父路由且可能触发 model-pin 缺默认告警 | 三者都继承父路由（与普通 `subagent` 一致），model-pin 不告警 |
| 配置 `defaultModel` = X，调用不传路由参数 | readonly / spike 仍跑 `deepseek-flash`；exec 跑 X | 三者都跑 X，effort 取 X 的模型默认档 |
| 配置 `defaultModel` = X，调用显式传父路由 Y | readonly / spike 拒绝选路参数；exec 可能被 model-pin 覆盖回 X | 三者都在 Y 获官方授权（白名单开启时 Y 须在 `allowedModels`）时跑 Y，model-pin 不覆盖 |
| 配置 `defaultModel` = X，调用显式传其它白名单内路由 Z | readonly / spike 拒绝；exec 跑 Z | 三者都跑 Z |
| 工具面 / 沙箱 | native allow 白名单 + readonly/spike `read-only` 沙箱 | 完全不变 |

**回滚**：

- 只想恢复某角色的独立钉路（不需要退版本）：在 profile `cordis.patch.yml` 按 id 覆盖对应工具行（`config` 整体替换、抄全 `name`），写 `modelSelection: false` + `agentOptions`（例如 `provider` / `model` / 可选 `reasoningEffort`）。官方工具会优先采用 `agentOptions`（`dsh-tool-subagent/src/index.ts:205`），model-pin 0.8.0 对列入名单的非 fork 委派一律 keep，不会覆盖；`verify-install` 的 `route-coverage` 会给出 WARN 提醒「该工具绕开官方默认设置」，属预期提示而非错误。
- 完全退回旧行为：把仓库 git 历史退回 `0.31.0` / `model-pin 0.7.0` 重新安装并重启 DSH；已删除的 profile 工具覆盖段可从 `.bak` 备份恢复。
- 会话级提示词按会话冻结：旧会话保留旧 footer 文本，新行为（工具默认模型）在重启后下一次委派即生效，新会话拿到新 footer。

## 5. 测试计划与断言 → 代码位置

离线测试（不启动 DSH）：

- `plugins/subagent-model-pin/test.mjs`：
  - 更新 `DELEGATION_TOOLS` 断言为五个名字（`workflow` 仍不在内）。
  - 把旧「`subagent_spike` 不在 `DELEGATION_TOOLS`、落入 continuation 兜底」用例改写为新行为：`subagent_exec` / `subagent_readonly` / `subagent_spike` 三种工具各自覆盖：① 调用无路由参数且 `defaultRoute` 不同时不 select（官方已选）；② 显式路由等于父路由、`defaultModel` 不同时保持显式路由不覆盖；③ `defaultRoute()` 返回 `undefined` 时不 select、不读 `defaultRoute`（`defaultRouteCalls() === 0`）、不发告警。
  - `subagent_fork` 兜底、workflow 无 label 兜底、无可见调用的 continuation 兜底、`mode: 'one-shot'` 保留、缺 `mode` 保留、顶层 `sandbox`、退役字段告警测试保持全绿；版本断言更新为 `0.8.0`。
- `plugins/dispatch-protocol/test.mjs`：
  - `cordis.patch.yml` 三类工具各自恰好五字段、无 `agentOptions` / `allowedAgentPresets` / `reasoningEffort` / `deepseek-official` / `model:` 钉路。
  - footer 新句匹配、旧「管工具面、路由与沙箱」句不再出现；字符增量仍在区间内；`AUTO_TEXT` 与 business 文本不变。
  - `assessReadonlyTool` 与 `assessSpikeTool`：仓库 `cordis.patch.yml` PASS，缺 `modelSelection: true` / 缺 `modelDiscovery: false` / 多 `agentOptions` 时返回 `fail` + `incomplete` 且 `missing` 点名原因。
  - `assessRouteCoverage`：无覆盖 PASS（`official-default`）；profile 覆盖 readonly 带 `agentOptions` 时 WARN（`override-pin`）；profile 覆盖 spike 带 `modelSelection: false` 时 WARN；profile 覆盖 exec 带 `agentOptions` 时 WARN；仅 model-pin 退役顶层 `provider`/`model` 时 WARN（`model-pin-retired`）。
  - `package.json` / `package-lock.json` 版本同步断言为 `0.32.0`（lockfile 三处版本字段一致）。
- 命令门槛：`node plugins/dispatch-protocol/test.mjs`、`node plugins/subagent-model-pin/test.mjs`、`node plugins/dispatch-protocol/scripts/docs-check.mjs`、`node plugins/dispatch-protocol/scripts/check-anchors.mjs`、`docs-check.mjs --self-test` 全部 `fail 0` / exit 0。

断言 → 代码位置（实现完成后核对）：

| 断言 | 代码位置 |
|---|---|
| readonly 五字段、无钉路 | `plugins/dispatch-protocol/cordis.patch.yml` 的 `tool-subagent-readonly` insert 块 |
| spike 五字段、无钉路 | `plugins/dispatch-protocol/cordis.patch.yml` 的 `tool-subagent-spike` insert 块 |
| exec 五字段不变 | `plugins/dispatch-protocol/cordis.patch.yml` 的 `tool-subagent-exec` insert 块 |
| footer 路由归属句 | `plugins/dispatch-protocol/lib/config.mjs#DEFAULT_FOOTER` |
| 五字段核验复用与 route-coverage 新语义 | `plugins/dispatch-protocol/scripts/verify-install.mjs#assessRouteCoverage`、`assessReadonlyTool`、`assessSpikeTool` |
| model-pin 对三类 dispatch 工具一律 keep | `plugins/subagent-model-pin/plugin.mjs#DELEGATION_TOOLS` 与 `apply` 内分支表 |
