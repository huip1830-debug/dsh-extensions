// dispatch-protocol — always-on dispatch discipline for DSH sessions.
//
// Four mechanisms, all DSH-only:
//   1. One system-prompt section, so every request (main agent and every
//      subagent) carries the six dispatch rules. Independent of which skills
//      the model chose to load.
//   2. A write guard at the tool boundary (0.9.0): a root agent's `write`/`edit`
//      outside the control-plane allowlist is rejected before it runs, unless
//      `dispatch/override.json` carries a reason written in this session. The
//      rejection is a tool error — the turn continues — and it costs no model
//      step, which is what the 0.8.x turn-end nudge could not do: all 45 located
//      nudge deliveries happened after the final answer and none produced a
//      dispatch (spec 2026-11-04-dispatch-write-policy.md §1). The correction
//      point moved from "after the fact" to "before the action".
//   3. A completion checkpoint: when a child agent finishes, the parent gets one
//      short reminder to read the diff and re-run the command the child claims.
//      Delivery waits for the parent's next turn-stopping, so a parent that
//      already acted on the report is skipped instead of re-reminded.
//      Static rules alone get skipped; a timed reminder does not.
//   4. A structural sandbox narrowing (0.22.0, spec
//      2026-11-23-dispatch-readonly-route-sandbox.md): children composed from a
//      preset in `readonlySandbox.presets` get a `sandbox/mode` event at
//      `agent/created`, keyed by the durable `agent-preset/selected` record
//      instead of the delegation label's text prefix. 0.25.0 extends the same
//      anchor to the spike (`dispatch-spike` preset + `subagent_spike` tool);
//      model-pin's role table is retired, so no mechanism reads a label.
//
// 0.17.0 removed the five turn-end state gates（Wait / Verify / Contract /
// Review / Handoff）. They were checkable reminders about the turn just closed,
// and in real sessions they almost never changed the next action: each one cost
// an extra model step in the same turn, added a message the user had to read,
// and the evidence they recited was already in the observation row and the
// decision log. The write guard (before the action) and the checkpoint (after a
// child settles) are the two corrections that demonstrably worked; the rest was
// narration.
//
// Every guard decision that is not a control-plane write — allowed by override,
// denied, or denied in shadow mode — is appended to one shared decision log, so
// "never fired" and "fired and was silenced" stay distinguishable. Control-plane
// writes are deliberately not logged: they are the main agent's legitimate work.
//
// Why a plugin instead of AGENTS.md: AGENTS.md is shared with Codex, OpenCode
// and Claude Code, where this DSH-specific delegation discipline does not
// apply.
//
// Extension points (installed dsh 0.3.0-rc.1):
//   - `ctx.systemPrompt.section({ name, order, text, interpolate })`
//   - `ctx.tools.guard(fn)` — sync and monotonic; a returned string rejects that
//     one call and the model sees `Error: <reason>` while the turn continues.
//     Registered as `ctx.effect(() => ctx.tools.guard(guard))` so the disposer
//     removes it with the plugin.
//   - `ctx.tools.include(registry)` + `AgentToolRegistry.set(agent, names)` —
//     conditional visibility. `0.3.0-rc.1` provides `AgentToolRegistry` and
//     `ctx.tools.include`, but no `{ when }` option on `ctx.tools.register`.
//     `AgentToolRegistry` comes from `@deepseek-ai/dsh-tools/pipeline` and is
//     shared with the host.
//   - `agent/created({ agent })` — subagent children carry
//     `session.header.parentSession` and `origin === 'subagent'`.
//   - `subagent/end(info)` — settlement; `stopReason` says how it ended.
//   - `ctx.agents.get(parentSessionId).followup(userMessage)`.
//   - per-agent `agent/turn-stopping({ turn, signal })` — serial, fired while the
//     turn is about to close and before `turn/end` commits; a listener that
//     steers runs another step in the same turn, so a reminder costs one step and
//     cannot fire twice for the same turn.
//   - `session.snapshotEvents()` — committed `tool/call` events carry their own
//     `turn`, `name` and JSON `arguments`.
import { randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { AUTO_TEXT, resolveConfig, resolveRulesPreset } from './lib/config.mjs'
import { createBudgetBook } from './lib/budget-ledger.mjs'
import {
  BUDGET_COMMAND_NAME, BUDGET_COMMAND_USAGE, BUDGET_DIAGNOSTICS_FILENAME,
  agentStatusObservation, delegationEndObservation, delegationStartObservation,
  formatBudgetSnapshot, parseBudgetCommand, parseToolCallData, sessionEventToObservation,
  toolCallCacheKey,
} from './lib/budget-runtime.mjs'
import {
  EXECUTOR_DENY_TOOLS, EXECUTOR_PRESET_ID, EXECUTOR_TOOL_NAME, READONLY_SPIKE_DENY_TOOLS,
} from './lib/executor.mjs'
import { DEFAULT_PROJECT_SWITCH, PROJECT_MODES, readProjectMode, readProjectPolicy, writeProjectMode } from './lib/project.mjs'
import { callTouchesFile, summarizeTurn } from './lib/tool-calls.mjs'
import { evaluateWritePolicy, normalizePath, renderDenyText, toCwdRelative } from './lib/write-policy.mjs'
import {
  COLLECT_TOOL_NAME, DEFAULT_COLLECT_TIMEOUT_MS, MAX_COLLECT_TIMEOUT_MS,
  MIN_COLLECT_TIMEOUT_MS, WAIT_AGENT_TOOL_NAME, runWaveWait,
} from './lib/wave-wait.mjs'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

export const name = 'dispatch-protocol'
export const inject = ['systemPrompt', 'agents', 'tools']

// ---------------------------------------------------------------------------
// 0.15.0 项目策略文件（spec `2026-11-17-project-policy-design.md` §2.3）：把
// `dispatch/protocol.json` 里出现的字段投影到「本次判定」的配置副本上。
//
// 两个投影点共用一条口径：字段缺省即回落 profile 的原值；只读、不缓存判定结果
// （策略文件按 `(路径, mtime)` 记忆化在 `lib/project.mjs` 里），且返回的必须是
// 新对象——profile 配置是进程级共享的，就地改 `config.writePolicy` 会让一个
// 项目的策略泄漏到其它项目。

/**
 * 把策略字段并入一次写入判定用的 writePolicy 副本（§2.3 写入守卫一行）。
 *
 * 0.17.0 起项目策略只剩 `mode` / `rules` / `allowlist` 三个字段：原先给五个
 * 收尾闸门用的 `controlPlanePatterns` / `verify.commands` / `contract.patterns`
 * / `docs.patterns` 随闸门一并删除。
 * @param writePolicy - 已解析的 `writePolicy` 段（profile 值）。
 * @param policy - `readProjectPolicy` 的返回值；缺字段即回落。
 * @returns 供本次判定使用的新 writePolicy 对象；`writePolicy` 本身不被修改。
 */
function applyPolicyToWritePolicy(writePolicy, policy) {
  const allowlist = policy?.allowlist
  if (allowlist === undefined) return writePolicy
  return { ...writePolicy, allowlist }
}

/**
 * 把一个 JSON 对象渲染成提示词段正文，口径与 `resolveConfig` 完全一致
 * （标题 + 编号规则 + 空行 + footer）。
 * @param rules - 规则正文数组（不带编号）。
 * @param footer - 收尾段。
 * @returns the section body.
 */
function renderRulesText(rules, footer) {
  const numbered = rules.map((rule, index) => `${index + 1}. ${rule}`).join('\n')
  return ['## 派发纪律（DSH）', '', numbered, '', footer].join('\n')
}

/**
 * 进程内 `(mode, rules)` 渲染缓存：提示词段每次 assemble 都会求值，business
 * 预设是冻结常量（`resolveRulesPreset` 忽略 profile），重复拼 3KB 字符串没有意义。
 */
const presetTextCache = new Map()

/**
 * 按项目策略选提示词正文（§2.3 提示词段一行）。
 * @param policy - `readProjectPolicy` 的返回值。
 * @param config - the resolved plugin config（`text` 是 profile 的回落值）。
 * @returns 提示词段正文；非 business 一律回落 `config.text`（逐字节不变）。
 */
function projectTextFor(policy, config) {
  if (policy?.rules !== 'business') return config.text
  let cached = presetTextCache.get('business')
  if (cached === undefined) {
    const preset = resolveRulesPreset('business', config)
    cached = renderRulesText(preset.rules, preset.footer)
    presetTextCache.set('business', cached)
  }
  return cached
}

/** 原子写一个 JSON 文件：同目录临时文件 + `rename`（与 `lib/project.mjs` 同款口径）。 */
function writeJsonAtomically(file, document) {
  const temporary = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, `${JSON.stringify(document)}\n`)
    renameSync(temporary, file)
  } catch (error) {
    // rename 失败时临时文件可能已经存在：清掉，不留 `.tmp-<pid>-<rand>` 垃圾。
    try {
      unlinkSync(temporary)
    } catch {
      // 临时文件从未创建（mkdir/write 就失败了）。
    }
    throw error
  }
}

/**
 * 把 `projectSwitch.path` 解析成 `{ file, relative }`（命令层读写用）。
 *
 * `lib/project.mjs` 的解析器是私有函数且不在本批白名单里，所以这里复用同一套
 * 归一化（`normalizePath` / `toCwdRelative` 仍只有 `write-policy.mjs` 一份实现），
 * 只补「必须在 cwd 内」这一步：逃出 cwd 或无法解析一律返回 undefined，调用方
 * 回落 0.14 的 `writeProjectMode`（读写都由它给出权威的失败原因）。
 * @param cwd - 会话工作目录。
 * @param projectSwitch - 已解析的 `projectSwitch` 段。
 * @returns `{ file: absolute, relative: cwd-relative posix }`, or undefined.
 */
function resolveProjectFile(cwd, projectSwitch) {
  const settings = projectSwitch ?? DEFAULT_PROJECT_SWITCH
  const normalizedCwd = normalizePath(cwd)
  const normalizedPath = normalizePath(settings.path ?? DEFAULT_PROJECT_SWITCH.path)
  if (normalizedCwd === undefined || normalizedPath === undefined) return undefined
  // 与 `write-policy.mjs#toCwdRelative` 同一套绝对路径判定（盘符或根斜杠）。
  const absolute = /^[A-Za-z]:\//.test(normalizedPath) || normalizedPath.startsWith('/')
  const file = absolute ? normalizedPath : join(normalizedCwd, normalizedPath)
  const relative = toCwdRelative(file, cwd)
  if (relative === undefined || relative === '') return undefined
  if (relative === '..' || relative.startsWith('../')) return undefined
  return { file, relative }
}

/**
 * 切换档位时保留策略文件里的其它字段（§2.3 新条款）。
 *
 * `writeProjectMode` 只写 `{"mode":…}`，按它切换会把用户手写的 `rules` /
 * `allowlist` / `verify` 等整份策略抹掉。这里先读现有 JSON，再原子写
 * `{ ...existing, mode }`；文件不存在 / 坏 JSON / 顶层不是对象时**仍走
 * `writeProjectMode`**，保持 0.14 行为（也是既有断言的口径）。
 * @param cwd - 会话工作目录。
 * @param projectSwitch - 已解析的 `projectSwitch` 段。
 * @param mode - `'full' | 'shadow' | 'off'`。
 * @returns 与 `writeProjectMode` 相同的 `{ ok, file?, mode?, reason?, error? }`。
 */
function mergeModeIntoPolicyFile(cwd, projectSwitch, mode) {
  const settings = projectSwitch ?? DEFAULT_PROJECT_SWITCH
  try {
    if (!PROJECT_MODES.includes(mode)) return { ok: false, reason: 'invalid-path' }
    if (typeof cwd !== 'string' || cwd.trim() === '') return { ok: false, reason: 'invalid-cwd' }
    const resolved = resolveProjectFile(cwd, settings)
    // 路径非法 / 逃出 cwd / cwd 归一化失败：交给 `writeProjectMode` 给出权威原因。
    if (resolved === undefined) return writeProjectMode(cwd, settings, mode)
    let existing
    try {
      const parsed = JSON.parse(readFileSync(resolved.file, 'utf8'))
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) existing = parsed
    } catch {
      // 文件缺失或坏 JSON：0.14 行为，只写 mode。
    }
    if (existing === undefined) return writeProjectMode(cwd, settings, mode)
    writeJsonAtomically(resolved.file, { ...existing, mode })
    return { ok: true, file: resolved.relative, mode }
  } catch (error) {
    return { ok: false, reason: 'write-failed', error: error?.message ?? String(error) }
  }
}

