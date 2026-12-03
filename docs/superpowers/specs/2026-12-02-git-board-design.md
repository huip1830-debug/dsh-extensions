# git-board：开工前项目检查台（模态弹层）

> 日期：2026-12-02。状态：设计与用户逐项确认，待用户审阅本稿。
> 一句话：从会话标题栏一个图标或 `/git-board` 打开一个模态弹层，一览最近项目、谁落后
> 远端、最近提交是什么；检查与同步都由用户手动触发，插件不做任何自动探测、不注入提示词、
> 不拦工具调用、不替换聊天区、不新增常驻浮层。

## 1. 背景

### 1.1 真实痛点

用户有多台开发设备、一个工作区常开多个会话。切换设备后忘记拉最新版本，写完再提交时
才发现基线是旧的，处理冲突耗时长且容易解错。次要需求是「近期主要在开发哪些项目」的统计。

### 1.2 为什么不做自动闸门（已否决）

前三轮方案都被用户以具体理由否决，记录在此以免回退：

| 候选方案 | 否决理由 |
|---|---|
| 每个会话开始自动探测 | 新会话可能只是提问；一天十几个会话就是十几次网络请求 |
| 首次写文件时懒探测 | 用户判断「首次写」与「每会话」频率实际等价，开发会话几乎都会写 |
| 后台定时 fetch | 写盘、后台常驻，低配机器会卡 |
| 纯本地判定（只读 `.git`） | 无价值：对端已推送时本地不 fetch 就察觉不到 |
| 首写拦截 / 提示词注入 | 打断工作流；用户明确不想被拦 |

用户补充的关键约束：**「我不太可能同时开两台设备进行开发」**——远端在一次开工期间发生
变化的概率很低，因此实时守门员的收益远小于打扰成本；正确形态是「启动 DSH 时主动看一眼」。

### 1.3 成本实测（本机，2026-12-02）

| 探测方式 | 实测 | 磁盘 | 能回答 |
|---|---|---|---|
| `git status --porcelain=v2 --branch` | 33–60ms | 只读 | 本地 ahead/behind（基于上次 fetch）、dirty、upstream |
| `git ls-remote --heads origin main` | 1.8s / 7.1s / 2.0s | 零写 | 远端分支 SHA 是否变化（一次 HTTP 往返，不下载对象） |
| `git fetch` | 同上 + 少量对象写 | 少量 | 完整落后提交数 |

结论：网络成本是到远端的往返，与仓库大小无关；因此**探测必须由用户动作触发**，且用
`ls-remote` 而非 `fetch`，把磁盘写入归零。

### 1.4 已确认的产品决策

| 问题 | 决策 |
|---|---|
| 主要目标 | 跨设备忘记拉最新 |
| 多会话同工作区并行 | 用户已有派工纪律，本插件不重复设计 |
| 次要需求 | 近期工作统计（最近在忙哪些项目、提交量），与同步状态同屏展示，含图表 |
| 面板能力 | 只读总览 + 手动检查 + 一键同步 + 打开即检查（三者全要） |
| 面板位置 | 模态弹层：标题栏图标（空白会话换成 New Session 行图标）/ `/git-board` 打开，覆盖对话区、关闭即消失 |
| 项目清单来源 | 自动采集会话 cwd（插件自维护注册表），支持手动忽略 |

## 2. 范围

**做**：

- 模态弹层：左侧项目状态表（同步），右侧近期工作（图表 + 时间线）；宽屏两栏、窄屏堆叠；
- 近期工作：窗口 7/14/30 天，按项目统计提交数、最后活动时间、活跃天数，配每日提交柱状图、
  项目排行横条与按天时间线；
- 项目注册表：从 `agent/created` 与每条 `/git-board` 命令采集会话 cwd，只收 git 仓库，持久化，可忽略；
- 本地读取（无网络）：分支、dirty、ahead/behind、最近提交、窗口内提交统计；
- 远端检查（用户触发）：`ls-remote` 比对 SHA，判定本地认知是否过期；
- 一键同步（用户确认后）：`fetch` + `pull --rebase --autostash`，冲突即中止并报告。

