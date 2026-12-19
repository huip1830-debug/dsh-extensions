// 多代理预算治理阶段 1 · 宿主适配离线回归（契约 dispatch/2026-12-19-multi-agent-budget-phase1.md）。
//
// 独立 node:test 文件：只验证 config 的 budget 段、lib/budget-runtime.mjs 纯映射与
// plugin.mjs 的薄注册（observe 默认、无对外动作、fail-open、卸载清理）。
// 纯账本归约的细粒度口径由 test-budget-ledger.mjs 覆盖，这里不重复也不改它。
// 运行：node plugins/dispatch-protocol/test-budget-runtime.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from './plugin.mjs'
import { AUTO_TEXT, DEFAULT_RULES, resolveConfig } from './lib/config.mjs'
import {
  BUDGET_COMMAND_NAME, BUDGET_DIAGNOSTICS_FILENAME,
  collectStatusEvidence, formatBudgetSnapshot, mapHostUsage, normalizeDelegationOutcome,
  normalizeToolResult, parseBudgetCommand, parseToolCallData, sessionEventToObservation,
  toolCallCacheKey,
} from './lib/budget-runtime.mjs'

const DIAG_PATH = join(tmpdir(), BUDGET_DIAGNOSTICS_FILENAME)

/** 只关掉既有机制，隔离预算观察面；不触碰 budget 段（默认 enabled:true）。 */
const QUIET = {
  log: false,
  checkpoint: { enabled: false },
  observation: { enabled: false },
  writePolicy: { enabled: false },
  waveWait: { enabled: false },
  executor: { enabled: false },
  readonlySandbox: { enabled: false },
}

function removeDiagnostics() {
  rmSync(DIAG_PATH, { recursive: true, force: true })
}