/** 读一个 JSON 文件；不存在 / 坏 JSON / 读失败都返回 undefined（best-effort）。 */
function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 判断一个值是否是普通对象（数组与 null 都不算）。 */
function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 扫描项目并生成 `dispatch/protocol.json` 的内容（§2.5，全部 best-effort）。
 *
 * 0.17.0 起策略只剩 `mode` / `rules` / `allowlist`：五个收尾闸门删除后，
 * 它们的验证命令 / 契约面 / 文档口径字段一并删除。检测失败只回落默认值，绝不
 * 抛错。
 * @param cwd - 会话工作目录。
 * @returns the policy document to write.
 */
function detectProjectPolicy(cwd) {
  const packageJson = readJsonFile(join(cwd, 'package.json'))
  const hasPackageJson = isPlainRecord(packageJson)

  // 文档目录：存在 docs/ 时把整棵目录纳入主控白名单。
  const allowlist = existsSync(join(cwd, 'docs')) ? ['dispatch/', 'docs/'] : ['dispatch/']

  // 预设：DSH 插件（package.json#dsh.bundle / dsh.client）用 plugin 规则，其余
  // 项目用精简的 business 规则（spec §2.5 第 1 步）。
  const dsh = hasPackageJson && isPlainRecord(packageJson.dsh) ? packageJson.dsh : {}
  const rules = Object.hasOwn(dsh, 'bundle') || Object.hasOwn(dsh, 'client') ? 'plugin' : 'business'

  return {
    mode: 'full',
    rules,
    allowlist,
  }
}

/**
 * `/dispatch init`（§2.5）：扫项目、写出一份贴合的 `dispatch/protocol.json`。
 *
 * 已存在即拒绝：文件是唯一真相，覆盖会丢掉用户手写的策略。全部 best-effort——
 * 任何异常都变成 `{ kind: 'error' }`，绝不抛回宿主。
 * @param cwd - 会话工作目录。
 * @param projectSwitch - 已解析的 `projectSwitch` 段。
 * @returns the command result `{ kind, text }`.
 */
function runInit(cwd, projectSwitch) {
  try {
    const resolved = resolveProjectFile(cwd, projectSwitch)
    if (resolved === undefined) return { kind: 'error', text: 'init 失败：项目策略文件路径非法' }
    if (existsSync(resolved.file)) {
      return { kind: 'error', text: `已存在 ${resolved.relative}，未覆盖；先查看或删除该文件后再 /dispatch init` }
    }
    const document = detectProjectPolicy(cwd)
    writeJsonAtomically(resolved.file, document)
    return {
      kind: 'success',
      text: `已生成 ${resolved.relative}（preset: ${document.rules}，白名单 ${document.allowlist.length} 项）；随时 /dispatch off|auto|shadow|full 切档`,
    }
  } catch (error) {
    const detail = error?.message === undefined ? '' : `（${error.message}）`
    return { kind: 'error', text: `init 失败：write-failed${detail}` }
  }
}

/**
 * Build a complete user-role message. `Agent.followup` takes a `UserMessage`,
 * not a bare `{ content }`; a message without `role` is rejected by the provider.
 * @param text - the message text.
 * @returns a user message the session layer accepts.
 */
function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/**
 * 判定：子代理整个会话是否零写入（只读勘察）。
 *
 * 0.4.0 起与计数工具共用 `callTouchesFile`（现位于 `lib/tool-calls.mjs`）：`write`/`edit` 尝试即算，`pwsh`
 * 命中变更动词也算——样本 session-82db5b7d 的 W-5 用 `Remove-Item` 删死代码、
 * 零 write/edit，被判只读而静默。判定抛错时返回 `false`（按执行类处理），
 * 与检查点「宁可多提醒」的防御风格一致。
 * @param agent - the settled child agent.
 * @returns true when the child never attempted a file mutation.
 */
function ranReadOnly(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    return !events.some(event => event?.type === 'tool/call' && callTouchesFile(event.data?.name, event.data?.arguments))
  } catch {
    return false
  }
}

/** Child descriptor label, used only for the checkpoint text. */
function readLabel(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type === 'subagent/descriptor' && typeof event.data?.label === 'string') return event.data.label
    }
  } catch {
    // label is presentation data only
  }
  return undefined
}

/**
 * Deliver one model-facing message while the turn is still open.
 * @param agent - the delegating agent.
 * @param text - the message text.
 * @returns the delivery result, or undefined when the agent cannot be steered.
 */
function steerText(agent, text) {
  const message = userMessage(text)
  if (typeof agent?.steer === 'function') return agent.steer(message)
  if (typeof agent?.inject === 'function') return agent.inject(message)
  return undefined
}

/**
 * Append one accounting line for a reminder decision.
 *
 * One line per decision, silenced ones included: the log is the only place that
 * separates "never fired" from "fired and was silenced". Best-effort by design —
 * a full disk or a bad path must never close a turn.
 * @param log - the resolved decision-log path, or false when logging is off.
 * @param agent - the agent the decision belongs to.
 * @param payload - `{ turn, kind, decision, reason?, childId?, label?, writes?, files?, delegations?, tool?, file?, mode? }`.
 */
function recordDecision(log, agent, payload) {
  if (log === false) return
  try {
    const line = JSON.stringify({
      time: new Date().toISOString(),
      session: agent?.session?.id ?? agent?.id ?? null,
      turn: payload.turn ?? null,
      kind: payload.kind,
      decision: payload.decision,
      ...(payload.reason === undefined ? {} : { reason: payload.reason }),
      ...(payload.childId === undefined ? {} : { childId: payload.childId }),
      ...(payload.label === undefined ? {} : { label: payload.label }),
      ...(payload.writes === undefined ? {} : { writes: payload.writes }),
      ...(payload.files === undefined ? {} : { files: payload.files }),
      ...(payload.delegations === undefined ? {} : { delegations: payload.delegations }),
      // 0.9.0 写入守卫：`tool`/`file` 是被放行或被拦下的具体调用，`mode` 区分
      // enforce 与 shadow（shadow 只记日志、绝不拦）。守卫的记录没有回合，`turn`
      // 落成 null。
      ...(payload.tool === undefined ? {} : { tool: payload.tool }),
      ...(payload.file === undefined ? {} : { file: payload.file }),
      ...(payload.mode === undefined ? {} : { mode: payload.mode }),
    })
    appendFileSync(log, `${line}\n`)
  } catch {
    // accounting must never break the host
  }
}

/**
 * 从工具调用参数里取目标路径。
 *
 * 只认 `file_path` 与 `path` 两个键（spec §4）：别的键既可能是目录也可能是
 * 命令，猜错会误拦。取不到就是「没有写入路径」，守卫放行。
 * @param args - `exec.arguments`（已解析的冻结对象）。
 * @returns the path, or undefined when the call names none.
 */
function readArgumentPath(args) {
  if (typeof args !== 'object' || args === null) return undefined
  const path = args.file_path ?? args.path
  return typeof path === 'string' && path !== '' ? path : undefined
}

/**
 * 读会话开始时间（毫秒），用于 override 新鲜度判断。
 *
 * 只读 `session.header.createdAt`：0.3 宿主的 `Session` 在 header 之外不暴露创建
 * 时间。取不到就返回 undefined，判定退化为 fail-open（仍记
 * `reason: override-unbounded`）。
 * @param session - the agent's session handle.
 * @returns epoch milliseconds, or undefined.
 */
function readSessionStart(session) {
  const start = session?.header?.createdAt
  return typeof start === 'number' && Number.isFinite(start) ? start : undefined
}

/**
 * Build the tool-boundary guard (0.9.0, spec §4).
 *
 * 豁免顺序：没有 `agent`（宿主无作用域）→ 子代理（执行面，`origin ===
 * 'subagent'`）→ 工具不在 `writePolicy.tools` → 参数里没有路径。剩下的一律
 * 交给 `evaluateWritePolicy` 判定；判定为名单内时不写日志（控制面写入不制造
 * 噪音），override 放行记 `reason: 'override'`，拒绝记 `no-override`/`stale`/
 * `invalid` 并在 enforce 下返回拒绝串。
 *
 * 整个守卫包在 try/catch 里：守卫的 bug 绝不能影响宿主，任何异常都按放行处理
 * （fail-open）。
 * @param config - the resolved plugin config.
 * @returns a sync guard `(exec) => string | undefined`.
 */
function makeGuard(config) {
  const policy = config.writePolicy
  // 0.13.0 项目级开关：`off` 的决定日志每 `(session, cwd)` 只记一条（spec §3.4），
  // 否则一次会话里每次写入都会多一行噪音。
  const reported = new Set()
  return (exec) => {
    try {
      const agent = exec?.agent
      if (agent === undefined || agent === null) return undefined
      const session = agent.session
      // 子代理是执行面：它写 src/tests/scripts 正是派发要的结果。
      if (session?.header?.origin === 'subagent') return undefined
      const tool = exec?.name
      if (typeof tool !== 'string' || !policy.tools.includes(tool)) return undefined
      const file = readArgumentPath(exec?.arguments)
      if (file === undefined) return undefined

      const cwd = session?.header?.cwd
      // 0.13.0 项目级开关（spec §3.3）：`off` 直接放行（只留一条决定日志），
      // `shadow` 让判定照跑但不返回拒绝串。0.16.0 起 `auto` 同样放行（默认档，
      // 不写日志）。模式判定 fail-open，读不到标记文件不再等于 full。
      // 0.15.0：同一次读取带回策略字段（spec §2.3），守卫按项目的 allowlist
      // 判定；`off`/`shadow` 分支与 0.14 行为一致。
      const projectPolicy = readProjectPolicy(cwd, config.projectSwitch)
      const projectMode = projectPolicy.mode
      // 0.16.0：auto 与 off 一样直接放行；区别只在日志——off 保留每会话一条
      // `project-off`，auto 是默认档、不是一次判定，不写决定日志。
      if (projectMode === 'off' || projectMode === 'auto') {
        if (projectMode === 'off') {
          const key = `${session?.id ?? ''}\0${cwd ?? ''}`
          if (!reported.has(key)) {
            reported.add(key)
            recordDecision(config.log, agent, {
              kind: 'project', decision: 'suppressed', reason: 'project-off',
            })
          }
        }
        return undefined
      }
      const effectivePolicy = applyPolicyToWritePolicy(policy, projectPolicy)
      const result = evaluateWritePolicy({
        file, cwd, tool, config: effectivePolicy, sessionStart: readSessionStart(session),
      })

      if (result.decision === 'allow') {
        // 控制面写入是主控的合法动作：放行且不留噪音。
        if (result.reason === 'allowlist') return undefined
        recordDecision(config.log, agent, {
          kind: 'write-policy', decision: 'allowed', reason: result.reason, tool, file,
        })
        return undefined
      }

      // 项目 shadow：拒绝改为一条 `project-shadow` 记录，永不返回拒绝串。
      if (projectMode === 'shadow') {
        recordDecision(config.log, agent, {
          kind: 'write-policy', decision: 'allowed', reason: 'project-shadow', tool, file, mode: 'shadow',
        })
        return undefined
      }

      recordDecision(config.log, agent, {
        kind: 'write-policy',
        decision: 'denied',
        reason: result.reason,
        tool,
        file,
        mode: policy.mode,
      })
      if (policy.mode === 'shadow') return undefined
      return renderDenyText({
        tool, file, allowlist: effectivePolicy.allowlist, overridePath: policy.overridePath,
      })
    } catch {
      // 守卫自己出错时按放行处理：绝不影响宿主。
      return undefined
    }
  }
}

/** `/dispatch` 的用法行：参数不在四档或 `init` 时原样返回（spec §3.1 第 3 步、§2.5 第 4 条）。 */
const COMMAND_USAGE = '用法：/dispatch [off|auto|shadow|full|init]（无参=查询）'

/**
 * 注册宿主命令 `/dispatch`（0.14.0，spec `2026-11-17-dispatch-ui-design.md` §3.1）。
 *
 * 命令是「文件唯一真相」的第二个写入口：无参读 `readProjectMode`，带参写
 * `writeProjectMode`（0.15.0 起走 `mergeModeIntoPolicyFile`，只替换 mode 并保留
 * 策略字段），`init` 生成一份项目策略文件（spec §2.5），和 UI 控件读写同一个
 * 标记文件。不写决定日志——日志只记守卫/检查点的判定，命令是用户显式
 * 动作，不需要记账。
 *
 * 注册用可选服务注入 `ctx.inject(['commands'], …)`，而不是插件顶层的 `inject`
 * 数组：`commands` 是可选能力，放进顶层会让 headless/ACP 宿主因为缺服务而整个
 * 插件不加载。没有 `inject`（测试/老宿主）或注入不回调用时静默跳过，`apply`
 * 不得因此抛错。
 *
 * 命令执行面全程 try/catch：handler 的任何异常都变成 `{ kind: 'error' }`，命令
 * 执行失败不能影响宿主回合。
 * 0.27.0：写档成功后调用 `refreshAgent` 立即重算当前 Agent 的升级工具可见性
 * （spec §6.3）；写档失败不刷新。
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config (`projectSwitch` is read here).
 * @param refreshAgent - `registerUpgradeTool` 返回的可见性重算函数。
 */
