# full 根代理执行工具守卫（executionGuard）设计

> 日期：2026-12-20
> 状态：设计冻结；0.31.0 的离线实现、回归与文档检查已完成（`test.mjs` 242/242、`docs-check.mjs` `fail=0`、`--self-test` 21/21、`check-anchors.mjs` `fail=0`）；安装后的真实 Desktop CUA 拦截与 stock 冒烟尚未执行，不预写通过结论。
> 目标版本：dispatch-protocol 0.31.0
> 范围：`full` 根代理的工具边界守卫；不新增提示词正文、不新增模型可见工具、不做成本报告。

## 1. 问题与证据

2026-12-20 的真实 full 会话中，bde242bd 根代理仍直接调用了 4 次 `cua_run_code`（检查桌面解锁、重连 Edge 等）。规则 1 明确把“真实环境/账套排错”归为执行面，要求派发给带该能力的子代理；主控只在七类控制面动作内工作。

现有工具边界只有 `writePolicy` 写入守卫：它只处理 `writePolicy.tools`（默认 `write` / `edit`）且必须能从参数取到 `file_path` / `path`。`cua_run_code` 没有文件路径，属于 own-scope 工具，完全不经过写入判定。于是“主控只做控制面”对这类工具仍只是提示词约束。

这不是成本报告问题：拦截发生在模型下一步工具调用之前，返回一次工具错误即可把下一步动作改成派发或写 override，不需要用户或模型阅读任何报告。也不新增提醒轮次。

## 2. 决策

新增 `executionGuard` 配置段，默认启用且只拦截 `cua_run_code`：

- `executionGuard.enabled`：默认 `true`；`false` 单独关闭该守卫，写入守卫不受影响。
- `executionGuard.tools`：默认 `['cua_run_code']`；非空、去重前逐项非空字符串。按工具名匹配，不解析参数。
- `writePolicy.enabled` 仍是工具边界守卫总闸：它为 `false` 时 `writePolicy` 与 `executionGuard` 都不注册（宿主没有 `ctx.tools.guard` 时同样静默跳过）。
- 只检查 `session.header.origin !== 'subagent'` 的根代理；所有子代理（包括 standard 的 CUA 浏览器验收、executor）一律放行。
- 只对项目策略 `full` 返回拒绝串；`shadow` 只记录一条 `execution-guard` 的 `allowed` / `project-shadow` 决定日志、不拦；`off` / `auto` 与写入守卫一样直接放行。
- 复用 `writePolicy.overridePath`（默认 `dispatch/override.json`）及 `readOverride` 的同一有效性规则：JSON 可解析、`reason` 非空、`mtimeMs >= session.header.createdAt`（取不到开始时间时 `override-unbounded` fail-open）。有效 override 放行并记 `allowed`。
- 守卫内部任何异常都 fail-open；缺 `agent`、缺 `cwd`、非目标工具、非根代理都直接放行。模式读取沿用 `readProjectPolicy`。

拒绝文案要说清：拦的是 full 根代理调用 `cua_run_code`、它是执行面工具，并给两条出路——派给带该能力的子代理（例如 `subagent` + `standard`），或用户本轮明确要求主控亲自做时先写 override 再重试。模型可另提醒用户用 `/dispatch auto` 或控件退出 full，但守卫不自动降档。

不拦 `pwsh`、`web_fetch`、`read`、`dispatch_collect`、`subagent*` 或其它工具：它们中的许多是合法控制面动作（集成命令、核验、取证、派发），解析命令文本会误伤。不自动改派子代理、不替模型选路由；不改变任何 preset 的工具声明或 native allow。

## 3. 实现边界

