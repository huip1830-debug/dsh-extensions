// 多代理预算治理 · 阶段 1 纯账本（spec `2026-12-19-multi-agent-budget-governance-design.md` §5-9/§11.1/§12.1）。
//
// 本模块只做纯归约：不 import 宿主、不读写磁盘、不读系统时钟；所有时间由参数传入。
// 它只维护「已提交事件的观测账本」，不产生模型消息、不拒绝调用、不实现 breaker /
// remind / enforce / wouldReject（阶段 2 才做）。默认没有对外动作。
//
// 口径（契约 `dispatch/2026-12-19-multi-agent-budget-phase1.md`）：
//   - 默认 scope 是 root session tree；rootId 由宿主 `rootOf(agent)` 给出，账本不猜 root。
//   - requirement 只由 `bindRequirement(rootId, requirementId)` 显式建立：绑定之后到达的
//     事件同时进入 tree 与 requirement 两本独立账本；不回溯绑定前的历史，不按文本猜归属。
//   - unknown 不补零：四桶各自 `{status, value, observedSubtotal}`，只有贡献事件明确给出
//     非负有限数值（含 0）才算 known；缺桶即 unknown。totalTokens 原样独立累计，不补桶、
//     不参与阈值。`observedSubtotal` 永远是「已观测到的 known 部分」，unknown 时只供诊断。
//   - 幂等身份：优先 `sessionId+seq`，非会话生命周期可用 `eventId`。同一身份重放不重复
//     计数；重放带来更完整的 usage 时只把先前 unknown 的桶补成 known（观测补全），不覆盖
//     已 known 的贡献，也不重置失败或 collect 连续计数。
//   - 墙钟、root/agent 活跃时间、agentActiveSum 是不同量：墙钟从首个有 root 归属的工作事件
//     到评估点；活跃时间是 status 与 turn 两个来源的并集区间，各自持边界，只有 disposed
//     强制清空所有来源；开端未知即 unknown（null），活跃和绝不冒充墙钟。
//   - tree snapshot/reset 只在当前 epoch 已有 appliedCount>0 的可观测事件时返回账本；
//     显式 bind 在空 root 上仍保留绑定与审计，首个事件到来后一并物化可见。
//   - thresholds 只写 reached / exceeded / audit，不产生任何消息或拒绝；unknown 轴不评估。
//   - failures 记录真实工具失败指纹的连续次数；取消/策略拒绝不算真实失败；合法重复读取
//     （read / dispatch_collect / wait_agent / job_output）只记 collect 段；collect
//     timeoutStreak 只由 dispatch_collect 的明确超时/非超时结果改变。
//   - attribution 只认显式 phase；progress 只认显式证据；否则 unknown。

/** 逻辑四桶（不含 totalTokens）。 */
export const TOKEN_BUCKETS = Object.freeze(['input', 'cacheRead', 'cacheWrite', 'output'])

/** 阶段 1 只支持 observe；remind/enforce 留给阶段 2。 */
const BUDGET_MODES = Object.freeze(['observe'])

/** 合法重复读取集合：只进 collect 段，不进入失败熔断证据（阶段 1 只观察）。 */
export const REPEATED_READ_TOOLS = Object.freeze(['read', 'dispatch_collect', 'wait_agent', 'job_output'])
const REPEATED_READ_SET = new Set(REPEATED_READ_TOOLS)

/** 显式 phase 归因的规范键；其余（含未标记）一律归 unknown。 */
const PHASES = ['implementation', 'verification', 'integration', 'unknown']
const PHASE_ALIASES = new Map([
  ['implementation', 'implementation'], ['implement', 'implementation'], ['impl', 'implementation'], ['实现', 'implementation'],
  ['verification', 'verification'], ['verify', 'verification'], ['validation', 'verification'], ['验证', 'verification'],
  ['integration', 'integration'], ['integrate', 'integration'], ['集成', 'integration'],
])

const DEFAULT_LIMITS = Object.freeze({
  wallElapsedMs: 3600000,
  effectiveSteps: 300,
  tokens: Object.freeze({ input: null, cacheRead: null, cacheWrite: null, output: null }),
})
const DEFAULT_THRESHOLDS = Object.freeze([0.5, 0.8, 1])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function finiteTime(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const item of Object.values(value)) deepFreeze(item)
  }
  return value
}

/**
 * 解析并冻结 `budget` 配置段（契约「冻结配置」）。
 * 非法配置一律加载期抛可读 Error，不静默降级；`breaker` 属阶段 2，本阶段明确拒绝。
 * @param raw - profile patch 里的 `budget` 段；缺省用默认值。
 * @returns 冻结的 `{ enabled, mode, limits, thresholds, diagnostics }`。
 */