function registerCommand(ctx, config, refreshAgent = () => {}) {
  if (typeof ctx?.inject !== 'function') return
  const handler = ({ agent, rawInput } = {}) => {
    try {
      const session = agent?.session
      const cwd = session?.header?.cwd
      if (typeof cwd !== 'string' || cwd.trim() === '') {
        return { kind: 'error', text: '无法确定会话工作目录' }
      }
      const settings = config.projectSwitch
      // 只有 undefined（宿主没给参）与字符串算参数形态：数组/对象/数字不是
      // 「无参查询」，按用法错误处理，否则一次畸形调用会被静默当成查询。
      if (rawInput !== undefined && typeof rawInput !== 'string') {
        return { kind: 'error', text: COMMAND_USAGE }
      }
      const argument = typeof rawInput === 'string' ? rawInput.trim().toLowerCase() : ''
      if (argument === '') {
        return { kind: 'success', text: `当前项目档位：${readProjectMode(cwd, settings)}` }
      }
      // 0.15.0 新增子命令（spec §2.5）：扫项目并生成策略文件。已存在即拒绝，
      // 不覆盖用户手写的策略。
      if (argument === 'init') {
        const result = runInit(cwd, settings)
        if (result.kind === 'success') {
          try {
            refreshAgent(agent)
          } catch {
            // visibility refresh is advisory; the file is already written
          }
        }
        return result
      }
      if (!PROJECT_MODES.includes(argument)) return { kind: 'error', text: COMMAND_USAGE }

      // 0.15.0 §2.3：切换档位只替换 `mode`，文件里其它策略字段必须保留；文件
      // 缺失 / 坏 JSON 时该函数仍走 0.14 的 `writeProjectMode`（只写 mode）。
      const written = mergeModeIntoPolicyFile(cwd, settings, argument)
      if (!written.ok) {
        const detail = written.error === undefined ? '' : `（${written.error}）`
        return { kind: 'error', text: `保存失败：${written.reason}${detail}` }
      }
      // 0.27.0：写档成功后立即重算；写档失败保持旧可见性直到下一个事件。
      try {
        refreshAgent(agent)
      } catch {
        // visibility refresh is advisory; the file is already written
      }
      // `enabled: false` 时文件照写（文件是唯一真相），但要提示「当前不生效」，
      // 否则用户会以为切换失败。
      const suffix = settings.enabled === false ? '；注意：项目开关已关闭，本文件当前不生效' : ''
      return { kind: 'success', text: `已切换为 ${written.mode}（${written.file}）${suffix}` }
    } catch (error) {
      const detail = error?.message === undefined ? '' : `（${error.message}）`
      return { kind: 'error', text: `保存失败：write-failed${detail}` }
    }
  }

  try {
    ctx.inject(['commands'], (cctx) => {
      try {
        const register = () => cctx.commands.register({
          name: 'dispatch',
          description: '查看/切换当前项目的派发纪律档位',
          input: { hint: '[off|auto|shadow|full|init]' },
          handler,
        })
        // 与 DSH settings README 的写法一致：disposer 交给子上下文的 effect，
        // 插件卸载时命令随之注销。
        if (typeof cctx.effect === 'function') return cctx.effect(register)
        return register()
      } catch {
        // 子上下文没有 commands 服务：命令能力静默缺席，其余机制照常。
        return undefined
      }
    })
  } catch {
    // 宿主拒绝可选注入（服务缺失）：静默跳过，绝不影响插件加载。
  }
}

/** 0.16.0 升级工具名；`AUTO_TEXT` 正文里逐字引用。 */
const UPGRADE_TOOL_NAME = 'dispatch_upgrade_full'

/**
 * 打印一条升级工具诊断；诊断自身异常绝不能影响插件加载。
 * @param ctx - the plugin context.
 * @param message - the diagnostic text.
 */
function warnUpgradeTool(ctx, message) {
  try {
    ctx?.logger?.warn?.(`dispatch-protocol: ${message}`)
  } catch {
    // diagnostics must never break plugin load
  }
}

/**
 * 计算一个 Agent 应当看到的升级工具名集合（spec §6.3/§6.4）。
 *
 * 只读：每次都用 `readProjectPolicy` 重新读档（该函数按 `(路径, mtime)` 记忆化，
 * 外部改文件后下一次读取自然命中新内容）。子代理一律 `[]`——不因项目档位是 auto
 * 而放行；根代理只在当前项目档位 `auto` 时得到 `[UPGRADE_TOOL_NAME]`，
 * `off`/`shadow`/`full` 都是 `[]`。读不到 cwd、读档抛错、没有 session 都按不可
 * 见处理，绝不把异常抛给宿主。
 * @param agent - the Agent whose visibility is being computed.
 * @param config - the resolved plugin config (`projectSwitch` is read here).
 * @returns the tool names the Agent may see; empty hides the tool.
 */
function upgradeVisibility(agent, config) {
  try {
    const session = agent?.session
    if (session?.header?.origin === 'subagent') return []
    const cwd = session?.header?.cwd
    if (typeof cwd !== 'string' || cwd.trim() === '') return []
    return readProjectPolicy(cwd, config.projectSwitch).mode === 'auto' ? [UPGRADE_TOOL_NAME] : []
  } catch {
    return []
  }
}

/**
 * 注册模型可调用的单向升级工具（spec `2026-11-18-dispatch-auto-mode-design.md`
 * §2.4；0.27.0 改用宿主 `AgentToolRegistry`，spec §6.2/§6.3）。
 *
 * 注册顺序固定为 `new AgentToolRegistry()` → `registry.register(definition)` →
 * `ctx.tools.include(registry)` → 按 Agent `set(agent, names)`：先注册再 include，
 * 让同名冲突或环在加载期失败；两个 disposer 都交给 `ctx.effect`，插件卸载时一并
 * 移除。`0.3.0-rc.1` 只提供 `AgentToolRegistry` 与 `ctx.tools.include`：
 * `ctx.tools.register(definition, { when })` 不是可用契约，本函数**不得**退回
 * 无条件 `ctx.tools.register`。`include` 缺失或注册失败都会在同一 `try/catch`
 * 内抛出并只放弃升级工具（warn 一次），提示段、写入守卫、检查点、只读沙箱继续
 * 注册。
 *
 * 可见性刷新时机（spec §6.3）：插件加载时 `agents.list()` 的历史 Agent、
 * `agent/created`、`session/event` 的 `agent-preset/selected`、`agent/pre-step`；
 * `/dispatch` 与 execute 写档成功后由返回值 `refresh` 立即重算。`set` 从下一步
 * 生效，因此 execute 内部仍保留档位守卫兜住同步竞争。
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config.
 * @returns `refresh(agent)`，供命令与 execute 写档后重算；工具不可用时返回 no-op。
 */
