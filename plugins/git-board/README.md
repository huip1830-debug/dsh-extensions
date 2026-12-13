# git-board

会话标题栏图标或 `/git-board` 打开一个模态弹层：列出 DSH 里所有 git 工作区，一眼看清谁落后远端、有多少未提交改动、最近在忙什么。项目清单来自**工作区列表**（插件启动时扫一遍，之后每次打开面板再扫一遍），加上新会话的 cwd——只做 `<目录>/.git` 存在性判断，不遍历目录树、不跑 git。弹层先本地渲染（毫秒级），再按 `autoCheckOnOpen` 在每个会话首次打开时自动检查一轮远端；同步只在你点击并确认后发生。

插件**不做后台轮询、不拦工具调用、不加常驻浮层、不注入系统提示词**。关掉弹层后不留任何 DOM、不占宽度，聊天区不被替换。

## 适用场景

| 场景 | 帮在哪 |
|---|---|
| 跨设备切换后忘了拉最新 | 开工前扫一眼左栏，先看清谁落后，再决定同步 |
| 工作区很多、记不住谁有改动 | 所有 git 工作区一次列全，不用挨个 `git status` |
| 想看近期在忙哪些项目 | 7 / 14 / 30 天提交量、项目排行与时间线同屏，数据全部来自本地 `git log` |

**不值得开**：单仓库单人、几乎不切设备、只要看 `git status` 的场景——终端更快，插件只多一层点击。

明确**不做**的事：

- 不后台轮询、不遍历目录树、不读会话历史文件：只在两个显式时机刷新清单——插件启动时和每次 `/git-board` 命令；每次刷新只对「工作区列表里的每个目录」和「调用方会话目录」各做一次 `<目录>/.git` 是否存在判断，不跑 git、不联网。联网只发生在每个会话首次打开弹层后的自动检查，以及点击检查 / 同步时；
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
4. 新会话：插件启动时已经扫过一遍工作区列表，所以不必等新会话——打开面板就能看到所有 git 工作区；新会话的 cwd 也会被补采。

升级 = 同一条地址重新安装，或 `dsh plugin --profile desktop update git-board`；卸载 = 插件页移除，或 `dsh plugin --profile desktop remove git-board`；回滚见「回滚」一节。

本包声明 `engines.dsh: >=0.3.0-rc.1`：DSH `0.3.0-rc.1` 及以后（含 `0.3.0` 正式版与 `0.4+`）可安装加载，`0.2.x` 会在加载前被宿主按版本门拒绝。当前实测 `0.3.0-rc.1`；升级大版本前按 DSH 升级指南回归本插件。

## 用法

入口三个，效果相同：

| 入口 | 出现时机 | 行为 |
|---|---|---|
| 会话标题栏图标（右上角，`...` 菜单左侧） | 会话已经有内容 | 只打开弹层；弹层挂载后由客户端执行 `/git-board snapshot` 取完整快照并渲染，再按 `autoCheckOnOpen` 自动检查一轮远端 |
| 空白新会话的图标（New Session 行，工作区/预设控件右侧） | 刚建的会话还没有第一条消息 | 同上；宿主在空白会话会隐藏整条标题栏，标题栏图标此时不渲染，这一处是它的替补 |
| `/git-board` 斜杠命令 | 任意会话 | 宿主执行命令后只回一行文本回执，客户端监听 `command/executed` 后再打开同一个弹层；客户端是观察者，不取消命令 |

两个图标是同一个组件、同一个会话作用域，宿主按会话状态二选一渲染，不会同时出现。

无参 `/git-board` 不做完整快照：它只回一行「N 个项目，M 个落后」的回执（为此会读一遍本地状态，零网络）。数据通道是内部子命令 `/git-board snapshot`，由弹层自己调用，一般不用手敲。弹层每次打开都会重新执行一次 `snapshot`，所以用命令触发的检查 / 同步结果不会回填到弹层；要看就地更新的远端状态，请在弹层里点按钮。

**采集时机**：三个显式时机，都只做 `<目录>/.git` 存在性判断（零网络、零 git 调用、不遍历目录树）：