**不做**：

- 自动探测、定时器、后台轮询；
- 系统提示词注入、写入守卫、任何工具拦截；
- 自动 commit / push / 建分支；
- 自动解决冲突（禁止 `-X ours|theirs`）；
- 跨设备状态同步（插件只读 git，不引入第二份真相）。

## 3. 形态与交互

### 3.1 形态：模态弹层（Modal）

插件在客户端自绘一个**模态弹层**：打开时盖在对话区之上，关闭后不留任何 DOM、不占宽度、
不新增常驻浮层；聊天区不被替换，Esc / 点遮罩 / 右上角关闭即回到原对话。

入口三个，效果相同：

| 入口 | 说明 |
|---|---|
| 会话标题栏的图标按钮 | 一次点击打开；注册到 `conversation.session.header.utilities`（`corner` 已被右栏展开按钮独占，仅作备份） |
| 空白新会话的图标按钮 | 宿主在空白会话用 `hideChrome` 隐藏整条标题栏，`utilities` 不渲染；同一组件再注册到 `conversation.hero.options`（`list` + `scope: 'session'`，只在 hero 阶段渲染），两个座位互斥、不会同时出现 |
| `/git-board` 斜杠命令 | 无图标依赖；客户端监听 `command/executed` 后打开弹层，命令本身只返回文本回执 |

弹层尺寸：宽度 `min(1680px, 96vw)`，高度 `min(1080px, 90vh)`，随窗口自适应，内容区自行滚动；主题走
`--dsw-alias-*` token，不写字面色值。

**为什么是这个形态**（三选二的不可能三角：不替换聊天区 / 空间够大 / 零常驻）：

| 位置 | 是否替换聊天区 | 常驻痕迹 | 否决/采纳理由 |
|---|---|---|---|
| 模态弹层 | 否（覆盖，可关） | 无（仅一个标题栏图标） | **采纳** |
| 会话视图 | 是 | 无 | 视图激活即顶掉聊天记录，用户不接受 |
| 右栏 tab | 否 | 右栏宽度 | 新会话默认折叠，等于每会话点一次；右侧已有终端/文件/浏览器 |
| 全局悬浮面板 | 否 | 悬浮窗 | 已有一个悬浮窗，再加观感杂乱 |
| 输入框下方 dock | 否 | 一行高度 | 空间不足，全表要再弹一层 |
| 插件页配置卡 | 否 | 无 | 要先进插件页，且插件页不适合放表格 |

**弹层实现（spike S1 已确认，2026-12-02）**：DSH 没有公开的「插件注册模态框」入口，且
`dsh-client-ui-primitives` 未随安装分发（仅 devDependency），弹层必须自绘：`createPortal(document.body)`
（宿主对浮层的既定要求）+ `role="dialog"`/`aria-modal="true"` + body 滚动锁 + 遮罩点击关闭 +
焦点陷阱（打开记 `activeElement`、Tab 循环、关闭还原）。**Escape 必须在 `capture` 阶段
`stopPropagation`**，否则会命中宿主的「Esc Esc 停止当前回合」。z-index 高于宿主 dialog 层，
顶部留白参考 `--dsh-frame-overlay-top`。`shell.overlay` 是注册即挂载的常驻覆盖层，不用于本弹层。

### 3.2 弹层内容：两栏同屏（A）

宽屏（≥ 900px）左 60% / 右 40%；窄屏上下堆叠。**不做页签**，打开就能同时看到两件事。

**左栏 —— 项目状态**（回答「谁落后了」）

| 列 | 内容 |
|---|---|
| 项目 | 目录名 + 路径悬停提示 |
| 分支 | 分支名；detached 显示 `detached` |
| 未提交 | dirty 条目数 |
| 落后/领先 | `↓N ↑M`（基于上次 fetch）；未知显示 `—` |
| 远端 | `未知 / 检查中 / 已同步 / 落后 / 失败(原因)` |
| 操作 | 检查 / 同步 / 忽略 |

