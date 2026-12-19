// 多代理预算治理 · 阶段 1 宿主适配纯辅助（spec `2026-12-19-multi-agent-budget-governance-design.md`
// §4-8/§11.1/§12.1，契约 `dispatch/2026-12-19-multi-agent-budget-phase1.md`）。
//
// 本模块只做纯映射与格式化：不 import Cordis / 宿主，不读写磁盘，不读系统时钟，
// 不创建账本、不注册监听器、不发消息。宿主事件对象只作为普通数据读取；时间由调用方
// 传入（`event.time` / context.now / 显式 time 参数）。
//
// 口径：
//   - 宿主 TokenUsage 的 `inputTokens/cacheReadTokens/cacheWriteTokens/outputTokens`
//     映射为账本逻辑四桶 `input/cacheRead/cacheWrite/output`；`totalTokens` 原样独立；
//     `reasoningTokens` 不并入 output，也不参与任何桶。缺失/非法字段直接省略（账本标
//     unknown），宿主明确报告的 0 保留为 known 的零。
//   - 会话事件 -> observation 类型直接对齐已落地账本：assistant/message、assistant/attempt、
//     tool/result、turn/start、turn/end。tool/call 不进账本，只由 plugin 缓存
//     `sessionId:callId -> {toolName, arguments: 原始 JSON 字符串}`。
//   - tool/result 只认 `message.isError === true` 为真实失败；明确的取消耗/策略拒绝标记
//     不进真实失败。`dispatch_collect` 的超时只认结果里的明确证据（结构化 timeout 字段或
//     本插件工具 render 文本 `dispatch_collect status: timeout`）；没有证据时状态保持
//     unknown，不递增也不清零 timeoutStreak。
//   - phase / progress 只透传事件 data 上的显式同名字段，绝不从工具名、参数或文本猜。
//   - 文本格式化 / `/dispatch-budget` 参数解析放这里，plugin 只做薄接线。

/** 可选诊断文件名；只在系统 tmpdir 下使用，绝不写 cwd。 */
export const BUDGET_DIAGNOSTICS_FILENAME = 'dispatch-protocol-budget-diagnostics.jsonl'

/** 用户命令名（人类控制面命令，不是模型工具）。 */
export const BUDGET_COMMAND_NAME = 'dispatch-budget'

/** 命令用法行；错误统一带它，便于用户自救。 */
export const BUDGET_COMMAND_USAGE = '用法：/dispatch-budget [json|reset <非空原因>|bind <requirement-id>]（无参=当前 root 的可读账本）'

const TOKEN_BUCKETS = ['input', 'cacheRead', 'cacheWrite', 'output']
const HOST_USAGE_FIELD = {
  input: 'inputTokens',
  cacheRead: 'cacheReadTokens',
  cacheWrite: 'cacheWriteTokens',
  output: 'outputTokens',
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key)
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// ---------------------------------------------------------------------------
// usage：宿主 TokenUsage -> 账本逻辑四桶
// ---------------------------------------------------------------------------

/**
 * 把宿主 TokenUsage 映射为账本逻辑 usage。
 *
 * 只读宿主公开字段名；`reasoningTokens` 故意不读。返回值只含宿主明确给出且为非负
 * 有限数字的桶（含 0）；缺失或非法字段省略，账本据此标 unknown。`raw` 不是普通对象时
 * 返回 undefined（等价于整个 usage 缺失）。
 * @param raw - `assistant/message.data.usage`（或 attempt 的显式 usage）。
 * @returns 逻辑 usage，或 undefined。
 */
export function mapHostUsage(raw) {
  if (!isPlainObject(raw)) return undefined
  const mapped = {}
  for (const bucket of TOKEN_BUCKETS) {
    const value = raw[HOST_USAGE_FIELD[bucket]]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) mapped[bucket] = value
  }
  const total = raw.totalTokens
  if (typeof total === 'number' && Number.isFinite(total) && total >= 0) mapped.totalTokens = total
  return mapped
}

// ---------------------------------------------------------------------------
// tool/call 与 tool/result 归一化
// ---------------------------------------------------------------------------

/**
 * `sessionId:callId` 缓存键；任一为空返回 null（不建脏键）。
 */
export function toolCallCacheKey(sessionId, callId) {
  const session = nonEmptyString(sessionId)
  const call = nonEmptyString(callId)
  if (session === null || call === null) return null
  return `${session}:${call}`
}