function readDiagnostics() {
  if (!existsSync(DIAG_PATH)) return []
  return readFileSync(DIAG_PATH, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function makeHarness(options = {}) {
  const sections = []
  const guards = []
  const included = []
  const commands = []
  const warnings = []
  const messages = []
  const effects = []
  const childEffects = []
  const allListenerDisposers = []
  const emitter = new Map()
  const agents = new Map()
  const rootMap = new Map()
  let rootOfCalls = 0

  const services = { ...(options.services ?? {}) }
  if (!('subagents' in services)) {
    if (options.subagents === null) {
      // 宿主缺可选 subagents 服务。
    } else if (options.subagents !== undefined) {
      services.subagents = options.subagents
    } else {
      services.subagents = {
        rootOf(agent) {
          rootOfCalls += 1
          if (typeof options.rootOf === 'function') return options.rootOf(agent, rootMap)
          return rootMap.get(agent) ?? agent
        },
      }
    }
  }

  const agentsService = options.noAgents === true
    ? undefined
    : options.agentsWithoutGet === true
      ? { list: () => [...agents.values()] }
      : { get: id => agents.get(id), list: () => [...agents.values()] }

  const ctx = {
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    tools: {
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
      include(registry) {
        included.push(registry)
        return () => {}
      },
    },
    get(service) {
      return services[service]
    },
    logger: {
      warn(...args) {
        warnings.push(args.join(' '))
      },
    },
    effect(run) {
      const result = run()
      if (typeof result === 'function') effects.push(result)
      return result
    },
  }
  if (options.noOn !== true) {
    ctx.on = (name, listener) => {
      const record = { name, listener, active: true, disposed: false }
      const list = emitter.get(name) ?? []
      list.push(record)
      emitter.set(name, list)
      let removed = false
      const dispose = () => {
        if (removed) return
        removed = true
        record.active = false
        record.disposed = true
      }
      allListenerDisposers.push(dispose)
      return dispose
    }
  }
  if (agentsService !== undefined) ctx.agents = agentsService
  if (options.inject !== false) {
    ctx.inject = (_serviceNames, callback) => {
      if (options.injectCallsBack === false) return undefined
      return callback({
        commands: {
          register(definition) {
            commands.push(definition)
            let removed = false
            return () => {
              if (removed) return
              removed = true
              const index = commands.indexOf(definition)
              if (index >= 0) commands.splice(index, 1)
            }
          },
        },
        effect(run) {
          const result = run()
          if (typeof result === 'function') childEffects.push(result)
          return result
        },
      })
    }
  }

  const makeAgent = ({ id, sessionId = id, origin = 'root', parentSession, root }) => {
    const agent = {
      id,
      session: {
        id: sessionId,
        header: {
          origin,
          parentSession,
          delegationDepth: origin === 'subagent' ? 1 : 0,
          cwd: options.cwd,
        },
        snapshotEvents: () => [],
      },
      ctx: {
        on() { return () => {} },
        effect(run) { return run() },
        tools: { restrict() { return () => {} } },
      },
    }
    const record = via => (message) => { messages.push({ agent: id, via, message }) }
    agent.steer = record('steer')
    agent.inject = record('inject')
    agent.followup = record('followup')
    agent.cancel = record('cancel')
    agents.set(sessionId, agent)
    if (root !== undefined) rootMap.set(agent, root)
    return agent
  }

  const emit = (name, ...args) => {
    for (const record of [...(emitter.get(name) ?? [])]) {
      if (record.active) record.listener(...args)
    }
  }

  const h = {
    ctx,
    sections,
    guards,
    included,
    commands,
    warnings,
    messages,
    agents,
    rootMap,
    get rootOfCalls() { return rootOfCalls },
    emit,
    addRoot(id, { sessionId = id } = {}) {
      const agent = makeAgent({ id, sessionId, origin: 'root' })
      rootMap.set(agent, agent)
      return agent
    },
    addChild(id, { sessionId = id, parentSession, root } = {}) {
      return makeAgent({ id, sessionId, origin: 'subagent', parentSession, root })
    },
    created(agent) { emit('agent/created', { agent }) },
    disposed(agent, extra = {}) { emit('agent/disposed', { agent, ...extra }) },
    status(agent, status, extra = {}) { emit('agent/status', { agent, status, ...extra }) },
    start(info) { emit('subagent/start', info) },
    end(info) { emit('subagent/end', info) },
    sessionEvent(target, event) {
      const session = typeof target === 'string'
        ? (agents.get(target)?.session ?? { id: target })
        : (target?.session ?? target)
      emit('session/event', session, event)
    },
    listenerCount(name) {
      return (emitter.get(name) ?? []).filter(record => record.active).length
    },
    listenerRecords(name) {
      return emitter.get(name) ?? []
    },
    runBudget(rawInput, agent) {
      const definition = commands.find(candidate => candidate.name === BUDGET_COMMAND_NAME)
      assert.ok(definition, '/dispatch-budget must be registered')
      return definition.handler({ agent, rawInput })
    },
    budgetJson(agent) {
      const result = h.runBudget('json', agent)
      assert.equal(result.kind, 'success', `json query failed: ${result.text}`)
      return JSON.parse(result.text)
    },
    disposeEffects() {
      for (const dispose of effects.splice(0).reverse()) {
        try { dispose() } catch { /* host teardown tolerates individual failures */ }
      }
      for (const dispose of childEffects.splice(0).reverse()) {
        try { dispose() } catch { /* host teardown tolerates individual failures */ }
      }
    },
    disposeListeners() {
      for (const dispose of allListenerDisposers.splice(0)) {
        try { dispose() } catch { /* best effort */ }
      }
    },
    unload() {
      h.disposeEffects()
      h.disposeListeners()
    },
  }
  return h
}

function assertUnknownUsage(snapshot) {
  for (const key of ['input', 'cacheRead', 'cacheWrite', 'output', 'totalTokens']) {
    assert.equal(snapshot.usage[key].status, 'unknown', `${key} must be unknown`)
    assert.equal(snapshot.usage[key].value, null, `${key} value must be null when unknown`)
  }
}

let clock = Date.now() - 100_000
function tick(step = 10) {
  clock += step
  return clock
}

function messageEvent(seq, time, { usage, phase, progress } = {}) {
  const data = { turn: 1, step: 1, message: { role: 'assistant', content: [] } }
  if (usage !== undefined) data.usage = usage
  if (phase !== undefined) data.phase = phase
  if (progress !== undefined) data.progress = progress
  return { type: 'assistant/message', seq, time, data }
}

// ---------------------------------------------------------------------------
// 1. 配置集成（冻结默认 / 加载期可读错误 / 不改旧文本）
// ---------------------------------------------------------------------------

test('config: resolveConfig returns the frozen budget section and leaves old defaults byte-identical', () => {
  const base = resolveConfig({})
  assert.deepEqual(base.budget, {
    enabled: true,
    mode: 'observe',
    limits: {
      wallElapsedMs: 3600000,
      effectiveSteps: 300,
      tokens: { input: null, cacheRead: null, cacheWrite: null, output: null },
    },
    thresholds: [0.5, 0.8, 1],
    diagnostics: false,
  })
  assert.ok(Object.isFrozen(base.budget), 'budget section is frozen')
  assert.ok(Object.isFrozen(base.budget.limits.tokens), 'token limits are frozen')
  assert.ok(Object.isFrozen(base.budget.thresholds), 'thresholds are frozen')
  assert.deepEqual(base.rules, DEFAULT_RULES)
  assert.ok(base.text.includes(DEFAULT_RULES[0]))
  assert.ok(AUTO_TEXT.length > 0)

  const custom = resolveConfig({
    budget: {
      enabled: false,
      diagnostics: true,
      limits: { wallElapsedMs: null, effectiveSteps: 12, tokens: { output: 34 } },
      thresholds: [0.1, 0.2, 0.3],
    },
  })
  assert.equal(custom.budget.enabled, false)
  assert.equal(custom.budget.diagnostics, true)
  assert.deepEqual(custom.budget.limits, { wallElapsedMs: null, effectiveSteps: 12, tokens: { input: null, cacheRead: null, cacheWrite: null, output: 34 } })
  assert.deepEqual(custom.budget.thresholds, [0.1, 0.2, 0.3])
  assert.equal(custom.text, resolveConfig({ budget: { enabled: false } }).text, 'budget never changes the rules text')
  assert.equal(resolveConfig({}).text, base.text)

  assert.throws(() => resolveConfig({ budget: { mode: 'remind' } }), /阶段 1 未实现.*observe/)
  assert.throws(() => resolveConfig({ budget: { mode: 'enforce' } }), /阶段 1 未实现.*observe/)
  assert.throws(() => resolveConfig({ budget: { mode: 'watch' } }), /observe/)
  assert.throws(() => resolveConfig({ budget: { enabled: 'yes' } }), /boolean/)
  assert.throws(() => resolveConfig({ budget: { diagnostics: 1 } }), /boolean/)
  assert.throws(() => resolveConfig({ budget: { breaker: { repeatThreshold: 2 } } }), /阶段 2/)
  assert.throws(() => resolveConfig({ budget: { thresholds: [0.5, 0.4, 1] } }), /strictly increasing/)
  assert.throws(() => resolveConfig({ budget: [] }), /budget must be an object/)

  const h = makeHarness()
  assert.throws(() => plugin.apply(h.ctx, { ...QUIET, budget: { mode: 'enforce' } }), /阶段 1 未实现.*observe/, 'invalid mode is a load-time error, not silent degradation')
  assert.equal(h.commands.some(command => command.name === BUDGET_COMMAND_NAME), false, 'failed config registers nothing')
})

// ---------------------------------------------------------------------------
// 2. 纯适配辅助：usage / tool 归一化 / 命令参数
// ---------------------------------------------------------------------------

test('runtime pure: host usage maps logical buckets; reasoning never folds into output', () => {
  assert.deepEqual(
    mapHostUsage({ inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 30, reasoningTokens: 40, totalTokens: 999 }),
    { input: 100, cacheRead: 20, cacheWrite: 5, output: 30, totalTokens: 999 },
  )
  assert.deepEqual(mapHostUsage({ inputTokens: 0, outputTokens: 0, reasoningTokens: 7 }), { input: 0, output: 0 }, 'explicit zero is kept; reasoning alone produces no bucket')
  assert.deepEqual(mapHostUsage({ reasoningTokens: 12 }), {})
  assert.equal(mapHostUsage(undefined), undefined)
  assert.equal(mapHostUsage(null), undefined)
  assert.equal(mapHostUsage('usage'), undefined)
  assert.deepEqual(mapHostUsage({ inputTokens: -1, cacheReadTokens: '5', cacheWriteTokens: NaN, outputTokens: Infinity, totalTokens: -2 }), {})
})

test('runtime pure: session mapping, delegation outcome, tool cache key and command parser', () => {
  const mapped = sessionEventToObservation(
    { type: 'assistant/message', seq: 2, time: 10, data: { usage: { inputTokens: 1, reasoningTokens: 9, totalTokens: 10 } } },
    { rootId: 'r', sessionId: 's' },
  )
  assert.deepEqual(mapped, { rootId: 'r', agentId: 'r', sessionId: 's', type: 'assistant/message', seq: 2, time: 10, usage: { input: 1, totalTokens: 10 } })
  assert.equal(sessionEventToObservation({ type: 'tool/call', seq: 1, time: 1, data: { callId: 'c', name: 'shell', arguments: '{}' } }, { rootId: 'r', sessionId: 's' }), null)
  assert.equal(sessionEventToObservation({ type: 'assistant/message', seq: 1, time: 1 }, { rootId: '   ', sessionId: 's' }), null)
  assert.equal(sessionEventToObservation({ type: 'tool/result', seq: 1, time: 1, data: { message: { toolCallId: 'c1', isError: true } } }, { rootId: 'r', sessionId: 's', toolCalls: new Map() }), null, 'unpaired tool/result is skipped, never guessed')

  assert.deepEqual(parseToolCallData({ callId: 'c1', name: 'shell', arguments: '{"command":"x"}' }), { callId: 'c1', toolName: 'shell', arguments: '{"command":"x"}' })
  assert.equal(parseToolCallData({ name: 'shell', arguments: '{}' }), null)
  assert.equal(toolCallCacheKey('s', 'c'), 's:c')
  assert.equal(toolCallCacheKey(' ', 'c'), null)

  assert.equal(normalizeDelegationOutcome('completed'), 'completed')
  assert.equal(normalizeDelegationOutcome('aborted'), 'aborted')
  for (const reason of ['error', 'max-tokens', 'refusal', 'whatever', undefined, null, '']) {
    assert.equal(normalizeDelegationOutcome(reason), 'errored', `${String(reason)} maps to errored, never aborted`)
  }

  assert.equal(collectStatusEvidence('dispatch_collect status: timeout。等待达到预算'), 'timeout')
  assert.equal(collectStatusEvidence('dispatch_collect status: settled。'), 'settled')
  assert.equal(collectStatusEvidence('some timeout happened'), null)

  const call = { toolName: 'shell', arguments: '{"command":"x"}' }
  assert.deepEqual(normalizeToolResult({ message: { isError: true, content: [{ type: 'text', text: 'boom' }] } }, call), {
    status: 'failure', payload: { toolName: 'shell', isError: true, arguments: '{"command":"x"}', error: 'boom' },
  })
  assert.equal(normalizeToolResult({ message: { isError: true, content: [{ type: 'text', text: 'AbortError: stopped' }] } }, call).status, 'cancelled')
  assert.equal(normalizeToolResult({ message: { isError: true, source: { kind: 'policy-rejected' }, content: [{ type: 'text', text: 'denied' }] } }, call).status, 'rejected')
  assert.equal(normalizeToolResult({ message: { isError: false, content: [] } }, call).status, 'success')

  assert.deepEqual(parseBudgetCommand(undefined), { action: 'text' })
  assert.deepEqual(parseBudgetCommand('   '), { action: 'text' })
  assert.deepEqual(parseBudgetCommand(' JSON '), { action: 'json' })
  assert.deepEqual(parseBudgetCommand('reset  用户觉得跑偏了 '), { action: 'reset', reason: '用户觉得跑偏了' })
  assert.deepEqual(parseBudgetCommand('BIND REQ-2026-01'), { action: 'bind', requirementId: 'REQ-2026-01' })
  assert.equal(parseBudgetCommand('reset   ').action, 'invalid')
  assert.equal(parseBudgetCommand('bind').action, 'invalid')
  assert.equal(parseBudgetCommand('nope').action, 'invalid')
  assert.equal(parseBudgetCommand({}).action, 'invalid')
})

// ---------------------------------------------------------------------------
// 3. 默认 observe：usage 映射、unknown、attempt、根/子归并、多 root 隔离
// ---------------------------------------------------------------------------

test('observe default: assistant usage buckets, unknown completion and attempt accounting via host events', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('handle-usage', { sessionId: 'sess-usage' })
  h.created(root)
  const t0 = Date.now() - 5000
  h.sessionEvent(root, { type: 'turn/start', seq: 1, time: t0 })
  h.sessionEvent(root, messageEvent(2, t0 + 100, {
    usage: { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 30, reasoningTokens: 40, totalTokens: 999 },
  }))
  let snap = h.budgetJson(root)
  assert.deepEqual(snap.scope, { kind: 'tree', id: 'sess-usage' }, 'rootId is the live root session id from rootOf, not the handle id')
  assert.equal(snap.epoch, 1)
  assert.equal(snap.coverage, 'observed-only')
  assert.equal(snap.requirementId, null)
  assert.equal(snap.effectiveSteps, 1)
  assert.equal(snap.attempts, 0)
  assert.deepEqual(snap.usage.input, { status: 'known', value: 100, observedSubtotal: 100 })
  assert.deepEqual(snap.usage.cacheRead, { status: 'known', value: 20, observedSubtotal: 20 })
  assert.deepEqual(snap.usage.cacheWrite, { status: 'known', value: 5, observedSubtotal: 5 })
  assert.deepEqual(snap.usage.output, { status: 'known', value: 30, observedSubtotal: 30 }, 'reasoningTokens 40 is not added to output')
  assert.deepEqual(snap.usage.totalTokens, { status: 'known', value: 999, observedSubtotal: 999 }, 'totalTokens is displayed verbatim, not replaced by bucket sum')

  // 第二条消息缺 cache 桶与 totalTokens，output 明确为 0。
  h.sessionEvent(root, messageEvent(3, t0 + 200, { usage: { inputTokens: 50, outputTokens: 0 } }))
  snap = h.budgetJson(root)
  assert.equal(snap.effectiveSteps, 2)
  assert.deepEqual(snap.usage.input, { status: 'known', value: 150, observedSubtotal: 150 })
  assert.deepEqual(snap.usage.output, { status: 'known', value: 30, observedSubtotal: 30 }, 'explicit zero stays known and adds nothing')
  assert.deepEqual(snap.usage.cacheRead, { status: 'unknown', value: null, observedSubtotal: 20 })
  assert.deepEqual(snap.usage.cacheWrite, { status: 'unknown', value: null, observedSubtotal: 5 })
  assert.deepEqual(snap.usage.totalTokens, { status: 'unknown', value: null, observedSubtotal: 999 })

  // 失败尝试无 usage：只增 attempts，不伪造 token=0；所有桶含之前 known 的都转 unknown。
  h.sessionEvent(root, { type: 'assistant/attempt', seq: 4, time: t0 + 300, data: { turn: 1, step: 2, error: 'rate limited' } })
  h.sessionEvent(root, { type: 'turn/end', seq: 5, time: t0 + 400 })
  snap = h.budgetJson(root)
  assert.equal(snap.effectiveSteps, 2)
  assert.equal(snap.attempts, 1)
  assertUnknownUsage(snap)
  assert.equal(snap.usage.input.observedSubtotal, 150)
  assert.equal(snap.usage.output.observedSubtotal, 30)
  assert.equal(snap.rootActiveMs, 400, 'turn boundaries bound root active time')
  assert.equal(snap.agentActiveSum, 400)
  assert.ok(snap.wallElapsedMs >= snap.rootActiveMs && snap.wallElapsedMs >= 5000)
  assert.equal(snap.agents.find(agent => agent.id === 'sess-usage').active, false)

  // 文本查询可读：unknown 不写成 0，且声明只读 observe。
  const text = h.runBudget(undefined, root)
  assert.equal(text.kind, 'success')
  assert.match(text.text, /mode=observe/)
  assert.ok(text.text.includes('sess-usage'))
  assert.ok(text.text.includes('observed-only'))
  assert.ok(text.text.includes('有效步 effectiveSteps: 2'))
  assert.ok(text.text.includes('尝试 attempts: 1'))
  assert.match(text.text, /input: unknown/)
  assert.ok(!text.text.includes('reasoningTokens'))
  assert.equal(h.messages.length, 0, 'queries never send model messages')
})

test('observe default: missing usage is unknown; attempt with explicit top-level usage maps tokens without an effective step', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('root-unknown')
  h.created(root)
  h.sessionEvent(root, { type: 'assistant/message', seq: 1, time: tick(), data: { message: { role: 'assistant', content: [] } } })
  let snap = h.budgetJson(root)
  assert.equal(snap.effectiveSteps, 1)
  assert.equal(snap.attempts, 0)
  assertUnknownUsage(snap)
  assert.equal(snap.usage.input.observedSubtotal, 0)
  assert.equal(snap.rootActiveMs, null, 'work without a status/turn boundary leaves the opening unknown')

  h.sessionEvent(root, {
    type: 'assistant/attempt', seq: 2, time: tick(),
    usage: { inputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, totalTokens: 6 },
  })
  snap = h.budgetJson(root)
  assert.equal(snap.effectiveSteps, 1, 'attempt is not an effective step')
  assert.equal(snap.attempts, 1)
  assert.deepEqual(snap.usage.input, { status: 'unknown', value: null, observedSubtotal: 4 })
  assert.deepEqual(snap.usage.cacheRead, { status: 'unknown', value: null, observedSubtotal: 0 })
  assert.deepEqual(snap.usage.output, { status: 'unknown', value: null, observedSubtotal: 2 })
  assert.deepEqual(snap.usage.totalTokens, { status: 'unknown', value: null, observedSubtotal: 6 })
})