**右栏 —— 近期工作**（回答「最近在忙什么」）

| 区块 | 内容 |
|---|---|
| 头部 | 窗口切换 `7 / 14 / 30 天`；汇总：提交数合计、活跃项目数 |
| 每日柱状图 | 按天一根柱，高度 = 当天提交数（跨项目合计）；悬停显示当天日期与提交数 |
| 项目排行 | 横向条，长度 = 窗口内提交数；右侧标最后活动时间（`3 天前`） |
| 时间线 | 按天分组，每项：`HH:mm 项目 标题`；默认展开最近 3 天，其余折叠 |

图表约束：**手绘 SVG，不引第三方图表库**（本仓库 client 半区无构建、无运行时依赖）；
颜色只用主题 token `--dsw-alias-*`，同色系深浅用 `fill-opacity`（必要时 `color-mix()`）派生，
不写字面色值；深色模式下不得出现低对比读不出的柱体。数据全部来自本地 `git log`，**零网络**。

### 3.3 交互

1. **首次打开弹层**：先用本地数据渲染（毫秒级；本地字段来自 Host 命令，无网络），
   随后按 `autoCheckOnOpen`（默认开）并发检查，并发数 4、单个超时 2s；检查中该行显示
   `检查中`，不阻塞其它行。
2. **关闭再开**：同一会话内再次打开不重复自动检查（结果仍在，可手动点检查）。
3. **单行检查**：重新 `ls-remote`，覆盖该行状态。
4. **单行同步**：弹层内二次确认列出将执行的命令与目标分支，确认后执行；执行中禁用该行按钮。
5. **忽略项目**：从注册表移除，不删除磁盘内容。
6. **切换窗口**：`7 / 14 / 30 天` 重读本地 `git log`（零网络），图表与排行即时重算；
   窗口选择在会话内记住。
7. **关闭方式**：Esc、点遮罩、右上角关闭按钮；关闭不丢已加载数据，下次打开直接显示。

### 3.4 状态机

```
unknown ──检查──> pending ──成功──> fresh | stale
   ^                  │
   └──── 失败 ────────┴──> error(带原因)
```

`stale` 判定：`ls-remote` 返回的分支 SHA ≠ 本地 `refs/remotes/<remote>/<branch>`。
两者相等即 `fresh`。本地无该 ref 时直接 `stale`（从未 fetch 过）。

同步完成后该行重算本地状态，并置 `fresh`。

## 4. 数据模型

```ts
type RemoteState = 'unknown' | 'pending' | 'fresh' | 'stale' | 'none' | 'error'

type ProjectRow = {
  id: string                 // 规范化绝对路径，主键
  name: string               // 目录名
  path: string
  branch: string | null      // detached 时 null
  detached: boolean
  upstream: string | null    // 例 'origin/main'；无 upstream 时 null
  remotes: string[]          // git remote 的名字列表；空数组 = 本地仓库（状态 none）
  dirty: number | null       // status --porcelain=v2 的条目数；本地读取失败时 null（不是 0）
  ahead: number | null       // 上次 fetch 时的领先数
  behind: number | null      // 上次 fetch 时的落后数
  remoteState: RemoteState
  remoteDetail?: string      // error 的原因 / stale 的旧→新 SHA 摘要
  checkedAt: number | null   // 上一次检查完成时间（epoch ms）
  lastCommit: { sha: string; subject: string; author: string; date: string } | null
  recentCommits: Array<{ sha: string; subject: string; author: string; date: string }>
}

type CommitEntry = { projectId: string; projectName: string; sha: string; subject: string; author: string; date: string }

type DayBucket = { date: string; total: number; byProject: Record<string, number> }

type ProjectActivity = {
  projectId: string
  name: string
  commits: number          // 窗口内提交数（--no-merges）
  activeDays: number       // 窗口内有提交的天数
  lastCommitAt: string | null
}

type RecentWork = {
  windowDays: 7 | 14 | 30
  since: string            // ISO，窗口起点（本地零点）
  days: DayBucket[]        // 按日期升序，无提交的日期也补 0，保证柱状图连续
  projects: ProjectActivity[]  // 按 commits 降序
  totalCommits: number
  activeProjects: number
  timeline: CommitEntry[]  // 按时间降序，最多 maxCommitsPerProject × 项目数
}
```