function registerUpgradeTool(ctx, config, getRefresh = () => () => {}) {
  const noRefresh = () => {}
  const definition = {
    name: UPGRADE_TOOL_NAME,
    description: 'Switch the current project from the auto dispatch mode to full. Call only after the user explicitly confirms; never call on your own.',
    parameters: {
      type: 'object',
      properties: {
        confirmed: { type: 'boolean', description: 'true only after the user explicitly agreed to switch to full' },
      },
      required: ['confirmed'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      if (args?.confirmed !== true) throw new Error('user confirmation is required')
      const agent = exec?.agent
      const session = agent?.session
      const cwd = session?.header?.cwd
      if (typeof cwd !== 'string' || cwd.trim() === '') {
        throw new Error('cannot determine the session working directory')
      }
      const current = readProjectPolicy(cwd, config.projectSwitch).mode
      if (current === 'full') return '已是 full，无需切换'
      if (current !== 'auto') throw new Error(`current mode is ${current}; only auto can be upgraded`)
      const written = mergeModeIntoPolicyFile(cwd, config.projectSwitch, 'full')
      if (!written.ok) throw new Error(`switch failed: ${written.reason}`)
      recordDecision(config.log, agent, {
        kind: 'project', decision: 'switched', reason: 'user-confirmed', mode: 'full', file: written.file,
      })
      // 0.27.0：写档成功后立即重算，下一步不再向该 Agent 提供升级工具。
      try {
        getRefresh()(agent)
      } catch {
        // visibility refresh is advisory; the write already succeeded
      }
      return `已切换为 full（${written.file}）；后续步骤按 full 执行。`
    },
  }
  let registry
  try {
    registry = new AgentToolRegistry()
    ctx.effect(() => registry.register(definition), 'dispatch-protocol: upgrade tool')
    ctx.effect(() => ctx.tools.include(registry), 'dispatch-protocol: upgrade tool registry')
  } catch (error) {
    // 注册/ include 局部失败：只放弃升级工具，其余机制继续（spec §6.7）。
    warnUpgradeTool(ctx, `upgrade tool unavailable: ${error?.message ?? String(error)}`)
    return noRefresh
  }

  /** 写入一个 Agent 的升级工具可见集合；单个 Agent 失败只记录并继续。 */
  const refreshUpgrade = (agent) => {
    if (agent === undefined || agent === null) return
    try {
      registry.set(agent, upgradeVisibility(agent, config))
    } catch (error) {
      warnUpgradeTool(
        ctx,
        `cannot refresh upgrade-tool visibility for agent ${agent?.id ?? '?'}: ${error?.message ?? String(error)}`,
      )
    }
  }
  return refreshUpgrade
}

/**
 * 读可选 `subagents` 服务，不把它放进顶层 inject。
 * @param ctx - plugin context.
 * @returns the live service, or undefined when the host lacks it.
 */
function optionalSubagents(ctx) {
  try {
    const direct = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
    if (direct !== undefined) return direct
  } catch {
    // optional service lookup must never break plugin load
  }
  try {
    return ctx?.subagents
  } catch {
    return undefined
  }
}

/** Emit one wave-wait diagnostic; diagnostics must never break the host. */
function warnWaveWait(ctx, message) {
  try {
    ctx?.logger?.warn?.(`dispatch-protocol: ${message}`)
  } catch {
    // diagnostics are advisory
  }
}

/** 0.30.0: emit one executor diagnostic; diagnostics must never break the host. */
function warnExecutor(ctx, message) {
  try {
    ctx?.logger?.warn?.(`dispatch-protocol: ${message}`)
  } catch {
    // diagnostics are advisory
  }
}

/** Read the per-Agent scoped `tools.restrict` function without throwing. */
function restrictFnOf(agent) {
  try {
    const restrict = agent?.ctx?.tools?.restrict
    return typeof restrict === 'function' ? restrict : undefined
  } catch {
    return undefined
  }
}

/** 0.29.0: the render text carries only the status outcome, never child prose. */
const COLLECT_STATUS_HINT = {
  settled: '当前树内工作已全部收尾；统一读取完成通知并验收。',
  message: '收到用户或子代理消息；先处理该消息，不要立即盲目续等。',
  timeout: '等待达到预算；子代理未取消，检查一次状态或处理停滞。',
  idle: '调用时没有进行中的树工作；读取已有结果或继续现有工作，不重复收集。',
}

/**
 * Register `dispatch_collect` on its own `AgentToolRegistry` and compute the
 * per-Agent collect visibility plus the exact `wait_agent` deny restriction.
 * @param ctx - plugin context.
 * @param config - resolved plugin config.
 * @returns `refresh(agent)`; a no-op when `waveWait.enabled` is false.
 */
function registerWaveWait(ctx, config) {
  const noRefresh = () => {}
  if (!config.waveWait.enabled) return noRefresh

  const definition = {
    name: COLLECT_TOOL_NAME,
    description: 'Wait once for all active subagent work under the current root agent to settle. Use after dispatching a wave of independent subagents when only waiting remains; do not poll with wait_agent or shell sleep. Returns early on a user or child-agent message; timeout never cancels children.',
    parameters: {
      type: 'object',
      properties: {
        timeout_ms: {
          type: 'integer',
          minimum: MIN_COLLECT_TIMEOUT_MS,
          maximum: MAX_COLLECT_TIMEOUT_MS,
          description: 'Optional wait budget in milliseconds; defaults to 900000. Timeout never cancels children.',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status'],
        properties: {
          status: { type: 'string', enum: ['settled', 'message', 'timeout', 'idle'] },
        },
      },
      render: (_args, value) => {
        const status = value?.status
        const hint = COLLECT_STATUS_HINT[status] ?? '等待结束。'
        return [{ type: 'text', text: `dispatch_collect status: ${status}。${hint}` }]
      },
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined || agent === null) {
        throw new Error('dispatch_collect requires a calling agent')
      }
      if (!config.waveWait.enabled) {
        throw new Error('dispatch_collect is disabled (waveWait.enabled is false)')
      }
      const session = agent.session
      if (session?.header?.origin === 'subagent') {
        throw new Error('dispatch_collect requires the exact live root agent; subagents cannot collect')
      }
      const subagents = optionalSubagents(ctx)
      if (subagents === undefined || subagents === null
        || typeof subagents.rootOf !== 'function') {
        throw new Error('dispatch_collect is unavailable: host subagent rootOf capability is missing')
      }
      let root
      try {
        root = subagents.rootOf(agent)
      } catch {
        throw new Error('dispatch_collect requires the exact live root agent of the current project')
      }
      if (root !== agent) {
        throw new Error('dispatch_collect requires the exact live root agent of the current project')
      }
      const cwd = session?.header?.cwd
      if (typeof cwd !== 'string' || cwd.trim() === '') {
        throw new Error('dispatch_collect requires the current project to be in full mode (cwd unavailable)')
      }
      let mode
      try {
        mode = readProjectPolicy(cwd, config.projectSwitch).mode
      } catch {
        mode = undefined
      }
      if (mode !== 'full') {
        throw new Error(`dispatch_collect requires the current project to be in full mode (current: ${mode ?? 'unavailable'})`)
      }
      if (typeof subagents.waitForTreeWork !== 'function') {
        throw new Error('dispatch_collect is unavailable: host subagent waitForTreeWork capability is missing')
      }
      const timeoutMs = args?.timeout_ms ?? DEFAULT_COLLECT_TIMEOUT_MS
      if (!Number.isSafeInteger(timeoutMs)
        || timeoutMs < MIN_COLLECT_TIMEOUT_MS || timeoutMs > MAX_COLLECT_TIMEOUT_MS) {
        throw new Error('dispatch_collect timeout_ms must be an integer from 10000 through 3600000')
      }
      const status = await runWaveWait({
        agent,
        signal: exec?.signal,
        timeoutMs,
        waitForTreeWork: () => subagents.waitForTreeWork(root),
      })
      return { status }
    },
  }

  let registry
  let ready = false
  try {
    registry = new AgentToolRegistry()
    ctx.effect(() => registry.register(definition), 'dispatch-protocol: collect tool')
    ctx.effect(() => ctx.tools.include(registry), 'dispatch-protocol: collect tool registry')
    ready = true
  } catch (error) {
    warnWaveWait(ctx, `collect tool unavailable: ${error?.message ?? String(error)}`)
    registry = undefined
  }

  /** Per exact Agent decision state; removed on agent/disposed and unload. */
  const states = new Map()
  const entryFor = (agent) => {
    let entry = states.get(agent)
    if (entry === undefined) {
      entry = {
        active: false,
        denyDispose: null,
        unavailableReasons: new Set(),
        blockedKey: undefined,
      }
      states.set(agent, entry)
    }
    return entry
  }

  const logUnavailable = (agent, entry, reason, { warn = true, error } = {}) => {
    if (entry.unavailableReasons.has(reason)) return
    entry.unavailableReasons.add(reason)
    recordDecision(config.log, agent, { kind: 'wave-wait', decision: 'unavailable', reason })
    if (warn) {
      const detail = error?.message === undefined ? '' : `: ${error.message}`
      warnWaveWait(ctx, `collect unavailable for agent ${agent?.id ?? '?'} (${reason})${detail}`)
    }
  }

  const restore = (agent, entry, reason, { writeLog = true } = {}) => {
    if (!entry.active) return
    // Hide collect first, then lift exactly the restriction this mechanism saved.
    if (registry !== undefined) {
      try {
        registry.set(agent, [])
      } catch (error) {
        warnWaveWait(ctx, `cannot hide collect for agent ${agent?.id ?? '?'}: ${error?.message ?? String(error)}`)
      }
    }
    const dispose = entry.denyDispose
    entry.denyDispose = null
    entry.active = false
    if (typeof dispose === 'function') {
      try {
        dispose()
      } catch (error) {
        warnWaveWait(ctx, `cannot restore wait_agent for agent ${agent?.id ?? '?'}: ${error?.message ?? String(error)}`)
      }
    }
    if (writeLog) {
      recordDecision(config.log, agent, { kind: 'wave-wait', decision: 'restored', reason })
    }
  }

  const evaluate = (agent) => {
    const session = agent?.session
    const header = session?.header
    if (header?.origin === 'subagent') return { inactive: true, silent: true }
    const cwd = header?.cwd
    if (typeof cwd !== 'string' || cwd.trim() === '') return { inactive: true, silent: true }
    let mode
    try {
      mode = readProjectPolicy(cwd, config.projectSwitch).mode
    } catch {
      mode = undefined
    }
    if (mode !== 'full') {
      return { inactive: true, silent: true, reason: mode === undefined ? 'project-unavailable' : `project-${mode}` }
    }
    if (!ready) {
      return { inactive: true, unavailable: true, reason: 'registry-unavailable' }
    }
    const subagents = optionalSubagents(ctx)
    if (subagents === undefined || subagents === null) {
      return { inactive: true, unavailable: true, reason: 'subagents-unavailable' }
    }
    const rootOf = subagents.rootOf
    if (typeof rootOf !== 'function') {
      return { inactive: true, unavailable: true, reason: 'rootOf-unavailable' }
    }
    const waitForTreeWork = subagents.waitForTreeWork
    if (typeof waitForTreeWork !== 'function') {
      return { inactive: true, unavailable: true, reason: 'waitForTreeWork-unavailable' }
    }
    let root
    try {
      root = rootOf.call(subagents, agent)
    } catch {
      return { inactive: true, unavailable: true, reason: 'rootOf-failed' }
    }
    if (root !== agent) return { inactive: true, silent: true, reason: 'not-root' }
    let restrict
    try {
      restrict = agent?.ctx?.tools?.restrict
    } catch {
      restrict = undefined
    }
    if (typeof restrict !== 'function') {
      return { inactive: true, unavailable: true, reason: 'restrict-unavailable' }
    }
    return {
      inactive: false,
      subagents,
      restrict,
      key: [subagents, rootOf, waitForTreeWork, restrict],
    }
  }

  const refreshWaveWait = (agent) => {
    if (agent === undefined || agent === null) return
    try {
      const target = evaluate(agent)
      let entry = states.get(agent)
      if (target.inactive) {
        if (entry === undefined) {
          if (target.unavailable === true) {
            entry = entryFor(agent)
            logUnavailable(agent, entry, target.reason)
          }
          return
        }
        entry.blockedKey = undefined
        if (entry.active) {
          restore(agent, entry, target.reason ?? 'inactive')
          if (target.unavailable === true) {
            logUnavailable(agent, entry, target.reason)
          }
        } else if (target.unavailable === true) {
          logUnavailable(agent, entry, target.reason, { warn: target.reason !== 'registry-unavailable' })
        }
        return
      }

      if (entry?.active) return
      if (entry !== undefined && entry.blockedKey !== undefined) {
        const sameBlocked = entry.blockedKey.length === target.key.length
          && entry.blockedKey.every((value, index) => value === target.key[index])
        if (sameBlocked) return
      }
      if (entry === undefined) entry = entryFor(agent)

      // Enter: show collect first, then install one exact deny restriction.
      try {
        registry.set(agent, [COLLECT_TOOL_NAME])
      } catch (error) {
        try { registry.set(agent, []) } catch { /* rollback is best-effort */ }
        entry.blockedKey = target.key
        logUnavailable(agent, entry, 'set-failed', { error })
        return
      }
      let dispose
      try {
        dispose = agent.ctx.tools.restrict({ deny: [WAIT_AGENT_TOOL_NAME] })
        if (typeof dispose !== 'function') throw new Error('tools.restrict() returned no disposer')
      } catch (error) {
        try { registry.set(agent, []) } catch { /* strict rollback keeps visibility hidden */ }
        entry.blockedKey = target.key
        logUnavailable(agent, entry, 'restrict-failed', { error })
        return
      }
      entry.active = true
      entry.denyDispose = dispose
      entry.blockedKey = undefined
      entry.unavailableReasons.clear()
      recordDecision(config.log, agent, { kind: 'wave-wait', decision: 'applied' })
    } catch {
      // Visibility refresh is advisory and must never break a host event.
    }
  }

  if (typeof ctx?.on === 'function') {
    ctx.on('agent/disposed', ({ agent } = {}) => {
      if (agent === undefined || agent === null) return
      const entry = states.get(agent)
      if (entry === undefined) return
      if (entry.active) restore(agent, entry, 'agent-disposed')
      states.delete(agent)
    })
  }

  // Unload restores every restriction still owned by this mechanism and clears
  // all strong references to Agents.
  ctx.effect(() => () => {
    for (const [agent, entry] of [...states]) {
      if (entry.active) restore(agent, entry, 'plugin-unload')
    }
    states.clear()
  }, 'dispatch-protocol: wave wait cleanup')

  return refreshWaveWait
}

/**
 * 0.30.0：`subagent_exec` 的 root 可见性协调器。
 *
 * 官方 spawn 工具仍全局注册，本机制不改写它；每个 Agent 默认安装一次
 * `restrict({ deny: ['subagent_exec'] })`，只有 `executor.enabled && full &&
 * rootOf(agent) === agent` 的精确 live root 才撤销本机制保存的 deny。子代理先按
 * origin 排除，不在 created 早期调用 rootOf；状态与 disposer 全部独立于 waveWait。
 * @param ctx - plugin context.
 * @param config - resolved plugin config (`executor` and `projectSwitch`).
 * @returns `refresh(agent)` always present, even when executor is disabled.
 */
function registerExecutorVisibility(ctx, config) {
  const states = new Map()
  const entryFor = (agent) => {
    let entry = states.get(agent)
    if (entry === undefined) {
      entry = { visible: false, denyDispose: null, blockedKey: undefined, unavailableReasons: new Set() }
      states.set(agent, entry)
    }
    return entry
  }
  const logUnavailable = (agent, entry, reason, { warn = true, error } = {}) => {
    if (entry.unavailableReasons.has(reason)) return
    entry.unavailableReasons.add(reason)
    recordDecision(config.log, agent, { kind: 'executor-visibility', decision: 'unavailable', reason })
    if (warn) {
      const detail = error?.message === undefined ? '' : `: ${error.message}`
      warnExecutor(ctx, `executor visibility unavailable for agent ${agent?.id ?? '?'} (${reason})${detail}`)
    }
  }
  const disposeSaved = (agent, entry) => {
    const dispose = entry.denyDispose
    entry.denyDispose = null
    if (typeof dispose !== 'function') return
    try {
      dispose()
    } catch (error) {
      warnExecutor(ctx, `cannot restore ${EXECUTOR_TOOL_NAME} visibility for agent ${agent?.id ?? '?'}: ${error?.message ?? String(error)}`)
    }
  }
  const evaluate = (agent) => {
    if (!config.executor.enabled) return { visible: false, reason: 'executor-disabled' }
    const header = agent?.session?.header
    if (header?.origin === 'subagent') return { visible: false, reason: 'subagent' }
    const cwd = header?.cwd
    if (typeof cwd !== 'string' || cwd.trim() === '') return { visible: false, reason: 'cwd-unavailable' }
    let mode
    try {
      mode = readProjectPolicy(cwd, config.projectSwitch).mode
    } catch {
      mode = undefined
    }
    if (mode !== 'full') {
      return { visible: false, reason: mode === undefined ? 'project-unavailable' : `project-${mode}` }
    }
    const subagents = optionalSubagents(ctx)
    if (subagents === undefined || subagents === null) {
      return { visible: false, unavailable: true, reason: 'subagents-unavailable' }
    }
    const rootOf = subagents.rootOf
    if (typeof rootOf !== 'function') {
      return { visible: false, unavailable: true, reason: 'rootOf-unavailable' }
    }
    let root
    try {
      root = rootOf.call(subagents, agent)
    } catch {
      return { visible: false, unavailable: true, reason: 'rootOf-failed' }
    }
    if (root !== agent) return { visible: false, reason: 'not-root' }
    return { visible: true }
  }
  const sameKey = (left, right) => left !== undefined && left.length === right.length
    && left.every((value, index) => value === right[index])
  const refresh = (agent) => {
    if (agent === undefined || agent === null) return
    try {
      const target = evaluate(agent)
      let entry = states.get(agent)
      if (target.visible) {
        if (entry === undefined) entry = entryFor(agent)
        if (entry.denyDispose !== null) disposeSaved(agent, entry)
        entry.blockedKey = undefined
        if (!entry.visible) {
          entry.visible = true
          entry.unavailableReasons.clear()
          recordDecision(config.log, agent, { kind: 'executor-visibility', decision: 'applied' })
        }
        return
      }

      if (entry === undefined) entry = entryFor(agent)
      const restrict = restrictFnOf(agent)
      const key = [restrict, target.reason ?? '', target.unavailable === true]
      if (entry.visible) {
        if (sameKey(entry.blockedKey, key)) return
        if (restrict === undefined) {
          entry.blockedKey = key
          if (target.unavailable === true) logUnavailable(agent, entry, target.reason)
          logUnavailable(agent, entry, 'restrict-unavailable')
          return
        }
        try {
          const dispose = restrict.call(agent.ctx.tools, { deny: [EXECUTOR_TOOL_NAME] })
          if (typeof dispose !== 'function') throw new Error('tools.restrict() returned no disposer')
          entry.denyDispose = dispose
          entry.visible = false
          entry.blockedKey = undefined
          entry.unavailableReasons.clear()
          recordDecision(config.log, agent, {
            kind: 'executor-visibility',
            decision: 'restored',
            ...(target.reason === undefined ? {} : { reason: target.reason }),
          })
          if (target.unavailable === true) logUnavailable(agent, entry, target.reason)
        } catch (error) {
          entry.blockedKey = key
          if (target.unavailable === true) logUnavailable(agent, entry, target.reason)
          logUnavailable(agent, entry, 'restrict-failed', { error })
        }
        return
      }

      if (entry.denyDispose !== null) {
        if (target.unavailable === true) logUnavailable(agent, entry, target.reason)
        return
      }
      if (sameKey(entry.blockedKey, key)) return
      if (restrict === undefined) {
        entry.blockedKey = key
        if (target.unavailable === true) logUnavailable(agent, entry, target.reason)
        logUnavailable(agent, entry, 'restrict-unavailable')
        return
      }
      try {
        const dispose = restrict.call(agent.ctx.tools, { deny: [EXECUTOR_TOOL_NAME] })
        if (typeof dispose !== 'function') throw new Error('tools.restrict() returned no disposer')
        entry.denyDispose = dispose
        entry.blockedKey = undefined
        entry.unavailableReasons.clear()
        if (target.unavailable === true) logUnavailable(agent, entry, target.reason)
      } catch (error) {
        entry.blockedKey = key
        if (target.unavailable === true) logUnavailable(agent, entry, target.reason)
        logUnavailable(agent, entry, 'restrict-failed', { error })
      }
    } catch {
      // visibility refresh is advisory and must never break a host event
    }
  }

  if (typeof ctx?.on === 'function') {
    ctx.on('agent/disposed', ({ agent } = {}) => {
      if (agent === undefined || agent === null) return
      const entry = states.get(agent)
      if (entry === undefined) return
      if (entry.denyDispose !== null) disposeSaved(agent, entry)
      states.delete(agent)
    })
  }
  ctx.effect(() => () => {
    for (const [agent, entry] of [...states]) {
      if (entry.denyDispose !== null) disposeSaved(agent, entry)
    }
    states.clear()
  }, 'dispatch-protocol: executor visibility cleanup')
  return refresh
}

/**
 * 0.30.0：三类 dispatch 子代理角色的 Agent 级 deny。
 *
 * 仅在 executor 开启、项目 full、origin=subagent 且 readChildPreset 命中时安装；
 * readonly/spike 用 READONLY_SPIKE_DENY_TOOLS，executor 用 EXECUTOR_DENY_TOOLS。
 * 每 Agent 每角色至多一层，preset 改变先撤旧再装新；root 不按 preset 被 deny。
 * @param ctx - plugin context.
 * @param config - resolved plugin config.
 * @returns `refresh(agent)`; no-op when executor is disabled.
 */
function registerExecutorRoles(ctx, config) {
  const noRefresh = () => {}
  if (!config.executor.enabled) return noRefresh
  const states = new Map()
  const denyByPreset = new Map([
    ['dispatch-readonly', READONLY_SPIKE_DENY_TOOLS],
    ['dispatch-spike', READONLY_SPIKE_DENY_TOOLS],
    [EXECUTOR_PRESET_ID, EXECUTOR_DENY_TOOLS],
  ])
  const entryFor = (agent) => {
    let entry = states.get(agent)
    if (entry === undefined) {
      entry = {
        active: false,
        preset: undefined,
        dispose: null,
        blockedKey: undefined,
        unavailableReasons: new Set(),
      }
      states.set(agent, entry)
    }
    return entry
  }
  const logUnavailable = (agent, entry, reason, { warn = true, error } = {}) => {
    if (entry.unavailableReasons.has(reason)) return
    entry.unavailableReasons.add(reason)
    recordDecision(config.log, agent, { kind: 'executor-role', decision: 'unavailable', reason })
    if (warn) {
      const detail = error?.message === undefined ? '' : `: ${error.message}`
      warnExecutor(ctx, `executor role unavailable for agent ${agent?.id ?? '?'} (${reason})${detail}`)
    }
  }
  const restore = (agent, entry, reason) => {
    if (!entry.active) return
    const dispose = entry.dispose
    entry.dispose = null
    entry.active = false
    entry.preset = undefined
    entry.blockedKey = undefined
    if (typeof dispose === 'function') {
      try {
        dispose()
      } catch (error) {
        warnExecutor(ctx, `cannot restore executor role for agent ${agent?.id ?? '?'}: ${error?.message ?? String(error)}`)
      }
    }
    recordDecision(config.log, agent, { kind: 'executor-role', decision: 'restored', reason })
  }
  const evaluate = (agent) => {
    const session = agent?.session
    const header = session?.header
    if (header?.origin !== 'subagent') return { active: false, reason: 'not-subagent' }
    const cwd = header?.cwd
    if (typeof cwd !== 'string' || cwd.trim() === '') return { active: false, reason: 'cwd-unavailable' }
    let mode
    try {
      mode = readProjectPolicy(cwd, config.projectSwitch).mode
    } catch {
      mode = undefined
    }
    if (mode !== 'full') {
      return { active: false, reason: mode === undefined ? 'project-unavailable' : `project-${mode}` }
    }
    const preset = readChildPreset(agent)
    if (preset === undefined) return { active: false, reason: 'no-preset' }
    const deny = denyByPreset.get(preset)
    if (deny === undefined) return { active: false, reason: 'preset-not-role' }
    return { active: true, preset, deny }
  }
  const sameKey = (left, right) => left !== undefined && left.length === right.length
    && left.every((value, index) => value === right[index])
  const refresh = (agent) => {
    if (agent === undefined || agent === null) return
    try {
      const target = evaluate(agent)
      let entry = states.get(agent)
      if (!target.active) {
        if (entry?.active) {
          const reason = target.reason === 'preset-not-role' || target.reason === 'no-preset'
            ? 'preset-changed'
            : target.reason
          restore(agent, entry, reason)
        }
        return
      }
      if (entry === undefined) entry = entryFor(agent)
      if (entry.active && entry.preset !== target.preset) restore(agent, entry, 'preset-changed')
      if (entry.active) return
      const restrict = restrictFnOf(agent)
      const key = [restrict, target.preset, target.deny]
      if (sameKey(entry.blockedKey, key)) return
      if (restrict === undefined) {
        entry.blockedKey = key
        logUnavailable(agent, entry, 'restrict-unavailable')
        return
      }
      try {
        const dispose = restrict.call(agent.ctx.tools, { deny: target.deny })
        if (typeof dispose !== 'function') throw new Error('tools.restrict() returned no disposer')
        entry.active = true
        entry.preset = target.preset
        entry.dispose = dispose
        entry.blockedKey = undefined
        entry.unavailableReasons.clear()
        recordDecision(config.log, agent, { kind: 'executor-role', decision: 'applied' })
      } catch (error) {
        entry.blockedKey = key
        logUnavailable(agent, entry, 'restrict-failed', { error })
      }
    } catch {
      // role refresh is advisory and must never break a host event
    }
  }

  if (typeof ctx?.on === 'function') {
    ctx.on('agent/disposed', ({ agent } = {}) => {
      if (agent === undefined || agent === null) return
      const entry = states.get(agent)
      if (entry === undefined) return
      if (entry.active) restore(agent, entry, 'agent-disposed')
      states.delete(agent)
    })
  }
  ctx.effect(() => () => {
    for (const [agent, entry] of [...states]) {
      if (entry.active) restore(agent, entry, 'plugin-unload')
    }
    states.clear()
  }, 'dispatch-protocol: executor role cleanup')
  return refresh
}

/**
 * Wire the single composite visibility refresh: history agents plus
 * `agent/created`, `agent-preset/selected`, and `agent/pre-step`. Every write
 * entry (command and upgrade execute) calls this same composite.
 * @param ctx - plugin context.
 * @param refreshers - per-mechanism refresh callbacks.
 * @returns the composite `refresh(agent)`.
 */
function registerAgentVisibilityRefresh(ctx, refreshers) {
  const refresh = (agent) => {
    if (agent === undefined || agent === null) return
    for (const refresher of refreshers) {
      try {
        refresher(agent)
      } catch {
        // each refresher is advisory; one failure must not skip the other
      }
    }
  }
  try {
    for (const agent of ctx.agents?.list?.() ?? []) refresh(agent)
  } catch (error) {
    warnWaveWait(ctx, `cannot enumerate agents: ${error?.message ?? String(error)}`)
  }
  if (typeof ctx?.on === 'function') {
    ctx.on('agent/created', ({ agent } = {}) => refresh(agent))
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'agent-preset/selected') return
      const agent = ctx.agents?.get?.(session?.id)
      if (agent !== undefined) refresh(agent)
    })
    ctx.on('agent/pre-step', async ({ agent } = {}, next) => {
      const decision = typeof next === 'function' ? await next() : undefined
      refresh(agent)
      return decision
    })
  }
  return refresh
}

