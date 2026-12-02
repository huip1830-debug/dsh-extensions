# git-board

会话标题栏图标或 `/git-board` 打开一个模态弹层：列出从会话 cwd 采集到的 git 项目，一眼看清谁落后远端、有多少未提交改动、最近在忙什么。弹层先本地渲染（毫秒级），再按 `autoCheckOnOpen` 在每个会话首次打开时自动检查一轮远端；同步只在你点击并确认后发生。

插件**不做自动探测、不拦工具调用、不加常驻浮层、不注入系统提示词**。关掉弹层后不留任何 DOM、不占宽度，聊天区不被替换。

## 适用场景

| 场景 | 帮在哪 |
|---|---|
| 跨设备切换后忘了拉最新 | 开工前扫一眼左栏，先看清谁落后，再决定同步 |
| 一个工作区常开多个会话 | 最近碰过的仓库自动进清单，不用记路径，也不用挨个 `git status` |
| 想看近期在忙哪些项目 | 7 / 14 / 30 天提交量、项目排行与时间线同屏，数据全部来自本地 `git log` |

**不值得开**：单仓库单人、几乎不切设备、只要看 `git status` 的场景——终端更快，插件只多一层点击。

明确**不做**的事：

- 不自动探测、不定时轮询；新会话只读 `session.cwd` 判断 `<cwd>/.git` 是否存在，不跑 git、不联网——联网只发生在每个会话首次打开弹层后的自动检查，以及点击检查 / 同步时；
- 不拦工具调用、不注入系统提示词、不做写入守卫；
- 不自动 commit、不自动 push、不自动解决冲突；
- 不加常驻浮层，不动聊天区布局。

## 安装与升级

包已声明 `dsh.bundle.patch`，插件页可直接安装。桌面版或 Web 侧栏 **插件** → **添加插件** → **安装第三方插件**，填：

```
https://github.com/huip1830-debug/dsh-extensions.git#path:/plugins/git-board
```

CLI 等价（profile 名按实际安装位置替换）：

```powershell
dsh plugin --profile desktop add "https://github.com/huip1830-debug/dsh-extensions.git#path:/plugins/git-board"
```

装完按四步走：**装 → 启用 → 重启 → 新会话**。

1. 装：上面的 GUI 或 CLI 任选其一。
2. 启用：插件页确认 `git-board` 处于启用状态。
3. 重启：完全退出 DSH 再启动（profile 层插件不支持热加载）；浏览器端产物还要刷新页面。
4. 新会话：新开一个会话，插件从它的 cwd 开始采集仓库；旧会话不追溯。

升级 = 同一条地址重新安装，或 `dsh plugin --profile desktop update git-board`；卸载 = 插件页移除，或 `dsh plugin --profile desktop remove git-board`；回滚见「回滚」一节。

## 用法

两个入口：

| 入口 | 行为 |
|---|---|
| 会话标题栏图标 | 只打开弹层；弹层挂载后由客户端执行 `/git-board snapshot` 取完整快照并渲染，再按 `autoCheckOnOpen` 自动检查一轮远端 |
| `/git-board` 斜杠命令 | 宿主执行命令后只回一行文本回执，客户端监听 `command/executed` 后再打开同一个弹层；客户端是观察者，不取消命令 |

无参 `/git-board` 不做完整快照：它只回一行「N 个项目，M 个落后」的回执（为此会读一遍本地状态，零网络）。数据通道是内部子命令 `/git-board snapshot`，由弹层自己调用，一般不用手敲。弹层每次打开都会重新执行一次 `snapshot`，所以用命令触发的检查 / 同步结果不会回填到弹层；要看就地更新的远端状态，请在弹层里点按钮。

子命令：

| 命令 | 作用 |
|---|---|
| `/git-board` | 只回一行文本回执（项目数 + 落后数）并让客户端打开弹层；不返回快照 |
| `/git-board snapshot` | 完整快照：左栏项目状态 + 右栏近期工作，只读本地 git，无网络；弹层内部用这个入口取数 |
| `/git-board recent <7\|14\|30>` | 只重算近期工作窗口，本地 `git log --since`，零网络 |
| `/git-board check [path]` | 检查一个或全部项目的远端（`ls-remote`）；省略 path 检查全部 |
| `/git-board sync <path>` | 同步单个项目：`fetch --prune` + `pull --rebase [--autostash]`，唯一写操作 |
| `/git-board ignore <path>` | 从注册表移除该项目，不删磁盘内容 |