`date` 统一用 `git log --date=iso-strict` 的 ISO 字符串；按天分桶用**本地时区**，跨时区的
作者时间必须先转换再落桶，测试要固定 `TZ` 断言。

## 5. Host 半区

### 5.1 项目注册表

- 来源（三个显式时机，都是 `<目录>/.git` 存在性判断，不遍历目录树、不跑 git）：
  1. 插件启动：`ctx.inject(['workspaceRegistry'])` 就绪后扫一遍 `workspaceRegistry.list()`，
     每个 `Workspace.path` 进 `collectDirectory`；
  2. 每条 `/git-board` 命令：先重扫工作区列表，再补采调用方会话目录；
  3. `agent/created`：只采新会话目录。
- 会话 cwd 取自 `session.header.cwd`：宿主 0.2.x 的 `Session` 顶层没有 `cwd`，
  原始目录在 `dsh-session` 的 `SessionHeader.cwd`；旧宿主回退 `session.cwd`。
  宿主注册了 `workingDirectory` 服务时，以 `workingDirectory.get(session)` 的当前
  目录为准（会话内切换过目录也能跟上）。
- 过滤：`<dir>/.git` 存在（文件或目录均算，兼容 worktree/submodule），否则不入表；
- 归一化：`realpath` 后作为 `id`，去重；保留 `lastSeenAt`；
- 上限与剪枝：保最多 `maxProjects`（默认 12）条，按 `lastSeenAt` 倒序；超过
  `retentionDays`（默认 30）未出现的条目丢弃；
- 持久化：`<tmpdir>/git-board/registry.json`，原子写（临时文件 + rename）；
  读坏文件按空表处理并留诊断日志，**绝不写用户项目目录**。

### 5.2 git 执行

- `execFile('git', args, { cwd, timeout, windowsHide: true, maxBuffer })`，不经 shell；
- 环境净化：`GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS` 置空、`GIT_OPTIONAL_LOCKS=0`、
  `LC_ALL=C`（保证解析稳定）；不继承用户自定义的 `GIT_*` 交互变量；
- 所有调用 fail-open：非零退出、超时、ENOENT（未装 git）都转成结构化错误，不抛给宿主。

### 5.3 命令清单

| 用途 | 命令 |
|---|---|
| 仓库根 | `git rev-parse --show-toplevel` |
| 分支、detached | `git rev-parse --abbrev-ref HEAD`（返回 `HEAD` 即 detached） |
| 状态与上游 | `git status --porcelain=v2 --branch` |
| 上游名 | `git rev-parse --abbrev-ref --symbolic-full-name @{u}` |
| 最近提交（每项目） | `git log -n <N> --date=iso-strict --pretty=format:%H%x09%an%x09%ad%x09%s` |
| 窗口内提交（图表与时间线） | `git log --since=<ISO> --no-merges --date=iso-strict --pretty=format:%H%x09%an%x09%ad%x09%s` |
| 远端检查 | `git ls-remote --heads <remote> <branch>` |
| 同步（唯一写操作） | `git fetch <remote> --prune` 后 `git pull --rebase --autostash <remote> <branch>` |

`<remote>` 的选择：先 `git remote` 列出远端名，upstream 声明的远端存在就用它，否则 `origin`，再否则第一个；列表为空表示这是本地仓库，状态直接 `none`（界面「无远端」），不联网、不算失败。`ls-remote` 超时按 `probeTimeoutMs` 上限（默认 8000ms，自建 git 服务实测 2.6s），超时文案带上限值与配置项。

### 5.4 对客户端暴露的入口

按 `references/user-actions.md` 的模式：**同一份 Host 服务方法，两个调用方**。