/**
 * 读子代理会话组合时选中的 preset id（0.22.0）。
 *
 * 运行时在子会话建立时把所选 preset 持久化：`session.header.agentPreset`
 * （恢复路径也读它），以及 `agent-preset/selected` 事件（建立时 append 在
 * `subagent/descriptor` 之前，`agent/created` 触发时已提交可见）。先读
 * header，取不到再回扫事件；两处都没有返回 undefined（未独立组合的子代理
 * 继承父 preset，不在收窄面内）。
 * @param agent - the newly created child agent.
 * @returns the preset id, or undefined.
 */
function readChildPreset(agent) {
  try {
    const fromHeader = agent?.session?.header?.agentPreset
    if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') {
        return event.data.agentPreset
      }
    }
  } catch {
    // preset is a judgement input only; unreadable means "not narrowed"
  }
  return undefined
}

/**
 * 注册结构化沙箱收窄（0.22.0，spec `2026-11-23-dispatch-readonly-route-sandbox.md` §3.2）。
 *
 * 命中 `readonlySandbox.presets` 的子代理在 `agent/created` 时追加一条
 * `sandbox/mode` 事件：子会话权限在委派开始时固定、不能自行放宽，只能从外部
 * 收窄，追加即生效（与 model-pin 顶层 `sandbox` 同款 last-wins 写路径；
 * 当前已是目标 mode 时跳过，不产生重复事件）。判定键是 preset 记录而非
 * label 文本——0.25.0 起 spike 也由 `dispatch-spike` preset + `subagent_spike`
 * 工具结构收窄；model-pin 的 roles 表已退役，label 前缀不再被任何机制消费。
 *
 * 与 model-pin 同监听 `agent/created`、同写 `sandbox/mode`：监听顺序任意，
 * 先追加的一方让另一方走 `already` 跳过，终态一致。全程 fail-open：收窄是
 * 保险丝，绝不能因为它的异常拦住一次委派。
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config (`readonlySandbox` and `log`).
 */
function registerReadonlySandbox(ctx, config) {
  const settings = config.readonlySandbox
  if (!settings.enabled) return
  ctx.on('agent/created', ({ agent }) => {
    try {
      const session = agent?.session
      if (session?.header?.origin !== 'subagent') return
      const preset = readChildPreset(agent)
      if (preset === undefined || !settings.presets.includes(preset)) return
      if (typeof session.append !== 'function') return
      const events = session.snapshotEvents?.() ?? []
      const current = [...events].reverse().find(event => event?.type === 'sandbox/mode')?.data?.mode
      if (current === settings.mode) {
        recordDecision(config.log, agent, {
          kind: 'readonly-sandbox', decision: 'suppressed', reason: 'already', mode: settings.mode,
        })
        return
      }
      session.append('sandbox/mode', { mode: settings.mode })
      recordDecision(config.log, agent, {
        kind: 'readonly-sandbox', decision: 'applied', mode: settings.mode,
      })
    } catch {
      // narrowing is a fuse: never break a delegation on it
    }
  })
}