test('observe default: children merge into their structural root; multiple roots stay isolated', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const rootA = h.addRoot('handle-A', { sessionId: 'session-A' })
  const rootB = h.addRoot('handle-B', { sessionId: 'session-B' })
  // 头里的 parentSession 指向 A，但宿主 rootOf(child) 说它属于 A：以 rootOf 为准。
  const childA = h.addChild('child-A', { sessionId: 'child-session-A', parentSession: 'session-A', root: rootA })
  h.created(rootA)
  h.created(rootB)
  h.created(childA)
  const t0 = Date.now() - 20_000
  h.sessionEvent(rootA, { type: 'turn/start', seq: 1, time: t0 })
  h.sessionEvent(childA, { type: 'turn/start', seq: 1, time: t0 + 100 })
  h.sessionEvent(childA, messageEvent(2, t0 + 200, {
    usage: { inputTokens: 10, cacheReadTokens: 1, cacheWriteTokens: 2, outputTokens: 3, totalTokens: 16 },
  }))
  h.sessionEvent(rootA, messageEvent(2, t0 + 300, {
    usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalTokens: 6 },
  }))
  h.sessionEvent(childA, { type: 'turn/end', seq: 3, time: t0 + 500 })
  h.sessionEvent(rootA, { type: 'turn/end', seq: 3, time: t0 + 900 })
  h.sessionEvent(rootB, messageEvent(1, t0 + 50, { usage: { inputTokens: 77, outputTokens: 1, totalTokens: 78 } }))

  let snapA = h.budgetJson(rootA)
  assert.equal(snapA.scope.id, 'session-A')
  assert.equal(snapA.effectiveSteps, 2, 'root + descendant messages land in one tree')
  assert.deepEqual(snapA.usage.input, { status: 'known', value: 15, observedSubtotal: 15 })
  assert.deepEqual(snapA.usage.cacheRead, { status: 'known', value: 1, observedSubtotal: 1 })
  assert.deepEqual(snapA.usage.output, { status: 'known', value: 4, observedSubtotal: 4 })
  assert.deepEqual(snapA.usage.totalTokens, { status: 'known', value: 22, observedSubtotal: 22 })
  assert.equal(snapA.rootActiveMs, 900, 'rootActiveMs only counts the root agent')
  const childEntry = snapA.agents.find(agent => agent.id === 'child-A')
  assert.deepEqual(childEntry, { id: 'child-A', active: false, activeMs: 400 })
  assert.equal(snapA.agentActiveSum, 1300, 'sum of agent active time may exceed wall/root and is not presented as wall')
  assert.equal(snapA.agents.find(agent => agent.id === 'session-A').activeMs, 900)

  let snapB = h.budgetJson(rootB)
  assert.equal(snapB.scope.id, 'session-B')
  assert.equal(snapB.effectiveSteps, 1)
  assert.deepEqual(snapB.usage.input, { status: 'known', value: 77, observedSubtotal: 77 })
  assert.deepEqual(snapB.usage.output, { status: 'known', value: 1, observedSubtotal: 1 })
  assert.equal(snapB.agents.some(agent => agent.id === 'child-A'), false)

  // childLie 的 header.parentSession 和 cwd 都像 A，但 rootOf(childLie) === rootB。
  const childLie = h.addChild('child-lie', { sessionId: 'child-session-lie', parentSession: 'session-A', root: rootB })
  h.created(childLie)
  h.sessionEvent(childLie, messageEvent(1, t0 + 600, { usage: { inputTokens: 9, outputTokens: 1, totalTokens: 10 } }))
  snapA = h.budgetJson(rootA)
  snapB = h.budgetJson(rootB)
  assert.equal(snapA.effectiveSteps, 2, 'header/cwd never move a child into A')
  assert.deepEqual(snapA.usage.input, { status: 'known', value: 15, observedSubtotal: 15 })
  assert.equal(snapB.effectiveSteps, 2)
  assert.deepEqual(snapB.usage.input, { status: 'known', value: 86, observedSubtotal: 86 })
  assert.deepEqual(snapB.usage.output, { status: 'known', value: 2, observedSubtotal: 2 })
  assert.ok(snapB.agents.some(agent => agent.id === 'child-lie'))
  assert.equal(snapB.agents.some(agent => agent.id === 'child-A'), false)
})

// ---------------------------------------------------------------------------
// 4. 生命周期：枚举 / created / status / disposed
// ---------------------------------------------------------------------------

test('lifecycle: registration/created never resolve roots; status and cached disposal drive explicit active boundaries', () => {
  const h = makeHarness()
  const existing = h.addRoot('existing-root')
  plugin.apply(h.ctx, QUIET)
  assert.equal(h.rootOfCalls, 0, 'registration never resolves existing live agents through rootOf')
  assert.equal(h.listenerCount('agent/created'), 1, 'budget subscribes no agent/created listener; only pre-existing visibility remains')
  assert.equal(h.listenerCount('agent/status'), 1)
  assert.equal(h.listenerCount('session/event'), 2, 'pre-existing visibility listener + budget session listener')
  h.status(existing, 'active', { time: 1_000_000 })
  assert.equal(h.rootOfCalls, 1, 'the real status event resolves rootOf lazily')
  h.status(existing, 'inactive', { time: 1_000_300 })
  assert.equal(h.rootOfCalls, 2, 'each real status boundary resolves through rootOf')
  let snap = h.budgetJson(existing)
  assert.deepEqual(snap.agents, [{ id: 'existing-root', active: false, activeMs: 300 }])
  assert.equal(snap.rootActiveMs, 300)

  const root = h.addRoot('dynamic-root')
  const callsBeforeCreate = h.rootOfCalls
  h.created(root)
  const child = h.addChild('dyn-child', { root })
  h.created(child)
  assert.equal(h.rootOfCalls, callsBeforeCreate, 'created neither resolves nor pre-caches roots through rootOf')
  h.status(root, 'active', { time: 1_000_000 })
  h.status(child, 'running', { time: 1_000_100 })
  h.status(root, 'inactive', { time: 1_000_200 })
  h.status(root, 'active', { time: 1_000_500 })
  h.status(root, 'mystery-state', { time: 1_000_600 })
  const callsBeforeDispose = h.rootOfCalls
  h.disposed(child, { time: 1_000_400 })
  h.disposed(root, { time: 1_000_900 })
  assert.equal(h.rootOfCalls, callsBeforeDispose, 'disposed with a cached root never calls rootOf again')
  snap = h.budgetJson(root)
  const rootEntry = snap.agents.find(agent => agent.id === 'dynamic-root')
  const childEntry = snap.agents.find(agent => agent.id === 'dyn-child')
  assert.deepEqual(rootEntry, { id: 'dynamic-root', active: false, activeMs: 600 }, '200 + 400 across two active intervals; disposed closes the second')
  assert.deepEqual(childEntry, { id: 'dyn-child', active: false, activeMs: 300 }, 'disposed closes the child explicitly')
  assert.equal(snap.rootActiveMs, 600)
  assert.equal(snap.agentActiveSum, 900)
  assert.equal(snap.effectiveSteps, 0)
  assert.equal(h.warnings.length, 0)
})

test('lifecycle: created and uncached disposal skip rootOf; real status still opens and closes the tree', () => {
  const h = makeHarness()
  const root = h.addRoot('uncached-root')
  plugin.apply(h.ctx, QUIET)
  assert.equal(h.rootOfCalls, 0, 'existing agents are not enumerated at registration')
  h.created(root)
  assert.equal(h.rootOfCalls, 0, 'agent/created does not resolve the root')
  h.disposed(root, { time: 2_000_000 })
  assert.equal(h.rootOfCalls, 0, 'agent/disposed without a cached root is skipped and never calls rootOf')
  assert.equal(h.warnings.length, 0)
  h.status(root, 'active', { time: 1_000_000 })
  h.status(root, 'inactive', { time: 1_000_300 })
  assert.equal(h.rootOfCalls, 2, 'only the two real status events resolve the root')
  const snap = h.budgetJson(root)
  assert.deepEqual(snap.agents, [{ id: 'uncached-root', active: false, activeMs: 300 }],
    'the skipped created/disposed events invent no boundary, while real status work is recorded')
  assert.equal(snap.rootActiveMs, 300)
  assert.equal(snap.effectiveSteps, 0)
})