1. 会话命令 `/git-board`（`ctx.inject(['commands'])` 注册，本仓库已有先例）：
   - `/git-board` 无参 → 只回一行文本回执（`N 个项目，M 个落后`），不返回完整快照；
   - `/git-board snapshot` → 返回「项目状态 + 近期工作」完整快照（本地字段，无网络；客户端取数入口）；
   - `/git-board recent <7|14|30>` → 只重算近期工作（图表与时间线）；
   - `/git-board check [path]` → 检查一个或全部；
   - `/git-board sync <path>` → 同步单个项目；
   - `/git-board ignore <path>` → 从注册表移除。
2. 面板通过 `ctx.remote.commands.execute(sessionId, line, [])` 调用同一命令（dispatch dock 就是这么切档位的）。
3. 后续可加 agent 工具 `git_board`（与命令共用方法），本期不做，避免扩大工具面。

**返回通道（spike S2 已确认，2026-12-02）**：`ctx.remote.commands.execute` 的返回值被 strict schema
限死为 `{ commandId, result: { kind, text?, sourceEventSeq? } }`，无法携带结构化对象。因此约定：
`text` 以版本前缀 `@@git-board:1@@` 开头，后接 `JSON.stringify(快照)`；客户端 `startsWith` 后
`JSON.parse`，解析失败按错误处理。单次载荷控制在 200KB 以内；超限才降级为临时文件 + 文本摘要，
那不是默认通道。

## 6. 失败面与安全

| 场景 | 行为 |
|---|---|
| 未安装 git / 非 git 目录 | 该行不出现或标记 `error: no-git`，面板其余部分照常 |
| 私有仓库需要认证 | `GIT_TERMINAL_PROMPT=0` + 超时 → `error: auth`，永不挂起进程 |
| 网络超时 / DNS 失败 | `error: timeout`，保留上一次 `checkedAt`，不误判为 fresh |
| detached HEAD | 显示 `detached`，检查与同步按钮禁用，提示先切分支 |
| 无 upstream | 落后/领先显示 `—`，同步禁用 |
| 同步冲突 | 同步前已有 rebase 时直接拒绝、不 fetch，绝不动用户正在进行的 rebase；冲突时只回滚本次同步新造出的 rebase（同步前没有、同步后出现才 `git rebase --abort`），报告冲突文件清单与两条出路（手动解 / 建 worktree） |
| autostash 弹回失败 | 中止并报告；不强制覆盖工作区 |
| 仓库正在被其它操作占用（index.lock） | 报告 `error: busy`，让用户稍后重试 |

硬边界：插件**只读**业务代码；唯一的写操作是用户确认后的 `fetch` + `pull --rebase`，且不含 push。

## 7. 成本

| 时机 | 成本 |
|---|---|
| 平时（面板未打开） | 0：无定时器、无轮询、无网络 |
| 首次打开弹层 | 本地渲染 33–60ms/项目；近期工作再跑一遍 `git log --since`（本地，ms 级）；若 `autoCheckOnOpen`，最多 `maxProjects` 次 `ls-remote`，4 并发、每个 8s 超时上限（正常远端亚秒级返回） |
| 切换窗口 / 刷新图表 | 只读本地 `git log`，零网络 |
| 单行检查 / 同步 | 一次往返（正常亚秒到数秒）+ fetch 的少量对象写 |
| 系统提示词 | 0：不注入任何文本 |

网络正常时，打开弹层后远端状态通常在 1–2 秒内全部回来；个别慢或不可达的远端各自计入 8s 上限，
期间不阻塞任何会话；左侧项目状态与右侧图表在首个本地结果到达时即渲染，不等网络。