/**
 * 多代理预算治理阶段 1（spec `2026-12-19-multi-agent-budget-governance-design.md`
 * §4-8/§11.1/§12.1）：默认 observe 的薄宿主适配。
 *
 * 只做四件事：能力检测后创建纯内存账本；把宿主生命周期 / 会话事件经
 * `lib/budget-runtime.mjs` 归一化为观察写进账本；注册人类命令 `/dispatch-budget`；
 * 卸载时移除监听并释放内存。没有模型工具、没有 guard / steer / inject / followup /
 * cancel、没有任何模型可见消息；默认 diagnostics:false 不落任何文件。
 *
 * 边界：
 *   - 必需能力 `ctx.on` / `ctx.agents.get` / `subagents.rootOf` 任一缺失只 warn 一次，
 *     不建账本、不注册监听或命令；`commands` 服务走独立 `ctx.inject`，它缺席只影响命令。
 *   - root 只由 `subagents.rootOf(liveAgent)` 给出，绝不由 label / cwd / parentSession 猜。
 *   - 注册时不枚举 `agents.list`，也不订阅 `agent/created`；只在真实的 session/status/
 *     subagent-start 事件上惰性调用 `rootOf(liveAgent)` 并缓存。`agent/disposed` 只读
 *     live 期间缓存的 root，缓存未命中直接跳过，绝不对已 disposed 的 Agent 调用 rootOf。
 *   - `subagent/start` 时用 live parent 解析并缓存 `runId -> { rootId, agentId, startTime }`；
 *     `subagent/end` 只读缓存，不在子代理 disposed 后补 rootOf。
 *   - 每个回调整体 fail-open：内部异常吞掉并最多留一条诊断，绝不把异常抛回宿主。
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config (`budget` section is read here).
 */