export function resolveBudgetConfig(raw = {}) {
  if (raw === undefined) raw = {}
  if (!isPlainObject(raw)) {
    throw new Error('dispatch-protocol: budget must be an object')
  }
  const allowedKeys = new Set(['enabled', 'mode', 'limits', 'thresholds', 'diagnostics'])
  for (const key of Object.keys(raw)) {
    if (allowedKeys.has(key)) continue
    if (key === 'breaker') {
      throw new Error('dispatch-protocol: budget.breaker 属阶段 2，阶段 1 未实现；请删除 breaker 段（本阶段只支持 observe 账本）')
    }
    throw new Error(`dispatch-protocol: budget.${key} 不是阶段 1 支持的字段（允许：enabled, mode, limits, thresholds, diagnostics）`)
  }

  const enabled = raw.enabled === undefined ? true : raw.enabled
  if (typeof enabled !== 'boolean') {
    throw new Error('dispatch-protocol: budget.enabled must be a boolean')
  }
  const diagnostics = raw.diagnostics === undefined ? false : raw.diagnostics
  if (typeof diagnostics !== 'boolean') {
    throw new Error('dispatch-protocol: budget.diagnostics must be a boolean')
  }

  const mode = raw.mode === undefined ? 'observe' : raw.mode
  if (mode === 'remind' || mode === 'enforce') {
    throw new Error(`dispatch-protocol: budget.mode "${mode}" 阶段 1 未实现，请改 observe`)
  }
  if (!BUDGET_MODES.includes(mode)) {
    throw new Error("dispatch-protocol: budget.mode must be 'observe' (阶段 1 只支持 observe)")
  }

  const limitsSource = raw.limits === undefined ? {} : raw.limits
  if (!isPlainObject(limitsSource)) {
    throw new Error('dispatch-protocol: budget.limits must be an object')
  }
  for (const key of Object.keys(limitsSource)) {
    if (!['wallElapsedMs', 'effectiveSteps', 'tokens'].includes(key)) {
      throw new Error(`dispatch-protocol: budget.limits.${key} 不是支持的字段（允许：wallElapsedMs, effectiveSteps, tokens）`)
    }
  }
  const readLimit = (value, fallback, path) => {
    if (value === undefined) return fallback
    if (value === null || isPositiveSafeInteger(value)) return value
    throw new Error(`dispatch-protocol: ${path} must be null or a positive safe integer`)
  }
  const wallElapsedMs = readLimit(limitsSource.wallElapsedMs, DEFAULT_LIMITS.wallElapsedMs, 'budget.limits.wallElapsedMs')
  const effectiveSteps = readLimit(limitsSource.effectiveSteps, DEFAULT_LIMITS.effectiveSteps, 'budget.limits.effectiveSteps')

  const tokensSource = limitsSource.tokens === undefined ? {} : limitsSource.tokens
  if (!isPlainObject(tokensSource)) {
    throw new Error('dispatch-protocol: budget.limits.tokens must be an object')
  }
  for (const key of Object.keys(tokensSource)) {
    if (!TOKEN_BUCKETS.includes(key)) {
      throw new Error(`dispatch-protocol: budget.limits.tokens.${key} 不是 token 桶（允许：${TOKEN_BUCKETS.join(', ')}；totalTokens 不参与阈值）`)
    }
  }
  const tokens = {}
  for (const bucket of TOKEN_BUCKETS) {
    tokens[bucket] = readLimit(tokensSource[bucket], null, `budget.limits.tokens.${bucket}`)
  }

  const thresholds = raw.thresholds === undefined ? [...DEFAULT_THRESHOLDS] : raw.thresholds
  if (!Array.isArray(thresholds) || thresholds.length !== 3) {
    throw new Error('dispatch-protocol: budget.thresholds must be an array of exactly 3 numbers')
  }
  thresholds.forEach((value, index) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
      throw new Error(`dispatch-protocol: budget.thresholds[${index}] must be a number > 0 and <= 1`)
    }
    if (index > 0 && value <= thresholds[index - 1]) {
      throw new Error(`dispatch-protocol: budget.thresholds must be strictly increasing (budget.thresholds[${index}] <= budget.thresholds[${index - 1}])`)
    }
  })

  return deepFreeze({
    enabled,
    mode,
    limits: { wallElapsedMs, effectiveSteps, tokens },
    thresholds: [...thresholds],
    diagnostics,
  })
}

// ---------------------------------------------------------------------------
// 归约内部状态
// ---------------------------------------------------------------------------

function newContributionCounters() {
  const counters = {}
  for (const key of [...TOKEN_BUCKETS, 'totalTokens']) {
    counters[key] = { knownCount: 0, unknownCount: 0, knownSum: 0 }
  }
  return counters
}

function addKnown(counter, value) {
  counter.knownCount += 1
  counter.knownSum += value
}

function addUnknown(counter) {
  counter.unknownCount += 1
}

function upgradeKnown(counter, value) {
  // 同一贡献事件从 unknown 补全为 known：撤掉一次 unknown，加上已知值。
  if (counter.unknownCount > 0) counter.unknownCount -= 1
  counter.knownCount += 1
  counter.knownSum += value
}

function bucketKnown(counter) {
  return counter.knownCount > 0 && counter.unknownCount === 0
}

function newUsageSnapshotCounters() {
  return newContributionCounters()
}