`path` 相对会话 cwd 解析，也接受绝对路径；`sync` / `ignore` 必须给 path，窗口只接受 7 / 14 / 30，`snapshot` 忽略多余参数，未知动词返回一条用法回执。

## 界面

打开后是一个自绘模态弹层：宽屏左 60% 右 40%，窄屏（< 900px）上下堆叠；Esc、点遮罩、右上角关闭按钮都能关。

**左栏 —— 项目状态**：

| 列 | 含义 |
|---|---|
| 项目 | 目录名 + 完整路径（悬停可见） |
| 分支 | 分支名；detached HEAD 显示 `detached` |
| 未提交 | `git status --porcelain=v2` 的 dirty 条目数；读取失败显示 `—`，原因同时写进「远端」列 |
| 落后 / 领先 | `↓N ↑M`，基于上次 fetch；无 upstream 显示 `—` |
| 远端 | `未知 / 检查中 / 已同步 / 落后 / 失败（原因）`；本地读取失败也算失败并带原因 |
| 操作 | 检查 / 同步 / 忽略；detached 禁用检查与同步，无 upstream 禁用同步 |

**右栏 —— 近期工作**：

| 区块 | 内容 |
|---|---|
| 头部 | 窗口 `7 / 14 / 30 天` 切换 + 汇总（提交数合计、活跃项目数） |
| 每日柱状图 | 按本地时区一天一根柱，高度 = 当天提交数；悬停显示日期与次数；窗口内无提交时显示「窗口内没有提交」 |
| 项目排行 | 前 5 个项目横条，长度 = 窗口内提交数，右侧标最后活动时间 |
| 时间线 | 按本地日期分组：`HH:mm · 项目 · 标题`；默认只展开最近 3 天，可「展开全部」 |

窗口切换只调 `/git-board recent <天>`，读本地 `git log`，零网络；窗口选择按会话记住，同一会话关闭再开保留上次选择，首次打开用 `recentWindowDays`。

**打开即检查**：每次打开弹层，客户端先执行 `/git-board snapshot` 渲染本地状态（毫秒级、零网络），随后按 `autoCheckOnOpen`（默认 `true`）自动执行一次 `/git-board check`——但**每个会话只自动检查一次**：客户端按会话记一次性标记，关闭再开、重试、重渲染都不会再次触发；若首次打开时注册表还是空的，这次不检查也不算用掉额度，等有项目后的下一次打开才触发。检查最多覆盖 `maxProjects` 个项目，`probeConcurrency` 默认 4 并发、`probeTimeoutMs` 默认 2s 超时，期间各行显示「检查中」。`autoCheckOnOpen: false` 时只显示本地状态；自动检查失败只多一行提示，本地表格照常可用。要再查远端请点该行「检查」或执行 `/git-board check`。

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | Host 总开关；`false` 时不注册命令、不采集 cwd、不建注册表。浏览器半区不读这个配置：图标先照常渲染，首次命令失败（宿主没注册命令）后自动隐藏 |
| `maxProjects` | `12` | 注册表上限，也是读取与检查的项目上限；`0` 等于清空注册表（取值夹在 0–1000） |
| `retentionDays` | `30` | 超过该天数未出现的项目自动剪枝（取值夹在 0–36500） |
| `autoCheckOnOpen` | `true` | 每个会话首次打开弹层时自动对最多 `maxProjects` 个项目并发检查远端；`false` 时只显示本地状态 |
| `probeTimeoutMs` | `2000` | 单次 `ls-remote` 超时（夹在 100–600000）；本地只读命令取它与 5000ms 的较大值，同步命令至少 30s |
| `probeConcurrency` | `4` | 并发检查数与本地读取并发数（夹在 1–64） |
| `maxCommitsPerProject` | `5` | 每项目保留的最近提交数（夹在 1–200）；时间线上限 = 该值 × 项目数 |
| `recentWindowDays` | `14` | 近期工作的默认窗口，只接受 7 / 14 / 30 |
| `sync.enabled` | `true` | 是否允许同步；`false` 时面板只读，`/git-board sync` 直接拒绝 |
| `sync.autostash` | `true` | 同步时是否带 `--autostash` |
| `log` | `false` | 诊断日志，开启后只写 `<系统临时目录>/git-board/diag.log` |