function registerBudget(ctx, config) {
  let settings
  try {
    settings = config?.budget
  } catch {
    return
  }
  if (settings === undefined || settings === null || settings.enabled !== true) return

  const cleanId = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
  const finiteTimestamp = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
    return undefined
  }

  let cleaned = false
  const warned = new Set()
  const diagnosticsEnabled = settings.diagnostics === true
  const diagnosticPath = join(tmpdir(), BUDGET_DIAGNOSTICS_FILENAME)
  const diagnosticRecords = []
  let diagnosticsWarned = false
  const warn = (message) => {
    try {
      ctx?.logger?.warn?.(`dispatch-protocol: budget: ${message}`)
    } catch {
      // diagnostics are advisory; never break the host
    }
  }
  // diagnostics:true 只追加系统 tmpdir 下插件命名 JSONL；写失败只 warn 一次并保留内存，
  // 绝不回落写 cwd。false 时此函数立即返回，账本不触碰任何文件。
  const emitDiagnostic = (record) => {
    if (!diagnosticsEnabled) return
    try {
      const entry = { time: Date.now(), ...record }
      diagnosticRecords.push(entry)
      appendFileSync(diagnosticPath, `${JSON.stringify(entry)}\n`)
    } catch (error) {
      if (diagnosticsWarned) return
      diagnosticsWarned = true
      warn(`diagnostics file unavailable at ${diagnosticPath} (${error?.message ?? String(error)}); keeping in-memory ledger only and not writing cwd`)
    }
  }
  const noteOnce = (key, message, record) => {
    if (warned.has(key)) return
    warned.add(key)
    warn(message)
    if (record !== undefined) emitDiagnostic(record)
  }

  // ── 必需能力运行时检测：缺任一关键能力只 warn 一次，不建半账本 ──
  const missing = []
  const canSubscribe = typeof ctx?.on === 'function'
  if (!canSubscribe) missing.push('ctx.on')
  let agents
  try {
    agents = ctx?.agents
  } catch {
    agents = undefined
  }
  const canGetAgent = typeof agents?.get === 'function'
  if (!canGetAgent) missing.push('ctx.agents.get')
  let subagents
  try {
    subagents = optionalSubagents(ctx)
  } catch {
    subagents = undefined
  }
  const canRootOf = subagents !== undefined && subagents !== null && typeof subagents.rootOf === 'function'
  if (!canRootOf) missing.push('subagents.rootOf')
  if (missing.length > 0) {
    noteOnce(
      'capability',
      `observe ledger unavailable: missing host capability ${missing.join(', ')}; no budget book, listeners or command registered`,
      { kind: 'lifecycle', action: 'unavailable', missing },
    )
    return
  }

  let book
  try {
    book = createBudgetBook(settings)
  } catch (error) {
    noteOnce(
      'book',
      `cannot create ledger (${error?.message ?? String(error)}); observe disabled`,
      { kind: 'lifecycle', action: 'unavailable', missing: ['book'] },
    )
    return
  }

  /** sessionId:callId -> { toolName, arguments }（原始 JSON 字符串），会话 disposed / 卸载清理。 */
  const toolCalls = new Map()
  /** runId -> { rootId, agentId, startTime }，只在 subagent/start 写入、卸载清理。 */
  const runRoots = new Map()
  /** live Agent 句柄 -> rootId，仅由 rootOf 填充，用于 disposed 边界（不用于猜 root）。 */
  const agentRoots = new WeakMap()
  /** ctx.on 返回的 disposer，卸载时逐一调用。 */
  const listeners = []

  const rootIdentityOf = (root) => {
    try {
      return cleanId(root?.session?.id) ?? cleanId(root?.id)
    } catch {
      return null
    }
  }
  const rememberAgentRoot = (agent, rootId) => {
    try {
      if (typeof agent === 'object' && agent !== null) agentRoots.set(agent, rootId)
    } catch {
      // best-effort cache only
    }
  }
  /** root 只认宿主 rootOf；缺失/抛错/无 id 跳过并只留一次诊断。 */
  const resolveRootOf = (agent) => {
    if (agent === undefined || agent === null) return null
    let root
    try {
      root = subagents.rootOf(agent)
    } catch (error) {
      noteOnce(
        'rootOf-throws',
        `rootOf failed; event skipped (${error?.message ?? String(error)})`,
        { kind: 'diagnostic', action: 'root-skipped', reason: 'rootOf-threw', detail: String(error?.message ?? error) },
      )
      return null
    }
    if (root === undefined || root === null) {
      noteOnce(
        'rootOf-empty',
        'rootOf returned no root; event skipped',
        { kind: 'diagnostic', action: 'root-skipped', reason: 'rootOf-empty' },
      )
      return null
    }
    const rootId = rootIdentityOf(root)
    if (rootId === null) {
      noteOnce(
        'rootOf-invalid',
        'rootOf returned a root without a usable id; event skipped',
        { kind: 'diagnostic', action: 'root-skipped', reason: 'rootOf-invalid' },
      )
      return null
    }
    return { root, rootId }
  }
  /** 根自己的观测用 rootId 作 agentId（账本 rootActiveMs 以 scope id 查代理）；子代理用自身 handle id。 */
  const canonicalAgentId = (agent, rootId, fallback) => {
    try {
      const ownSession = cleanId(agent?.session?.id)
      if (ownSession !== null && ownSession === rootId) return rootId
      return cleanId(agent?.id) ?? ownSession ?? fallback ?? rootId
    } catch {
      return fallback ?? rootId
    }
  }

  // ── session/event：只观察已提交事件；tool/call 仅缓存配对参数，不进账本 ──
  const onSessionEvent = (session, event) => {
    if (cleaned) return
    try {
      if (event === null || typeof event !== 'object') return
      const sessionId = cleanId(session?.id)
      if (sessionId === null) return
      const type = event.type
      if (type === 'tool/call') {
        const parsed = parseToolCallData(event.data)
        if (parsed === null) return
        const key = toolCallCacheKey(sessionId, parsed.callId)
        if (key === null) return
        const cached = { toolName: parsed.toolName }
        if (parsed.arguments !== undefined) cached.arguments = parsed.arguments
        toolCalls.set(key, cached)
        return
      }
      if (type !== 'assistant/message' && type !== 'assistant/attempt' && type !== 'tool/result'
        && type !== 'turn/start' && type !== 'turn/end') return
      let agent
      try {
        agent = agents.get(sessionId)
      } catch (error) {
        noteOnce(
          'agents-get',
          `agents.get failed; event skipped (${error?.message ?? String(error)})`,
          { kind: 'diagnostic', action: 'session-event-skipped', reason: 'agents-get-threw', detail: String(error?.message ?? error) },
        )
        return
      }
      if (agent === undefined || agent === null) return
      const resolved = resolveRootOf(agent)
      if (resolved === null) return
      rememberAgentRoot(agent, resolved.rootId)
      const agentId = canonicalAgentId(agent, resolved.rootId, sessionId)
      const observation = sessionEventToObservation(event, {
        rootId: resolved.rootId, agentId, sessionId, toolCalls,
      })
      if (observation !== null) book.apply(observation)
    } catch (error) {
      noteOnce(
        'session-handler',
        `session event skipped after internal error (${error?.message ?? String(error)})`,
        { kind: 'diagnostic', action: 'session-event-skipped', reason: 'handler-threw', detail: String(error?.message ?? error) },
      )
    }
  }

  // ── agent/status：显式状态边界（活跃/空闲），交给账本归一化 ──
  const onAgentStatus = (payload, maybeStatus) => {
    if (cleaned) return
    try {
      if (payload === null || typeof payload !== 'object') return
      const envelope = payload.agent !== undefined && payload.agent !== null
      const agent = envelope ? payload.agent : payload
      if (agent === undefined || agent === null) return
      const status = envelope
        ? (payload.status ?? payload.state ?? payload.value ?? maybeStatus)
        : (maybeStatus ?? payload.status)
      const resolved = resolveRootOf(agent)
      if (resolved === null) return
      rememberAgentRoot(agent, resolved.rootId)
      const agentId = canonicalAgentId(agent, resolved.rootId)
      const time = (envelope ? finiteTimestamp(payload.time) ?? finiteTimestamp(payload.at) : undefined) ?? Date.now()
      const observation = agentStatusObservation({
        rootId: resolved.rootId, agentId, status, time, seq: envelope ? payload.seq : undefined,
      })
      if (observation !== null) book.apply(observation)
    } catch (error) {
      noteOnce(
        'agent-status-handler',
        `agent/status handler skipped after internal error (${error?.message ?? String(error)})`,
        { kind: 'diagnostic', action: 'lifecycle-skipped', reason: 'status-handler-threw', detail: String(error?.message ?? error) },
      )
    }
  }

  // ── agent/disposed：只读 live 期间缓存的 root 闭合活跃区间；未缓存则跳过，不调用 rootOf ──
  const onAgentDisposed = (payload) => {
    if (cleaned) return
    try {
      const agent = payload?.agent ?? payload
      if (agent === undefined || agent === null) return
      let rootId
      try {
        rootId = agentRoots.get(agent)
      } catch {
        rootId = undefined
      }
      if (rootId === undefined || rootId === null) return
      const time = finiteTimestamp(payload?.time) ?? finiteTimestamp(payload?.at) ?? Date.now()
      const agentId = canonicalAgentId(agent, rootId)
      const observation = agentStatusObservation({ rootId, agentId, status: 'disposed', time })
      if (observation !== null) book.apply(observation)
      try {
        const ownSession = cleanId(agent?.session?.id)
        if (ownSession !== null) {
          const prefix = `${ownSession}:`
          for (const key of [...toolCalls.keys()]) {
            if (key.startsWith(prefix)) toolCalls.delete(key)
          }
        }
      } catch {
        // cache cleanup is best effort
      }
      try {
        agentRoots.delete(agent)
      } catch {
        // best effort
      }
    } catch (error) {
      noteOnce(
        'agent-disposed-handler',
        `agent/disposed handler skipped after internal error (${error?.message ?? String(error)})`,
        { kind: 'diagnostic', action: 'lifecycle-skipped', reason: 'disposed-handler-threw', detail: String(error?.message ?? error) },
      )
    }
  }

  // ── subagent/start：live parent -> rootOf -> 立刻缓存；start 本身是委派计数与工作事件 ──
  const onSubagentStart = (info) => {
    if (cleaned) return
    try {
      if (info === null || typeof info !== 'object') return
      const runId = cleanId(info.runId)
      if (runId === null) {
        noteOnce(
          'delegation-start-run',
          'subagent/start without runId skipped',
          { kind: 'diagnostic', action: 'delegation-start-skipped', reason: 'missing-runId' },
        )
        return
      }
      if (runRoots.has(runId)) return
      const parentSessionId = cleanId(info.parentSessionId)
      if (parentSessionId === null) {
        noteOnce(
          'delegation-start-parent',
          'subagent/start without parentSessionId skipped',
          { kind: 'diagnostic', action: 'delegation-start-skipped', reason: 'missing-parentSessionId', runId },
        )
        return
      }
      let parent
      try {
        parent = agents.get(parentSessionId)
      } catch (error) {
        noteOnce(
          'agents-get-delegation',
          `agents.get failed during subagent/start; skipped (${error?.message ?? String(error)})`,
          { kind: 'diagnostic', action: 'delegation-start-skipped', reason: 'agents-get-threw', detail: String(error?.message ?? error) },
        )
        return
      }
      if (parent === undefined || parent === null) {
        noteOnce(
          'delegation-start-noparent',
          'subagent/start parent is not live; skipped without guessing a root',
          { kind: 'diagnostic', action: 'delegation-start-skipped', reason: 'parent-not-live', runId },
        )
        return
      }
      const resolved = resolveRootOf(parent)
      if (resolved === null) return
      const agentId = cleanId(info.id) ?? cleanId(info.childId)
      const startTime = finiteTimestamp(info.startTime) ?? finiteTimestamp(info.time) ?? Date.now()
      runRoots.set(runId, { rootId: resolved.rootId, agentId, startTime })
      const observation = delegationStartObservation({
        rootId: resolved.rootId, runId, agentId: agentId ?? undefined, time: startTime,
      })
      if (observation !== null) book.apply(observation)
    } catch (error) {
      noteOnce(
        'subagent-start-handler',
        `subagent/start handler skipped after internal error (${error?.message ?? String(error)})`,
        { kind: 'diagnostic', action: 'delegation-start-skipped', reason: 'handler-threw', detail: String(error?.message ?? error) },
      )
    }
  }

  // ── subagent/end：只读 start 缓存；不在子代理 disposed 后补 rootOf ──
  const onSubagentEnd = (info) => {
    if (cleaned) return
    try {
      if (info === null || typeof info !== 'object') return
      const runId = cleanId(info.runId)
      if (runId === null) {
        noteOnce(
          'delegation-end-run',
          'subagent/end without runId skipped',
          { kind: 'diagnostic', action: 'delegation-end-skipped', reason: 'missing-runId' },
        )
        return
      }
      const cached = runRoots.get(runId)
      if (cached === undefined) {
        noteOnce(
          'delegation-end-uncached',
          'subagent/end for an uncached run skipped (no rootOf fallback)',
          { kind: 'diagnostic', action: 'delegation-end-skipped', reason: 'uncached-run', runId },
        )
        return
      }
      const stopReason = info.stopReason ?? info.outcome ?? info.terminal?.stopReason ?? info.status
      const endTime = finiteTimestamp(info.endTime) ?? finiteTimestamp(info.time) ?? Date.now()
      const observation = delegationEndObservation({
        rootId: cached.rootId, runId, agentId: cached.agentId ?? undefined, stopReason, time: endTime,
      })
      if (observation !== null) book.apply(observation)
    } catch (error) {
      noteOnce(
        'subagent-end-handler',
        `subagent/end handler skipped after internal error (${error?.message ?? String(error)})`,
        { kind: 'diagnostic', action: 'delegation-end-skipped', reason: 'handler-threw', detail: String(error?.message ?? error) },
      )
    }
  }

  // ── /dispatch-budget：人类命令，只返回 {kind,text}；绝不 followup/steer/inject ──
  const resolveCommandRoot = (agent) => {
    if (agent === undefined || agent === null) {
      return { error: '无法确定调用命令的 Agent；请在会话中运行 /dispatch-budget。' }
    }
    let root
    try {
      root = subagents.rootOf(agent)
    } catch (error) {
      return { error: `无法确定当前会话的 root（rootOf 失败：${error?.message ?? String(error)}）；命令未执行。` }
    }
    if (root === undefined || root === null) return { error: '无法确定当前会话的 root（rootOf 未返回）；命令未执行。' }
    const rootId = rootIdentityOf(root)
    if (rootId === null) return { error: '无法确定当前会话的 root（root 缺少 id）；命令未执行。' }
    return { rootId }
  }
  const budgetCommandHandler = (invocation = {}) => {
    try {
      const { agent, rawInput } = invocation ?? {}
      const parsed = parseBudgetCommand(rawInput)
      if (parsed.action === 'invalid') return { kind: 'error', text: parsed.error }
      const root = resolveCommandRoot(agent)
      if (root.error !== undefined) return { kind: 'error', text: root.error }
      const { rootId } = root
      const now = Date.now()
      if (parsed.action === 'text') {
        return { kind: 'success', text: formatBudgetSnapshot(book.snapshot(rootId, now), { rootId, mode: settings.mode }) }
      }
      if (parsed.action === 'json') {
        return { kind: 'success', text: JSON.stringify(book.snapshot(rootId, now)) }
      }
      if (parsed.action === 'reset') {
        const snapshot = book.reset(rootId, { now, reason: parsed.reason })
        if (snapshot === null) {
          return { kind: 'error', text: `当前 root（${rootId}）尚无已观测账本，无可重置。` }
        }
        emitDiagnostic({
          kind: 'intervention', action: 'reset', rootId, reason: parsed.reason,
          fromEpoch: snapshot.epoch - 1, toEpoch: snapshot.epoch,
        })
        return {
          kind: 'success',
          text: `已重置当前 root（${rootId}）的预算账本：epoch ${snapshot.epoch}，原因：${parsed.reason}；coverage: observed-only。`,
        }
      }
      if (parsed.action === 'bind') {
        const bound = book.bindRequirement(rootId, parsed.requirementId)
        emitDiagnostic({ kind: 'intervention', action: 'bind', rootId, requirementId: bound })
        return {
          kind: 'success',
          text: `已将当前 root（${rootId}）显式绑定到需求 ${bound}；绑定后到达的事件同时进入 tree 与 requirement 两本独立账本。`,
        }
      }
      return { kind: 'error', text: `无法识别的子命令。${BUDGET_COMMAND_USAGE}` }
    } catch (error) {
      return { kind: 'error', text: `预算命令执行失败：${error?.message ?? String(error)}` }
    }
  }

  // ── 卸载清理：移除全部监听、释放 run/tool 缓存与账本；不取消任何子代理 ──
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    emitDiagnostic({ kind: 'lifecycle', action: 'unload', mode: settings.mode })
    for (const entry of listeners.splice(0)) {
      try {
        if (typeof entry.dispose === 'function') entry.dispose()
      } catch {
        // listener disposal is best effort
      }
    }
    try {
      toolCalls.clear()
    } catch {
      // best effort
    }
    try {
      runRoots.clear()
    } catch {
      // best effort
    }
    try {
      book.dispose()
    } catch {
      // best effort
    }
  }

  const subscribe = (name, handler) => {
    try {
      const dispose = ctx.on(name, handler)
      listeners.push({ name, dispose })
      return true
    } catch (error) {
      noteOnce(
        `subscribe:${name}`,
        `cannot subscribe ${name} (${error?.message ?? String(error)}); continuing with remaining budget listeners`,
        { kind: 'diagnostic', action: 'subscribe-failed', event: name, detail: String(error?.message ?? error) },
      )
      return false
    }
  }
  if (!subscribe('session/event', onSessionEvent)) {
    cleanup()
    return
  }
  subscribe('agent/disposed', onAgentDisposed)
  subscribe('agent/status', onAgentStatus)
  subscribe('subagent/start', onSubagentStart)
  subscribe('subagent/end', onSubagentEnd)

  // 命令服务是可选能力：ctx.inject(['commands']) 独立降级，不影响账本观察。
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['commands'], (cctx) => {
        try {
          const register = () => cctx.commands.register({
            name: BUDGET_COMMAND_NAME,
            description: '查看当前 root 的预算观测账本（observe 只读）；reset / bind 仅由用户显式发起',
            input: { hint: '[json|reset <原因>|bind <requirement-id>]' },
            handler: budgetCommandHandler,
          })
          if (typeof cctx.effect === 'function') return cctx.effect(register)
          return register()
        } catch (error) {
          noteOnce(
            'budget-command-register',
            `/${BUDGET_COMMAND_NAME} unavailable: ${error?.message ?? String(error)}`,
            { kind: 'diagnostic', action: 'command-unavailable', reason: 'register-failed', detail: String(error?.message ?? error) },
          )
          return undefined
        }
      })
    } else {
      emitDiagnostic({ kind: 'diagnostic', action: 'command-unavailable', reason: 'ctx.inject-missing' })
    }
  } catch (error) {
    noteOnce(
      'budget-command-inject',
      `/${BUDGET_COMMAND_NAME} unavailable: ${error?.message ?? String(error)}`,
      { kind: 'diagnostic', action: 'command-unavailable', reason: 'inject-failed', detail: String(error?.message ?? error) },
    )
  }

  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => cleanup, 'dispatch-protocol: budget observe cleanup')
  } catch (error) {
    noteOnce(
      'budget-effect',
      `budget cleanup hook unavailable (${error?.message ?? String(error)})`,
      { kind: 'diagnostic', action: 'cleanup-hook-failed', detail: String(error?.message ?? error) },
    )
  }
  emitDiagnostic({ kind: 'lifecycle', action: 'registered', mode: settings.mode })
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)

  // 0.9.0：顶层 `enabled` 是**总开关**。0.8.x 里它只关提示词 section，写入守卫与
  // 收尾提醒照旧注册——插件页上「关闭」和实际行为不一致（守卫仍在拦、提醒仍在
  // 发）。关闭即什么都不注册：无 section、无写入守卫、无 checkpoint/观测。
  if (!config.enabled) return

  // 0.13.0 项目级开关（spec §3.3）：`text` 从定值改成函数，每次 assemble 按会话
  // cwd 求值。`off` 时返回空串——系统提示词渲染层会丢弃 `text.length === 0` 的
  // 段，规则随之消失；0.16.0 的 `auto` 只返回提级提示（子代理为空），其余档位
  // 维持全文/预设。拿不到 context 或判定抛错时一律回落 `config.text`：提示词
  // 组装失败会让整个请求失败，项目开关只是便利功能，不能有这种代价。
  // 0.15.0：同一次读取选择规则预设（spec §2.3）——`rules: "business"` 用精简
  // 正文，其余（含 `plugin`、缺省）逐字节回落 `config.text`。
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'dispatch-protocol',
    order: config.order,
    text: (context) => {
      try {
        const session = context?.agent?.session
        const cwd = session?.header?.cwd
        const projectPolicy = readProjectPolicy(cwd, config.projectSwitch)
        if (projectPolicy.mode === 'off') return ''
        // 0.16.0：auto 只给根代理注入提级提示——子代理没有用户可问，拿到这段
        // 只会多一份无用的上下文。
        if (projectPolicy.mode === 'auto') {
          const origin = context?.agent?.session?.header?.origin
          return origin === 'subagent' ? '' : AUTO_TEXT
        }
        return projectTextFor(projectPolicy, config)
      } catch {
        return config.text
      }
    },
    interpolate: false,
  }))

  // 0.16.0/0.29.0：升级工具与整波收集各用独立 `AgentToolRegistry`；历史
  // Agent 与 created/preset/pre-step 只由同一个复合 refresh 驱动，写档入口
  // （`/dispatch init|mode` 与升级工具 execute）也都调用它。
  const refreshRef = { current: () => {} }
  const refreshUpgradeTool = registerUpgradeTool(ctx, config, () => refreshRef.current)
  const refreshWaveWait = registerWaveWait(ctx, config)
  const refreshExecutorVisibility = registerExecutorVisibility(ctx, config)
  const refreshExecutorRoles = registerExecutorRoles(ctx, config)
  const refreshAgent = registerAgentVisibilityRefresh(ctx, [
    refreshUpgradeTool,
    refreshWaveWait,
    refreshExecutorVisibility,
    refreshExecutorRoles,
  ])
  refreshRef.current = refreshAgent

  // 0.14.0 `/dispatch` 宿主命令：无参查询、带参写标记文件（spec §3.1）。
  registerCommand(ctx, config, refreshAgent)

  // 0.9.0 写入守卫：唯一能真正阻止一次写入的地方。`ctx.effect` 持有 disposer，
  // 插件卸载时守卫一并消失；`inject` 里的 `'tools'` 保证 `ctx.tools` 存在。
  if (config.writePolicy.enabled && typeof ctx.tools?.guard === 'function') {
    ctx.effect(() => ctx.tools.guard(makeGuard(config)))
  }

  // 0.22.0 结构化沙箱收窄：按子会话 preset 记录收窄，不靠 label 文本。
  registerReadonlySandbox(ctx, config)

  registerReminders(ctx, config)

  // 多代理预算治理阶段 1：默认 observe 的独立装配，不加入 refreshers、不改
  // registry.set 或既有监听语义；budget.enabled:false 时不注册任何预算面。
  registerBudget(ctx, config)
}

/**
 * Run the reminders from one turn-stopping handler per agent.
 *
 * The completion checkpoint is judged at the parent's first turn-stopping after
 * the child settles, and a delivered checkpoint owns the turn — only one
 * `steer` per turn. 0.9.0 removed the missed-dispatch nudge (the write guard
 * owns that constraint at the tool boundary). 0.17.0 removed the five turn-end
 * state gates, so this function now accounts for checkpoint and observation
 * decisions only. Turn state is keyed by parent id.
 * @param ctx - the plugin context.
 * @param config - the resolved plugin config (`log`, `writePolicy`, `checkpoint`
 *   and `observation` are read here).
 */