## 8. 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭即不注册命令、不采集 cwd |
| `maxProjects` | `50` | 注册表上限，也是「打开即检查」的上限 |
| `retentionDays` | `30` | 超过该天数未出现的项目自动剪枝 |
| `autoCheckOnOpen` | `true` | 首次打开弹层时并发检查；关掉则只显示本地状态 |
| `probeTimeoutMs` | `8000` | 单次 `ls-remote` 超时（自建 git 服务实测 2.6s） |
| `probeConcurrency` | `4` | 并发检查数 |
| `maxCommitsPerProject` | `5` | 时间线取每个项目最近 N 条 |
| `recentWindowDays` | `14` | 近期工作默认窗口（7 / 14 / 30），窗口在会话内可切 |
| `sync.enabled` | `true` | 是否允许同步按钮；关掉后面板只读 |
| `sync.autostash` | `true` | 同步时是否带 `--autostash` |
| `log` | `false` | 诊断日志，落系统临时目录 |

## 9. 测试

- 纯逻辑抽到 `lib/`：`parseStatusV2`、`parseLsRemote`、`parseLog`、`decideRemoteState`、
  `normalizeProject`、`bucketByDay`（本地时区分桶）、`projectActivity`（排行与活跃天数）、
  `buildRecentWork`（窗口切与补零）；
- `test.mjs` 用 `node:test` + `node:assert`，注入假的 git 输出，离线运行、不启 DSH；
- 必测边界：detached、无 upstream、空输出、被裁剪的行、超时/ENOENT 的降级、
  时间线跨项目排序、注册表剪枝与原子写失败；
- 图表与时间线必测：窗口内无提交（柱状全 0 不崩溃）、跨时区提交落桶正确、
  `--no-merges` 过滤生效、窗口切换后排行重排序、同一天多项目提交的合计与分组一致；
- 新行为先加回归用例（沿用本仓库惯例）。

## 10. 风险与 spike（结论：2026-12-02 已验）

| # | 结论 | 证据锚点 |
|---|---|---|
| S1 | PASS：`conversation.session.header.utilities` 与 `corner` 座位存在；弹层用 `createPortal` 自绘可行；`dsh-client-ui-primitives` 未分发，Esc/焦点/滚动锁自写 | `dsh-client-ui-sidebar-right/README.md:59`、`dsh-client-ui-conversation/README.md:119`、`dsh-client-ui-conversation/README.md:145` |
| S2 | FAIL：命令返回 strict schema 只允许 `{ commandId, result: { kind, text? } }`；改走版本前缀 JSON 文本 | `dsh-commands/lib/typert.remote-client.js:21-31` |
| S3 | PASS：宿主自身 spawn `git ls-remote`，installed Host code 与插件同进程执行 | `dsh-plugin-manager/README.md:31`、`dsh-plugin-manager/README.md:60` |

残余 UNKNOWN（不阻塞）：header 座位 `inject` 是否收到 `sessionId`——实现按可选参数兜底，
并在诊断日志打印实参；`--dsh-frame-overlay-top` 的实际值在运行时读 CSS 变量，不写死。
完整证据见 `dispatch/git-board-spike.md`（工作文件，不入库）。

## 11. 交付分阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | spike S1–S3 | 三项结论写回本文件 §10 |
| P1 | 注册表 + 本地读取 + 命令入口 + 弹层壳（静态渲染，无网络） | 图标/命令能打开弹层，Esc 与遮罩能关，对话区不被替换 |
| P2 | `ls-remote` 检查 + 打开即检查 | 落后项目显示 `stale`，断网显示 `error` 且不挂起 |
| P3 | 同步按钮 + 确认弹窗 + 冲突中止 | 脏工作区可同步；冲突后 `rebase --abort` 恢复原状 |
| P4 | 近期工作：窗口切换 + 每日柱状图 + 项目排行 + 时间线（手绘 SVG） | 图表随窗口重算，零网络；跨时区落桶正确 |
| P5 | 忽略 + locale 双语 + README + 守卫清理 | 中英文完整；`node test.mjs` 全绿 |

## 12. 回滚

- 弹层方案验不通：回落主面板页面，再回落 `conversation.input.dock` 一行摘要，组件不变；
- 同步太危险：`sync.enabled: false`，面板退回只读；
- 完全不要了：停用插件 → 注册表与快照留在系统临时目录，删除即干净，用户项目无残留。