test('lifecycle: real session events resolve lazily, cache the root and merge child work into the tree', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('handle-root', { sessionId: 'root-session' })
  const child = h.addChild('handle-child', { sessionId: 'child-session', parentSession: 'root-session', root })
  h.created(root)
  h.created(child)
  assert.equal(h.rootOfCalls, 0, 'created is not a root-resolution point for budget')
  const t0 = Date.now() - 20_000
  h.sessionEvent(root, { type: 'turn/start', seq: 1, time: t0 })
  assert.equal(h.rootOfCalls, 1, 'the real session/event resolves rootOf lazily without agent/created')
  h.sessionEvent(child, { type: 'turn/start', seq: 1, time: t0 + 100 })
  h.sessionEvent(child, messageEvent(2, t0 + 200, {
    usage: { inputTokens: 10, cacheReadTokens: 1, cacheWriteTokens: 2, outputTokens: 3, totalTokens: 16 },
  }))
  h.sessionEvent(root, messageEvent(2, t0 + 300, {
    usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalTokens: 6 },
  }))
  assert.equal(h.rootOfCalls, 4, 'each real session event on root or child resolves through rootOf')
  const callsBeforeDispose = h.rootOfCalls
  h.disposed(child, { time: t0 + 500 })
  assert.equal(h.rootOfCalls, callsBeforeDispose, 'session events cached the child root, so disposal closes it without rootOf')
  h.sessionEvent(root, { type: 'turn/end', seq: 3, time: t0 + 900 })
  assert.equal(h.rootOfCalls, callsBeforeDispose + 1, 'the root turn/end is still resolved and observed')
  const snap = h.budgetJson(root)
  assert.equal(snap.scope.id, 'root-session')
  assert.equal(snap.effectiveSteps, 2, 'root and child messages land in one tree without any created resolution')
  assert.deepEqual(snap.usage.input, { status: 'known', value: 15, observedSubtotal: 15 })
  assert.deepEqual(snap.usage.output, { status: 'known', value: 4, observedSubtotal: 4 })
  assert.equal(snap.rootActiveMs, 900)
  assert.equal(snap.agentActiveSum, 1300)
  const rootEntry = snap.agents.find(agent => agent.id === 'root-session')
  assert.deepEqual(rootEntry, { id: 'root-session', active: false, activeMs: 900 })
  const childEntry = snap.agents.find(agent => agent.id === 'handle-child')
  assert.deepEqual(childEntry, { id: 'handle-child', active: false, activeMs: 400 },
    'the disposed boundary closes the interval opened by real session events')
  assert.equal(h.warnings.length, 0)
})

test('lifecycle: real host sequence status running -> turn/start -> turn/end -> idle is one union interval; disposed force-closes both sources', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('root-union')
  const forced = h.addRoot('root-force')
  h.created(root)
  h.created(forced)
  const t0 = Date.now() - 10_000
  const t1 = t0 + 1_000
  const t2 = t0 + 3_000
  const t3 = t0 + 6_000

  h.status(root, 'running', { time: t0 })
  h.sessionEvent(root, { type: 'turn/start', seq: 1, time: t1 })
  let snap = h.budgetJson(root)
  assert.equal(snap.agents.find(agent => agent.id === 'root-union').active, true)
  h.sessionEvent(root, { type: 'turn/end', seq: 2, time: t2 })
  snap = h.budgetJson(root)
  let entry = snap.agents.find(agent => agent.id === 'root-union')
  assert.equal(entry.active, true, 'turn/end must not close the interval still held by status running')
  assert.ok(entry.activeMs >= t2 - t0, 'aggregate interval remains continuous from the status opening at t0')
  assert.equal(snap.rootActiveMs, entry.activeMs)
  h.status(root, 'idle', { time: t3 })
  snap = h.budgetJson(root)
  entry = snap.agents.find(agent => agent.id === 'root-union')
  assert.deepEqual(entry, { id: 'root-union', active: false, activeMs: t3 - t0 }, 'idle closes status and the total is T3-T0')
  assert.equal(snap.rootActiveMs, t3 - t0)
  assert.equal(snap.agentActiveSum, t3 - t0)

  // disposed 强制清空 status + turn：即使宿主从未发 turn/end，也按 disposed 时刻闭合。
  h.status(forced, 'running', { time: t0 })
  h.sessionEvent(forced, { type: 'turn/start', seq: 1, time: t1 })
  h.disposed(forced, { time: t3 })
  snap = h.budgetJson(forced)
  assert.deepEqual(snap.agents, [{ id: 'root-force', active: false, activeMs: t3 - t0 }])
  assert.equal(snap.rootActiveMs, t3 - t0)
  assert.equal(h.messages.length, 0)
})

// ---------------------------------------------------------------------------
// 5. 委派：subagent/start 缓存 root，subagent/end 只读缓存并映射 stopReason
// ---------------------------------------------------------------------------

test('delegation: start resolves live parent root once; end reads cache only and maps outcomes', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('root-del')
  h.created(root)
  const base = Date.now() - 100_000
  h.start({ runId: 'run-completed', parentSessionId: 'root-del', id: 'kid-1', startTime: base })
  let snap = h.budgetJson(root)
  assert.deepEqual(snap.delegations, { started: 1, completed: 0, errored: 0, aborted: 0 })
  assert.deepEqual(snap.agents, [], 'delegation start is not an agent active boundary')
  assert.equal(snap.rootActiveMs, null)
  assert.ok(snap.wallElapsedMs >= 100_000 && snap.wallElapsedMs < 200_000, 'wall starts at the first attributed work event')

  h.end({ runId: 'run-completed', id: 'kid-1', stopReason: 'completed', endTime: base + 100 })
  h.start({ runId: 'run-aborted', parentSessionId: 'root-del', id: 'kid-2', startTime: base + 10 })
  h.end({ runId: 'run-aborted', stopReason: 'aborted', endTime: base + 20 })
  for (const [runId, stopReason] of [
    ['run-error', 'error'], ['run-max', 'max-tokens'], ['run-refusal', 'refusal'],
    ['run-weird', 'something-else'], ['run-missing', undefined],
  ]) {
    h.start({ runId, parentSessionId: 'root-del', id: `kid-${runId}`, startTime: base + 30 })
    h.end({ runId, stopReason, endTime: base + 40 })
  }
  snap = h.budgetJson(root)
  assert.deepEqual(snap.delegations, { started: 7, completed: 1, errored: 5, aborted: 1 }, 'unknown reasons never masquerade as aborted')
  assert.equal(snap.failures.length, 0)
  assert.deepEqual(snap.agents, [], 'delegation lifecycle never invents activeMs boundaries')

  // 重放 start / end 幂等。
  h.start({ runId: 'run-completed', parentSessionId: 'root-del', id: 'kid-1', startTime: base })
  h.end({ runId: 'run-completed', id: 'kid-1', stopReason: 'completed', endTime: base + 100 })
  snap = h.budgetJson(root)
  assert.deepEqual(snap.delegations, { started: 7, completed: 1, errored: 5, aborted: 1 })

  // 未缓存的 end 直接忽略，不调用 rootOf。
  let before = h.rootOfCalls
  h.end({ runId: 'never-started', stopReason: 'completed', endTime: base + 50 })
  assert.equal(h.rootOfCalls, before, 'end never calls rootOf')
  snap = h.budgetJson(root)
  assert.deepEqual(snap.delegations, { started: 7, completed: 1, errored: 5, aborted: 1 })

  // start 后子代理先 disposed，end 仍只读缓存并计入 completed（无需 rootOf）。
  h.start({ runId: 'run-after-dispose', parentSessionId: 'root-del', id: 'kid-late', startTime: base + 200 })
  const kid = h.addChild('kid-late', { root, parentSession: 'root-del' })
  h.created(kid)
  h.status(kid, 'active', { time: base + 210 })
  h.disposed(kid, { time: base + 250 })
  before = h.rootOfCalls
  h.end({ runId: 'run-after-dispose', stopReason: 'completed', endTime: base + 300 })
  assert.equal(h.rootOfCalls, before, 'end after child disposal does not look up rootOf again')
  snap = h.budgetJson(root)
  assert.deepEqual(snap.delegations, { started: 8, completed: 2, errored: 5, aborted: 1 })
  assert.deepEqual(snap.agents, [{ id: 'kid-late', active: false, activeMs: 40 }])
  assert.equal(snap.rootActiveMs, null, 'root never had a status/turn boundary and delegation events do not invent one')

  // 父不 live：跳过，不猜 root；缺 runId 同样跳过。
  h.start({ runId: 'run-orphan', parentSessionId: 'missing-parent', id: 'kid-orphan', startTime: base })
  h.start({ parentSessionId: 'root-del', id: 'kid-no-run', startTime: base })
  snap = h.budgetJson(root)
  assert.deepEqual(snap.delegations, { started: 8, completed: 2, errored: 5, aborted: 1 })
})

// ---------------------------------------------------------------------------
// 6. tool/call 缓存、真实失败指纹、取消/策略拒绝、collect 显式超时
// ---------------------------------------------------------------------------

function toolDriver(h, root) {
  let seq = 0
  const time = (() => { let value = Date.now() - 30_000; return () => { value += 10; return value } })()
  return {
    call(callId, name, args = {}, rawArguments) {
      seq += 1
      h.sessionEvent(root, {
        type: 'tool/call', seq, time: time(),
        data: { turn: 1, step: 1, callId, name, arguments: rawArguments ?? JSON.stringify(args) },
      })
    },
    result(callId, { isError, text, data = {}, message = {} } = {}) {
      seq += 1
      h.sessionEvent(root, {
        type: 'tool/result', seq, time: time(),
        data: {
          turn: 1, step: 1, ...data,
          message: {
            role: 'tool', toolCallId: callId,
            ...(isError !== undefined ? { isError } : {}),
            content: text === undefined ? [] : [{ type: 'text', text }],
            ...message,
          },
        },
      })
    },
  }
}