/**
 * 解析 `tool/call` 的 data。`arguments` 原样保留宿主给出的 JSON 字符串，不解析、
 * 不重排；宿主给出对象时才做 JSON.stringify 兜底。
 * @param data - `event.data` of a committed `tool/call`.
 * @returns `{ callId, toolName, arguments? }` or null when unidentifiable.
 */
export function parseToolCallData(data) {
  if (!isPlainObject(data)) return null
  const callId = nonEmptyString(data.callId)
  const toolName = nonEmptyString(data.name) ?? nonEmptyString(data.toolName)
  if (callId === null || toolName === null) return null
  let args
  if (typeof data.arguments === 'string') {
    args = data.arguments
  } else if (data.arguments !== undefined && data.arguments !== null) {
    try {
      args = JSON.stringify(data.arguments)
    } catch {
      args = undefined
    }
  }
  const parsed = { callId, toolName }
  if (args !== undefined) parsed.arguments = args
  return parsed
}

/**
 * 从 `tool/result.data` 取配对 id：`message.toolCallId`，兼容现有的
 * `message.source.callId` / `data.callId` 兜底。
 */
export function toolResultCallId(data) {
  if (!isPlainObject(data)) return null
  const message = isPlainObject(data.message) ? data.message : undefined
  const fromMessage = nonEmptyString(message?.toolCallId)
    ?? nonEmptyString(message?.source?.callId)
  if (fromMessage !== null) return fromMessage
  return nonEmptyString(data.callId)
}

const STATUS_TOKENS = new Map([
  ['success', 'success'], ['succeeded', 'success'], ['ok', 'success'], ['completed', 'success'],
  ['failure', 'failure'], ['failed', 'failure'], ['error', 'failure'],
  ['cancelled', 'cancelled'], ['canceled', 'cancelled'], ['aborted', 'cancelled'],
  ['rejected', 'rejected'], ['policy-rejected', 'rejected'], ['policyrejected', 'rejected'],
  ['policy_rejected', 'rejected'], ['denied', 'rejected'], ['blocked', 'rejected'],
  ['timeout', 'timeout'], ['timed-out', 'timeout'], ['timedout', 'timeout'], ['timed_out', 'timeout'],
])

function normalizeStatusToken(raw) {
  if (typeof raw !== 'string') return null
  return STATUS_TOKENS.get(raw.trim().toLowerCase()) ?? null
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (isPlainObject(part) && typeof part.text === 'string') return part.text
        return ''
      })
      .filter(text => text !== '')
      .join('\n')
  }
  if (isPlainObject(content) && typeof content.text === 'string') return content.text
  return ''
}

const STRUCTURED_ERROR_FIELDS = ['name', 'code', 'reason', 'message', 'error']

function structuredFieldText(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    return text === '' ? null : text
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  if (typeof value === 'boolean') return String(value)
  if (isPlainObject(value)) {
    try {
      return JSON.stringify(value)
    } catch {
      return null
    }
  }
  return null
}

/**
 * 把宿主结构化错误（`{ name, code, reason?, message?, error? }`）组合成稳定、可读的
 * 指纹文本。所有显式字段都保留，绝不因为 message/content 相同而丢掉 code/reason。
 */
function structuredErrorText(value) {
  if (!isPlainObject(value)) return ''
  const parts = []
  for (const field of STRUCTURED_ERROR_FIELDS) {
    const text = structuredFieldText(value[field])
    if (text !== null) parts.push(`${field}=${text}`)
  }
  return parts.join('; ')
}

function errorLikeText(value) {
  if (typeof value === 'string') return value
  if (isPlainObject(value)) {
    const structured = structuredErrorText(value)
    if (structured !== '') return structured
    if (typeof value.message === 'string') return value.message
    if (typeof value.error === 'string') return value.error
  }
  return ''
}

/**
 * 取出用于失败指纹的错误文本：显式 `data.error`（结构化时组合 name/code/reason/
 * message/error）优先，其次才回退 content 与其它显式字段。
 * 不做关键词归一化（账本自己只抹时间戳/随机 id）。
 */
function extractResultErrorText(data, message) {
  const explicit = errorLikeText(data.error)
  if (explicit !== '') return explicit
  const fromContent = contentText(message.content)
  if (fromContent !== '') return fromContent
  const candidates = [
    data.errorText, data.errorMessage, data.failure,
    message.error, message.errorText, data.output,
  ]
  for (const candidate of candidates) {
    const text = errorLikeText(candidate)
    if (text !== '') return text
  }
  return ''
}