| 时机 | 采什么 |
|---|---|
| 插件启动（`workspaceRegistry` 就绪后） | DSH 工作区列表里的每个目录（`workspaceRegistry.list()`，内存投影，不触盘） |
| 每条 `/git-board` 命令（含弹层内部调用的 `snapshot`） | 先重扫一遍工作区列表，再补采调用方会话目录 |
| `agent/created` | 新会话的 cwd |

所以新装插件后不必等新会话：重启 DSH 后打开一次面板，所有 git 工作区就在清单里。会话 cwd 取自 `session.header.cwd`（`0.3` 的 `Session` 只在 header 暴露 cwd）；会话内用 `working_directory` 切过目录时以当前目录为准。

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

打开后是一个自绘模态弹层：宽度 `min(1680px, 96vw)`、高度 `min(1080px, 90vh)`，随窗口自适应；宽屏左 60% 右 40%，窄屏（< 900px）上下堆叠。Esc、点遮罩、右上角关闭按钮都能关。

**左栏 —— 项目状态**：

| 列 | 含义 |
|---|---|
| 项目 | 目录名 + 完整路径（悬停可见） |
| 分支 | 分支名；detached HEAD 显示 `detached` |
| 未提交 | `git status --porcelain=v2` 的 dirty 条目数；读取失败显示 `—`，原因同时写进「远端」列 |
| 落后 / 领先 | `↓N ↑M`，基于上次 fetch；无 upstream 显示 `—` |
| 远端 | `未知 / 检查中 / 已同步 / 落后 / 无远端 / 失败（原因）`；`git remote` 为空的本地仓库显示 `无远端`（不是失败），本地读取失败也算失败并带原因 |
| 操作 | 打开 / 检查 / 同步 / 忽略；目录不在 DSH 工作区列表时「打开」禁用，detached 禁用检查与同步，无远端或本地读取失败禁用检查，无 upstream 禁用同步 |

「打开」把「看板 → 开工」合成一步：点项目行最前面的按钮，主视图直接切到该目录对应工作区的会话——工作区已有会话就复用，没有就在该工作区建一个空白会话（语义等于宿主 `uiWorkspace.openWorkspace`：复用/新建会话后切到主视图）。跳转成功弹层自动关闭；失败时弹层不关，顶部 error banner 给出原因，按钮恢复可点。目录不在 DSH 工作区列表里的项目（例如只从会话 cwd 采到的散装目录）按钮禁用、悬停说明原因，插件不会替你把它登记成工作区。

**右栏 —— 近期工作**：

| 区块 | 内容 |
|---|---|
| 头部 | 窗口 `7 / 14 / 30 天` 切换 + 汇总（提交数合计、活跃项目数） |
| 每日柱状图 | 按本地时区一天一根柱，高度 = 当天提交数；悬停显示日期与次数；窗口内无提交时显示「窗口内没有提交」 |
| 项目排行 | 前 5 个项目横条，长度 = 窗口内提交数，右侧标最后活动时间 |
| 时间线 | 按本地日期分组，每天：日期 + 条数徽标，下面是竖向轨道节点行：`HH:mm` 时间槽、项目胶囊、提交标题；默认只展开最近 3 天，可「展开全部」 |

窗口切换只调 `/git-board recent <天>`，读本地 `git log`，零网络；窗口选择按会话记住，同一会话关闭再开保留上次选择，首次打开用 `recentWindowDays`。