/** 把 observation.usage 归一化为四桶 + totalTokens 的贡献（只读逻辑键，不读宿主 inputTokens）。 */
function readUsageContribution(observation) {
  const raw = observation.usage !== undefined
    ? observation.usage
    : (observation.type === 'assistant/message' || observation.type === 'assistant/attempt') && isPlainObject(observation.data)
      ? observation.data.usage
      : undefined
  const source = isPlainObject(raw) ? raw : {}
  const contribution = {}
  for (const key of [...TOKEN_BUCKETS, 'totalTokens']) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      contribution[key] = { known: true, value }
    } else {
      contribution[key] = { known: false, value: null }
    }
  }
  return contribution
}

function newAttribution() {
  const attribution = {}
  for (const phase of PHASES) {
    attribution[phase] = { effectiveSteps: 0, attempts: 0, usage: newContributionCounters() }
  }
  return attribution
}

function normalizePhase(value) {
  if (typeof value !== 'string') return 'unknown'
  return PHASE_ALIASES.get(value.trim().toLowerCase()) ?? 'unknown'
}

function newProgress() {
  return {
    firstArtifactAt: null,
    firstArtifactBasis: null,
    lastProgressAt: null,
    lastProgressBasis: null,
  }
}

function newCollect() {
  const reads = {}
  for (const tool of REPEATED_READ_TOOLS) reads[tool] = 0
  return { timeoutStreak: 0, reads, totalReads: 0 }
}

function newThresholds() {
  return { reached: [], exceeded: [], audit: [] }
}

function createState(kind, id) {
  return {
    kind,
    id,
    epoch: 1,
    epochStartedAt: null,
    appliedCount: 0,
    lastEventTime: null,
    firstWorkTime: null,
    effectiveSteps: 0,
    attempts: 0,
    usage: newUsageSnapshotCounters(),
    attribution: newAttribution(),
    delegations: { started: 0, completed: 0, errored: 0, aborted: 0 },
    failures: new Map(),
    collect: newCollect(),
    progress: newProgress(),
    thresholds: newThresholds(),
    agents: new Map(),
    interventions: [],
    seen: new Map(),
  }
}

// ---------------------------------------------------------------------------
// 事件归一化辅助
// ---------------------------------------------------------------------------

const SESSION_TYPES = new Set(['assistant/message', 'assistant/attempt', 'tool/result', 'turn/start', 'turn/end'])
const DELEGATION_START_TYPES = new Set(['delegation/start', 'delegation/started', 'delegation-start', 'subagent/start'])
const DELEGATION_TERMINAL_TYPES = new Set(['delegation/end', 'delegation/terminal', 'delegation-end', 'subagent/end'])

function classifyObservation(observation) {
  const type = observation.type
  if (typeof type !== 'string' || type === '') return null
  if (SESSION_TYPES.has(type)) return type
  if (type === 'agent/status') return 'agent/status'
  if (type === 'progress' || type === 'artifact') return 'progress'
  if (DELEGATION_START_TYPES.has(type)) return 'delegation-start'
  if (DELEGATION_TERMINAL_TYPES.has(type)) return 'delegation-terminal'
  if (type === 'delegation') {
    const delegation = isPlainObject(observation.delegation) ? observation.delegation : {}
    const stage = String(delegation.kind ?? delegation.phase ?? delegation.event ?? delegation.stage ?? '').trim().toLowerCase()
    if (['start', 'started', 'begin', 'began'].includes(stage)) return 'delegation-start'
    if (['end', 'ended', 'terminal', 'finish', 'finished', 'complete', 'completed', 'result'].includes(stage)) return 'delegation-terminal'
  }
  return null
}

function eventIdentity(observation) {
  const sessionId = nonEmptyString(observation.sessionId)
  const seq = observation.seq
  if (sessionId !== null && ((typeof seq === 'number' && Number.isFinite(seq)) || (typeof seq === 'string' && seq !== ''))) {
    return `session:${JSON.stringify([sessionId, seq])}`
  }
  const eventId = observation.eventId
  if (typeof eventId === 'string' && eventId !== '') return `event:${eventId}`
  if (typeof eventId === 'number' && Number.isFinite(eventId)) return `event:${eventId}`
  return null
}

function agentKeyFor(observation, rootId) {
  return nonEmptyString(observation.agentId) ?? nonEmptyString(observation.sessionId) ?? rootId
}

/** 只认明确的 status 取值；无法判断就不制造边界。 */
function readAgentBoundary(observation) {
  const raw = observation.status !== undefined ? observation.status : observation.data?.status
  if (typeof raw === 'boolean') return raw
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if (value === 'disposed') return 'disposed'
  if (['active', 'running', 'busy', 'working', 'started', 'in_progress', 'in-progress'].includes(value)) return true
  if (['inactive', 'idle', 'stopped', 'completed', 'done', 'waiting', 'paused', 'error', 'aborted', 'terminated', 'closed', 'ended', 'stopping'].includes(value)) return false
  return null
}

function touchAgent(state, id) {
  let agent = state.agents.get(id)
  if (!agent) {
    agent = {
      id,
      active: null,
      activeSince: null,
      accumulated: 0,
      unknownStart: false,
      // 每个来源各自持边界：none=尚无边界，open=开启，closed=已闭合。
      sources: { status: 'none', turn: 'none' },
    }
    state.agents.set(id, agent)
  }
  return agent
}

