# git-board「打开」：点击项目跳转到该工作区会话

> 日期：2026-12-06。状态：契约冻结（实现批期间白名单外接口只读）。
> 可行性证据：dispatch 勘察（2026-12-06，asar 内 `dsh-desktop v0.2.2-rc.5` / build `3f85d888` 的 `src/**` TypeScript 源），锚点见 §6。

## 1. 收益与场景

git-board 弹层让用户看清「哪个项目落后、有改动」，但看清之后要开工，还得自己关弹层、去左侧工作区栏找到该项目、点开会话。本特性把「看板 → 开工」合成一步：项目行点「打开」，主视图直接切到该目录对应工作区的会话。

- 场景：跨设备回来后看到某项目落后，先同步再点「打开」直接进场开工。
- 不做的事：不新建窗口（Desktop 单主窗，工作区是窗内视图）、不改 URL（前端无路由原语）、不自动登记散装目录为工作区。

## 2. 行为契约（冻结）

1. 弹层左栏每行「操作」列**最前**新增「打开」按钮（检查 / 同步 / 忽略之前）。
2. 点击 = 跳转到该目录对应 DSH 工作区的会话：**有会话复用、无会话在该工作区建空白会话**（用户已选定），并切到该会话的主视图；语义 = `ctx.uiWorkspace.openWorkspace(workspaceId)`（有类型声明的正式服务面，内部 `connectBlank` + `replaceMain(..., 'reveal')`）。
3. 跳转成功 → 关闭弹层（`store.close()`）。失败 → 弹层 error banner 显示可读原因，按钮恢复，弹层不关。
4. 项目目录**不在工作区列表**（散装 cwd 采集项）：按钮**禁用**，title 提示「该目录不在 DSH 工作区列表中」。不自动登记工作区。
5. `workspaces` 或 `uiWorkspace` 服务缺席（headless / 宿主改版）：按钮**整列不渲染**，其余功能不变——fail-open，不写 inject 数组（inject 缺服务会让整个插件不激活），沿用 `ctx.get(...)` 模式（`client.js:1981` 先例）。
6. 跳转中：按钮 disabled + `aria-busy` + 文案「跳转中…」，防双击。
7. 零网络、零 git 调用、零提示词注入；`openWorkspace` 是宿主内存操作（建/复用空白会话 + 切换主视图）。

## 3. 匹配规则（纯函数，可测）

- 输入：项目 `path`（host 快照，绝对路径）；`ctx.workspaces.list.getSnapshot().items[].path`（`WorkspaceView`，六字段含 `workspaceId/path/sessionIds`）。
- 两数据源同源（host 侧 `workspaceRegistry.list()` ↔ 客户端 `workspaces.list`），字符串大概率一致。匹配按序降级：
  1. 精确相等；
  2. 规范化相等：统一 `\`→`/`、去尾部斜杠、盘符首字母大写（`c:/` → `C:/`）。
- **不做全串小写**：Linux 上大小写不同的两个路径是不同目录，小写化会误配。
- 纯函数导出进 `exports.pure`：`normalizeWorkspacePath(path)`、`findWorkspaceByPath(items, path)`（内部先精确后规范化）；`test.mjs` 离线覆盖：各形态、盘符、未命中、items 非数组 / 字段缺失的防御。

## 4. 结构（沿用现有桥接模式）

- store 增加 `setNavigator(nav)` / `navigator()`；`nav = { match(path) → workspaceId|null|undefined, jump(path) → Promise<{ok:true}|{ok:false,reason,detail?}> }`。
  - `match` 同步：内部实时 `getSnapshot()`（不订阅，弹层打开期间工作区列表变化罕见）。
  - `undefined` = 服务缺席（不渲染按钮）；`null` = 服务在但未匹配（禁用按钮）。
  - `jump` 调 `uiWorkspace.openWorkspace`，异常归一为 `{ ok:false, reason:'exception', detail }`。
- `apply(ctx)` 里组装 nav（`ctx.get('workspaces')` / `ctx.get('uiWorkspace')`），dispose 时 `setNavigator(undefined)`，与 `setRunner` 同生命周期。
- 弹层组件只经 store 访问 navigator，不持 ctx；按钮渲染时 `nav.match(path)` 决定三态（渲染可用 / 禁用 / 不渲染）。

## 5. 文案与版本

- 新增 locale 键（`client.js` 内嵌 zh/en 与 `locale/*.json` 三处同步）：`openWorkspace`「打开 / Open」、`openingWorkspace`「跳转中… / Opening…」、「跳到该工作区的会话（无会话则新建）」hint、`openNotWorkspaceHint`、跳转失败 reason 文案。
- 注意 `t('open')` 已被标题栏按钮占用（`client.js:832`），新键不复用它。
- 版本 `0.5.1` → `0.6.0`（行为新增升 minor；`0.6.1` 修复误用 `connectWorkspace` 导致点击不跳转）；README 更新：界面操作列、已知坑（服务缺席时按钮不渲染、跳转落点以 `openWorkspace` 去重语义为准、nightly 漂移）、成本（0）、版本历史、回滚（退版本）；根 README 插件行描述同步。

## 6. 宿主事实锚点（已安装 build 实测）

| 事实 | 锚点 |
|---|---|
| `openWorkspace(workspaceId)` → `connectBlank` 复用/新建空白会话，再 `replaceMain(sessionId, navigation, 'reveal')` 切主视图并展开面板 | `navigation.ts:297-303` |
| `openSession` / `startSession` 同服务备选 | `navigation.ts:294 / :338` |
| `uiWorkspace` = cordis `Service` 命名注册 + `declare module '@deepseek-ai/cordis'` 公开类型面 | `navigation.ts:149-153, 188-196` |
| `WorkspaceView` 六字段（`workspaceId/path/title/sessionIds/createdAt/updatedAt`） | `dsh-api-workspace-controller/src/types.ts:19-31` |
| 本仓 inject + 调用先例 | `plugins/pending-sessions/client.js:1626, :1214` |
| 前端无路由原语，URL 跳转不可行 | `dsh-web-frontend/dist` 全量匹配 0 命中 |
| Desktop 单主窗，工作区非独立窗口 | `lib/main.js:21515` 起 |

> 教训：`connectWorkspace` 只建会话不切视图（0.6.0 的误判），视图切换入口是 `openWorkspace` / `openSession`。

## 7. 风险

- `openWorkspace` 内部 `connectBlank` 的「同 preset 才 join in-flight」去重与错误串是内部行为；落点（复用哪个会话）以实测为准，README 写明。
- 宿主 nightly 通道版本漂移 → 服务缺席时按钮消失即失效表现，不影响看板其余功能。
- 散装目录路径与工作区 path 的字符串差异（尾斜杠、盘符大小写）由 §3 规范化兜底；仍不配时按钮禁用，是明示降级不是 bug。

## 8. 验收

- `node plugins/git-board/test.mjs` 全绿（含新增纯函数与 navigator mock 用例）。
- docs-check / check-anchors 末行 `fail=0`。
- DSH 重启后新会话冒烟：工作区项目点「打开」跳过去且弹层关闭；散装目录按钮禁用有提示；断服务形态（无法模拟时以代码审查 + 单测覆盖为准）。
