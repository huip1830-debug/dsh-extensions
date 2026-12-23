# subagent-model-pin

DSH 插件：给**官方能力覆盖不到的委派路径**补一层默认路由兜底，并可选收窄子代理沙箱。

0.6.0 起定位收窄：普通 `subagent` 的默认模型由 DSH 官方「子智能体」设置（`defaultModel`）提供，官方工具自己消费；本插件**不再拦截、不再注入、不再重选普通 subagent**，只保留 `subagent_fork`、workflow 子代理与「未记录路由的 continuation」三类兜底，以及顶层 `sandbox` 收窄。

0.8.0 起口径对齐：`dispatch-protocol` 0.32.0 的三个可选模型委派工具（`subagent_exec`、`subagent_readonly`、`subagent_spike`，均为 `modelSelection: true`、`modelDiscovery: false`、不写 `agentOptions`）与普通 `subagent` 一样由官方工具自己在调用内解析 `defaultModel` 与显式选路。凡在父会话能按描述符 `label` 匹配到这些非 fork 委派 `tool/call` 的子代理，本插件一律保留创建 / 恢复路由，不 `select`、不读 `defaultRoute()`，也不因未配 `defaultModel` 告警。

宿主依赖：DSH `>=0.3.0-rc.1`（包内 `engines.dsh: >=0.3.0-rc.1`；当前实测 `0.3.0-rc.1`，升级大版本前按 DSH 升级指南回归本插件）。所有宿主调用都走公开或可观测的扩展点；默认路由通过可选的 `ctx.get('subagentModelSelection')?.defaultRoute()` 读取，服务缺失、返回 `undefined` 或抛错都只降级、不阻断委派。

- 权威设计：[`2026-12-13-dsh-0.3-plugin-compatibility-design.md`](../../docs/superpowers/specs/2026-12-13-dsh-0.3-plugin-compatibility-design.md)
- 0.8.0 口径对齐设计：[`2026-12-23-dispatch-subagent-model-unification-design.md`](../../docs/superpowers/specs/2026-12-23-dispatch-subagent-model-unification-design.md)
- 旧版设计（0.5.0 及以前的角色分档，已退役）：迁移说明见下文「版本历史」

## 适用场景

- 你已经在官方设置页给普通子代理配了默认模型，但 fork 出来的子代理、workflow 子代理仍继承父路由，想统一到默认模型。
- 你希望所有委派出去的子代理默认落在只读沙箱里，作为保险丝。
- 你不需要也不想要插件替你决定普通 `subagent`（以及 `dispatch-protocol` 的 exec / readonly / spike）用哪个模型——那由官方设置与调用参数决定。

代价与边界：本插件只在 `agent/created` 时对符合条件的子代理追加一次 `model/selection`（或 `sandbox/mode`）事件，没有请求期中间件、没有提示词注入、没有常驻监听；不读取模型目录、不注册配置卡以外的界面。provider 合法性只做同步的「provider 是否注册」检查，模型 id 是否存在仍由请求期报错。

## 真相源

| 委派来源 | 路由真相源 | 本插件动作 |
|---|---|---|
| 普通 `subagent`（stock）与 `dispatch-protocol` 的 `subagent_exec` / `subagent_readonly` / `subagent_spike`（`modelSelection: true`） | 官方「子智能体」设置 `defaultModel`；未配置则继承父路由；调用级 `provider` / `model` 覆盖设置并受官方 `allowedModels` 约束 | 匹配到父会话委派 `tool/call` 时：不拦截、不注入、不重选（恒保留） |
| 在 profile 覆盖回 `modelSelection: false` + `agentOptions` 的上述工具（回滚 / 自定义钉路写法） | 工具 `agentOptions` 钉死（宿主规则：`agentOptions` 优先于 `defaultModel`） | 匹配到对应非 fork 委派 `tool/call` 时同样保留钉路，不覆盖 |
| `subagent_fork` | 官方 `defaultModel` 经本插件兜底；fork 工具不暴露路由字段 | 当前路由等于父路由时，按 `defaultRoute()` select |
| workflow 子代理（无描述符 label） | 同上 | 当前路由等于父路由时，按 `defaultRoute()` select |
| continuation / 冷恢复 | 描述符已记录 `agentProvider` / `agentModel` 时保留；未记录且当前等于父路由时兜底 | 只在没有已记录路由时 select |
| 任意显式路由的委派 | 调用参数 / provider 默认 | 保留，不覆盖 |