test('tools: tool/call arguments are cached raw; message.isError is real failure; volatility keeps fingerprints stable', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('root-tools')
  h.created(root)
  const tools = toolDriver(h, root)

  tools.call('c1', 'shell', { command: 'build --x' })
  tools.result('c1', { isError: true, text: 'Exit code 2 at 2026-12-19T10:00:00.000Z' })
  let snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 1)
  assert.equal(snap.failures[0].tool, 'shell')
  assert.equal(snap.failures[0].consecutive, 1)
  assert.ok(snap.failures[0].arguments.includes('build --x'), 'raw JSON arguments string is preserved for the fingerprint')
  assert.ok(!snap.failures[0].arguments.includes('[object Object]'))
  assert.match(snap.failures[0].error, /Exit code 2 at <timestamp>/)
  assert.equal(snap.collect.totalReads, 0, 'shell is not a repeated read')

  // 同工具 + 同参数 + 同规范化错误（时间戳被抹平）→ 连续 2。
  tools.call('c2', 'shell', { command: 'build --x' })
  tools.result('c2', { isError: true, text: 'Exit code 2 at 2026-12-19T10:00:05.000Z' })
  snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 1)
  assert.equal(snap.failures[0].consecutive, 2)

  // 不同错误原因、不同参数是不同指纹。
  tools.call('c3', 'shell', { command: 'build --x' })
  tools.result('c3', { isError: true, text: 'Exit code 1 permission denied' })
  tools.call('c4', 'shell', { command: 'build --y' })
  tools.result('c4', { isError: true, text: 'Exit code 1 permission denied' })
  snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 3)
  assert.deepEqual(snap.failures.map(entry => entry.consecutive), [2, 1, 1])

  // 同参数真实成功清零该调用（同工具 + 同参数）的全部失败证据；不同参数的指纹保留。
  tools.call('c5', 'shell', { command: 'build --x' })
  tools.result('c5', { isError: false, text: 'ok' })
  snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 1)
  assert.ok(snap.failures.every(entry => entry.error === 'Exit code 1 permission denied'))
  assert.ok(snap.failures[0].arguments.includes('--y'))
  tools.call('c6', 'shell', { command: 'build --x' })
  tools.result('c6', { isError: true, text: 'Exit code 1 permission denied' })
  snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 2)
  assert.equal(snap.failures.find(entry => entry.error === 'Exit code 1 permission denied' && entry.arguments.includes('--x')).consecutive, 1, 'cleared fingerprint restarts at 1')
  assert.equal(snap.failures.find(entry => entry.error === 'Exit code 1 permission denied' && entry.arguments.includes('--y')).consecutive, 1)

  // 合法重复读取只记 collect 段：失败也不进真实失败指纹。
  tools.call('r1', 'read', { file_path: 'a.txt' })
  tools.result('r1', { isError: true, text: 'ENOENT' })
  tools.call('r2', 'read', { file_path: 'a.txt' })
  tools.result('r2', { isError: false, text: 'content' })
  tools.call('w1', 'wait_agent', {})
  tools.result('w1', { isError: false, text: 'settled' })
  tools.call('j1', 'job_output', { job_id: 'j' })
  tools.result('j1', { isError: false, text: 'done' })
  snap = h.budgetJson(root)
  assert.deepEqual(snap.collect.reads, { read: 2, dispatch_collect: 0, wait_agent: 1, job_output: 1 })
  assert.equal(snap.collect.totalReads, 4)
  assert.equal(snap.failures.length, 2, 'read failure is not real failure evidence')

  // 取消 / 策略拒绝（含 isError:true）不计真实失败：守卫拦截文本、AbortError、结构化标记。
  tools.call('p1', 'write', { file_path: 'src/x.js' })
  tools.result('p1', { isError: true, text: 'Error: [dispatch-protocol] 拦截：write 要写 src/x.js，不在主控白名单内。' })
  tools.call('p2', 'shell', { command: 'sleep 1' })
  tools.result('p2', { isError: true, text: 'AbortError: The operation was aborted' })
  tools.call('p3', 'shell', { command: 'rm -rf /' })
  tools.result('p3', { isError: true, text: 'denied by policy', message: { source: { kind: 'policy-rejected' } } })
  tools.call('p4', 'shell', { command: 'other' })
  tools.result('p4', { isError: true, text: 'tool output says cancelled but isError is true', message: { status: 'cancelled' } })
  snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 2, 'cancelled/rejected results never add failure fingerprints')
  assert.ok(snap.failures.every(entry => entry.tool === 'shell'))
  assert.ok(!snap.failures.some(entry => /AbortError|拦截|policy/.test(entry.error)))
  // 未配对的结果被忽略，不按文本猜工具名。
  tools.result('never-called', { isError: true, text: 'mystery failure' })
  assert.equal(h.budgetJson(root).failures.length, 2)
})

test('tools: structured data.error drives fingerprints over generic content; reason/code stay distinct; guard and collect render markers survive', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('root-structured')
  h.created(root)
  const tools = toolDriver(h, root)
  const genericContent = 'Exit code 1: tool failed'
  const structured = (reason, code = 'EACCES') => ({
    error: { name: 'ToolError', code, reason, message: 'tool failed', error: 'failed' },
  })

  tools.call('f1', 'shell', { command: 'build' })
  tools.result('f1', { isError: true, text: genericContent, data: structured('permission denied') })
  let snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 1)
  assert.equal(snap.failures[0].consecutive, 1)
  assert.ok(snap.failures[0].error.includes('name=ToolError'))
  assert.ok(snap.failures[0].error.includes('code=EACCES'))
  assert.ok(snap.failures[0].error.includes('reason=permission denied'))
  assert.ok(snap.failures[0].error.includes('message=tool failed'))
  assert.ok(snap.failures[0].error.includes('error=failed'))
  assert.ok(!snap.failures[0].error.includes('Exit code 1'), 'structured data.error wins over generic content for the fingerprint')

  // 同工具同参数、content 完全相同，仅结构化 reason 不同 -> 各自 consecutive=1。
  tools.call('f2', 'shell', { command: 'build' })
  tools.result('f2', { isError: true, text: genericContent, data: structured('read-only file system') })
  snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 2)
  assert.ok(snap.failures.every(entry => entry.consecutive === 1), 'different structured reasons never merge')
  assert.equal(snap.failures.find(entry => entry.error.includes('reason=permission denied')).consecutive, 1)
  assert.equal(snap.failures.find(entry => entry.error.includes('reason=read-only file system')).consecutive, 1)
  assert.ok(snap.failures.find(entry => entry.error.includes('reason=read-only file system')).error.includes('code=EACCES'))

  // 同 reason + 同 code 重放 -> 只递增该指纹；同 reason 换 code -> 新指纹 consecutive=1。
  tools.call('f3', 'shell', { command: 'build' })
  tools.result('f3', { isError: true, text: 'a completely different generic message', data: structured('permission denied') })
  tools.call('f4', 'shell', { command: 'build' })
  tools.result('f4', { isError: true, text: genericContent, data: structured('permission denied', 'ENOSPC') })
  snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 3)
  assert.equal(snap.failures.find(entry => entry.error.includes('code=EACCES') && entry.error.includes('reason=permission denied')).consecutive, 2)
  assert.equal(snap.failures.find(entry => entry.error.includes('code=ENOSPC') && entry.error.includes('reason=permission denied')).consecutive, 1)

  // 本插件 guard 拦截文案仍在 content 时，即使同时带结构化 data.error 也保持 rejected，不进失败指纹。
  tools.call('g1', 'write', { file_path: 'src/x.js' })
  tools.result('g1', {
    isError: true,
    text: 'Error: [dispatch-protocol] 拦截：write 要写 src/x.js，不在主控白名单内。',
    data: structured('write denied by plugin guard', 'EPERM'),
  })
  snap = h.budgetJson(root)
  assert.equal(snap.failures.length, 3, 'guard interception prefix recognition survives structured error priority')
  assert.ok(!snap.failures.some(entry => entry.error.includes('write denied by plugin guard')))

  // content 中的 AbortError 类名仍是明确取消，结构化错误不能把它变成真实失败。
  tools.call('g2', 'shell', { command: 'sleep 1' })
  tools.result('g2', {
    isError: true,
    text: 'AbortError: The operation was aborted',
    data: structured('stream aborted', 'EAI_AGAIN'),
  })
  assert.equal(h.budgetJson(root).failures.length, 3, 'AbortError content recognition survives structured error priority')

  // dispatch_collect 的 render 状态在 content：结构化 data.error 优先做指纹后仍须识别 timeout。
  tools.call('c1', 'dispatch_collect', {})
  tools.result('c1', {
    isError: true,
    text: 'dispatch_collect status: timeout。等待达到预算；子代理未取消，检查一次状态或处理停滞。',
    data: structured('wait timed out', 'ETIMEDOUT'),
  })
  snap = h.budgetJson(root)
  assert.equal(snap.collect.timeoutStreak, 1, 'collect render timeout status survives structured error priority')
  assert.equal(snap.failures.length, 3, 'dispatch_collect remains a repeated read, never a failure fingerprint')
})

