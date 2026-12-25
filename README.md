# dsh-extensions

开源的 DeepSeek Harness（DSH）插件集合。**与任何业务项目无关**：多个项目共用同一套插件，按 DSH profile 安装到任意用户的机器上；默认值必须 stock 可用，本机定制留在 profile 层。

## 目录约定

```
LICENSE                     # MIT
.github/workflows/test.yml  # push/PR 时跑 node test.mjs
plugins/
└── <plugin-name>/
    ├── package.json        # name + dsh.bundle.patch + exports（含 ./locale/*.json）
    ├── cordis.patch.yml    # bundle 层：插入插件行与默认配置
    ├── plugin.mjs          # 实现（cordis 插件：name / inject / apply）
    ├── locale/             # 插件页显示元信息：en.json 必需，zh.json 等按语言加
    ├── test.mjs            # 离线回归（node test.mjs；有 package-lock 时先 npm ci）
    └── README.md           # 行为、配置项、验证方法、已知坑
```

新增插件时复制这个骨架即可；**不要**把插件做成单文件散落在根目录——GUI 只认带 `dsh.bundle.patch` 的包。`locale/en.json` 是插件页标题/描述的最低要求（缺了会回退成包名），并且 `package.json` 的 `exports` 必须放出 `./locale/*.json`，否则读不到。

## 插件清单

| 插件 | 作用 |
|------|------|
| [`subagent-model-pin`](plugins/subagent-model-pin/README.md) | 普通子代理与 dispatch 三类可选模型工具的默认模型以官方「子智能体」设置 `defaultModel` 为真相源；本插件只为官方工具覆盖不到的 fork / workflow / continuation 兜底路由，并可收窄 `sandbox` / `depth` |
| [`pending-sessions`](plugins/pending-sessions/README.md) | 右下角悬浮条：列出等你处理的会话（等批准/等回答/计划复核/未读回复），失焦时弹系统通知 |
| [`dispatch-protocol`](plugins/dispatch-protocol/README.md) | 把派发纪律常驻注入系统提示词 + 子代理完成检查点 + 工具边界写入守卫 + `full` 根代理精简执行角色 `subagent_exec` + 三类 dispatch preset 官方 native allow 工具面；0.32.0 起三类委派工具的模型统一跟随官方「子智能体」`defaultModel` / `allowedModels`；0.33.0 起加入回执预算、契约/需求文档减重与 auto 强受益升档门槛（DSH 专属，不影响 Codex/OpenCode） |
| [`git-board`](plugins/git-board/README.md) | 会话标题栏图标打开的项目同步与近期工作板（手动检查/同步，无自动探测；点击项目跳转工作区会话） |