/** 观测到工作事件，但该 agent 从未有过 status/turn 边界 → 开端未知。 */
function markActivity(state, id) {
  const agent = touchAgent(state, id)
  if (agent.active === null) agent.unknownStart = true
  return agent
}

function anySourceOpen(agent) {
  return agent.sources.status === 'open' || agent.sources.turn === 'open'
}

/** 打开某个来源；只有整体从非活跃变为活跃时才开启聚合区间。 */
function openAgentSource(state, id, source, time) {
  const agent = touchAgent(state, id)
  const wasActive = anySourceOpen(agent)
  agent.sources[source] = 'open'
  if (!wasActive) {
    agent.active = true
    agent.activeSince = time
    if (time === null) agent.unknownStart = true
  }
}

/** 只闭合该来源；另一来源仍开着时整体继续活跃，不切区间。 */
function closeAgentSource(state, id, source, time) {
  const agent = touchAgent(state, id)
  if (agent.sources[source] !== 'open') {
    if (agent.sources[source] === 'none') agent.sources[source] = 'closed'
    if (agent.active === null) {
      // 只有闭合边界、没有开端 → 开端未知。
      agent.unknownStart = true
      agent.active = false
      agent.activeSince = null
    }
    return
  }
  agent.sources[source] = 'closed'
  if (anySourceOpen(agent)) return
  if (agent.active === true) {
    if (agent.activeSince !== null && time !== null) {
      agent.accumulated += Math.max(0, time - agent.activeSince)
    } else {
      agent.unknownStart = true
    }
  }
  agent.active = false
  agent.activeSince = null
}

/** disposed：强制清空并闭合所有来源；缺 turn/end 也绝不留永活跃区间。 */
function forceCloseAgent(state, id, time) {
  const agent = touchAgent(state, id)
  if (agent.active === true) {
    if (agent.activeSince !== null && time !== null) {
      agent.accumulated += Math.max(0, time - agent.activeSince)
    } else {
      agent.unknownStart = true
    }
  } else if (agent.active === null) {
    agent.unknownStart = true
  }
  agent.sources.status = 'none'
  agent.sources.turn = 'none'
  agent.active = false
  agent.activeSince = null
}

function agentActiveMs(agent, now) {
  if (agent.unknownStart) return null
  if (agent.active === true) {
    if (agent.activeSince === null || now === null) return null
    return agent.accumulated + Math.max(0, now - agent.activeSince)
  }
  if (agent.active === false) return agent.accumulated
  return null
}

// ---------------------------------------------------------------------------
// 失败指纹：工具身份 + 归一化参数 + 归一化错误
// ---------------------------------------------------------------------------

/** 只抹去时间戳、随机标识等易变装饰，不把不同原因合并。 */
function normalizeVolatile(text) {
  return String(text)
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<timestamp>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b\d{13}\b/g, '<timestamp>')
}

function canonicalize(value, seen = new WeakSet()) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(normalizeVolatile(value))
  if (type === 'number') return Number.isFinite(value) ? normalizeVolatile(String(value)) : String(value)
  if (type === 'bigint') return `${value}n`
  if (type === 'boolean' || type === 'undefined') return String(value)
  if (type === 'function' || type === 'symbol') return `[${type}]`
  if (value instanceof Date) return JSON.stringify(normalizeVolatile(value.toISOString()))
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) return `[${value.map(item => canonicalize(item, seen)).join(',')}]`
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalize(value[key], seen)}`).join(',')}}`
  } finally {
    seen.delete(value)
  }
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

function structuredErrorText(value) {
  if (!isPlainObject(value)) return ''
  const parts = []
  for (const field of STRUCTURED_ERROR_FIELDS) {
    const text = structuredFieldText(value[field])
    if (text !== null) parts.push(`${field}=${text}`)
  }
  return parts.join('; ')
}