function registerReminders(ctx, config) {
  const { log, writePolicy, checkpoint, observation } = config
  if (!checkpoint.enabled && !observation.enabled) return

  /** childId → `{ parentId, label, agent }` for settlement lookup. */
  const children = new Map()
  const reported = new Set()
  /** parentId → Map<childId, `{ label, agent }`> awaiting the parent's next turn-stopping. */
  const pending = new Map()
  /** Agent ids whose single `agent/turn-stopping` handler is already installed. */
  const watched = new Set()

  // One log for every mechanism: the top-level `log` key (0.9.0; it replaced
  // `nudge.log`), `false` silences checkpoint and write-guard decisions too.
  const decisionLog = log

  /** parentId → last turn number that already produced one observation row (0.4.1). */
  const lastObservedTurn = new Map()

  const render = (record, childId) => checkpoint.text
    .replaceAll('{childId}', childId)
    .replaceAll('{label}', record.label)

  /**
   * Render one aggregated checkpoint for a wave of finished children (0.4.0).
   * @param entries - deliverable `[childId, record]` pairs.
   */
  const renderWave = (entries) => {
    const labels = entries.map(([, record]) => record.label)
    const shown = labels.slice(0, 5).join('、')
    const suffix = labels.length > 5 ? ` 等 ${labels.length} 个` : ''
    return checkpoint.waveText
      .replaceAll('{count}', String(entries.length))
      .replaceAll('{labels}', shown + suffix)
  }

  /**
   * Classify one pending checkpoint, applying the skip rules.
   * @param parent - the parent agent.
   * @param childId - the settled child id.
   * @param record - `{ label, agent }` for that child.
   * @returns `'delivered' | 'read-only' | 'handled'`.
   */
  const classify = (parent, childId, record) => {
    // A child that never attempted a write is a read-only survey: there is no
    // diff to read and no exit code to check, so the checkpoint would be noise.
    if (ranReadOnly(record.agent)) return 'read-only'
    if (parentAlreadyHandled(parent, childId)) return 'handled'
    return 'delivered'
  }

  /**
   * Drain one parent's pending checkpoints and report the verdict for the turn.
   *
   * Every pending child still produces its own decision line (accounting stays
   * per child), but the model-facing message is aggregated (0.4.0): a wave that
   * finishes N children earns ONE steer, not N — per-child messages scaled with
   * fan-out and violated the "one fact, one reminder" constraint in spirit.
   * @param parentId - the parent session id.
   * @param scopedAgent - the agent carried by the hook event, when present.
   * @param turn - the turn being closed, for the decision log.
   * @returns `{ delivered, handled, readOnly, empty }`.
   */
  const drain = (parentId, scopedAgent, turn) => {
    const result = { delivered: false, handled: false, readOnly: false, empty: true }
    const queue = pending.get(parentId)
    if (queue === undefined) return result
    result.empty = false
    const parent = scopedAgent ?? ctx.agents?.get?.(parentId)
    const entries = [...queue]
    pending.delete(parentId)
    if (parent === undefined) return result
    // 0.13.0 项目级开关（spec §3.3）：`off` 的项目不投递检查点，但每个 child 仍
    // 留一条 suppressed 决定——「没触发」与「触发后被静默」必须可区分。0.16.0
    // 的 `auto` 同样不投递，但它是默认档，不写 suppressed 行（与 off 的唯一差别）。
    // `empty` 保持既有语义：队列非空（上方已置 false）。
    const parentCwd = parent?.session?.header?.cwd
    const parentMode = readProjectMode(parentCwd, config.projectSwitch)
    if (parentMode === 'off' || parentMode === 'auto') {
      if (parentMode === 'off') {
        for (const [childId, record] of entries) {
          recordDecision(decisionLog, parent, {
            turn, kind: 'checkpoint', decision: 'suppressed', reason: 'project-off', childId, label: record.label,
          })
        }
      }
      return result
    }
    const deliverable = []
    for (const [childId, record] of entries) {
      try {
        const verdict = classify(parent, childId, record)
        if (verdict === 'read-only') {
          result.readOnly = true
          recordDecision(decisionLog, parent, {
            turn, kind: 'checkpoint', decision: 'suppressed', reason: 'read-only', childId, label: record.label,
          })
          continue
        }
        if (verdict === 'handled') {
          result.handled = true
          recordDecision(decisionLog, parent, {
            turn, kind: 'checkpoint', decision: 'suppressed', reason: 'handled', childId, label: record.label,
          })
          continue
        }
        deliverable.push([childId, record])
        recordDecision(decisionLog, parent, {
          turn, kind: 'checkpoint', decision: 'delivered', childId, label: record.label,
        })
      } catch {
        // Observation is advisory: never fail a turn on it.
      }
    }
    if (deliverable.length === 1) {
      const [childId, record] = deliverable[0]
      steerText(parent, render(record, childId))
      result.delivered = true
    } else if (deliverable.length > 1) {
      steerText(parent, renderWave(deliverable))
      result.delivered = true
    }
    return result
  }

  /**
   * Append one observation row for a root-agent turn that wrote or delegated
   * (0.4.0, G1/G7 evidence floor).
   *
   * This is the minimal answer to "evidence lived in the session and died with
   * compression": every qualifying turn leaves one machine-readable line naming
   * the files, the write counts and the delegation count. Rows are observation,
   * not a gate — nothing reads them back into the turn, and any failure is
   * swallowed by design.
   * @param target - the agent whose turn is closing.
   * @param parentId - that agent's session id.
   * @param turn - the turn being closed.
   * @param isRootAgent - child turns are covered by the parent's rows.
   */
  const observeTurn = (target, parentId, turn, isRootAgent) => {
    // One row per (session, turn) (0.4.1, I4). A `steer` makes the same turn run
    // another step, so `turn-stopping` fires again for a turn that was already
    // observed; all 7 duplicate pairs in the three samples line up one-to-one
    // with a steer (review §10.3-I4). The extra step is the model answering the
    // reminder, not new evidence, so the first row — the natural turn-end
    // snapshot — is kept and the post-steer one is dropped. Known tradeoff: if
    // that extra step really writes or delegates, the row does not record it;
    // it is accounted for under the next turn.
    if (lastObservedTurn.get(parentId) === turn) return
    if (!observation.enabled || observation.dir === false || !isRootAgent) return
    if (!Number.isInteger(turn)) return
    try {
      const cwd = target?.session?.header?.cwd
      if (typeof cwd !== 'string' || cwd === '') return
      // 0.13.0 项目级开关（spec §3.3）：`off` 的项目不写 jsonl、也不建目录。
      // 0.16.0 的 `auto` 同样不写：没有派发纪律的回合不是观测对象。
      const observeMode = readProjectMode(cwd, config.projectSwitch)
      if (observeMode === 'off' || observeMode === 'auto') return
      const events = target?.session?.snapshotEvents?.() ?? []
      // 口径来自写入守卫：写入工具、派发工具、控制面名单都只有这一份真相
      // （0.9.0；此前复用的是 nudge 段）。
      const summary = summarizeTurn(events, turn, {
        writeTools: writePolicy.tools,
        delegationTools: writePolicy.delegationTools,
        controlPlanePatterns: writePolicy.allowlist,
        cwd,
      })
      if (summary.writes === 0 && summary.shellWrites === 0 && summary.delegations === 0
        && summary.executorDelegations === 0
        && summary.waitCalls === 0 && summary.collectCalls === 0) return
      const dir = join(cwd, observation.dir)
      mkdirSync(dir, { recursive: true })
      const sessionId = target?.session?.id ?? parentId ?? 'session'
      appendFileSync(join(dir, `${sessionId}.jsonl`), `${JSON.stringify({
        time: new Date().toISOString(),
        session: sessionId,
        turn,
        writes: summary.writes,
        files: summary.files,
        shellWrites: summary.shellWrites,
        failedWrites: summary.failedWrites,
        delegations: summary.delegations,
        executorDelegations: summary.executorDelegations,
        waitCalls: summary.waitCalls,
        collectCalls: summary.collectCalls,
      })}\n`)
      lastObservedTurn.set(parentId, turn)
    } catch {
      // observation must never break the host
    }
  }

  /** Install the single turn-stopping handler for one agent, at most once. */
  const attach = (agent) => {
    if (typeof agent?.ctx?.on !== 'function') return
    // Canonical key: the settlement queue is keyed by the parent *session* id
    // (`session.header.parentSession`), which is not the agent handle id.
    const parentId = agent?.session?.id ?? agent?.id
    if (parentId === undefined || watched.has(parentId)) return
    watched.add(parentId)
    const isRootAgent = agent?.session?.header?.origin !== 'subagent'

    const handle = ({ agent: scopedAgent, turn } = {}) => {
      try {
        const target = scopedAgent ?? agent
        // 0.17.0：收尾只有一个提醒候选（checkpoint）；五个状态闸门已删除，
        // 本回合不再因为「刚发生的事实」多跑一步。
        if (checkpoint.enabled) drain(parentId, target, turn)
        observeTurn(target, parentId, turn, isRootAgent)
      } catch {
        // Observation is advisory: never fail a turn on it.
      }
    }

    const subscribe = () => agent.ctx.on('agent/turn-stopping', handle)
    if (typeof agent.ctx.effect === 'function') agent.ctx.effect(subscribe)
    else subscribe()
  }

  ctx.on('agent/created', ({ agent }) => {
    const header = agent?.session?.header
    if (header?.origin === 'subagent') {
      const parentId = header.parentSession
      const label = readLabel(agent) ?? '未命名'
      children.set(agent.id, { parentId, label, agent })
    }
    attach(agent)
  })

  ctx.on('subagent/end', (info) => {
    const childId = info?.childId ?? info?.id
    const record = childId === undefined ? undefined : children.get(childId)
    const stopReason = info?.stopReason ?? info?.outcome ?? info?.terminal?.stopReason

    if (!checkpoint.enabled) return
    if (record === undefined || reported.has(childId)) return
    if (stopReason !== 'completed') return
    reported.add(childId)

    const parent = ctx.agents?.get?.(record.parentId)
    if (parent === undefined) return

    if (typeof parent?.ctx?.on === 'function') {
      // Preferred: register the checkpoint and judge it at the parent's next
      // turn-stopping — by then the parent's whole turn is in its log.
      let queue = pending.get(record.parentId)
      if (queue === undefined) {
        queue = new Map()
        pending.set(record.parentId, queue)
      }
      queue.set(childId, { label: record.label, agent: record.agent })
      attach(parent)
      return
    }

    // Fallback: a parent with no hook scope (e.g. a nested subagent as parent).
    // Judge and deliver at settle time, as 0.3.3 did. No turn is known yet, so
    // the decision line carries `turn: null`.
    const verdict = classify(parent, childId, record)
    recordDecision(decisionLog, parent, {
      kind: 'checkpoint',
      decision: verdict === 'delivered' ? 'delivered' : 'suppressed',
      ...(verdict === 'delivered' ? {} : { reason: verdict }),
      childId,
      label: record.label,
    })
    if (verdict !== 'delivered') return
    if (typeof parent.followup === 'function') parent.followup(userMessage(render(record, childId)))
  })
}

/** 判定：父代理是否已经按该子代理的汇报动过手。 */
function parentAlreadyHandled(parent, childId) {
  try {
    const parentEvents = parent?.session?.snapshotEvents?.() ?? []
    // 报告可见点（D1）：`send_message` 的 splice 与 settle notice 都是「子代理的
    // 汇报对父代理可见」的事件；取最后一条——settle 必然晚于任何此类写入。
    const marker = `Agent ${childId} sent a message`
    let reportAt = -1
    for (let i = 0; i < parentEvents.length; i++) {
      const event = parentEvents[i]
      if (event?.type === 'agent/inbox/spliced') {
        if (splicedTexts(event).some(text => text.includes(marker))) reportAt = i
        continue
      }
      const source = event?.data?.source
      if (event?.type === 'user/message' && source?.kind === 'subagent-settled'
        && source.senderSessionId === childId) reportAt = i
    }
    // 没有可见性证据时保守投递（早退不产生「已处理」的假阴性）。
    if (reportAt < 0) return false
    return hasToolCallAfter(parentEvents, reportAt)
  } catch {
    return false
  }
}

function splicedTexts(event) {
  const inserted = event?.data?.inserted
  if (!Array.isArray(inserted)) return []
  return inserted.flatMap(item => (item?.content ?? []).map(block => block?.text ?? ''))
}

function hasToolCallAfter(events, index) {
  for (let i = index + 1; i < events.length; i++) {
    if (events[i]?.type === 'tool/call') return true
  }
  return false
}
