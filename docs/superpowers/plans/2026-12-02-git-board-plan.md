# git-board 实施计划

> 日期：2026-12-02。依据：[设计稿](../specs/2026-12-02-git-board-design.md)。
> 目标：新增 `plugins/git-board/`，交付 §3 描述的模态弹层（左栏同步状态 + 右栏近期工作）。

## 1. 冻结契约（批间只读）

命令 `/git-board` **只有文本通道**：宿主 `remote.commands.execute` 的 result 是 strict
schema（只承认 `kind` / `text` / `sourceEventSeq`），结构化字段会被丢弃，因此 Host 不返回
`data`，也不存在 `ok:true/data` 包装；客户端只从 `text` 解析。

| 子命令 | `text` 形态 |
|---|---|
| `/git-board` | 一行回执文本，如 `git-board：3 个项目，1 个落后（面板由客户端打开）` |
| `/git-board snapshot` | `@@git-board:1@@` + 纯 JSON（完整载荷，见下） |
| `/git-board recent <7\|14\|30>` | `@@git-board:1@@` + 纯 JSON（`recent`、`registryUpdatedAt`、`autoCheck`、`sync`） |
| `/git-board check [path]` | `@@git-board:1@@` + 纯 JSON（`projects`、`registryUpdatedAt`、`autoCheck`、`sync`） |
| `/git-board ignore <path>` | 同 `check` |
| `/git-board sync <path>` | 纯文本回执（成功或失败原因），不带前缀 |

完整载荷（`snapshot`）：

```json
{
  "projects": [ProjectRow],
  "recent": RecentWork,
  "registryUpdatedAt": 1733145600000,
  "autoCheck": true,
  "sync": { "enabled": true, "autostash": true }
}
```

- `ProjectRow`、`RecentWork`、`DayBucket`、`ProjectActivity`、`CommitEntry` 的字段名与
  类型以设计稿 §4 为准，逐字一致；各子命令按需裁剪上表列出的字段；
- 前缀 `@@git-board:1@@` 后必须是纯 JSON，不拼任何其它字符；客户端解析失败按不可用处理；
- `error` 一律 `{ kind: "error", text: "<可读原因>" }`，不抛异常。

## 2. 批次

| 批次 | 范围 | 白名单（只允许改这些） | 窄验证 | 依赖 |
|---|---|---|---|---|
| B0 | spike S1/S2/S3 只读勘察 | `dispatch/git-board-spike.md` | 结论带 `package/文件:行号` | 无 |
| B1 | 纯逻辑 + 离线回归 | `plugins/git-board/lib/parse.mjs`、`lib/model.mjs`、`lib/store.mjs`、`test.mjs` | `node plugins/git-board/test.mjs` → 末行 `fail 0` | 无 |
| B2 | Host 半区 | `plugins/git-board/plugin.mjs`、`package.json`、`cordis.patch.yml` | `node -e "import()"` + `node test.mjs` 全绿 | B0、B1 |
| B3 | Client 半区 | `plugins/git-board/client.js`、`locale/en.json`、`locale/zh.json` | `node --check`（ESM 语法） | B0、B2 契约 |
| B4 | 文档与清单 | `plugins/git-board/README.md`、`README.md`、`.github/workflows/test.yml` | `node plugins/dispatch-protocol/scripts/docs-check.mjs` → `fail=0` | B2、B3 |
| 集成 | 主控唯一一条 | — | 见 §3 | 全部 |
| 评审 | 变更集终评 | 只读 | 逐条 PASS/FAIL + 文件:行号 | 集成后 |

并行规则：B1 与 B0 文件互斥，可同批；B2 与 B3 文件互斥，可同批；B4 最后。

## 3. 集成命令（主控只跑一次）

```powershell
node plugins/git-board/test.mjs; node plugins/dispatch-protocol/scripts/docs-check.mjs; node plugins/dispatch-protocol/scripts/check-anchors.mjs
```

期望：`fail 0` / `fail=0` / `fail=0`，退出码 0。

## 4. 真机冒烟（集成通过后）

1. 临时 profile 安装：`dsh plugin --profile <tmp> add <仓库路径>#path:/plugins/git-board`；
2. 完全退出并重启，新开会话，确认标题栏图标出现、弹层打开/关闭、表格与图表渲染；
3. 记录到 `dispatch/git-board-smoke.md`；任一失败按设计稿 §10 回落链处理。

## 5. 回滚

按设计稿 §12：`headerButton: false` → 只留命令；`sync.enabled: false` → 只读；
停用插件后删除临时目录 `git-board/` 即无残留。
