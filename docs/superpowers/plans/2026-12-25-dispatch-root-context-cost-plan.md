# dispatch-protocol 0.33.0 根上下文减负实施计划

1. `lib/config.mjs`：追加 0.33.0 历史注释；把回执预算 / 契约减重 / 需求定点读文案写入 DEFAULT_RULES、BUSINESS_RULES 的既有条款（不加第七条）；除文案外不改其它逻辑。
2. `cordis.patch.yml`：给 dispatch-executor / readonly / spike 三个 persona 加回执预算、报告落盘与精简输出要求；native allow、工具字段、compaction 不改。
3. `lib/config.mjs` AUTO_TEXT：补成本锚点、强受益点、仅契约面不算、评审不替代 E2E；保留旧证据门槛 / 每需求一次 / 用户确认 / 工具名。
4. `test.mjs`：更新 AUTO_TEXT hash、版本断言、BUSINESS_RULES 长度、DEFAULT_RULES delta；新增 persona 与规则文本断言；跑全套。
5. `README.md`、根 README、插件 README：同步 0.33.0 行为、升级、回滚、版本历史与验收记录。
6. 运行 `test.mjs`、`docs-check.mjs`、`check-anchors.mjs`、`verify-install` bundle/安装核验；修正后提交并报告未验证的发布步骤。