test('collect: timeoutStreak follows only explicit dispatch_collect result evidence', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('root-collect')
  h.created(root)
  const tools = toolDriver(h, root)

  tools.call('d1', 'dispatch_collect', {})
  tools.result('d1', { isError: false, text: 'dispatch_collect status: timeout。等待达到预算；子代理未取消，检查一次状态或处理停滞。' })
  let snap = h.budgetJson(root)
  assert.equal(snap.collect.timeoutStreak, 1)
  assert.equal(snap.collect.reads.dispatch_collect, 1)
  assert.equal(snap.failures.length, 0)

  // 其它普通失败不清零 dispatch_collect 连续计数，也不被当作超时。
  tools.call('s1', 'shell', { command: 'x' })
  tools.result('s1', { isError: true, text: 'ordinary failure mentioning timeout in prose' })
  snap = h.budgetJson(root)
  assert.equal(snap.collect.timeoutStreak, 1)
  assert.equal(snap.collect.reads.dispatch_collect, 1)
  assert.equal(snap.failures.length, 1)

  // dispatch_collect 普通 isError 失败且无超时证据：只记结果，不递增也不清零。
  tools.call('d2', 'dispatch_collect', {})
  tools.result('d2', { isError: true, text: 'Error: dispatch_collect requires a calling agent' })
  snap = h.budgetJson(root)
  assert.equal(snap.collect.timeoutStreak, 1)
  assert.equal(snap.collect.reads.dispatch_collect, 2)
  assert.equal(snap.failures.length, 1, 'dispatch_collect is a legal repeated read, never a failure fingerprint')

  tools.call('d3', 'dispatch_collect', {})
  tools.result('d3', { isError: false, text: 'dispatch_collect status: timeout。等待达到预算' })
  snap = h.budgetJson(root)
  assert.equal(snap.collect.timeoutStreak, 2)

  // 没有明确状态证据的成功结果保持 unknown：不增不减。
  tools.call('d4', 'dispatch_collect', {})
  tools.result('d4', { isError: false, text: 'plain output without the plugin status marker' })
  snap = h.budgetJson(root)
  assert.equal(snap.collect.timeoutStreak, 2)
  assert.equal(snap.collect.reads.dispatch_collect, 4)

  // 明确非超时状态清零。
  tools.call('d5', 'dispatch_collect', {})
  tools.result('d5', { isError: false, text: 'dispatch_collect status: settled。当前树内工作已全部收尾。' })
  assert.equal(h.budgetJson(root).collect.timeoutStreak, 0)
  for (const status of ['message', 'idle']) {
    tools.call(`d-${status}`, 'dispatch_collect', {})
    tools.result(`d-${status}`, { isError: false, text: `dispatch_collect status: ${status}。hint` })
    assert.equal(h.budgetJson(root).collect.timeoutStreak, 0)
  }
  tools.call('d6', 'dispatch_collect', {})
  tools.result('d6', { isError: false })
  assert.equal(h.budgetJson(root).collect.timeoutStreak, 0, 'unknown result neither increments nor clears')

  // 结构化 timeout 字段也是明确证据；显式 timeout:false 清零。
  tools.call('d7', 'dispatch_collect', {})
  tools.result('d7', { isError: false, text: 'anything', data: { timeout: true } })
  assert.equal(h.budgetJson(root).collect.timeoutStreak, 1)
  tools.call('d8', 'dispatch_collect', {})
  tools.result('d8', { isError: false, text: 'anything', data: { timedOut: false } })
  assert.equal(h.budgetJson(root).collect.timeoutStreak, 0)
  tools.call('d9', 'dispatch_collect', {})
  tools.result('d9', { isError: false, text: 'dispatch_collect status: timeout。x' })
  assert.equal(h.budgetJson(root).collect.timeoutStreak, 1)
  // 明确取消是政策/取消结果，不是普通失败；按账本口径非超时结果清零。
  tools.call('d10', 'dispatch_collect', {})
  tools.result('d10', { isError: true, text: 'cancelled', message: { status: 'cancelled' } })
  snap = h.budgetJson(root)
  assert.equal(snap.collect.timeoutStreak, 0)
  assert.equal(snap.collect.reads.dispatch_collect, 12)
  assert.equal(snap.failures.length, 1)
})

// ---------------------------------------------------------------------------
// 7. 归因与进展只认显式证据
// ---------------------------------------------------------------------------

test('attribution/progress: only explicit phase and progress fields count, never tool names or arguments', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('root-attr')
  h.created(root)
  const tools = toolDriver(h, root)
  tools.call('w1', 'write', { file_path: 'src/impl.js', phase: 'implementation', progress: 'artifact' })
  tools.result('w1', { isError: false, text: 'written' })
  let snap = h.budgetJson(root)
  assert.equal(snap.progress.status, 'unknown', 'tool arguments are not explicit progress evidence')
  assert.equal(snap.attribution.implementation.effectiveSteps, 0, 'tool names/arguments never attribute phase')
  assert.equal(snap.attribution.unknown.effectiveSteps, 0)

  const t = Date.now() - 2000
  h.sessionEvent(root, messageEvent(10, t + 100, {
    usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, totalTokens: 15 },
    phase: 'implementation',
  }))
  h.sessionEvent(root, messageEvent(11, t + 200, {
    usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 5 },
    phase: 'verification',
    progress: { basis: 'delivered artifact', artifact: true },
  }))
  h.sessionEvent(root, messageEvent(12, t + 300, {
    usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalTokens: 2 },
  }))
  snap = h.budgetJson(root)
  assert.equal(snap.effectiveSteps, 3)
  assert.equal(snap.attribution.implementation.effectiveSteps, 1)
  assert.equal(snap.attribution.verification.effectiveSteps, 1)
  assert.equal(snap.attribution.unknown.effectiveSteps, 1)
  assert.deepEqual(snap.attribution.implementation.usage.input, { status: 'known', value: 10, observedSubtotal: 10 })
  assert.deepEqual(snap.attribution.verification.usage.output, { status: 'known', value: 0, observedSubtotal: 0 })
  assert.ok(Math.abs(snap.attribution.verificationToImplementationRatio - 5 / 15) < 1e-9)
  assert.equal(snap.progress.status, 'known')
  assert.equal(snap.progress.firstArtifactAt, t + 200)
  assert.equal(snap.progress.firstArtifactBasis, 'delivered artifact')
  assert.equal(snap.progress.lastProgressAt, t + 200)
  assert.ok(!formatBudgetSnapshot(snap, { rootId: 'root-attr' }).includes('undefined'))
})

// ---------------------------------------------------------------------------
// 8. 用户命令：query / json / reset / bind；只返回结果、不发模型消息
// ---------------------------------------------------------------------------

test('command /dispatch-budget: text, json, reset and bind are explicit, isolated and silent to models', () => {
  removeDiagnostics()
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const rootA = h.addRoot('handle-cmd-A', { sessionId: 'sess-cmd-A' })
  const rootB = h.addRoot('handle-cmd-B', { sessionId: 'sess-cmd-B' })
  h.created(rootA)
  h.created(rootB)
  const t0 = Date.now() - 1000
  h.sessionEvent(rootA, messageEvent(1, t0, { usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } }))
  h.sessionEvent(rootB, messageEvent(1, t0, { usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }))

  const command = h.commands.find(candidate => candidate.name === BUDGET_COMMAND_NAME)
  assert.ok(command)
  assert.ok(command.description.length > 0)
  assert.ok(command.input.hint.includes('reset'))

  // 可读文本（无参 / 空串）。
  for (const rawInput of [undefined, '   ']) {
    const text = h.runBudget(rawInput, rootA)
    assert.equal(text.kind, 'success')
    assert.ok(text.text.includes('sess-cmd-A'))
    assert.ok(text.text.includes('input: 100'))
    assert.ok(text.text.includes('totalTokens'))
  }
  // JSON。
  let snapA = h.budgetJson(rootA)
  assert.equal(snapA.scope.id, 'sess-cmd-A')
  assert.equal(snapA.effectiveSteps, 1)
  assert.equal(snapA.usage.input.value, 100)
  assert.equal(snapA.requirementId, null)
  assert.equal(snapA.interventions.length, 0)

  // 错误都是 {kind:'error'} 且可读。
  for (const bad of [{}, 42, ['json'], null]) {
    const result = h.runBudget(bad, rootA)
    assert.equal(result.kind, 'error', `non-string rawInput ${JSON.stringify(bad)} must be usage error`)
    assert.ok(result.text.length > 0)
  }
  for (const rawInput of ['bogus', 'json extra', 'reset', 'reset    ', 'bind', 'bind   ']) {
    const result = h.runBudget(rawInput, rootA)
    assert.equal(result.kind, 'error', `${rawInput} must be rejected`)
    assert.ok(result.text.length > 0)
  }
  assert.equal(h.runBudget(undefined, undefined).kind, 'error')
  assert.equal(h.runBudget('json', undefined).kind, 'error')

  // reset <非空原因>：只重置当前 root，开新 epoch、清计数与阈值、留审计。
  const reset = h.runBudget('reset 用户确认重开', rootA)
  assert.equal(reset.kind, 'success', reset.text)
  assert.ok(reset.text.includes('epoch 2'))
  assert.ok(reset.text.includes('用户确认重开'))
  assert.equal(h.budgetJson(rootA), null, 'reset clears applied events: epoch 2 has no visible account until its first event')
  const waitingText = h.runBudget(undefined, rootA)
  assert.equal(waitingText.kind, 'success')
  assert.ok(waitingText.text.includes('尚无已观测事件'))
  assert.ok(waitingText.text.includes('sess-cmd-A'))
  // 另一个 root 完全不受影响。
  let snapB = h.budgetJson(rootB)
  assert.equal(snapB.epoch, 1)
  assert.equal(snapB.effectiveSteps, 1)
  assert.equal(snapB.usage.input.value, 7)
  // 重置后的新事件进入新 epoch，并物化可见账：旧计数已清、reset 审计保留。
  h.sessionEvent(rootA, messageEvent(2, Date.now() + 5, { usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } }))
  snapA = h.budgetJson(rootA)
  assert.equal(snapA.epoch, 2)
  assert.equal(snapA.effectiveSteps, 1)
  assert.equal(snapA.attempts, 0)
  assert.deepEqual(snapA.delegations, { started: 0, completed: 0, errored: 0, aborted: 0 })
  assert.deepEqual(snapA.failures, [])
  assert.deepEqual(snapA.thresholds, { reached: [], exceeded: [], audit: [] })
  assert.equal(snapA.interventions.length, 1)
  assert.equal(snapA.interventions[0].kind, 'reset')
  assert.equal(snapA.interventions[0].reason, '用户确认重开')
  assert.equal(snapA.interventions[0].fromEpoch, 1)
  assert.equal(snapA.interventions[0].toEpoch, 2)
  assert.deepEqual(snapA.usage.input, { status: 'known', value: 3, observedSubtotal: 3 })
  assert.deepEqual(snapA.usage.output, { status: 'known', value: 1, observedSubtotal: 1 })
  assert.deepEqual(snapA.usage.cacheRead, { status: 'unknown', value: null, observedSubtotal: 0 }, 'reset cleared prior epochs: no old bucket subtotal leaks')

  // bind <requirement-id>：显式绑定当前 root；空 id 报错；重绑定留 rebind 审计。
  assert.equal(h.runBudget('bind REQ-2026-01', rootA).kind, 'success')
  snapA = h.budgetJson(rootA)
  assert.equal(snapA.requirementId, 'REQ-2026-01')
  assert.ok(snapA.interventions.some(entry => entry.kind === 'bind' && entry.requirementId === 'REQ-2026-01'))
  assert.equal(h.budgetJson(rootB).requirementId, null, 'bind is scoped to the invoking root only')
  assert.equal(h.runBudget('BIND REQ-2026-02', rootA).kind, 'success')
  snapA = h.budgetJson(rootA)
  assert.equal(snapA.requirementId, 'REQ-2026-02')
  assert.ok(snapA.interventions.some(entry => entry.kind === 'rebind' && entry.previousRequirementId === 'REQ-2026-01'))
  assert.equal(h.runBudget('json', rootA).kind, 'success')

  assert.equal(h.messages.length, 0, 'budget command never steers/injects/follows up/cancels any agent')
  assert.equal(existsSync(DIAG_PATH), false, 'diagnostics defaults off: no budget file even after reset/bind')
})