/**
 * 显式的取消 / 策略拒绝标记。只认结构化字段与已知错误名；不从普通工具输出文本猜。
 * @returns `'cancelled' | 'rejected' | null`.
 */
function explicitCancelReject(data, message) {
  for (const source of [data, message]) {
    if (!isPlainObject(source)) continue
    for (const key of ['cancelled', 'canceled', 'aborted']) {
      if (source[key] === true) return 'cancelled'
    }
    for (const key of ['rejected', 'policyRejected', 'policy_rejected', 'denied', 'blocked']) {
      if (source[key] === true) return 'rejected'
    }
    for (const key of ['errorKind', 'reasonKind', 'resultKind']) {
      const token = normalizeStatusToken(source[key])
      if (token === 'cancelled' || token === 'rejected') return token
    }
  }
  if (isPlainObject(message)) {
    const sourceKind = typeof message.source?.kind === 'string' ? message.source.kind.trim().toLowerCase() : ''
    if (['cancelled', 'canceled', 'abort', 'aborted'].includes(sourceKind)) return 'cancelled'
    if (['policy', 'policy-rejected', 'policyrejected', 'policy_rejected', 'rejected', 'denied', 'blocked', 'guard'].includes(sourceKind)) {
      return 'rejected'
    }
    if (message.source?.cancelled === true || message.source?.canceled === true || message.source?.aborted === true) return 'cancelled'
    if (message.source?.rejected === true || message.source?.policyRejected === true || message.source?.denied === true) return 'rejected'
  }
  const names = [data.errorName, message.errorName, message.error?.name, data.error?.name]
  for (const name of names) {
    if (typeof name !== 'string') continue
    if (['aborterror', 'cancellederror', 'cancelederror'].includes(name.trim().toLowerCase())) return 'cancelled'
  }
  return null
}

/**
 * 本插件 `dispatch_collect` 工具 render 输出里的显式状态证据：
 * `dispatch_collect status: <settled|message|timeout|idle>`。
 * @returns status word, or null when absent.
 */
export function collectStatusEvidence(text) {
  if (typeof text !== 'string') return null
  const match = /dispatch_collect\s+status:\s*(settled|message|timeout|idle)\b/i.exec(text)
  return match === null ? null : match[1].toLowerCase()
}

/**
 * 把一条已配对的 `tool/result` 归一化为账本 observation 的 `{status, data}`。
 *
 * 失败口径：
 *   - 明确的取消/策略拒绝（结构化标记、AbortError/CancelledError 错误名、本插件写守卫
 *     的 `[dispatch-protocol] 拦截：` 文本）→ cancelled/rejected，不计真实失败；
 *   - 否则 `message.isError === true` → failure，错误指纹优先取结构化 `data.error`
 *     （组合 name/code/reason/message/error），缺失时才回退 content 与其它显式字段；
 *   - 否则 success（兼容 isError 缺省）。
 * `dispatch_collect` 另按明确 timeout 证据归一化；无证据且非错误时保持 unknown。
 * @param data - `tool/result` 的 event.data。
 * @param call - 缓存的 `{ toolName, arguments }`。
 * @returns `{ status, payload }` or null when toolName is unknown.
 */