缺字段回退默认，未知字段忽略，类型非法的字段回退默认，加载期不抛错；整数项会夹到各自上下限。`recentWindowDays` 只认三档，其余值回落 14。

**改默认值**：在 profile 的 `cordis.patch.yml` 里用同 id 覆盖；`config` 是整体替换、不深合并，手写时抄全字段：

```yaml
- id: git-board
  config:
    enabled: true
    maxProjects: 12
    retentionDays: 30
    autoCheckOnOpen: false
    probeTimeoutMs: 2000
    probeConcurrency: 4
    maxCommitsPerProject: 5
    recentWindowDays: 14
    sync:
      enabled: true
      autostash: true
    log: false
```

## 成本

| 时机 | 成本 |
|---|---|
| 平时（弹层未打开） | 0：无轮询、无网络、不注入系统提示词；只有采集后注册表写入有 1 秒防抖定时器，写完即止，随插件卸载清理 |
| 打开弹层（本地渲染） | 每个已采集项目跑 `status` / `log` 等只读本地 git，实测 33–60ms/项目，并发 `probeConcurrency`；零网络 |
| 首次打开（自动检查，`autoCheckOnOpen` 开启时） | 自动执行一次 `/git-board check`：先重读一遍本地状态，再对最多 `maxProjects` 个项目并发 `ls-remote`；网络量同「点检查」；每个会话只发生一次 |
| 同一会话关闭再开 | 只重跑本地渲染，必要时补一次 `recent` 重算；不重复自动检查（首次打开时注册表为空的情况除外），通常零网络 |
| 点「检查」 | 每项目一次 `ls-remote`（一次 HTTP 往返，不下载对象），`probeConcurrency` 并发、`probeTimeoutMs` 超时 |
| 同步 | 一次 `fetch --prune` + `pull --rebase`，对象下载量等于落后提交量 |
| 系统提示词 | 0：不注册 section、不注任何文本 |

自动检查口径：每个会话最多一轮、最多 `maxProjects` 次 `ls-remote`、`probeConcurrency` 并发、`probeTimeoutMs` 超时；`autoCheckOnOpen: false` 时 0 次。

## 实现要点

| 机制 | 位置 |
|---|---|
| 项目注册表 | `plugin.mjs#createRegistry`，写 `<系统临时目录>/git-board/registry.json`，1 秒防抖的原子写 |
| 远端检查 | `plugin.mjs#probeRemote`，`ls-remote` 与本地 `refs/remotes/<remote>/<branch>` 比对 |
| 本地读取失败 | `plugin.mjs#localFailureDetail`，toplevel / HEAD / status 任一失败即标记 `error`，`dirty` 保持 `null`，不冒充 `0` |
| 同步 | `plugin.mjs#syncProject`，同步前用 `detectRebase` 探测已有 rebase：有就拒绝；只 abort 本次同步新造出的 rebase |
| 环境净化 | `plugin.mjs#gitEnv`，禁交互提示、稳定 locale，并剔除 `GIT_DIR` / `GIT_WORK_TREE` 等指错仓库的变量（保留 `GIT_SSH*`） |
| 配置默认值 | `plugin.mjs#DEFAULTS` |
| 本地解析 | `lib/parse.mjs#parseStatusV2` |
| 近期工作 | `lib/model.mjs#buildRecentWork` |
| 弹层 | `client.js#BoardDialog`，`createPortal` 自绘 + 焦点陷阱 + body 滚动锁 |
| 数据通道 | `client.js#SNAPSHOT_LINE` 调 `/git-board snapshot`；`plugin.mjs#success` 只在 `text` 里返回 `@@git-board:1@@` + JSON，无参回执走 `plugin.mjs#successText` |

采集发生在 `agent/created`：只读 `agent.session.cwd` 与 `<cwd>/.git` 是否存在，不跑 git、不发请求。注册表只写系统临时目录，绝不写用户项目。

## 已知坑