判定顺序（`agent/created`，先命中先返回）：

| 顺序 | 判据 | 动作 |
|---|---|---|
| 1 | `session.header.origin !== 'subagent'`，或配置了 `depth` 且层级不符 | 不动 |
| 2 | 父会话 `tool/call` 里能按描述符 label 匹配到非 fork 的已知委派工具（`subagent`、`subagent_exec`、`subagent_readonly`、`subagent_spike`） | 保留（官方工具直管；不读 `defaultRoute()`） |
| 3 | 匹配到 `subagent_fork` 调用且调用参数没有 `provider` / `model` / `reasoning_effort` | 当前等于父路由 → select 默认路由；否则保留 |
| 4 | 描述符记录了 `agentProvider` / `agentModel` | 保留（continuation 已记录路由） |
| 5 | 有 label 但匹配不到委派调用，且描述符 `mode === 'continuable'` | 当前等于父路由 → select；否则保留 |
| 6 | 有 label 但匹配不到委派调用，描述符 `mode` 不是 `continuable`（`one-shot`、缺失或其它值） | 保留（外部 / 非续作后端的 `one-shot` 子代理或非法描述符；缺失 `mode` 不算 continuation） |
| 7 | 没有 label（workflow 子代理） | 当前等于父路由 → select；否则保留 |

「当前等于父路由」按 `(provider, model)` 比较；父会话路由读不到时视为无法证明继承，保留创建路由（宁可少覆盖，不误覆盖）。`select()` 只传 `{ provider, model }`，**永远不传 reasoning effort**。第 5 步的 continuation 兜底只在「匹配不到任何已知委派 `tool/call`」时触发：官方模型可选工具在调用里已经选定 `defaultModel` 或显式路由，若显式路由恰好等于父路由，第 2 步已提前保留，不会掉进第 5 步被 `defaultModel` 覆盖（0.7.0 对 `subagent_exec` 曾有此缺陷，0.8.0 修复）。

宿主依据（`0.3.0-rc.1`，`@deepseek-ai/dsh-subagent/lib/index.js`）：描述符格式版本是 `SUBAGENT_DESCRIPTOR_VERSION = 3`（`:634`），`mode` 属于两种模式共用的必填键 `DESCRIPTOR_BASE_KEYS`（`:635-641`）；`one-shot` 只允许 `version` / `mode` / `provider` / `label`（`:699-706`），`continuable` 必须有 `label`，并可另带 `agentProvider` / `agentModel` / `agentReasoningEffort` / `persona` / `toolFilter`（`:708-725`）。`parseSubagentDescriptor()` 对 `version` 非 3 的载荷返回 `undefined`，对 `version` 为 3 但 `mode` 不是 `one-shot` / `continuable` 的载荷直接抛错（`:689-696`）：两者都不属于当前版本的合法描述符，所以**描述符缺失 `mode` 时按「无法证明是 continuation」保守保留**，不读默认路由、不写 `model/selection`。宿主对不可解析载荷同样不给 identity：`descriptorIdentity()` 捕获异常后视为「无 identity」，identity 投影把它们重置为 `null`（`:3002-3010`、`:3025-3030`）。