export function normalizeToolResult(data, call) {
  if (!isPlainObject(call)) return null
  const toolName = nonEmptyString(call.toolName) ?? nonEmptyString(call.name)
  if (toolName === null) return null
  const source = isPlainObject(data) ? data : {}
  const message = isPlainObject(source.message) ? source.message : {}
  const isError = message.isError === true || source.isError === true
  const content = contentText(message.content)
  const errorText = extractResultErrorText(source, message)
  const declared = normalizeStatusToken(source.status)
    ?? normalizeStatusToken(source.outcome)
    ?? normalizeStatusToken(message.status)
    ?? normalizeStatusToken(message.outcome)

  let status = explicitCancelReject(source, message)
  // 状态识别独立于指纹优先级：content 里的本插件拦截文案 / 中止错误名即使被
  // 结构化 data.error 抢占了指纹文本，也仍然必须参与取消与拒绝判定。
  if (status === null && isError
    && (/\[dispatch-protocol\]\s*拦截[：:]/.test(errorText) || /\[dispatch-protocol\]\s*拦截[：:]/.test(content))) {
    status = 'rejected'
  }
  // 宿主/工具以错误类名报告的中止是明确取消，不是真实执行失败。
  if (status === null
    && (/^(?:Error:\s*)?(?:AbortError|CancelledError|CanceledError)\b/i.test(errorText.trim())
      || /^(?:Error:\s*)?(?:AbortError|CancelledError|CanceledError)\b/i.test(content.trim()))) {
    status = 'cancelled'
  }
  if (status === null && (declared === 'cancelled' || declared === 'rejected')) status = declared

  const payload = { toolName, isError }
  if (call.arguments !== undefined) payload.arguments = call.arguments

  if (toolName === 'dispatch_collect') {
    const rawTimeout = source.timeout !== undefined ? source.timeout
      : source.timedOut !== undefined ? source.timedOut
        : message.timeout !== undefined ? message.timeout : message.timedOut
    const explicitTimeout = typeof rawTimeout === 'boolean' ? rawTimeout : undefined
    // dispatch_collect 的 render 状态在 content；结构化错误只决定失败原因，不得遮蔽它。
    const textStatus = collectStatusEvidence(content) ?? collectStatusEvidence(errorText)
    const timeoutEvidence = explicitTimeout === true || textStatus === 'timeout' || declared === 'timeout'
    const nonTimeoutEvidence = explicitTimeout === false
      || (textStatus !== null && textStatus !== 'timeout')
      || declared === 'success' || declared === 'failure'
    if (status === null) {
      if (timeoutEvidence) status = 'timeout'
      else if (isError) status = 'failure'
      else if (nonTimeoutEvidence) status = 'success'
      else status = 'unknown'
    }
    if (status === 'timeout') payload.timeout = true
    else if (status === 'success' && nonTimeoutEvidence) payload.timeout = false
    if (status === 'failure' && errorText !== '') payload.error = errorText
    return { status, payload }
  }

  if (status === null) {
    if (isError) status = 'failure'
    else if (declared === 'failure') status = 'failure'
    else if (declared === 'timeout') status = 'timeout'
    else status = 'success'
  }
  if (status === 'failure' && errorText !== '') payload.error = errorText
  return { status, payload }
}

// ---------------------------------------------------------------------------
// session/event -> observation
// ---------------------------------------------------------------------------

const HANDLED_SESSION_TYPES = new Set([
  'assistant/message', 'assistant/attempt', 'tool/result', 'turn/start', 'turn/end',
])

function explicitExtras(data) {
  const extras = {}
  if (!isPlainObject(data)) return extras
  if (hasOwn(data, 'phase') && data.phase !== undefined) extras.phase = data.phase
  if (hasOwn(data, 'progress') && data.progress !== undefined) extras.progress = data.progress
  return extras
}

/**
 * 把一条已提交的会话事件映射为账本 observation。
 *
 * 不解析、不写入 `context.toolCalls`；`tool/result` 只按 `sessionId:callId` 读取配对缓存，
 * 未配对（没有缓存工具名/参数）时返回 null，不按结果文本猜工具名。
 * `tool/call` 本身不进账本（账本不识别该类型），由 plugin 只做缓存。
 * @param event - `{ type, seq?, time?, data? }`.
 * @param context - `{ rootId, agentId?, sessionId, now?, toolCalls? }`.
 * @returns observation or null when ignored / unattributable.
 */