`pending-sessions` 0.7.0、`subagent-model-pin` 0.7.0 与 `git-board` 0.7.0 的 `engines.dsh` 统一为 `>=0.3.0-rc.1`（`dispatch-protocol` 自 0.28.0 起相同，当前为 0.33.0：`full` 根代理默认可见精简执行角色 `subagent_exec` + `dispatch-executor`，普通批默认走它，特殊能力显式回退原 `subagent` + `standard`；三类 dispatch preset 以官方 `tool-registry-native.allow` 静态冻结工具面，`cua_run_code` 与委派 / workflow 等未列工具不再作为角色工具提供（2026-12-19 按用户指示修订）；`executor.enabled` 默认 `true`、可设 `false`，只控制 `subagent_exec` 的可见性：`false` 对所有 Agent 隐藏它，保留独立的 `waveWait`，不撤销 preset 的静态 native allow，也不恢复 0.29 角色工具面；观测行新增 `executorDelegations`。0.30.1 是补丁版：内部删除经公开 SDK rc.4 隔离 lab 消融证明与静态 native allow 重复的三类动态角色层，无默认配置 / schema 变化，`executor.enabled` 与 `waveWait` 语义不变。0.30.2 修复 provider error / abort 回合漏写观测行，并把 `dispatch_collect` 的 `message` 提示改为先停止调用工具、待宿主投递消息后再处理。0.31.0 起 full 根代理的 `cua_run_code` 也由 `executionGuard` 工具边界拦下（仅 full 根，子代理 / auto / off 不受影响，可配置关闭）；0.32.0 起 `subagent_readonly` / `subagent_spike` 与 `subagent_exec` 统一为 `modelSelection: true` 五字段（无 `agentOptions` 钉路），默认模型跟随官方 `defaultModel`，配套 `subagent-model-pin` 0.8.0 不再重选这三类工具；0.33.0 起 full 规则与三类 preset persona 加入回执预算（执行/验证 ≤2KB，完整证据写 `dispatch/reports/`；只读评审/实测 ≤8KB）、主控只写跨批契约增量并只通读一次需求全文（长契约/规划/派发词交规划子代理落盘 `dispatch/contracts/` / `dispatch/briefs/`），auto 升档加 3–10 倍 token 成本锚点与强受益门槛（多个并行写批、生产数据/迁移/权限/资金风险需独立评审兜底、用户明确要求可追溯；仅触及契约面不再单独成立），并明确评审不能替代真机/E2E；无新工具/配置字段/迁移；详见[插件 README](plugins/dispatch-protocol/README.md)）：`0.3.0-rc.1` 自身、`0.3.0` 正式版与 `0.4+` 都落在声明范围内，`0.2.x` 与 `0.3.0-rc.0` 会在加载前被版本门拒绝（`git-board` 首次加版本门）。当前实测版本是 `0.3.0-rc.1`；这条声明只表达「允许安装与加载的范围」，不等于每个未来版本都已经验证，升级大版本前请按 DSH 升级指南回归本插件。升级插件不会自动改写 profile：其他设备上残留旧配置的 profile，由激活告警、`verify-install.mjs --profile <profile>` 与各插件 README 的迁移步骤引导清理。

### 已归档（未安装、不进 CI）

| 目录 | 原作用 | 归档原因 |
|------|--------|----------|
| [`experimental/dispatch-guard`](experimental/dispatch-guard/README.md) | 失败子代理早停；连续无写操作的子代理先提醒后阻断 | 从未装进任何 profile，`stall.exempt` 也从未配置；`dispatch-protocol` 的写入守卫已覆盖相邻需求。恢复方式见该目录 README 顶部 |

## 安装（bundle 为标准方式）

### 标准：GUI / CLI 装 bundle

桌面版或 Web 的侧栏 **插件** → **添加插件** → **安装第三方插件**，填 Git 地址（多插件仓库要带子目录）：

```
https://github.com/huip1830-debug/dsh-extensions.git#path:/plugins/subagent-model-pin
```

CLI 等价：

```powershell
dsh plugin --profile desktop add "https://github.com/huip1830-debug/dsh-extensions.git#path:/plugins/subagent-model-pin"
```

安装会写 profile 的 `package.json`（`dependencies` + `dsh.profile.bundles` 末尾追加）并用 pnpm 装包；装完在插件页可见/可开关。**升级** = 同一条地址重新安装，或在插件页卸载后重装。

装完要**重启 DSH**（profile 层插件不支持热加载），并**新开会话**。官方「子智能体」的 `defaultModel` / `allowedModels` 由宿主在**下一次委派时**读取当前设置：改设置不用重装插件，下一次委派即按新值生效——这只限该项委派期读取的设置，不代表所有会话状态都实时生效；preset 等会话级组合仍按会话冻结，换组合仍需新开会话。

## 约定

- 改插件只改仓库里的源码，改完跑 `node test.mjs`；bundle 方式安装的，profile 里是 pnpm 的副本，需要重装才生效。
- 插件参数写在各自的 `cordis.patch.yml` 里作默认值；不同机器要用不同值时，在 profile 的 `cordis.patch.yml` 用同 id 覆盖（`config` 整体替换，不深合并）。
- **插件页不会从配置项自动生成表单**：DSH 的插件页只渲染插件自己通过 `plugins.row.config` / `plugins.bundle.config` 注册的浏览器半区，没有 schema 驱动的下拉框。各插件 README 的「GUI 配置」一节记录了取舍与补齐方式。
- 不放业务代码、不放密钥；`apiKeyEnv` 之类只写变量名。