- 纯判定与配置解析放在 `lib/execution-guard.mjs`：`DEFAULT_EXECUTION_GUARD_TOOLS`、`resolveExecutionGuard`、`evaluateExecutionGuard`、`renderExecutionDenyText`；与 `lib/write-policy.mjs` 共用 `readOverride` / `normalizePath` / `DEFAULT_OVERRIDE_PATH`，不复制 override 语义。
- `plugin.mjs#makeGuard` 仍只注册一个 `ctx.tools.guard` 守卫函数；先按工具名判定是否命中写入或执行分支，非目标工具立即返回。默认 `executionGuard.enabled:true`、`tools:['cua_run_code']` 时，full 根 `cua_run_code` 在执行前收到 `Error: <拒绝文案>`，回合继续。
- 决定日志新增 `kind: 'execution-guard'`，字段沿用写入守卫的形状：`tool`、`decision`（`allowed` / `denied`）、`reason`（`override` / `override-unbounded` / `no-override` / `stale` / `invalid` / `project-shadow`）和适用的 `mode`；不记参数正文。控制面工具（非目标工具）不写日志。若项目 `off` 触发已有的每会话 `project-off` 抑制行，沿用现有键和形状，不重复。
- 提示词六条、footer、`AUTO_TEXT`、工具 description、preset、`cordis.patch.yml` 均不改，避免 KV 缓存前缀变化。没有新的模型可见工具，不需要 UI / locale 文案。
- 兼容性与回滚：旧配置不必迁移，新 section 缺省启用。单独关闭：`executionGuard: {enabled:false}`；整体关闭工具边界：`writePolicy: {enabled:false}`（抄全 profile 既有 config，整体替换语义不变）；项目降档：`/dispatch auto` 或 `off`；退版本同普通 `dispatch-protocol` 回滚。子代理和 standard 的 CUA 能力不因本守卫改变。

## 4. 验证与验收

离线回归至少覆盖：

1. 默认配置解析为 `{enabled:true, tools:['cua_run_code']}`；非法 `executionGuard`、`enabled`、`tools` 在加载期给出可读错误；`DEFAULT_EXECUTION_GUARD_TOOLS` 精确等于 `['cua_run_code']`。
2. full 根 `cua_run_code` 被拒，拒绝串含工具名、full/执行面原因、`subagent` + `standard` 出路、override 路径；决定日志有 `execution-guard` denied / `no-override`，无 `file`。
3. 子代理（origin `subagent`）调用 `cua_run_code` 放行，且不写 `execution-guard` 日志。
4. `auto` / `off` 项目放行；`shadow` 项目只记录 `project-shadow` 不拦；`executionGuard.enabled:false` 放行；`writePolicy.enabled:false` 不注册任何守卫。
5. 本会话有效 override 放行并记 `override`；过期 / 非法 / 缺失 override 拒绝；override 的新鲜度规则与写入守卫共用。
6. `pwsh`、`web_fetch`、`read` 等非目标工具调用不受影响（无日志、无拒绝）；写入守卫既有正常路径、拒绝、shadow、override、fail-open 测试全部保持通过。
7. `test.mjs` 全量 `fail 0`、exit 0；`docs-check.mjs` / `check-anchors.mjs` `fail=0`。安装核验与真机 full 调用需在插件安装后做，不在此处预写 PASS。

边界：离线 harness 的 `ctx.tools.guard` 调用证明判定；真实宿主中全局 guard 在工具执行前评估（安装的 `@deepseek-ai/dsh-tools` `src/index.ts#checkGuards` 与 `src/pipeline.ts#prepare`），但本次不启动真实 Desktop CUA 会话。真机验收需确认 full 根 `cua_run_code` 返回拦截文本、standard 子代理仍可执行 CUA，以及切 `auto` / 关闭开关后恢复。

## 5. 非目标

- 不做成本报告、预算账本、用量仪表、给模型看的统计数据。
- 不拦 `pwsh` / `web_fetch` / `read` / 派发工具；不解析命令参数做启发式判断。
- 不新增角色、不改 native allow、不改 `subagent_exec` 能力、不自动切换模型或降档。
- 不通过追加提示词正文来“加强”规则；本次只改工具边界和现有守卫文案。