function textOf(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (typeof value === 'object') {
    const structured = structuredErrorText(value)
    if (structured !== '') return structured
    if (typeof value.message === 'string') return value.message
    if (typeof value.error === 'string') return value.error
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

function toolStatusOf(observation) {
  const data = isPlainObject(observation.data) ? observation.data : {}
  const raw = observation.status ?? data.status ?? data.outcome
  let status = 'unknown'
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase()
    if (['success', 'succeeded', 'ok', 'completed'].includes(value)) status = 'success'
    else if (['failure', 'failed', 'error'].includes(value)) status = 'failure'
    else if (['cancelled', 'canceled', 'aborted'].includes(value)) status = 'cancelled'
    else if (['rejected', 'policy-rejected', 'policyrejected', 'denied', 'blocked'].includes(value)) status = 'rejected'
    else if (['timeout', 'timed-out', 'timedout'].includes(value)) status = 'timeout'
  }
  // 宿主明确 isError 时才覆盖「成功」的归一化结果。
  if (data.isError === true && status !== 'failure' && status !== 'cancelled' && status !== 'rejected' && status !== 'timeout') {
    status = 'failure'
  }
  return status
}

function readToolName(observation, data) {
  const candidates = [observation.toolName, data.toolName, typeof data.tool === 'string' ? data.tool : data.tool?.name]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return null
}

function applyToolResult(state, observation, time) {
  const data = isPlainObject(observation.data) ? observation.data : {}
  const toolName = readToolName(observation, data)
  if (toolName === null) return
  const status = toolStatusOf(observation)

  if (REPEATED_READ_SET.has(toolName)) {
    state.collect.reads[toolName] = (state.collect.reads[toolName] ?? 0) + 1
    state.collect.totalReads += 1
    if (toolName === 'dispatch_collect') {
      const explicit = data.timeout !== undefined ? data.timeout
        : data.timedOut !== undefined ? data.timedOut : undefined
      let timeout = null
      if (explicit === true || status === 'timeout') timeout = true
      else if (explicit === false) timeout = false
      else if (['success', 'cancelled', 'rejected'].includes(status)) timeout = false
      // status === 'failure' 且无显式 timeout 标记：无法判断超时，只记结果，不伪造 streak。
      if (timeout === true) state.collect.timeoutStreak += 1
      else if (timeout === false) state.collect.timeoutStreak = 0
    }
    return
  }

  if (status !== 'failure' && status !== 'success') return
  const rawArgs = data.arguments !== undefined ? data.arguments
    : data.args !== undefined ? data.args
      : data.input !== undefined ? data.input : data.parameters
  const normalizedArgs = canonicalize(rawArgs)
  const invocationKey = JSON.stringify([toolName, normalizedArgs])
  if (status === 'success') {
    // 同一工具身份 + 同一归一化参数的真实成功清掉该调用的连续失败证据；无关调用不清零。
    for (const [key, entry] of state.failures) {
      if (entry.invocationKey === invocationKey) state.failures.delete(key)
    }
    return
  }
  const rawError = data.error ?? data.errorText ?? data.errorMessage ?? data.failure ?? data.result?.error ?? data.output
  const normalizedError = normalizeVolatile(textOf(rawError)).trim()
  const suppliedFingerprint = nonEmptyString(data.fingerprint) ?? nonEmptyString(observation.fingerprint)
  const fingerprint = suppliedFingerprint ?? JSON.stringify([toolName, normalizedArgs, normalizedError])
  const existing = state.failures.get(fingerprint)
  if (existing) {
    existing.consecutive += 1
    existing.lastTime = time
  } else {
    state.failures.set(fingerprint, {
      fingerprint,
      invocationKey,
      tool: toolName,
      arguments: normalizedArgs,
      error: normalizedError,
      consecutive: 1,
      firstTime: time,
      lastTime: time,
    })
  }
}

// ---------------------------------------------------------------------------
// progress：只认显式证据
// ---------------------------------------------------------------------------

function readProgressEvidence(observation, time) {
  const isProgressType = observation.type === 'progress' || observation.type === 'artifact'
  let payload = observation.progress
  if (payload === undefined || payload === null || payload === false) {
    if (!isProgressType) return null
    payload = {}
  }
  let basis = null
  let artifact = observation.type === 'artifact'
  let at = time
  let firstArtifactAt = null
  let firstArtifactBasis = null
  if (typeof payload === 'string') {
    basis = nonEmptyString(payload)
  } else if (isPlainObject(payload)) {
    basis = nonEmptyString(payload.basis) ?? nonEmptyString(payload.evidence) ?? nonEmptyString(payload.label)
      ?? nonEmptyString(payload.reason) ?? nonEmptyString(payload.kind)
    const kind = typeof payload.kind === 'string' ? payload.kind.trim().toLowerCase() : ''
    if (payload.artifact === true || payload.isArtifact === true || ['artifact', 'deliverable', 'product', '产物', '交付物'].includes(kind)) {
      artifact = true
    }
    const explicitAt = finiteTime(payload.at) ?? finiteTime(payload.time)
    if (explicitAt !== null) at = explicitAt
    const explicitFirst = finiteTime(payload.firstArtifactAt)
    if (explicitFirst !== null) {
      artifact = true
      firstArtifactAt = explicitFirst
      firstArtifactBasis = nonEmptyString(payload.firstArtifactBasis) ?? basis
    }
  } else {
    return null
  }
  if (basis === null) {
    if (!isProgressType) return null
    basis = artifact ? 'artifact' : 'progress'
  }
  if (at === null) return null
  if (artifact && firstArtifactAt === null) firstArtifactAt = at
  if (artifact && firstArtifactBasis === null) firstArtifactBasis = basis
  return { basis, artifact, at, firstArtifactAt, firstArtifactBasis }
}

function applyProgress(state, evidence) {
  if (evidence.firstArtifactAt !== null) {
    if (state.progress.firstArtifactAt === null || evidence.firstArtifactAt < state.progress.firstArtifactAt) {
      state.progress.firstArtifactAt = evidence.firstArtifactAt
      state.progress.firstArtifactBasis = evidence.firstArtifactBasis
    }
  }
  if (state.progress.lastProgressAt === null || evidence.at >= state.progress.lastProgressAt) {
    state.progress.lastProgressAt = evidence.at
    state.progress.lastProgressBasis = evidence.basis
  }
}

// ---------------------------------------------------------------------------
// 阈值：只记录 reached / exceeded / audit，unknown 轴不评估
// ---------------------------------------------------------------------------

function evaluateThresholds(state, config, now) {
  const records = state.thresholds
  const consider = (axis, value, limit) => {
    if (limit === null || value === null) return
    const ratio = value / limit
    for (const threshold of config.thresholds) {
      if (ratio < threshold) continue
      if (records.reached.some(entry => entry.axis === axis && entry.threshold === threshold)) continue
      const entry = { axis, threshold, ratio, value, limit, time: now }
      records.reached.push(entry)
      records.audit.push({ kind: 'reached', ...entry })
    }
    if (ratio >= 1 && !records.exceeded.some(entry => entry.axis === axis)) {
      const entry = { axis, ratio, value, limit, time: now }
      records.exceeded.push(entry)
      records.audit.push({ kind: 'exceeded', ...entry })
    }
  }

  consider('effectiveSteps', state.effectiveSteps, config.limits.effectiveSteps)
  if (state.firstWorkTime !== null && now !== null) {
    consider('wallElapsedMs', Math.max(0, now - state.firstWorkTime), config.limits.wallElapsedMs)
  }
  for (const bucket of TOKEN_BUCKETS) {
    const limit = config.limits.tokens[bucket]
    if (limit === null) continue
    const counter = state.usage[bucket]
    if (!bucketKnown(counter)) continue
    consider(`tokens.${bucket}`, counter.knownSum, limit)
  }
}

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

function snapshotUsage(counters) {
  const out = {}
  for (const key of [...TOKEN_BUCKETS, 'totalTokens']) {
    const counter = counters[key]
    const known = bucketKnown(counter)
    out[key] = { status: known ? 'known' : 'unknown', value: known ? counter.knownSum : null, observedSubtotal: counter.knownSum }
  }
  return out
}

function snapshotAttribution(state) {
  const out = {}
  for (const phase of PHASES) {
    const source = state.attribution[phase]
    out[phase] = {
      effectiveSteps: source.effectiveSteps,
      attempts: source.attempts,
      usage: snapshotUsage(source.usage),
    }
  }
  let ratio = null
  const implementation = state.attribution.implementation
  const verification = state.attribution.verification
  const complete = phase => TOKEN_BUCKETS.every(bucket => bucketKnown(phase.usage[bucket]))
  if (complete(implementation) && complete(verification)) {
    const implementationTotal = TOKEN_BUCKETS.reduce((sum, bucket) => sum + implementation.usage[bucket].knownSum, 0)
    const verificationTotal = TOKEN_BUCKETS.reduce((sum, bucket) => sum + verification.usage[bucket].knownSum, 0)
    if (implementationTotal > 0) ratio = verificationTotal / implementationTotal
  }
  out.verificationToImplementationRatio = ratio
  return out
}

function snapshotState(state, config, now) {
  const agents = [...state.agents.values()]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map(agent => ({
      id: agent.id,
      active: agent.active,
      activeMs: agentActiveMs(agent, now),
    }))
  const rootAgent = state.kind === 'tree' ? state.agents.get(state.id) : undefined
  const rootActiveMs = rootAgent ? agentActiveMs(rootAgent, now) : null
  let agentActiveSum = null
  if (agents.length > 0 && agents.every(agent => agent.activeMs !== null)) {
    agentActiveSum = agents.reduce((sum, agent) => sum + agent.activeMs, 0)
  }
  const wallElapsedMs = state.firstWorkTime !== null && now !== null ? Math.max(0, now - state.firstWorkTime) : null
  const snapshot = {
    scope: { kind: state.kind, id: state.id },
    epoch: state.epoch,
    coverage: 'observed-only',
    wallElapsedMs,
    rootActiveMs,
    agentActiveSum,
    agents,
    effectiveSteps: state.effectiveSteps,
    attempts: state.attempts,
    usage: snapshotUsage(state.usage),
    delegations: { ...state.delegations },
    failures: [...state.failures.values()].map(entry => ({
      fingerprint: entry.fingerprint,
      tool: entry.tool,
      arguments: entry.arguments,
      error: entry.error,
      consecutive: entry.consecutive,
      firstTime: entry.firstTime,
      lastTime: entry.lastTime,
    })),
    collect: {
      timeoutStreak: state.collect.timeoutStreak,
      reads: { ...state.collect.reads },
      totalReads: state.collect.totalReads,
    },
    attribution: snapshotAttribution(state),
    progress: {
      status: state.progress.lastProgressAt !== null || state.progress.firstArtifactAt !== null ? 'known' : 'unknown',
      firstArtifactAt: state.progress.firstArtifactAt,
      firstArtifactBasis: state.progress.firstArtifactBasis,
      lastProgressAt: state.progress.lastProgressAt,
      lastProgressBasis: state.progress.lastProgressBasis,
    },
    thresholds: {
      reached: state.thresholds.reached.map(entry => ({ ...entry })),
      exceeded: state.thresholds.exceeded.map(entry => ({ ...entry })),
      audit: state.thresholds.audit.map(entry => ({ ...entry })),
    },
    interventions: state.interventions.map(entry => ({ ...entry })),
    limits: {
      wallElapsedMs: config.limits.wallElapsedMs,
      effectiveSteps: config.limits.effectiveSteps,
      tokens: { ...config.limits.tokens },
    },
  }
  if (state.kind === 'tree') snapshot.requirementId = null // 调用方按当前绑定补齐
  return snapshot
}

// ---------------------------------------------------------------------------
// book
// ---------------------------------------------------------------------------

/**
 * 创建纯内存预算账本。
 * @param config - `resolveBudgetConfig` 的输出（也可传原始 `budget` 段，内部再解析一次）。
 */
export function createBudgetBook(config = {}) {
  const resolved = resolveBudgetConfig(config === undefined ? {} : config)
  const trees = new Map()
  const requirements = new Map()
  const bindings = new Map()

  function applyUsageContribution(state, contribution, phase) {
    for (const key of [...TOKEN_BUCKETS, 'totalTokens']) {
      const item = contribution[key]
      const counter = state.usage[key]
      if (item.known) addKnown(counter, item.value)
      else addUnknown(counter)
    }
    const phaseUsage = state.attribution[phase].usage
    for (const key of [...TOKEN_BUCKETS, 'totalTokens']) {
      const item = contribution[key]
      const counter = phaseUsage[key]
      if (item.known) addKnown(counter, item.value)
      else addUnknown(counter)
    }
  }

  function upgradeUsageContribution(state, record, observation) {
    const fresh = readUsageContribution(observation)
    let changed = false
    for (const key of [...TOKEN_BUCKETS, 'totalTokens']) {
      if (record.usage[key].known) continue
      if (!fresh[key].known) continue
      record.usage[key] = { known: true, value: fresh[key].value }
      upgradeKnown(state.usage[key], fresh[key].value)
      upgradeKnown(state.attribution[record.phase].usage[key], fresh[key].value)
      changed = true
    }
    return changed
  }

  function applyToState(state, observation, kind, identity, time) {
    if (identity !== null) {
      const record = state.seen.get(identity)
      if (record !== undefined) {
        // 精确重放或更完整重放：不重复计步/计次；只补之前 unknown 的桶。
        if (record.epoch !== state.epoch) return
        if (record.type !== kind) return
        if (kind === 'assistant/message' || kind === 'assistant/attempt') {
          if (upgradeUsageContribution(state, record, observation)) evaluateThresholds(state, resolved, time)
        }
        return
      }
    }
    // reset 之后才到达、但发生于旧 epoch 的迟到事件不计入新 epoch。
    if (state.epochStartedAt !== null && time !== null && time < state.epochStartedAt) return

    const record = { type: kind, epoch: state.epoch, time }
    if (identity !== null) state.seen.set(identity, record)
    state.appliedCount += 1
    if (time !== null && (state.lastEventTime === null || time > state.lastEventTime)) state.lastEventTime = time

    const markWork = () => {
      if (time !== null && (state.firstWorkTime === null || time < state.firstWorkTime)) state.firstWorkTime = time
    }

    switch (kind) {
      case 'assistant/message':
      case 'assistant/attempt': {
        const phase = normalizePhase(observation.phase)
        record.phase = phase
        if (kind === 'assistant/message') {
          state.effectiveSteps += 1
          state.attribution[phase].effectiveSteps += 1
        } else {
          state.attempts += 1
          state.attribution[phase].attempts += 1
        }
        const contribution = readUsageContribution(observation)
        record.usage = contribution
        applyUsageContribution(state, contribution, phase)
        markWork()
        markActivity(state, agentKeyFor(observation, state.id))
        break
      }
      case 'tool/result': {
        markWork()
        markActivity(state, agentKeyFor(observation, state.id))
        applyToolResult(state, observation, time)
        break
      }
      case 'turn/start': {
        markWork()
        openAgentSource(state, agentKeyFor(observation, state.id), 'turn', time)
        break
      }
      case 'turn/end': {
        markWork()
        closeAgentSource(state, agentKeyFor(observation, state.id), 'turn', time)
        break
      }
      case 'agent/status': {
        const active = readAgentBoundary(observation)
        if (active === 'disposed') forceCloseAgent(state, agentKeyFor(observation, state.id), time)
        else if (active !== null) {
          const key = agentKeyFor(observation, state.id)
          if (active) openAgentSource(state, key, 'status', time)
          else closeAgentSource(state, key, 'status', time)
        } else touchAgent(state, agentKeyFor(observation, state.id))
        break
      }
      case 'delegation-start': {
        state.delegations.started += 1
        markWork()
        break
      }
      case 'delegation-terminal': {
        const delegation = isPlainObject(observation.delegation) ? observation.delegation : {}
        const raw = delegation.outcome ?? delegation.result ?? delegation.stopReason ?? delegation.status
          ?? delegation.reason ?? delegation.state ?? observation.status
        const outcome = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
        if (outcome === 'completed') state.delegations.completed += 1
        else if (outcome === 'aborted') state.delegations.aborted += 1
        else state.delegations.errored += 1
        markWork()
        break
      }
      case 'progress': {
        const evidence = readProgressEvidence(observation, time)
        if (evidence !== null) applyProgress(state, evidence)
        break
      }
      default:
        break
    }

    // 任意事件携带显式 progress 证据时一并记录（progress 类型已在上面处理过）。
    if (kind !== 'progress') {
      const evidence = readProgressEvidence(observation, time)
      if (evidence !== null) applyProgress(state, evidence)
    }

    evaluateThresholds(state, resolved, time)
  }

  function apply(observation) {
    if (!isPlainObject(observation)) return false
    const rootId = nonEmptyString(observation.rootId)
    if (rootId === null) return false
    const kind = classifyObservation(observation)
    if (kind === null) return false
    const identity = eventIdentity(observation)
    const time = finiteTime(observation.time)

    let tree = trees.get(rootId)
    if (!tree) {
      tree = createState('tree', rootId)
      trees.set(rootId, tree)
    }
    applyToState(tree, observation, kind, identity, time)

    const requirementId = bindings.get(rootId)
    if (requirementId !== undefined) {
      let requirement = requirements.get(requirementId)
      if (!requirement) {
        requirement = createState('requirement', requirementId)
        requirements.set(requirementId, requirement)
      }
      applyToState(requirement, observation, kind, identity, time)
    }
    return true
  }

  function snapshot(rootId, now) {
    if (typeof rootId !== 'string') return null
    const state = trees.get(rootId)
    if (!state || state.appliedCount === 0) return null
    const at = finiteTime(now)
    evaluateThresholds(state, resolved, at)
    const snap = snapshotState(state, resolved, at)
    snap.requirementId = bindings.get(rootId) ?? null
    return snap
  }

  function snapshotRequirement(requirementId, now) {
    if (typeof requirementId !== 'string') return null
    const state = requirements.get(requirementId)
    if (!state || state.appliedCount === 0) return null
    const at = finiteTime(now)
    evaluateThresholds(state, resolved, at)
    return snapshotState(state, resolved, at)
  }

  function reset(rootId, options = {}) {
    if (typeof rootId !== 'string') return null
    const state = trees.get(rootId)
    if (!state || state.appliedCount === 0) return null
    const reason = nonEmptyString(options?.reason)
    if (reason === null) {
      throw new Error('dispatch-protocol: budget reset requires a non-empty reason')
    }
    const now = finiteTime(options?.now)
    const fromEpoch = state.epoch
    const toEpoch = fromEpoch + 1
    state.epoch = toEpoch
    state.epochStartedAt = now
    state.appliedCount = 0
    state.lastEventTime = now
    state.firstWorkTime = null
    state.effectiveSteps = 0
    state.attempts = 0
    state.usage = newUsageSnapshotCounters()
    state.attribution = newAttribution()
    state.delegations = { started: 0, completed: 0, errored: 0, aborted: 0 }
    state.failures = new Map()
    state.collect = newCollect()
    state.progress = newProgress()
    state.thresholds = newThresholds()
    state.agents = new Map()
    state.interventions.push({ kind: 'reset', time: now, reason, fromEpoch, toEpoch })
    // 既有已见身份保留：旧 epoch 事件的重放不会污染新 epoch。
    evaluateThresholds(state, resolved, now)
    const snap = snapshotState(state, resolved, now)
    snap.requirementId = bindings.get(rootId) ?? null
    return snap
  }

  function bindRequirement(rootId, requirementId) {
    const root = nonEmptyString(rootId)
    if (root === null) {
      throw new Error('dispatch-protocol: budget requirement binding requires a non-empty rootId')
    }
    const requirement = nonEmptyString(requirementId)
    if (requirement === null) {
      throw new Error('dispatch-protocol: budget requirement id must be a non-empty string')
    }
    if (root !== rootId) {
      // root id 由宿主给出，不做裁剪；仅拒绝纯空白。
      throw new Error('dispatch-protocol: budget requirement binding rootId must not have surrounding whitespace')
    }
    let tree = trees.get(root)
    if (!tree) {
      tree = createState('tree', root)
      trees.set(root, tree)
    }
    const previous = bindings.get(root) ?? null
    if (previous !== requirement) {
      bindings.set(root, requirement)
      if (!requirements.has(requirement)) {
        requirements.set(requirement, createState('requirement', requirement))
      }
      tree.interventions.push({
        kind: previous === null ? 'bind' : 'rebind',
        time: tree.lastEventTime,
        requirementId: requirement,
        previousRequirementId: previous,
      })
    }
    return requirement
  }

  function dispose(rootId) {
    if (rootId === undefined || rootId === null) {
      trees.clear()
      requirements.clear()
      bindings.clear()
      return
    }
    if (typeof rootId !== 'string') return
    trees.delete(rootId)
    bindings.delete(rootId)
  }

  return {
    apply,
    snapshot,
    reset,
    bindRequirement,
    snapshotRequirement,
    dispose,
  }
}