export function sessionEventToObservation(event, context = {}) {
  if (!isPlainObject(event)) return null
  const type = event.type
  if (!HANDLED_SESSION_TYPES.has(type)) return null
  const rootId = nonEmptyString(context.rootId)
  if (rootId === null) return null
  const sessionId = nonEmptyString(context.sessionId) ?? nonEmptyString(event.sessionId)
  if (sessionId === null) return null
  const agentId = nonEmptyString(context.agentId) ?? rootId
  const data = isPlainObject(event.data) ? event.data : {}
  const observation = { rootId, agentId, sessionId, type }

  const seq = event.seq
  if ((typeof seq === 'number' && Number.isFinite(seq)) || (typeof seq === 'string' && seq !== '')) {
    observation.seq = seq
  }
  const time = finiteNumber(event.time) ?? finiteNumber(context.now)
  if (time !== undefined) observation.time = time

  if (type === 'assistant/message' || type === 'assistant/attempt') {
    const rawUsage = event.usage !== undefined && event.usage !== null ? event.usage : data.usage
    const usage = mapHostUsage(rawUsage)
    if (usage !== undefined) observation.usage = usage
  }

  if (type === 'tool/result') {
    const callId = toolResultCallId(data)
    if (callId === null) return null
    let cached
    if (context.toolCalls !== undefined && typeof context.toolCalls?.get === 'function') {
      const key = toolCallCacheKey(sessionId, callId)
      cached = key === null ? undefined : context.toolCalls.get(key)
    } else if (isPlainObject(context.cachedCall)) {
      cached = context.cachedCall
    }
    if (!isPlainObject(cached)) return null
    const normalized = normalizeToolResult(data, cached)
    if (normalized === null) return null
    observation.toolName = normalized.payload.toolName
    observation.status = normalized.status
    observation.data = normalized.payload
  }

  const extras = { ...explicitExtras(event), ...explicitExtras(data) }
  if (extras.phase !== undefined) observation.phase = extras.phase
  if (extras.progress !== undefined) observation.progress = extras.progress
  return observation
}

// ---------------------------------------------------------------------------
// 生命周期观察：agent/status、subagent/start、subagent/end
// ---------------------------------------------------------------------------

/**
 * `agent/status`（含 disposed 收尾）的观察。eventId 由 agentId + status + seq/time 派生，
 * 重复投递同一状态边界不会重复开闭区间。status 原样交给账本归一化（不在这里猜活跃）。
 */
export function agentStatusObservation({ rootId, agentId, status, time, seq } = {}) {
  const root = nonEmptyString(rootId)
  if (root === null) return null
  const agent = nonEmptyString(agentId) ?? root
  const stamp = finiteNumber(time)
  const order = (typeof seq === 'number' && Number.isFinite(seq)) || (typeof seq === 'string' && seq !== '')
    ? seq : (stamp ?? null)
  const observation = {
    rootId: root,
    agentId: agent,
    type: 'agent/status',
    eventId: `agent/status:${JSON.stringify([agent, String(status), order])}`,
  }
  if (stamp !== undefined) observation.time = stamp
  if (status !== undefined) observation.status = status
  return observation
}

/**
 * `subagent/start`：start 时已用 live parent 的 rootOf 解析并缓存，这里只造观察。
 * runId 同时充当日志幂等身份（`subagent/start:<runId>`），重复 start 只计一次。
 */
export function delegationStartObservation({ rootId, runId, agentId, time } = {}) {
  const root = nonEmptyString(rootId)
  const run = nonEmptyString(runId)
  if (root === null || run === null) return null
  const observation = {
    rootId: root,
    type: 'subagent/start',
    eventId: `subagent/start:${run}`,
    delegation: { runId: run },
  }
  const child = nonEmptyString(agentId)
  if (child !== null) observation.delegation.agentId = child
  const stamp = finiteNumber(time)
  if (stamp !== undefined) observation.time = stamp
  return observation
}

/**
 * stopReason -> 账本终态口径：completed→completed，aborted→aborted，
 * error/max-tokens/refusal/缺失/其他→errored（未知不冒充 aborted）。
 */
export function normalizeDelegationOutcome(stopReason) {
  const raw = typeof stopReason === 'string' ? stopReason.trim().toLowerCase() : ''
  if (raw === 'completed') return 'completed'
  if (raw === 'aborted') return 'aborted'
  return 'errored'
}

/**
 * `subagent/end`：end 只读 start 时缓存好的 root，不在这里调用 rootOf。
 * 终态只由 stopReason 映射，重复 end 幂等（`subagent/end:<runId>`）。
 */
export function delegationEndObservation({ rootId, runId, agentId, stopReason, time } = {}) {
  const root = nonEmptyString(rootId)
  const run = nonEmptyString(runId)
  if (root === null || run === null) return null
  const observation = {
    rootId: root,
    type: 'subagent/end',
    eventId: `subagent/end:${run}`,
    delegation: { runId: run, outcome: normalizeDelegationOutcome(stopReason) },
  }
  const child = nonEmptyString(agentId)
  if (child !== null) observation.delegation.agentId = child
  if (typeof stopReason === 'string' && stopReason !== '') observation.delegation.stopReason = stopReason
  const stamp = finiteNumber(time)
  if (stamp !== undefined) observation.time = stamp
  return observation
}