**打开即检查**：每次打开弹层，客户端先执行 `/git-board snapshot` 渲染本地状态（毫秒级、零网络），随后按 `autoCheckOnOpen`（默认 `true`）自动执行一次 `/git-board check`——但**每个会话只自动检查一次**：客户端按会话记一次性标记，关闭再开、重试、重渲染都不会再次触发；若首次打开时注册表还是空的，这次不检查也不算用掉额度，等有项目后的下一次打开才触发。检查最多覆盖 `maxProjects` 个项目，`probeConcurrency` 默认 4 并发、`probeTimeoutMs` 默认 8s 超时，期间各行显示「检查中」；`git remote` 为空的本地仓库直接显示「无远端」、不参与检查。`autoCheckOnOpen: false` 时只显示本地状态；自动检查失败只多一行提示，本地表格照常可用。要再查远端请点该行「检查」或执行 `/git-board check`。

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | Host 总开关；`false` 时不注册命令、不扫工作区、不采集 cwd、不建注册表。浏览器半区不读这个配置：图标先照常渲染，首次命令失败（宿主没注册命令）后自动隐藏 |
| `maxProjects` | `50` | 注册表上限，也是读取与检查的项目上限；默认要装得下「所有工作区」（取值夹在 0–1000，`0` 等于清空注册表） |
| `retentionDays` | `30` | 超过该天数未出现的项目自动剪枝（取值夹在 0–36500） |
| `autoCheckOnOpen` | `true` | 每个会话首次打开弹层时自动对最多 `maxProjects` 个项目并发检查远端；`false` 时只显示本地状态 |
| `probeTimeoutMs` | `8000` | 单次 `ls-remote` 超时（夹在 100–600000）；自建 git 服务冷启动常超过 2s，默认给 8s；本地只读命令取它与 5000ms 的较大值，同步命令至少 30s |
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
    maxProjects: 50
    retentionDays: 30
    autoCheckOnOpen: false
    probeTimeoutMs: 8000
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
| 插件启动 | 读一次 DSH 工作区列表（内存投影，不触盘）并对每个工作区目录做一次 `existsSync`：本机 25 个工作区实测 0.9ms |
| 打开弹层（本地渲染） | 先重扫一次工作区列表（同上，工作区数 × 一次 `existsSync`），再对每个已采集项目跑 `status` / `log` 等只读本地 git，实测 33–60ms/项目，并发 `probeConcurrency`；零网络 |
| 首次打开（自动检查，`autoCheckOnOpen` 开启时） | 自动执行一次 `/git-board check`：先重读一遍本地状态，再对最多 `maxProjects` 个项目并发 `ls-remote`；网络量同「点检查」；每个会话只发生一次 |
| 同一会话关闭再开 | 只重跑本地渲染，必要时补一次 `recent` 重算；不重复自动检查（首次打开时注册表为空的情况除外），通常零网络 |
| 点「检查」 | 每项目一次 `ls-remote`（一次 HTTP 往返，不下载对象），`probeConcurrency` 并发、`probeTimeoutMs` 超时 |
| 点「打开」 | 0：只调宿主的 `openWorkspace(workspaceId)`（内部 `connectBlank` 复用/新建会话 + `replaceMain` 切主视图）在内存里完成，无网络、无 git、无提示词 |
| 同步 | 一次 `fetch --prune` + `pull --rebase`，对象下载量等于落后提交量 |
| 系统提示词 | 0：不注册 section、不注任何文本 |

自动检查口径：每个会话最多一轮、最多 `maxProjects` 次 `ls-remote`、`probeConcurrency` 并发、`probeTimeoutMs` 超时；`autoCheckOnOpen: false` 时 0 次。

## 实现要点

| 机制 | 位置 |
|---|---|
| 项目注册表 | `plugin.mjs#createRegistry`，写 `<系统临时目录>/git-board/registry.json`，1 秒防抖的原子写 |
| 远端检查 | `plugin.mjs#probeRemote`，`pickRemote` 选远端（upstream → origin → 第一个），`ls-remote` 与本地 `refs/remotes/<remote>/<branch>` 比对；`git remote` 为空则状态 `none`、不联网 |
| 本地读取失败 | `plugin.mjs#localFailureDetail`，toplevel / HEAD / status 任一失败即标记 `error`，`dirty` 保持 `null`，不冒充 `0` |
| 同步 | `plugin.mjs#syncProject`，同步前用 `detectRebase` 探测已有 rebase：有就拒绝；只 abort 本次同步新造出的 rebase |
| 环境净化 | `plugin.mjs#gitEnv`，禁交互提示、稳定 locale，并剔除 `GIT_DIR` / `GIT_WORK_TREE` 等指错仓库的变量（保留 `GIT_SSH*`） |
| 配置默认值 | `plugin.mjs#DEFAULTS` |
| 本地解析 | `lib/parse.mjs#parseStatusV2` |
| 近期工作 | `lib/model.mjs#buildRecentWork` |
| 采集（单目录） | `plugin.mjs#collectDirectory`，判断 `<目录>/.git` 是否存在并把条目归一化入表；工作区扫描与会话补采都走这里 |
| 工作区扫描 | `plugin.mjs#scanWorkspaces`，读 `workspaceRegistry.list()`（内存投影）并对每个 `workspace.path` 做一次 `collectDirectory`；插件启动与每条命令各跑一次 |
| 会话补采 | `plugin.mjs#collectProject`，`agent/created` 与每条命令共用：读会话 cwd 后交给 `collectDirectory` |
| 会话 cwd | `lib/model.mjs#sessionCwdOf`，只读 `session.header.cwd`（`0.3` 的 `Session` 只在 header 暴露 cwd）；宿主有 `workingDirectory` 服务时以会话当前目录为准 |
| 弹层 | `client.js#BoardDialog`，`createPortal` 自绘 + 焦点陷阱 + body 滚动锁 |
| 工作区跳转 | `client.js#createNavigator` 组装 `match` / `jump` 经 store 交给弹层；`client.js#normalizeWorkspacePath` 与 `client.js#findWorkspaceByPath` 做精确 → 规范化匹配 |
| 数据通道 | `client.js#SNAPSHOT_LINE` 调 `/git-board snapshot`；`plugin.mjs#success` 只在 `text` 里返回 `@@git-board:1@@` + JSON，无参回执走 `plugin.mjs#successText` |