补充宿主事实（`0.3.0-rc.4`，`@deepseek-ai/dsh-subagent/lib/index.js`）：本地 spawn 子代理（含 `subagent_exec` / `subagent_readonly` / `subagent_spike`）的描述符 `mode` **恒为 `continuable`**（`:1614-1618`），且 `snapshotSubagentDescriptor()` 只写 `version` / `mode` / `provider` / `label`（`:731` 起），不写 `agentProvider` / `agentModel`。因此旧版「readonly / spike 因 `mode` 是 `one-shot` 而保留」的说法不准确——它们此前被保留只是因为 `agentOptions` 钉的路由不同于父路由。官方工具消费 `defaultModel` 的依据见 `@deepseek-ai/dsh-tool-subagent/src/index.ts` 的 `settingsDefaultRoute`（`:203-208`、`:297`）：要求 `modelSelection` 开启且 `config.agentOptions` 未指定 `provider` / `model`，官方 `defaultModel` 独立于 `enabled` 与 `allowedModels` 读取（`src/model-selection-settings.ts:62-70`）。

## 配置

| 字段 | 默认值 | 作用 |
|---|---|---|
| `debug` | `false` | `true` 时把诊断写入 `%TEMP%\subagent-model-pin.log`（可用环境变量 `SUBAGENT_MODEL_PIN_LOG` 改路径） |
| `sandbox` | 未设置 | 可选枚举 `read-only` / `workspace-write` / `danger-full-access`；对插件处理的每个子代理追加 `sandbox/mode`，只收窄不收宽 |
| `depth` | 未设置 | 只处理指定 `delegationDepth` 的子代理；不设置则处理所有委派层级 |
| `roles` | 未设置 | **已退役**：仍可加载，运行期完全忽略，激活时告警一次 |
| `provider` | 未设置 | **已退役**：仍可加载，运行期忽略，激活时告警一次 |
| `model` | 未设置 | **已退役**：同上 |
| `reasoningEffort` | 未设置 | **已退役**：同上，且永不写入 `select()` |
| `force` | 未设置 | **已退役**：`true` 不再让插件无条件覆盖 |
| `injectDelegationDefaults` | 未设置 | **已退役**：`tools/execute` 注入整块已删除，该字段无运行语义 |

`config` 是整段替换、不深合并：在 profile 的 `cordis.patch.yml` 里按同 id 覆盖时，把要保留的字段一起写全。

`cordis.patch.yml` 的 bundle 层默认只写 `debug: false`，不写任何路由字段——本插件是开源分发的，默认值必须对陌生人的 stock DSH 成立；而「默认模型」属于用户个人的官方设置，不该由插件包默认决定。

## 配置卡

插件页只保留两件事：`debug` 开关，以及指向官方「子智能体」设置的迁移说明。路由字段、模型目录、草稿/保存/重置流程、`remote.$on` 订阅与 `remote.session.modelCatalog()` 调用全部删除（0.3 已移除该 API）。卡片在 `configForms.whileServed` 内注册，命名空间 `subagent-model-pin` 不变；配置不可写时显示只读提示，Host 半区不受影响。

## 安装

包已声明 `dsh.bundle.patch`，插件页可直接安装。桌面版或 Web 侧栏 **插件** → **添加插件** → **安装第三方插件**，填：

```
https://github.com/huip1830-debug/dsh-extensions.git#path:/plugins/subagent-model-pin
```

CLI 等价（profile 名按实际安装位置替换）：

```powershell
dsh plugin --profile desktop add "https://github.com/huip1830-debug/dsh-extensions.git#path:/plugins/subagent-model-pin"
```

装完在插件页启用，**完全退出并重启 DSH**（profile 层插件不支持热加载），再打开页面。升级 = 同地址重装，或 `dsh plugin --profile desktop update subagent-model-pin`；卸载 = 插件页移除，或 `dsh plugin --profile desktop remove subagent-model-pin`。

## 从 0.5.0 迁移

