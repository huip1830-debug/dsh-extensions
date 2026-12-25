// Offline regression for the dispatch-protocol plugin — no DSH process, no dependencies.
//
//   node test.mjs
//
// The harness fakes the extension points the plugin uses:
//   - `ctx.systemPrompt.section(section)` (the system-prompt registry)
//   - `ctx.tools.guard(fn)` (0.9.0 write guard; `h.guard(exec)` replays a call)
//   - `agent/created` / `subagent/end` (root event bus)
//   - `agent.ctx.on('agent/turn-stopping')` + `agent.steer` (checkpoint)
//   - `session.snapshotEvents()` (committed `tool/call` records)
//   - `session.header.cwd` / `session.header.createdAt` (write-policy path and freshness)
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as plugin from './plugin.mjs'
import { resolveConfig, AUTO_TEXT, DEFAULT_FOOTER, DEFAULT_RULES, BUSINESS_FOOTER, BUSINESS_RULES, DEFAULT_READONLY_SANDBOX_PRESETS, resolveRulesPreset } from './lib/config.mjs'
import {
  DEFAULT_PROJECT_SWITCH, PROJECT_MODES, readProjectMode, readProjectPolicy, writeProjectMode,
} from './lib/project.mjs'
import {
  ARTIFACT, callTouchesFile, classifyPath, DEFAULT_CONTROL_PLANE_PATTERNS,
  DEFAULT_DELEGATION_TOOLS, DEFAULT_DOC_PATTERNS, DEFAULT_PWSH_MUTATION_PATTERN,
  DEFAULT_PWSH_SHELL_PATTERN, readWorkdir, summarizeTurn,
} from './lib/tool-calls.mjs'
import {
  EXECUTOR_NATIVE_ALLOW, EXECUTOR_PRESET_ID, EXECUTOR_REQUIRED_TOOLS,
  READONLY_NATIVE_ALLOW, SPIKE_NATIVE_ALLOW,
} from './lib/executor.mjs'
import {
  DEFAULT_ALLOWLIST, DEFAULT_OVERRIDE_PATH, DEFAULT_WRITE_POLICY_MODE, resolveWritePolicy,
} from './lib/write-policy.mjs'
import {
  assessPresetsOverride, assessReadonlyTool, assessRolesMigration, assessRouteCoverage, assessSpikeTool,
} from './scripts/verify-install.mjs'
import * as verifyInstall from './scripts/verify-install.mjs'
import './test-stock-ablation.mjs'
// 0.27.0: the upgrade tool uses the host's real registry class, not a fake.
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

// Reminder behaviour is asserted from the harness messages. Decision logging
// stays off so a test run never appends to the real `%TEMP%` decision log; the
// tests that check log lines opt into an explicit path inside a temp dir.
const quiet = { log: false }

test('registers one prompt section with literal text and a stable order', () => {
  const h = harness()
  plugin.apply(h.ctx, {})

  assert.equal(h.sections.length, 1)
  const [section] = h.sections
  assert.equal(section.name, 'dispatch-protocol')
  assert.equal(section.order, 500)
  assert.equal(section.interpolate, false, '{{…}} in project text must stay literal')
})

test('the default text states all six dispatch rules', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /勘察/)
  assert.match(text, /白名单/)
  assert.match(text, /复跑/)
  assert.match(text, /只读评审/, 'an independent review child is required for qualifying batches')
  assert.match(text, /PASS\|FAIL/, 'the review verdict must be checkable, not prose')
  assert.match(text, /文件:行号/, 'each verdict must cite file:line evidence')
  assert.match(text, /不得采信实现者的自述或其测试通过/, 'the review must not trust the implementer or its tests')
  assert.match(text, /提交权/)
  assert.match(text, /并行/)
  assert.match(text, /互不依赖/, 'parallel recon must carry a trigger, not just a permission')
  assert.match(text, /在同一条消息里并行发出/, 'the trigger must name the concrete action')
  assert.match(text, /互斥并行写/, 'implementation parallelism is allowed behind disjoint whitelists')
  assert.match(text, /契约在派发前定死/, 'parallel implementation requires frozen contracts')
  assert.match(text, /共享产物/, 'shared build outputs stay serial')
  assert.match(text, /循环批/, 'the closing paragraph routes execution work to loop batches')
  assert.match(text, /合并判级/, '0.4.0: a change set cannot be split into normal batches to dodge review')
  assert.match(text, /重开评审|重开受影响切片|只重开被判 FAIL 的那一片/, '0.4.0/D6: post-review changes re-open the affected slice only')
  assert.match(text, /拆批方案或一行不派发理由/, '0.4.0: implementation plans must name the batches or the skip reason')

  // Rule 4 bounds the review object. The failure it prevents: a review that
  // starts from `git status` (or from "check the repo") turns one cross-cutting
  // change into a repository audit, and the report can no longer be tied to a
  // batch. A repo-wide sweep is legitimate only as a separate column with a
  // named search space, and only when the requirement is itself an invariant.
  assert.match(text, /评审只审变更集/, 'review covers the change set, not the repository')
  assert.match(text, /白名单并集的 diff/, 'the review input is the batch-union diff, not a worktree snapshot')
  assert.match(text, /不是工作区快照/, 'the brief must not hand the reviewer a worktree snapshot')
  assert.match(text, /不逐文件通读未改动文件/, 'the default review is not a repo audit')
  assert.match(text, /全仓不变量核查/, 'a repo-wide sweep is its own column, opened only for invariants')
  assert.match(text, /给定检索词与目录/, 'the sweep names its search space instead of "look everywhere"')
  assert.match(text, /用户可见的遗漏判 FAIL/, 'a sweep hit is a verdict, not a note')
  assert.match(text, /20 个文件或 3 个契约面/, 'the review package has an explicit capacity bound')
  assert.match(text, /跨切片一致性另设一包|跨切片一致性包只在切片确实独立/, 'cross-slice consistency is reviewed as its own package when slices are independent')
  assert.match(text, /程序化比对/, 'read-only shell comparison is in scope; build/test re-runs are not')

  // 0.5.1: the rules were reordered by "who decides what". Six rules, not
  // seven — the reordering moved review out of the grading rule into its own
  // paragraph, and an accidental seventh clause would silently dilute the
  // ownership split.
  assert.equal(DEFAULT_RULES.length, 6, '0.5.1: the rules are six, not seven')
  const order = ['先勘察', '执行类派发必须自包含', '验收与等待', '评审只审变更集', '提交权归派发方', '并行只读，互斥并行写'].map(t => text.indexOf(t))
  for (const index of order) assert.ok(index >= 0, '0.5.1: every rule title must be present')
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i] > order[i - 1], '0.5.1: the rules must keep the responsibility order')
  }
  assert.match(text, /禁止重跑构建\/测试\/集成命令/)
  assert.match(text, /全 PASS 须说明每条例子的验证方式/)
  assert.match(text, /裁决归派发方/)
  assert.match(text, /按读写路径再切/)

  // The batch now has a clock and a freeze window. The failure it
  // prevents (session-1433e747): a 30-minute child burned 192 steps while the
  // dispatcher spent 54 of 106 minutes inside Start-Sleep, and the contract
  // moved under the child eight minutes in.
  assert.match(text, /覆盖本批改动的窄命令/, 'the child verification must be narrow')
  assert.match(text, /全量构建\/全量测试归派发方的集成命令/, 'the integrated run belongs to the dispatcher, not the brief')
  assert.match(text, /【预算：墙钟与步数上限】/, 'a batch carries a budget')
  assert.match(text, /一句话进度/, 'the child reports at half budget')
  assert.match(text, /超预算先报阻塞点再停/, 'over budget means report and stop, not extend')
  assert.match(text, /派发即冻结/, 'the contract is frozen while the batch runs')
  assert.match(text, /先停子代理（interrupt）/, 'a contract change stops the child first')
  assert.match(text, /结束回合等完成事件/, 'the dispatcher waits for the completion event instead of polling')
  assert.match(text, /不要用一串 Start-Sleep\/list_agents 轮询/, 'sleep-polling is named as the anti-pattern')
  assert.match(text, /一批最多一次主动检查/, 'at most one active check per batch')
  assert.match(text, /15 分钟或 30 次编辑/, 'the batch budget has calibrated defaults')
  assert.match(text, /10 分钟内出现第一个可验收切片/, 'slicing must produce an early verifiable piece')
  assert.doesNotMatch(text, /独立复跑/, 'the child claimed command is not re-run by the dispatcher')
  // 0.5.4: the no-re-run stance holds only while the integrated command covers
  // every narrow assertion; the single exception is spelled out in rule 3.
  assert.match(text, /集成命令必须覆盖各批窄验证断言点的并集/, 'the no-re-run stance has a coverage precondition')
  assert.match(text, /唯一的复跑例外/, 'the coverage gap exception is the only re-run')
})

// 0.12.0 — 文档通道实体化（spec §1 D2/D5）：机器检查器先跑，只有非空断言表
// 才买一次有界评审。断言放在渲染后的注入文本上，避免只改常量名却漏改正文。
test('0.12.0: rule 1 routes document batches through docs-check and an assertion table', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /scripts\/docs-check\.mjs/,
    '0.12.0 D2: rule 1 names the bundled deterministic checker instead of "机器校验"')
  assert.match(text, /断言 → 代码位置/,
    '0.12.0 D5: a document batch hands in an assertion → code-location table')
  assert.match(text, /本批无机制断言/,
    '0.12.0 D5 hardening: an empty table still leaves a ledger line')
})

test('0.12.0: rule 4 carries the injection surface and one bounded review', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /注入面/,
    '0.12.0 D5: AGENTS.md and docs/agent/* are an injection surface')
  assert.match(text, /有界评审/,
    '0.12.0 D5: a non-empty assertion table buys exactly one bounded review')
  assert.doesNotMatch(text, /必要时派最小只读评审/,
    '0.12.0 D5: the old "必要时" wording is replaced, not appended')
})

// 0.12.3 — 规则 1 的「表空即收口」曾吞掉规则 4 的注入面强制非空：注入面文档可以
// 凭一句无验证的「本批无机制断言」零评审收口。例外必须落在规则 1 正文里，所以断言
// 打在渲染后的注入文本上。
test('0.12.3: rule 1 exempts the injection surface from empty-table closure', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /注入面除外：断言表强制非空、不得空表收口/,
    '0.12.3: AGENTS.md and docs/agent/* cannot close on an empty assertion table')
  assert.match(text, /表空即收口且台账写「本批无机制断言」（AGENTS\.md 与 docs\/agent\/\* 注入面除外：断言表强制非空、不得空表收口）/,
    '0.12.3: the exception is attached to the empty-table clause instead of replacing it for ordinary documents')
})

test('2026-11-12: discipline text gaps', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  // D1 (A)：docs-check 在多数仓库不存在，允许「记一行台账」，但不得新建脚本。
  assert.match(text, /跑 scripts\/docs-check\.mjs（无此脚本的仓库记一行台账、不新建脚本）/,
    'D1: a repo without scripts/docs-check.mjs records one ledger line instead of failing')
  // D2 (B1)：只回 ok 不等于逐项确认，记法必须区分。
  assert.match(text, /用户只回 ok 时记「ok 视为接受推荐项」，不得写「用户已确认」。/,
    'D2: a bare "ok" is recorded as accepting the recommendation, never as user confirmation')
  // D3 (B2)：勘察必答现存调用方；没有调用方的实现要标「预防性实现」。
  assert.match(text, /结论（含现存调用方） \+ 不确定项」写成现状文件并在派发中引用，无现存调用方的实现在 spec 标「预防性实现」/,
    'D3: the survey answers reachability and marks a call-site-less implementation as preventive')
  // D4 (C)：多包仓库按端各一条集成命令，每端仍只跑一次。
  assert.match(text, /同一条命令全系统只跑一次，不重复付费（多包仓库按端各一条，每端只跑一次）。/,
    'D4: a multi-package repo gets one integrated command per side, each run once')
  // D5：规则正文同步「仓库无此脚本则记一行台账」。
  assert.match(text, /无此脚本的仓库记一行台账、不新建脚本/,
    'D5: the doc-only rule carries the ledger-line fallback')
})

test('0.12.0 D6: review rhythm is one package per change set, not one per batch', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /不得每批一评/,
    'D6: the default is a single final review per change set, not one review per batch')
  assert.match(text, /只重开被判 FAIL 的那一片/,
    'D6: a fix re-opens only the failed slice plus its direct impact surface')
})

test('configured rules replace the default text', () => {
  const h = harness()
  plugin.apply(h.ctx, { rules: ['第一条', '第二条'] })
  const text = h.sections[0].text

  assert.match(text, /第一条/)
  assert.match(text, /第二条/)
  // The closing paragraph stays: replacing `rules` replaces the numbered rules
  // only. `先勘察后派发` belongs to default rule 1, so its absence is what proves
  // the default rules are gone (0.11.0: the footer says 「先勘察后实现」, which is
  // deliberately a different string so this probe stays rule-1-only).
  assert.doesNotMatch(text, /先勘察后派发/)
  assert.match(text, /白名单与循环批/, 'the closing paragraph is independent of the rules')
})

test('a disabled plugin registers nothing', () => {
  const h = harness()
  plugin.apply(h.ctx, { enabled: false })
  assert.equal(h.sections.length, 0)
  // 0.9.0: 顶层 `enabled` 是总开关——提示词、写入守卫、收尾提醒一起关。
  assert.equal(h.guards.length, 0, 'enabled:false must not register the write guard')

  const parent = h.main('parent-disabled', [])
  h.created(h.child('child-disabled', 'parent-disabled', '实现 Task', [call(1, 'write', { file_path: 'a.ts' })]))
  h.ended({ childId: 'child-disabled', stopReason: 'completed' })
  h.turnStopping(parent, 1)
  assert.equal(parent.messages.length, 0, 'enabled:false must not deliver any turn-stopping reminder')
})

test('config rejects values that would silently break the section', () => {
  assert.throws(() => resolveConfig({ order: Number.NaN }), /order/)
  assert.throws(() => resolveConfig({ rules: 'not-an-array' }), /rules/)
  assert.throws(() => resolveConfig({ rules: [] }), /rules/)

  const resolved = resolveConfig({})
  assert.equal(resolved.order, 500)
  assert.deepEqual(resolved.rules, DEFAULT_RULES)
})

test('the default rules carry the evidence and dispatch formats', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /文件:行号/, 'survey evidence format must be stated')
  assert.match(text, /允许修改/, 'dispatch whitelist section must be stated')
  assert.match(text, /唯一一条命令|一条命令/, 'single verification command must be stated')
})

test('one closing paragraph states who does what and when a dispatch may be skipped', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /白名单与循环批/, 'whitelist and loop batches are one paragraph')
  assert.match(text, /主控只做控制面/, 'the control plane is the only allowed surface')
  assert.match(text, /七类/, 'the control plane enumerates seven allowed action types')
  assert.match(text, /执行面一律派发/, 'execution work is always dispatched')
  assert.match(text, /循环批/, 'a loop batch is the routing unit for unknown-result work')
  assert.match(text, /NEEDS_DECISION/, 'a contract fork returns three lines, not a take-over')
  assert.match(text, /实测契约表/, 'external unknowns are measured before they are frozen')
  assert.match(text, /主控单回合 15 分钟\/20 步/, 'the symmetric budget caps the main agent turn')
  assert.match(text, /按「产出物归属」判定/, 'permission follows the artifact owner, not judgement density')
  assert.doesNotMatch(text, /均不命中/, 'the old micro-batch exemption exit must be gone')
  assert.doesNotMatch(text, /单文件且纯文案/, 'the small-change exemption is removed')
  assert.match(text, /轻批/, '0.8.1: a light batch is the small-task lane')
  assert.match(text, /有界直改/, '0.8.1: the bounded direct edit is the only main-agent write exception')
  assert.match(text, /单文件 ≤10 行/, '0.8.1: the direct edit is capped at one file of ten lines')
  assert.match(text, /同模式机械改写 ≤5 文件/, '0.8.1: the light batch covers up to five same-pattern files')
  assert.match(text, /按风险缩放/, '0.8.1: ceremony scales with risk')
  assert.match(text, /不搞全有或全无/, '0.8.1: the lane split is not all-or-nothing')
  assert.match(text, /默认派给子代理/, 'mechanical volume defaults to children')
  assert.match(text, /拆批/, 'uncertainty must map to batching')
  assert.match(text, /勘察一律用 `subagent_readonly`/, 'the first batch is a read-only survey dispatched through the readonly tool')
  assert.match(text, /可多批陆续派发/, 'several batches are allowed, split along mutually exclusive files')
  assert.match(text, /不许整包留给自己/, 'the fallback-to-self trap must be named')
  assert.match(text, /缺计划类 skill/, 'the missing-plan-skill path must be named')

  // No magic numbers on the two work bounds: the whitelist is bounded by "the
  // whole batch must be verifiable by one integrated command" and the task list
  // by "one entry = one decision or one batch". The one numeric bound in the
  // rules is review *capacity* (20 files / 3 contract surfaces), which is a
  // reviewer limit, not a limit on how much work a batch may contain.
  assert.doesNotMatch(text, /≤3 个/, 'the whitelist is not capped by file count')
  assert.doesNotMatch(text, /≤7 条/, 'the task list is not capped by item count')
  assert.match(text, /逐条列名/, 'the whitelist is enumerated, not counted')
  assert.match(text, /一条集成命令/, 'the batch bound is the integrated command')
  assert.match(text, /20 个文件或 3 个契约面/, 'the only numeric bound is the review package capacity')
  assert.match(text, /窄验证/, 'per-child verification is narrow, attribution stays intact')
  assert.match(text, /每条 = 一个决策点或一批派发/, 'task-list entries map to decisions or batches')

  const dropped = harness()
  plugin.apply(dropped.ctx, { footer: '' })
  assert.doesNotMatch(dropped.sections[0].text, /白名单与循环批/)

  assert.throws(() => resolveConfig({ footer: 42 }), /footer/)
})

test('the first rule scopes the main agent to the control plane', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /七类/, 'the first rule names the seven control-plane actions')
  assert.match(text, /唯一例外是用户显式要求主控亲自做/, 'only an explicit user request overrides the split')
  assert.match(text, /禁止把「调研 X 然后实现」/, 'research-then-implement must not be dispatched to an execution child')
})

test('the footer retires the label convention in favour of the structural spike tool', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.doesNotMatch(text, /只读类子代理（评审\/复审\/勘察）的 label 一律以「只读」或「勘察」开头/,
    '0.25.0: no mechanism reads a label prefix any more, so the convention is gone')
  assert.doesNotMatch(text, /执行类批次的 label 不得以这两个词开头/, 'the exclusion goes with the convention')
  assert.doesNotMatch(text, /label 前缀只服务 spike 的沙箱收窄/,
    '0.25.0: the spike sandbox is narrowed by preset, not by a label prefix')
  assert.doesNotMatch(text, /spike 要跑命令实测，仍走普通 subagent/,
    '0.25.0: the spike has its own tool instance instead of the plain subagent')
  assert.match(text, /`subagent_readonly` 与 `subagent_spike` 的 preset 管工具面、readonlySandbox 管沙箱（结构固定，不靠 label），模型随官方子智能体设置/,
    '0.32.0: both read-only tools own surface and sandbox structurally, while the model follows official settings')
  assert.doesNotMatch(text, /preset 管工具面、路由与沙箱/,
    '0.32.0: routes are no longer pinned by the preset or tool agentOptions')
  assert.match(text, /要跑命令实测外部环境的只读 spike 一律用 `subagent_spike` 派发/,
    '0.25.0: a spike that must run commands is dispatched through its own tool')
})

test('a completed child triggers exactly one checkpoint message to its parent', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const parent = h.parent('parent-1')
  const child = h.child('child-1', 'parent-1', '实现 Task 1', [call(1, 'write', { file_path: 'a.ts' })])
  h.created(child)

  h.ended({ childId: 'child-1', stopReason: 'completed' })
  h.ended({ childId: 'child-1', stopReason: 'completed' })

  assert.equal(parent.messages.length, 1, 'the checkpoint is delivered once')
  assert.match(parent.messages[0].text, /child-1/)
  assert.match(parent.messages[0].text, /集成命令/)
  assert.match(parent.messages[0].text, /diff/)
  assert.doesNotMatch(parent.messages[0].text, /复跑/, 'the checkpoint must not ask for a re-run of the child command')
})

test('a failed or aborted child does not trigger a checkpoint', () => {
  const h = harness()
  plugin.apply(h.ctx, {})

  const parent = h.main('parent-1', [])
  h.created(h.child('child-2', 'parent-1', '实现 Task 2'))

  h.ended({ childId: 'child-2', stopReason: 'error' })
  h.ended({ childId: 'child-2', stopReason: 'aborted' })
  h.turnStopping(parent, 1)

  assert.equal(parent.messages.length, 0)
})

test('checkpoint messages can be disabled by config', () => {
  const h = harness()
  plugin.apply(h.ctx, { checkpoint: { enabled: false } })

  const parent = h.parent('parent-1')
  h.created(h.child('child-3', 'parent-1', '实现 Task 3', [call(1, 'write', { file_path: 'a.ts' })]))
  h.ended({ childId: 'child-3', stopReason: 'completed' })

  assert.equal(parent.messages.length, 0)
})

test('a parent that already acted on the child report is not reminded again', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const parent = h.main('parent-1', [splice('child-9'), call(1, 'read', { file_path: 'a.ts' })])
  const child = h.child('child-9', 'parent-1', '实现 Task 9', [
    call(1, 'write', { file_path: 'a.ts' }),
    call(1, 'send_message', { agent_id: 'parent-1' }),
  ])
  h.created(child)

  h.ended({ childId: 'child-9', stopReason: 'completed' })
  assert.equal(parent.messages.length, 0, 'settling only registers the checkpoint')

  h.turnStopping(parent, 1)
  assert.equal(parent.messages.length, 0, 'the report was delivered and handled in the parent turn')
})

test('a parent that received a report but did nothing is still reminded', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const parent = h.main('parent-2', [splice('child-10')])
  const child = h.child('child-10', 'parent-2', '实现 Task 10', [
    call(1, 'write', { file_path: 'a.ts' }),
    call(1, 'send_message', { agent_id: 'parent-2' }),
  ])
  h.created(child)

  h.ended({ childId: 'child-10', stopReason: 'completed' })
  assert.equal(parent.messages.length, 0, 'settling only registers the checkpoint')

  h.turnStopping(parent, 1)
  assert.equal(parent.messages.length, 1, 'without a tool call the checkpoint still fires')
  assert.match(parent.messages[0].text, /dispatch-protocol/)
  assert.match(parent.messages[0].text, /child-10/)
})

test('a mid-run report does not suppress the reminder once the child settles', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  // 0.12.2 D1: settle is the last visibility point, so the fixture now carries
  // the runtime-owned settle notice. The report spliced mid-run was not the
  // child's final state, so the parent's earlier read does not suppress it.
  const parent = h.main('parent-3', [
    splice('child-11'),
    call(1, 'read', { file_path: 'a.ts' }),
    settleNotice('child-11'),
  ])
  const child = h.child('child-11', 'parent-3', '实现 Task 11', [
    call(1, 'send_message', { agent_id: 'parent-3' }),
    call(1, 'write', { file_path: 'a.ts' }),
  ])
  h.created(child)

  h.ended({ childId: 'child-11', stopReason: 'completed' })
  assert.equal(parent.messages.length, 0, 'settling only registers the checkpoint')

  h.turnStopping(parent, 1)
  assert.equal(parent.messages.length, 1,
    'the parent acted before the settle notice; the settle notice is the last visibility point')
})

test('a read-only survey child does not trigger a checkpoint', () => {
  const h = harness()
  // 本用例只验证 checkpoint 对只读子代理的跳过，断言保持 0.3.3 原样。
  plugin.apply(h.ctx, { ...quiet })

  const parent = h.main('parent-4', [splice('child-12')])
  const child = h.child('child-12', 'parent-4', '勘察 Task 12', [
    call(1, 'read', { file_path: 'a.ts' }),
    call(1, 'grep', { pattern: 'checkpoint' }),
    call(1, 'pwsh', { command: 'git status' }),
    call(1, 'send_message', { agent_id: 'parent-4' }),
  ])
  h.created(child)

  h.ended({ childId: 'child-12', stopReason: 'completed' })
  assert.equal(parent.messages.length, 0, 'settling only registers the checkpoint')

  h.turnStopping(parent, 1)
  assert.equal(parent.messages.length, 0, 'no diff to read and no command to re-run')
})

test('a child that called no tools at all does not trigger a checkpoint', () => {
  const h = harness()
  plugin.apply(h.ctx, { ...quiet })

  const parent = h.main('parent-5', [splice('child-13')])
  h.created(h.child('child-13', 'parent-5', '零工具子代理'))

  h.ended({ childId: 'child-13', stopReason: 'completed' })
  assert.equal(parent.messages.length, 0, 'settling only registers the checkpoint')

  h.turnStopping(parent, 1)
  assert.equal(parent.messages.length, 0)
})

test('a skipped read-only child stays deduplicated across repeated settlement events', () => {
  const h = harness()
  plugin.apply(h.ctx, { ...quiet })

  const parent = h.main('parent-6', [splice('child-14')])
  const child = h.child('child-14', 'parent-6', '勘察 Task 14', [call(1, 'read', { file_path: 'a.ts' })])
  h.created(child)

  h.ended({ childId: 'child-14', stopReason: 'completed' })
  h.ended({ childId: 'child-14', stopReason: 'completed' })
  assert.equal(parent.messages.length, 0, 'settling only registers the checkpoint')

  h.turnStopping(parent, 1)
  h.turnStopping(parent, 1)
  assert.equal(parent.messages.length, 0, 'the skipped child is still marked reported and never re-sent')
})

test('a checkpoint registered before the parent read the report cannot race the acceptance step', () => {
  // Regression for session-96dda908: the report is spliced, the child settles
  // with no parent tool call yet, and the parent only reads the diff later.
  // Judging at settle time (0.3.3) emitted the checkpoint three events too soon.
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const parentEvents = [splice('child-15')]
  const parent = h.main('parent-15', parentEvents)
  h.created(h.child('child-15', 'parent-15', '实现 Task 15', [
    call(1, 'write', { file_path: 'a.ts' }),
    call(1, 'send_message', { agent_id: 'parent-15' }),
  ]))

  h.ended({ childId: 'child-15', stopReason: 'completed' })
  assert.equal(parent.messages.length, 0, 'settling only registers the checkpoint')

  // The acceptance step lands only after settlement, as in the live session.
  parentEvents.push(call(1, 'read', { file_path: 'a.ts' }))
  h.turnStopping(parent, 1)

  assert.equal(parent.messages.length, 0, 'the deferred judgment sees the acceptance step')
})

test('a drained checkpoint is not delivered again on a later turn-stopping', () => {
  const h = harness()
  plugin.apply(h.ctx, { ...quiet })

  const parent = h.main('parent-16', [splice('child-16')])
  h.created(h.child('child-16', 'parent-16', '实现 Task 16', [
    call(1, 'write', { file_path: 'a.ts' }),
    call(1, 'send_message', { agent_id: 'parent-16' }),
  ]))

  h.ended({ childId: 'child-16', stopReason: 'completed' })
  h.turnStopping(parent, 1)
  h.turnStopping(parent, 1)
  h.turnStopping(parent, 2)

  assert.equal(parent.messages.length, 1, 'the pending entry is removed after the judgment')
})

test('two pending checkpoints drain in one turn-stopping while the accepted one stays silent', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  // child-17a's report is followed by a parent tool call; b and c are not.
  const parent = h.main('parent-17', [
    splice('child-17a'),
    call(1, 'read', { file_path: 'a.ts' }),
    splice('child-17b'),
    splice('child-17c'),
  ])
  for (const id of ['child-17a', 'child-17b', 'child-17c']) {
    h.created(h.child(id, 'parent-17', `实现 ${id}`, [
      call(1, 'write', { file_path: `${id}.ts` }),
      call(1, 'send_message', { agent_id: 'parent-17' }),
    ]))
    h.ended({ childId: id, stopReason: 'completed' })
  }
  assert.equal(parent.messages.length, 0, 'settling delivers nothing')

  h.turnStopping(parent, 1)

  // 0.4.0: the unaccepted children share one aggregated wave message.
  assert.equal(parent.messages.length, 1, 'one aggregated message for the unaccepted wave')
  assert.match(parent.messages[0].text, /本波次 2 个子代理/)
  assert.match(parent.messages[0].text, /child-17b/)
  assert.match(parent.messages[0].text, /child-17c/)
  assert.doesNotMatch(parent.messages.map(message => message.text).join(''), /child-17a/)
})

test('the checkpoint queue is keyed by the parent session id, not the agent id', () => {
  // Production hands the plugin an agent handle whose `id` and `session.id` are
  // not the same string, while `session.header.parentSession` is a session id.
  // The settlement queue must use the same key the handler later drains with.
  const h = harness()
  plugin.apply(h.ctx, { log: false })

  const parent = h.main('agent-40', [], {}, 'session-40')
  h.created(parent)
  h.created(h.child('child-40', 'session-40', '实现 Task 40', [call(1, 'write', { file_path: 'a.ts' })]))
  h.ended({ childId: 'child-40', stopReason: 'completed' })

  h.turnStopping(parent, 1)

  assert.equal(parent.messages.length, 1, 'the pending queue is keyed by the session id')
  assert.match(parent.messages[0].text, /child-40/)
})

// 0.12.2 D1 — the visibility point is a splice *or* a settle notice, and the
// verdict is one primitive: did the parent call any tool after that point?

test('D1: a settle notice followed by a parent tool call is already handled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-settle-handled-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })

    // A closing-message child produces a splice without the marker; the runtime-
    // owned settle notice is the report the parent can see. The parent then acts
    // on it.
    const parent = h.main('parent-81', [
      settleNotice('child-81'),
      call(1, 'read', { file_path: 'a.ts' }, 'read-81'),
    ])
    h.created(h.child('child-81', 'parent-81', '实现 Task 81', [call(1, 'write', { file_path: 'a.ts' })]))
    h.ended({ childId: 'child-81', stopReason: 'completed' })

    h.turnStopping(parent, 1)
    assert.equal(parent.messages.length, 0, 'the settle notice was read and acted on')
    const row = readRows(log).find(entry => entry.kind === 'checkpoint')
    assert.equal(row.decision, 'suppressed')
    assert.equal(row.reason, 'handled')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('D1: a settle notice with no parent action still delivers the checkpoint', () => {
  const h = harness()
  plugin.apply(h.ctx, { log: false })

  const parent = h.main('parent-82', [settleNotice('child-82')])
  h.created(h.child('child-82', 'parent-82', '实现 Task 82', [call(1, 'write', { file_path: 'a.ts' })]))
  h.ended({ childId: 'child-82', stopReason: 'completed' })

  h.turnStopping(parent, 1)
  assert.equal(parent.messages.length, 1, 'no parent action after the settle notice: deliver once')
  assert.match(parent.messages[0].text, /child-82/)
})

test('D1: a send_message report with no settle notice still counts as handled', () => {
  // The D1 test above has a settle notice; a closing-message child can also
  // report only through `send_message` (an `agent/inbox/spliced` record) with no
  // settle notice at all. The verdict is still "report visible, then parent acted".
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-splice-handled-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })

    const parent = h.main('parent-83', [
      splice('child-83'),
      call(1, 'read', { file_path: 'a.ts' }, 'read-83'),
    ])
    h.created(h.child('child-83', 'parent-83', '实现 Task 83', [call(1, 'write', { file_path: 'a.ts' })]))
    h.ended({ childId: 'child-83', stopReason: 'completed' })

    h.turnStopping(parent, 1)
    assert.equal(parent.messages.length, 0, 'the splice report was acted on; no settle notice is required')
    const row = readRows(log).find(entry => entry.kind === 'checkpoint')
    assert.equal(row.decision, 'suppressed')
    assert.equal(row.reason, 'handled')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 0.4.0 — shared file-touch detection (pwsh mutations count)

test('callTouchesFile sees pwsh mutations and ignores read-only shell work', () => {
  const cmd = command => JSON.stringify({ command })

  assert.equal(callTouchesFile('write', '{}'), true)
  assert.equal(callTouchesFile('edit', '{}'), true)
  assert.equal(callTouchesFile('pwsh', cmd('Remove-Item dead.cs -Force')), true)
  assert.equal(callTouchesFile('pwsh', cmd('Set-Content a.txt "x"')), true)
  assert.equal(callTouchesFile('pwsh', cmd('git commit -m "x"')), true)
  assert.equal(callTouchesFile('pwsh', cmd('Write-Output "x" > out.txt')), true, 'a redirect to a file mutates')

  assert.equal(callTouchesFile('pwsh', cmd('git status --short')), false)
  assert.equal(callTouchesFile('pwsh', cmd('Get-ChildItem -Recurse')), false)
  assert.equal(callTouchesFile('pwsh', cmd('dotnet build 2>&1 | Select-Object -Last 5')), false, 'builds touch artifacts, not the reviewed set')
  assert.equal(callTouchesFile('pwsh', cmd('npx jest --silent 2>&1')), false, 'stderr merges are not redirects')
  assert.equal(callTouchesFile('pwsh', cmd('npx prisma migrate deploy')), false)
  assert.equal(callTouchesFile('pwsh', 'not-json'), false)
  assert.equal(callTouchesFile('read', '{}'), false)
})

test('the redirect branch ignores arrows, generics and stderr merges', () => {
  const cmd = command => JSON.stringify({ command })

  assert.equal(callTouchesFile('pwsh', cmd('"$rev => $($x)"')), false, '0.4.1: => is an arrow, not a redirect')
  assert.equal(callTouchesFile('pwsh', cmd('Write-Output "$a -> $b"')), false, '0.4.1: -> is an arrow, not a redirect')
  assert.equal(callTouchesFile('pwsh', cmd('List<string?> items')), false, '0.4.1: a generic close is not a redirect')
  assert.equal(callTouchesFile('pwsh', cmd('dotnet build 2>&1')), false, '2>&1 merges stderr, it does not write a file')
  assert.equal(callTouchesFile('pwsh', cmd('git status --short')), false)
})

test('git -C and a chained git commit are counted as mutations', () => {
  const cmd = command => JSON.stringify({ command })

  assert.equal(callTouchesFile('pwsh', cmd('echo hi > out.txt')), true, 'a redirect to a real file mutates')
  assert.equal(callTouchesFile('pwsh', cmd('git add -A; git commit -m x')), true, 'a chained commit is a mutation')
  assert.equal(callTouchesFile('pwsh', cmd('git -C G:\\www\\ziyou\\dsh-extensions commit -m x')), true,
    'S6 t6: git -C <path> commit used to escape the pattern')
  assert.equal(callTouchesFile('pwsh', cmd('git -C "G:\\some path" commit -m x')), true, 'a quoted -C path is matched too')
  assert.equal(callTouchesFile('pwsh', cmd('git -C G:\\repo checkout -- a.md')), true,
    'git -C <path> checkout restoring a working-tree file is a mutation')
  assert.equal(callTouchesFile('pwsh', cmd('Remove-Item x')), true)
})

test('a child that only deleted files via pwsh is execution-class, not read-only', () => {
  // session-82db5b7d W-5: dead-code removal with zero write/edit calls was
  // judged read-only and the checkpoint never fired.
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const parent = h.parent('parent-52')
  h.created(h.child('child-52', 'parent-52', '清理死代码', [
    call(1, 'pwsh', { command: 'Remove-Item dead.cs -Force' }),
  ]))
  h.ended({ childId: 'child-52', stopReason: 'completed' })

  assert.equal(parent.messages.length, 1, 'the checkpoint fires for a pwsh-only write batch')
  assert.match(parent.messages[0].text, /child-52/)
})

test('a child whose pwsh work was read-only stays a read-only survey', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const parent = h.parent('parent-53')
  h.created(h.child('child-53', 'parent-53', '勘察日志', [
    call(1, 'pwsh', { command: 'git log --oneline -5' }),
    call(1, 'pwsh', { command: 'dotnet build 2>&1 | Select-Object -Last 3' }),
  ]))
  h.ended({ childId: 'child-53', stopReason: 'completed' })

  assert.equal(parent.messages.length, 0, 'no diff to read, no command to re-run — silence')
})

// ---------------------------------------------------------------------------
// 工具调用口径：workdir 解析、候选路径

test('readWorkdir: absolute and relative pass through, missing is undefined, unusable is null', () => {
  const args = value => JSON.stringify(value)
  assert.equal(readWorkdir(args({ command: 'x', workdir: 'G:\\repo\\server\\src' })), 'G:\\repo\\server\\src',
    'an absolute workdir is returned as written')
  assert.equal(readWorkdir(args({ command: 'x', workdir: 'server/src' })), 'server/src',
    'a relative workdir is returned as written; the caller resolves it against the session cwd')
  assert.equal(readWorkdir(args({ command: 'x' })), undefined, 'no workdir and no cwd key: nothing to resolve')
  assert.equal(readWorkdir('not-json'), undefined)
  assert.equal(readWorkdir(args({ command: 'x', cwd: 'G:\\repo\\server' })), 'G:\\repo\\server',
    'cwd is the fallback key when workdir is absent')
  assert.equal(readWorkdir(args({ command: 'x', workdir: {} })), null,
    'an object workdir must not silently fall back to the session cwd')
  assert.equal(readWorkdir(args({ command: 'x', workdir: 5 })), null)
  assert.equal(readWorkdir(args({ command: 'x', workdir: '' })), null)
})

test('a wave of finished children earns one aggregated checkpoint message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wave-'))
  const log = join(dir, 'decisions.jsonl')
  try {
    const h = harness()
    plugin.apply(h.ctx, { log })

    const parent = h.main('parent-54', [])
    h.created(parent)
    for (const id of ['child-54a', 'child-54b', 'child-54c']) {
      h.created(h.child(id, 'parent-54', `实现 ${id}`, [call(1, 'write', { file_path: `${id}.ts` })]))
      h.ended({ childId: id, stopReason: 'completed' })
    }

    h.turnStopping(parent, 1)

    assert.equal(parent.messages.length, 1, 'three finished children, one message')
    assert.match(parent.messages[0].text, /本波次 3 个子代理/)
    assert.match(parent.messages[0].text, /child-54a/)
    assert.match(parent.messages[0].text, /child-54c/)

    const rows = readFileSync(log, 'utf8').trim().split('\n').map(row => JSON.parse(row))
    assert.equal(rows.filter(row => row.kind === 'checkpoint' && row.decision === 'delivered').length, 3,
      'accounting stays per child even though the message is aggregated')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a single deliverable child keeps the per-child checkpoint text', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const parent = h.parent('parent-55')
  h.created(h.child('child-55', 'parent-55', '实现 Task 55', [call(1, 'write', { file_path: 'a.ts' })]))
  h.ended({ childId: 'child-55', stopReason: 'completed' })

  assert.equal(parent.messages.length, 1)
  assert.match(parent.messages[0].text, /子代理 child-55（实现 Task 55）已完成/)
  assert.doesNotMatch(parent.messages[0].text, /本波次/)
})

// ---------------------------------------------------------------------------
// 0.4.0 — per-turn observation rows (G1/G7 evidence floor)

test('a root turn that wrote files appends one observation row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-observe-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, { log: false })

    const parent = h.main('parent-59', [
      call(1, 'edit', { file_path: 'a.ts' }),
      call(1, 'pwsh', { command: 'Remove-Item dead.cs' }),
      call(1, 'subagent', { description: '实现 X' }),
      call(2, 'read', { file_path: 'b.ts' }),
    ], {}, 'session-59', fullProject(dir))
    h.created(parent)

    h.turnStopping(parent, 1)
    h.turnStopping(parent, 2)

    const file = join(dir, 'dispatch', 'runs', 'session-59.jsonl')
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(row => JSON.parse(row))
    assert.equal(rows.length, 1, 'only the writing/delegating turn leaves a row')
    assert.equal(rows[0].turn, 1)
    assert.equal(rows[0].session, 'session-59')
    assert.equal(rows[0].writes, 1)
    assert.deepEqual(rows[0].files, ['a.ts'])
    assert.equal(rows[0].shellWrites, 1)
    assert.equal(rows[0].delegations, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('observation is off for child agents, missing cwd, and explicit disable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-observe-off-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, { log: false, observation: { enabled: false } })

    const parent = h.main('parent-60', [call(1, 'edit', { file_path: 'a.ts' })], {}, 'session-60', fullProject(dir))
    h.created(parent)
    h.turnStopping(parent, 1)

    assert.throws(() => readFileSync(join(dir, 'dispatch', 'runs', 'session-60.jsonl'), 'utf8'),
      'a disabled observation section writes nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('one (session, turn) is observed once even when the turn closes twice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-observe-dedupe-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, { log: false })

    const parent = h.main('parent-63', [
      call(1, 'edit', { file_path: 'a.ts' }),
      call(1, 'edit', { file_path: 'b.ts' }),
    ], {}, 'session-63', fullProject(dir))
    h.created(parent)

    h.turnStopping(parent, 1) // the turn-end snapshot appends the row
    h.turnStopping(parent, 1) // a second close for the same turn (post-steer step)

    assert.equal(parent.messages.length, 0, '0.9.0: a write turn gets no turn-end reminder')
    const file = join(dir, 'dispatch', 'runs', 'session-63.jsonl')
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(row => JSON.parse(row))
    assert.equal(rows.length, 1, '0.4.1: the second turn-stopping for the same turn adds no row')
    assert.equal(rows[0].turn, 1)
    assert.deepEqual(rows[0].files, ['a.ts', 'b.ts'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a commit-only turn leaves no observation row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-observe-commit-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, { log: false })

    const parent = h.main('parent-64', [
      call(1, 'pwsh', { command: 'git commit -m "x"' }),
    ], {}, 'session-64', fullProject(dir))
    h.created(parent)
    h.turnStopping(parent, 1)

    // Accepted cost of the two-tier split: the commit is not a working-tree
    // change, so the row is absent; commit evidence lives in git history.
    assert.throws(() => readFileSync(join(dir, 'dispatch', 'runs', 'session-64.jsonl'), 'utf8'),
      'a commit-only turn writes no observation row')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.30.2: turn/end fallback observes root error/aborted turns without turn-stopping, once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-observe-turn-end-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, { log: false })
    const cwd = fullProject(join(dir, 'root'))
    const sessionEvents = [
      call(1, 'edit', { file_path: 'a.ts' }),
      call(2, 'subagent_exec', {}, 'turn-end-error-exec'),
      call(2, 'dispatch_collect', {}, 'turn-end-error-collect'),
      call(3, 'subagent', { description: '实现 X' }, 'turn-end-aborted-subagent'),
      call(4, 'write', { file_path: 'b.ts' }),
    ]
    const parent = h.main('parent-turn-end', sessionEvents, {}, 'session-turn-end', cwd)
    h.created(parent)
    const end = (turn, kind) => ({
      type: 'turn/end',
      time: Date.now(),
      data: { turn, reason: { kind } },
    })

    // A normal turn: turn-stopping writes the row first; turn/end must dedupe.
    h.turnStopping(parent, 1)
    const completed = end(1, 'completed')
    sessionEvents.push(completed)
    h.sessionEvent(parent.session, completed)

    // Provider error and abort never fire agent/turn-stopping in the host loop.
    for (const [turn, kind] of [[2, 'error'], [3, 'aborted']]) {
      const event = end(turn, kind)
      sessionEvents.push(event)
      h.sessionEvent(parent.session, event)
    }

    const rows = readRows(join(cwd, 'dispatch', 'runs', 'session-turn-end.jsonl'))
    assert.deepEqual(rows.map(row => row.turn), [1, 2, 3])
    assert.equal(rows[0].writes, 1)
    assert.equal(rows[1].executorDelegations, 1)
    assert.equal(rows[1].delegations, 1)
    assert.equal(rows[1].collectCalls, 1)
    assert.equal(rows[2].delegations, 1)
    assert.equal(rows[2].executorDelegations, 0)

    // The fallback reads the committed Session directly, without ctx.agents.
    const h2 = harness()
    plugin.apply(h2.ctx, { log: false })
    const orphanCwd = fullProject(join(dir, 'orphan'))
    const orphanEvents = [call(1, 'edit', { file_path: 'c.ts' })]
    const orphanSession = {
      id: 'session-orphan',
      header: { cwd: orphanCwd },
      snapshotEvents: () => orphanEvents,
    }
    const orphanEnd = end(1, 'error')
    orphanEvents.push(orphanEnd)
    h2.sessionEvent(orphanSession, orphanEnd)
    assert.equal(readRows(join(orphanCwd, 'dispatch', 'runs', 'session-orphan.jsonl')).length, 1,
      'the turn/end fallback observes from the Session alone')

    // Child sessions are not observed even when their turn/end reaches the plugin.
    const child = h2.child('child-turn-end', 'parent-orphan', '实现子任务', [call(1, 'edit', { file_path: 'd.ts' })])
    h2.sessionEvent(child.session, end(1, 'error'))
    assert.equal(existsSync(join(orphanCwd, 'dispatch', 'runs', 'child-turn-end.jsonl')), false,
      'subagent turn/end never creates a root observation row')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 规则正文与提示词段

test('the injected rules name the light-batch review exception and the ledger carrier', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /判为轻批的批次除外/, '0.8.2: gated does not re-open a light batch to review')
  assert.match(text, /任务清单或台账首行/, '0.8.2: grading may live in the ledger head instead of the task list')
  assert.match(text, /只写 dispatch\/state\/<需求>\.md、dispatch\/ledger\/<需求>\.md/,
    '0.9.1: rule 1 names the per-requirement ledger paths')
  assert.match(text, /同一工作区可能并行多个会话/,
    '0.9.1: rule 1 carries the multi-session paragraph')
})

// ---------------------------------------------------------------------------
// 0.9.0 — 写入守卫（write policy，spec §4/§7）

test('the plugin injects the tools service and registers exactly one guard', () => {
  assert.ok(plugin.inject.includes('tools'), 'the guard needs the tools service')

  const h = harness()
  plugin.apply(h.ctx, { log: false })
  assert.equal(h.guards.length, 1, 'apply() registers one guard')

  const off = harness()
  plugin.apply(off.ctx, { log: false, writePolicy: { enabled: false } })
  assert.equal(off.guards.length, 0, 'writePolicy.enabled:false registers nothing')
})

test('a root write outside the allowlist is denied with the paths and the override hint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-deny-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-deny', [], {}, 'session-policy-deny', fullProject(dir))

    const verdict = h.guard({ agent: root, name: 'write', arguments: { file_path: 'server/src/x.ts' } })

    assert.equal(typeof verdict, 'string', 'enforce mode returns the rejection text')
    assert.match(verdict, /server\/src\/x\.ts/, 'the rejected path is named')
    assert.match(verdict, /不在主控白名单内/, 'the allowlist is named')
    assert.match(verdict, /dispatch\//, 'the control-plane prefixes are listed')
    assert.match(verdict, /docs\/superpowers\/specs\//)
    assert.match(verdict, /dispatch\/override\.json/, 'the single exemption file is named')
    assert.match(verdict, /派给执行批/, 'the dispatch exit is stated')

    const [row] = readRows(log)
    assert.equal(row.kind, 'write-policy')
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'no-override')
    assert.equal(row.turn, null, 'the guard is not tied to a turn')
    assert.equal(row.tool, 'write')
    assert.equal(row.file, 'server/src/x.ts')
    assert.equal(row.mode, 'enforce')
    assert.equal(row.session, 'session-policy-deny')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('control-plane writes pass without a decision-log line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-allow-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-allow', [], {}, 'session-policy-allow', fullProject(dir))

    const allowed = [
      'dispatch/state.md',
      'dispatch/state/x.md',
      'dispatch/ledger/x.md',
      'docs/superpowers/specs/x.md',
      join(dir, 'dispatch/state.md'),
      join(dir, 'docs/superpowers/specs/x.md'),
      'dispatch\\ledger\\x.md',
      './dispatch/state.md',
      'DISPATCH/STATE.MD',
    ]
    for (const file of allowed) {
      assert.equal(h.guard({ agent: root, name: 'write', arguments: { file_path: file } }), undefined,
        `control-plane write proceeds: ${file}`)
      assert.equal(h.guard({ agent: root, name: 'edit', arguments: { file_path: file } }), undefined,
        `control-plane edit proceeds: ${file}`)
    }

    assert.equal(existsSync(log), false, 'control-plane writes are deliberately not logged')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a subagent write is execution work and passes unguarded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-child-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const child = h.main('child-policy', [], { origin: 'subagent', parentSession: 'parent-policy' }, 'child-policy', dir)

    assert.equal(h.guard({ agent: child, name: 'write', arguments: { file_path: 'src/x.ts' } }), undefined)
    assert.equal(h.guard({ agent: child, name: 'edit', arguments: { file_path: 'tests/y.test.ts' } }), undefined)
    assert.equal(existsSync(log), false, 'a subagent write is never a guard decision')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a fresh override written in this session allows the write and logs reason override', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-override-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const createdAt = Date.now() - 60_000
    const root = h.main('session-policy-override', [], {}, 'session-policy-override', fullProject(dir), createdAt)

    const overrideDir = join(dir, 'dispatch')
    const overrideFile = join(overrideDir, 'override.json')
    mkdirSync(overrideDir, { recursive: true })
    writeFileSync(overrideFile, JSON.stringify({ reason: '用户要求直接修这 4 行', source: 'user' }))
    assert.ok(statSync(overrideFile).mtimeMs >= createdAt, 'the fixture override is newer than the session')

    assert.equal(h.guard({ agent: root, name: 'edit', arguments: { file_path: 'src/x.ts' } }), undefined,
      'a valid override releases the write')

    const [row] = readRows(log)
    assert.equal(row.kind, 'write-policy')
    assert.equal(row.decision, 'allowed')
    assert.equal(row.reason, 'override')
    assert.equal(row.turn, null)
    assert.equal(row.tool, 'edit')
    assert.equal(row.file, 'src/x.ts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an override older than the session is stale and denied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-stale-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const createdAt = Date.now()
    const root = h.main('session-policy-stale', [], {}, 'session-policy-stale', fullProject(dir), createdAt)

    const overrideDir = join(dir, 'dispatch')
    const overrideFile = join(overrideDir, 'override.json')
    mkdirSync(overrideDir, { recursive: true })
    writeFileSync(overrideFile, JSON.stringify({ reason: '上一个会话留下的 override' }))
    const old = new Date(createdAt - 120_000)
    utimesSync(overrideFile, old, old)

    const verdict = h.guard({ agent: root, name: 'write', arguments: { file_path: 'src/x.ts' } })
    assert.equal(typeof verdict, 'string', 'a stale override does not release the write')

    const [row] = readRows(log)
    assert.equal(row.kind, 'write-policy')
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'stale', 'the freshness check is per session')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a malformed override is invalid and denied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-invalid-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-invalid', [], {}, 'session-policy-invalid', fullProject(dir))

    const overrideDir = join(dir, 'dispatch')
    mkdirSync(overrideDir, { recursive: true })
    writeFileSync(join(overrideDir, 'override.json'), '{ not json')

    assert.equal(typeof h.guard({ agent: root, name: 'write', arguments: { file_path: 'src/x.ts' } }), 'string')

    const [row] = readRows(log)
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'invalid', 'an unparsable override is not an exemption')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an override without a non-empty reason is invalid and denied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-noreason-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-noreason', [], {}, 'session-policy-noreason', fullProject(dir))

    const overrideDir = join(dir, 'dispatch')
    mkdirSync(overrideDir, { recursive: true })
    writeFileSync(join(overrideDir, 'override.json'), JSON.stringify({ source: 'user', reason: '   ' }))

    assert.equal(typeof h.guard({ agent: root, name: 'write', arguments: { file_path: 'src/x.ts' } }), 'string')

    const [row] = readRows(log)
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'invalid', 'the reason must be a non-empty string')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shadow mode logs the denial but lets the write through', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-shadow-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log, writePolicy: { mode: 'shadow' } })
    const root = h.main('session-policy-shadow', [], {}, 'session-policy-shadow', fullProject(dir))

    assert.equal(h.guard({ agent: root, name: 'write', arguments: { file_path: 'server/src/x.ts' } }), undefined,
      'shadow mode never blocks')

    const [row] = readRows(log)
    assert.equal(row.kind, 'write-policy')
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'no-override')
    assert.equal(row.mode, 'shadow', 'the log distinguishes shadow from enforce')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tools outside the write list, path-less calls and unscoped agents pass silently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-exempt-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-exempt', [], {}, 'session-policy-exempt', fullProject(dir))

    assert.equal(h.guard({ agent: root, name: 'read', arguments: { file_path: 'server/src/x.ts' } }), undefined,
      'only the configured write tools are judged')
    assert.equal(h.guard({ agent: root, name: 'write', arguments: {} }), undefined, 'no path, nothing to judge')
    assert.equal(h.guard({ agent: root, name: 'edit', arguments: { file_path: '' } }), undefined)
    assert.equal(h.guard({ name: 'write', arguments: { file_path: 'server/src/x.ts' } }), undefined,
      'an unscoped host has no session to judge')
    assert.equal(h.guard({ agent: null, name: 'write', arguments: { file_path: 'server/src/x.ts' } }), undefined)

    assert.equal(existsSync(log), false, 'exemptions are not decisions')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an absolute path outside the session cwd is denied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-outside-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-outside', [], {}, 'session-policy-outside', fullProject(dir))

    const outside = join(tmpdir(), `dispatch-protocol-outside-${process.pid}.ts`)
    assert.equal(typeof h.guard({ agent: root, name: 'write', arguments: { file_path: outside } }), 'string',
      'outside the cwd is outside the allowlist')

    const [row] = readRows(log)
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'no-override')
    assert.equal(row.file, outside)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a valid override without a session timestamp is allowed as override-unbounded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-unbounded-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    // A minimal agent with no `createdAt` anywhere: the freshness check has no
    // anchor, so it is skipped (fail-open) and the log says why.
    const root = { session: { id: 'session-policy-unbounded', header: { origin: 'root', cwd: fullProject(dir) } } }

    const overrideDir = join(dir, 'dispatch')
    mkdirSync(overrideDir, { recursive: true })
    writeFileSync(join(overrideDir, 'override.json'), JSON.stringify({ reason: '用户要求直接修这 4 行' }))

    assert.equal(h.guard({ agent: root, name: 'edit', arguments: { file_path: 'src/x.ts' } }), undefined,
      'no session timestamp means the freshness check is skipped')

    const [row] = readRows(log)
    assert.equal(row.kind, 'write-policy')
    assert.equal(row.decision, 'allowed')
    assert.equal(row.reason, 'override-unbounded', 'an unbounded override is not logged as a fresh one')
    assert.equal(row.file, 'src/x.ts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dot-dot segments are folded before the allowlist match', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-dotdot-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-dotdot', [], {}, 'session-policy-dotdot', fullProject(dir))

    assert.equal(typeof h.guard({ agent: root, name: 'write', arguments: { file_path: 'dispatch/../src/x.ts' } }), 'string',
      'dispatch/../src/x.ts escapes the control plane and is denied')

    const [row] = readRows(log)
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'no-override')

    assert.equal(h.guard({ agent: root, name: 'write', arguments: { file_path: 'dispatch/../dispatch/state.md' } }), undefined,
      'dispatch/../dispatch/state.md folds back onto the control plane')
    assert.equal(readRows(log).length, 1, 'the allowed write adds no log line')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the allowlist matches on a word boundary, so dispatch-notes.md is denied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-boundary-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-boundary', [], {}, 'session-policy-boundary', fullProject(dir))

    assert.equal(typeof h.guard({ agent: root, name: 'write', arguments: { file_path: 'dispatch-notes.md' } }), 'string',
      'a dispatch/ entry must not leak to dispatch-notes.md')

    const [row] = readRows(log)
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'no-override')
    assert.equal(row.file, 'dispatch-notes.md')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a guard exception fails open so the host keeps working', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-failopen-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const broken = { get session() { throw new Error('host bug') } }

    assert.equal(h.guard({ agent: broken, name: 'write', arguments: { file_path: 'server/src/x.ts' } }), undefined,
      'a guard bug must never block a write')
    assert.equal(existsSync(log), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writePolicy executor: carries the 0.9.0 defaults and rejects silent breakage', () => {
  const resolved = resolveConfig({})
  assert.deepEqual(resolved.writePolicy, {
    enabled: true,
    mode: 'enforce',
    allowlist: DEFAULT_ALLOWLIST,
    overridePath: 'dispatch/override.json',
    tools: ['write', 'edit'],
    delegationTools: ['subagent', 'subagent_fork', 'workflow', 'subagent_readonly', 'subagent_spike', 'subagent_exec'],
  })
  assert.deepEqual(DEFAULT_ALLOWLIST, ['dispatch/', 'docs/superpowers/specs/'])
  assert.equal(DEFAULT_OVERRIDE_PATH, 'dispatch/override.json')
  assert.equal(DEFAULT_WRITE_POLICY_MODE, 'enforce')
  assert.equal(resolveWritePolicy({ enabled: false }).enabled, false)

  assert.throws(() => resolveConfig({ writePolicy: { mode: 'monitor' } }), /writePolicy\.mode/)
  assert.throws(() => resolveConfig({ writePolicy: { allowlist: [] } }), /writePolicy\.allowlist/)
  assert.throws(() => resolveConfig({ writePolicy: { allowlist: 'dispatch/' } }), /writePolicy\.allowlist/)
  assert.throws(() => resolveConfig({ writePolicy: { tools: [] } }), /writePolicy\.tools/)
  assert.throws(() => resolveConfig({ writePolicy: { delegationTools: [] } }), /writePolicy\.delegationTools/)
  assert.throws(() => resolveConfig({ writePolicy: { overridePath: '  ' } }), /writePolicy\.overridePath/)
})

test('0.31.0 executionGuard: full root cua_run_code is denied with dispatch/override exits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-exec-guard-deny-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const cwd = fullProject(join(dir, 'full'))
    const root = h.main('parent-exec-guard', [], {}, 'session-exec-guard', cwd)

    const verdict = h.guard({ agent: root, name: 'cua_run_code', arguments: { code: 'await cua.getCapabilities()' } })
    assert.equal(typeof verdict, 'string', 'full root CUA is rejected before execution')
    assert.match(verdict, /cua_run_code/, 'the blocked tool is named')
    assert.match(verdict, /full/, 'the mode is named')
    assert.match(verdict, /执行面/, 'the reason is the control-plane boundary')
    assert.match(verdict, /subagent/, 'the dispatch exit is named')
    assert.match(verdict, /standard/, 'the capable fallback role is named')
    assert.match(verdict, /dispatch\/override\.json/, 'the single override credential is named')

    const row = readRows(log).find(entry => entry.kind === 'execution-guard')
    assert.ok(row, 'a rejected execution-guard decision is logged')
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'no-override')
    assert.equal(row.tool, 'cua_run_code')
    assert.equal(row.turn, null)
    assert.equal(row.file, undefined, 'a tool without a path carries no file')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.31.0 executionGuard: only full roots are guarded; children, projects, and other tools pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-exec-guard-scope-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const fullCwd = fullProject(join(dir, 'full'))
    const root = h.main('parent-exec-guard-scope', [], {}, 'session-exec-guard-scope', fullCwd)

    for (const name of ['pwsh', 'web_fetch', 'read']) {
      assert.equal(h.guard({
        agent: root,
        name,
        arguments: name === 'pwsh' ? { command: 'npm test', description: 'run tests' } : { url: 'http://127.0.0.1:3100/api/health' },
      }), undefined, `${name} is not a configured execution tool`)
    }
    assert.equal(existsSync(log), false, 'non-target tools leave no guard decision log')

    const child = h.main('child-exec-guard-scope', [], { origin: 'subagent', parentSession: 'parent-exec-guard-scope' },
      'session-child-exec-guard-scope', fullCwd)
    assert.equal(h.guard({ agent: child, name: 'cua_run_code', arguments: { code: 'await cua.listApps()' } }), undefined,
      'a subagent standard CUA child is never blocked')
    assert.equal(existsSync(log), false, 'a child CUA call writes no execution-guard log')

    const autoCwd = join(dir, 'auto')
    mkdirSync(autoCwd, { recursive: true })
    const autoRoot = h.main('parent-exec-guard-auto', [], {}, 'session-exec-guard-auto', autoCwd)
    assert.equal(h.guard({ agent: autoRoot, name: 'cua_run_code', arguments: {} }), undefined,
      'auto is not full discipline')

    const shadowCwd = join(dir, 'shadow')
    mkdirSync(shadowCwd, { recursive: true })
    writeProjectMarker(shadowCwd, '{"mode":"shadow"}')
    const shadowRoot = h.main('parent-exec-guard-shadow', [], {}, 'session-exec-guard-shadow', shadowCwd)
    assert.equal(h.guard({ agent: shadowRoot, name: 'cua_run_code', arguments: {} }), undefined,
      'shadow mode records but never blocks')
    const shadowRow = readRows(log).find(row => row.kind === 'execution-guard' && row.mode === 'shadow')
    assert.ok(shadowRow, 'shadow mode records the would-be denial')
    assert.equal(shadowRow.reason, 'project-shadow')

    const offCwd = join(dir, 'off')
    mkdirSync(offCwd, { recursive: true })
    writeProjectMarker(offCwd, '{"mode":"off"}')
    const offRoot = h.main('parent-exec-guard-off', [], {}, 'session-exec-guard-off', offCwd)
    assert.equal(h.guard({ agent: offRoot, name: 'cua_run_code', arguments: {} }), undefined,
      'off mode never blocks')

    const h2 = harness()
    plugin.apply(h2.ctx, { log, executionGuard: { enabled: false } })
    assert.equal(h2.guards.length, 1, 'the write guard remains when only executionGuard is disabled')
    const root2 = h2.main('parent-exec-guard-disabled', [], {}, 'session-exec-guard-disabled', fullCwd)
    assert.equal(h2.guard({ agent: root2, name: 'cua_run_code', arguments: {} }), undefined,
      'executionGuard.enabled:false is the local rollback')

    const h3 = harness()
    plugin.apply(h3.ctx, { log, writePolicy: { enabled: false } })
    assert.equal(h3.guards.length, 0, 'writePolicy.enabled:false remains the tool-boundary master off')
    assert.equal(h3.guard({ agent: root2, name: 'cua_run_code', arguments: {} }), undefined,
      'the master off also leaves CUA unguarded')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.31.0 executionGuard: valid same-session override allows CUA; stale/invalid override denies it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-exec-guard-override-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const cwd = fullProject(join(dir, 'full'))
    const root = h.main('parent-exec-guard-override', [], {}, 'session-exec-guard-override', cwd)
    const overrideFile = join(cwd, 'dispatch', 'override.json')

    writeFileSync(overrideFile, JSON.stringify({ reason: '用户要求主控直接检查桌面解锁' }))
    assert.equal(h.guard({ agent: root, name: 'cua_run_code', arguments: {} }), undefined,
      'a valid same-session override allows the root CUA call')
    let row = readRows(log).filter(entry => entry.kind === 'execution-guard').at(-1)
    assert.equal(row.decision, 'allowed')
    assert.equal(row.reason, 'override')

    utimesSync(overrideFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    assert.equal(typeof h.guard({ agent: root, name: 'cua_run_code', arguments: {} }), 'string',
      'a stale override does not allow CUA')
    row = readRows(log).filter(entry => entry.kind === 'execution-guard').at(-1)
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'stale')

    writeFileSync(overrideFile, '{}')
    assert.equal(typeof h.guard({ agent: root, name: 'cua_run_code', arguments: {} }), 'string',
      'an override without a reason is invalid')
    row = readRows(log).filter(entry => entry.kind === 'execution-guard').at(-1)
    assert.equal(row.decision, 'denied')
    assert.equal(row.reason, 'invalid')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.31.0 executionGuard: carries defaults and rejects silent config breakage', () => {
  const resolved = resolveConfig({})
  assert.deepEqual(resolved.executionGuard, { enabled: true, tools: ['cua_run_code'] })
  assert.equal(resolveConfig({ executionGuard: { enabled: false } }).executionGuard.enabled, false)
  assert.throws(() => resolveConfig({ executionGuard: 42 }), /executionGuard must be an object/)
  assert.throws(() => resolveConfig({ executionGuard: [] }), /executionGuard must be an object/)
  assert.throws(() => resolveConfig({ executionGuard: { enabled: 'yes' } }), /executionGuard\.enabled must be a boolean/)
  for (const tools of [[], 'cua_run_code', [' '], [42]]) {
    assert.throws(() => resolveConfig({ executionGuard: { tools } }), /executionGuard\.tools/)
  }
})

test('the decision log defaults to the temp dir, accepts false and rejects non-paths', () => {
  const resolved = resolveConfig({})
  assert.match(resolved.log, /dispatch-protocol-decisions\.jsonl$/)
  assert.equal(resolved.log, join(tmpdir(), 'dispatch-protocol-decisions.jsonl'))
  assert.equal(resolveConfig({ log: false }).log, false, 'false silences every mechanism')
  assert.equal(resolveConfig({ log: 'tmp/decisions.jsonl' }).log, 'tmp/decisions.jsonl')
  assert.throws(() => resolveConfig({ log: 42 }), /log must be/)
  assert.throws(() => resolveConfig({ log: '' }), /log/,
    'an empty path must not silently fall back to the default log')
  assert.throws(() => resolveConfig({ log: '   ' }), /log/,
    'a whitespace path must not silently fall back to the default log')
})

test('the removed nudge section fails at load time with a migration hint', () => {
  assert.throws(() => resolveConfig({ nudge: {} }), (error) => {
    assert.match(error.message, /nudge/)
    assert.match(error.message, /迁移/)
    assert.match(error.message, /writePolicy\.delegationTools/)
    assert.match(error.message, /dispatch\/override\.json/)
    return true
  })
  assert.throws(() => resolveConfig({ nudge: { log: false } }), /nudge/)
})

test('0.17.0: the removed gates section fails at load time with a migration hint', () => {
  assert.throws(() => resolveConfig({ gates: {} }), (error) => {
    assert.match(error.message, /gates/)
    assert.match(error.message, /0\.17\.0/)
    assert.match(error.message, /迁移/)
    assert.match(error.message, /dispatch\/runs/)
    return true
  })
  assert.throws(() => resolveConfig({ gates: { enabled: false } }), /gates/)
})

test('0.17.0: a closing turn never steers; the observation row is the only evidence left', () => {
  // 用户裁决（2026-11-18）：收尾的可核对提醒几乎没有价值，还多一次模型步进。
  // 本用例同时喂「等待期轮询」和「未验证就 present」两种旧闸门形态，断言一条
  // 提醒都不发，而观测行照写。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-no-gates-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, quiet)
    const cwd = fullProject(dir)
    const parent = h.main('parent-no-gates', [
      call(1, 'list_agents', {}, 'poll-1'),
      call(1, 'list_agents', {}, 'poll-2'),
      call(1, 'list_agents', {}, 'poll-3'),
      call(1, 'list_agents', {}, 'poll-4'),
      call(1, 'write', { file_path: 'a.ts' }, 'write-1'),
      call(1, 'present', {}, 'present-1'),
    ], {}, 'session-no-gates', cwd)
    h.created(parent)
    h.turnStopping(parent, 1)

    assert.equal(parent.messages.length, 0, '0.17.0: closing the turn adds no reminder message')
    const rows = readRows(join(cwd, 'dispatch', 'runs', 'session-no-gates.jsonl'))
    assert.equal(rows.length, 1, 'the observation row still records the turn')
    assert.equal(rows[0].writes, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rule 1 names the override file and carries no nudge prose', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /dispatch\/override\.json/)
  assert.match(text, /守卫只认这个文件/)
  assert.match(text, /每会话有效，新会话需重写/)
  assert.match(text, /被 `dispatch-protocol` 守卫拦截时/)
  assert.match(text, /不要重试同一个调用/)
  assert.match(text, /有界直改同样先写 override/)
  assert.doesNotMatch(text, /记一行 override/, 'the 0.8.x prose exemption is gone')
  assert.doesNotMatch(text, /nudge/i)
})

test('the observation shell tier drops git commit while the mutation tier keeps it', () => {
  const commit = JSON.stringify({ command: 'git commit -m "x"' })
  assert.equal(DEFAULT_PWSH_SHELL_PATTERN.test('git commit -m "x"'), false)
  assert.equal(DEFAULT_PWSH_SHELL_PATTERN.test('git -C G:\\repo commit -m x'), false)
  assert.equal(DEFAULT_PWSH_MUTATION_PATTERN.test('git commit -m x'), true)
  assert.equal(DEFAULT_PWSH_MUTATION_PATTERN.test('git -C G:\\repo commit -m x'), true)
  assert.equal(DEFAULT_PWSH_SHELL_PATTERN.test('git checkout -- a.md'), true,
    'restoring a working-tree file is a content change')
  assert.equal(DEFAULT_PWSH_SHELL_PATTERN.test('echo hi > out.txt'), true)

  const events = [
    call(1, 'pwsh', { command: 'git commit -m "x"' }),
    call(1, 'write', { file_path: 'spec.md' }),
  ]
  const summary = summarizeTurn(events, 1, {})
  assert.equal(summary.writes, 1)
  assert.equal(summary.shellWrites, 0, 'the observation tier ignores a bare commit')
  const full = summarizeTurn(events, 1, {}, DEFAULT_PWSH_MUTATION_PATTERN)
  assert.equal(full.shellWrites, 1, 'the 4th argument restores the full mutation tier')

  // The checkpoint tier still treats a committing child as execution-class.
  assert.equal(callTouchesFile('pwsh', commit), true)
})

// ---------------------------------------------------------------------------
// 0.11.0 — 路径分类器（classifyPath）：观测与控制面判定共用同一套口径

test('D1: the classifier maps paths to control-plane, doc, code and unknown', () => {
  const cwd = 'G:\\repo'
  const docs = { cwd, docPatterns: DEFAULT_DOC_PATTERNS }

  assert.equal(classifyPath('dispatch/override.json', docs), ARTIFACT.CONTROL,
    'dispatch/override.json under the project cwd is the control plane')
  assert.equal(classifyPath('src/app/dispatch/state.ts', docs), ARTIFACT.CODE,
    'A1: a same-named source path is code, not the control plane')
  assert.equal(classifyPath('D:\\proj\\dispatch\\x.md', { cwd: 'D:\\proj', docPatterns: DEFAULT_DOC_PATTERNS }),
    ARTIFACT.CONTROL, 'an absolute path inside cwd is relativized (case-insensitive)')
  assert.equal(classifyPath('dispatch/x.md', { docPatterns: DEFAULT_DOC_PATTERNS }), ARTIFACT.CODE,
    'D1-6: without cwd the control-plane verdict fails (conservative)')
  assert.equal(classifyPath('docs/agent/a.md', docs), ARTIFACT.DOC)
  assert.equal(classifyPath('docs/agent/a.ts', docs), ARTIFACT.CODE,
    'D1-4: the extension wins over the docs/ prefix')
  assert.equal(classifyPath('README.md', docs), ARTIFACT.DOC)
  assert.equal(classifyPath('LICENSE', docs), ARTIFACT.DOC)
  assert.equal(classifyPath('LICENSE-MIT', docs), ARTIFACT.DOC, 'D1-4: a root name prefix is documentation')
  assert.equal(classifyPath('a/LICENSE-BACKUP', docs), ARTIFACT.CODE,
    'D1-4: a nested LICENSE-BACKUP is not documentation')
  assert.equal(classifyPath('G:\\repo\\dispatch\\ledger\\x.md', docs), ARTIFACT.CONTROL,
    'an absolute in-cwd path with backslashes is relativized')
  assert.equal(classifyPath('', docs), ARTIFACT.UNKNOWN, 'a missing path is unknown')
  assert.equal(classifyPath(undefined, docs), ARTIFACT.UNKNOWN)
})

// D1-2a — 路径段归一（折叠 `.`/`..`、丢弃空段）：`..` 不得成为穿越绕过。
// 每条断言独立成测，便于失败时直接定位到具体形态。

test('D1-2a(a): a traversal out of dispatch/ is code, not control plane', () => {
  assert.equal(classifyPath('dispatch/../src/x.ts', { cwd: 'G:\\repo', docPatterns: DEFAULT_DOC_PATTERNS }),
    ARTIFACT.CODE, 'folding turns it into src/x.ts, which is code')
})

test('D1-2a(b): leading and intermediate dot segments are folded', () => {
  assert.equal(classifyPath('./dispatch/./state.md', { cwd: 'G:\\repo', docPatterns: DEFAULT_DOC_PATTERNS }),
    ARTIFACT.CONTROL, 'dot segments normalize to dispatch/state.md')
})

test('D1-2a(c): folding into dispatch/ is the control plane', () => {
  assert.equal(classifyPath('src/../dispatch/recon/a.md', { cwd: 'G:\\repo', docPatterns: DEFAULT_DOC_PATTERNS }),
    ARTIFACT.CONTROL, 'src/../dispatch normalizes to dispatch/')
})

test('D1-2a(d): a relative path escaping the cwd root is untrusted and code', () => {
  assert.equal(classifyPath('../dispatch/x.md', { cwd: 'G:\\repo', docPatterns: DEFAULT_DOC_PATTERNS }),
    ARTIFACT.CODE, 'escaping .. is untrusted, so no control-plane/doc verdict is attempted')
})

test('D1-2a(e): a drive-rooted traversal keeps the drive and folds the rest', () => {
  assert.equal(classifyPath('D:\\proj\\dispatch\\..\\src\\x.ts', { cwd: 'D:\\proj', docPatterns: DEFAULT_DOC_PATTERNS }),
    ARTIFACT.CODE, 'D:/proj/dispatch/../src/x.ts relativizes to src/x.ts')
})

test('D1-2a(f): repeated slashes produce dropped segments', () => {
  assert.equal(classifyPath('dispatch//x.md', { cwd: 'G:\\repo', docPatterns: DEFAULT_DOC_PATTERNS }),
    ARTIFACT.CONTROL, 'the empty segment is dropped and dispatch/x.md stays control plane')
})

test('0.13.0: projectSwitch defaults and rejects silent breakage', () => {
  // §5-1
  const config = resolveConfig({})
  assert.deepEqual(config.projectSwitch, { enabled: true, path: 'dispatch/protocol.json' })
  assert.deepEqual(DEFAULT_PROJECT_SWITCH, { enabled: true, path: 'dispatch/protocol.json' },
    'the single default lives in lib/project.mjs')
  assert.deepEqual(PROJECT_MODES, ['off', 'auto', 'shadow', 'full'])

  assert.throws(() => resolveConfig({ projectSwitch: 42 }),
    { message: 'dispatch-protocol: projectSwitch must be an object' })
  assert.throws(() => resolveConfig({ projectSwitch: { enabled: 'yes' } }),
    { message: 'dispatch-protocol: projectSwitch.enabled must be a boolean' })
  assert.throws(() => resolveConfig({ projectSwitch: { path: '' } }),
    { message: 'dispatch-protocol: projectSwitch.path must be a non-empty string' })
})

test('0.13.0/0.16.0: readProjectMode reads the marker file with auto as the default', () => {
  // §5-2；0.16.0 默认改 auto，坏文件不再等于 full。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-project-mode-'))
  try {
    const config = resolveConfig({}).projectSwitch
    const project = (name, body) => {
      const cwd = join(dir, name)
      mkdirSync(cwd, { recursive: true })
      if (body !== undefined) writeProjectMarker(cwd, body)
      return cwd
    }

    assert.equal(readProjectMode(project('missing'), config), 'auto', 'no marker file → auto (0.16.0)')
    assert.equal(readProjectMode(project('empty-object', '{}'), config), 'auto', 'no mode or enabled → auto')
    assert.equal(readProjectMode(project('rules-only', '{"rules":"business"}'), config), 'auto',
      'a policy file without a mode defaults to auto')
    assert.equal(readProjectMode(project('enabled-off', '{"enabled":false}'), config), 'off')
    assert.equal(readProjectMode(project('enabled-on', '{"enabled":true}'), config), 'full',
      'the 0.13 explicit enable still means full')
    assert.equal(readProjectMode(project('mode-off', '{"mode":"off"}'), config), 'off')
    assert.equal(readProjectMode(project('mode-auto', '{"mode":"auto"}'), config), 'auto')
    assert.equal(readProjectMode(project('mode-shadow', '{"mode":"shadow"}'), config), 'shadow')
    assert.equal(readProjectMode(project('mode-full', '{"mode":"full"}'), config), 'full')
    assert.equal(readProjectMode(project('mode-wins', '{"mode":"off","enabled":true}'), config), 'off',
      'a valid mode wins over enabled')
    assert.equal(readProjectMode(project('bad-json', '{oops'), config), 'auto',
      'a broken file is treated as no policy, not as an error')
    assert.equal(readProjectMode(project('array', '[]'), config), 'auto')
    assert.equal(readProjectMode(project('switch-disabled', '{"mode":"off"}'),
      { enabled: false, path: 'dispatch/protocol.json' }), 'full',
    'projectSwitch.enabled === false wins over any marker content')
    assert.equal(readProjectMode('', config), 'full', 'an empty cwd falls back to full')
    assert.equal(readProjectMode(undefined, config), 'full')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.13.0: a project off mode lets the root write through and logs one project decision', () => {
  // §5-3
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-project-guard-off-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, '{"mode":"off"}')

    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-project-off', [], {}, 'session-project-off', cwd)

    assert.equal(h.guard({ agent: root, name: 'write', arguments: { file_path: 'server/src/x.ts' } }), undefined,
      'off mode never blocks a root write')
    assert.equal(h.guard({ agent: root, name: 'edit', arguments: { file_path: 'src/y.ts' } }), undefined)

    const rows = readRows(log)
    const projectRows = rows.filter(row => row.kind === 'project')
    assert.equal(projectRows.length, 1, 'exactly one project decision per (session, cwd)')
    assert.equal(projectRows[0].decision, 'suppressed')
    assert.equal(projectRows[0].reason, 'project-off')
    assert.equal(projectRows[0].session, 'session-project-off')
    assert.equal(rows.filter(row => row.kind === 'write-policy').length, 0,
      'off mode does not also run the write-policy judgement')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.13.0: a project shadow mode logs project-shadow and never blocks', () => {
  // §5-4
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-project-guard-shadow-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, '{"mode":"shadow"}')

    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-project-shadow', [], {}, 'session-project-shadow', cwd)

    assert.equal(h.guard({ agent: root, name: 'write', arguments: { file_path: 'server/src/x.ts' } }), undefined,
      'shadow mode never returns the rejection string')

    const rows = readRows(log)
    assert.equal(rows.length, 1, 'one row for the shadowed denial')
    assert.equal(rows[0].kind, 'write-policy')
    assert.equal(rows[0].decision, 'allowed')
    assert.equal(rows[0].reason, 'project-shadow')
    assert.equal(rows[0].mode, 'shadow')
    assert.equal(rows[0].file, 'server/src/x.ts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.13.0: a project off mode suppresses the checkpoint and keeps one row per child', () => {
  // §5-6
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-project-checkpoint-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, '{"mode":"off"}')

    const h = harness()
    plugin.apply(h.ctx, { log })
    const parent = h.main('parent-project-cp', [], {}, 'parent-project-cp', cwd)
    h.created(parent)
    h.created(h.child('child-project-cp', 'parent-project-cp', '实现 Task',
      [call(1, 'write', { file_path: 'a.ts' })]))
    h.ended({ childId: 'child-project-cp', stopReason: 'completed' })
    h.turnStopping(parent, 1)

    assert.equal(parent.messages.length, 0, 'off mode does not deliver the checkpoint')

    const rows = readRows(log).filter(row => row.kind === 'checkpoint')
    assert.equal(rows.length, 1, 'one suppressed row per settled child')
    assert.equal(rows[0].decision, 'suppressed')
    assert.equal(rows[0].reason, 'project-off')
    assert.equal(rows[0].childId, 'child-project-cp')
    assert.equal(rows[0].label, '实现 Task')
    assert.equal(rows[0].turn, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.13.0: a project off mode writes no observation row and creates no runs dir', () => {
  // §5-7
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-project-observe-'))
  try {
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, '{"mode":"off"}')

    const h = harness()
    plugin.apply(h.ctx, { log: false })
    const parent = h.main('parent-project-observe',
      [call(1, 'edit', { file_path: 'a.ts' })], {}, 'session-project-observe', cwd)
    h.created(parent)
    h.turnStopping(parent, 1)

    assert.equal(existsSync(join(cwd, 'dispatch', 'runs')), false,
      'off mode does not even create the observation directory')
    assert.equal(parent.messages.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.13.0/0.16.0: the prompt section text is a per-cwd function', () => {
  // §5-8；0.16.0 增加 auto：根代理拿到提级提示，子代理拿到空串。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-project-prompt-'))
  try {
    const fullCwd = join(dir, 'full')
    mkdirSync(fullCwd, { recursive: true })
    writeProjectMarker(fullCwd, '{"mode":"full"}')
    const autoCwd = join(dir, 'auto')
    mkdirSync(autoCwd, { recursive: true })
    const shadowCwd = join(dir, 'shadow')
    mkdirSync(shadowCwd, { recursive: true })
    writeProjectMarker(shadowCwd, '{"mode":"shadow"}')
    const offCwd = join(dir, 'off')
    mkdirSync(offCwd, { recursive: true })
    writeProjectMarker(offCwd, '{"mode":"off"}')

    const h = harness()
    plugin.apply(h.ctx, {})
    const config = resolveConfig({})

    assert.equal(typeof h.sections[0].text, 'string', 'the harness still exposes an evaluated string')
    const section = h.rawSections[0]
    assert.equal(typeof section.text, 'function', 'off is decided per assemble, not at load time')
    assert.equal(section.text({ agent: { session: { header: { cwd: fullCwd } } } }), config.text,
      'full keeps the rules')
    assert.equal(section.text({ agent: { session: { header: { cwd: autoCwd } } } }), AUTO_TEXT,
      'auto injects only the escalation hint')
    assert.equal(section.text({ agent: { session: { header: { cwd: autoCwd, origin: 'subagent' } } } }), '',
      'auto injects nothing for a subagent')
    assert.equal(section.text({ agent: { session: { header: { cwd: shadowCwd } } } }), config.text,
      'shadow keeps the rules and only changes the write guard')
    assert.equal(section.text({ agent: { session: { header: { cwd: offCwd } } } }), '',
      'off drops the section text so the prompt layer discards it')
    assert.equal(section.text({ agent: { session: { header: { cwd: offCwd } } } }), '',
      'the session header cwd is the only working-directory source')
    assert.equal(section.text({}), config.text, 'a context without a session falls back to the rules')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 0.14.0 — `/dispatch` 宿主命令（spec `2026-11-17-dispatch-ui-design.md` §3.1/§5）
//
// 命令与 UI 读写同一个标记文件，所以断言打在文件内容上（读回 JSON）而不是
// `readProjectMode`：后者按 `(路径, mtime)` 记忆化，同一目录连续改写不保证
// mtime 变化。

test('0.14.0: apply registers the /dispatch command with the frozen shape', () => {
  // §5：命令名/描述/hint 是契约面，出错会直接改变用户看到的 `/` 菜单。
  // 0.15.0 契约演进：hint 加 `init`（spec §2.5 第 4 条），这是有意更新，不是回归。
  const h = harness()
  plugin.apply(h.ctx, quiet)

  assert.equal(h.commands.length, 1, 'exactly one command is registered')
  const [command] = h.commands
  assert.equal(command.name, 'dispatch')
  assert.equal(command.description, '查看/切换当前项目的派发纪律档位')
  assert.deepEqual(command.input, { hint: '[off|auto|shadow|full|init]' })
  assert.equal(typeof command.handler, 'function')
})

test('0.14.0: writeProjectMode creates parent dirs and writes the marker', () => {
  // §5：新建父目录 + 内容正确 + 返回值是 cwd 相对 posix 路径。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-write-mode-'))
  try {
    // cwd 本身不存在：父目录必须递归创建（`mkdirSync recursive`）。
    const cwd = join(dir, 'nested', 'project')
    const result = writeProjectMode(cwd, DEFAULT_PROJECT_SWITCH, 'shadow')

    assert.deepEqual(result, { ok: true, file: 'dispatch/protocol.json', mode: 'shadow' })
    assert.equal(readFileSync(join(cwd, 'dispatch', 'protocol.json'), 'utf8'), '{"mode":"shadow"}\n')
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'dispatch', 'protocol.json'), 'utf8')), { mode: 'shadow' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: writeProjectMode atomically overwrites an existing marker', () => {
  // §5：覆盖已有文件；rename 一步替换，成功后不留 `.tmp-<pid>`。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-write-overwrite-'))
  try {
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, '{"mode":"off"}\n')

    const result = writeProjectMode(cwd, DEFAULT_PROJECT_SWITCH, 'full')

    assert.equal(result.ok, true)
    assert.equal(result.file, 'dispatch/protocol.json')
    assert.equal(readFileSync(join(cwd, 'dispatch', 'protocol.json'), 'utf8'), '{"mode":"full"}\n')
    assert.deepEqual(readdirSync(join(cwd, 'dispatch')).filter(name => name.includes('.tmp-')), [],
      'no temp file survives a successful write')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: writeProjectMode rejects a bad mode, cwd or escaping path without writing', () => {
  // §5：非法 mode / 非法 cwd / 逃出 cwd 返回失败且不写。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-write-invalid-'))
  try {
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })

    const cases = [
      ['unknown mode', writeProjectMode(cwd, DEFAULT_PROJECT_SWITCH, 'loud')],
      ['blank cwd', writeProjectMode('', DEFAULT_PROJECT_SWITCH, 'off')],
      ['missing cwd', writeProjectMode(undefined, DEFAULT_PROJECT_SWITCH, 'off')],
      ['relative escape', writeProjectMode(cwd, { enabled: true, path: '../outside.json' }, 'off')],
      ['absolute escape', writeProjectMode(cwd, { enabled: true, path: join(dir, 'outside.json') }, 'off')],
    ]
    for (const [label, result] of cases) {
      assert.equal(result.ok, false, label)
      assert.ok(['invalid-cwd', 'invalid-path', 'write-failed'].includes(result.reason),
        `${label}: reason ${result.reason} is one of the frozen three`)
    }
    assert.equal(existsSync(join(cwd, 'dispatch', 'protocol.json')), false, 'no marker is written on any failure')
    assert.equal(existsSync(join(dir, 'outside.json')), false, 'a path escaping the cwd is never written')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: writeProjectMode reports write-failed and cleans the temp file', () => {
  // §5 的 `write-failed` 分支：目标位置被目录占住，rename 必然失败。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-write-failed-'))
  try {
    const cwd = join(dir, 'project')
    mkdirSync(join(cwd, 'dispatch', 'protocol.json'), { recursive: true })

    const result = writeProjectMode(cwd, DEFAULT_PROJECT_SWITCH, 'off')

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'write-failed')
    assert.equal(typeof result.error, 'string', 'the underlying error text is reported')
    assert.deepEqual(readdirSync(join(cwd, 'dispatch')).filter(name => name.includes('.tmp-')), [],
      'the temp file is removed after a failed rename')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: the /dispatch command writes all four modes and reports the relative path', () => {
  // §5：四档各写一次并返回 success 文本；大小写与空白由 handler 归一化。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-command-write-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, quiet)

    for (const mode of PROJECT_MODES) {
      const cwd = join(dir, mode)
      mkdirSync(cwd, { recursive: true })
      const agent = h.main(`agent-${mode}`, [], {}, `session-${mode}`, cwd)
      const result = runCommand(h, `  ${mode.toUpperCase()}  `, agent)
      assert.deepEqual(result, { kind: 'success', text: `已切换为 ${mode}（dispatch/protocol.json）` }, mode)
      assert.equal(readFileSync(join(cwd, 'dispatch', 'protocol.json'), 'utf8'), `{"mode":"${mode}"}\n`, mode)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: the /dispatch command queries the current mode with no argument', () => {
  // §5：无参查询；`session.header.cwd` 是唯一工作目录来源。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-command-query-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, quiet)

    const bare = join(dir, 'bare')
    mkdirSync(bare, { recursive: true })
    const bareAgent = h.main('agent-bare', [], {}, 'session-bare', bare)
    assert.deepEqual(runCommand(h, '', bareAgent), { kind: 'success', text: '当前项目档位：auto' },
      'no marker file means auto (0.16.0)')
    assert.deepEqual(runCommand(h, undefined, bareAgent), { kind: 'success', text: '当前项目档位：auto' })

    const off = join(dir, 'off')
    mkdirSync(off, { recursive: true })
    writeProjectMarker(off, '{"mode":"off"}')
    assert.deepEqual(runCommand(h, '   ', h.main('agent-off', [], {}, 'session-off', off)),
      { kind: 'success', text: '当前项目档位：off' })

    const header = join(dir, 'header')
    mkdirSync(header, { recursive: true })
    writeProjectMarker(header, '{"mode":"shadow"}')
    assert.deepEqual(runCommand(h, '', { session: { header: { cwd: header } } }),
      { kind: 'success', text: '当前项目档位：shadow' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: the /dispatch command rejects an unknown argument and a missing cwd', () => {
  // §5：非法参数、cwd 缺失都是 error，且都不写文件。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-command-errors-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, quiet)
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    const agent = h.main('agent-errors', [], {}, 'session-errors', cwd)

    assert.deepEqual(runCommand(h, 'loud', agent),
      { kind: 'error', text: '用法：/dispatch [off|auto|shadow|full|init]（无参=查询）' })
    assert.equal(existsSync(join(cwd, 'dispatch')), false, 'an unknown argument writes nothing')

    assert.deepEqual(runCommand(h, 'off', { session: {} }),
      { kind: 'error', text: '无法确定会话工作目录' })
    assert.deepEqual(runCommand(h, 'off', undefined),
      { kind: 'error', text: '无法确定会话工作目录' }, 'a handler without an agent cannot resolve a cwd')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: a non-string rawInput is a usage error, not a no-arg query', () => {
  // §5：只有 undefined（宿主没给参）与字符串是参数形态。数组/对象/数字若被当成
  // 「无参查询」，一次畸形调用会静默显示档位而不是报用法。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-command-raw-input-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, quiet)
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    const agent = h.main('agent-raw-input', [], {}, 'session-raw-input', cwd)

    for (const rawInput of [[], ['off'], {}, { mode: 'off' }, 42, null]) {
      assert.deepEqual(runCommand(h, rawInput, agent),
        { kind: 'error', text: '用法：/dispatch [off|auto|shadow|full|init]（无参=查询）' }, `rawInput=${JSON.stringify(rawInput)}`)
    }
    assert.equal(existsSync(join(cwd, 'dispatch')), false, 'a non-string argument writes nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: a failed command write surfaces 保存失败 with the reason', () => {
  // §3.1 第 4-5 步的失败面：命令层把 writeProjectMode 的 reason 原样带出。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-command-write-failed-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, quiet)
    const cwd = join(dir, 'project')
    mkdirSync(join(cwd, 'dispatch', 'protocol.json'), { recursive: true })

    const result = runCommand(h, 'off', h.main('agent-write-failed', [], {}, 'session-write-failed', cwd))

    assert.equal(result.kind, 'error')
    assert.match(result.text, /^保存失败：write-failed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: apply survives a host without the commands service', () => {
  // §5：`commands` 服务缺失（ctx 无 `inject` 或 `inject` 不回调）时 `apply` 不抛，
  // 其余机制照常注册。
  const noInject = harness({ inject: false })
  assert.doesNotThrow(() => plugin.apply(noInject.ctx, quiet))
  assert.equal(noInject.commands.length, 0)
  assert.equal(noInject.sections.length, 1, 'the prompt section still registers')

  const noCallback = harness({ injectCallsBack: false })
  assert.doesNotThrow(() => plugin.apply(noCallback.ctx, quiet))
  assert.equal(noCallback.commands.length, 0)
  assert.equal(noCallback.guards.length, 1, 'the write guard still registers')
})

test('0.14.0: with projectSwitch.enabled false the command still writes and warns', () => {
  // §3.1 第 5 步：开关关闭时文件照写，文本追加「当前不生效」。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-command-switch-off-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, { log: false, projectSwitch: { enabled: false } })
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    const agent = h.main('agent-switch-off', [], {}, 'session-switch-off', cwd)

    const result = runCommand(h, 'off', agent)

    assert.equal(result.kind, 'success')
    assert.equal(result.text, '已切换为 off（dispatch/protocol.json）；注意：项目开关已关闭，本文件当前不生效')
    assert.equal(readFileSync(join(cwd, 'dispatch', 'protocol.json'), 'utf8'), '{"mode":"off"}\n',
      'the file is the single truth even when the switch is disabled')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: the /dispatch handler turns any exception into an error result', () => {
  // §3.1：handler 内的异常不得让命令执行抛错。
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const exploded = {
    get session() {
      throw new Error('boom')
    },
  }
  const result = runCommand(h, 'off', exploded)

  assert.equal(result.kind, 'error')
  assert.match(result.text, /保存失败/)
})

test('0.14.0: client.js modeOfText matches the host reader case by case', () => {
  // §3.2：控件自带一份解析器，必须与宿主 `readProjectMode` 逐例同口径——两处
  // 漂移会让控件显示的档位与真正生效的档位不同，而 docs-check 判不出来。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-client-parity-'))
  const previousWindow = globalThis.window
  let captured
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    // `client.js` 是手写的惰性 CJS 注册脚本：顶层只碰 `window`，`document` 与
    // `react` 都在 factory 内或 `typeof` 守卫之后，所以 `new Function` 足够。
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()

    assert.equal(captured?.id, 'dispatch-protocol', 'the bundle registers under the npm package name')
    const react = { createElement: () => null }
    const exports = captured.factory((id) => {
      if (id === 'react') return react
      throw new Error(`client.js required an unexpected module: ${id}`)
    })
    const { modeOfText, MARKER_PATH } = exports.pure

    // 已知限制（README「已知坑」）：控件固定读默认路径，丢弃 projectSwitch.path。
    assert.equal(MARKER_PATH, DEFAULT_PROJECT_SWITCH.path, 'the dock reads the default marker path only')

    const config = resolveConfig({}).projectSwitch
    const cases = [
      ['missing', undefined],
      ['bad-json', '{oops'],
      ['array', '[]'],
      ['null', 'null'],
      ['empty-object', '{}'],
      ['enabled-false', '{"enabled":false}'],
      ['mode-off', '{"mode":"off"}'],
      ['mode-shadow', '{"mode":"shadow"}'],
      ['enabled-true-full', '{"enabled":true,"mode":"full"}'],
      ['unknown-mode', '{"mode":"loud"}'],
    ]
    for (const [name, body] of cases) {
      const cwd = join(dir, name)
      mkdirSync(cwd, { recursive: true })
      if (body !== undefined) writeProjectMarker(cwd, body)
      assert.equal(modeOfText(body), readProjectMode(cwd, config),
        `client.js modeOfText and readProjectMode disagree on ${name}`)
    }
  } finally {
    // 桩只活在这个用例里：其它用例依赖真实的宿主环境。
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.14.0: client.js declares the Remote namespace and both faces in inject', () => {
  // 线上缺陷回归：`remote.commands` / `remote.workspaceFiles` 是 Remote 下的独立
  // 子服务，只写 `remote` 不够——点按钮时读 `ctx.remote.commands` 会抛
  // `cannot get property "remote.commands" without inject`，写路径把异常冒成
  // 「切换失败」。读路径的异常被吞成「未知」，所以离线能抓住清单漂移的只有这条
  // 断言（被删掉的 `ctx.get(name)` 探测在运行期反而不报错，抓不住）。
  const previousWindow = globalThis.window
  let captured
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()
    const exports = captured.factory((id) => {
      if (id === 'react') return { createElement: () => null }
      throw new Error(`client.js required an unexpected module: ${id}`)
    })

    assert.ok(Array.isArray(exports.inject), 'client.js exports an inject list')
    for (const name of ['slots', 'locale', 'remote', 'remote.commands', 'remote.workspaceFiles']) {
      assert.ok(exports.inject.includes(name), `client.js must declare the "${name}" injection`)
    }
  } finally {
    // 桩只活在这个用例里：其它用例依赖真实的宿主环境。
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('0.15.1: the dock registers on conversation.input.dock (blank Sessions render it)', () => {
  // 线上缺陷回归：dock 原先挂在 `conversation.composer.dock`，宿主只在
  // `variant === 'composer'` 时渲染该槽（InputBar.tsx:596-599），而「新建会话」
  // 落到的空白会话是 hero 态（ConversationMainPanel.tsx:32-35），整行控件因此
  // 不出现，发出首条消息后才出现。`conversation.input.dock` 只要 session 与
  // inputState 就绪就渲染（ConversationContent.tsx:86-87、:169）。本用例把
  // 「落在哪个槽」钉死在测试里，防止再迁回 composer.dock。
  const previousWindow = globalThis.window
  let captured
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()
    const exports = captured.factory((id) => {
      if (id === 'react') return { createElement: () => null }
      throw new Error(`client.js required an unexpected module: ${id}`)
    })

    const injected = []
    const registered = []
    const ctx = {
      slots: {
        inject(name, callback) {
          injected.push(name)
          callback()
          return () => {}
        },
        register(definition, component) {
          registered.push({ definition, component })
          return () => {}
        },
      },
      locale: { register() { return () => {} } },
      remote: { workspaceFiles: { read() {} }, commands: { execute() {} } },
      effect(fn) { fn(); return () => {} },
      on() { return () => {} },
    }
    exports.apply(ctx)

    // 落点只能是 input.dock：一旦回到 composer.dock，「新建的空白会话」就又整行
    // 不渲染（hero 态不满足 composer 的 variant 条件）。deepEqual 顺带断言没有
    // 多注册第二个槽。
    assert.deepEqual(injected, ['conversation.input.dock'],
      'the dock injects exactly one slot: conversation.input.dock (never composer.dock)')

    assert.equal(registered.length, 1, 'the dock registers exactly one component')
    const { definition, component } = registered[0]
    // 注册定义三件套：名字、稳定 id（宿主靠它去重与卸载）、order 10（宿主 Todo
    // 是 0、队列是 20，本控件夹在两者中间）。
    assert.equal(definition.name, 'conversation.input.dock')
    assert.equal(definition.id, 'dispatch-protocol.dock')
    assert.equal(definition.order, 10)
    // locale 必须是本 bundle 的字典命名空间，否则 dock 文案回落成键名。
    assert.equal(definition.locale, exports.NS)
    assert.equal(definition.locale, 'dispatchProtocol')

    // session 作用域的 `inject` 由宿主以 SessionId 调用，返回值即组件 props；
    // 这条保证 props 里的 sessionId 与宿主 session 作用域同一条来路（读/写/刷新
    // 都拿它当键），不是靠 owner props 另取一份。
    assert.equal(typeof definition.inject, 'function', 'the slot definition exposes an inject callback')
    const props = definition.inject('sess-1')
    assert.equal(props.sessionId, 'sess-1')
    assert.equal(typeof props.readMode, 'function', 'readMode is passed to the component')
    assert.equal(typeof props.switchMode, 'function', 'switchMode is passed to the component')
    assert.equal(typeof props.subscribe, 'function', 'subscribe is passed to the component')
    assert.equal(typeof component, 'function', 'the registered component is the dock')
  } finally {
    // 桩只活在这个用例里：其它用例依赖真实的宿主环境。
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('0.17.1: the dock row mirrors the composer card width in every layout variant', () => {
  // 线上缺陷回归：`conversation.input.dock` 的 outlet 是 `display:contents`
  // （dsh-client-ui-renderer 的 ANCHOR_STYLE），控件直接成为宿主 `.composerStack`
  // 的 flex 子项；而这个栈占满整条会话列（输入框卡片只是其中一行）。宿主只给
  // 卡片自己 `max-width:var(--dsh-composer-card-max-width)` + 居中，控件不自己
  // 带上同样的宽度约束，整行就贴在会话列最左边（距离卡片上百像素），看起来
  // 「没有和输入框对齐」。官方 QueueDock / TodoPanel 都各自带这段 CSS。
  //
  // 修复不是一行 calc，而是照抄宿主的两级几何：`.ddp-frame` ≈ `.GRgSLq_root`
  // （侧留白 + 居中），`.ddp-dock` ≈ `.GRgSLq_card`（100% + 卡片宽度上限）。
  // 因为嵌入形态（右侧栏子代理会话）里 `--dsh-composer-card-max-width` 本身是
  // 百分比，单行 calc 会按「用的元素」解析、每边差 8px；镜像两级容器后两边解析
  // 基准一致，窗口任意宽度都对得上。
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  let captured
  const styles = []
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    globalThis.document = {
      querySelector: () => null,
      createElement: () => {
        const tag = { dataset: {}, textContent: '' }
        styles.push(tag)
        return tag
      },
      head: { appendChild() {} },
    }
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()
    const react = {
      createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
      useState: (initial) => [initial, () => {}],
      useEffect: () => {},
      useRef: (initial) => ({ current: initial }),
    }
    const exports = captured.factory((id) => {
      if (id === 'react') return react
      throw new Error(`client.js required an unexpected module: ${id}`)
    })

    const plain = styles.map((tag) => tag.textContent).join('\n')
    const frame = /\.ddp-frame\{([^}]*)\}/.exec(plain)?.[1]
    const dock = /\.ddp-dock\{([^}]*)\}/.exec(plain)?.[1]
    assert.ok(frame !== undefined, 'the dock ships a .ddp-frame rule (mirrors the composer root)')
    assert.ok(dock !== undefined, 'the dock ships a .ddp-dock rule (mirrors the composer card)')
    // 与宿主 `.GRgSLq_root` 同款：侧留白 + 列向居中，卡片宽度百分比才有同一基准。
    assert.match(frame, /padding:0 var\(--dsh-composer-side-clearance/,
      'the frame uses the same side clearance as the composer root')
    assert.match(frame, /align-items:center/, 'the frame centers the card-width row')
    // 与宿主 `.GRgSLq_card` 同款：先 100%（含窄屏），再由卡片上限收窄。
    assert.match(dock, /width:100%/, 'the row takes the whole available width first')
    assert.match(dock, /max-width:var\(--dsh-composer-card-max-width/,
      'then caps itself to the host composer card width')
    assert.match(dock, /box-sizing:border-box/, 'padding must not widen the capped row')

    // 结构契约：宽度 CSS 只有在 frame 包住 dock 时才有意义；少一层 wrapper 就退回
    // 贴左（0.17.0 的缺陷）。这里用桩 React 渲染一次组件，检查元素树。
    let component
    const fakeCtx = {
      slots: {
        inject(name, callback) { callback(); return () => {} },
        register(definition, render) { component = render; return () => {} },
      },
      locale: { register() { return () => {} } },
      remote: { workspaceFiles: { read() {} }, commands: { execute() {} } },
      effect(fn) { fn(); return () => {} },
      on() { return () => {} },
    }
    exports.apply(fakeCtx)
    const tree = component({
      t: (key) => key,
      sessionId: 'sess-1',
      readMode: () => Promise.resolve({ mode: 'auto' }),
      switchMode: () => Promise.resolve({ ok: true }),
      subscribe: () => undefined,
    })
    assert.equal(tree?.type, 'div')
    assert.equal(tree?.props?.className, 'ddp-frame', 'the component root is the frame')
    const inner = tree?.props?.children?.[0]
    assert.equal(inner?.props?.className, 'ddp-dock', 'the card-width row lives inside the frame')
  } finally {
    // 桩只活在这个用例里：其它用例依赖真实的宿主环境。
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

// ---------------------------------------------------------------------------
// 0.18.0 — 控件未激活态与激活按钮（spec
// `2026-11-18-dispatch-dock-activation-design.md` §3/§5）。

/**
 * Minimal hooks runtime: the dock is a plain function component, so
 * useState/useRef/useEffect is all a stub needs to mount, re-render and click.
 * @returns `{ api, render(component, props) }`; `render` returns the tree and the
 *   effects collected on that render (run them only for the first render).
 */
function hookReact() {
  const states = []
  const refs = []
  let stateIndex = 0
  let refIndex = 0
  let effects = []
  const api = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    useState: (initial) => {
      const index = stateIndex++
      if (states[index] === undefined) states[index] = { value: initial }
      return [states[index].value, (next) => { states[index].value = next }]
    },
    useRef: (initial) => {
      const index = refIndex++
      if (refs[index] === undefined) refs[index] = { current: initial }
      return refs[index]
    },
    useEffect: (fn) => { effects.push(fn) },
  }
  return {
    api,
    render(component, props) {
      stateIndex = 0
      refIndex = 0
      effects = []
      const tree = component(props)
      const mount = effects
      effects = []
      return { tree, mount }
    },
  }
}

/** Dictionary lookup with `{name}` interpolation, mirroring the host `t`. */
function translate(dict) {
  return (key, params) => {
    let text = typeof dict[key] === 'string' ? dict[key] : key
    for (const [name, value] of Object.entries(params ?? {})) text = text.split('{' + name + '}').join(value)
    return text
  }
}

/** Every element in a rendered tree, including ones nested inside arrays. */
function elementsOf(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const child of node) elementsOf(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  for (const child of node.props?.children ?? []) elementsOf(child, out)
  return out
}

/** Every text node of a rendered tree, in render order. */
function textsOf(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) textsOf(child, out)
    return out
  }
  for (const child of node.props?.children ?? []) textsOf(child, out)
  return out
}

/** Flush the pending promise chain of one dock interaction. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

test('0.18.0: dockStateOf maps one read outcome to initialized / mode / unknown', () => {
  // §3.1：未初始化只在 `workspace-file/not-found` 时成立；坏文件仍是已初始化
  // （宿主按 auto 兜底），其它读失败保持 0.14 的「未知」。
  const previousWindow = globalThis.window
  let captured
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()
    const exports = captured.factory((id) => {
      if (id === 'react') return { createElement: () => null }
      throw new Error(`client.js required an unexpected module: ${id}`)
    })
    const state = exports.pure.dockStateOf

    assert.deepEqual(state({ ok: true, value: { text: '{"mode":"shadow"}\n' } }),
      { initialized: true, mode: 'shadow' })
    assert.deepEqual(state({ ok: true, value: { text: '{"enabled":true}' } }),
      { initialized: true, mode: 'full' })
    assert.deepEqual(state({ ok: true, value: { text: '{oops' } }),
      { initialized: true, mode: 'auto' },
      'a bad marker is still initialized; the mode falls back to auto like lib/project.mjs')
    assert.deepEqual(state({ ok: false, error: { code: 'workspace-file/not-found' } }),
      { initialized: false, mode: undefined },
      'no marker means the project was never initialized')
    assert.deepEqual(state({ ok: false, error: { code: 'workspace-file/too-large', message: 'nope' } }),
      { initialized: undefined, mode: undefined, detail: 'workspace-file/too-large: nope' })
    assert.deepEqual(state(null), { initialized: undefined, mode: undefined, detail: 'unknown' },
      'an unreadable outcome keeps the 0.14 unknown state, never 未激活')

    const zh = JSON.parse(readFileSync(new URL('./locale/zh.json', import.meta.url), 'utf8'))
    const en = JSON.parse(readFileSync(new URL('./locale/en.json', import.meta.url), 'utf8'))
    for (const key of ['inactive', 'activate', 'activateHint', 'activateFailed']) {
      assert.equal(exports.dictionaries.zh[key], zh.ui[key], `zh dictionary mirrors locale/zh.json (${key})`)
      assert.equal(exports.dictionaries.en[key], en.ui[key], `en dictionary mirrors locale/en.json (${key})`)
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('0.18.0: an uninitialized project renders 未激活 + 激活 and no mode chips', async () => {
  // §3.2：标签保留（说明插件开启），但没有档位值、没有四档按钮；点激活走注入
  // 的 activate 服务（session 作用域传当前 SessionId）。
  const previousWindow = globalThis.window
  let captured
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()
    const runtime = hookReact()
    const exports = captured.factory((id) => {
      if (id === 'react') return runtime.api
      throw new Error(`client.js required an unexpected module: ${id}`)
    })

    let component
    exports.apply({
      slots: {
        inject(name, callback) { callback(); return () => {} },
        register(definition, render) { component = render; return () => {} },
      },
      locale: { register() { return () => {} } },
      remote: { workspaceFiles: { read() {} }, commands: { execute() {} } },
      effect(fn) { fn(); return () => {} },
      on() { return () => {} },
    })

    const activated = []
    const props = {
      t: translate(exports.dictionaries.zh),
      sessionId: 'sess-1',
      readMode: () => Promise.resolve({ initialized: false, mode: undefined }),
      switchMode: () => Promise.resolve({ ok: false }),
      activate: (sessionId) => { activated.push(sessionId); return Promise.resolve({ ok: true }) },
      subscribe: () => undefined,
    }

    const first = runtime.render(component, props)
    for (const effect of first.mount) effect()
    await flush()
    const { tree } = runtime.render(component, props)

    assert.deepEqual(textsOf(tree), ['派发纪律', '未激活', '激活'],
      'the row keeps the plugin label and offers activation')
    const elements = elementsOf(tree)
    assert.equal(elements.some((node) => typeof node.props?.className === 'string'
      && node.props.className.includes('ddp-mode')), false,
    'no mode chip is rendered before the project is initialized')
    const buttons = elements.filter((node) => node.type === 'button')
    assert.equal(buttons.length, 1, 'activation is the only action in the uninitialized state')
    assert.equal(buttons[0].props.className, 'ddp-activate')

    buttons[0].props.onClick()
    await flush()
    assert.deepEqual(activated, ['sess-1'], 'activation goes through the injected activate service')
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('0.18.0: apply passes activate and runs /dispatch init through the command surface', async () => {
  // §3.3：激活与切档共用同一条宿主命令 admission 路径，只是一个拼 init、一个
  // 拼 mode；两个服务都在 slot props 上，客户端不直接写文件。
  const previousWindow = globalThis.window
  let captured
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()
    const exports = captured.factory((id) => {
      if (id === 'react') return { createElement: () => null }
      throw new Error(`client.js required an unexpected module: ${id}`)
    })

    const calls = []
    let registered
    exports.apply({
      slots: {
        inject(name, callback) { callback(); return () => {} },
        register(definition, render) { registered = { definition, render }; return () => {} },
      },
      locale: { register() { return () => {} } },
      remote: {
        workspaceFiles: { read() {} },
        commands: {
          execute(sessionId, line, attachments) {
            calls.push({ sessionId, line, attachments })
            return Promise.resolve({ ok: true, value: { result: { kind: 'success', text: 'ok' } } })
          },
        },
      },
      effect(fn) { fn(); return () => {} },
      on() { return () => {} },
    })

    const props = registered.definition.inject('sess-1')
    assert.equal(typeof props.activate, 'function', 'the slot props carry the activation service')
    assert.deepEqual(await props.activate('sess-1'), { ok: true })
    assert.deepEqual(await props.switchMode('sess-1', 'shadow'), { ok: true })
    assert.deepEqual(calls, [
      { sessionId: 'sess-1', line: '/dispatch init', attachments: [] },
      { sessionId: 'sess-1', line: '/dispatch shadow', attachments: [] },
    ])
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('0.18.0: activation failure reports the Host text unless a concurrent init won', async () => {
  // §3.3：失败先把状态重读一次——宿主「已存在…未覆盖」在并发场景下其实是
  // 成功；只有重读仍为未初始化时才把宿主文案显示在行内。
  const previousWindow = globalThis.window
  let captured
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()
    const failure = '已存在 dispatch/protocol.json，未覆盖；先查看或删除该文件后再 /dispatch init'
    const mount = async (runtime, component, props) => {
      const first = runtime.render(component, props)
      for (const effect of first.mount) effect()
      await flush()
      return props
    }
    const clickActivate = async (runtime, component, props) => {
      const tree = runtime.render(component, props).tree
      const button = elementsOf(tree).find((node) => node.props?.className === 'ddp-activate')
      assert.ok(button, 'the inactive row offers activation')
      button.props.onClick()
      await flush()
      return runtime.render(component, props).tree
    }

    // (a) still uninitialized after the failed command: show the Host text inline.
    const runtimeA = hookReact()
    const exportsA = captured.factory((id) => {
      if (id === 'react') return runtimeA.api
      throw new Error(`client.js required an unexpected module: ${id}`)
    })
    let componentA
    exportsA.apply({
      slots: {
        inject(name, callback) { callback(); return () => {} },
        register(definition, render) { componentA = render; return () => {} },
      },
      locale: { register() { return () => {} } },
      remote: { workspaceFiles: { read() {} }, commands: { execute() {} } },
      effect(fn) { fn(); return () => {} },
      on() { return () => {} },
    })
    const failing = await mount(runtimeA, componentA, {
      t: translate(exportsA.dictionaries.zh),
      sessionId: 'sess-1',
      readMode: () => Promise.resolve({ initialized: false, mode: undefined }),
      switchMode: () => Promise.resolve({ ok: true }),
      activate: () => Promise.resolve({ ok: false, reason: 'handler', detail: failure }),
      subscribe: () => undefined,
    })
    const treeA = await clickActivate(runtimeA, componentA, failing)
    assert.ok(textsOf(treeA).includes(`激活失败：${failure}`),
      'the Host error text is surfaced when the project is still uninitialized')
    assert.equal(textsOf(treeA).filter((text) => text === '激活失败：' + failure).length, 1,
      'one activation failure produces one notice')

    // (b) another Session won the race: the Host refuses to overwrite, and the
    // re-read proves initialized — render the four-mode control, no error.
    const runtimeB = hookReact()
    const exportsB = captured.factory((id) => {
      if (id === 'react') return runtimeB.api
      throw new Error(`client.js required an unexpected module: ${id}`)
    })
    let componentB
    exportsB.apply({
      slots: {
        inject(name, callback) { callback(); return () => {} },
        register(definition, render) { componentB = render; return () => {} },
      },
      locale: { register() { return () => {} } },
      remote: { workspaceFiles: { read() {} }, commands: { execute() {} } },
      effect(fn) { fn(); return () => {} },
      on() { return () => {} },
    })
    let reads = 0
    const racing = await mount(runtimeB, componentB, {
      t: translate(exportsB.dictionaries.zh),
      sessionId: 'sess-2',
      readMode: () => {
        reads += 1
        return Promise.resolve(reads === 1
          ? { initialized: false, mode: undefined }
          : { initialized: true, mode: 'full' })
      },
      switchMode: () => Promise.resolve({ ok: true }),
      activate: () => Promise.resolve({ ok: false, reason: 'handler', detail: failure }),
      subscribe: () => undefined,
    })
    const treeB = await clickActivate(runtimeB, componentB, racing)
    assert.equal(textsOf(treeB).includes(`激活失败：${failure}`), false,
      'a concurrent init is success, not an activation failure')
    assert.equal(textsOf(treeB)[1], 'full', 'the value shows the mode the concurrent init wrote')
    assert.ok(elementsOf(treeB).some((node) => node.props?.className === 'ddp-modes'),
      'the row switches to the four-mode control')
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

// ---------------------------------------------------------------------------
// 0.15.0 项目策略文件：`readProjectPolicy`（spec `2026-11-17-project-policy-
// design.md` §2.1/§2.2）+ `business` 规则预设（§2.4）。用例全部只碰临时目录。

test('0.15.0: readProjectPolicy returns only the fields the file validly carries', () => {
  // §2.1/§2.2 / §5-A：缺省字段不出现（由调用方回落 config），坏的整个文件只回 mode。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-'))
  try {
    const config = resolveConfig({}).projectSwitch
    const project = (name, body) => {
      const cwd = join(dir, name)
      mkdirSync(cwd, { recursive: true })
      if (body !== undefined) writeProjectMarker(cwd, body)
      return cwd
    }

    assert.deepEqual(readProjectPolicy(project('missing'), config), { mode: 'auto' },
      'no marker file → auto, no policy fields (0.16.0)')
    assert.deepEqual(readProjectPolicy(project('empty-file', ''), config), { mode: 'auto' })
    assert.deepEqual(readProjectPolicy(project('bad-json', '{oops'), config), { mode: 'auto' })
    assert.deepEqual(readProjectPolicy(project('array', '[]'), config), { mode: 'auto' })
    assert.deepEqual(readProjectPolicy(project('null', 'null'), config), { mode: 'auto' })

    // mode / enabled 的 0.13 判定顺序不变；没有 mode 的普通策略文件默认 auto。
    assert.deepEqual(readProjectPolicy(project('mode-shadow', '{"mode":"shadow"}'), config), { mode: 'shadow' })
    assert.deepEqual(readProjectPolicy(project('enabled-false', '{"enabled":false}'), config), { mode: 'off' })
    assert.deepEqual(readProjectPolicy(project('enabled-true', '{"enabled":true}'), config), { mode: 'full' })
    assert.deepEqual(readProjectPolicy(project('unknown-mode', '{"mode":"loud"}'), config), { mode: 'auto' })
    assert.deepEqual(readProjectPolicy(project('mode-off-rules', '{"mode":"off","rules":"business"}'), config),
      { mode: 'off', rules: 'business' },
      'mode and rules are independent fields')

    // 全部字段有效时逐字段投影，数组形状与文件一致；0.17.0 删除的闸门字段
    // （controlPlanePatterns / verify / contract / docs）出现在文件里也只是忽略。
    const full = {
      mode: 'shadow',
      enabled: true,
      rules: 'business',
      allowlist: ['dispatch/', 'docs/design/'],
      controlPlanePatterns: ['dispatch/', 'docs/design/'],
      verify: { commands: ['pnpm -w test', 'pnpm -w typecheck'] },
      contract: { patterns: ['src/types/', 'prisma/schema.prisma'] },
      docs: { patterns: ['.md', 'docs/'] },
    }
    assert.deepEqual(readProjectPolicy(project('full', JSON.stringify(full)), config), {
      mode: 'shadow',
      rules: 'business',
      allowlist: ['dispatch/', 'docs/design/'],
    }, '0.17.0: only mode/rules/allowlist are read; gate-only fields are ignored')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.15.0: an invalid policy field falls back alone, keeping the other fields and the mode', () => {
  // §2.1：字段级 fail-open——某字段类型/内容非法 → 该字段不出现，其它字段与 mode 不受影响。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-fields-'))
  try {
    const config = resolveConfig({}).projectSwitch
    const project = (name, body) => {
      const cwd = join(dir, name)
      mkdirSync(cwd, { recursive: true })
      writeProjectMarker(cwd, body)
      return cwd
    }
    // 0.17.0：策略只剩 mode / rules / allowlist；闸门字段无论写什么都读不到。
    const base = {
      mode: 'shadow',
      rules: 'business',
      allowlist: ['dispatch/'],
    }
    const expected = {
      mode: 'shadow',
      rules: 'business',
      allowlist: ['dispatch/'],
    }
    const without = (...dropped) => {
      const policy = structuredClone(expected)
      for (const field of dropped) delete policy[field]
      return policy
    }
    const policyOf = (name, patch) => readProjectPolicy(
      project(name, JSON.stringify({ ...base, ...patch })), config)

    assert.deepEqual(policyOf('rules-unknown', { rules: 'x' }), without('rules'))
    assert.deepEqual(policyOf('rules-number', { rules: 1 }), without('rules'))
    assert.deepEqual(policyOf('allowlist-empty', { allowlist: [] }), without('allowlist'))
    assert.deepEqual(policyOf('allowlist-string', { allowlist: 'a' }), without('allowlist'))
    assert.deepEqual(policyOf('allowlist-number-item', { allowlist: ['a', 2] }), without('allowlist'))
    assert.deepEqual(policyOf('allowlist-empty-item', { allowlist: ['a', ''] }), without('allowlist'))
    // 0.17.0 回归：旧闸门字段即使写得完整也不改变返回对象。
    assert.deepEqual(policyOf('legacy-gates', {
      controlPlanePatterns: ['src/notes/'],
      verify: { commands: ['pnpm test'] },
      contract: { patterns: ['src/types/'] },
      docs: { patterns: ['.md'] },
    }), expected, '0.17.0: gate-only fields are ignored, not projected')

    // 缓存里只有解析结果，返回的数组不与缓存共享：改返回值不影响下一次读取。
    const isolation = project('isolation', JSON.stringify(base))
    readProjectPolicy(isolation, config).allowlist.push('src/')
    assert.deepEqual(readProjectPolicy(isolation, config).allowlist, ['dispatch/'],
      'the memoized document is never handed out as a mutable policy object')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.15.0: readProjectMode is exactly readProjectPolicy(...).mode and never throws', () => {
  // §2.2：`readProjectMode` 保留为薄封装，0.13 调用面与可观察行为逐例不变。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-mode-parity-'))
  try {
    const config = resolveConfig({}).projectSwitch
    const project = (name, body) => {
      const cwd = join(dir, name)
      mkdirSync(cwd, { recursive: true })
      if (body !== undefined) writeProjectMarker(cwd, body)
      return cwd
    }
    const cases = [
      ['missing', undefined],
      ['bad-json', '{oops'],
      ['array', '[]'],
      ['null', 'null'],
      ['empty-object', '{}'],
      ['enabled-false', '{"enabled":false}'],
      ['enabled-true-mode-shadow', '{"enabled":true,"mode":"shadow"}'],
      ['mode-off', '{"mode":"off"}'],
      ['mode-full', '{"mode":"full"}'],
      ['unknown-mode', '{"mode":"loud"}'],
      ['policy-fields', '{"mode":"shadow","rules":"business","allowlist":["dispatch/"]}'],
      ['bad-policy-fields', '{"mode":"off","rules":"x","allowlist":[],"verify":{"commands":[]}}'],
    ]
    for (const [name, body] of cases) {
      const cwd = project(name, body)
      assert.equal(readProjectMode(cwd, config), readProjectPolicy(cwd, config).mode,
        `readProjectMode and readProjectPolicy disagree on ${name}`)
    }

    // fail-open 的全部入口形态：缺 cwd、空 cwd、开关关闭、路径逃逸。
    assert.deepEqual(readProjectPolicy(undefined, config), { mode: 'full' })
    assert.deepEqual(readProjectPolicy('', config), { mode: 'full' })
    assert.deepEqual(readProjectPolicy('   ', config), { mode: 'full' })
    assert.deepEqual(readProjectPolicy(project('switch-disabled', '{"rules":"business"}'),
      { enabled: false, path: 'dispatch/protocol.json' }), { mode: 'full' },
    'projectSwitch.enabled === false wins over any policy content')
    assert.deepEqual(readProjectPolicy(project('escaping-path', '{"rules":"business"}'),
      { enabled: true, path: '../outside.json' }), { mode: 'full' },
    'a path escaping the cwd is not a marker file')
    assert.deepEqual(readProjectPolicy(project('custom-path', '{"mode":"full"}'),
      { enabled: true, path: 'dispatch/custom.json' }), { mode: 'auto' },
    'the default marker path is only read when projectSwitch.path says so; the missing custom file is auto')
    assert.deepEqual(readProjectMode(undefined), 'full', 'no projectSwitch at all still fails open')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.15.0: the business preset is six non-empty rules and one short footer', (t) => {
  // §2.4/§5-A：条款数与长度是可断言的契约，实际值进失败信息（也进诊断行）。
  const total = BUSINESS_RULES.reduce((sum, rule) => sum + rule.length, 0)
  t.diagnostic(`BUSINESS_RULES ${BUSINESS_RULES.length} 条 / ${total} 字符；BUSINESS_FOOTER ${BUSINESS_FOOTER.length} 字符`)
  assert.equal(BUSINESS_RULES.length, 6, 'the preset keeps six skeleton rules')
  BUSINESS_RULES.forEach((rule, index) => {
    assert.equal(typeof rule, 'string', `rule ${index + 1} must be a string`)
    assert.ok(rule.trim() !== '', `rule ${index + 1} must be non-empty`)
  })
  // 0.15.0 冻结时六条约 900 字符；0.21.0 起实测 1117，0.26.0 在规则 5 增补
  // 「提交前不得清理 dispatch/」约 150 字符。0.33.0 在规则 1/2/4 追加根上下文
  // 与回执预算约 394 字符，实测 1962；上界随这次有意的行为变更调到 2300，任何
  // 正文漂移仍会在这里报出实际值。
  assert.ok(total >= 900 && total <= 2300,
    `BUSINESS_RULES is ${total} characters (expected 900-2300)`)
  assert.ok(BUSINESS_RULES.every(rule => !/^\d+\.\s/.test(rule)),
    'numbering is the renderer\'s job, so the preset stores bare rules')
  assert.equal(typeof BUSINESS_FOOTER, 'string')
  assert.ok(BUSINESS_FOOTER.trim() !== '', 'BUSINESS_FOOTER must be non-empty')
  assert.ok(BUSINESS_FOOTER.length < 400,
    `BUSINESS_FOOTER is ${BUSINESS_FOOTER.length} characters (expected < 400)`)

  // 预设必须删掉本仓库专属细节，否则 business 项目会去跑不存在的脚本。
  const joined = [...BUSINESS_RULES, BUSINESS_FOOTER].join('\n')
  assert.ok(!joined.includes('docs-check'), 'the business preset names no repo-specific script')
  assert.ok(!joined.includes('superpowers/specs'), 'the business preset names no repo-specific spec path')
  assert.ok(!joined.includes('断言表'), 'the business preset carries no assertion-table clause')
})

test('0.26.0: rule 5 protects the project activation file from cleanup', () => {
  // 事故样本 session-2fe9ecd2：full/business 档的主控在提交前执行
  // `Remove-Item -Recurse -Force dispatch`，把 dispatch/protocol.json 一起删了，
  // 项目降回 auto、控件显示未激活。规则 5 必须把「未跟踪/被忽略」和「要删」分开。
  for (const [name, rules] of [['default', DEFAULT_RULES], ['business', BUSINESS_RULES]]) {
    const rule = rules[4]
    assert.match(rule, /提交前不得清理 `dispatch\/`/, `${name} rule 5 names the cleanup trap`)
    assert.match(rule, /dispatch\/protocol\.json` 是项目激活\/策略文件/, `${name} rule 5 names the marker`)
    assert.match(rule, /git clean -fdx/, `${name} rule 5 forbids git clean -fdx`)
    assert.match(rule, /逐文件删除并保留 `protocol\.json`/, `${name} rule 5 gives the safe cleanup path`)
  }
})

test('0.15.0: resolveRulesPreset is pure and picks the preset by name', () => {
  const config = resolveConfig({})
  const plugin = resolveRulesPreset('plugin', config)
  assert.equal(plugin.rules, config.rules, 'plugin keeps the configured rules object')
  assert.equal(plugin.footer, config.footer)
  assert.equal(resolveRulesPreset(undefined, config).rules, config.rules,
    'a missing rules value falls back to the profile config')
  assert.equal(resolveRulesPreset('other', config).footer, config.footer)

  const custom = { rules: ['r'], footer: 'f' }
  assert.equal(resolveRulesPreset('plugin', custom).rules, custom.rules)
  assert.equal(resolveRulesPreset('plugin', custom).footer, custom.footer)
  const business = resolveRulesPreset('business', custom)
  assert.equal(business.rules, BUSINESS_RULES, 'business returns the frozen preset array')
  assert.equal(business.footer, BUSINESS_FOOTER)
  assert.deepEqual(custom, { rules: ['r'], footer: 'f' }, 'the preset choice never mutates the config')

  // 纯函数且不抛错：没有 config 也回落默认值，而不是抛 TypeError。
  assert.deepEqual(resolveRulesPreset('plugin', undefined),
    { rules: DEFAULT_RULES, footer: config.footer })

  // 0.15.0 不改 `resolveConfig` 的返回对象：`text` 仍按 profile 的 rules/footer 渲染。
  assert.deepEqual(resolveConfig({}), config)
  assert.equal(resolveConfig({}).text, [
    '## 派发纪律（DSH）',
    '',
    DEFAULT_RULES.map((rule, index) => `${index + 1}. ${rule}`).join('\n'),
    '',
    config.footer,
  ].join('\n'), 'the default rendered text is unchanged by 0.15.0')
})

// ---------------------------------------------------------------------------
// 0.15.0 批 B：策略字段接线（spec §2.3）与 `/dispatch init`（§2.5）。
//
// 每个用例先写 `<cwd>/dispatch/protocol.json` 自带策略，再走 harness 的真实
// 判定路径（守卫 / 闸门 / 提示词段 / 命令），断言「策略生效」并且「回落原值」。

test('0.15.0: the write guard uses the project allowlist and still honours the override', () => {
  // §2.3 写入守卫行 / §5-B：命中放行、未命中拦截、override 仍生效。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-guard-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, JSON.stringify({ mode: 'full', allowlist: ['dispatch/', 'src/'] }))

    const h = harness()
    plugin.apply(h.ctx, { log })
    const root = h.main('session-policy-guard', [], {}, 'session-policy-guard', cwd)

    assert.equal(h.guard({ agent: root, name: 'write', arguments: { file_path: 'src/app.ts' } }), undefined,
      'a project allowlist entry admits the write')
    assert.equal(h.guard({ agent: root, name: 'edit', arguments: { file_path: 'dispatch/state/x.md' } }), undefined,
      'the other listed prefix still works')

    const denied = h.guard({ agent: root, name: 'write', arguments: { file_path: 'tests/x.test.ts' } })
    assert.equal(typeof denied, 'string', 'a path outside the project allowlist is denied')
    assert.match(denied, /tests\/x\.test\.ts/, 'the rejected path is named')
    assert.ok(denied.includes('dispatch/、src/'), 'the rejection names the project allowlist, not the profile one')
    assert.doesNotMatch(denied, /docs\/superpowers\/specs\//, 'the profile allowlist is replaced, not merged')

    // override 仍生效：豁免凭据与名单是两个独立机制（§5-B）。
    const overrideDir = join(cwd, 'dispatch')
    mkdirSync(overrideDir, { recursive: true })
    writeFileSync(join(overrideDir, 'override.json'), JSON.stringify({ reason: '用户要求直接修这 4 行' }))
    assert.equal(h.guard({ agent: root, name: 'edit', arguments: { file_path: 'server/src/y.ts' } }), undefined,
      'a fresh override still releases a project-denied write')

    const rows = readRows(log)
    assert.ok(rows.some(row => row.decision === 'denied' && row.file === 'tests/x.test.ts'),
      'the denial is logged')
    assert.ok(rows.some(row => row.decision === 'allowed' && row.reason === 'override' && row.file === 'server/src/y.ts'),
      'the override is logged')
    assert.equal(rows.some(row => row.file === 'src/app.ts'), false, 'an allowlist hit is not logged')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.15.0: the prompt section switches to the business preset by rules', () => {
  // §2.3 提示词段行 / §5-B：business 文本出现、plugin 文本不出现，off 仍旧为空。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-prompt-'))
  try {
    const businessCwd = join(dir, 'business')
    mkdirSync(businessCwd, { recursive: true })
    writeProjectMarker(businessCwd, '{"mode":"full","rules":"business"}')
    const pluginCwd = join(dir, 'plugin')
    mkdirSync(pluginCwd, { recursive: true })
    writeProjectMarker(pluginCwd, '{"mode":"full","rules":"plugin"}')
    const offCwd = join(dir, 'off')
    mkdirSync(offCwd, { recursive: true })
    writeProjectMarker(offCwd, '{"mode":"off","rules":"business"}')

    const h = harness()
    plugin.apply(h.ctx, {})
    const section = h.rawSections[0]
    const config = resolveConfig({})
    const context = cwd => ({ agent: { session: { header: { cwd } } } })

    const businessText = section.text(context(businessCwd))
    const expected = [
      '## 派发纪律（DSH）',
      '',
      BUSINESS_RULES.map((rule, index) => `${index + 1}. ${rule}`).join('\n'),
      '',
      BUSINESS_FOOTER,
    ].join('\n')
    assert.equal(businessText, expected, 'the business preset uses the frozen body and the resolveConfig layout')
    assert.ok(businessText.includes('结论以项目自己的 CI 为准'), 'the business footer is rendered')
    assert.ok(!businessText.includes('docs-check'), 'the business preset names no repo-specific script')
    assert.ok(!businessText.includes('superpowers/specs'), 'the business preset names no repo-specific spec path')

    const pluginText = section.text(context(pluginCwd))
    assert.equal(pluginText, config.text, 'rules: "plugin" falls back to the profile text byte for byte')
    assert.ok(pluginText.includes('docs-check'), 'the profile text is the long form')
    assert.equal(section.text(context(offCwd)), '', 'off still drops the section')
    assert.equal(section.text({ agent: { session: {} } }), config.text,
      'a cwd-less context falls back to the profile text')

    // 自定义 profile 正文在 business 项目里让位给冻结预设（§2.3 回退列）。
    const custom = harness()
    plugin.apply(custom.ctx, { rules: ['profile rule'], footer: 'profile footer' })
    assert.equal(custom.rawSections[0].text(context(businessCwd)), expected,
      'the project preset wins over the profile rules/footer')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.15.0: /dispatch init writes the detected policy and never overwrites', () => {
  // §2.5 / §5-B：生成预期 JSON（scripts 检测 + dsh.bundle → plugin），已存在不覆盖。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-init-plugin-'))
  try {
    const cwd = join(dir, 'plugin-project')
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({
      name: 'some-dsh-plugin',
      scripts: { test: 'node test.mjs', typecheck: 'tsc --noEmit', build: 'vite build' },
      dsh: { bundle: { id: 'some-dsh-plugin' } },
    }))
    mkdirSync(join(cwd, 'docs'))
    mkdirSync(join(cwd, 'src', 'types'), { recursive: true })
    writeFileSync(join(cwd, 'prisma-schema-placeholder.txt'), '')

    const h = harness()
    plugin.apply(h.ctx, quiet)
    const agent = h.main('agent-init', [], {}, 'session-init', cwd)
    const result = runCommand(h, 'init', agent)

    assert.equal(result.kind, 'success', result.text)
    const file = join(cwd, 'dispatch', 'protocol.json')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      mode: 'full',
      rules: 'plugin',
      allowlist: ['dispatch/', 'docs/'],
    }, '0.17.0: the generated file carries mode/rules/allowlist only')
    assert.match(result.text, /dispatch\/protocol\.json/)
    assert.match(result.text, /preset: plugin/)
    assert.match(result.text, /白名单 2 项/)
    assert.match(result.text, /\/dispatch off\|auto\|shadow\|full/)

    // 已存在不覆盖：返回错误文案且文件逐字节不变。
    const before = readFileSync(file, 'utf8')
    const again = runCommand(h, 'init', agent)
    assert.equal(again.kind, 'error')
    assert.match(again.text, /已存在 dispatch\/protocol\.json/)
    assert.match(again.text, /未覆盖/)
    assert.equal(readFileSync(file, 'utf8'), before, 'an existing policy file is never overwritten')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.15.0: /dispatch init defaults to the business preset and reads other ecosystems', () => {
  // §2.5 第 1 步：无 dsh.bundle/client → business；文档目录决定 allowlist。
  // 0.17.0：验证命令 / 契约面 / 文档口径随五个收尾闸门删除，生成文件只剩
  // mode / rules / allowlist。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-init-business-'))
  try {
    const cwd = join(dir, 'business-project')
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { build: 'vite build' } }))
    writeFileSync(join(cwd, 'package-lock.json'), '{}')
    writeFileSync(join(cwd, 'pyproject.toml'), '')

    const h = harness()
    plugin.apply(h.ctx, quiet)
    const result = runCommand(h, 'init', h.main('agent-init-biz', [], {}, 'session-init-biz', cwd))

    assert.equal(result.kind, 'success', result.text)
    const written = JSON.parse(readFileSync(join(cwd, 'dispatch', 'protocol.json'), 'utf8'))
    assert.deepEqual(written, {
      mode: 'full',
      rules: 'business',
      allowlist: ['dispatch/'],
    }, '0.17.0: a project without dsh.bundle/client gets the business preset and no gate fields')
    assert.match(result.text, /preset: business/)

    // 检测到的文件必须能被 readProjectPolicy 原样读回（字段形状合法）。
    const policy = readProjectPolicy(cwd, resolveConfig({}).projectSwitch)
    assert.deepEqual(policy, { mode: 'full', rules: 'business', allowlist: ['dispatch/'] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.15.0: switching mode preserves the other policy fields', () => {
  // §2.3 新条款（关键回归）：文件里先有策略 → `/dispatch off` → 只有 mode 变。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-policy-switch-'))
  try {
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, JSON.stringify({
      mode: 'full',
      rules: 'business',
      allowlist: ['dispatch/', 'docs/design/'],
      verify: { commands: ['pnpm test'] },
      custom: { keep: true },
    }))

    const h = harness()
    plugin.apply(h.ctx, quiet)
    const agent = h.main('agent-switch', [], {}, 'session-switch', cwd)
    const result = runCommand(h, 'off', agent)

    assert.deepEqual(result, { kind: 'success', text: '已切换为 off（dispatch/protocol.json）' })
    const written = JSON.parse(readFileSync(join(cwd, 'dispatch', 'protocol.json'), 'utf8'))
    assert.deepEqual(written, {
      mode: 'off',
      rules: 'business',
      allowlist: ['dispatch/', 'docs/design/'],
      verify: { commands: ['pnpm test'] },
      custom: { keep: true },
    }, 'only the mode changes; every other policy field survives')
    assert.equal(readProjectPolicy(cwd, resolveConfig({}).projectSwitch).rules, 'business',
      'the reader still finds the preserved preset')

    // 文件缺失 / 坏 JSON 仍是 0.14 行为：只写 {"mode":"…"}。
    const bare = join(dir, 'bare')
    mkdirSync(bare, { recursive: true })
    runCommand(h, 'shadow', h.main('agent-switch-bare', [], {}, 'session-switch-bare', bare))
    assert.equal(readFileSync(join(bare, 'dispatch', 'protocol.json'), 'utf8'), '{"mode":"shadow"}\n')

    const broken = join(dir, 'broken')
    mkdirSync(broken, { recursive: true })
    writeProjectMarker(broken, '{oops')
    runCommand(h, 'full', h.main('agent-switch-broken', [], {}, 'session-switch-broken', broken))
    assert.equal(readFileSync(join(broken, 'dispatch', 'protocol.json'), 'utf8'), '{"mode":"full"}\n',
      'a broken file still gets the 0.14 single-field rewrite')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.15.0: the unknown-argument error mentions init so the subcommand is discoverable', () => {
  // §2.5 第 4 条：hint 与用法串都加了 init，未知参数的报错必须跟着带上它，
  // 否则 `/dispatch init` 只能靠翻代码或 spec 才知道。
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-usage-init-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, quiet)
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })

    const result = runCommand(h, 'loud', h.main('agent-usage', [], {}, 'session-usage', cwd))

    assert.equal(result.kind, 'error')
    assert.match(result.text, /init/, 'the usage error advertises the init subcommand')
    assert.match(result.text, /\/dispatch \[off\|auto\|shadow\|full\|init\]/)
    assert.equal(existsSync(join(cwd, 'dispatch')), false, 'an unknown argument still writes nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


// ---------------------------------------------------------------------------
// 0.16.0 — auto 默认档 + dispatch_upgrade_full（spec
// `2026-11-18-dispatch-auto-mode-design.md` §2.1-§2.5）

test('0.16.0: a project with no marker defaults to auto and does not enforce', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-auto-default-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    const root = h.main('session-auto-default', [], {}, 'session-auto-default', cwd)

    assert.equal(readProjectMode(cwd, resolveConfig({}).projectSwitch), 'auto',
      'no marker file means auto')
    assert.equal(h.guard({ agent: root, name: 'write', arguments: { file_path: 'src/x.ts' } }), undefined,
      'auto never blocks a root write')
    assert.equal(existsSync(log), false, 'auto writes no decision line')

    const section = h.rawSections[0]
    assert.equal(section.text({ agent: { session: { header: { cwd } } } }), AUTO_TEXT,
      'the auto prompt is the frozen escalation hint')
    assert.match(AUTO_TEXT, /dispatch_upgrade_full/, 'the hint names the upgrade tool')
    assert.match(AUTO_TEXT, /每需求最多问一次/, 'the hint bounds the asking')
    assert.match(AUTO_TEXT, /四件事上真正改变结果/, 'the hint explains what full actually buys')
    assert.match(AUTO_TEXT, /执行面一律派发/, 'the hint discloses the control/execution split')
    assert.match(AUTO_TEXT, /会不会从上面四件事中的至少一件显著受益/,
      'the model judges by benefit, not by a file-count checklist')
    assert.doesNotMatch(AUTO_TEXT, /≥2 个文件|≥3 个文件/,
      'no hard file-count trigger: a two-file small change must not ask')

    // 0.27.0：真实 AgentToolRegistry 决定可见性，`{ when }` 已不存在。
    h.created(root)
    const registry = registryOf(h)
    assert.equal(registry.get('dispatch_upgrade_full', root)?.name, 'dispatch_upgrade_full',
      'visible to the root agent in auto')
    const child = h.child('child-auto-default', 'session-auto-default', '实现 A')
    h.created(child)
    assert.equal(registry.get('dispatch_upgrade_full', child), undefined,
      'never visible to a subagent')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.16.0: auto silences the checkpoint and the observation rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-auto-silent-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, quiet)
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    const parent = h.main('parent-auto-silent', [
      call(1, 'list_agents', {}, 'poll-1'),
      call(1, 'list_agents', {}, 'poll-2'),
      call(1, 'list_agents', {}, 'poll-3'),
      call(1, 'list_agents', {}, 'poll-4'),
      call(1, 'list_agents', {}, 'poll-5'),
      call(1, 'list_agents', {}, 'poll-6'),
      call(2, 'edit', { file_path: 'a.ts' }, 'write-auto'),
    ], {}, 'session-auto-silent', cwd)
    h.created(parent)
    h.created(h.child('child-auto-silent', 'parent-auto-silent', '实现 A',
      [call(1, 'write', { file_path: 'a.ts' })]))
    h.ended({ childId: 'child-auto-silent', stopReason: 'completed' })
    h.turnStopping(parent, 1)
    h.turnStopping(parent, 2)

    assert.equal(parent.messages.length, 0, 'no checkpoint in auto')
    assert.equal(existsSync(join(cwd, 'dispatch', 'runs')), false,
      'auto writes no observation row and creates no runs directory')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.27.0: dispatch_upgrade_full is confirmed, auto-only and preserves policy fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-auto-upgrade-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })
    const registry = registryOf(h)
    const toolName = 'dispatch_upgrade_full'
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, JSON.stringify({ mode: 'auto', rules: 'business', allowlist: ['dispatch/', 'src/'] }))
    const root = h.main('session-upgrade', [], {}, 'session-upgrade', cwd)
    h.created(root)
    const definition = registry.get(toolName, root)
    assert.equal(definition?.name, toolName, 'the root agent in auto sees the tool')

    await assert.rejects(definition.execute({ confirmed: false }, { agent: root }),
      /user confirmation is required/)
    await assert.rejects(definition.execute({ confirmed: true }, {}),
      /working directory/)

    const offCwd = join(dir, 'off')
    mkdirSync(offCwd, { recursive: true })
    writeProjectMarker(offCwd, '{"mode":"off"}')
    const offAgent = h.main('session-off', [], {}, 'session-off', offCwd)
    h.created(offAgent)
    assert.equal(registry.get(toolName, offAgent), undefined, 'off hides the tool')
    await assert.rejects(definition.execute({ confirmed: true }, { agent: offAgent }),
      /only auto can be upgraded/)

    const shadowCwd = join(dir, 'shadow')
    mkdirSync(shadowCwd, { recursive: true })
    writeProjectMarker(shadowCwd, '{"mode":"shadow"}')
    const shadowAgent = h.main('session-shadow', [], {}, 'session-shadow', shadowCwd)
    h.created(shadowAgent)
    assert.equal(registry.get(toolName, shadowAgent), undefined, 'shadow hides the tool')
    await assert.rejects(definition.execute({ confirmed: true }, { agent: shadowAgent }),
      /only auto can be upgraded/)

    const text = await definition.execute({ confirmed: true }, { agent: root })
    assert.match(text, /已切换为 full/)
    assert.equal(registry.get(toolName, root), undefined,
      'a successful write refreshes the set immediately, not on the next event')
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'dispatch', 'protocol.json'), 'utf8')),
      { mode: 'full', rules: 'business', allowlist: ['dispatch/', 'src/'] },
      'only the mode changes; policy fields survive')
    assert.equal(readProjectPolicy(cwd, resolveConfig({}).projectSwitch).mode, 'full')
    const row = readRows(log).find(entry => entry.kind === 'project' && entry.decision === 'switched')
    assert.ok(row, 'the switch is recorded')
    assert.equal(row.reason, 'user-confirmed')
    assert.equal(row.mode, 'full')

    const fullCwd = join(dir, 'full')
    mkdirSync(fullCwd, { recursive: true })
    writeProjectMarker(fullCwd, '{"mode":"full"}')
    const fullAgent = h.main('session-full', [], {}, 'session-full', fullCwd)
    h.created(fullAgent)
    const fullDefinition = registry.get(toolName, fullAgent)
    assert.equal(fullDefinition, undefined, 'full hides the tool')
    const before = readFileSync(join(fullCwd, 'dispatch', 'protocol.json'), 'utf8')
    assert.equal(await definition.execute({ confirmed: true }, { agent: fullAgent }),
      '已是 full，无需切换', 'a full project is idempotent')
    assert.equal(readFileSync(join(fullCwd, 'dispatch', 'protocol.json'), 'utf8'), before,
      'the full early return writes nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.27.0: the real AgentToolRegistry drives the visibility matrix and history agents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-registry-matrix-'))
  try {
    const h = harness()
    const cwds = {}
    for (const mode of ['auto', 'off', 'shadow', 'full']) {
      const cwd = join(dir, mode)
      mkdirSync(cwd, { recursive: true })
      writeProjectMarker(cwd, `{"mode":"${mode}"}`)
      cwds[mode] = cwd
    }
    // Agents that exist before `apply`: they never receive `agent/created`.
    const history = {
      auto: h.main('s-hist-auto', [], {}, 's-hist-auto', cwds.auto),
      off: h.main('s-hist-off', [], {}, 's-hist-off', cwds.off),
      shadow: h.main('s-hist-shadow', [], {}, 's-hist-shadow', cwds.shadow),
      full: h.main('s-hist-full', [], {}, 's-hist-full', cwds.full),
      child: h.main('s-hist-child', [], { origin: 'subagent', parentSession: 's-hist-auto' }, 's-hist-child', cwds.auto),
      noCwd: h.main('s-hist-nocwd', [], {}, 's-hist-nocwd'),
    }

    plugin.apply(h.ctx, quiet)
    const registry = registryOf(h)
    const toolName = 'dispatch_upgrade_full'

    assert.equal(registry.get(toolName, history.auto)?.name, toolName,
      'a history agent in auto is refreshed at load time')
    for (const [label, key] of [['off', 'off'], ['shadow', 'shadow'], ['full', 'full']]) {
      assert.equal(registry.get(toolName, history[key]), undefined, `${label} hides the tool`)
    }
    assert.equal(registry.get(toolName, history.child), undefined, 'a subagent never sees the tool')
    assert.equal(registry.get(toolName, history.noCwd), undefined, 'a missing cwd is treated as invisible')

    const neverSet = h.main('s-never-set', [], {}, 's-never-set', cwds.auto)
    assert.equal(registry.get(toolName, neverSet), undefined,
      'an Agent that was never set resolves an empty set')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.27.0: created, preset, pre-step and /dispatch each recompute the set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-registry-events-'))
  try {
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, '{"mode":"auto"}')
    const h = harness()
    plugin.apply(h.ctx, quiet)
    const registry = registryOf(h)
    const toolName = 'dispatch_upgrade_full'
    const root = h.main('s-events', [], {}, 's-events', cwd)

    // `agent/created`
    h.created(root)
    assert.equal(registry.get(toolName, root)?.name, toolName, 'created adds the tool in auto')

    // External edit → next `agent/pre-step`. The marker is touched with a distinct
    // mtime so the `(path, mtime)` memo in lib/project.mjs cannot serve the old read.
    writeProjectMarker(cwd, '{"mode":"full"}')
    const future = new Date(Date.now() + 2000)
    utimesSync(join(cwd, 'dispatch', 'protocol.json'), future, future)
    await h.preStep(root)
    assert.equal(registry.get(toolName, root), undefined, 'pre-step applies an external mode change')

    // Back to auto, then a preset selection recomputes through `agents.get`.
    writeProjectMarker(cwd, '{"mode":"auto"}')
    const later = new Date(Date.now() + 4000)
    utimesSync(join(cwd, 'dispatch', 'protocol.json'), later, later)
    h.sessionEvent({ id: 's-events' }, { type: 'agent-preset/selected', data: { agentPreset: 'other' } })
    assert.equal(registry.get(toolName, root)?.name, toolName,
      'agent-preset/selected recomputes the set for the session agent')
    h.sessionEvent({ id: 's-events' }, { type: 'user/message', data: {} })
    assert.equal(registry.get(toolName, root)?.name, toolName, 'other session events are ignored')

    // A nested/leaf event for an unknown session must not throw.
    h.sessionEvent({ id: 's-unknown' }, { type: 'agent-preset/selected', data: { agentPreset: 'x' } })

    // `/dispatch full` writes and refreshes immediately.
    const result = runCommand(h, 'full', root)
    assert.equal(result.kind, 'success')
    assert.match(result.text, /已切换为 full/)
    assert.equal(registry.get(toolName, root), undefined, 'a successful /dispatch write hides the tool at once')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.27.0/waveWait: a failed /dispatch write does not refresh and the tool is not a fallback registration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-registry-fail-'))
  try {
    const cwd = join(dir, 'project')
    mkdirSync(cwd, { recursive: true })
    writeProjectMarker(cwd, '{"mode":"auto"}')
    // A file named `dispatch` makes the write path fail (mkdir over a file).
    const broken = join(dir, 'broken')
    mkdirSync(broken, { recursive: true })
    writeFileSync(join(broken, 'dispatch'), 'not a directory')
    const h = harness()
    plugin.apply(h.ctx, quiet)
    const registry = registryOf(h)
    const toolName = 'dispatch_upgrade_full'
    const root = h.main('s-fail', [], {}, 's-fail', cwd)
    h.created(root)
    const brokenAgent = h.main('s-broken', [], {}, 's-broken', broken)
    h.created(brokenAgent)
    assert.equal(registry.get(toolName, brokenAgent)?.name, toolName, 'still visible before the failed write')

    const result = runCommand(h, 'full', brokenAgent)
    assert.equal(result.kind, 'error', 'a failed write reports an error')
    assert.match(result.text, /保存失败/)
    assert.equal(registry.get(toolName, brokenAgent)?.name, toolName,
      'a failed write leaves the previous set untouched')

    // No fallback: the harness exposes no `ctx.tools.register`, so a fallback
    // would throw and abandon the tool; the registry still exists and works.
    assert.equal(typeof h.ctx.tools.register, 'undefined', 'the plugin must not depend on tools.register')
    assert.equal(h.included.length, 2, 'the upgrade and waveWait collect registries are independent')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.27.0: a failing include warns once and abandons only the upgrade tool', () => {
  const h = harness({ includeThrows: true })
  assert.doesNotThrow(() => plugin.apply(h.ctx, quiet), 'a local registry failure must not fail plugin load')
  assert.equal(h.included.length, 0, 'nothing was included')
  assert.equal(h.warnings.filter(line => /upgrade tool unavailable/.test(line)).length, 1,
    'exactly one warning names the abandoned tool')
  // The other mechanisms keep registering: prompt section, command, write guard.
  assert.equal(h.sections.length, 1, 'the prompt section still registers')
  assert.equal(h.commands.length, 1, 'the /dispatch command still registers')
  assert.equal(h.guards.length, 1, 'the write guard still registers')
  assert.equal(typeof h.ctx.tools.register, 'undefined', 'no unconditional fallback registration')

  // A host that does not expose `tools.include` lacks the capability the tool
  // needs; the throw happens inside the same try/catch, so it degrades the same
  // way instead of failing plugin load.
  const old = harness()
  delete old.ctx.tools.include
  assert.doesNotThrow(() => plugin.apply(old.ctx, quiet), 'a missing include must not fail plugin load')
  assert.equal(old.included.length, 0, 'nothing was included')
  assert.equal(old.warnings.filter(line => /upgrade tool unavailable/.test(line)).length, 1,
    'the missing host capability is diagnosed exactly once')
  assert.equal(old.sections.length, 1, 'the prompt section still registers')
  assert.equal(old.commands.length, 1, 'the /dispatch command still registers')
  assert.equal(old.guards.length, 1, 'the write guard still registers')
})

test('0.28.0: a legacy top-level session.cwd is never read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-legacy-cwd-'))
  try {
    const offCwd = join(dir, 'off')
    mkdirSync(offCwd, { recursive: true })
    writeProjectMarker(offCwd, '{"mode":"off"}')
    const autoCwd = join(dir, 'auto')
    mkdirSync(autoCwd, { recursive: true })
    writeProjectMarker(autoCwd, '{"mode":"auto"}')
    const fullCwd = join(dir, 'full')
    mkdirSync(fullCwd, { recursive: true })
    writeProjectMarker(fullCwd, '{"mode":"full"}')

    // The legacy-only shape puts the working directory on the session instead of
    // its header. 0.3 hosts never produce it, so no mechanism may read it.
    const legacyAgent = (id, cwd) => ({ session: { id, header: { origin: 'root' }, cwd } })

    // 1) write guard: no header cwd means no project policy, so the write is
    //    denied even though the legacy cwd names an `off` project.
    const guardHarness = harness()
    plugin.apply(guardHarness.ctx, {
      log: false,
      writePolicy: { overridePath: join(dir, 'absent-override.json') },
    })
    assert.equal(typeof guardHarness.guard({
      agent: legacyAgent('session-legacy-guard', offCwd), name: 'write', arguments: { file_path: 'src/x.ts' },
    }), 'string', 'the guard never falls back to the legacy session.cwd')

    // 2) prompt section: the full text is injected instead of the legacy `off`
    //    project's empty section.
    const promptHarness = harness()
    plugin.apply(promptHarness.ctx, {})
    assert.equal(promptHarness.rawSections[0].text({ agent: { session: { cwd: offCwd } } }), resolveConfig({}).text,
      'the prompt section never falls back to the legacy session.cwd')

    // 3) upgrade tool: invisible without a header cwd, even in an auto project.
    const toolHarness = harness()
    plugin.apply(toolHarness.ctx, quiet)
    const invisible = legacyAgent('session-legacy-tool', autoCwd)
    toolHarness.created(invisible)
    assert.equal(registryOf(toolHarness).get('dispatch_upgrade_full', invisible), undefined,
      'the upgrade tool never falls back to the legacy session.cwd')

    // 4) /dispatch: the command cannot resolve a working directory.
    const commandHarness = harness()
    plugin.apply(commandHarness.ctx, quiet)
    assert.deepEqual(runCommand(commandHarness, '', legacyAgent('session-legacy-command', offCwd)),
      { kind: 'error', text: '无法确定会话工作目录' },
      'the command never falls back to the legacy session.cwd')

    // 5) execute: the tool definition refuses the same shape.
    const visible = toolHarness.main('agent-legacy-visible', [], {}, 'session-legacy-visible', autoCwd)
    toolHarness.created(visible)
    const definition = registryOf(toolHarness).get('dispatch_upgrade_full', visible)
    assert.ok(definition, 'a header-cwd auto agent still sees the tool')
    await assert.rejects(
      definition.execute({ confirmed: true }, { agent: legacyAgent('session-legacy-execute', autoCwd) }),
      /cannot determine the session working directory/,
      'execute never falls back to the legacy session.cwd')

    // 6) checkpoint: an `auto` project would suppress the reminder; without a
    //    header cwd the parent is judged as full and the reminder is delivered.
    const checkpointHarness = harness()
    plugin.apply(checkpointHarness.ctx, quiet)
    const parent = checkpointHarness.main('parent-legacy-checkpoint', [], {}, 'session-legacy-checkpoint', autoCwd)
    parent.session.cwd = parent.session.header.cwd
    delete parent.session.header.cwd
    checkpointHarness.created(parent)
    checkpointHarness.created(checkpointHarness.child('child-legacy-checkpoint', 'session-legacy-checkpoint', '实现 X', [
      call(1, 'write', { file_path: 'a.ts' }),
    ]))
    checkpointHarness.ended({ childId: 'child-legacy-checkpoint', stopReason: 'completed' })
    checkpointHarness.turnStopping(parent, 1)
    assert.equal(parent.messages.length, 1,
      'the checkpoint is delivered as full, not suppressed by the legacy cwd')
    assert.match(parent.messages[0].text, /child-legacy-checkpoint/)

    // 7) observation: a full project would receive a row; the legacy cwd is not
    //    used, so no jsonl is written.
    const observeHarness = harness()
    plugin.apply(observeHarness.ctx, { log: false })
    const observer = observeHarness.main('parent-legacy-observe', [call(1, 'edit', { file_path: 'a.ts' })], {},
      'session-legacy-observe', fullCwd)
    observer.session.cwd = observer.session.header.cwd
    delete observer.session.header.cwd
    observeHarness.created(observer)
    observeHarness.turnStopping(observer, 1)
    assert.equal(existsSync(join(fullCwd, 'dispatch', 'runs')), false,
      'the observer never falls back to the legacy session.cwd')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.28.0: a legacy top-level session.createdAt never anchors override freshness', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-legacy-createdat-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const cwd = fullProject(dir)
    const h = harness()
    plugin.apply(h.ctx, { log })
    // The header carries the cwd but no createdAt; the top-level value is in the
    // future, so reading it would call the override stale.
    const agent = {
      session: { id: 'session-legacy-start', header: { origin: 'root', cwd }, createdAt: Date.now() + 600_000 },
    }

    const overrideFile = join(dir, 'dispatch', 'override.json')
    writeFileSync(overrideFile, JSON.stringify({ reason: '用户要求直接修这 4 行' }))
    assert.equal(h.guard({ agent, name: 'edit', arguments: { file_path: 'src/x.ts' } }), undefined,
      'a legacy createdAt leaves the freshness check without an anchor')
    let [row] = readRows(log).slice(-1)
    assert.equal(row.decision, 'allowed')
    assert.equal(row.reason, 'override-unbounded', 'the override is unbounded, never stale')

    rmSync(overrideFile)
    assert.equal(typeof h.guard({ agent, name: 'edit', arguments: { file_path: 'src/x.ts' } }), 'string',
      'without an anchor and without an override the write is still denied')
    ;[row] = readRows(log).slice(-1)
    assert.equal(row.reason, 'no-override', 'no override is no-override, not stale')
    assert.ok(readRows(log).every(entry => entry.reason !== 'stale'), 'the legacy timestamp never produces stale')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.30.0/waveWait: the package declares the 0.3 host contract and ships a lockfile', () => {
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.version, '0.33.0')
  const lock = JSON.parse(readFileSync(new URL('./package-lock.json', import.meta.url), 'utf8'))
  assert.equal(lock.version, '0.33.0')
  assert.equal(lock.packages[''].version, '0.33.0')
  assert.equal(manifest.engines?.dsh, '>=0.3.0-rc.1', 'the host gates old DSH versions before load')
  assert.equal(manifest.peerDependencies?.['@deepseek-ai/dsh-tools'], '>=0.3.0-rc.1',
    'the peer declaration shares the host instance')
  assert.equal(manifest.devDependencies?.['@deepseek-ai/dsh-tools'], '^0.3.0-rc.1',
    'the dev declaration supplies the independent-test copy')
  assert.equal(manifest.dependencies?.['@deepseek-ai/dsh-tools'], undefined,
    'dsh-tools is not a runtime dependency')
  assert.ok(!manifest.files.some(entry => entry.includes('node_modules')),
    'the package never ships node_modules')
  assert.ok(existsSync(new URL('./package-lock.json', import.meta.url)),
    'a committed lockfile lets npm ci install the devDependency copy')
})

test('0.16.0: client.js exposes auto and mirrors the locale key', () => {
  const previousWindow = globalThis.window
  let captured
  try {
    globalThis.window = { __ModuleLoader__: { load(registration) { captured = registration } } }
    new Function(readFileSync(new URL('./client.js', import.meta.url), 'utf8'))()
    const exports = captured.factory((id) => {
      if (id === 'react') return { createElement: () => null }
      throw new Error(`client.js required an unexpected module: ${id}`)
    })

    assert.deepEqual(exports.pure.MODES, ['off', 'auto', 'shadow', 'full'])
    assert.equal(exports.pure.modeLabelKey('auto'), 'modeAuto')
    assert.equal(exports.pure.modeOfText(undefined), 'auto')
    assert.equal(exports.pure.modeOfText('{"enabled":true}'), 'full')
    assert.equal(exports.pure.modeOfText('{"enabled":false}'), 'off')

    const zh = JSON.parse(readFileSync(new URL('./locale/zh.json', import.meta.url), 'utf8'))
    const en = JSON.parse(readFileSync(new URL('./locale/en.json', import.meta.url), 'utf8'))
    assert.equal(zh.ui.modeAuto, '自动')
    assert.equal(en.ui.modeAuto, 'Auto')
    assert.equal(exports.dictionaries.zh.modeAuto, zh.ui.modeAuto,
      'the bundle dictionary mirrors locale/zh.json')
    assert.equal(exports.dictionaries.en.modeAuto, en.ui.modeAuto,
      'the bundle dictionary mirrors locale/en.json')
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

// ---------------------------------------------------------------------------
// 0.19.0 — AUTO_TEXT 重框架（spec `2026-11-22-dispatch-auto-text-reframe.md`）

test('0.19.0: AUTO_TEXT uses a neutral frame and names positive escalation examples', () => {
  assert.doesNotMatch(AUTO_TEXT, /默认不启用派发纪律/,
    'the opening no longer frames the default as "discipline off"')
  assert.match(AUTO_TEXT, /当前项目处于自动档/,
    'the opening states the current mode neutrally')
  assert.match(AUTO_TEXT, /典型受益的情形/,
    'the hint carries a positive-example list, not only negative guidance')
  assert.match(AUTO_TEXT, /契约面（schema\/类型\/接口\/路由\/权限\/迁移）/,
    'example one: contract-surface changes with multiple callers')
  assert.match(AUTO_TEXT, /多个并行或先后批次/,
    'example two: multi-batch work needing independent review')
  assert.doesNotMatch(AUTO_TEXT, /哪怕文件不少/,
    'the strongest negative sentence of 0.16.0 is gone')
  assert.match(AUTO_TEXT, /dispatch_upgrade_full/, 'the hint still names the upgrade tool')
  assert.match(AUTO_TEXT, /每需求最多问一次/, 'the hint still bounds the asking')
})

// ---------------------------------------------------------------------------
// 0.20.0 — 请示的证据门槛（spec `2026-11-22-dispatch-auto-evidence-gate.md`）

test('0.20.0: AUTO_TEXT gates asking on evidence instead of mandating a survey flow', () => {
  assert.match(AUTO_TEXT, /请示只在你能说出具体受益点（哪个契约面、哪些调用方、几个批次）时提出/,
    'asking is legitimate only with a concrete benefit point')
  assert.match(AUTO_TEXT, /说不出就不要问，直接做/,
    'no evidence means do it directly')
  assert.doesNotMatch(AUTO_TEXT, /摸清波及面|先勘察|先.*读相关代码/,
    'no survey-flow wording: the prompt must not mandate a pipeline step')
  assert.doesNotMatch(AUTO_TEXT, /在收到需求时判断/,
    'the entry-timing phrase is gone; judgment is not pinned to intake')
  assert.match(AUTO_TEXT, /被拒后除非范围实质扩大，不再问/,
    'the permissive mid-task re-ask clause is retained verbatim')
  assert.match(AUTO_TEXT, /会不会从上面四件事中的至少一件显著受益/,
    'the benefit question survives the rewrite')
})

test('0.33.0: AUTO_TEXT adds a cost anchor and a strong-benefit gate while keeping the evidence ask', () => {
  assert.match(AUTO_TEXT, /实测成本通常是 3–10 倍 token/,
    'the hint compares the cost magnitude instead of only counting rounds')
  assert.match(AUTO_TEXT, /至少命中一个强受益点/,
    'a vague benefit is not enough to ask')
  assert.match(AUTO_TEXT, /仅触及契约面（schema\/类型\/接口\/路由\/权限\/迁移）且有多个调用方要随之改动，但说不出并行批次或独立评审收益时，不算强受益点/,
    'contract surface alone is explicitly not a strong benefit point')
  assert.match(AUTO_TEXT, /不能替代真机\/E2E 验收/,
    'the hint does not present review as a replacement for E2E')
  assert.match(AUTO_TEXT, /每需求最多问一次/)
  assert.match(AUTO_TEXT, /dispatch_upgrade_full/)
  assert.doesNotMatch(AUTO_TEXT, /≥2 个文件|≥3 个文件/,
    'still no hard file-count trigger')
  assert.doesNotMatch(AUTO_TEXT, /subagent_exec|subagent_readonly/,
    'auto still does not name tools that only full children see')
})

test('0.33.0: full rules and dispatch personas carry receipt budgets and long-artifact relief', () => {
  for (const [name, rules] of [['default', DEFAULT_RULES], ['business', BUSINESS_RULES]]) {
    assert.match(rules[0], /需求全文只通读一次/, `${name} rule 1 avoids repeated full-spec reads`)
    assert.match(rules[0], /dispatch\/contracts\//, `${name} rule 1 names the delegated contract location`)
    assert.match(rules[0], /派发词超过约 4KB 时只发路径与差异/, `${name} rule 1 files long dispatch briefs`)
    assert.match(rules[1], /回执预算/, `${name} rule 2 carries the receipt budget`)
    assert.match(rules[1], /执行\/验证批 final message ≤2KB/, `${name} executor receipts are capped at 2KB`)
    assert.match(rules[1], /只读评审\/实测 ≤8KB/, `${name} readonly receipts are capped at 8KB`)
    assert.match(rules[1], /dispatch\/reports\/<批次>\.md/, `${name} rule 2 names the report path`)
    assert.match(rules[1], /主控按需定点读报告，不全文回读/, `${name} rule 2 avoids reading every report in full`)
    assert.match(rules[3], /评审\/实测回执 ≤8KB/, `${name} rule 4 carries the review receipt cap`)
    assert.match(rules[3], /PASS 项一行一条/, `${name} rule 4 keeps PASS items to one line`)
  }
  const yml = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(yml, /回执 ≤2KB/, 'executor persona caps the final receipt')
  assert.match(yml, /dispatch\/reports\/<批次>\.md/, 'executor persona names the report file')
  assert.match(yml, /回执 ≤8KB/, 'readonly and spike personas cap the final receipt')
  assert.match(yml, /PASS 项一行一条/, 'readonly persona keeps PASS items to one line')
  assert.match(yml, /不贴长篇通过推理/, 'readonly persona forbids long pass rationale')
  assert.match(yml, /不粘贴长日志或完整 diff/, 'executor persona forbids pasting logs or full diffs')
})

// ---------------------------------------------------------------------------
// 0.21.0 — 只读评审 preset（spec `2026-11-23-dispatch-readonly-preset-design.md`）：
// 机制面（cordis.patch.yml 两行 insert）与纪律文本面（规则 1/4、footer、business
// 规则 4）同版冻结。`AUTO_TEXT` 保持原样——auto 档不引用只有 full 档才会注入的
// 工具名，否则 auto 项目会看到一个不存在的工具。

test('0.21.0/0.25.0/0.32.0: cordis.patch.yml declares readonly and spike presets with unified model-selectable tools', () => {
  // 结构断言全部走行级文本：仓库不引 YAML 依赖（与 verify-install.mjs 同口径）。
  const yml = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(yml, /^\s*- id: preset-dispatch-readonly\s*$/m, 'the readonly preset is inserted')
  assert.match(yml, /^\s*- id: tool-subagent-readonly\s*$/m, 'the Host-global delegation tool is inserted')
  assert.match(yml, /^\s*- id: preset-dispatch-spike\s*$/m, 'the spike preset is inserted')
  assert.match(yml, /^\s*- id: tool-subagent-spike\s*$/m, 'the spike delegation tool is inserted')
  for (const line of [
    /^\s*provider: spawn\s*$/m,
    /^\s*toolName: subagent_readonly\s*$/m,
    /^\s*agentPreset: dispatch-readonly\s*$/m,
    /^\s*modelSelection: true\s*$/m,
    /^\s*modelDiscovery: false\s*$/m,
    /^\s*write: false\s*$/m,
    /^\s*edit: false\s*$/m,
  ]) assert.match(yml, line)

  // 工具面强制：preset 块内不得出现 shell 工具；检索面只留只读的 grep/glob。
  const lines = yml.split(/\r?\n/)
  const start = lines.findIndex(line => /- id: preset-dispatch-readonly/.test(line))
  const end = lines.findIndex(line => /- id: tool-subagent-readonly/.test(line))
  assert.ok(start >= 0 && end > start, 'the preset block precedes the tool instance')
  const presetBlock = lines.slice(start, end).join('\n')
  assert.doesNotMatch(presetBlock, /tool-pwsh|tool-bash/,
    'the readonly preset carries no shell — build/test re-runs are impossible at the tool surface')
  assert.match(presetBlock, /tool-fs-search/, 'grep/glob stay available for read-only review')
  // 0.23.1 回归：sampleOverCapGlobResults 是宿主必填项（z.boolean().required()，
  // 无默认值）；漏配会让只读子代理启动时报 invalid config，glob/grep 整体不可用。
  const searchEntry = presetBlock.match(/- id: tool-fs-search[\s\S]*?(?=\n\s*- id: )/)
  assert.ok(searchEntry, 'the fs-search entry is found inside the preset block')
  assert.match(searchEntry[0], /^\s*sampleOverCapGlobResults: (true|false)\s*$/m,
    'fs-search carries the required sampleOverCapGlobResults boolean')
  assert.doesNotMatch(presetBlock, /tool-fs[\s\S]*?read: false/,
    'read stays available: only write/edit are switched off')

  // 0.32.0 路由面：与 tool-subagent-exec 同款五字段，官方 defaultModel 为默认
  // 真相源、显式路由走官方授权；不写 agentOptions，不钉仓库级 provider/model/effort。
  const spikeStart = lines.findIndex(line => /- id: preset-dispatch-spike/.test(line))
  const spikeToolStart = lines.findIndex(line => /- id: tool-subagent-spike/.test(line))
  assert.ok(spikeStart > end && spikeToolStart > spikeStart,
    '0.25.0: the spike preset and its tool instance are appended after the readonly pair')
  const toolBlock = lines.slice(end, spikeStart).join('\n')
  for (const line of [
    /^\s*provider: spawn\s*$/m,
    /^\s*toolName: subagent_readonly\s*$/m,
    /^\s*agentPreset: dispatch-readonly\s*$/m,
    /^\s*modelSelection: true\s*$/m,
    /^\s*modelDiscovery: false\s*$/m,
  ]) assert.match(toolBlock, line)
  assert.doesNotMatch(toolBlock, /agentOptions|allowedAgentPresets|reasoningEffort|deepseek-official|^\s*model:/m,
    '0.32.0: readonly tool pins no route, effort or extra preset allowlist')

  // 0.25.0 spike 结构锚点：带 shell 的只读组合 + 独立工具实例。shell 双挂就是
  // spike 的价值（只读探测命令）；写约束落在 readonlySandbox（read-only 默认），
  // 不再依赖 label 前缀命中的 model-pin 角色表。
  const spikePresetBlock = lines.slice(spikeStart, spikeToolStart).join('\n')
  for (const line of [
    /^\s*id: dispatch-spike\s*$/m,
    /^\s*name: 只读实测（spike）\s*$/m,
    /^\s*order: 91\s*$/m,
    /^\s*- id: tool-bash\s*$/m,
    /^\s*name: '@deepseek-ai\/dsh-tool-bash'\s*$/m,
    /^\s*- id: tool-pwsh\s*$/m,
    /^\s*name: '@deepseek-ai\/dsh-tool-pwsh'\s*$/m,
    /^\s*write: false\s*$/m,
    /^\s*edit: false\s*$/m,
    /^\s*sampleOverCapGlobResults: false\s*$/m,
  ]) assert.match(spikePresetBlock, line)
  assert.match(spikePresetBlock, /只读实测子代理（spike）/,
    'the persona names the spike composition and its reporting format')
  assert.doesNotMatch(spikePresetBlock, /reasoningEffort/)

  const executorPresetStart = lines.findIndex(line => /- id: preset-dispatch-executor/.test(line))
  const executorToolStart = lines.findIndex(line => /- id: tool-subagent-exec/.test(line))
  assert.ok(executorPresetStart > spikeToolStart && executorToolStart > executorPresetStart,
    '0.30.0: the spike tool precedes the executor preset and tool instance')
  const spikeToolBlock = lines.slice(spikeToolStart, executorPresetStart).join('\n')
  for (const line of [
    /^\s*provider: spawn\s*$/m,
    /^\s*toolName: subagent_spike\s*$/m,
    /^\s*agentPreset: dispatch-spike\s*$/m,
    /^\s*modelSelection: true\s*$/m,
    /^\s*modelDiscovery: false\s*$/m,
  ]) assert.match(spikeToolBlock, line)
  assert.doesNotMatch(spikeToolBlock, /agentOptions|allowedAgentPresets|reasoningEffort|deepseek-official|^\s*model:/m,
    '0.32.0: spike tool pins no route or effort')
})

// ---------------------------------------------------------------------------
// verify-install 检查项：route-coverage（0.32.0 起 WARN 级检查 profile 覆盖是否
// 绕开官方 defaultModel）、roles-migration（含 sandbox 的角色 FAIL）、
// readonly-tool / spike-tool（五字段无钉路）与 presets-override（spike 不收窄提示）。
// 纯函数断言行级 yml，不读盘、不启动 DSH。

const linesOf = (...rows) => rows.flat()

const modelPinBundleFixture = linesOf(
  '- insert:',
  '    - id: subagent-model-pin',
  '      name: subagent-model-pin',
  '      config:',
  '        provider: deepseek-official',
  '        model: deepseek-flash',
)

test('0.32.0: route-coverage passes on the official default and warns on profile pins that override it', () => {
  const repoBundle = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8').split(/\r?\n/)

  const clean = assessRouteCoverage([], repoBundle, null)
  assert.equal(clean.status, 'official-default')
  assert.equal(clean.level, 'pass')
  assert.deepEqual(clean.tools, [])
  assert.equal(clean.routes.readonly.source, 'bundle 默认')
  assert.equal(clean.routes.spike.source, 'bundle 默认')
  assert.equal(clean.routes.exec.source, 'bundle 默认')
  assert.equal(clean.routes.modelPin, null, 'no retired model-pin route to report')

  // profile 里只写与 bundle 一致的五字段覆盖：不钉路，仍 PASS。
  const fiveFieldOverride = assessRouteCoverage(linesOf(
    '- id: tool-subagent-readonly',
    '  name: "@deepseek-ai/dsh-tool-subagent"',
    '  config:',
    '    provider: spawn',
    '    toolName: subagent_readonly',
    '    agentPreset: dispatch-readonly',
    '    modelSelection: true',
    '    modelDiscovery: false',
  ), repoBundle, null)
  assert.equal(fiveFieldOverride.status, 'official-default')
  assert.equal(fiveFieldOverride.level, 'pass')
  assert.equal(fiveFieldOverride.routes.readonly.override, true)

  // readonly 覆盖回 agentOptions 钉路 → override-pin WARN。
  const readonlyPin = assessRouteCoverage(linesOf(
    '- id: tool-subagent-readonly',
    '  name: "@deepseek-ai/dsh-tool-subagent"',
    '  config:',
    '    provider: spawn',
    '    toolName: subagent_readonly',
    '    agentPreset: dispatch-readonly',
    '    modelSelection: false',
    '    agentOptions:',
    '      provider: opencode-go',
    '      model: deepseek-v4.1-flash',
    '      reasoningEffort: high',
  ), repoBundle, null)
  assert.equal(readonlyPin.status, 'override-pin')
  assert.equal(readonlyPin.level, 'warn')
  assert.deepEqual(readonlyPin.tools, ['readonly'])
  assert.equal(readonlyPin.routes.readonly.route.model, 'deepseek-v4.1-flash')
  assert.ok(readonlyPin.routes.readonly.reasons.some(text => text.includes('agentOptions')))
  assert.ok(readonlyPin.routes.readonly.reasons.some(text => text.includes('modelSelection: false')))

  // spike 仅 modelSelection: false（无 agentOptions）同样忽略官方 defaultModel → WARN。
  const spikeNoSelection = assessRouteCoverage(linesOf(
    '- id: tool-subagent-spike',
    '  config:',
    '    modelSelection: false',
  ), repoBundle, null)
  assert.equal(spikeNoSelection.status, 'override-pin')
  assert.deepEqual(spikeNoSelection.tools, ['spike'])

  // exec 被 profile 钉路也一并检出（不只查 readonly / spike）。
  const execPin = assessRouteCoverage(linesOf(
    '- id: tool-subagent-exec',
    '  config:',
    '    agentOptions:',
    '      provider: deepseek-official',
    '      model: deepseek-flash',
  ), repoBundle, null)
  assert.equal(execPin.status, 'override-pin')
  assert.deepEqual(execPin.tools, ['exec'])

  // 旧 model-pin 顶层 provider/model 仍在：只提示退役，不要求保留。
  const retired = assessRouteCoverage([], repoBundle, modelPinBundleFixture)
  assert.equal(retired.status, 'model-pin-retired')
  assert.equal(retired.level, 'warn')
  assert.equal(retired.routes.modelPin.source, 'bundle 默认')

  const retiredOverride = assessRouteCoverage(linesOf(
    '- id: subagent-model-pin',
    '  config:',
    '    provider: opencode-go',
    '    model: deepseek-v4.1-flash',
  ), repoBundle, modelPinBundleFixture)
  assert.equal(retiredOverride.status, 'model-pin-retired')
  assert.equal(retiredOverride.routes.modelPin.source, 'profile 覆盖')
})

test('0.25.0: roles-migration fails on a sandboxed role and warns on routing-only roles', () => {
  const noModelPin = assessRolesMigration(['- id: dispatch-protocol', '  config:', '    enabled: true'])
  assert.equal(noModelPin.status, 'no-model-pin')
  assert.equal(noModelPin.level, 'pass')

  const noRoles = assessRolesMigration(linesOf(
    '- id: subagent-model-pin',
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-flash',
  ))
  assert.equal(noRoles.status, 'no-roles')
  assert.equal(noRoles.level, 'pass')

  const routingOnly = assessRolesMigration(linesOf(
    '- id: subagent-model-pin',
    '  config:',
    '    roles:',
    '      - match: Review',
    '        provider: opencode-go',
    '        model: deepseek-v4.1-flash',
  ))
  assert.equal(routingOnly.status, 'routing-only')
  assert.equal(routingOnly.level, 'warn')
  assert.deepEqual(routingOnly.roles.map((role) => role.match), ['Review'])
  assert.equal(routingOnly.roles[0].sandbox, false)

  // 角色沙箱的失效方向是放宽约束（spec §4.1）：必须 FAIL，不许静默。
  const sandboxed = assessRolesMigration(linesOf(
    '- id: subagent-model-pin',
    '  config:',
    '    roles:',
    '      - match: 勘察',
    '        provider: opencode-go',
    '        model: deepseek-v4.1-flash',
    '        sandbox: read-only',
  ))
  assert.equal(sandboxed.status, 'sandbox')
  assert.equal(sandboxed.level, 'fail')
  assert.equal(sandboxed.roles[0].sandbox, true)
  assert.equal(sandboxed.roles[0].line, 4, 'the line is the role block, not the roles: header')
})

test('0.32.0: spike-tool and readonly-tool require the five unpinned fields and pass on the repo bundle', () => {
  const missing = assessSpikeTool(linesOf(
    '- insert:',
    '    - id: preset-dispatch-spike',
    '      config:',
    '        id: dispatch-spike',
  ))
  assert.equal(missing.status, 'missing')
  assert.equal(missing.level, 'fail')
  assert.equal(missing.tool, null)

  const partial = assessSpikeTool(linesOf(
    '- insert:',
    '    - id: preset-dispatch-spike',
    '      config:',
    '        id: dispatch-spike',
    '    - id: tool-subagent-spike',
    '      config:',
    '        provider: spawn',
    '        toolName: subagent_spike',
    '        agentPreset: dispatch-spike',
    '        modelSelection: false',
  ))
  assert.equal(partial.status, 'incomplete')
  assert.equal(partial.level, 'fail')
  assert.ok(partial.missing.some(detail => detail.includes('modelSelection: true')))
  assert.ok(partial.missing.some(detail => detail.includes('modelDiscovery: false')))

  const pinned = assessSpikeTool(linesOf(
    '- insert:',
    '    - id: preset-dispatch-spike',
    '      config:',
    '        id: dispatch-spike',
    '    - id: tool-subagent-spike',
    '      name: "@deepseek-ai/dsh-tool-subagent"',
    '      config:',
    '        provider: spawn',
    '        toolName: subagent_spike',
    '        agentPreset: dispatch-spike',
    '        modelSelection: true',
    '        modelDiscovery: false',
    '        agentOptions:',
    '          provider: deepseek-official',
    '          model: deepseek-flash',
  ))
  assert.equal(pinned.level, 'fail')
  assert.equal(pinned.status, 'incomplete')
  assert.ok(pinned.missing.some(detail => detail.includes('agentOptions')))

  const repoYml = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8').split(/\r?\n/)
  const ok = assessSpikeTool(repoYml)
  assert.equal(ok.status, 'ok')
  assert.equal(ok.level, 'pass')
  assert.ok(ok.preset.line > 0 && ok.tool.line > ok.preset.line,
    'the repo bundle carries both blocks in order')

  const readonlyOk = assessReadonlyTool(repoYml)
  assert.equal(readonlyOk.status, 'ok')
  assert.equal(readonlyOk.level, 'pass')

  // readonly 五字段少 modelDiscovery 时 fail（只删 readonly 工具块内的那一行）。
  const readonlyToolIdx = repoYml.findIndex(line => /- id: tool-subagent-readonly\s*$/.test(line))
  const readonlyEndIdx = repoYml.findIndex((line, idx) => idx > readonlyToolIdx && /- id: preset-dispatch-spike\s*$/.test(line))
  assert.ok(readonlyToolIdx > 0 && readonlyEndIdx > readonlyToolIdx)
  const readonlySlice = repoYml.slice(readonlyToolIdx, readonlyEndIdx)
    .filter(line => line.trim() !== 'modelDiscovery: false')
  const readonlyNoDiscovery = [...repoYml.slice(0, readonlyToolIdx), ...readonlySlice, ...repoYml.slice(readonlyEndIdx)]
  assert.equal(assessReadonlyTool(readonlyNoDiscovery).status, 'incomplete')
})

test('0.25.0: presets-override warns when the profile drops dispatch-spike', () => {
  const noOverride = assessPresetsOverride(['- id: ui-chat', '  config:', '    enabled: true'])
  assert.equal(noOverride.status, 'no-override')
  assert.equal(noOverride.level, 'pass')

  const noReadonly = assessPresetsOverride(['- id: dispatch-protocol', '  config:', '    enabled: true'])
  assert.equal(noReadonly.status, 'no-readonly-sandbox')

  const blockList = assessPresetsOverride(linesOf(
    '- id: dispatch-protocol',
    '  config:',
    '    readonlySandbox:',
    '      enabled: true',
    '      presets:',
    '        - dispatch-readonly',
    '        - dispatch-spike',
    '      mode: read-only',
  ))
  assert.equal(blockList.status, 'ok')
  assert.deepEqual(blockList.presets, ['dispatch-readonly', 'dispatch-spike'])

  const inline = assessPresetsOverride(linesOf(
    '- id: dispatch-protocol',
    '  config:',
    '    readonlySandbox:',
    '      presets: [dispatch-readonly]',
  ))
  assert.equal(inline.status, 'missing-spike')
  assert.equal(inline.level, 'warn')
  assert.deepEqual(inline.presets, ['dispatch-readonly'])
})

test('0.21.0/0.22.0: review and recon are bound to subagent_readonly in the default text', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text

  assert.match(text, /勘察一律用 `subagent_readonly`/,
    'rule 1 dispatches recon through the read-only tool')
  assert.match(text, /一律用 `subagent_readonly` 派发；其组合无写工具与 shell/,
    'rule 4 names the tool and why the dispatcher must land the diff first')
  assert.match(text, /`subagent_readonly` 与 `subagent_spike` 的 preset 管工具面、readonlySandbox 管沙箱（结构固定，不靠 label），模型随官方子智能体设置/,
    '0.32.0: tools own surface and sandbox structurally; model follows the official setting')
  assert.match(text, /要跑命令实测外部环境的只读 spike 一律用 `subagent_spike` 派发/,
    '0.25.0: the spike gets its own tool instead of the plain subagent')
  assert.doesNotMatch(text, /label 仍以「勘察\/只读」开头/,
    '0.25.0: rule 1 no longer asks for a label prefix')
  assert.match(text, /要跑命令实测外部环境的只读 spike 用 `subagent_spike` 派发/,
    '0.25.0: rule 1 routes the environment spike through its own tool')

  // 0.24.0 工具消歧：判定键是产出物（要不要写文件），不是批次名——「评审修复批」
  // 是执行批，误走 subagent_readonly 会被无写工具的 preset 整批钉死。
  assert.match(text, /工具按产出物而非批次名选择：只回传结论、不写任何文件的批次才用 `subagent_readonly`/,
    '0.24.0: the tool choice key is the artifact, not the batch name')
  assert.match(text, /含评审修复批）一律用 `subagent`/,
    '0.24.0: review-fix batches go through the normal subagent')
  assert.match(text, /批次名含「评审\/复审」不改变工具选择，拿不准时用 `subagent`/,
    '0.24.0: a name containing 评审 never flips the tool; doubt resolves to subagent')

  assert.match(BUSINESS_RULES[3], /评审一律用 `subagent_readonly` 派发/,
    'the business preset binds review to the tool as well')
  assert.match(BUSINESS_RULES[3], /批次名含「评审\/复审」不改变选择，拿不准时用 `subagent`/,
    '0.24.0: the business preset carries the same disambiguation')
  assert.match(BUSINESS_RULES[3], /diff 与集成输出由派发方落盘 `dispatch\/` 后交其读取/,
    'the business preset carries the dispatcher landing duty')
  assert.match(BUSINESS_RULES[0], /一律用 `subagent_readonly` 派发/,
    'the business preset binds recon to the tool as well')
  assert.match(BUSINESS_RULES[0], /先派只读勘察：一律用 `subagent_readonly` 派发；要跑命令实测外部环境的用 `subagent_spike`。/,
    '0.25.0: the business preset routes the environment spike through its own tool')
  assert.doesNotMatch(BUSINESS_RULES[0], /派发（要跑命令实测/,
    '0.25.0: the nested parenthesis is merged into the sentence instead of stacked')
  assert.doesNotMatch(AUTO_TEXT, /subagent_readonly/,
    'AUTO_TEXT names no full-only tool: auto injects no mechanism text')
})

// ---------------------------------------------------------------------------
// 0.22.0 / 0.32.0 — 只读角色沙箱结构化（spec
// `2026-11-23-dispatch-readonly-route-sandbox.md`）：0.32.0 起路由改由官方
// defaultModel 统一决定；沙箱仍由 readonlySandbox 按子会话的 preset 记录
// （header.agentPreset / agent-preset/selected 事件）收窄，不再靠 label 字面前缀。

test('0.22.0/0.25.0: readonlySandbox defaults to the readonly and spike presets and rejects silent breakage', () => {
  const resolved = resolveConfig({})
  assert.deepEqual(DEFAULT_READONLY_SANDBOX_PRESETS, ['dispatch-readonly', 'dispatch-spike'])
  assert.deepEqual(resolved.readonlySandbox, {
    enabled: true,
    presets: ['dispatch-readonly', 'dispatch-spike'],
    mode: 'read-only',
  })
  assert.equal(resolveConfig({ readonlySandbox: { enabled: false } }).readonlySandbox.enabled, false)
  assert.deepEqual(
    resolveConfig({ readonlySandbox: { presets: ['other-preset'], mode: 'workspace-write' } }).readonlySandbox,
    { enabled: true, presets: ['other-preset'], mode: 'workspace-write' },
    'the preset list and target mode are configurable for other readonly roles')

  assert.throws(() => resolveConfig({ readonlySandbox: 42 }), /readonlySandbox must be an object/)
  assert.throws(() => resolveConfig({ readonlySandbox: { enabled: 'yes' } }), /readonlySandbox\.enabled must be a boolean/)
  assert.throws(() => resolveConfig({ readonlySandbox: { presets: [] } }), /readonlySandbox\.presets/)
  assert.throws(() => resolveConfig({ readonlySandbox: { presets: 'dispatch-readonly' } }), /readonlySandbox\.presets/)
  assert.throws(() => resolveConfig({ readonlySandbox: { presets: ['  '] } }), /readonlySandbox\.presets/)
  assert.throws(() => resolveConfig({ readonlySandbox: { mode: 'readonly' } }), /readonlySandbox\.mode/,
    'a misspelled mode must fail loudly instead of silently disabling the narrowing')
})

/** 0.22.0 fixture: a child session with a preset record and an append log. */
function readonlyChild(id, parentId, { preset, events = [], appended = [], cwd, restrictions = [] } = {}) {
  const child = {
    id,
    restrictions,
    session: {
      id,
      header: {
        origin: 'subagent', parentSession: parentId, delegationDepth: 1,
        ...(cwd === undefined ? {} : { cwd }),
        ...(preset === undefined ? {} : { agentPreset: preset }),
      },
      snapshotEvents: () => [{ type: 'subagent/descriptor', data: { label: `只读评审：${id}` } }, ...events],
      append(type, data) { appended.push({ type, data }) },
    },
    // 0.30.0: Agent-scoped restrict mock, like `harness.main`, so visibility and
    // role deny layers can install regardless of the preset/label mismatch.
    ctx: {
      tools: {
        restrict(filter) {
          const record = { agent: child, filter, disposed: 0 }
          restrictions.push(record)
          return () => { record.disposed += 1 }
        },
      },
    },
  }
  return child
}

test('0.22.0: a child composed from dispatch-readonly is narrowed at creation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-readonly-sandbox-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })

    const appended = []
    h.created(readonlyChild('child-rs-1', 'parent-rs', { preset: 'dispatch-readonly', appended }))

    assert.deepEqual(appended, [{ type: 'sandbox/mode', data: { mode: 'read-only' } }],
      'the structural preset key appends exactly one narrowing event')
    const row = readRows(log).find(entry => entry.kind === 'readonly-sandbox')
    assert.equal(row.decision, 'applied')
    assert.equal(row.mode, 'read-only')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.25.0: a child composed from dispatch-spike is narrowed the same way', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-spike-sandbox-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })

    const appended = []
    h.created(readonlyChild('child-spike-1', 'parent-spike', { preset: 'dispatch-spike', appended }))

    assert.deepEqual(appended, [{ type: 'sandbox/mode', data: { mode: 'read-only' } }],
      'the spike preset is narrowed too: with a shell, the sandbox is its only write constraint')
    const row = readRows(log).find(entry => entry.kind === 'readonly-sandbox')
    assert.equal(row.decision, 'applied')
    assert.equal(row.mode, 'read-only')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.22.0: the preset record falls back to the agent-preset/selected event', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const appended = []
  h.created(readonlyChild('child-rs-2', 'parent-rs', {
    events: [{ type: 'agent-preset/selected', data: { agentPreset: 'dispatch-readonly' } }],
    appended,
  }))

  assert.deepEqual(appended, [{ type: 'sandbox/mode', data: { mode: 'read-only' } }],
    'the durable event identifies the preset when the header does not carry it')
})

test('0.22.0: other presets and inherited compositions are not narrowed', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)

  const appended = []
  h.created(readonlyChild('child-rs-3a', 'parent-rs', { preset: 'standard', appended }))
  h.created(readonlyChild('child-rs-3b', 'parent-rs', { appended }))

  assert.equal(appended.length, 0,
    'only listed presets are narrowed; inherited children keep the delegation default')
})

test('0.22.0: an already narrowed session adds no duplicate event', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-readonly-already-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const h = harness()
    plugin.apply(h.ctx, { log })

    const appended = []
    h.created(readonlyChild('child-rs-4', 'parent-rs', {
      preset: 'dispatch-readonly',
      events: [{ type: 'sandbox/mode', data: { mode: 'read-only' } }],
      appended,
    }))

    assert.equal(appended.length, 0, 'idempotent against the coexisting model-pin write path')
    const row = readRows(log).find(entry => entry.kind === 'readonly-sandbox')
    assert.equal(row.decision, 'suppressed')
    assert.equal(row.reason, 'already')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.22.0: root agents and a disabled section are never narrowed', () => {
  const h = harness()
  plugin.apply(h.ctx, quiet)
  const appended = []
  h.created({
    id: 'root-rs',
    session: {
      id: 'root-rs', header: { origin: 'root' },
      snapshotEvents: () => [], append: (type, data) => appended.push({ type, data }),
    },
  })
  assert.equal(appended.length, 0, 'narrowing is a child-only mechanism')

  const off = harness()
  plugin.apply(off.ctx, { ...quiet, readonlySandbox: { enabled: false } })
  const offAppended = []
  off.created(readonlyChild('child-rs-5', 'parent-rs', { preset: 'dispatch-readonly', appended: offAppended }))
  assert.equal(offAppended.length, 0, 'readonlySandbox.enabled:false registers nothing')
})

test('0.22.0/0.24.0/0.25.0/0.26.0/waveWait/executor: the default text grew by a bounded amount', (t) => {
  // 0.21.0 实测基线：六条规则 3326 字符 + footer 702 字符。0.22.0 只改规则 1 的
  // 括号注与 footer 末两句（前缀 → preset 的归属改词），增量 22；0.24.0 在规则 4
  // 加一句工具消歧（产出物判定 + 评审修复批例外 + 拿不准走 subagent），增量约
  // 155。0.25.0 删掉 footer 的 label 前缀强制句（净减 47）并在规则 1 换成 spike
  // 半句，累计增量回落到 141。0.26.0 在规则 5 增补「提交前不得清理 dispatch/」，
  // 增量约 160；0.30.0 executor 在规则 1 补普通批默认 subagent_exec / 特殊能力回退
  // standard 一句（+113）。0.33.0 在规则 1/2/4 追加根上下文与回执预算约 +394，
  // 累计增量 994；区间上下界留出措辞微调余量，超出时把实际增量报进失败信息。
  const body = DEFAULT_RULES.reduce((sum, rule) => sum + rule.length, 0)
  const delta = (body - 3326) + (DEFAULT_FOOTER.length - 702)
  t.diagnostic(`DEFAULT_RULES ${body} 字符 / footer ${DEFAULT_FOOTER.length} 字符 / 累计增量 ${delta}`)
  assert.ok(delta >= 850 && delta <= 1100,
    `text delta is ${delta} characters (0.21.0 baseline = 3326 body + 702 footer; 0.22.0 grew 22, 0.24.0 grew ~155, 0.25.0 shrank the footer, 0.26.0 grew ~160, 0.29.0 waveWait grew rule 3, 0.30.0 executor grew rule 1 by 113, 0.33.0 root-context pass grew rules 1/2/4 by ~394)`)
  assert.equal(DEFAULT_RULES.length, 6, 'the binding lands inside existing rules, never a seventh clause')
})

// ---------------------------------------------------------------------------
function call(turn, name, args, id) {
  return { type: 'tool/call', data: { turn, step: 1, callId: id ?? `call-${turn}-${name}`, name, arguments: JSON.stringify(args ?? {}) } }
}

/** One committed `tool/result` record; `isError` marks a refused call. */
function result(turn, callId, isError) {
  return { type: 'tool/result', data: { turn, step: 1, message: { isError, toolCallId: callId, content: [] } } }
}

/** 0.13.0: write `<cwd>/dispatch/protocol.json` (the project-switch marker). */
function writeProjectMarker(cwd, body) {
  mkdirSync(join(cwd, 'dispatch'), { recursive: true })
  writeFileSync(join(cwd, 'dispatch', 'protocol.json'), body)
}

/**
 * 0.16.0: opt a fixture cwd into the full discipline. Since 0.16.0 a cwd with no
 * marker resolves to `auto`, so every case that asserts full-mode guard or
 * observation behaviour must say so explicitly.
 * @param cwd - the fixture working directory.
 * @returns the same cwd, for use inline in `h.main(...)`.
 */
function fullProject(cwd) {
  writeProjectMarker(cwd, '{"mode":"full"}')
  return cwd
}

/** Read a decision log as parsed rows. */
function readRows(path) {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row))
}

/** One committed `assistant/message` record: the model's prose for a step. */
function assistantMessage(turn, text) {
  return {
    type: 'assistant/message',
    data: {
      turn,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } },
    },
  }
}

/** One `agent/inbox/spliced` record: a child report delivered into the parent. */
function splice(childId, target = 'next-step') {
  return {
    type: 'agent/inbox/spliced',
    data: { target, inserted: [{ role: 'user', content: [{ type: 'text', text: `Agent ${childId} sent a message: 完成` }] }] },
  }
}

/**
 * One `user/message` settle notice (D1): the runtime-owned report a parent sees
 * when a child settles. Closing-message children produce this and no splice.
 */
function settleNotice(childId) {
  const source = {
    kind: 'subagent-settled', form: 'notice', summary: '子代理已完成', stopReason: 'completed', senderSessionId: childId,
  }
  return {
    type: 'user/message',
    data: {
      message: { role: 'user', content: [{ type: 'text', text: '子代理已完成' }] },
      source,
    },
  }
}

/**
 * 0.14.0: invoke the registered `/dispatch` command's handler.
 * @param h - the harness that applied the plugin.
 * @param rawInput - the raw argument string the host passes to the handler.
 * @param agent - the agent scope the command runs in (may be undefined).
 * @returns the handler result `{ kind, text }`.
 */
function runCommand(h, rawInput, agent) {
  const definition = h.commands[0]
  assert.equal(definition?.name, 'dispatch', 'the /dispatch command must be registered')
  return definition.handler({ agent, rawInput })
}

/**
 * 0.27.0: the single `AgentToolRegistry` the plugin included.
 * @param h - the harness that applied the plugin.
 * @returns the real registry instance.
 */
function registryOf(h) {
  const registry = h.included.find(candidate => candidate instanceof AgentToolRegistry
    && candidate.get('dispatch_upgrade_full') !== undefined)
  assert.ok(registry, 'the upgrade tool registry is a real included AgentToolRegistry')
  return registry
}

/**
 * 0.29.0: the independent `dispatch_collect` registry included by waveWait.
 * @param h - the harness that applied the plugin.
 * @returns the real `AgentToolRegistry` carrying `dispatch_collect`.
 */
function collectRegistryOf(h) {
  const registry = h.included.find(candidate => candidate instanceof AgentToolRegistry
    && candidate.get('dispatch_collect') !== undefined)
  assert.ok(registry, 'the waveWait collect registry is a real included AgentToolRegistry')
  return registry
}

/** Build a fake host context: prompt registry, tools guard, agents registry, event bus. */
function harness(options = {}) {
  const sections = []
  /** 0.13.0: the registered sections as-is (`text` may be a function). */
  const rawSections = []
  /** Registered `ctx.tools.guard(fn)` functions, in registration order. */
  const guards = []
  /**
   * 0.27.0: `ctx.tools.include(registry)` records the registries it receives.
   * The harness deliberately exposes NO `ctx.tools.register`: the plugin must
   * not fall back to unconditional registration (spec §6.2/§6.9).
   */
  const included = []
  /** 0.14.0: definitions registered through `ctx.inject(['commands'], …)`. */
  const commands = []
  const events = new Map()
  const agents = new Map()
  const agentHooks = new Map()
  /** 0.29.0: fake scoped `tools.restrict` calls, one record per restriction. */
  const restrictions = []
  /** Effect disposers collected for the explicit unload tests. */
  const disposers = []
  /** Optional services served by `ctx.get(name)` (for example `subagents`). */
  const services = { ...(options.services ?? {}) }
  /** Diagnostics the plugin emitted through `ctx.logger.warn`. */
  const warnings = []

  const ctx = {
    systemPrompt: {
      section(section) {
        rawSections.push(section)
        // 0.13.0: project switch turns `text` into `(context) => string`. The
        // default context has no session cwd, so the section evaluates to
        // `config.text` — every pre-0.13.0 `h.sections[i].text` assertion keeps
        // reading a string. New cases call `h.rawSections[i].text({ agent })`.
        sections.push({
          ...section,
          text: typeof section.text === 'function' ? section.text({}) : section.text,
        })
        return () => {}
      },
    },
    // 0.9.0 write guard: `guard(fn)` is sync and returns a disposer.
    tools: {
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    // 0.27.0: the upgrade tool arrives through an included AgentToolRegistry.
    // `register` is absent on purpose: a fallback call would throw and the
    // plugin must catch it and abandon only the upgrade tool.
    include(registry) {
      if (options.includeThrows === true
        || (typeof options.includeThrows === 'function' && options.includeThrows(registry))) {
        throw new Error('host refused the registry')
      }
      included.push(registry)
      return () => {}
    },
  },
  agents: { get: id => agents.get(id), list: () => [...agents.values()] },
  get(service) { return services[service] },
  logger: { warn: (...args) => warnings.push(args.join(' ')) },
    on(name, listener) {
      const list = events.get(name) ?? []
      list.push(listener)
      events.set(name, list)
      return () => {}
    },
    effect(run) {
      const result = run()
      if (typeof result === 'function') disposers.push(result)
      return result
    },
  }

  // 0.14.0 optional-service injection: the plugin registers `/dispatch` through
  // `ctx.inject(['commands'], …)`. The default harness exposes it and calls back
  // with a child context whose `commands.register` records the definition. Two
  // host shapes are testable: `inject: false` (no inject at all) and
  // `injectCallsBack: false` (service missing, so the callback never runs).
  if (options.inject !== false) {
    ctx.inject = (services, callback) => {
      if (options.injectCallsBack === false) return undefined
      return callback({
        commands: {
          register(definition) {
            commands.push(definition)
            return () => {}
          },
        },
        effect(run) {
          return run()
        },
      })
    }
  }

  /** Record one delivered message, flattening content blocks to `text`. */
  const record = (messages) => (message) => {
    const text = typeof message?.text === 'string'
      ? message.text
      : (message?.content ?? []).map(block => block?.text ?? '').join('')
    messages.push({ ...message, text })
  }

  return {
    ctx,
    sections,
    rawSections,
    guards,
    /** 0.27.0: registries passed to `ctx.tools.include`, in order. */
    included,
    restrictions,
    disposers,
    services,
    /** Diagnostics written through `ctx.logger.warn`. */
    warnings,
    /** 0.14.0: definitions registered through the optional `commands` service. */
    commands,
    /**
     * Replay one tool call through every registered guard. The host rejects a
     * call on the first non-empty string; `undefined` means the call proceeds.
     * @param exec - `{ agent?, name?, arguments? }`.
     * @returns the rejection text, or undefined.
     */
    guard(exec) {
      for (const fn of guards) {
        const verdict = fn(exec)
        if (typeof verdict === 'string' && verdict !== '') return verdict
      }
      return undefined
    },
    parent(id) {
      const messages = []
      const agent = { id, messages, followup: record(messages), steer: record(messages) }
      agents.set(id, agent)
      return agent
    },
    child(id, parentId, label, sessionEvents = []) {
      return {
        id,
        session: {
          header: { origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
          snapshotEvents: () => [{ type: 'subagent/descriptor', data: { label } }, ...sessionEvents],
        },
      }
    },
    /**
     * A live top-level agent with its own hook scope and session log.
     * `sessionId` defaults to `id`; pass a distinct value to model a host where
     * the agent handle and the session it belongs to are not the same string.
     * `cwd` and `createdAt` live on `session.header` — the only place the 0.3
     * Session exposes them. `cwd` feeds the observation rows and the
     * write-policy path judgement (absent = observation skips and the guard
     * cannot resolve control-plane prefixes); `createdAt` is the session start
     * the override freshness check compares against, defaulting to now.
     */
    main(id, sessionEvents = [], header = {}, sessionId = id, cwd, createdAt = Date.now()) {
      const messages = []
      const hooks = new Map()
      const agent = {
        id,
        messages,
        inbox: { nextStep: [], nextTurn: [] },
        session: {
          id: sessionId,
          header: {
            origin: header.origin,
            parentSession: header.parentSession,
            delegationDepth: header.origin === 'subagent' ? 1 : 0,
            cwd,
            createdAt,
          },
          snapshotEvents: () => sessionEvents,
        },
        ctx: {
          on(name, listener) {
            const list = hooks.get(name) ?? []
            list.push(listener)
            hooks.set(name, list)
            return () => {}
          },
          tools: {
            restrict(filter) {
              const record = { agent, filter, disposed: 0 }
              restrictions.push(record)
              return () => { record.disposed += 1 }
            },
          },
          effect(run) {
            return run()
          },
        },
        steer: record(messages),
        inject: record(messages),
        followup: record(messages),
      }
      agentHooks.set(agent, hooks)
      agents.set(sessionId, agent)
      return agent
    },
    created(agent) {
      for (const listener of events.get('agent/created') ?? []) listener({ agent })
    },
    emitInbox(agent, message) {
      for (const listener of agentHooks.get(agent)?.get('agent/inbox/inserted') ?? []) listener({ message })
    },
    disposed(agent) {
      for (const listener of events.get('agent/disposed') ?? []) listener({ agent })
    },
    unload() {
      for (let i = disposers.length - 1; i >= 0; i -= 1) disposers[i]()
    },
    /** Fire the global `session/event` listeners for one session event. */
    sessionEvent(session, event) {
      for (const listener of events.get('session/event') ?? []) listener(session, event)
    },
    /**
     * Fire the `agent/pre-step` waterfall for one Agent. Every listener gets a
     * `next` that yields the unchanged decision, so a middleware that swallows
     * the chain would be observable as a missing decision.
     * @param agent - the Agent whose step is being prepared.
     * @returns the listener results, in registration order.
     */
    async preStep(agent) {
      const results = []
      for (const listener of events.get('agent/pre-step') ?? []) {
        results.push(await listener(
          { agent, signal: new AbortController().signal },
          async () => ({ kind: 'accept' }),
        ))
      }
      return results
    },
    ended(info) {
      for (const listener of events.get('subagent/end') ?? []) listener(info)
    },
    /** Fire the agent-scoped `agent/turn-stopping` hook for one turn. */
    turnStopping(agent, turn) {
      for (const listener of agentHooks.get(agent)?.get('agent/turn-stopping') ?? []) {
        listener({ agent, turn, signal: new AbortController().signal })
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 0.29.0 — full 档结构性降本：阶段 A `dispatch_collect` + 隐藏 `wait_agent`

/** Create a project marker for one waveWait fixture. */
function waveWaitProject(dir, mode) {
  const cwd = join(dir, mode)
  mkdirSync(cwd, { recursive: true })
  writeProjectMarker(cwd, JSON.stringify({ mode }))
  return cwd
}

/** A deferred promise for deterministic wait races (no real sleeps). */
function waveWaitDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Default subagent-tree service double. */
function waveWaitSubagents(overrides = {}) {
  const calls = { rootOf: [], waitForTreeWork: [] }
  const service = {
    rootOf(agent) {
      calls.rootOf.push(agent)
      return agent
    },
    waitForTreeWork(root) {
      calls.waitForTreeWork.push(root)
      return Promise.resolve(false)
    },
    ...overrides,
  }
  return { service, calls }
}

/**
 * Build one full-root fixture whose collect registry is ready to call.
 * The returned `wait` service resolves only through the deferreds in `waits`.
 */
function waveWaitCollectFixture(dir, name, { mode = 'full', applyConfig = quiet, service } = {}) {
  const cwd = join(dir, name)
  mkdirSync(cwd, { recursive: true })
  if (mode !== null) writeProjectMarker(cwd, JSON.stringify({ mode }))
  const h = harness()
  const waits = []
  const subagents = {
    rootOf(agent) { return agent },
    waitForTreeWork(root) {
      const deferred = waveWaitDeferred()
      waits.push({ root, deferred })
      return deferred.promise
    },
    ...(service ?? {}),
  }
  h.services.subagents = subagents
  const root = h.main(`s-ww-${name}`, [], {}, `s-ww-${name}`, cwd)
  plugin.apply(h.ctx, applyConfig)
  const registry = collectRegistryOf(h)
  const definition = registry.get('dispatch_collect', root)
  return { cwd, h, root, registry, definition, waits, subagents }
}

test('waveWait/executor: config defaults, explicit values and malformed sections', () => {
  assert.deepEqual(resolveConfig({}).waveWait, { enabled: true })
  assert.deepEqual(resolveConfig({ waveWait: {} }).waveWait, { enabled: true })
  assert.deepEqual(resolveConfig({ waveWait: { enabled: false } }).waveWait, { enabled: false })
  assert.deepEqual(resolveConfig({ waveWait: { enabled: true } }).waveWait, { enabled: true })
  for (const bad of [null, 42, 'on', [], true]) {
    assert.throws(() => resolveConfig({ waveWait: bad }), /waveWait must be an object/)
  }
  for (const bad of ['yes', 1, null, {}, []]) {
    assert.throws(() => resolveConfig({ waveWait: { enabled: bad } }), /waveWait\.enabled must be a boolean/)
  }

  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-off-'))
  try {
    const cwd = waveWaitProject(dir, 'full')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    plugin.apply(h.ctx, { ...quiet, waveWait: { enabled: false } })
    const root = h.main('s-ww-disabled', [], {}, 's-ww-disabled', cwd)
    h.created(root)
    assert.equal(h.included.length, 1, 'waveWait.enabled:false includes only the upgrade registry')
    assert.equal(h.included.some(registry => registry.get('dispatch_collect') !== undefined), false)
    assert.equal(waitRestrictions(h).length, 0, 'the disabled mechanism never restricts wait_agent')
    assert.equal(visibilityRestrictions(h).length, 0, 'a full root stays visible without a visibility deny')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: rule 3 carries collect and degradation; AUTO_TEXT and custom rules stay untouched', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text
  assert.match(text, /同一波独立委派一起发出/)
  assert.match(text, /只剩等待时调用一次 `dispatch_collect`/)
  assert.match(text, /工具不可用时直接结束回合等完成事件/)
  assert.match(text, /正常生效时 full 根代理工具表没有 `wait_agent`/)
  assert.match(text, /即使降级恢复了旧工具，也不得用它或 shell sleep 连续轮询/)
  assert.match(DEFAULT_RULES[2], /dispatch_collect/)
  assert.match(DEFAULT_RULES[2], /wait_agent/)
  assert.match(BUSINESS_RULES[2], /同一波独立委派一起发出/)
  assert.match(BUSINESS_RULES[2], /dispatch_collect/)
  assert.match(BUSINESS_RULES[2], /wait_agent/)
  assert.doesNotMatch(AUTO_TEXT, /dispatch_collect|wait_agent/,
    'AUTO_TEXT remains byte-identical and names no full-only collect mechanism')

  const custom = resolveConfig({ rules: ['自定义规则'], footer: '自定义收尾' })
  assert.deepEqual(custom.rules, ['自定义规则'])
  assert.match(custom.text, /自定义规则/)
  assert.doesNotMatch(custom.text, /dispatch_collect/)
  const ch = harness()
  plugin.apply(ch.ctx, { rules: ['自定义规则'], footer: '自定义收尾' })
  assert.match(ch.sections[0].text, /自定义规则/)
  assert.doesNotMatch(ch.sections[0].text, /dispatch_collect/)
})

test('waveWait/executor: visible only to full roots, then installs exactly one wait_agent deny', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-visible-'))
  try {
    const cwds = {
      full: waveWaitProject(dir, 'full'),
      auto: waveWaitProject(dir, 'auto'),
      off: waveWaitProject(dir, 'off'),
      shadow: waveWaitProject(dir, 'shadow'),
    }
    const h = harness()
    const fake = waveWaitSubagents()
    h.services.subagents = fake.service
    const history = {
      full: h.main('s-ww-hist-full', [], {}, 's-ww-hist-full', cwds.full),
      auto: h.main('s-ww-hist-auto', [], {}, 's-ww-hist-auto', cwds.auto),
      off: h.main('s-ww-hist-off', [], {}, 's-ww-hist-off', cwds.off),
      shadow: h.main('s-ww-hist-shadow', [], {}, 's-ww-hist-shadow', cwds.shadow),
      child: h.main('s-ww-hist-child', [], { origin: 'subagent', parentSession: 's-ww-hist-full' },
        's-ww-hist-child', cwds.full),
    }
    plugin.apply(h.ctx, quiet)
    const registry = collectRegistryOf(h)
    assert.equal(registry.get('dispatch_collect', history.full)?.name, 'dispatch_collect',
      'a historical full root sees collect immediately')
    for (const key of ['auto', 'off', 'shadow', 'child']) {
      assert.equal(registry.get('dispatch_collect', history[key]), undefined,
        `${key} must not see dispatch_collect`)
    }
    const waitDenies = waitRestrictions(h)
    assert.equal(waitDenies.length, 1, 'only the full root gets one wait_agent deny')
    assert.equal(waitDenies[0].agent, history.full)
    assert.deepEqual(waitDenies[0].filter, { deny: ['wait_agent'] })
    assert.equal(visibilityRestrictions(h, history.full).length, 0,
      'a full root carries no subagent_exec visibility deny')
    for (const key of ['auto', 'off', 'shadow', 'child']) {
      assert.equal(visibilityRestrictions(h, history[key]).length, 1,
        `${key} gets exactly one subagent_exec visibility deny`)
    }
    assert.equal(fake.calls.rootOf.includes(history.child), false,
      'created subagents are excluded before rootOf is consulted')
    assert.equal(fake.calls.waitForTreeWork.length, 0, 'visibility refresh never starts a wait')

    const createdRoot = h.main('s-ww-created-full', [], {}, 's-ww-created-full', cwds.full)
    h.created(createdRoot)
    assert.equal(registry.get('dispatch_collect', createdRoot)?.name, 'dispatch_collect')
    const waitDeniesAfterCreate = waitRestrictions(h)
    assert.equal(waitDeniesAfterCreate.length, 2)
    assert.equal(waitDeniesAfterCreate[1].agent, createdRoot)
    assert.equal(visibilityRestrictions(h, createdRoot).length, 0,
      'a created full root carries no visibility deny')
    const createdChild = h.main('s-ww-created-child', [],
      { origin: 'subagent', parentSession: 's-ww-created-full' }, 's-ww-created-child', cwds.full)
    h.created(createdChild)
    assert.equal(registry.get('dispatch_collect', createdChild), undefined)
    assert.equal(waitRestrictions(h).length, 2, 'a subagent never installs collect or a wait_agent deny')
    assert.equal(visibilityRestrictions(h, createdChild).length, 1,
      'a created subagent still gets the default subagent_exec visibility deny')
    assert.equal(fake.calls.rootOf.includes(createdChild), false,
      'created subagents are excluded before rootOf is consulted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait/executor: repeated refresh is idempotent and never double-sets or double-restricts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-idem-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const cwd = waveWaitProject(dir, 'full')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const root = h.main('s-ww-idem', [], {}, 's-ww-idem', cwd)
    plugin.apply(h.ctx, { log })
    const registry = collectRegistryOf(h)
    assert.equal(registry.get('dispatch_collect', root)?.name, 'dispatch_collect')
    assert.equal(waitRestrictions(h).length, 1)
    assert.equal(visibilityRestrictions(h).length, 0)
    let setCalls = 0
    const originalSet = registry.set.bind(registry)
    registry.set = (...args) => {
      setCalls += 1
      return originalSet(...args)
    }
    await h.preStep(root)
    await h.preStep(root)
    h.created(root)
    h.sessionEvent({ id: 's-ww-idem' }, { type: 'agent-preset/selected', data: { agentPreset: 'other' } })
    assert.equal(setCalls, 0, 'same target state performs no registry.set')
    assert.equal(waitRestrictions(h).length, 1, 'the deny is installed once')
    assert.equal(waitRestrictions(h)[0].disposed, 0, 'no disposer ran while still active')
    const rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => row.decision), ['applied'])
    assert.equal(h.warnings.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait/executor: losing waitForTreeWork after apply restores, logs unavailable once and reapplies on recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-capability-loss-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const cwd = waveWaitProject(dir, 'full')
    const h = harness()
    const fake = waveWaitSubagents()
    h.services.subagents = fake.service
    const root = h.main('s-ww-loss', [], {}, 's-ww-loss', cwd)
    plugin.apply(h.ctx, { log })
    const registry = collectRegistryOf(h)
    assert.equal(registry.get('dispatch_collect', root)?.name, 'dispatch_collect')
    assert.equal(waitRestrictions(h).length, 1)
    assert.equal(waitRestrictions(h)[0].disposed, 0)

    const originalWait = fake.service.waitForTreeWork
    delete fake.service.waitForTreeWork
    await h.preStep(root)
    assert.equal(registry.get('dispatch_collect', root), undefined,
      'losing waitForTreeWork hides collect')
    assert.equal(waitRestrictions(h)[0].disposed, 1,
      'the saved deny disposer runs exactly once')
    let rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => [row.decision, row.reason]), [
      ['applied', undefined],
      ['restored', 'waitForTreeWork-unavailable'],
      ['unavailable', 'waitForTreeWork-unavailable'],
    ])
    assert.equal(h.warnings.filter(line => /waitForTreeWork-unavailable/.test(line)).length, 1)

    await h.preStep(root)
    await h.preStep(root)
    assert.equal(waitRestrictions(h).length, 1, 'repeated preStep installs no restriction')
    assert.equal(waitRestrictions(h)[0].disposed, 1, 'repeated preStep disposes nothing again')
    rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.equal(rows.length, 3, 'repeated refresh repeats no decision rows')
    assert.equal(h.warnings.filter(line => /waitForTreeWork-unavailable/.test(line)).length, 1,
      'repeated refresh repeats no warning')

    fake.service.waitForTreeWork = originalWait
    await h.preStep(root)
    assert.equal(registry.get('dispatch_collect', root)?.name, 'dispatch_collect',
      'recovered capability reapplies collect')
    assert.equal(waitRestrictions(h).length, 2, 'recovery installs exactly one new restriction')
    assert.equal(waitRestrictions(h)[1].disposed, 0)
    rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => row.decision), ['applied', 'restored', 'unavailable', 'applied'])
    assert.equal(h.warnings.filter(line => /waitForTreeWork-unavailable/.test(line)).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait/executor: /dispatch mode switches restore and reapply while preserving wait_agent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-modes-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const cwd = waveWaitProject(dir, 'full')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const root = h.main('s-ww-modes', [], {}, 's-ww-modes', cwd)
    plugin.apply(h.ctx, { log })
    const registry = collectRegistryOf(h)

    const auto = runCommand(h, 'auto', root)
    assert.equal(auto.kind, 'success')
    assert.equal(registry.get('dispatch_collect', root), undefined, 'auto hides collect')
    assert.equal(waitRestrictions(h).length, 1)
    assert.equal(waitRestrictions(h)[0].disposed, 1, 'auto disposes the exact wait deny restriction')
    assert.equal(visibilityRestrictions(h, root).length, 1,
      'auto installs the subagent_exec visibility deny')
    assert.equal(visibilityRestrictions(h, root)[0].disposed, 0)
    let rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => row.decision), ['applied', 'restored'])
    assert.equal(rows[1].reason, 'project-auto')

    const full = runCommand(h, 'full', root)
    assert.equal(full.kind, 'success')
    assert.equal(registry.get('dispatch_collect', root)?.name, 'dispatch_collect', 'full reapplies collect')
    assert.equal(waitRestrictions(h).length, 2)
    assert.equal(waitRestrictions(h)[1].disposed, 0)
    assert.equal(visibilityRestrictions(h, root).length, 1,
      'full lifts the saved visibility deny without adding another')
    assert.equal(visibilityRestrictions(h, root)[0].disposed, 1)
    const again = runCommand(h, 'full', root)
    assert.equal(again.kind, 'success')
    assert.equal(waitRestrictions(h).length, 2, 'repeating full does not stack another wait deny')
    assert.equal(visibilityRestrictions(h, root).length, 1,
      'repeating full does not stack another visibility deny')
    rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => row.decision), ['applied', 'restored', 'applied'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait/executor: /dispatch init and the upgrade tool both use the composite refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-writes-'))
  try {
    const log = join(dir, 'upgrade.jsonl')
    const autoCwd = waveWaitProject(dir, 'auto')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const root = h.main('s-ww-upgrade', [], {}, 's-ww-upgrade', autoCwd)
    plugin.apply(h.ctx, { log })
    const collect = collectRegistryOf(h)
    assert.equal(collect.get('dispatch_collect', root), undefined, 'auto hides collect')
    assert.equal(waitRestrictions(h).length, 0)
    assert.equal(visibilityRestrictions(h, root).length, 1,
      'auto installs the default subagent_exec visibility deny')
    assert.equal(visibilityRestrictions(h, root)[0].disposed, 0)
    const upgrade = registryOf(h).get('dispatch_upgrade_full', root)
    assert.ok(upgrade, 'auto still exposes the upgrade tool')
    const text = await upgrade.execute({ confirmed: true }, { agent: root })
    assert.match(text, /已切换为 full/)
    assert.equal(collect.get('dispatch_collect', root)?.name, 'dispatch_collect',
      'the upgrade write refreshes collect immediately')
    assert.equal(waitRestrictions(h).length, 1)
    assert.deepEqual(waitRestrictions(h)[0].filter, { deny: ['wait_agent'] })
    assert.equal(waitRestrictions(h)[0].disposed, 0)
    assert.equal(visibilityRestrictions(h, root).length, 1,
      'the upgrade write lifts the saved visibility deny')
    assert.equal(visibilityRestrictions(h, root)[0].disposed, 1)
    assert.equal(registryOf(h).get('dispatch_upgrade_full', root), undefined)

    const log2 = join(dir, 'init.jsonl')
    const initCwd = join(dir, 'init-project')
    mkdirSync(initCwd, { recursive: true })
    const h2 = harness()
    h2.services.subagents = waveWaitSubagents().service
    const root2 = h2.main('s-ww-init', [], {}, 's-ww-init', initCwd)
    plugin.apply(h2.ctx, { log: log2 })
    const collect2 = collectRegistryOf(h2)
    assert.equal(collect2.get('dispatch_collect', root2), undefined, 'an uninitialized auto project hides collect')
    const init = runCommand(h2, 'init', root2)
    assert.equal(init.kind, 'success', init.text)
    assert.equal(collect2.get('dispatch_collect', root2)?.name, 'dispatch_collect',
      '/dispatch init refreshes the full root through the composite refresh')
    assert.equal(waitRestrictions(h2).length, 1)
    assert.equal(visibilityRestrictions(h2, root2).length, 1)
    assert.equal(visibilityRestrictions(h2, root2)[0].disposed, 1,
      '/dispatch init lifts the auto visibility deny')
    assert.equal(readRows(log2).filter(row => row.kind === 'wave-wait' && row.decision === 'applied').length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait/executor: unload and agent disposal clean visibility, deny disposers and records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-cleanup-'))
  try {
    const cwd = waveWaitProject(dir, 'full')
    const log = join(dir, 'unload.jsonl')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const root = h.main('s-ww-unload', [], {}, 's-ww-unload', cwd)
    plugin.apply(h.ctx, { log })
    const registry = collectRegistryOf(h)
    assert.equal(registry.get('dispatch_collect', root)?.name, 'dispatch_collect')
    h.unload()
    assert.equal(waitRestrictions(h).length, 1)
    assert.equal(waitRestrictions(h)[0].disposed, 1, 'unload restores the saved restriction once')
    assert.equal(registry.get('dispatch_collect', root), undefined, 'unload hides collect')
    const rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => row.decision), ['applied', 'restored'])
    assert.equal(rows[1].reason, 'plugin-unload')

    const log2 = join(dir, 'dispose.jsonl')
    const h2 = harness()
    h2.services.subagents = waveWaitSubagents().service
    const root2 = h2.main('s-ww-dispose', [], {}, 's-ww-dispose', cwd)
    plugin.apply(h2.ctx, { log: log2 })
    const registry2 = collectRegistryOf(h2)
    assert.equal(registry2.get('dispatch_collect', root2)?.name, 'dispatch_collect')
    h2.disposed(root2)
    assert.equal(waitRestrictions(h2).length, 1)
    assert.equal(waitRestrictions(h2)[0].disposed, 1, 'agent disposal restores the saved restriction')
    assert.equal(registry2.get('dispatch_collect', root2), undefined, 'agent disposal clears collect visibility')
    h2.disposed(root2)
    assert.equal(waitRestrictions(h2)[0].disposed, 1, 'a repeated disposal event is a no-op')
    const rows2 = readRows(log2).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows2.map(row => row.decision), ['applied', 'restored'])
    assert.equal(rows2[1].reason, 'agent-disposed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait/executor: missing subagents, rootOf, waitForTreeWork or restrict keeps old behavior', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-missing-'))
  try {
    const cases = [
      { name: 'no-service', expected: 'subagents-unavailable' },
      {
        name: 'no-rootOf',
        expected: 'rootOf-unavailable',
        service: { waitForTreeWork() { return Promise.resolve(false) } },
      },
      {
        name: 'no-wait',
        expected: 'waitForTreeWork-unavailable',
        service: { rootOf(agent) { return agent } },
      },
      {
        name: 'no-restrict',
        expected: 'restrict-unavailable',
        service: waveWaitSubagents().service,
        mutate(root) { delete root.ctx.tools },
      },
    ]
    for (const [index, entry] of cases.entries()) {
      const cwd = join(dir, entry.name)
      mkdirSync(cwd, { recursive: true })
      writeProjectMarker(cwd, '{"mode":"full"}')
      const log = join(dir, `${entry.name}.jsonl`)
      const h = harness()
      if (entry.service !== undefined) h.services.subagents = entry.service
      plugin.apply(h.ctx, { log })
      const registry = collectRegistryOf(h)
      const root = h.main(`s-ww-missing-${index}`, [], {}, `s-ww-missing-${index}`, cwd)
      entry.mutate?.(root)
      h.created(root)
      assert.equal(registry.get('dispatch_collect', root), undefined, `${entry.name}: collect stays hidden`)
      assert.equal(waitRestrictions(h).length, 0, `${entry.name}: wait_agent stays available`)
      const visibilityDenies = visibilityRestrictions(h, root)
      if (entry.expected === 'subagents-unavailable' || entry.expected === 'rootOf-unavailable') {
        assert.equal(visibilityDenies.length, 1,
          `${entry.name}: executor visibility stays hidden even when rootOf is unavailable`)
        assert.equal(visibilityDenies[0].disposed, 0)
        assert.equal(h.warnings.filter(line => /executor visibility unavailable/.test(line)).length, 1,
          `${entry.name}: visibility logs one diagnostic`)
      } else {
        assert.equal(visibilityDenies.length, 0,
          `${entry.name}: a provable full root needs no visibility deny`)
      }
      let rows = readRows(log).filter(row => row.kind === 'wave-wait')
      assert.equal(rows.length, 1, `${entry.name}: one unavailable decision`)
      assert.equal(rows[0].decision, 'unavailable')
      assert.equal(rows[0].reason, entry.expected)
      const waveWarnings = () => h.warnings.filter(line => /collect unavailable/.test(line))
      assert.equal(waveWarnings().length, 1, `${entry.name}: one wave diagnostic`)
      assert.match(waveWarnings()[0], new RegExp(entry.expected))
      await h.preStep(root)
      h.created(root)
      rows = readRows(log).filter(row => row.kind === 'wave-wait')
      assert.equal(rows.length, 1, `${entry.name}: repeated refresh repeats no decision log`)
      assert.equal(waveWarnings().length, 1, `${entry.name}: repeated refresh repeats no warning`)
      assert.equal(visibilityRestrictions(h, root).length,
        entry.expected === 'subagents-unavailable' || entry.expected === 'rootOf-unavailable' ? 1 : 0,
        `${entry.name}: repeated refresh never stacks visibility denies`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait/executor: registry register and include failures downgrade without touching wait_agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-registry-fail-'))
  try {
    const cwd = waveWaitProject(dir, 'full')
    const log = join(dir, 'register.jsonl')
    const originalRegister = AgentToolRegistry.prototype.register
    let h
    AgentToolRegistry.prototype.register = function register(tool) {
      if (tool?.name === 'dispatch_collect') throw new Error('register refused collect')
      return originalRegister.call(this, tool)
    }
    try {
      h = harness()
      h.services.subagents = waveWaitSubagents().service
      assert.doesNotThrow(() => plugin.apply(h.ctx, { log }))
    } finally {
      AgentToolRegistry.prototype.register = originalRegister
    }
    const root = h.main('s-ww-register-fail', [], {}, 's-ww-register-fail', cwd)
    h.created(root)
    assert.equal(h.included.some(registry => registry.get('dispatch_collect') !== undefined), false)
    assert.equal(waitRestrictions(h).length, 0, 'registration failure never restricts wait_agent')
    assert.equal(visibilityRestrictions(h).length, 0, 'a full root stays visible with no visibility deny')
    assert.equal(h.sections.length, 1, 'other mechanisms still register')
    assert.equal(h.guards.length, 1)
    let rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => [row.decision, row.reason]), [['unavailable', 'registry-unavailable']])
    assert.equal(h.warnings.filter(line => /collect tool unavailable/.test(line)).length, 1)
    await h.preStep(root)
    h.created(root)
    rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.equal(rows.length, 1, 'repeated refresh logs unavailable once')
    assert.equal(h.warnings.filter(line => /collect tool unavailable/.test(line)).length, 1)

    const log2 = join(dir, 'include.jsonl')
    const h2 = harness({
      includeThrows: registry => registry.get('dispatch_collect') !== undefined,
    })
    h2.services.subagents = waveWaitSubagents().service
    assert.doesNotThrow(() => plugin.apply(h2.ctx, { log: log2 }))
    const root2 = h2.main('s-ww-include-fail', [], {}, 's-ww-include-fail', cwd)
    h2.created(root2)
    assert.equal(h2.included.length, 1, 'only the upgrade registry was included')
    assert.equal(h2.included.some(registry => registry.get('dispatch_collect') !== undefined), false)
    assert.equal(waitRestrictions(h2).length, 0)
    assert.equal(visibilityRestrictions(h2).length, 0)
    rows = readRows(log2).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => [row.decision, row.reason]), [['unavailable', 'registry-unavailable']])
    assert.equal(h2.warnings.filter(line => /collect tool unavailable/.test(line)).length, 1)
    await h2.preStep(root2)
    h2.created(root2)
    rows = readRows(log2).filter(row => row.kind === 'wave-wait')
    assert.equal(rows.length, 1)
    assert.equal(h2.warnings.filter(line => /collect tool unavailable/.test(line)).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait/executor: a throwing restrict rolls collect back and leaves old behavior intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-restrict-fail-'))
  try {
    const cwd = waveWaitProject(dir, 'full')
    const log = join(dir, 'restrict.jsonl')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const root = h.main('s-ww-restrict-fail', [], {}, 's-ww-restrict-fail', cwd)
    let restrictCalls = 0
    root.ctx.tools = {
      restrict() {
        restrictCalls += 1
        throw new Error('deny refused')
      },
    }
    assert.doesNotThrow(() => plugin.apply(h.ctx, { log }))
    const registry = collectRegistryOf(h)
    assert.equal(registry.get('dispatch_collect', root), undefined,
      'failed restrict immediately rolls visibility back to hidden')
    assert.equal(restrictCalls, 1)
    let rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.deepEqual(rows.map(row => [row.decision, row.reason]), [['unavailable', 'restrict-failed']])
    assert.equal(h.warnings.filter(line => /restrict-failed/.test(line)).length, 1)
    await h.preStep(root)
    await h.preStep(root)
    assert.equal(restrictCalls, 1, 'repeated refresh with the same blocked capability retries nothing')
    assert.equal(registry.get('dispatch_collect', root), undefined)
    rows = readRows(log).filter(row => row.kind === 'wave-wait')
    assert.equal(rows.length, 1, 'the failed transition is logged once')
    assert.equal(h.warnings.filter(line => /restrict-failed/.test(line)).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: dispatch_collect schema is strict and render returns status only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-schema-'))
  try {
    const fixture = waveWaitCollectFixture(dir, 'schema')
    const definition = fixture.definition
    assert.ok(definition, 'the collect tool is visible to the full root')
    assert.deepEqual(definition.parameters, {
      type: 'object',
      properties: {
        timeout_ms: {
          type: 'integer',
          minimum: 10000,
          maximum: 3600000,
          description: 'Optional wait budget in milliseconds; defaults to 900000. Timeout never cancels children.',
        },
      },
      required: [],
      additionalProperties: false,
    })
    assert.deepEqual(validateJsonSchemaValue(definition.parameters, {}, 'args'), [])
    assert.deepEqual(validateJsonSchemaValue(definition.parameters, { timeout_ms: 10000 }, 'args'), [])
    assert.deepEqual(validateJsonSchemaValue(definition.parameters, { timeout_ms: 3600000 }, 'args'), [])
    assert.equal(definition.parameters.properties.timeout_ms.minimum, 10000)
    assert.equal(definition.parameters.properties.timeout_ms.maximum, 3600000)
    for (const bad of [
      { timeout_ms: 9999 },
      { timeout_ms: 3600001 },
      { timeout_ms: 1.5 },
      { timeout_ms: '10000' },
      { timeout_ms: 900000, extra: true },
      { unknown: true },
    ]) {
      const schemaViolation = validateJsonSchemaValue(definition.parameters, bad, 'args').length > 0
      let executeRejects = false
      if (!schemaViolation) {
        try {
          await fixture.definition.execute(bad, { agent: fixture.root, signal: new AbortController().signal })
        } catch (error) {
          executeRejects = /timeout_ms/.test(error.message)
        }
      }
      assert.ok(schemaViolation || executeRejects, `schema or execute rejects ${JSON.stringify(bad)}`)
    }
    assert.equal(fixture.waits.length, 0, 'invalid schema values never start a wait')
    assert.equal(definition.output.schema.type, 'object')
    assert.equal(definition.output.schema.additionalProperties, false)
    assert.deepEqual(definition.output.schema.properties.status.enum, ['settled', 'message', 'timeout', 'idle'])
    for (const status of ['settled', 'message', 'timeout', 'idle']) {
      const rendered = definition.output.render({}, { status })
      assert.equal(rendered.length, 1)
      assert.equal(rendered[0].type, 'text')
      assert.match(rendered[0].text, new RegExp(status))
      assert.equal(rendered[0].text.includes('子代理正文'), false, 'render returns no child body')
    }
    const messageText = definition.output.render({}, { status: 'message' })[0].text
    assert.match(messageText, /停止调用工具/, '0.30.2: the model must stop calling tools on a pending message')
    assert.match(messageText, /宿主把消息投递到上下文后再处理/,
      '0.30.2: a message pending in the inbox is not yet in the model context')
    assert.match(messageText, /不要立即再次调用 dispatch_collect/,
      '0.30.2: explicitly forbid the immediate collect retry that burned two empty steps')
    assert.doesNotMatch(messageText, /先处理该消息/, '0.30.2: the old impossible in-turn instruction is gone')
    assert.match(definition.description, /on message stop calling tools/i,
      '0.30.2: the tool description also says to stop calling tools on message')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: settled, idle and the default 15-minute timeout return only status', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-results-'))
  try {
    const fixture = waveWaitCollectFixture(dir, 'results')
    const { root, definition, waits } = fixture

    const settled = definition.execute({ timeout_ms: 10000 }, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 1)
    waits[0].deferred.resolve(true)
    assert.deepEqual(await settled, { status: 'settled' })

    const idle = definition.execute({ timeout_ms: 10000 }, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 2)
    waits[1].deferred.resolve(false)
    assert.deepEqual(await idle, { status: 'idle' })

    const timed = definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 3)
    let done = false
    timed.then(() => { done = true })
    t.mock.timers.tick(899999)
    await Promise.resolve()
    assert.equal(done, false, 'the default timeout is not shorter than 900000ms')
    t.mock.timers.tick(1)
    assert.deepEqual(await timed, { status: 'timeout' })
    assert.equal(done, true)
    assert.equal(waits[2].root, root, 'waitForTreeWork receives the exact current root')
    assert.equal(typeof fixture.subagents.cancel, 'undefined', 'timeout never cancels children')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: pending user/agent messages return message read-only, ready before listeners', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-pending-'))
  try {
    const fixture = waveWaitCollectFixture(dir, 'pending')
    const { root, definition, waits } = fixture
    let touched = 0
    for (const name of ['claim', 'remove', 'clear', 'splice']) {
      root.inbox[name] = () => { touched += 1 }
    }
    const userMessage = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'user' }] }
    root.inbox.nextTurn.push(userMessage)
    const first = await definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.deepEqual(first, { status: 'message' })
    assert.equal(waits.length, 0, 'pending input short-circuits before waitForTreeWork')
    assert.equal(root.inbox.nextTurn.length, 1)
    assert.equal(root.inbox.nextTurn[0], userMessage, 'the pending message stays in the inbox')

    root.inbox.nextTurn.length = 0
    const agentMessage = { role: 'user', source: { kind: 'agent-message' }, content: [] }
    root.inbox.nextStep.push(agentMessage)
    const second = await definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.deepEqual(second, { status: 'message' })
    assert.equal(waits.length, 0)
    assert.equal(root.inbox.nextStep[0], agentMessage)

    root.inbox.nextStep.length = 0
    const settledNotice = { role: 'user', source: { kind: 'subagent-settled' }, content: [] }
    root.inbox.nextStep.push(settledNotice)
    const third = definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 1, 'subagent-settled pending input does not short-circuit')
    waits[0].deferred.resolve(false)
    assert.deepEqual(await third, { status: 'idle' })
    assert.equal(root.inbox.nextStep[0], settledNotice)
    assert.equal(touched, 0, 'collect never claims, removes, clears or splices inbox input')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: live events return early, ignore subagent-settled, and prefer pending at settle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-events-'))
  try {
    const fixture = waveWaitCollectFixture(dir, 'events')
    const { h, root, definition, waits } = fixture
    let touched = 0
    for (const name of ['claim', 'remove', 'clear', 'splice']) {
      root.inbox[name] = () => { touched += 1 }
    }

    const first = definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 1)
    let done = false
    first.then(() => { done = true })
    h.emitInbox(root, { role: 'user', source: { kind: 'subagent-settled' }, content: [] })
    await Promise.resolve()
    assert.equal(done, false, 'subagent-settled never resolves collect')
    h.emitInbox(root, { role: 'user', source: { kind: 'agent-message' }, content: [] })
    assert.deepEqual(await first, { status: 'message' })

    const second = definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 2)
    h.emitInbox(root, { role: 'user', source: { kind: 'user' }, content: [] })
    assert.deepEqual(await second, { status: 'message' })
    assert.equal(root.inbox.nextStep.length, 0, 'inbox stays empty; event consumption is the host’s job')
    assert.equal(root.inbox.nextTurn.length, 0)

    const third = definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 3)
    const pending = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'late pending' }] }
    root.inbox.nextStep.push(pending)
    waits[2].deferred.resolve(true)
    assert.deepEqual(await third, { status: 'message' }, 'settled with relevant pending input reports message')
    assert.equal(root.inbox.nextStep.length, 1)
    assert.equal(root.inbox.nextStep[0], pending, 'settle never consumes the pending message')

    root.inbox.nextStep.length = 0
    const fourth = definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 4)
    waits[3].deferred.resolve(false)
    assert.deepEqual(await fourth, { status: 'idle' })
    assert.equal(touched, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: tool abort uses signal.reason and wait rejections propagate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-abort-'))
  try {
    const fixture = waveWaitCollectFixture(dir, 'abort')
    const { root, definition, waits } = fixture
    const controller = new AbortController()
    const aborted = definition.execute({}, { agent: root, signal: controller.signal })
    assert.equal(waits.length, 1)
    const reason = new Error('collect aborted by caller')
    controller.abort(reason)
    await assert.rejects(aborted, error => error === reason)
    waits[0].deferred.reject(new Error('late rejection after abort'))
    await new Promise(resolve => setImmediate(resolve))

    const rejected = definition.execute({}, { agent: root, signal: new AbortController().signal })
    assert.equal(waits.length, 2)
    const waitError = new Error('host wait failed')
    waits[1].deferred.reject(waitError)
    await assert.rejects(rejected, error => error === waitError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: runner predicates, pending short-circuit and message cleanup with a fake clock', async () => {
  const { runWaveWait, isWaveMessage, hasPendingWaveMessage } = await import('./lib/wave-wait.mjs')
  assert.equal(isWaveMessage({ source: { kind: 'user' } }), true)
  assert.equal(isWaveMessage({ source: { kind: 'agent-message' } }), true)
  assert.equal(isWaveMessage({ source: { kind: 'subagent-settled' } }), false)
  assert.equal(isWaveMessage({ source: { kind: 'other' } }), false)
  assert.equal(isWaveMessage({}), false)
  const inbox = { nextStep: [{ source: { kind: 'user' } }], nextTurn: [] }
  assert.equal(hasPendingWaveMessage(inbox), true)
  assert.equal(inbox.nextStep.length, 1, 'predicate only reads pending queues')
  assert.equal(hasPendingWaveMessage({ nextStep: [], nextTurn: [{ source: { kind: 'agent-message' } }] }), true)
  assert.equal(hasPendingWaveMessage({ nextStep: [{ source: { kind: 'subagent-settled' } }], nextTurn: [] }), false)

  const env = waveWaitRunnerEnv()
  env.agent.inbox.nextTurn.push({ source: { kind: 'user' } })
  let waitCalled = 0
  const short = await runWaveWait({
    agent: env.agent,
    signal: env.signal,
    timeoutMs: 10000,
    waitForTreeWork: () => {
      waitCalled += 1
      return Promise.resolve(true)
    },
    setTimeoutFn: env.setTimeoutFn,
    clearTimeoutFn: env.clearTimeoutFn,
  })
  assert.equal(short, 'message')
  assert.equal(waitCalled, 0)
  assert.equal(env.timers.size, 0)
  assert.equal(env.cleanup.offInbox, 1)
  assert.equal(env.cleanup.abortAdded, 1)
  assert.equal(env.cleanup.abortRemoved, 1)

  const live = waveWaitRunnerEnv()
  const deferred = waveWaitDeferred()
  let waitStarts = 0
  const pending = runWaveWait({
    agent: live.agent,
    signal: live.signal,
    timeoutMs: 12345,
    waitForTreeWork: () => {
      waitStarts += 1
      return deferred.promise
    },
    setTimeoutFn: live.setTimeoutFn,
    clearTimeoutFn: live.clearTimeoutFn,
  })
  assert.equal(waitStarts, 1)
  assert.equal(live.timers.get(1).ms, 12345)
  live.emitInbox({ source: { kind: 'subagent-settled' } })
  let done = false
  pending.then(() => { done = true })
  await Promise.resolve()
  assert.equal(done, false)
  live.emitInbox({ source: { kind: 'agent-message' } })
  assert.equal(await pending, 'message')
  assert.equal(live.cleanup.offInbox, 1)
  assert.equal(live.cleanup.abortRemoved, 1)
  assert.equal(live.timers.size, 0)
  assert.equal(live.cleanup.cleared.length, 1)
  deferred.resolve(true)
  await Promise.resolve()

  const raced = waveWaitRunnerEnv()
  const raceDeferred = waveWaitDeferred()
  raced.agent.inbox.nextStep.push({ source: { kind: 'user' } })
  const race = runWaveWait({
    agent: raced.agent,
    signal: raced.signal,
    timeoutMs: 10000,
    waitForTreeWork: () => raceDeferred.promise,
    setTimeoutFn: raced.setTimeoutFn,
    clearTimeoutFn: raced.clearTimeoutFn,
  })
  raceDeferred.resolve(true)
  assert.equal(await race, 'message', 'relevant pending input wins over settled')
  assert.equal(raced.agent.inbox.nextStep.length, 1)
})

test('waveWait: runner abort, rejection, timeout and late rejections clean up and stay silent', async () => {
  const { runWaveWait } = await import('./lib/wave-wait.mjs')

  const pre = waveWaitRunnerEnv()
  const preReason = { reason: 'already-aborted' }
  pre.signal.aborted = true
  pre.signal.reason = preReason
  let preWait = 0
  await assert.rejects(runWaveWait({
    agent: pre.agent,
    signal: pre.signal,
    timeoutMs: 10000,
    waitForTreeWork: () => {
      preWait += 1
      return Promise.resolve(true)
    },
    setTimeoutFn: pre.setTimeoutFn,
    clearTimeoutFn: pre.clearTimeoutFn,
  }), error => error === preReason)
  assert.equal(preWait, 0, 'an aborted signal starts no host wait')
  assert.equal(pre.cleanup.offInbox, 1)
  assert.equal(pre.cleanup.abortRemoved, 1)
  assert.equal(pre.timers.size, 0)

  const active = waveWaitRunnerEnv()
  const activeDeferred = waveWaitDeferred()
  const activeWait = runWaveWait({
    agent: active.agent,
    signal: active.signal,
    timeoutMs: 10000,
    waitForTreeWork: () => activeDeferred.promise,
    setTimeoutFn: active.setTimeoutFn,
    clearTimeoutFn: active.clearTimeoutFn,
  })
  assert.equal(active.timers.size, 1)
  const abortReason = new Error('stop waiting')
  active.signal.abort(abortReason)
  await assert.rejects(activeWait, error => error === abortReason)
  assert.equal(active.cleanup.offInbox, 1)
  assert.equal(active.cleanup.abortRemoved, 1)
  assert.equal(active.timers.size, 0)
  activeDeferred.reject(new Error('late abort rejection'))
  await new Promise(resolve => setImmediate(resolve))

  const rejected = waveWaitRunnerEnv()
  const rejectedDeferred = waveWaitDeferred()
  const rejectedWait = runWaveWait({
    agent: rejected.agent,
    signal: rejected.signal,
    timeoutMs: 10000,
    waitForTreeWork: () => rejectedDeferred.promise,
    setTimeoutFn: rejected.setTimeoutFn,
    clearTimeoutFn: rejected.clearTimeoutFn,
  })
  const waitError = new Error('wait rejected')
  rejectedDeferred.reject(waitError)
  await assert.rejects(rejectedWait, error => error === waitError)
  assert.equal(rejected.cleanup.offInbox, 1)
  assert.equal(rejected.cleanup.abortRemoved, 1)
  assert.equal(rejected.timers.size, 0)

  const timed = waveWaitRunnerEnv()
  const timedDeferred = waveWaitDeferred()
  const timedWait = runWaveWait({
    agent: timed.agent,
    signal: timed.signal,
    timeoutMs: 4321,
    waitForTreeWork: () => timedDeferred.promise,
    setTimeoutFn: timed.setTimeoutFn,
    clearTimeoutFn: timed.clearTimeoutFn,
  })
  const timer = timed.timers.get(1)
  assert.equal(timer.ms, 4321)
  timer.fn()
  assert.equal(await timedWait, 'timeout')
  assert.equal(timed.cleanup.offInbox, 1)
  assert.equal(timed.cleanup.abortRemoved, 1)
  assert.equal(timed.timers.size, 0)
  assert.equal(timed.cleanup.cleared.includes(1), true)
  timedDeferred.reject(new Error('late timeout rejection'))
  await new Promise(resolve => setImmediate(resolve))

  const sync = waveWaitRunnerEnv()
  const syncError = new Error('synchronous wait throw')
  await assert.rejects(runWaveWait({
    agent: sync.agent,
    signal: sync.signal,
    timeoutMs: 10000,
    waitForTreeWork: () => { throw syncError },
    setTimeoutFn: sync.setTimeoutFn,
    clearTimeoutFn: sync.clearTimeoutFn,
  }), error => error === syncError)
  assert.equal(sync.cleanup.offInbox, 1)
  assert.equal(sync.cleanup.abortRemoved, 1)
  assert.equal(sync.timers.size, 0)
})

test('waveWait: runner ignores inbox and timer callbacks fired synchronously during setup', async () => {
  const { runWaveWait } = await import('./lib/wave-wait.mjs')

  const early = waveWaitRunnerEnv({ syncInboxMessage: { source: { kind: 'user' } } })
  let earlyWaits = 0
  let earlyTimers = 0
  const earlyResult = runWaveWait({
    agent: early.agent,
    signal: early.signal,
    timeoutMs: 10000,
    waitForTreeWork: () => {
      earlyWaits += 1
      return Promise.resolve(true)
    },
    setTimeoutFn: (fn, ms) => {
      earlyTimers += 1
      return early.setTimeoutFn(fn, ms)
    },
    clearTimeoutFn: early.clearTimeoutFn,
  })
  assert.equal(await earlyResult, 'message')
  assert.equal(earlyWaits, 0, 'a message during listener registration starts no wait')
  assert.equal(earlyTimers, 0, 'a message during listener registration creates no timer')
  assert.equal(early.timers.size, 0)
  assert.equal(early.cleanup.offInbox, 1, 'the inbox disposer runs exactly once')
  assert.equal(early.cleanup.abortAdded, 0, 'no abort listener is left behind')
  assert.equal(early.cleanup.abortRemoved, 0)

  const sync = waveWaitRunnerEnv({ syncTimerCallback: true })
  let syncWaits = 0
  const syncResult = runWaveWait({
    agent: sync.agent,
    signal: sync.signal,
    timeoutMs: 10000,
    waitForTreeWork: () => {
      syncWaits += 1
      return Promise.resolve(true)
    },
    setTimeoutFn: sync.setTimeoutFn,
    clearTimeoutFn: sync.clearTimeoutFn,
  })
  assert.equal(await syncResult, 'timeout')
  assert.equal(syncWaits, 0, 'a timer callback fired during creation starts no wait')
  assert.equal(sync.cleanup.offInbox, 1)
  assert.equal(sync.cleanup.abortAdded, 1)
  assert.equal(sync.cleanup.abortRemoved, 1)
})

test('waveWait: execute rechecks agent, live root, capability and full mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-recheck-'))
  try {
    const fixture = waveWaitCollectFixture(dir, 'recheck')
    const { cwd, h, root, definition, waits, subagents } = fixture
    await assert.rejects(definition.execute({}, {}), /calling agent/)
    const child = h.main('s-ww-recheck-child', [], { origin: 'subagent', parentSession: 's-ww-recheck' },
      's-ww-recheck-child', cwd)
    await assert.rejects(definition.execute({}, { agent: child, signal: new AbortController().signal }), /root agent/)
    const future = new Date(Date.now() + 3000)
    writeProjectMarker(cwd, '{"mode":"auto"}')
    utimesSync(join(cwd, 'dispatch', 'protocol.json'), future, future)
    await assert.rejects(definition.execute({}, { agent: root, signal: new AbortController().signal }), /full mode/)
    assert.equal(waits.length, 0, 'captured collect executes no wait outside full')

    writeProjectMarker(cwd, '{"mode":"full"}')
    const later = new Date(Date.now() + 6000)
    utimesSync(join(cwd, 'dispatch', 'protocol.json'), later, later)
    subagents.rootOf = () => { throw new Error('no longer live') }
    await assert.rejects(definition.execute({}, { agent: root, signal: new AbortController().signal }), /root agent/)
    subagents.rootOf = agent => agent
    delete subagents.waitForTreeWork
    await assert.rejects(definition.execute({}, { agent: root, signal: new AbortController().signal }), /unavailable/)
    subagents.waitForTreeWork = () => {
      const deferred = waveWaitDeferred()
      waits.push({ root, deferred })
      return deferred.promise
    }
    await assert.rejects(
      definition.execute({ timeout_ms: 9999 }, { agent: root, signal: new AbortController().signal }),
      /timeout_ms/,
    )
    assert.equal(waits.length, 0, 'invalid timeout begins no wait')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: summarizeTurn counts wait and collect calls without delegations', () => {
  assert.equal(DEFAULT_DELEGATION_TOOLS.includes('wait_agent'), false)
  assert.equal(DEFAULT_DELEGATION_TOOLS.includes('dispatch_collect'), false)
  const events = [
    call(1, 'wait_agent', { timeout_ms: 30000 }, 'ww-wait-1'),
    result(1, 'ww-wait-1', true),
    call(1, 'dispatch_collect', {}, 'ww-collect-1'),
    result(1, 'ww-collect-1', false),
    call(1, 'dispatch_collect', {}, 'ww-collect-2'),
    result(1, 'ww-collect-2', true),
    call(2, 'wait_agent', {}, 'ww-wait-2'),
  ]
  const summary = summarizeTurn(events, 1, {})
  assert.equal(summary.waitCalls, 1)
  assert.equal(summary.collectCalls, 2)
  assert.equal(summary.delegations, 0)
  assert.equal(summary.writes, 0)
  assert.equal(summary.shellWrites, 0)
  assert.equal(summary.failedWrites, 0)
  assert.deepEqual(summary.files, [])
  const turn2 = summarizeTurn(events, 2, {})
  assert.equal(turn2.waitCalls, 1)
  assert.equal(turn2.collectCalls, 0)
  assert.equal(turn2.delegations, 0)
})

test('waveWait: pure wait and collect turns get observation rows and first-row dedupe survives', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-observe-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, { log: false })
    const cwd = fullProject(join(dir, 'project'))
    const parent = h.main('s-ww-observe', [
      call(1, 'wait_agent', { timeout_ms: 30000 }, 'ww-observe-wait'),
      call(2, 'dispatch_collect', {}, 'ww-observe-collect-1'),
      call(2, 'dispatch_collect', {}, 'ww-observe-collect-2'),
      result(2, 'ww-observe-collect-2', true),
      call(3, 'read', { file_path: 'a.ts' }, 'ww-observe-read'),
      call(4, 'write', { file_path: 'a.ts' }, 'ww-observe-write'),
    ], {}, 's-ww-observe', cwd)
    h.created(parent)
    h.turnStopping(parent, 1)
    h.turnStopping(parent, 1)
    h.turnStopping(parent, 2)
    h.turnStopping(parent, 3)
    h.turnStopping(parent, 4)
    const rows = readFileSync(join(cwd, 'dispatch', 'runs', 's-ww-observe.jsonl'), 'utf8')
      .trim().split('\n').map(row => JSON.parse(row))
    assert.deepEqual(rows.map(row => row.turn), [1, 2, 4],
      'wait and collect qualify; a read-only turn still writes no row; duplicate turn 1 is dropped')
    assert.equal(rows[0].waitCalls, 1)
    assert.equal(rows[0].collectCalls, 0)
    assert.equal(rows[0].delegations, 0)
    assert.equal(rows[0].writes, 0)
    assert.equal(rows[1].waitCalls, 0)
    assert.equal(rows[1].collectCalls, 2, 'failed calls still count')
    assert.equal(rows[1].delegations, 0)
    assert.equal(rows[2].writes, 1)
    assert.equal(rows[2].waitCalls, 0)
    assert.equal(rows[2].collectCalls, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waveWait: wait results and message contents never enter the decision log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-wavewait-log-'))
  try {
    const log = join(dir, 'decisions.jsonl')
    const fixture = waveWaitCollectFixture(dir, 'log', { applyConfig: { log } })
    const { h, root, definition, waits } = fixture
    const before = readFileSync(log, 'utf8')
    assert.equal(readRows(log).filter(row => row.kind === 'wave-wait').length, 1)

    const first = definition.execute({}, { agent: root, signal: new AbortController().signal })
    h.emitInbox(root, { source: { kind: 'user' }, content: [{ type: 'text', text: 'SECRET_CHILD_BODY' }] })
    assert.deepEqual(await first, { status: 'message' })
    assert.equal(readFileSync(log, 'utf8'), before, 'message content and result add no decision row')

    const second = definition.execute({}, { agent: root, signal: new AbortController().signal })
    waits[1].deferred.resolve(true)
    assert.deepEqual(await second, { status: 'settled' })
    const third = definition.execute({}, { agent: root, signal: new AbortController().signal })
    waits[2].deferred.resolve(false)
    assert.deepEqual(await third, { status: 'idle' })
    assert.equal(readFileSync(log, 'utf8'), before, 'settled and idle add no decision rows')
    assert.equal(readFileSync(log, 'utf8').includes('SECRET_CHILD_BODY'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Fake host scopes for the independent waveWait runner tests. */
function waveWaitRunnerEnv(options = {}) {
  const listeners = new Map()
  const abortListeners = new Set()
  const timers = new Map()
  const cleanup = { offInbox: 0, abortAdded: 0, abortRemoved: 0, cleared: [] }
  const agent = {
    inbox: { nextStep: [], nextTurn: [] },
    ctx: {
      on(name, listener) {
        assert.equal(name, 'agent/inbox/inserted')
        listeners.set('inbox', listener)
        if (options.syncInboxMessage !== undefined) {
          listener({ message: options.syncInboxMessage })
        }
        let off = false
        return () => {
          if (off) return
          off = true
          listeners.delete('inbox')
          cleanup.offInbox += 1
        }
      },
    },
  }
  const signal = {
    aborted: false,
    reason: undefined,
    addEventListener(type, listener, options) {
      assert.equal(type, 'abort')
      assert.equal(options?.once, true)
      abortListeners.add(listener)
      cleanup.abortAdded += 1
    },
    removeEventListener(type, listener) {
      assert.equal(type, 'abort')
      if (abortListeners.delete(listener)) cleanup.abortRemoved += 1
    },
    abort(reason) {
      this.aborted = true
      this.reason = reason
      for (const listener of [...abortListeners]) listener()
    },
  }
  let nextTimer = 1
  const setTimeoutFn = (fn, ms) => {
    const id = nextTimer
    nextTimer += 1
    timers.set(id, { fn, ms })
    if (options.syncTimerCallback === true) fn()
    return id
  }
  const clearTimeoutFn = (id) => {
    if (timers.delete(id)) cleanup.cleared.push(id)
  }
  return {
    agent,
    signal,
    timers,
    cleanup,
    setTimeoutFn,
    clearTimeoutFn,
    emitInbox(message) {
      listeners.get('inbox')?.({ message })
    },
  }
}

test('0.29.0/install-files: installed missing only the root dev-only package-lock.json is clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dispatch-install-files-'))
  const repo = join(dir, 'repo')
  const installed = join(dir, 'installed')
  try {
    for (const [root, withLock] of [[repo, true], [installed, false]]) {
      mkdirSync(join(root, 'lib'), { recursive: true })
      mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })
      writeFileSync(join(root, 'plugin.mjs'), 'export const name = "dispatch-protocol"\n')
      writeFileSync(join(root, 'package.json'), '{"name":"dispatch-protocol"}\n')
      writeFileSync(join(root, 'lib', 'config.mjs'), 'export const x = 1\n')
      writeFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
      // 只排除「根」package-lock.json；嵌套 lockfile 是普通文件，仍参与核验。
      writeFileSync(join(root, 'lib', 'package-lock.json'), '{"locked":true}\n')
      if (withLock) writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3}\n')
    }

    const { relFiles, mismatches } = verifyInstall.compareInstalledFiles(repo, installed)

    assert.deepEqual(mismatches, [], '缺根 package-lock.json 是预期状态，不是缺运行文件')
    assert.deepEqual(relFiles, ['lib/config.mjs', 'lib/package-lock.json', 'package.json', 'plugin.mjs'])
    assert.ok(!relFiles.includes('package-lock.json'), '根 dev-only lockfile 不进入比较列表')
    assert.ok(!relFiles.some(rel => rel.startsWith('node_modules/')), 'node_modules 沿用排除')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.29.0/install-files: missing runtime file is still named and content drift still fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dispatch-install-files-'))
  const repo = join(dir, 'repo')
  const installed = join(dir, 'installed')
  const repoRuntime = 'export const mode = "repo"\n'
  const installedRuntime = 'export const mode = "instal"\n'
  try {
    for (const root of [repo, installed]) {
      mkdirSync(join(root, 'lib'), { recursive: true })
      writeFileSync(join(root, 'package.json'), '{"name":"dispatch-protocol"}\n')
    }
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n')
    writeFileSync(join(repo, 'plugin.mjs'), 'export const name = "dispatch-protocol"\n')
    writeFileSync(join(repo, 'lib', 'config.mjs'), repoRuntime)
    writeFileSync(join(installed, 'lib', 'config.mjs'), installedRuntime)

    const { relFiles, mismatches } = verifyInstall.compareInstalledFiles(repo, installed)

    assert.ok(relFiles.includes('plugin.mjs'))
    assert.ok(mismatches.includes('plugin.mjs: installed 缺失'),
      '真正的运行文件缺失仍然点名')
    assert.equal(
      mismatches.find(m => m.startsWith('lib/config.mjs: ')),
      `lib/config.mjs: 内容不同（仓库 ${Buffer.byteLength(repoRuntime)} B / installed ${Buffer.byteLength(installedRuntime)} B）`,
      '运行时内容不同仍按既有文本失败',
    )
    assert.ok(!mismatches.some(m => m.startsWith('package-lock.json')), '根 lockfile 不产生 mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.29.0/install-files: package manifest keeps the dev-only lockfile out of files', () => {
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.ok(!manifest.files.includes('package-lock.json'), 'lockfile 不进 package.files')
  assert.ok(!manifest.files.some(entry => entry.includes('package-lock')),
    '打包清单不声明任何 lockfile')
})

// ---------------------------------------------------------------------------
// 0.30.0 阶段 B1：executor 运行面（patch / config / 常量 / 观测纯逻辑）。

function executorPatchText() {
  return readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
}

function executorPatchRow(yml, id) {
  const lines = yml.split('\n')
  const start = lines.indexOf(`    - id: ${id}`)
  assert.ok(start >= 0, `missing insert row ${id}`)
  let end = start + 1
  while (end < lines.length && !/^ {4}- id: /.test(lines[end])) end += 1
  return lines.slice(start, end).join('\n')
}

function executorPresetEntry(presetBlock, id) {
  const lines = presetBlock.split('\n')
  const start = lines.indexOf(`          - id: ${id}`)
  assert.ok(start >= 0, `missing preset entry ${id}`)
  let end = start + 1
  while (end < lines.length && !/^ {10}- id: /.test(lines[end])) end += 1
  return lines.slice(start, end).join('\n')
}

test('executor: config defaults to enabled and validates the section strictly', () => {
  assert.deepEqual(resolveConfig({}).executor, { enabled: true })
  assert.deepEqual(resolveConfig({ executor: {} }).executor, { enabled: true })
  assert.deepEqual(resolveConfig({ executor: { enabled: false } }).executor, { enabled: false })
  assert.deepEqual(resolveConfig({ executor: { enabled: true } }).executor, { enabled: true })
  for (const bad of [null, 42, 'on', [], true]) {
    assert.throws(() => resolveConfig({ executor: bad }), /executor must be an object/)
  }
  for (const bad of ['yes', 1, null, {}, []]) {
    assert.throws(() => resolveConfig({ executor: { enabled: bad } }), /executor\.enabled must be a boolean/)
  }

  // Independent switches: executor default stays true when waveWait is off, and
  // a top-level disabled profile still parses the executor default.
  assert.deepEqual(resolveConfig({ executor: { enabled: false } }).waveWait, { enabled: true })
  assert.deepEqual(resolveConfig({ waveWait: { enabled: false } }).executor, { enabled: true })
  assert.equal(resolveConfig({ enabled: false }).enabled, false)
  assert.equal(resolveConfig({ enabled: false }).executor.enabled, true)
  assert.deepEqual(DEFAULT_READONLY_SANDBOX_PRESETS, ['dispatch-readonly', 'dispatch-spike'])
  assert.equal(DEFAULT_READONLY_SANDBOX_PRESETS.includes('dispatch-executor'), false)
})

// 0.30.1: test-owned frozen oracle for the retired dynamic role deny lists. The
// production module no longer exports them; the static native allow lists must
// still exclude every tool named here.
const FROZEN_DELEGATION_AND_WORKFLOW_TOOLS = [
  'subagent', 'subagent_fork', 'subagent_readonly', 'subagent_spike', 'subagent_exec', 'workflow',
]
const FROZEN_READONLY_SPIKE_DENY_TOOLS = [
  'cua_run_code', ...FROZEN_DELEGATION_AND_WORKFLOW_TOOLS,
]
const FROZEN_EXECUTOR_DENY_TOOLS = [
  'cua_run_code',
  'create_goal', 'get_goal', 'update_goal',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
  'todo_write', 'plugin_manager', 'workflow',
  'subagent', 'subagent_fork', 'subagent_readonly', 'subagent_spike', 'subagent_exec',
  'list_subagent_models', 'dispatch_collect', 'dispatch_upgrade_full',
  'wait_agent', 'list_agents', 'interrupt_agent',
  'ask_user_question', 'web_search', 'web_fetch',
  'present', 'load_workspace_dependencies', 'cordis_inspect',
]
const FROZEN_READONLY_NATIVE_ALLOW = ['read', 'read_image', 'glob', 'grep']
const FROZEN_SPIKE_NATIVE_ALLOW = ['read', 'read_image', 'glob', 'grep', 'bash', 'pwsh']
const FROZEN_EXECUTOR_REQUIRED_TOOLS = [
  'read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep',
  'job_list', 'job_output', 'job_kill', 'skill', 'send_message',
]
const FROZEN_EXECUTOR_NATIVE_ALLOW = [...FROZEN_EXECUTOR_REQUIRED_TOOLS, 'bash', 'pwsh']

test('executor: lib/executor.mjs exports exactly the six surviving constants and tool lists', async () => {
  const mod = await import('./lib/executor.mjs')
  assert.deepEqual(Object.keys(mod).sort(), [
    'EXECUTOR_NATIVE_ALLOW',
    'EXECUTOR_PRESET_ID',
    'EXECUTOR_REQUIRED_TOOLS',
    'EXECUTOR_TOOL_NAME',
    'READONLY_NATIVE_ALLOW',
    'SPIKE_NATIVE_ALLOW',
  ])
  assert.equal(mod.EXECUTOR_TOOL_NAME, 'subagent_exec')
  assert.equal(mod.EXECUTOR_PRESET_ID, 'dispatch-executor')
  assert.deepEqual(mod.EXECUTOR_REQUIRED_TOOLS, FROZEN_EXECUTOR_REQUIRED_TOOLS)
  assert.deepEqual(mod.READONLY_NATIVE_ALLOW, FROZEN_READONLY_NATIVE_ALLOW)
  assert.deepEqual(mod.SPIKE_NATIVE_ALLOW, FROZEN_SPIKE_NATIVE_ALLOW)
  assert.deepEqual(mod.EXECUTOR_NATIVE_ALLOW, FROZEN_EXECUTOR_NATIVE_ALLOW)
  for (const retired of [
    'DELEGATION_AND_WORKFLOW_TOOLS', 'READONLY_SPIKE_DENY_TOOLS', 'EXECUTOR_DENY_TOOLS',
  ]) {
    assert.equal(Object.hasOwn(mod, retired), false, `${retired} is retired in 0.30.1`)
  }
})

test('executor: static native allow lists match the frozen exact names and exclude all retired deny tools', async () => {
  const mod = await import('./lib/executor.mjs')
  const allowed = [
    ['readonly', mod.READONLY_NATIVE_ALLOW, FROZEN_READONLY_NATIVE_ALLOW],
    ['spike', mod.SPIKE_NATIVE_ALLOW, FROZEN_SPIKE_NATIVE_ALLOW],
    ['executor', mod.EXECUTOR_NATIVE_ALLOW, FROZEN_EXECUTOR_NATIVE_ALLOW],
  ]
  const frozenForbidden = [...new Set([
    ...FROZEN_READONLY_SPIKE_DENY_TOOLS, ...FROZEN_EXECUTOR_DENY_TOOLS,
  ])]
  for (const [label, allow, expected] of allowed) {
    assert.deepEqual(allow, expected, `${label}: exact frozen allow list, in order`)
    assert.equal(new Set(allow).size, allow.length, `${label}: allow list has no duplicates`)
    for (const tool of frozenForbidden) {
      assert.equal(allow.includes(tool), false, `${label}: ${tool} must stay outside the static allow`)
    }
  }
  for (const tool of FROZEN_EXECUTOR_REQUIRED_TOOLS) {
    assert.equal(mod.EXECUTOR_NATIVE_ALLOW.includes(tool), true, `executor allow covers ${tool}`)
  }
  for (const shell of ['bash', 'pwsh']) {
    assert.equal(mod.EXECUTOR_NATIVE_ALLOW.includes(shell), true, `executor allow covers ${shell}`)
    assert.equal(mod.SPIKE_NATIVE_ALLOW.includes(shell), true, `spike allow covers ${shell}`)
    assert.equal(mod.READONLY_NATIVE_ALLOW.includes(shell), false, `readonly allow omits ${shell}`)
  }
  assert.deepEqual(mod.EXECUTOR_NATIVE_ALLOW, [...mod.EXECUTOR_REQUIRED_TOOLS, 'bash', 'pwsh'])
})

test('executor: cordis.patch.yml inserts the executor preset and tool once with stock fields only', () => {
  const yml = executorPatchText()
  for (const id of ['preset-dispatch-executor', 'tool-subagent-exec']) {
    assert.equal(yml.split('\n').filter(line => line === `    - id: ${id}`).length, 1,
      `${id} is a unique insert row`)
  }
  const ids = [...yml.matchAll(/^ {4}- id: (\S+)\s*$/gm)].map(match => match[1])
  assert.equal(new Set(ids).size, ids.length, 'all insert row ids are unique')
  assert.ok(ids.includes('preset-dispatch-executor'))
  assert.ok(ids.includes('tool-subagent-exec'))

  const preset = executorPatchRow(yml, 'preset-dispatch-executor')
  assert.match(preset, /^\s*name: '@deepseek-ai\/dsh-agent-preset'\s*$/m)
  assert.match(preset, /^\s*id: dispatch-executor\s*$/m)
  assert.match(preset, /^\s*order: 92\s*$/m)

  const tool = executorPatchRow(yml, 'tool-subagent-exec')
  assert.match(tool, /^\s*name: '@deepseek-ai\/dsh-tool-subagent'\s*$/m)
  for (const line of [
    /^\s*provider: spawn\s*$/m,
    /^\s*toolName: subagent_exec\s*$/m,
    /^\s*agentPreset: dispatch-executor\s*$/m,
    /^\s*modelSelection: true\s*$/m,
    /^\s*modelDiscovery: false\s*$/m,
  ]) {
    assert.match(tool, line)
  }
  const toolConfigKeys = [...tool.matchAll(/^ {8}([A-Za-z]+):/gm)].map(match => match[1]).sort()
  assert.deepEqual(toolConfigKeys,
    ['agentPreset', 'modelDiscovery', 'modelSelection', 'provider', 'toolName'],
    'the executor tool config carries exactly the five frozen fields')
  assert.doesNotMatch(tool, /agentOptions|allowedAgentPresets|reasoningEffort|deepseek-official|^\s*model:/m,
    'no repository-level route pinning or effort in the executor tool')
})

test('executor: preset uses the required stock composition and platform shells', () => {
  const yml = executorPatchText()
  const preset = executorPatchRow(yml, 'preset-dispatch-executor')
  const entryIds = [...preset.matchAll(/^ {10}- id: (\S+)\s*$/gm)].map(match => match[1])
  assert.deepEqual(entryIds, [
    'tool-registry-native', 'persona', 'agent-instructions', 'tool-fs', 'tool-fs-search',
    'tool-bash', 'tool-pwsh',
    'tool-jobs', 'skill-filesystem', 'tool-skill', 'tool-subagent-control', 'compaction',
  ])
  const entryNames = [...preset.matchAll(/^ {12}name: (.+?)\s*$/gm)]
    .map(match => match[1].replace(/^'|'$/g, ''))
  assert.deepEqual(entryNames, [
    '@deepseek-ai/dsh-tool-registry-native',
    '@deepseek-ai/dsh-persona',
    '@deepseek-ai/dsh-agent-instructions',
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-skill-filesystem',
    '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-subagent-control',
    'cordis:group',
  ])

  const native = executorPresetEntry(preset, 'tool-registry-native')
  assert.match(native, /name: '@deepseek-ai\/dsh-tool-registry-native'/)
  assert.ok(native.includes(
    'allow: [read, write, edit, apply_patch, read_image, glob, grep, job_list, job_output, job_kill, skill, send_message, bash, pwsh]',
  ), 'executor native root uses the exact frozen allow list')

  const persona = executorPresetEntry(preset, 'persona')
  assert.match(persona, /NEEDS_CONTEXT/)
  assert.match(persona, /send_message/)
  assert.match(persona, /不得自行扩大工具面/)
  assert.match(persona, /standard/)

  const instructions = executorPresetEntry(preset, 'agent-instructions')
  assert.match(instructions, /name: '@deepseek-ai\/dsh-agent-instructions'/)
  assert.match(instructions, /^\s*maxBytes: 65536\s*$/m)

  const fsBlock = executorPresetEntry(preset, 'tool-fs')
  assert.match(fsBlock, /name: '@deepseek-ai\/dsh-tool-fs'/)
  for (const key of ['read', 'readImage', 'write', 'edit', 'applyPatch']) {
    assert.match(fsBlock, new RegExp(`^\\s*${key}: true\\s*$`, 'm'), `tool-fs.${key} stays enabled`)
  }

  const search = executorPresetEntry(preset, 'tool-fs-search')
  assert.match(search, /name: '@deepseek-ai\/dsh-tool-fs-search'/)
  assert.match(search, /^\s*sampleOverCapGlobResults: false\s*$/m)

  const bash = executorPresetEntry(preset, 'tool-bash')
  assert.match(bash, /name: '@deepseek-ai\/dsh-tool-bash'/)
  assert.match(bash, /^\s*disabled: !!js process\.platform === 'win32'\s*$/m)
  const pwsh = executorPresetEntry(preset, 'tool-pwsh')
  assert.match(pwsh, /name: '@deepseek-ai\/dsh-tool-pwsh'/)
  assert.match(pwsh, /^\s*disabled: !!js process\.platform !== 'win32'\s*$/m)

  const jobs = executorPresetEntry(preset, 'tool-jobs')
  assert.match(jobs, /name: '@deepseek-ai\/dsh-tool-jobs'/)

  const skills = executorPresetEntry(preset, 'skill-filesystem')
  assert.match(skills, /name: '@deepseek-ai\/dsh-skill-filesystem'/)
  assert.ok(skills.includes(
    "- !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')",
  ), 'customSkillDirs copies the official standard expression verbatim, preserving baseUrl')
  const toolSkill = executorPresetEntry(preset, 'tool-skill')
  assert.match(toolSkill, /name: '@deepseek-ai\/dsh-tool-skill'/)

  const control = executorPresetEntry(preset, 'tool-subagent-control')
  assert.match(control, /name: '@deepseek-ai\/dsh-tool-subagent-control'/)
  assert.match(control, /^\s*interrupt: false\s*$/m)

  const compaction = executorPresetEntry(preset, 'compaction')
  assert.match(compaction, /name: cordis:group/)
  assert.match(compaction, /^\s*group: true\s*$/m)
  assert.match(compaction, /^\s*compaction: true\s*$/m)
  assert.match(compaction, /^\s*toolResultPruner: true\s*$/m)
  assert.match(compaction, /- id: compaction-basic\s*\n\s*name: '@deepseek-ai\/dsh-compaction-basic'/)
  assert.match(compaction, /- id: tool-result-pruner\s*\n\s*name: '@deepseek-ai\/dsh-compaction-tool-result-pruner'/)
  assert.match(compaction, /^\s*thresholdChars: 8192\s*$/m)
  assert.match(compaction, /^\s*headChars: 4096\s*$/m)
  assert.match(compaction, /^\s*tailChars: 1024\s*$/m)
})

test('executor: readonly, spike and executor presets each declare a direct native allow root first', () => {
  const yml = executorPatchText()
  const presets = [
    ['preset-dispatch-readonly', READONLY_NATIVE_ALLOW],
    ['preset-dispatch-spike', SPIKE_NATIVE_ALLOW],
    ['preset-dispatch-executor', EXECUTOR_NATIVE_ALLOW],
  ]
  for (const [presetId, expectedAllow] of presets) {
    const block = executorPatchRow(yml, presetId)
    const directIds = [...block.matchAll(/^ {10}- id: (\S+)\s*$/gm)].map(match => match[1])
    assert.equal(directIds[0], 'tool-registry-native',
      `${presetId}: native root is the first direct plugin`)
    assert.equal(directIds.filter(id => id === 'tool-registry-native').length, 1,
      `${presetId}: native root is unique in the direct layer`)
    const native = executorPresetEntry(block, 'tool-registry-native')
    assert.match(native, /name: '@deepseek-ai\/dsh-tool-registry-native'/)
    assert.ok(native.includes(`allow: [${expectedAllow.join(', ')}]`),
      `${presetId}: allow uses the exact frozen list`)
    assert.doesNotMatch(native, /cua_run_code|subagent|workflow/,
      `${presetId}: native allow lists no CUA, delegation or workflow tool`)
  }
  const spike = executorPatchRow(yml, 'preset-dispatch-spike')
  assert.match(spike, /^\s*disabled: !!js process\.platform === 'win32'\s*$/m)
  assert.match(spike, /^\s*disabled: !!js process\.platform !== 'win32'\s*$/m)
})

test('executor: dispatch-spike keeps its shell behind the official platform conditions', () => {
  const yml = executorPatchText()
  const spike = executorPatchRow(yml, 'preset-dispatch-spike')
  const bash = executorPresetEntry(spike, 'tool-bash')
  assert.match(bash, /name: '@deepseek-ai\/dsh-tool-bash'/)
  assert.match(bash, /^\s*disabled: !!js process\.platform === 'win32'\s*$/m)
  const pwsh = executorPresetEntry(spike, 'tool-pwsh')
  assert.match(pwsh, /name: '@deepseek-ai\/dsh-tool-pwsh'/)
  assert.match(pwsh, /^\s*disabled: !!js process\.platform !== 'win32'\s*$/m)
  assert.match(spike, /^\s*write: false\s*$/m)
  assert.match(spike, /^\s*edit: false\s*$/m)
  assert.match(spike, /- id: compaction-basic/)
})

test('executor: default and business rules route ordinary batches to subagent_exec with standard fallback', () => {
  const h = harness()
  plugin.apply(h.ctx, {})
  const text = h.sections[0].text
  for (const rendered of [text, BUSINESS_RULES.join('\n')]) {
    assert.match(rendered, /普通编码\/文档\/窄验证\/失败修复批默认用 `subagent_exec`/)
    assert.match(rendered, /CUA、Office 工作区依赖、Web、插件管理或其它特殊能力时显式用原 `subagent` \+ `standard`/)
    assert.match(rendered, /回退不违规且不减少评审/)
  }
  assert.equal(DEFAULT_RULES.length, 6)
  assert.equal(BUSINESS_RULES.length, 6)
  assert.equal(DEFAULT_RULES.filter(rule => rule.includes('subagent_exec')).length, 1,
    'the executor sentence lands inside one existing default clause, never a new rule')
  assert.equal(BUSINESS_RULES.filter(rule => rule.includes('subagent_exec')).length, 1,
    'the executor sentence lands inside one existing business clause')

  assert.equal(
    createHash('sha256').update(AUTO_TEXT).digest('hex'),
    '4b018f653aa342e16210a34ffea466724a2c96fb479131b1885ad1cafd74a018',
    'AUTO_TEXT stays byte-identical',
  )
  assert.doesNotMatch(AUTO_TEXT, /subagent_exec/)

  const custom = resolveConfig({ rules: ['自定义规则'], footer: '自定义收尾' })
  assert.deepEqual(custom.rules, ['自定义规则'])
  assert.match(custom.text, /自定义规则/)
  assert.doesNotMatch(custom.text, /subagent_exec/)
  const ch = harness()
  plugin.apply(ch.ctx, { rules: ['自定义规则'], footer: '自定义收尾' })
  assert.doesNotMatch(ch.sections[0].text, /subagent_exec/)
  assert.deepEqual(resolveRulesPreset('plugin', { rules: custom.rules, footer: custom.footer }).rules,
    ['自定义规则'])
})

test('executor: default delegation tools include subagent_exec and preserve custom lists', () => {
  assert.equal(DEFAULT_DELEGATION_TOOLS.includes('subagent_exec'), true)
  assert.equal(DEFAULT_DELEGATION_TOOLS.length, 6)
  assert.equal(DEFAULT_DELEGATION_TOOLS.includes('wait_agent'), false)
  assert.equal(DEFAULT_DELEGATION_TOOLS.includes('dispatch_collect'), false)
  const resolved = resolveConfig({})
  assert.deepEqual(resolved.writePolicy.delegationTools, DEFAULT_DELEGATION_TOOLS)
  assert.equal(resolved.writePolicy.delegationTools.includes('subagent_exec'), true)
  const custom = resolveConfig({ writePolicy: { delegationTools: ['subagent'] } })
  assert.deepEqual(custom.writePolicy.delegationTools, ['subagent'],
    'a user-supplied delegation list is not widened')
})

test('executor: summarizeTurn counts subagent_exec in delegations and executorDelegations including failures', () => {
  const events = [
    call(1, 'subagent_exec', {}, 'ex-1'), result(1, 'ex-1', false),
    call(1, 'subagent_exec', {}, 'ex-2'), result(1, 'ex-2', true),
    call(1, 'subagent', {}, 'ex-3'), result(1, 'ex-3', false),
    call(1, 'wait_agent', { timeout_ms: 1000 }, 'ex-4'), result(1, 'ex-4', false),
    call(1, 'dispatch_collect', {}, 'ex-5'), result(1, 'ex-5', false),
    call(2, 'subagent_exec', {}, 'ex-6'), result(2, 'ex-6', true),
  ]
  const summary = summarizeTurn(events, 1, {})
  assert.equal(summary.delegations, 3, 'two failed/succeeding exec calls plus one subagent')
  assert.equal(summary.executorDelegations, 2, 'failed subagent_exec calls still count')
  assert.equal(summary.waitCalls, 1)
  assert.equal(summary.collectCalls, 1)
  assert.equal(summary.writes, 0)
  assert.equal(summary.shellWrites, 0)
  assert.equal(summary.failedWrites, 0)
  assert.deepEqual(summary.files, [])

  const custom = summarizeTurn(events, 1, { delegationTools: ['subagent'] })
  assert.equal(custom.delegations, 1, 'custom list excludes subagent_exec from delegations')
  assert.equal(custom.executorDelegations, 2, 'executorDelegations stays independent of delegationTools')
  assert.equal(custom.waitCalls, 1)
  assert.equal(custom.collectCalls, 1)

  const turn2 = summarizeTurn(events, 2, {})
  assert.equal(turn2.delegations, 1)
  assert.equal(turn2.executorDelegations, 1)
  assert.equal(turn2.waitCalls, 0)
  assert.equal(turn2.collectCalls, 0)
  assert.equal(summarizeTurn([], 1, {}).executorDelegations, 0)
})

// ---------------------------------------------------------------------------
// 0.30.0 阶段 B1b：root visibility 与 observeTurn 接线；0.30.1 起动态角色 deny
// 层已删除，这里保留并强化「不再安装角色层、独立 deny 不变」的回归。

function waitRestrictions(h, agent) {
  return h.restrictions.filter(record =>
    Array.isArray(record.filter?.deny)
    && record.filter.deny.length === 1
    && record.filter.deny[0] === 'wait_agent'
    && (agent === undefined || record.agent === agent))
}

function visibilityRestrictions(h, agent) {
  return h.restrictions.filter(record =>
    Array.isArray(record.filter?.deny)
    && record.filter.deny.length === 1
    && record.filter.deny[0] === 'subagent_exec'
    && (agent === undefined || record.agent === agent))
}

// 0.30.1: every scoped restriction the plugin still installs is one of the two
// independent single-tool denies: waveWait's wait_agent and root visibility's
// subagent_exec. Anything else (in particular a retired multi-tool role deny or
// a role layer carrying wait_agent) is a regression.
function unexpectedRestrictions(h, agent) {
  return h.restrictions.filter((record) => {
    const deny = record.filter?.deny
    const known = Array.isArray(deny) && deny.length === 1
      && (deny[0] === 'wait_agent' || deny[0] === 'subagent_exec')
    return !known && (agent === undefined || record.agent === agent)
  })
}

// 0.30.1: the role tool surface is the static native allow in cordis.patch.yml.
// Assert each preset's exact frozen list straight from the bundle text, without
// reading the production constants, so an executor.enabled change can never be
// mistaken for a change of the static role faces.
function assertFrozenStaticRoleSurfaces() {
  const yml = executorPatchText()
  for (const [presetId, expectedAllow] of [
    ['preset-dispatch-readonly', FROZEN_READONLY_NATIVE_ALLOW],
    ['preset-dispatch-spike', FROZEN_SPIKE_NATIVE_ALLOW],
    ['preset-dispatch-executor', FROZEN_EXECUTOR_NATIVE_ALLOW],
  ]) {
    const block = executorPatchRow(yml, presetId)
    const directIds = [...block.matchAll(/^ {10}- id: (\S+)\s*$/gm)].map(match => match[1])
    assert.equal(directIds[0], 'tool-registry-native', `${presetId}: native root stays first`)
    assert.equal(directIds.filter(id => id === 'tool-registry-native').length, 1,
      `${presetId}: native root stays unique in the direct layer`)
    const native = executorPresetEntry(block, 'tool-registry-native')
    assert.match(native, /name: '@deepseek-ai\/dsh-tool-registry-native'/)
    assert.ok(native.includes(`allow: [${expectedAllow.join(', ')}]`),
      `${presetId}: static native allow stays exactly ${expectedAllow.join(', ')}`)
  }
}

function executorPresetChild(h, id, preset, cwd, parent = 'parent-executor') {
  const events = preset === undefined
    ? []
    : [{ type: 'agent-preset/selected', data: { agentPreset: preset } }]
  const child = h.main(id, events, { origin: 'subagent', parentSession: parent }, id, cwd)
  return { child, events }
}

test('executor: visibility hides non-full roots and children across history, created, preset and pre-step refreshes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-visibility-'))
  try {
    const cwds = {
      full: waveWaitProject(dir, 'full'),
      auto: waveWaitProject(dir, 'auto'),
      off: waveWaitProject(dir, 'off'),
      shadow: waveWaitProject(dir, 'shadow'),
    }
    const log = join(dir, 'visibility.jsonl')
    const h = harness()
    const fake = waveWaitSubagents()
    h.services.subagents = fake.service
    const history = {
      full: h.main('s-ex-hist-full', [], {}, 's-ex-hist-full', cwds.full),
      auto: h.main('s-ex-hist-auto', [], {}, 's-ex-hist-auto', cwds.auto),
      off: h.main('s-ex-hist-off', [], {}, 's-ex-hist-off', cwds.off),
      shadow: h.main('s-ex-hist-shadow', [], {}, 's-ex-hist-shadow', cwds.shadow),
      child: h.main('s-ex-hist-child', [], { origin: 'subagent', parentSession: 's-ex-hist-full' },
        's-ex-hist-child', cwds.full),
    }
    plugin.apply(h.ctx, { log, waveWait: { enabled: false } })

    assert.equal(visibilityRestrictions(h, history.full).length, 0,
      'a historical full root is visible with no subagent_exec deny')
    for (const key of ['auto', 'off', 'shadow', 'child']) {
      const denials = visibilityRestrictions(h, history[key])
      assert.equal(denials.length, 1, `${key} gets exactly one subagent_exec visibility deny`)
      assert.deepEqual(denials[0].filter, { deny: ['subagent_exec'] })
      assert.equal(denials[0].disposed, 0)
    }
    for (const key of ['auto', 'off', 'shadow', 'child']) {
      assert.equal(fake.calls.rootOf.includes(history[key]), false,
        `${key} is excluded before rootOf is consulted`)
    }
    let rows = readRows(log).filter(row => row.kind === 'executor-visibility')
    assert.deepEqual(rows.map(row => [row.session, row.decision, row.reason]),
      [['s-ex-hist-full', 'applied', undefined]],
      'initial hidden agents log nothing; the visible full root logs applied only')

    const createdAuto = h.main('s-ex-created-auto', [], {}, 's-ex-created-auto', cwds.auto)
    h.created(createdAuto)
    const createdAutoDenials = visibilityRestrictions(h, createdAuto)
    assert.equal(createdAutoDenials.length, 1)
    assert.equal(createdAutoDenials[0].disposed, 0)
    assert.equal(fake.calls.rootOf.includes(createdAuto), false)

    const createdFull = h.main('s-ex-created-full', [], {}, 's-ex-created-full', cwds.full)
    h.created(createdFull)
    assert.equal(visibilityRestrictions(h, createdFull).length, 0,
      'a created full root is visible')

    const createdChild = h.main('s-ex-created-child', [],
      { origin: 'subagent', parentSession: 's-ex-created-full' }, 's-ex-created-child', cwds.full)
    h.created(createdChild)
    assert.equal(visibilityRestrictions(h, createdChild).length, 1,
      'a created subagent is hidden without consulting rootOf')
    assert.equal(fake.calls.rootOf.includes(createdChild), false)

    rows = readRows(log).filter(row => row.kind === 'executor-visibility')
    assert.deepEqual(rows.map(row => [row.session, row.decision, row.reason]),
      [['s-ex-hist-full', 'applied', undefined], ['s-ex-created-full', 'applied', undefined]],
      'created auto/child agents begin hidden and log no restored row')

    await h.preStep(history.full)
    await h.preStep(createdAuto)
    h.created(createdFull)
    h.sessionEvent({ id: 's-ex-created-full' }, {
      type: 'agent-preset/selected', data: { agentPreset: 'some-other-preset' },
    })
    assert.equal(visibilityRestrictions(h, history.full).length, 0)
    assert.equal(visibilityRestrictions(h, createdAuto).length, 1)
    assert.equal(visibilityRestrictions(h, history.auto).length, 1)
    assert.equal(visibilityRestrictions(h, history.off).length, 1)
    assert.equal(visibilityRestrictions(h, history.shadow).length, 1)
    assert.equal(visibilityRestrictions(h, history.child).length, 1)
    assert.equal(visibilityRestrictions(h, createdChild).length, 1)
    rows = readRows(log).filter(row => row.kind === 'executor-visibility')
    assert.equal(rows.length, 2, 'repeated refreshes never add denials or duplicate rows')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: visibility logs mode transitions and cleans up on disposal and unload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-switch-'))
  try {
    const cwd = waveWaitProject(dir, 'full')
    const log = join(dir, 'switch.jsonl')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const root = h.main('s-ex-switch', [], {}, 's-ex-switch', cwd)
    plugin.apply(h.ctx, { log, waveWait: { enabled: false } })
    assert.equal(visibilityRestrictions(h, root).length, 0)
    const transitionRows = () => readRows(log)
      .filter(row => row.kind === 'executor-visibility')
      .map(row => [row.decision, row.reason])
    assert.deepEqual(transitionRows(), [['applied', undefined]])

    assert.equal(runCommand(h, 'auto', root).kind, 'success')
    let denials = visibilityRestrictions(h, root)
    assert.equal(denials.length, 1)
    assert.deepEqual(denials[0].filter, { deny: ['subagent_exec'] })
    assert.equal(denials[0].disposed, 0)
    assert.deepEqual(transitionRows(), [['applied', undefined], ['restored', 'project-auto']])

    assert.equal(runCommand(h, 'auto', root).kind, 'success')
    assert.equal(visibilityRestrictions(h, root).length, 1, 'same hidden target does not stack')
    assert.equal(transitionRows().length, 2)

    assert.equal(runCommand(h, 'full', root).kind, 'success')
    denials = visibilityRestrictions(h, root)
    assert.equal(denials.length, 1)
    assert.equal(denials[0].disposed, 1, 'full root revokes the saved visibility deny')
    assert.deepEqual(transitionRows(), [
      ['applied', undefined], ['restored', 'project-auto'], ['applied', undefined],
    ])

    assert.equal(runCommand(h, 'full', root).kind, 'success')
    assert.equal(visibilityRestrictions(h, root).length, 1, 'repeating full never adds a deny')
    assert.equal(transitionRows().length, 3)

    assert.equal(runCommand(h, 'shadow', root).kind, 'success')
    denials = visibilityRestrictions(h, root)
    assert.equal(denials.length, 2)
    assert.equal(denials[1].disposed, 0)
    assert.deepEqual(transitionRows().at(-1), ['restored', 'project-shadow'])

    h.disposed(root)
    assert.equal(denials[1].disposed, 1, 'agent disposal disposes this mechanism deny')
    h.disposed(root)
    assert.equal(denials[1].disposed, 1, 'repeated disposal is a no-op')
    h.unload()
    assert.equal(denials[1].disposed, 1, 'unload does not double-dispose a removed agent')
    assert.equal(transitionRows().length, 4)

    const autoCwd = join(dir, 'auto-unload')
    mkdirSync(autoCwd, { recursive: true })
    writeProjectMarker(autoCwd, '{"mode":"auto"}')
    const log2 = join(dir, 'unload.jsonl')
    const h2 = harness()
    h2.services.subagents = waveWaitSubagents().service
    const root2 = h2.main('s-ex-unload', [], {}, 's-ex-unload', autoCwd)
    plugin.apply(h2.ctx, { log: log2, waveWait: { enabled: false } })
    const unloaded = visibilityRestrictions(h2, root2)
    assert.equal(unloaded.length, 1)
    h2.unload()
    assert.equal(unloaded[0].disposed, 1, 'unload disposes every saved visibility deny')
    assert.equal(existsSync(log2), false, 'initial hidden plus unload writes no visibility decision')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: visibility stays hidden and dedupes unavailable when rootOf is missing or throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-rootof-'))
  try {
    const cases = [
      { name: 'no-service', expected: 'subagents-unavailable' },
      {
        name: 'no-rootOf',
        expected: 'rootOf-unavailable',
        service: { waitForTreeWork() { return Promise.resolve(false) } },
      },
      {
        name: 'throwing',
        expected: 'rootOf-failed',
        service: { rootOf() { throw new Error('root lookup failed') } },
      },
    ]
    for (const [index, entry] of cases.entries()) {
      const cwd = join(dir, entry.name)
      mkdirSync(cwd, { recursive: true })
      writeProjectMarker(cwd, '{"mode":"full"}')
      const log = join(dir, `${entry.name}.jsonl`)
      const h = harness()
      if (entry.service !== undefined) h.services.subagents = entry.service
      plugin.apply(h.ctx, { log, waveWait: { enabled: false } })
      const root = h.main(`s-ex-unavail-${index}`, [], {}, `s-ex-unavail-${index}`, cwd)
      h.created(root)
      const denials = visibilityRestrictions(h, root)
      assert.equal(denials.length, 1, `${entry.name}: root stays hidden and installs one deny`)
      assert.deepEqual(denials[0].filter, { deny: ['subagent_exec'] })
      assert.equal(denials[0].disposed, 0)
      let rows = readRows(log).filter(row => row.kind === 'executor-visibility')
      assert.deepEqual(rows.map(row => [row.decision, row.reason]),
        [['unavailable', entry.expected]])
      const warnCount = () => h.warnings
        .filter(line => /executor visibility unavailable/.test(line) && line.includes(entry.expected)).length
      assert.equal(warnCount(), 1, `${entry.name}: one visibility warning`)

      await h.preStep(root)
      await h.preStep(root)
      h.created(root)
      assert.equal(visibilityRestrictions(h, root).length, 1, `${entry.name}: no repeat deny`)
      rows = readRows(log).filter(row => row.kind === 'executor-visibility')
      assert.equal(rows.length, 1, `${entry.name}: unavailable is deduped`)
      assert.equal(warnCount(), 1)

      const { child } = executorPresetChild(h, `s-ex-unavail-child-${index}`, undefined, cwd)
      h.created(child)
      const childDenials = visibilityRestrictions(h, child)
      assert.equal(childDenials.length, 1, `${entry.name}: a subagent is hidden by origin`)
      rows = readRows(log).filter(row => row.kind === 'executor-visibility')
      assert.equal(rows.length, 1, `${entry.name}: hidden subagents add no visibility row`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: visibility fails open and blocks retries when restrict is missing or throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-restrict-'))
  try {
    for (const mode of ['missing', 'throws']) {
      const cwd = join(dir, `auto-${mode}`)
      mkdirSync(cwd, { recursive: true })
      writeProjectMarker(cwd, '{"mode":"auto"}')
      const log = join(dir, `${mode}.jsonl`)
      const h = harness()
      const root = h.main(`s-ex-restrict-${mode}`, [], {}, `s-ex-restrict-${mode}`, cwd)
      let restrictCalls = 0
      if (mode === 'missing') {
        delete root.ctx.tools
      } else {
        root.ctx.tools = {
          restrict() {
            restrictCalls += 1
            throw new Error('deny refused')
          },
        }
      }
      plugin.apply(h.ctx, { log, waveWait: { enabled: false } })
      assert.equal(visibilityRestrictions(h, root).length, 0,
        `${mode}: fail-open installs no deny`)
      const expected = mode === 'missing' ? 'restrict-unavailable' : 'restrict-failed'
      let rows = readRows(log).filter(row => row.kind === 'executor-visibility')
      assert.deepEqual(rows.map(row => [row.decision, row.reason]), [['unavailable', expected]])
      const warnCount = () => h.warnings
        .filter(line => /executor visibility unavailable/.test(line) && line.includes(expected)).length
      assert.equal(warnCount(), 1)

      await h.preStep(root)
      await h.preStep(root)
      h.created(root)
      assert.equal(restrictCalls, mode === 'throws' ? 1 : 0,
        `${mode}: blockedKey prevents repeated failed restrict attempts`)
      rows = readRows(log).filter(row => row.kind === 'executor-visibility')
      assert.equal(rows.length, 1, `${mode}: unavailable is logged once`)
      assert.equal(warnCount(), 1, `${mode}: warning is deduped`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: full role children get no dynamic deny layer; only independent visibility applies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-roles-'))
  try {
    const cwd = fullProject(join(dir, 'project'))
    const log = join(dir, 'roles.jsonl')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    plugin.apply(h.ctx, { log, waveWait: { enabled: false } })

    const { child: readonly } = executorPresetChild(h, 's-ex-role-ro', 'dispatch-readonly', cwd)
    h.created(readonly)
    const { child: spike } = executorPresetChild(h, 's-ex-role-spike', 'dispatch-spike', cwd)
    h.created(spike)
    const { child: exec } = executorPresetChild(h, 's-ex-role-exec', EXECUTOR_PRESET_ID, cwd)
    h.created(exec)
    const { child: standard } = executorPresetChild(h, 's-ex-role-standard', 'standard', cwd)
    h.created(standard)
    const labeled = readonlyChild('s-ex-role-labeled', 'parent-executor', {
      preset: 'standard', cwd, restrictions: h.restrictions,
    })
    h.created(labeled)
    const root = h.main('s-ex-role-root',
      [{ type: 'agent-preset/selected', data: { agentPreset: 'dispatch-readonly' } }],
      {}, 's-ex-role-root', cwd)
    h.created(root)

    for (const [label, child] of [
      ['readonly', readonly], ['spike', spike], ['executor', exec],
      ['standard', standard], ['labeled', labeled],
    ]) {
      const visibility = visibilityRestrictions(h, child)
      assert.equal(visibility.length, 1,
        `${label}: the independent subagent_exec visibility deny still applies to every subagent`)
      assert.deepEqual(visibility[0].filter, { deny: ['subagent_exec'] })
      assert.equal(visibility[0].disposed, 0)
      assert.deepEqual(unexpectedRestrictions(h, child), [],
        `${label}: no dynamic role deny layer is installed in full mode`)
      assert.deepEqual(waitRestrictions(h, child), [],
        `${label}: waveWait is off and no layer smuggles wait_agent`)
    }
    assert.equal(visibilityRestrictions(h, root).length, 0, 'a full root stays visible')
    assert.deepEqual(unexpectedRestrictions(h, root), [], 'a root is never role-denied')
    assert.equal(h.warnings.length, 0, 'normal role children emit no executor diagnostic')

    const rows = readRows(log)
    assert.deepEqual(rows.filter(row => row.kind === 'executor-role'), [],
      'the executor-role decision kind is retired: no applied/restored/unavailable rows')
    assert.equal(rows.some(row => row.session === 's-ex-role-ro' || row.session === 's-ex-role-exec'), false,
      'hidden role children write no decision rows')
    assertFrozenStaticRoleSurfaces()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: role-preset changes and mode switches never install a role layer; visibility cleanup stays independent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-role-change-'))
  try {
    const cwd = fullProject(join(dir, 'project'))
    const log = join(dir, 'change.jsonl')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const events = [{ type: 'agent-preset/selected', data: { agentPreset: 'dispatch-readonly' } }]
    const child = h.main('s-ex-role-change', events,
      { origin: 'subagent', parentSession: 'parent-role' }, 's-ex-role-change', cwd)
    plugin.apply(h.ctx, { log, waveWait: { enabled: false } })
    h.created(child)
    const visibility = visibilityRestrictions(h, child)
    assert.equal(visibility.length, 1, 'child carries exactly one independent visibility deny')
    assert.deepEqual(visibility[0].filter, { deny: ['subagent_exec'] })
    assert.equal(visibility[0].disposed, 0)
    // Subagents start hidden and write no transition rows, so the log may not exist.
    const roleRows = () => existsSync(log)
      ? readRows(log).filter(row => row.kind === 'executor-role')
      : []
    const onlyVisibility = (stage) => {
      assert.equal(visibilityRestrictions(h, child).length, 1, `${stage}: one visibility deny`)
      assert.equal(visibility[0].disposed, 0, `${stage}: visibility deny is never revoked for a subagent`)
      assert.deepEqual(unexpectedRestrictions(h, child), [], `${stage}: no role deny layer appears`)
      assert.deepEqual(waitRestrictions(h, child), [], `${stage}: waveWait deny stays absent`)
      assert.deepEqual(roleRows(), [], `${stage}: no executor-role decision rows`)
    }
    onlyVisibility('created as readonly')

    for (const preset of [EXECUTOR_PRESET_ID, 'standard', 'dispatch-spike']) {
      const event = { type: 'agent-preset/selected', data: { agentPreset: preset } }
      events.push(event)
      h.sessionEvent({ id: 's-ex-role-change' }, event)
      onlyVisibility(`preset -> ${preset}`)
    }

    await h.preStep(child)
    h.created(child)
    onlyVisibility('repeated refresh')

    assert.equal(runCommand(h, 'auto', child).kind, 'success')
    onlyVisibility('project auto')
    assert.equal(runCommand(h, 'full', child).kind, 'success')
    onlyVisibility('project back to full')

    h.disposed(child)
    assert.equal(visibility[0].disposed, 1, 'disposal disposes the visibility deny')
    assert.deepEqual(roleRows(), [])
    h.disposed(child)
    assert.equal(visibility[0].disposed, 1, 'repeated disposal is a no-op')
    h.unload()
    assert.equal(visibility[0].disposed, 1, 'unload does not double-dispose a removed agent')
    assert.deepEqual(roleRows(), [])

    const log2 = join(dir, 'unload.jsonl')
    const h2 = harness()
    h2.services.subagents = waveWaitSubagents().service
    const events2 = [{ type: 'agent-preset/selected', data: { agentPreset: EXECUTOR_PRESET_ID } }]
    const child2 = h2.main('s-ex-role-unload', events2,
      { origin: 'subagent', parentSession: 'parent-unload' }, 's-ex-role-unload', cwd)
    plugin.apply(h2.ctx, { log: log2, waveWait: { enabled: false } })
    h2.created(child2)
    const saved = visibilityRestrictions(h2, child2)
    assert.equal(saved.length, 1)
    assert.deepEqual(unexpectedRestrictions(h2, child2), [],
      'an executor-preset child gets no dynamic role deny before unload')
    h2.unload()
    assert.equal(saved[0].disposed, 1, 'unload disposes the only saved restriction, the visibility deny')
    assert.equal(existsSync(log2), false, 'no role or visibility transition rows are written')
    assertFrozenStaticRoleSurfaces()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: disabled executor still hides every agent, installs no role layer and leaves static role surfaces unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-disabled-'))
  try {
    const cwd = fullProject(join(dir, 'project'))
    const log = join(dir, 'disabled.jsonl')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const root = h.main('s-ex-off-root', [], {}, 's-ex-off-root', cwd)
    plugin.apply(h.ctx, { log, executor: { enabled: false } })
    assert.equal(collectRegistryOf(h).get('dispatch_collect', root)?.name, 'dispatch_collect',
      'waveWait still works when executor is disabled')
    assert.equal(waitRestrictions(h, root).length, 1)
    const denials = visibilityRestrictions(h, root)
    assert.equal(denials.length, 1, 'a full root is still hidden when executor is disabled')
    assert.deepEqual(denials[0].filter, { deny: ['subagent_exec'] })
    assert.equal(denials[0].disposed, 0)
    assert.deepEqual(unexpectedRestrictions(h, root), [],
      'disabled executor changes only subagent_exec visibility, never another root restriction')

    const { child } = executorPresetChild(h, 's-ex-off-child', 'dispatch-readonly', cwd)
    h.created(child)
    assert.equal(visibilityRestrictions(h, child).length, 1)
    assert.deepEqual(unexpectedRestrictions(h, child), [],
      'no dynamic role deny is installed for any executor.enabled value')
    assert.equal(h.restrictions.filter(record => record.agent === child).length, 1,
      'the child carries only the independent visibility deny')
    assert.equal(readRows(log).filter(row => row.kind === 'executor-visibility').length, 0,
      'hidden roots begin silent')
    assert.equal(readRows(log).some(row => row.kind === 'executor-role'), false)
    assertFrozenStaticRoleSurfaces()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: waveWait disabled leaves root visibility active and installs no dynamic role layer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-wavewait-off-'))
  try {
    const cwd = fullProject(join(dir, 'project'))
    const log = join(dir, 'wavewait-off.jsonl')
    const h = harness()
    h.services.subagents = waveWaitSubagents().service
    const root = h.main('s-ex-ww-off-root', [], {}, 's-ex-ww-off-root', cwd)
    plugin.apply(h.ctx, { log, waveWait: { enabled: false } })
    assert.equal(h.included.length, 1, 'waveWait disabled includes only the upgrade registry')
    assert.equal(waitRestrictions(h, root).length, 0)
    assert.equal(visibilityRestrictions(h, root).length, 0)
    assert.deepEqual(unexpectedRestrictions(h, root), [])
    assert.deepEqual(readRows(log)
      .filter(row => row.kind === 'executor-visibility')
      .map(row => [row.decision, row.reason]), [['applied', undefined]])

    const { child } = executorPresetChild(h, 's-ex-ww-off-child', 'dispatch-readonly', cwd)
    h.created(child)
    assert.equal(visibilityRestrictions(h, child).length, 1,
      'visibility stays active for subagents while waveWait is off')
    assert.deepEqual(unexpectedRestrictions(h, child), [],
      'waveWait off installs no role layer and no wait_agent deny')
    assert.equal(waitRestrictions(h, child).length, 0)
    assert.equal(h.included.length, 1, 'waveWait stays disabled without a collect registry')
    assert.deepEqual(readRows(log).filter(row => row.kind === 'executor-role'), [])
    assertFrozenStaticRoleSurfaces()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: a broken restrict on a role child only degrades visibility and never logs executor-role', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-role-unavailable-'))
  try {
    for (const mode of ['missing', 'throws']) {
      const cwd = fullProject(join(dir, `project-${mode}`))
      const log = join(dir, `${mode}.jsonl`)
      const h = harness()
      const events = [{ type: 'agent-preset/selected', data: { agentPreset: 'dispatch-readonly' } }]
      const child = h.main(`s-ex-role-unavailable-${mode}`, events,
        { origin: 'subagent', parentSession: 'parent-role-unavailable' },
        `s-ex-role-unavailable-${mode}`, cwd)
      let restrictCalls = 0
      if (mode === 'missing') {
        delete child.ctx.tools
      } else {
        child.ctx.tools = {
          restrict() {
            restrictCalls += 1
            throw new Error('visibility restrict refused')
          },
        }
      }
      plugin.apply(h.ctx, { log, waveWait: { enabled: false } })
      const expected = mode === 'missing' ? 'restrict-unavailable' : 'restrict-failed'
      const visibilityRows = () => readRows(log).filter(row => row.kind === 'executor-visibility')
      assert.deepEqual(visibilityRows().map(row => [row.decision, row.reason]),
        [['unavailable', expected]], `${mode}: only the visibility mechanism reports the degradation`)
      assert.equal(readRows(log).some(row => row.kind === 'executor-role'), false)
      assert.equal(h.restrictions.length, 0, `${mode}: fail-open installs no restriction at all`)
      assert.equal(h.warnings.filter(line => /executor visibility unavailable/.test(line)
        && line.includes(expected)).length, 1)
      assert.equal(h.warnings.some(line => /executor role/.test(line)), false,
        `${mode}: the retired role mechanism emits no diagnostic`)
      const callsAfterApply = restrictCalls

      await h.preStep(child)
      await h.preStep(child)
      h.created(child)
      assert.equal(restrictCalls, callsAfterApply, `${mode}: visibility blockedKey prevents retries`)
      assert.equal(visibilityRows().length, 1, `${mode}: unavailable is deduped`)
      assert.equal(h.restrictions.length, 0)
      assert.equal(readRows(log).some(row => row.kind === 'executor-role'), false)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor: observeTurn reports executorDelegations and writes pure exec turns with custom delegation tools', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-observe-'))
  try {
    const h = harness()
    plugin.apply(h.ctx, { log: false })
    const cwd = fullProject(join(dir, 'default'))
    const parent = h.main('parent-ex-obs', [
      call(1, 'subagent_exec', {}, 'obs-ex-1'),
      result(1, 'obs-ex-1', true),
      call(2, 'dispatch_collect', {}, 'obs-ex-collect'),
      call(2, 'subagent_exec', {}, 'obs-ex-2'),
    ], {}, 'session-ex-obs', cwd)
    h.created(parent)
    h.turnStopping(parent, 1)
    h.turnStopping(parent, 2)
    const rows = readFileSync(join(cwd, 'dispatch', 'runs', 'session-ex-obs.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(rows.map(row => row.turn), [1, 2])
    assert.equal(rows[0].executorDelegations, 1)
    assert.equal(rows[0].delegations, 1)
    assert.equal(rows[0].waitCalls, 0)
    assert.equal(rows[0].collectCalls, 0)
    assert.equal(rows[0].writes, 0)
    assert.equal(rows[1].executorDelegations, 1)
    assert.equal(rows[1].delegations, 1)
    assert.equal(rows[1].collectCalls, 1)
    assert.equal(rows[1].waitCalls, 0)
    assert.equal(rows[1].writes, 0)

    const h2 = harness()
    plugin.apply(h2.ctx, { log: false, writePolicy: { delegationTools: ['subagent'] } })
    const cwd2 = fullProject(join(dir, 'custom'))
    const parent2 = h2.main('parent-ex-obs-custom', [
      call(1, 'subagent_exec', {}, 'obs-ex-custom-1'),
      result(1, 'obs-ex-custom-1', false),
    ], {}, 'session-ex-obs-custom', cwd2)
    h2.created(parent2)
    h2.turnStopping(parent2, 1)
    const rows2 = readFileSync(join(cwd2, 'dispatch', 'runs', 'session-ex-obs-custom.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line))
    assert.equal(rows2.length, 1, 'executorDelegations alone qualifies the observation row')
    assert.equal(rows2[0].executorDelegations, 1)
    assert.equal(rows2[0].delegations, 0)
    assert.equal(rows2[0].waitCalls, 0)
    assert.equal(rows2[0].collectCalls, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 0.30.0 阶段 B2：verify-install 的 executor bundle 核验（行级，不跑 CLI）。

function executorVerifyRepoLines() {
  return readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8').split(/\r?\n/)
}

function executorVerifyBlockRange(lines, id) {
  const block = verifyInstall.findInsertBlock(lines, id)
  assert.ok(block, `fixture block ${id} must exist`)
  const start = block.line - 1
  return { block, start, end: block.line + block.body.length }
}

function executorVerifyWithPresetBody(lines, transform) {
  const { start, end } = executorVerifyBlockRange(lines, 'preset-dispatch-executor')
  const body = lines.slice(start + 1, end)
  return [...lines.slice(0, start + 1), ...transform(body), ...lines.slice(end)]
}

function executorVerifyRemovePresetEntry(lines, entryId) {
  return executorVerifyWithPresetBody(lines, (body) => {
    const entry = verifyInstall.findInsertBlock(body, entryId)
    assert.ok(entry, `fixture preset entry ${entryId} must exist`)
    const start = entry.line - 1
    const end = entry.line + entry.body.length
    return [...body.slice(0, start), ...body.slice(end)]
  })
}

function executorVerifyMutatePresetEntry(lines, entryId, transform) {
  return executorVerifyWithPresetBody(lines, (body) => {
    const entry = verifyInstall.findInsertBlock(body, entryId)
    assert.ok(entry, `fixture preset entry ${entryId} must exist`)
    const start = entry.line - 1
    const end = entry.line + entry.body.length
    return [...body.slice(0, start + 1), ...transform(body.slice(start + 1, end)), ...body.slice(end)]
  })
}

function executorVerifyMutateTool(lines, transform) {
  const { start, end } = executorVerifyBlockRange(lines, 'tool-subagent-exec')
  return [...lines.slice(0, start + 1), ...transform(lines.slice(start + 1, end)), ...lines.slice(end)]
}

function executorVerifyWithNamedPresetBody(lines, presetId, transform) {
  const { start, end } = executorVerifyBlockRange(lines, presetId)
  const body = lines.slice(start + 1, end)
  return [...lines.slice(0, start + 1), ...transform(body), ...lines.slice(end)]
}

function executorVerifyRemoveNamedPresetEntry(lines, presetId, entryId) {
  return executorVerifyWithNamedPresetBody(lines, presetId, (body) => {
    const entry = verifyInstall.findInsertBlock(body, entryId)
    assert.ok(entry, `fixture preset entry ${entryId} must exist in ${presetId}`)
    const start = entry.line - 1
    const end = entry.line + entry.body.length
    return [...body.slice(0, start), ...body.slice(end)]
  })
}

function executorVerifyMutateNamedPresetEntry(lines, presetId, entryId, transform) {
  return executorVerifyWithNamedPresetBody(lines, presetId, (body) => {
    const entry = verifyInstall.findInsertBlock(body, entryId)
    assert.ok(entry, `fixture preset entry ${entryId} must exist in ${presetId}`)
    const start = entry.line - 1
    const end = entry.line + entry.body.length
    return [...body.slice(0, start + 1), ...transform(body.slice(start + 1, end)), ...body.slice(end)]
  })
}

function executorVerifySetNativeAllow(lines, presetId, allow) {
  return executorVerifyMutateNamedPresetEntry(lines, presetId, 'tool-registry-native', body =>
    body.map(line => /^[ \t]*allow:/.test(line)
      ? line.replace(/allow:.*$/, `allow: [${allow.join(', ')}]`)
      : line))
}

function executorVerifyWrongNativeName(lines, presetId) {
  return executorVerifyMutateNamedPresetEntry(lines, presetId, 'tool-registry-native', body =>
    body.map(line => line.trim() === "name: '@deepseek-ai/dsh-tool-registry-native'"
      ? line.replace('dsh-tool-registry-native', 'dsh-tool-other')
      : line))
}

function executorVerifyCapture(fn) {
  const original = console.log
  const output = []
  console.log = (...args) => output.push(args.join(' '))
  try {
    fn()
  } finally {
    console.log = original
  }
  return output
}

test('executor-verify: repository bundle passes assessExecutorBundle with the frozen return shape', () => {
  const result = verifyInstall.assessExecutorBundle(executorVerifyRepoLines())
  assert.deepEqual(Object.keys(result).sort(), [
    'duplicates', 'level', 'missing', 'preset', 'status', 'tool',
  ])
  assert.equal(result.level, 'pass')
  assert.equal(result.status, 'ok')
  assert.deepEqual(result.missing, [])
  assert.deepEqual(result.duplicates, [])
  assert.ok(result.preset !== null && result.tool !== null)
  assert.ok(result.preset.line > 0 && result.tool.line > result.preset.line,
    'the preset insert precedes the tool insert')
  assert.ok(Array.isArray(result.preset.body) && Array.isArray(result.tool.body))
  assert.ok(result.preset.line === executorVerifyBlockRange(executorVerifyRepoLines(),
    'preset-dispatch-executor').block.line)
  assert.equal(result.tool.line, executorVerifyBlockRange(executorVerifyRepoLines(),
    'tool-subagent-exec').block.line)
})

test('executor-verify: missing preset or tool returns missing and readable detail', () => {
  const repo = executorVerifyRepoLines()
  const noPreset = repo.filter(line => line.trim() !== '- id: preset-dispatch-executor')
  const withoutPreset = verifyInstall.assessExecutorBundle(noPreset)
  assert.equal(withoutPreset.level, 'fail')
  assert.equal(withoutPreset.status, 'missing')
  assert.equal(withoutPreset.preset, null)
  assert.ok(withoutPreset.tool !== null)
  assert.deepEqual(withoutPreset.duplicates, [])

  const noTool = repo.filter(line => line.trim() !== '- id: tool-subagent-exec')
  const withoutTool = verifyInstall.assessExecutorBundle(noTool)
  assert.equal(withoutTool.level, 'fail')
  assert.equal(withoutTool.status, 'missing')
  assert.ok(withoutTool.preset !== null)
  assert.equal(withoutTool.tool, null)

  const both = repo.filter(line =>
    line.trim() !== '- id: preset-dispatch-executor' && line.trim() !== '- id: tool-subagent-exec')
  const withoutBoth = verifyInstall.assessExecutorBundle(both)
  assert.equal(withoutBoth.status, 'missing')
  assert.equal(withoutBoth.preset, null)
  assert.equal(withoutBoth.tool, null)
})

test('executor-verify: duplicate insert row ids return duplicate status', () => {
  const repo = executorVerifyRepoLines()
  const duplicateTool = verifyInstall.assessExecutorBundle([...repo, '    - id: tool-subagent-exec'])
  assert.equal(duplicateTool.level, 'fail')
  assert.equal(duplicateTool.status, 'duplicate')
  assert.deepEqual(duplicateTool.duplicates, ['tool-subagent-exec'])

  const duplicatePreset = verifyInstall.assessExecutorBundle([...repo, '    - id: preset-dispatch-executor'])
  assert.equal(duplicatePreset.level, 'fail')
  assert.equal(duplicatePreset.status, 'duplicate')
  assert.deepEqual(duplicatePreset.duplicates, ['preset-dispatch-executor'])

  const duplicateBoth = verifyInstall.assessExecutorBundle([
    ...repo,
    '    - id: preset-dispatch-executor',
    '    - id: tool-subagent-exec',
  ])
  assert.equal(duplicateBoth.status, 'duplicate')
  assert.deepEqual(duplicateBoth.duplicates, ['preset-dispatch-executor', 'tool-subagent-exec'])
})

test('executor-verify: wrong tool fields and route pinning fail as incomplete', () => {
  const repo = executorVerifyRepoLines()
  const wrongName = executorVerifyMutateTool(repo, body =>
    body.map(line => line.trim() === 'toolName: subagent_exec'
      ? line.replace('subagent_exec', 'subagent')
      : line))
  const nameResult = verifyInstall.assessExecutorBundle(wrongName)
  assert.equal(nameResult.level, 'fail')
  assert.equal(nameResult.status, 'incomplete')
  assert.ok(nameResult.missing.some(detail => detail.includes('toolName: subagent_exec')),
    `expected readable toolName detail: ${nameResult.missing.join(' | ')}`)

  const wrongFlag = executorVerifyMutateTool(repo, body =>
    body.map(line => line.trim() === 'modelDiscovery: false'
      ? line.replace('false', 'true')
      : line))
  const flagResult = verifyInstall.assessExecutorBundle(wrongFlag)
  assert.equal(flagResult.status, 'incomplete')
  assert.ok(flagResult.missing.some(detail => detail.includes('modelDiscovery: false')))

  const pinned = executorVerifyMutateTool(repo, body => [
    ...body,
    '        agentOptions:',
    '          provider: deepseek-official',
    '          model: deepseek-flash',
    '          reasoningEffort: high',
    '          maxTokens: 1234',
    '        allowedAgentPresets:',
    '          - dispatch-executor',
  ])
  const pinnedResult = verifyInstall.assessExecutorBundle(pinned)
  assert.equal(pinnedResult.level, 'fail')
  assert.equal(pinnedResult.status, 'incomplete')
  for (const key of ['agentOptions', 'allowedAgentPresets', 'model', 'reasoningEffort', 'maxTokens']) {
    assert.ok(pinnedResult.missing.some(detail => detail.includes(key)),
      `expected detail naming forbidden ${key}: ${pinnedResult.missing.join(' | ')}`)
  }
  assert.ok(pinnedResult.missing.some(detail => detail.includes('provider')),
    'a second provider line is reported as a route pin attempt')
})

test('executor-verify: missing stock plugins, shell conditions, persona and compaction fail as incomplete', () => {
  const repo = executorVerifyRepoLines()

  const missingPlugin = verifyInstall.assessExecutorBundle(
    executorVerifyRemovePresetEntry(repo, 'tool-jobs'))
  assert.equal(missingPlugin.level, 'fail')
  assert.equal(missingPlugin.status, 'incomplete')
  assert.ok(missingPlugin.missing.some(detail => detail.includes('tool-jobs')),
    `expected readable missing plugin detail: ${missingPlugin.missing.join(' | ')}`)

  let shellBroken = executorVerifyMutatePresetEntry(repo, 'tool-bash', body =>
    body.filter(line => !line.trim().startsWith('disabled:')))
  shellBroken = executorVerifyMutatePresetEntry(shellBroken, 'tool-pwsh', body =>
    body.filter(line => !line.trim().startsWith('disabled:')))
  const shellResult = verifyInstall.assessExecutorBundle(shellBroken)
  assert.equal(shellResult.status, 'incomplete')
  assert.ok(shellResult.missing.some(detail =>
    detail.includes("tool-bash") && detail.includes("process.platform === 'win32'")))
  assert.ok(shellResult.missing.some(detail =>
    detail.includes("tool-pwsh") && detail.includes("process.platform !== 'win32'")))

  const noNeeds = executorVerifyMutatePresetEntry(repo, 'persona', body =>
    body.map(line => line.replaceAll('NEEDS_CONTEXT', 'NEEDS_INFO')))
  const noNeedsResult = verifyInstall.assessExecutorBundle(noNeeds)
  assert.equal(noNeedsResult.status, 'incomplete')
  assert.ok(noNeedsResult.missing.some(detail =>
    detail.includes('persona') && detail.includes('NEEDS_CONTEXT')))

  const noSend = executorVerifyMutatePresetEntry(repo, 'persona', body =>
    body.map(line => line.replaceAll('send_message', 'notify_message')))
  const noSendResult = verifyInstall.assessExecutorBundle(noSend)
  assert.equal(noSendResult.status, 'incomplete')
  assert.ok(noSendResult.missing.some(detail =>
    detail.includes('persona') && detail.includes('send_message')))

  const noBudget = executorVerifyMutatePresetEntry(repo, 'persona', body =>
    body.map(line => line.replaceAll('回执 ≤2KB', '回执不限')))
  const noBudgetResult = verifyInstall.assessExecutorBundle(noBudget)
  assert.equal(noBudgetResult.status, 'incomplete')
  assert.ok(noBudgetResult.missing.some(detail =>
    detail.includes('persona') && detail.includes('回执预算')))

  const noReport = executorVerifyMutatePresetEntry(repo, 'persona', body =>
    body.map(line => line.replaceAll('dispatch/reports/', 'reports/')))
  const noReportResult = verifyInstall.assessExecutorBundle(noReport)
  assert.equal(noReportResult.status, 'incomplete')
  assert.ok(noReportResult.missing.some(detail =>
    detail.includes('persona') && detail.includes('dispatch/reports/')))

  const noCompaction = verifyInstall.assessExecutorBundle(
    executorVerifyRemovePresetEntry(repo, 'compaction'))
  assert.equal(noCompaction.status, 'incomplete')
  assert.ok(noCompaction.missing.some(detail => detail.includes('compaction')))

  const prunerDrift = executorVerifyMutatePresetEntry(repo, 'tool-result-pruner', body =>
    body.map(line => line.replace('thresholdChars: 8192', 'thresholdChars: 4096')))
  const prunerResult = verifyInstall.assessExecutorBundle(prunerDrift)
  assert.equal(prunerResult.status, 'incomplete')
  assert.ok(prunerResult.missing.some(detail =>
    detail.includes('thresholdChars: 8192')),
  `expected readable pruner detail: ${prunerResult.missing.join(' | ')}`)

  const fsDrift = executorVerifyMutatePresetEntry(repo, 'tool-fs', body =>
    body.map(line => line.trim() === 'applyPatch: true' ? line.replace('true', 'false') : line))
  const fsResult = verifyInstall.assessExecutorBundle(fsDrift)
  assert.equal(fsResult.status, 'incomplete')
  assert.ok(fsResult.missing.some(detail =>
    detail.includes('tool-fs') && detail.includes('applyPatch: true')))
})

test('executor-verify: checkExecutorBundle emits one PASS or FAIL line with readable detail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-verify-'))
  try {
    const ymlPath = join(dir, 'cordis.patch.yml')
    const repo = executorVerifyRepoLines()
    writeFileSync(ymlPath, repo.join('\n'))
    const okLines = executorVerifyCapture(() => verifyInstall.checkExecutorBundle(dir))
    assert.equal(okLines.length, 1)
    assert.match(okLines[0], /^\[PASS\] executor-bundle — /)
    assert.match(okLines[0], /preset-dispatch-executor/)
    assert.match(okLines[0], /tool-subagent-exec/)

    writeFileSync(ymlPath, repo
      .filter(line => line.trim() !== '- id: preset-dispatch-executor').join('\n'))
    const missingLines = executorVerifyCapture(() => verifyInstall.checkExecutorBundle(dir))
    assert.equal(missingLines.length, 1)
    assert.match(missingLines[0], /^\[FAIL\] executor-bundle — /)
    assert.match(missingLines[0], /preset-dispatch-executor/)
    assert.match(missingLines[0], /未找到/)

    writeFileSync(ymlPath, [...repo, '    - id: tool-subagent-exec'].join('\n'))
    const duplicateLines = executorVerifyCapture(() => verifyInstall.checkExecutorBundle(dir))
    assert.equal(duplicateLines.length, 1)
    assert.match(duplicateLines[0], /^\[FAIL\] executor-bundle — /)
    assert.match(duplicateLines[0], /重复/)
    assert.match(duplicateLines[0], /tool-subagent-exec/)

    const wrongTool = executorVerifyMutateTool(repo, body =>
      body.map(line => line.trim() === 'toolName: subagent_exec'
        ? line.replace('subagent_exec', 'subagent')
        : line))
    writeFileSync(ymlPath, wrongTool.join('\n'))
    const incompleteLines = executorVerifyCapture(() => verifyInstall.checkExecutorBundle(dir))
    assert.equal(incompleteLines.length, 1)
    assert.match(incompleteLines[0], /^\[FAIL\] executor-bundle — /)
    assert.match(incompleteLines[0], /toolName: subagent_exec/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('executor-verify: tool wrapper name is checked and top-level wrapper duplicates are reported', () => {
  const repo = executorVerifyRepoLines()
  const wrongName = executorVerifyMutateTool(repo, body =>
    body.map(line => line.trim() === "name: '@deepseek-ai/dsh-tool-subagent'"
      ? line.replace('dsh-tool-subagent', 'dsh-tool-other')
      : line))
  const wrongResult = verifyInstall.assessExecutorBundle(wrongName)
  assert.equal(wrongResult.level, 'fail')
  assert.equal(wrongResult.status, 'incomplete')
  assert.ok(wrongResult.missing.some(detail =>
    detail.includes('tool-subagent-exec') && detail.includes('name')),
  `expected tool name detail: ${wrongResult.missing.join(' | ')}`)

  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-executor-verify-name-'))
  try {
    writeFileSync(join(dir, 'cordis.patch.yml'), wrongName.join('\n'))
    const failLines = executorVerifyCapture(() => verifyInstall.checkExecutorBundle(dir))
    assert.equal(failLines.length, 1)
    assert.match(failLines[0], /^\[FAIL\] executor-bundle — /)
    assert.match(failLines[0], /tool-subagent-exec/)
    assert.match(failLines[0], /name/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const noName = executorVerifyMutateTool(repo, body =>
    body.filter(line => line.trim() !== "name: '@deepseek-ai/dsh-tool-subagent'"))
  const noNameResult = verifyInstall.assessExecutorBundle(noName)
  assert.equal(noNameResult.status, 'incomplete')
  assert.ok(noNameResult.missing.some(detail =>
    detail.includes('tool-subagent-exec') && detail.includes('name')))

  const duplicateName = executorVerifyMutateTool(repo, body => [
    ...body,
    "      name: '@deepseek-ai/dsh-tool-subagent'",
  ])
  const duplicateNameResult = verifyInstall.assessExecutorBundle(duplicateName)
  assert.equal(duplicateNameResult.status, 'incomplete')
  assert.ok(duplicateNameResult.missing.some(detail =>
    detail.includes('name') && detail.includes('重复')))

  const duplicateConfig = executorVerifyMutateTool(repo, body => [...body, '      config:'])
  const duplicateConfigResult = verifyInstall.assessExecutorBundle(duplicateConfig)
  assert.equal(duplicateConfigResult.status, 'incomplete')
  assert.ok(duplicateConfigResult.missing.some(detail =>
    detail.includes('config') && detail.includes('重复')),
  `expected duplicate config detail: ${duplicateConfigResult.missing.join(' | ')}`)
  assert.equal(duplicateConfigResult.missing.filter(detail => detail.includes('config')).length, 1,
    'nested config fields are not miscounted as top-level config wrappers')
})

test('executor-verify: preset direct plugin list rejects extras and duplicates but ignores nested compaction entries', () => {
  const repo = executorVerifyRepoLines()
  const withToolWeb = executorVerifyWithPresetBody(repo, body => [
    ...body,
    '          - id: tool-web',
    "            name: '@deepseek-ai/dsh-tool-web'",
  ])
  const extraResult = verifyInstall.assessExecutorBundle(withToolWeb)
  assert.equal(extraResult.level, 'fail')
  assert.equal(extraResult.status, 'incomplete')
  assert.ok(extraResult.missing.some(detail => detail.includes('tool-web')),
    `expected extra plugin detail: ${extraResult.missing.join(' | ')}`)

  const duplicateJobs = executorVerifyWithPresetBody(repo, body => [
    ...body,
    '          - id: tool-jobs',
    "            name: '@deepseek-ai/dsh-tool-jobs'",
  ])
  const duplicateResult = verifyInstall.assessExecutorBundle(duplicateJobs)
  assert.equal(duplicateResult.status, 'incomplete')
  assert.ok(duplicateResult.missing.some(detail =>
    detail.includes('tool-jobs') && detail.includes('重复')),
  `expected duplicate direct plugin detail: ${duplicateResult.missing.join(' | ')}`)

  const withComments = executorVerifyMutateTool(
    executorVerifyWithPresetBody(repo, body => [
      ...body,
      '          # 合法注释：- id: tool-web 不参与直接条目判定',
    ]),
    body => [...body, '      # config: 注释不是顶层 config 包装'],
  )
  const commentsResult = verifyInstall.assessExecutorBundle(withComments)
  assert.equal(commentsResult.level, 'pass')
  assert.equal(commentsResult.status, 'ok')
  assert.deepEqual(commentsResult.missing, [])
  assert.deepEqual(commentsResult.duplicates, [])
})

test('executor-verify: readonly and spike native roots validate root, name, exact allow and direct uniqueness', () => {
  const repo = executorVerifyRepoLines()
  const ok = verifyInstall.assessReadonlySpikeRoots(repo)
  assert.deepEqual(Object.keys(ok).sort(), ['level', 'missing', 'status'])
  assert.equal(ok.level, 'pass')
  assert.equal(ok.status, 'ok')
  assert.deepEqual(ok.missing, [])

  const noRoot = executorVerifyRemoveNamedPresetEntry(repo, 'preset-dispatch-readonly', 'tool-registry-native')
  const noRootResult = verifyInstall.assessReadonlySpikeRoots(noRoot)
  assert.equal(noRootResult.level, 'fail')
  assert.equal(noRootResult.status, 'incomplete')
  assert.ok(noRootResult.missing.some(detail =>
    detail.includes('dispatch-readonly') && detail.includes('tool-registry-native')),
  `expected missing readonly native root detail: ${noRootResult.missing.join(' | ')}`)

  const wrongName = executorVerifyWrongNativeName(repo, 'preset-dispatch-spike')
  const wrongNameResult = verifyInstall.assessReadonlySpikeRoots(wrongName)
  assert.equal(wrongNameResult.status, 'incomplete')
  assert.ok(wrongNameResult.missing.some(detail =>
    detail.includes('dispatch-spike') && detail.includes('tool-registry-native') && detail.includes('name')),
  `expected spike native name detail: ${wrongNameResult.missing.join(' | ')}`)

  const duplicateRoot = executorVerifyWithNamedPresetBody(repo, 'preset-dispatch-spike', body => [
    ...body,
    '          - id: tool-registry-native',
    "            name: '@deepseek-ai/dsh-tool-registry-native'",
    '            config:',
    `              allow: [${SPIKE_NATIVE_ALLOW.join(', ')}]`,
  ])
  const duplicateResult = verifyInstall.assessReadonlySpikeRoots(duplicateRoot)
  assert.equal(duplicateResult.status, 'incomplete')
  assert.ok(duplicateResult.missing.some(detail =>
    detail.includes('dispatch-spike') && detail.includes('tool-registry-native') && detail.includes('重复')),
  `expected duplicate spike native root detail: ${duplicateResult.missing.join(' | ')}`)

  const extraCua = executorVerifySetNativeAllow(
    repo, 'preset-dispatch-readonly', [...READONLY_NATIVE_ALLOW, 'cua_run_code'])
  const extraCuaResult = verifyInstall.assessReadonlySpikeRoots(extraCua)
  assert.equal(extraCuaResult.status, 'incomplete')
  assert.ok(extraCuaResult.missing.some(detail =>
    detail.includes('dispatch-readonly') && detail.includes('allow') && detail.includes('cua_run_code')),
  `expected readonly extra CUA detail: ${extraCuaResult.missing.join(' | ')}`)

  const missingRequired = executorVerifySetNativeAllow(
    repo, 'preset-dispatch-spike', SPIKE_NATIVE_ALLOW.filter(tool => tool !== 'read_image'))
  const missingRequiredResult = verifyInstall.assessReadonlySpikeRoots(missingRequired)
  assert.equal(missingRequiredResult.status, 'incomplete')
  assert.ok(missingRequiredResult.missing.some(detail =>
    detail.includes('dispatch-spike') && detail.includes('allow') && detail.includes('read_image')),
  `expected spike missing read_image detail: ${missingRequiredResult.missing.join(' | ')}`)
})

test('executor-verify: executor bundle validates native root, exact allow, extra CUA and missing required', () => {
  const repo = executorVerifyRepoLines()
  assert.equal(verifyInstall.assessExecutorBundle(repo).status, 'ok')

  const noRoot = executorVerifyRemoveNamedPresetEntry(repo, 'preset-dispatch-executor', 'tool-registry-native')
  const noRootResult = verifyInstall.assessExecutorBundle(noRoot)
  assert.equal(noRootResult.level, 'fail')
  assert.equal(noRootResult.status, 'incomplete')
  assert.ok(noRootResult.missing.some(detail => detail.includes('tool-registry-native')),
    `expected missing executor native root detail: ${noRootResult.missing.join(' | ')}`)

  const wrongName = executorVerifyWrongNativeName(repo, 'preset-dispatch-executor')
  const wrongNameResult = verifyInstall.assessExecutorBundle(wrongName)
  assert.equal(wrongNameResult.status, 'incomplete')
  assert.ok(wrongNameResult.missing.some(detail =>
    detail.includes('tool-registry-native') && detail.includes('name')))

  const duplicateRoot = executorVerifyWithNamedPresetBody(repo, 'preset-dispatch-executor', body => [
    ...body,
    '          - id: tool-registry-native',
    "            name: '@deepseek-ai/dsh-tool-registry-native'",
    '            config:',
    `              allow: [${EXECUTOR_NATIVE_ALLOW.join(', ')}]`,
  ])
  const duplicateResult = verifyInstall.assessExecutorBundle(duplicateRoot)
  assert.equal(duplicateResult.status, 'incomplete')
  assert.ok(duplicateResult.missing.some(detail =>
    detail.includes('tool-registry-native') && detail.includes('重复')),
  `expected duplicate executor native root detail: ${duplicateResult.missing.join(' | ')}`)

  const extraCua = executorVerifySetNativeAllow(
    repo, 'preset-dispatch-executor', [...EXECUTOR_NATIVE_ALLOW, 'cua_run_code'])
  const extraCuaResult = verifyInstall.assessExecutorBundle(extraCua)
  assert.equal(extraCuaResult.status, 'incomplete')
  assert.ok(extraCuaResult.missing.some(detail =>
    detail.includes('tool-registry-native') && detail.includes('allow') && detail.includes('cua_run_code')),
  `expected executor extra CUA detail: ${extraCuaResult.missing.join(' | ')}`)

  const missingWrite = executorVerifySetNativeAllow(
    repo, 'preset-dispatch-executor', EXECUTOR_NATIVE_ALLOW.filter(tool => tool !== 'write'))
  const missingWriteResult = verifyInstall.assessExecutorBundle(missingWrite)
  assert.equal(missingWriteResult.status, 'incomplete')
  assert.ok(missingWriteResult.missing.some(detail =>
    detail.includes('tool-registry-native') && detail.includes('allow') && detail.includes('write')),
  `expected executor missing write detail: ${missingWriteResult.missing.join(' | ')}`)

  const missingShell = executorVerifySetNativeAllow(
    repo, 'preset-dispatch-executor', EXECUTOR_NATIVE_ALLOW.filter(tool => tool !== 'pwsh'))
  const missingShellResult = verifyInstall.assessExecutorBundle(missingShell)
  assert.equal(missingShellResult.status, 'incomplete')
  assert.ok(missingShellResult.missing.some(detail =>
    detail.includes('allow') && detail.includes('pwsh')))
})

test('executor-verify: checkReadonlySpikeRoots emits one PASS or FAIL line with readable detail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-protocol-readonly-spike-roots-'))
  try {
    const ymlPath = join(dir, 'cordis.patch.yml')
    const repo = executorVerifyRepoLines()
    writeFileSync(ymlPath, repo.join('\n'))
    const okLines = executorVerifyCapture(() => verifyInstall.checkReadonlySpikeRoots(dir))
    assert.equal(okLines.length, 1)
    assert.match(okLines[0], /^\[PASS\] readonly-spike-roots — /)

    const extraCua = executorVerifySetNativeAllow(
      repo, 'preset-dispatch-readonly', [...READONLY_NATIVE_ALLOW, 'cua_run_code'])
    writeFileSync(ymlPath, extraCua.join('\n'))
    const failLines = executorVerifyCapture(() => verifyInstall.checkReadonlySpikeRoots(dir))
    assert.equal(failLines.length, 1)
    assert.match(failLines[0], /^\[FAIL\] readonly-spike-roots — /)
    assert.match(failLines[0], /dispatch-readonly/)
    assert.match(failLines[0], /cua_run_code/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