test('command /dispatch-budget: bind before events exposes json null and no-event text, refuses reset, then first event materializes the bound account', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('handle-empty', { sessionId: 'sess-empty' })
  h.created(root)

  const bound = h.runBudget('bind REQ-EMPTY', root)
  assert.equal(bound.kind, 'success', bound.text)
  assert.ok(bound.text.includes('REQ-EMPTY'))
  assert.equal(h.budgetJson(root), null, 'json command returns literal null while the bound tree has no observed event')

  const text = h.runBudget(undefined, root)
  assert.equal(text.kind, 'success')
  assert.ok(text.text.includes('尚无已观测事件'))
  assert.ok(text.text.includes('sess-empty'))
  const emptyReset = h.runBudget('reset 尚无事件不应生效', root)
  assert.equal(emptyReset.kind, 'error', 'reset on a bound-but-empty root is an error, not a silent epoch bump')
  assert.match(emptyReset.text, /尚无已观测账本/)
  assert.match(emptyReset.text, /无可重置/)
  assert.equal(h.budgetJson(root), null, 'failed reset leaves the root without a visible account')

  const t0 = Date.now() - 1000
  h.sessionEvent(root, messageEvent(1, t0, { usage: { inputTokens: 9, outputTokens: 2, totalTokens: 11 } }))
  const snap = h.budgetJson(root)
  assert.ok(snap, 'the first post-bind event materializes a visible tree snapshot')
  assert.equal(snap.scope.id, 'sess-empty')
  assert.equal(snap.epoch, 1, 'refused empty reset did not advance the epoch')
  assert.equal(snap.requirementId, 'REQ-EMPTY', 'bind-before-events binding is preserved for later events')
  assert.equal(snap.effectiveSteps, 1)
  assert.deepEqual(snap.usage.input, { status: 'known', value: 9, observedSubtotal: 9 })
  assert.deepEqual(snap.usage.output, { status: 'known', value: 2, observedSubtotal: 2 })
  assert.deepEqual(snap.interventions, [
    { kind: 'bind', time: null, requirementId: 'REQ-EMPTY', previousRequirementId: null },
  ], 'bind audit is retained despite the empty pre-event period')
  assert.equal(h.messages.length, 0)
})

test('command fail-open: missing agent or throwing rootOf stays a readable {kind:error}', () => {
  const h = makeHarness({
    rootOf(agent) {
      if (agent.id === 'broken') throw new Error('host root lookup failed')
      return agent
    },
  })
  plugin.apply(h.ctx, QUIET)
  const broken = h.addRoot('broken')
  const result = h.runBudget('json', broken)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /root/)
  assert.match(result.text, /rootOf/)
  assert.equal(h.messages.length, 0)
})

// ---------------------------------------------------------------------------
// 9. 默认工具面不变 / 无消息 / budget.enabled:false 无任何注册与落盘
// ---------------------------------------------------------------------------

test('surface: default observe adds no tools, guards, registries or messages over budget disabled', () => {
  const off = makeHarness()
  plugin.apply(off.ctx, { ...QUIET, budget: { enabled: false } })
  const on = makeHarness()
  plugin.apply(on.ctx, QUIET)
  assert.equal(on.guards.length, off.guards.length, 'budget registers no tool guard')
  assert.equal(on.included.length, off.included.length, 'budget includes no AgentToolRegistry / model tool')
  assert.deepEqual(
    on.commands.map(command => command.name).sort(),
    [...off.commands.map(command => command.name), BUDGET_COMMAND_NAME].sort(),
    'only the human /dispatch-budget command is added',
  )
  assert.deepEqual(
    on.sections.map(section => ({ name: section.name, order: section.order, interpolate: section.interpolate })),
    off.sections.map(section => ({ name: section.name, order: section.order, interpolate: section.interpolate })),
    'system prompt section unchanged',
  )
  const root = on.addRoot('root-surface')
  on.created(root)
  on.sessionEvent(root, messageEvent(1, tick(), { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }))
  on.status(root, 'active', { time: tick() })
  on.disposed(root, { time: tick() })
  assert.equal(on.messages.length, 0, 'observe never sends steer/inject/followup or cancel')
  assert.equal(on.guards.length, off.guards.length)
  assert.equal(on.included.length, off.included.length)
})

test('disabled: budget.enabled:false registers no budget listener, command, diagnostics or capability warning', () => {
  removeDiagnostics()
  const h = makeHarness({ subagents: null })
  plugin.apply(h.ctx, { ...QUIET, budget: { enabled: false, diagnostics: true } })
  assert.equal(h.warnings.filter(line => line.includes('budget')).length, 0, 'disabled budget does not probe or warn about missing subagents')
  assert.equal(h.commands.some(command => command.name === BUDGET_COMMAND_NAME), false)
  for (const event of ['agent/status', 'subagent/start', 'subagent/end']) {
    assert.equal(h.listenerCount(event), 0, `${event} must not be subscribed when disabled`)
  }
  assert.equal(h.listenerCount('agent/disposed'), 1, 'only the pre-existing executor visibility listener remains; no budget listener')
  assert.equal(existsSync(DIAG_PATH), false, 'diagnostics:true is ignored when budget is disabled')
  // 既有机制照常：提示段与 /dispatch 仍在。
  assert.equal(h.sections.length, 1)
  assert.ok(h.commands.some(command => command.name === 'dispatch'))
  h.unload()

  // 顶层 enabled:false 也不注册预算面（即使 budget 默认启用）。
  const topOff = makeHarness()
  plugin.apply(topOff.ctx, { ...QUIET, enabled: false })
  assert.equal(topOff.commands.length, 0)
  assert.equal(topOff.listenerCount('subagent/start'), 0)
  assert.equal(topOff.listenerCount('session/event'), 0)
})

// ---------------------------------------------------------------------------
// 10. 降级 / fail-open
// ---------------------------------------------------------------------------

test('fail-open: missing ctx.on, agents.get or subagents.rootOf warns once and registers no half ledger', () => {
  const noOn = makeHarness({ noOn: true })
  assert.doesNotThrow(() => plugin.apply(noOn.ctx, QUIET))
  assert.equal(noOn.warnings.filter(line => line.includes('budget:')).length, 1)
  assert.match(noOn.warnings.find(line => line.includes('budget:')), /ctx\.on/)
  assert.equal(noOn.commands.some(command => command.name === BUDGET_COMMAND_NAME), false)
  assert.equal(noOn.listenerCount('agent/status'), 0)
  assert.equal(noOn.listenerCount('subagent/start'), 0)
  assert.equal(noOn.sections.length, 1, 'other plugin mechanisms still load')

  const noGet = makeHarness({ agentsWithoutGet: true })
  assert.doesNotThrow(() => plugin.apply(noGet.ctx, QUIET))
  const getWarnings = noGet.warnings.filter(line => line.includes('budget:'))
  assert.equal(getWarnings.length, 1)
  assert.match(getWarnings[0], /ctx\.agents\.get/)
  assert.equal(noGet.commands.some(command => command.name === BUDGET_COMMAND_NAME), false)
  assert.equal(noGet.listenerCount('subagent/start'), 0)
  // 既有 visibility listener 仍在，预算没有额外加 session/event。
  assert.equal(noGet.listenerCount('session/event'), 1)

  const noSub = makeHarness({ subagents: null })
  assert.doesNotThrow(() => plugin.apply(noSub.ctx, QUIET))
  const subWarnings = noSub.warnings.filter(line => line.includes('budget:'))
  assert.equal(subWarnings.length, 1)
  assert.match(subWarnings[0], /subagents\.rootOf/)
  assert.equal(noSub.commands.some(command => command.name === BUDGET_COMMAND_NAME), false)
  assert.equal(noSub.listenerCount('agent/status'), 0)
  assert.equal(noSub.listenerCount('subagent/start'), 0)
  assert.equal(noSub.sections.length, 1)
  assert.equal(existsSync(DIAG_PATH), false, 'no default budget file on degraded paths')

  const badRootOf = makeHarness({ subagents: { rootOf: 'not-a-function' } })
  assert.doesNotThrow(() => plugin.apply(badRootOf.ctx, QUIET))
  assert.equal(badRootOf.warnings.filter(line => line.includes('budget:')).length, 1)
  assert.equal(badRootOf.commands.some(command => command.name === BUDGET_COMMAND_NAME), false)
})