1. 升级 DSH 到 `0.3.x`。0.6.0 声明 `engines.dsh: ^0.3.0-rc.1`，在 0.2.x 上会被宿主在执行前拒绝加载。
2. 到官方设置页的「子智能体」里配置默认模型（`defaultModel`）。这是普通 `subagent` 的唯一真相源；清空后普通子代理继承父路由。
3. 旧配置里的 `provider` / `model` / `reasoningEffort` / `force` / `injectDelegationDefaults` **不需要删除**：schema 继续接受，旧 profile 与旧设置文档都能加载；运行期忽略，只在激活时告警一次。旧的界面覆盖值仍会留在 settings 文档里，但不再影响任何路由。
4. 旧配置卡写过的路由无法再在界面改回——请直接改官方设置页；`debug` 仍可在插件页切换。
5. 更新后**完全退出并重启 DSH**，再刷新页面。

## 从 0.6.0 升级到 0.7.0

无配置字段变化、无 profile 迁移动作、无运行时行为变化，按上文「更新 → 完全退出重启 → 刷新页面」走一遍即可。本版只把版本门从 `engines.dsh: ^0.3.0-rc.1` 放宽为 `>=0.3.0-rc.1`，`0.3.0` 正式版与 `0.4+` 也落在声明范围内；退役字段仍是 schema 接受、运行忽略、激活时告警一次，`lib/routes.mjs` 只更新了头注释，运行代码未动。声明表达允许加载的范围，不代表逐版本已验证。

## 从 0.7.0 升级到 0.8.0

配置 schema、默认值与 profile 配置项均无变化，升级后**完全退出并重启 DSH**，再打开新会话。行为变化两点：

1. `subagent_exec`、`subagent_readonly`、`subagent_spike` 加入 `DELEGATION_TOOLS`：只要父会话能按 label 匹配到这些工具的 `tool/call`，本插件一律保留子代理创建 / 恢复路由（视同 `subagent`），不再在「显式路由 == 父路由且 `defaultModel` 不同」时把显式路由覆盖回 `defaultModel`，也不再在「未配 `defaultModel` 而继承父路由」时对它们误发一次缺默认模型告警。
2. 与 `dispatch-protocol` 0.32.0 配套使用效果最好：0.32.0 把 `subagent_readonly` / `subagent_spike` 也改成官方 `defaultModel` 驱动（不再用 `agentOptions` 钉 `deepseek-official/deepseek-flash`）。若你之前在 profile 里手写过 `tool-subagent-readonly` / `tool-subagent-spike` 的 `modelSelection: false` + `agentOptions` 覆盖，profile 层会盖过 bundle 新默认——想让它们跟随官方 `defaultModel` 就删掉那两段覆盖；想保留钉路也可以留着（本插件会保留钉路），`verify-install.mjs` 的 `route-coverage` 会用 WARN 提醒它们绕开了官方默认。

## 验证

离线回归（不启动 DSH，覆盖本插件全部决策分支）：

```powershell
node plugins/subagent-model-pin/test.mjs
```

期望末行 `fail 0`、退出码 0。

stock 冒烟（干净 profile，不改 profile YAML）：

1. 安装并启用本插件，完全退出 DSH 后重启，打开新会话。
2. 官方「子智能体」设置配置 `defaultModel`：新建普通 `subagent` 使用 `defaultModel`；若同时装了 `dispatch-protocol` 0.32.0，`subagent_exec` / `subagent_readonly` / `subagent_spike` 无参调用也落在 `defaultModel`，清空 `defaultModel` 后四者都继承父路由。
3. 用 `subagent_fork` 派生一个子代理：在 `defaultModel` 与父路由不同的前提下，fork 子代理落在 `defaultModel`。
4. 对 `subagent`（以及 0.32.0 的三类 dispatch 工具，路由需在官方 `allowedModels` 内或白名单未开启）显式传 `provider` / `model` 时以调用参数为准；即使显式传的就是父路由，也不会被 `defaultModel` 或本插件覆盖。
5. 配置 `sandbox: read-only` 后，新子代理的首个工具调用处于只读沙箱。
6. 插件页显示的版本号与包内 `version` 一致（`0.8.0`）；`debug` 打开后日志文件出现 `select` / `keep` 行。