- **弹层整体挂在标题栏座位 `conversation.session.header.utilities` 里**：宿主改座位名、inject 形状或渲染位置后，图标与弹层可能一起失效（命令仍执行并返回回执）。升级 DSH 后新会话冒烟一次。
- **弹层是自绘的**：宿主没有公开的 Modal 基元，`dsh-client-ui-primitives` 未随安装分发。Esc 在 `capture` 阶段 `stopPropagation` 后关闭，否则会命中宿主的「Esc Esc 停止当前回合」；遮罩点击、焦点陷阱、body 滚动锁都是自写。
- **私有仓库认证失败会显示 `失败（原因）`**：`GIT_TERMINAL_PROMPT=0` 加超时，不会挂起进程。需要凭据请先在该仓库手动 `git fetch` 配好凭据助手。
- **大仓库 `status` 可能超过 5s**：本地只读命令超时取 `max(probeTimeoutMs, 5000)`ms；超时那一行标记本地读取失败并带原因，其它项目照常，不阻塞弹层。
- **同步遇冲突只回滚本次同步的 rebase**：冲突时只在「同步前没有、同步后出现」rebase 的情况下执行 `git rebase --abort`；`--autostash` 的改动弹回冲突时不强推，改动留在 `git stash` 里，需手动 `git stash pop`。
- **同步前已有 rebase 时插件直接拒绝**：`git rev-parse --git-path rebase-merge` / `rebase-apply` 探测到进行中（或探测结果不可信）就返回错误、不 fetch、不动你正在进行的 rebase；先自己 `git rebase --continue` 或 `--abort` 再同步。
- **未提交列读不到时显示 `—`**：`status` 读取失败时 `dirty` 为 `null`，显示 `—` 而不是 `0`，失败原因同时写进「远端」列；这时该行的检查会被跳过（保留本地读取失败的诊断，不猜分支）。同步不走这行本地读取结果，而是按同步前的只读探测自行判定：分支、upstream、rebase 前置都通过才继续，否则直接拒绝。
- **窗口选择按会话记住**：同一会话关闭再开会回到上次的 `7 / 14 / 30`，首次打开用 `recentWindowDays`；换会话回到默认。
- **`enabled: false` 只关 Host 半区**：命令、采集、注册表都不再工作；图标仍在，直到首次命令失败（宿主没注册命令）后自动隐藏，本页内不再出现。
- **只读业务代码**：唯一写操作是用户确认后的 `fetch` + `pull --rebase`，不 push、不 commit、不自动解冲突。
- **无参 `/git-board` 只回一行回执**：形如「git-board：N 个项目，M 个落后（面板由客户端打开）」，不返回 JSON；要完整数据用 `/git-board snapshot`，弹层内部就是这么取的。
- **采集不追溯**：只在新会话创建时读 cwd；当前仓库要新开一次会话才会进清单。

## 验证

| 命令 | 期望 |
|---|---|
| `node plugins/git-board/test.mjs` | `fail 0`，exit 0 |
| `node plugins/dispatch-protocol/scripts/docs-check.mjs` | 末行 `fail=0` |
| `node plugins/dispatch-protocol/scripts/check-anchors.mjs` | 末行 `fail=0` |

三条都在仓库根跑。docs-check 与 check-anchors 会把这份 README 一起扫：表格列数、括号平衡、相对链接、`文件#符号` 锚点写错都会直接 FAIL。

## 回滚

- 停用插件：插件页关闭，或 profile 里给该行加 `disabled: true`；重启后命令与图标一起消失。
- 只关 Host 半区：`enabled: false`；重启后命令、采集、注册表都停，图标会在首次命令失败后自动隐藏。
- 只关同步：`sync: { enabled: false }`，profile 覆盖时抄全字段；面板退回只读，`/git-board sync` 返回「同步已关闭」。
- 清掉采集数据：删除系统临时目录下的 `git-board/`（Windows 为 `%TEMP%\git-board`），注册表与诊断日志一并清空，用户项目无残留。
- 退到旧版本：用旧提交的 Git 地址重新安装（本仓库不发 npm 包）。

## 版本历史

| 版本 | 要点 |
|---|---|
| `0.1.0` | 首版：标题栏图标 + `/git-board` 命令 + 自绘模态弹层；项目注册表、本地状态、`ls-remote` 检查、确认后同步、近期工作图表与时间线、中英双语。弹层用 `/git-board snapshot` 取数，每个会话首次打开自动检查一轮远端，窗口选择按会话记住。 |