test('fail-open: rootOf throwing skips only that tree event with one diagnostic; other roots still observe', () => {
  const h = makeHarness({
    rootOf(agent, rootMap) {
      if (agent.id === 'bad-root') throw new Error('root lookup exploded')
      return rootMap.get(agent) ?? agent
    },
  })
  plugin.apply(h.ctx, QUIET)
  const bad = h.addRoot('bad-root')
  const good = h.addRoot('good-root')
  h.sessionEvent(bad, messageEvent(1, tick(), { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }))
  h.sessionEvent(bad, messageEvent(2, tick(), { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }))
  h.sessionEvent(good, messageEvent(1, tick(), { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }))
  const rootWarnings = h.warnings.filter(line => line.includes('rootOf failed'))
  assert.equal(rootWarnings.length, 1, 'repeated rootOf failures keep one diagnostic')
  assert.equal(h.budgetJson(good).effectiveSteps, 1)
  assert.equal(h.budgetJson(good).usage.input.value, 5)
  assert.equal(h.runBudget('json', bad).kind, 'error', 'command surfaces rootOf failure readably; bad tree never got half a ledger')
})

test('fail-open: missing commands service degrades independently; ledger listeners stay registered', () => {
  removeDiagnostics()
  try {
    const h = makeHarness({ injectCallsBack: false })
    assert.doesNotThrow(() => plugin.apply(h.ctx, { ...QUIET, budget: { diagnostics: true } }))
    assert.equal(h.commands.length, 0, 'no command when commands service never calls back')
    assert.equal(h.listenerCount('session/event'), 2, 'existing visibility listener + budget session listener')
    assert.equal(h.listenerCount('agent/created'), 1, 'only the pre-existing visibility listener; budget does not subscribe agent/created')
    assert.equal(h.listenerCount('agent/status'), 1)
    assert.equal(h.listenerCount('subagent/start'), 1)
    assert.equal(h.listenerCount('subagent/end'), 1)
    const root = h.addRoot('root-no-command')
    h.created(root)
    assert.doesNotThrow(() => h.sessionEvent(root, messageEvent(1, tick(), { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })))
    h.unload()
    const lines = readDiagnostics()
    assert.ok(lines.some(line => line.kind === 'lifecycle' && line.action === 'registered'))
    assert.ok(lines.some(line => line.kind === 'lifecycle' && line.action === 'unload'))
  } finally {
    removeDiagnostics()
  }
})

// ---------------------------------------------------------------------------
// 11. 卸载清理
// ---------------------------------------------------------------------------

test('unload: budget removes every listener, command and cache; later events do nothing', () => {
  const h = makeHarness()
  plugin.apply(h.ctx, QUIET)
  const root = h.addRoot('root-unload')
  h.created(root)
  assert.equal(h.listenerCount('agent/status'), 1)
  assert.equal(h.listenerCount('agent/disposed'), 2, 'pre-existing executor visibility listener + one budget listener')
  assert.equal(h.listenerCount('agent/created'), 1, 'budget never subscribes agent/created; only the pre-existing visibility listener remains')
  assert.equal(h.listenerCount('subagent/start'), 1)
  assert.equal(h.listenerCount('subagent/end'), 1)
  assert.equal(h.listenerCount('session/event'), 2, 'existing visibility listener + budget listener')
  assert.ok(h.commands.some(command => command.name === BUDGET_COMMAND_NAME))
  const tools = toolDriver(h, root)
  tools.call('u1', 'shell', { command: 'x' })
  h.start({ runId: 'run-u', parentSessionId: 'root-unload', id: 'kid-u', startTime: tick() })
  assert.equal(h.budgetJson(root).delegations.started, 1)

  // 只执行插件 effect disposer（模拟插件 scope 卸载）：预算必须自己注销全部监听与命令。
  h.disposeEffects()
  for (const event of ['agent/status', 'subagent/start', 'subagent/end']) {
    assert.equal(h.listenerCount(event), 0, `${event} listener removed on unload`)
  }
  assert.equal(h.listenerCount('agent/disposed'), 1, 'budget listener removed; only the pre-existing executor visibility listener remains')
  assert.equal(h.listenerCount('session/event'), 1, 'only the pre-existing visibility listener remains')
  assert.equal(h.listenerCount('agent/created'), 1, 'only the pre-existing visibility listener remains')
  assert.equal(h.commands.some(command => command.name === BUDGET_COMMAND_NAME), false, 'command unregistered on unload')
  const callsAfterUnload = h.rootOfCalls
  h.sessionEvent(root, messageEvent(3, tick(), { usage: { inputTokens: 99, outputTokens: 99, totalTokens: 198 } }))
  h.start({ runId: 'run-after-unload', parentSessionId: 'root-unload', id: 'kid-after', startTime: tick() })
  h.end({ runId: 'run-u', stopReason: 'completed' })
  h.status(root, 'active', { time: tick() })
  h.disposed(root, { time: tick() })
  assert.equal(h.rootOfCalls, callsAfterUnload, 'unloaded budget listeners never resolve roots or mutate state')
  assert.equal(h.messages.length, 0)
  h.disposeListeners()
  assert.equal(h.listenerCount('session/event'), 0)
})

// ---------------------------------------------------------------------------
// 12. 诊断文件：默认不写；true 仅 tmpdir；写失败 warn 一次保内存
// ---------------------------------------------------------------------------

test('diagnostics default: no budget file and nothing written to cwd even after events/reset/bind', () => {
  removeDiagnostics()
  const cwd = mkdtempSync(join(tmpdir(), 'dispatch-budget-cwd-'))
  const previous = process.cwd()
  try {
    process.chdir(cwd)
    const h = makeHarness()
    plugin.apply(h.ctx, QUIET)
    const root = h.addRoot('root-files')
    h.created(root)
    h.sessionEvent(root, messageEvent(1, tick(), { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }))
    h.status(root, 'active', { time: tick() })
    h.disposed(root, { time: tick() })
    h.start({ runId: 'run-files', parentSessionId: 'root-files', id: 'kid-files', startTime: tick() })
    h.end({ runId: 'run-files', stopReason: 'completed' })
    assert.equal(h.runBudget('bind REQ-FILES', root).kind, 'success')
    assert.equal(h.runBudget('reset 显式重置', root).kind, 'success')
    assert.equal(h.budgetJson(root), null, 'reset leaves the new epoch empty until another observed event')
    assert.equal(existsSync(DIAG_PATH), false, 'diagnostics:false writes no tmp diagnostics file')
    assert.deepEqual(readdirSync(cwd), [], 'default observe writes nothing to cwd')
    h.unload()
    assert.equal(existsSync(DIAG_PATH), false, 'unload also writes nothing when diagnostics:false')
    assert.deepEqual(readdirSync(cwd), [])
  } finally {
    process.chdir(previous)
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('diagnostics true: appends lifecycle and reset/bind transitions only to tmpdir jsonl', () => {
  removeDiagnostics()
  try {
    const h = makeHarness()
    plugin.apply(h.ctx, { ...QUIET, budget: { diagnostics: true } })
    const root = h.addRoot('root-diag')
    h.created(root)
    h.sessionEvent(root, messageEvent(1, tick(), { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }))
    assert.equal(h.runBudget('bind REQ-DIAG', root).kind, 'success')
    assert.equal(h.runBudget('reset 诊断测试', root).kind, 'success')
    h.unload()
    const lines = readDiagnostics()
    assert.ok(lines.length >= 4)
    assert.ok(lines.every(line => typeof line.time === 'number' && typeof line.kind === 'string'))
    assert.ok(lines.some(line => line.kind === 'lifecycle' && line.action === 'registered' && line.mode === 'observe'))
    assert.ok(lines.some(line => line.kind === 'lifecycle' && line.action === 'unload'))
    assert.ok(lines.some(line => line.kind === 'intervention' && line.action === 'bind' && line.rootId === 'root-diag' && line.requirementId === 'REQ-DIAG'))
    assert.ok(lines.some(line => line.kind === 'intervention' && line.action === 'reset' && line.rootId === 'root-diag' && line.reason === '诊断测试' && line.toEpoch === 2))
    assert.equal(existsSync(join(process.cwd(), BUDGET_DIAGNOSTICS_FILENAME)), false, 'never writes the diagnostics file into cwd')
    assert.equal(h.warnings.length, 0)
  } finally {
    removeDiagnostics()
  }
})

test('diagnostics true: unwritable tmp path warns once, keeps in-memory ledger working and never falls back to cwd', () => {
  removeDiagnostics()
  const cwd = mkdtempSync(join(tmpdir(), 'dispatch-budget-diagfail-'))
  const previous = process.cwd()
  try {
    process.chdir(cwd)
    // 在 tmpdir 的预期文件路径放一个目录：appendFileSync 必然失败（跨平台），
    // 证明写诊断失败不会回落写 cwd，也不会丢内存账本。
    mkdirSync(DIAG_PATH, { recursive: true })
    const h = makeHarness()
    assert.doesNotThrow(() => plugin.apply(h.ctx, { ...QUIET, budget: { diagnostics: true } }))
    const root = h.addRoot('root-diag-fail')
    h.created(root)
    h.sessionEvent(root, messageEvent(1, tick(), { usage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 } }))
    const snap = h.budgetJson(root)
    assert.equal(snap.effectiveSteps, 1)
    assert.equal(snap.usage.input.value, 11)
    assert.deepEqual(snap.usage.output, { status: 'known', value: 4, observedSubtotal: 4 })
    h.unload()
    const writeWarnings = h.warnings.filter(line => line.includes('diagnostics file unavailable'))
    assert.equal(writeWarnings.length, 1, 'diagnostics write failure warns once, not per append')
    assert.match(writeWarnings[0], /not writing cwd/)
    assert.deepEqual(readdirSync(cwd), [], 'no fallback file in cwd')
  } finally {
    process.chdir(previous)
    rmSync(cwd, { recursive: true, force: true })
    removeDiagnostics()
  }
})