## 已知坑与风险

- **fork 的 KV 风险**：`subagent_fork` 继承父会话已完成轮次，本插件会把它的创建路由改到 `defaultModel`。当 `defaultModel` 与父路由不同时，fork 子代理可能失去 provider 侧的继承前缀与 KV 复用，首请求成本上升，极端情况下还会遇到上下文格式差异。用户已确认保留该兜底，因此这里明示风险而不是删除功能；不想要这条兜底就设 `depth` 把插件限制在别的层级，或在 profile 里禁用插件。
- workflow / continuation 的区分依赖描述符字段与父会话 `tool/call` 记录：历史会话缺这些记录时按「不覆盖」处理，可能少一次兜底——失败方向是「没换成默认模型」，不会把显式选择改掉。
- 父会话 `tool/call` 匹配只看「工具名在 `DELEGATION_TOOLS` 内 + `arguments.description === descriptor.label`」，从后往前取最近一条：同一波并发委派若写了**完全相同**的 `description`，子代理可能匹配到兄弟调用的工具名。非 fork 分支一律保留创建路由（方向安全）；若 `subagent_fork` 与模型可选工具同名并发，fork 兜底可能被兄弟的非 fork 匹配跳过（保留继承路由），或反之——给每个子代理起不同的短 `description` 即可避开（宿主工具 schema 本就要求 3–5 词的任务描述）。
- 父会话路由读不到（`sessions` 服务异常、无 `requestHeader`）时同样按「不覆盖」处理。
- provider 合法性只做同步的 `llm.listProviders()` 检查；模型 id 是否存在不在预检范围，模型不存在仍由请求期报错。
- 官方 `subagent` 工具被配成 `modelSelection: false` 时不会读 `defaultModel`，而本插件的 fork/workflow 兜底仍会读；这是官方 gate 与插件兜底的边界，stock preset 不受影响。
- 若你在 profile 里把 `subagent_exec` / `subagent_readonly` / `subagent_spike` 覆盖回 `modelSelection: false`：官方工具会忽略 `defaultModel`，而本插件对能匹配到 `tool/call` 的非 fork 委派一律保留创建路由，因此也不会替它们补 `defaultModel`（保持创建路由）。想恢复跟随官方设置请删掉该覆盖段或改回 `modelSelection: true` 并去掉 `agentOptions`。
- 普通 `subagent` 的默认模型没配置时，本插件**不会**用旧 `provider` / `model` 补位——旧字段已经退役。
- 插件只写 `model/selection` 与 `sandbox/mode` 两类事件；不写用户项目文件，不联网，不注册工具或提示词 section。

## 回滚

回滚是「恢复原状并接受已知故障」，不是修复：

- 回滚到 0.5.0：`tools/execute` 注入因缺少 `model-selection-policy` 事件永远跳过，配置卡调用已移除的 `remote.session.modelCatalog()` 仍然报错，只有 `agent/created` 的部分兜底可能生效。该版本在 DSH 0.3.x 上有已知故障，不要描述成可用修复。
- 回滚步骤：在 profile 里禁用对应插件行，或安装上一个版本，然后完全退出并重启 DSH；随后立即验证上述已知失效面，并在 README 与台账标注「该版本在 DSH 0.3.x 上有已知故障」。
- 只关掉兜底而不回滚：在 profile 的 `cordis.patch.yml` 里按同 id 覆盖 `config`（整段替换，抄全字段），或直接禁用该插件行；普通 `subagent` 的路由不受影响，因为它本来就不经过本插件。

## 版本历史