// ---------------------------------------------------------------------------
// /dispatch-budget 参数解析与可读文本
// ---------------------------------------------------------------------------

/**
 * 解析 `/dispatch-budget` 的原始输入。纯函数，不抛错。
 * @returns `{action:'text'|'json'} | {action:'reset', reason} | {action:'bind', requirementId} | {action:'invalid', error}`
 */
export function parseBudgetCommand(rawInput) {
  if (rawInput === undefined) return { action: 'text' }
  if (typeof rawInput !== 'string') return { action: 'invalid', error: `参数必须是字符串。${BUDGET_COMMAND_USAGE}` }
  const trimmed = rawInput.trim()
  if (trimmed === '') return { action: 'text' }
  const lower = trimmed.toLowerCase()
  if (lower === 'json') return { action: 'json' }
  const resetMatch = /^reset(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (resetMatch !== null) {
    const reason = (resetMatch[1] ?? '').trim()
    if (reason === '') return { action: 'invalid', error: `reset 需要非空原因。${BUDGET_COMMAND_USAGE}` }
    return { action: 'reset', reason }
  }
  const bindMatch = /^bind(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (bindMatch !== null) {
    const requirementId = (bindMatch[1] ?? '').trim()
    if (requirementId === '') return { action: 'invalid', error: `bind 需要非空 requirement-id。${BUDGET_COMMAND_USAGE}` }
    return { action: 'bind', requirementId }
  }
  return { action: 'invalid', error: `无法识别的子命令。${BUDGET_COMMAND_USAGE}` }
}

function formatDuration(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? `${ms}ms` : 'unknown'
}

function formatBucket(bucket) {
  if (!isPlainObject(bucket)) return 'unknown'
  if (bucket.status === 'known') return String(bucket.value)
  return `unknown（仅已观测部分小计 ${bucket.observedSubtotal}）`
}

function formatCounts(reads) {
  if (!isPlainObject(reads)) return ''
  return Object.entries(reads).map(([tool, count]) => `${tool}=${count}`).join(' ')
}

/**
 * 把账本快照渲染成用户可读的中文文本（人类命令输出，不是模型消息）。
 * null 表示当前 root 尚无已观测事件；明确说明 observed-only，不暗示加载前历史。
 * @param snapshot - `book.snapshot(rootId, now)` 的返回值。
 * @param options - `{ rootId?, mode? }`.
 */
export function formatBudgetSnapshot(snapshot, options = {}) {
  const mode = typeof options.mode === 'string' && options.mode !== '' ? options.mode : 'observe'
  const rootHint = typeof options.rootId === 'string' && options.rootId !== '' ? options.rootId : '?'
  if (!isPlainObject(snapshot)) {
    return [
      `预算观测账本（mode=${mode}，只读：不发提醒、不拦截、不注入）`,
      `root: ${rootHint} | 尚无已观测事件`,
      'coverage: observed-only（只覆盖插件加载后观察到的事件，不代表加载前历史）',
    ].join('\n')
  }
  const usage = isPlainObject(snapshot.usage) ? snapshot.usage : {}
  const lines = []
  lines.push(`预算观测账本（mode=${mode}，只读：不发提醒、不拦截、不注入）`)
  lines.push(`root: ${snapshot.scope?.id ?? rootHint} | epoch: ${snapshot.epoch} | coverage: ${snapshot.coverage} | requirement: ${snapshot.requirementId ?? '未绑定'}`)
  lines.push(`墙钟 wallElapsedMs: ${formatDuration(snapshot.wallElapsedMs)} | root 活跃 rootActiveMs: ${formatDuration(snapshot.rootActiveMs)} | 代理活跃和 agentActiveSum: ${formatDuration(snapshot.agentActiveSum)}（活跃和不是墙钟）`)
  lines.push(`有效步 effectiveSteps: ${snapshot.effectiveSteps} | 尝试 attempts: ${snapshot.attempts}`)
  lines.push('tokens（四桶独立，unknown 不等于 0）:')
  for (const bucket of TOKEN_BUCKETS) lines.push(`  ${bucket}: ${formatBucket(usage[bucket])}`)
  lines.push(`  totalTokens（宿主原样独立展示，不补桶、不评估阈值）: ${formatBucket(usage.totalTokens)}`)
  const delegations = isPlainObject(snapshot.delegations) ? snapshot.delegations : {}
  lines.push(`委派 delegations: started=${delegations.started ?? 0} completed=${delegations.completed ?? 0} errored=${delegations.errored ?? 0} aborted=${delegations.aborted ?? 0}`)
  const failures = Array.isArray(snapshot.failures) ? snapshot.failures : []
  if (failures.length === 0) {
    lines.push('真实失败指纹 failures: 无')
  } else {
    lines.push(`真实失败指纹 failures: ${failures.length} 组`)
    for (const entry of failures) {
      lines.push(`  - ${entry.tool} 连续 ${entry.consecutive} 次；参数 ${entry.arguments}；错误 ${entry.error || '（空）'}`)
    }
  }
  const collect = isPlainObject(snapshot.collect) ? snapshot.collect : {}
  lines.push(`collect: timeoutStreak=${collect.timeoutStreak ?? 0} | totalReads=${collect.totalReads ?? 0} | reads ${formatCounts(collect.reads)}`)
  const attribution = isPlainObject(snapshot.attribution) ? snapshot.attribution : {}
  const impl = attribution.implementation ?? {}
  const verify = attribution.verification ?? {}
  const ratio = attribution.verificationToImplementationRatio
  lines.push(`归因 attribution（仅显式 phase）: implementation 有效步=${impl.effectiveSteps ?? 0} 尝试=${impl.attempts ?? 0} | verification 有效步=${verify.effectiveSteps ?? 0} 尝试=${verify.attempts ?? 0} | 验证/实现比=${typeof ratio === 'number' ? ratio.toFixed(3) : 'unknown'}`)
  const progress = isPlainObject(snapshot.progress) ? snapshot.progress : {}
  lines.push(`进展 progress（仅显式证据）: status=${progress.status ?? 'unknown'} | 首个产物=${progress.firstArtifactAt === null || progress.firstArtifactAt === undefined ? 'unknown' : progress.firstArtifactAt}（${progress.firstArtifactBasis ?? 'unknown'}）| 最近进展=${progress.lastProgressAt === null || progress.lastProgressAt === undefined ? 'unknown' : progress.lastProgressAt}（${progress.lastProgressBasis ?? 'unknown'}）`)
  const thresholds = isPlainObject(snapshot.thresholds) ? snapshot.thresholds : {}
  const reached = Array.isArray(thresholds.reached) ? thresholds.reached : []
  const exceeded = Array.isArray(thresholds.exceeded) ? thresholds.exceeded : []
  lines.push(`阈值 thresholds（observe 只记录，不产生动作）: reached=[${reached.map(entry => `${entry.axis}@${entry.threshold}`).join(', ')}] | exceeded=[${exceeded.map(entry => entry.axis).join(', ')}]`)
  const interventions = Array.isArray(snapshot.interventions) ? snapshot.interventions : []
  if (interventions.length === 0) {
    lines.push('显式干预 interventions: 无')
  } else {
    lines.push('显式干预 interventions:')
    for (const entry of interventions) {
      const detail = entry.kind === 'reset'
        ? `epoch ${entry.fromEpoch}→${entry.toEpoch}，原因：${entry.reason}`
        : `requirement=${entry.requirementId}${entry.previousRequirementId ? `（原 ${entry.previousRequirementId}）` : ''}`
      lines.push(`  - ${entry.kind} @ ${entry.time ?? 'unknown'}：${detail}`)
    }
  }
  const agents = Array.isArray(snapshot.agents) ? snapshot.agents : []
  if (agents.length > 0) {
    lines.push(`已观测代理: ${agents.map(agent => `${agent.id}(active=${agent.active ?? 'unknown'}, activeMs=${formatDuration(agent.activeMs)})`).join('；')}`)
  }
  const limits = isPlainObject(snapshot.limits) ? snapshot.limits : {}
  const tokenLimits = isPlainObject(limits.tokens) ? limits.tokens : {}
  lines.push(`上限 limits: wallElapsedMs=${limits.wallElapsedMs ?? 'unknown'} effectiveSteps=${limits.effectiveSteps ?? 'unknown'} tokens(input=${tokenLimits.input ?? 'null'} cacheRead=${tokenLimits.cacheRead ?? 'null'} cacheWrite=${tokenLimits.cacheWrite ?? 'null'} output=${tokenLimits.output ?? 'null'})`)
  return lines.join('\n')
}