采集发生在三个显式时机：插件启动（工作区列表 `workspaceRegistry.list()`）、每一条 `/git-board` 命令（打开面板 / 检查 / 同步）、`agent/created`（新会话）。三处都只做 `<目录>/.git` 存在性判断，不跑 git、不发请求、不遍历目录树。注册表只写系统临时目录，绝不写用户项目。

## 已知坑

- **弹层整体挂在标题栏座位 `conversation.session.header.utilities` 里**：宿主改座位名、inject 形状或渲染位置后，图标与弹层可能一起失效（命令仍执行并返回回执）。升级 DSH 后新会话冒烟一次。
- **空白会话没有标题栏**：宿主在会话还没有第一条消息时用 `hideChrome` 隐藏整条标题栏，`conversation.session.header.utilities` 根本不渲染；所以同一组件还注册到 `conversation.hero.options`（空白会话的 New Session 行），两个座位互斥。宿主改这两个座位名时任一处失效，另一处仍在。
- **弹层是自绘的**：宿主没有公开的 Modal 基元，`dsh-client-ui-primitives` 未随安装分发。Esc 在 `capture` 阶段 `stopPropagation` 后关闭，否则会命中宿主的「Esc Esc 停止当前回合」；遮罩点击、焦点陷阱、body 滚动锁都是自写。
- **私有仓库认证失败会显示 `失败（原因）`**：`GIT_TERMINAL_PROMPT=0` 加超时，不会挂起进程。需要凭据请先在该仓库手动 `git fetch` 配好凭据助手。
- **大仓库 `status` 可能超过 5s**：本地只读命令超时取 `max(probeTimeoutMs, 5000)`ms；超时那一行标记本地读取失败并带原因，其它项目照常，不阻塞弹层。
- **自建 git 服务可能 2s 以上才回 `ls-remote`**：本机实测一个自建服务耗时 2.6s，2s 上限会把「慢」误报成「失败」，所以默认 `probeTimeoutMs` 是 8000ms。远端仍超时时「远端」列写 `超时（8000ms）：网络慢或仓库过大，可调大配置里的 probeTimeoutMs`，按失败展示、可点「检查」重试。
- **本地仓库（没有配置远端）显示「无远端」**：`git remote` 为空时不猜 `origin`、不联网、不算失败，检查与同步按钮禁用；以前这里会报 `fatal: 'origin' does not appear to be a git repository`。
- **同步遇冲突只回滚本次同步的 rebase**：冲突时只在「同步前没有、同步后出现」rebase 的情况下执行 `git rebase --abort`；`--autostash` 的改动弹回冲突时不强推，改动留在 `git stash` 里，需手动 `git stash pop`。
- **同步前已有 rebase 时插件直接拒绝**：`git rev-parse --git-path rebase-merge` / `rebase-apply` 探测到进行中（或探测结果不可信）就返回错误、不 fetch、不动你正在进行的 rebase；先自己 `git rebase --continue` 或 `--abort` 再同步。
- **未提交列读不到时显示 `—`**：`status` 读取失败时 `dirty` 为 `null`，显示 `—` 而不是 `0`，失败原因同时写进「远端」列；这时该行的检查会被跳过（保留本地读取失败的诊断，不猜分支）。同步不走这行本地读取结果，而是按同步前的只读探测自行判定：分支、upstream、rebase 前置都通过才继续，否则直接拒绝。
- **窗口选择按会话记住**：同一会话关闭再开会回到上次的 `7 / 14 / 30`，首次打开用 `recentWindowDays`；换会话回到默认。
- **`enabled: false` 只关 Host 半区**：命令、采集、注册表都不再工作；图标仍在，直到首次命令失败（宿主没注册命令）后自动隐藏，本页内不再出现。
- **只读业务代码**：唯一写操作是用户确认后的 `fetch` + `pull --rebase`，不 push、不 commit、不自动解冲突。
- **无参 `/git-board` 只回一行回执**：形如「git-board：N 个项目，M 个落后（面板由客户端打开）」，不返回 JSON；要完整数据用 `/git-board snapshot`，弹层内部就是这么取的。
- **清单来源是工作区列表 + 会话 cwd，不读会话历史文件**：DSH 工作区列表里的目录（左侧项目栏那些）会被扫到；退出工作区但还留在会话历史里的老目录不会自动回来，除非你在它里面再开一次会话。
- **工作区 / 会话目录本身必须是仓库根**：`<目录>/.git` 不存在就不入表（不向上找父目录）。仓库在子目录里时，直接把仓库根作为工作区打开。
- **忽略不是黑名单**：`/git-board ignore` 只是从注册表移除，下次启动扫描、或在该仓库里打开面板，它会被重新采入。
- **`workspaceRegistry` 服务缺席时退化为会话采集**：宿主没有这个服务（例如 headless / SDK app）时启动扫描不生效，清单只靠 `/git-board` 与 `agent/created` 的会话 cwd 累积。
- **`workspaces` / `uiWorkspace` 服务缺席时「打开」整列不渲染**：headless / SDK 宿主没有这两个客户端服务时，插件不把名字加进 `inject`（缺服务会让整个插件不激活），而是用 `ctx.get(...)` 探测；探测不到就只少「打开」这一列，看板其余功能照常。
- **「打开」的落点以宿主的 `openWorkspace` 去重语义为准**：同一工作区已有会话时复用哪个、多个会话时挑哪个、同 preset 才 join in-flight，都是宿主内部行为，插件只传 `workspaceId`；点了之后落点不是预期会话时，去左侧工作区栏确认，而不是认为插件另开了一个。
- **nightly 通道版本漂移**：「打开」读的是宿主的 `workspaces.list.getSnapshot()` 快照（`items[].workspaceId` / `path`）与 `uiWorkspace.openWorkspace`；宿主改名或改形状后这一列会静默消失（fail-open 的失效表现），看板其余部分不受影响。升级 DSH 后点一次「打开」冒烟。