| 版本 | 变化 |
|---|---|
| 0.8.0 | `DELEGATION_TOOLS` 加入 `subagent_exec` / `subagent_readonly` / `subagent_spike`：能匹配到父会话委派 `tool/call` 的非 fork 工具（`subagent` 与这三类 dispatch 工具）一律保留创建 / 恢复路由，不 `select`、不读 `defaultRoute()`、不因未配 `defaultModel` 告警；修复 `subagent_exec` 显式路由等于父路由时被 `defaultModel` 覆盖、以及未配 `defaultModel` 时误告警的问题。修正 README 与注释里「readonly/spike 是 `one-shot` / 钉路由组合」的过时描述（0.3.x 本地 spawn 描述符 `mode` 恒为 `continuable`），退役 `roles` 告警串同步指向官方 `defaultModel`；配置 schema、默认值与 `select` 兜底范围不变 |
| 0.7.0 | 版本门放宽：`engines.dsh` 从 `^0.3.0-rc.1` 改为 `>=0.3.0-rc.1`，覆盖 `0.3.0` 正式版与 `0.4+`；`lib/routes.mjs` 头注释同步为 roles 与顶层 `provider` / `model` / `reasoningEffort` 均已退役、默认路由只读官方 `defaultRoute()`；运行代码、配置与退役字段的接受/忽略/告警行为不变 |
| 0.6.0 | 适配 DSH 0.3.x：删除 `hasModelSelectionPolicy` 与整个 `tools/execute` 注入；默认路由改由官方 `subagentModelSelection.defaultRoute()` 提供，仅兜底 fork / workflow / 未记录 continuation；`provider` / `model` / `reasoningEffort` / `force` / `injectDelegationDefaults` 退役（schema 接受、运行忽略、告警一次）；配置卡只留 `debug` 与迁移说明，删除模型目录请求与 remote 依赖；新增 `engines.dsh: ^0.3.0-rc.1` |
| 0.5.0 | 退役 `roles` 角色分档：schema 保留、运行期忽略并告警一次；沙箱只保留顶层 `sandbox` |
| 0.4.0 | `tools/execute` 注入增加 `model-selection-policy` 前置检查；`injectDelegationDefaults` 可关 |
| 0.3.0 | 改用 `agent/created` 时 `agent.model.select()` 兜底，替代请求期改写 |
| 0.2.0 | 首个可用版本：按委派 label 匹配角色、注入默认路由 |

## 实现要点

- 唯一宿主监听是 `agent/created`；`inject` 只声明 `sessions`。
- `subagentModelSelection` 刻意不进 `inject`：服务缺失是正常降级路径；读不到默认路由时保留创建路由，激活期只告警一次，之后只写 debug 日志。
- `DELEGATION_TOOLS` 回答「父会话里哪些 `tool/call` 名字算本插件认识的委派调用」：包含 `subagent`（官方 `modelSelection: true` 实例）、`dispatch-protocol` 的三类模型可选工具（`subagent_exec` / `subagent_readonly` / `subagent_spike`）以及 `subagent_fork`。分支判据是 `data.name`：非 `subagent_fork` 一律保留，只有 `subagent_fork` 走 fork 兜底分支；`workflow` 不是委派 `tool/call` 匹配项，workflow 子代理靠「无描述符 `label`」识别。
- `explicit` 只按匹配调用 `arguments` 里实际出现的 `provider` / `model` / `reasoning_effort` 判断；它只在 `subagent_fork` 分支消费（`subagent_fork` 不携带这些字段，恒为 explicit=false，除非自定义参数或注入）。非 fork 分支不读 `explicit` 也无碍，因为匹配即保留。
- `0.3.0-rc.1` 的 `snapshotSubagentDescriptor()` 只快照 `version` / `mode` / `provider` / `label`（`@deepseek-ai/dsh-subagent/lib/index.js:732-739`），创建路径用它追加 `subagent/descriptor`（`:2214`）；解析侧仍接受 `agentProvider` / `agentModel`（`:710-712`）属于前向兼容。所以 stock `0.3.x` 上「描述符已记录路由」分支通常不命中，有 label 的冷恢复落进 `continuable` 兜底。
- 日志默认落系统临时目录，不落仓库、不落用户项目；`debug` 是 volatile 字段，改开关立即生效。