## 验证

| 命令 | 期望 |
|---|---|
| `node plugins/git-board/test.mjs` | `fail 0`，exit 0 |
| `node plugins/dispatch-protocol/scripts/docs-check.mjs` | 末行 `fail=0` |
| `node plugins/dispatch-protocol/scripts/check-anchors.mjs` | 末行 `fail=0` |

三条都在仓库根跑。docs-check 与 check-anchors 会把这份 README 一起扫：表格列数、括号平衡、相对链接、`文件#符号` 锚点写错都会直接 FAIL。

## 回滚

- 停用插件：插件页关闭，或 profile 里给该行加 `disabled: true`；重启后命令与图标一起消失。
- 只关 Host 半区：`enabled: false`；重启后命令、工作区扫描、采集、注册表都停，图标会在首次命令失败后自动隐藏。
- 只关同步：`sync: { enabled: false }`，profile 覆盖时抄全字段；面板退回只读，`/git-board sync` 返回「同步已关闭」。
- 清掉采集数据：删除系统临时目录下的 `git-board/`（Windows 为 `%TEMP%\git-board`），注册表与诊断日志一并清空，用户项目无残留。
- 退到旧版本：用旧提交的 Git 地址重新安装（本仓库不发 npm 包）。注意 `0.1.0` 的采集读错字段，退回去等于回到「面板永远是 0 个项目」的状态；退到 `0.6.0` 之前的版本只是少一行「打开」入口，看板其余功能不变。退到 `0.6.1` 会失去 `engines.dsh` 版本门，在 `0.3.0-rc.1` 上仍可启动但声明失真，只作临时手段。

## 版本历史

| 版本 | 要点 |
|---|---|
| `0.7.0` | 新增版本门 `engines.dsh: >=0.3.0-rc.1`，`0.2.x` 在加载前被拒绝；删除 `session.cwd` 旧宿主回退，会话 cwd 只读 `session.header.cwd`，`workingDirectory` 投影不变，采集行为与 0.6.1 一致。 |
| `0.6.1` | 修复「打开」点击后不跳转：0.6.0 误用宿主的 `connectWorkspace`（只建/复用会话，不切主视图），改为 `openWorkspace`（`connectBlank` + `replaceMain` reveal），点「打开」现在真的切到目标工作区的主视图。 |
| `0.6.0` | 项目行「操作」列最前新增「打开」：一键跳到该目录对应 DSH 工作区的会话（有会话复用、无会话新建空白会话，语义 = 宿主 `uiWorkspace.openWorkspace`），成功后关闭弹层、失败留在弹层用 error banner 说明原因；目录不在工作区列表时按钮禁用并提示，不自动登记工作区；`workspaces` / `uiWorkspace` 服务缺席时整列不渲染（fail-open，不动 `inject`，服务走 `ctx.get(...)`）；路径匹配先精确后规范化（`\` → `/`、去尾斜杠、盘符首字母大写），不做全串小写。 |
| `0.5.1` | 修复深色主题下同步确认行主按钮「白底白字、文字不可见」：配色改用与主按钮底色成对翻转的 `--dsw-alias-label-primary-foreground`（原来用的 `--dsw-alias-label-on-color` 在两个主题里恒为白色，而深色主题主按钮底色是近白 `bluish-50`），hover 时边框跟着底色走；错误/告警文字改用 `--dsw-alias-state-error-primary`（原 `--dsw-alias-label-error` 在当前宿主主题里没有定义，红色从未生效）。 |
| `0.5.0` | 远端判定修正：先 `git remote` 发现远端（upstream → origin → 第一个），没有远端的本地仓库显示「无远端」并禁用检查/同步，不再误报 `'origin' does not appear to be a git repository`；`probeTimeoutMs` 默认 2000 → 8000（自建 git 服务实测 2.6s，2s 会误报超时），超时提示带上限值与配置项。时间线改为按天分组 + 时间槽 + 轨道节点 + 项目胶囊，区块标题加色条、表格行加悬停底色。 |
| `0.4.0` | 弹层自适应放大（`min(1680px, 96vw)` × `min(1080px, 90vh)`，原来最大 1100×720）；空白新会话新增入口：同一图标注册到 `conversation.hero.options`，因为宿主在空白会话隐藏整条标题栏 `conversation.session.header.utilities` 不渲染。两处均会话作用域、互斥挂载。 |
| `0.3.0` | 采集口径改为「所有工作区」：插件启动时扫一遍 DSH 工作区列表（`workspaceRegistry.list()`），每条 `/git-board` 命令再扫一遍并补采会话 cwd；每项只做 `<目录>/.git` 存在性判断，不遍历目录树。`maxProjects` 默认 12 → 50（默认装得下全部工作区）。工作区服务缺席时退化为会话采集。 |
| `0.2.0` | 修复采集：会话 cwd 改读 `session.header.cwd`（宿主 0.2.x 的 `Session` 顶层没有 `cwd`，0.1.0 因此从未采到任何项目），旧宿主回退 `session.cwd`；`workingDirectory` 服务可用时以会话当前目录为准。打开面板即补采当前会话所在仓库。新增离线回归覆盖 `agent/created` 与 `snapshot` 两条采集路径。 |
| `0.1.0` | 首版：标题栏图标 + `/git-board` 命令 + 自绘模态弹层；项目注册表、本地状态、`ls-remote` 检查、确认后同步、近期工作图表与时间线、中英双语。弹层用 `/git-board snapshot` 取数，每个会话首次打开自动检查一轮远端，窗口选择按会话记住。 |
