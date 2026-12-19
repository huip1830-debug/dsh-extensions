// Offline regression for the phase-1 pure budget ledger — no DSH process, no dependencies.
//
//   node plugins/dispatch-protocol/test-budget-ledger.mjs
//
// The ledger is pure: time is always passed in, nothing is read from disk or the clock,
// and no observation ever produces a model message, reminder or rejection.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  REPEATED_READ_TOOLS, TOKEN_BUCKETS, createBudgetBook, resolveBudgetConfig,
} from './lib/budget-ledger.mjs'

const UNKNOWN_BUCKET = { status: 'unknown', value: null, observedSubtotal: 0 }
const DEFAULTS = {
  enabled: true,
  mode: 'observe',
  limits: {
    wallElapsedMs: 3600000,
    effectiveSteps: 300,
    tokens: { input: null, cacheRead: null, cacheWrite: null, output: null },
  },
  thresholds: [0.5, 0.8, 1],
  diagnostics: false,
}

function unknownUsage(snapshot) {
  for (const key of [...TOKEN_BUCKETS, 'totalTokens']) {
    assert.deepEqual(snapshot.usage[key], UNKNOWN_BUCKET, `${key} starts unknown, not zero`)
  }
}

test('config: frozen phase-1 defaults and resolve API', () => {
  assert.deepEqual(TOKEN_BUCKETS, ['input', 'cacheRead', 'cacheWrite', 'output'])
  assert.ok(Object.isFrozen(TOKEN_BUCKETS))
  assert.deepEqual(REPEATED_READ_TOOLS, ['read', 'dispatch_collect', 'wait_agent', 'job_output'])

  const config = resolveBudgetConfig()
  assert.deepEqual(config, DEFAULTS)
  assert.deepEqual(resolveBudgetConfig(undefined), DEFAULTS)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.limits))
  assert.ok(Object.isFrozen(config.limits.tokens))
  assert.ok(Object.isFrozen(config.thresholds))
  // 已解析配置再喂一次保持幂等（runtime / book 都可安全复用）。
  assert.deepEqual(resolveBudgetConfig(config), DEFAULTS)

  const custom = resolveBudgetConfig({
    enabled: false,
    mode: 'observe',
    limits: { wallElapsedMs: null, effectiveSteps: 12, tokens: { input: 100, cacheRead: null, cacheWrite: 7, output: 500 } },
    thresholds: [0.25, 0.5, 0.75],
    diagnostics: true,
  })
  assert.deepEqual(custom, {
    enabled: false,
    mode: 'observe',
    limits: { wallElapsedMs: null, effectiveSteps: 12, tokens: { input: 100, cacheRead: null, cacheWrite: 7, output: 500 } },
    thresholds: [0.25, 0.5, 0.75],
    diagnostics: true,
  })
  assert.notEqual(custom.thresholds, config.thresholds, 'each resolve gets its own frozen arrays')

  const book = createBudgetBook()
  assert.deepEqual(Object.keys(book).sort(), ['apply', 'bindRequirement', 'dispose', 'reset', 'snapshot', 'snapshotRequirement'])
  // 阶段 2 的动作面不存在：没有 breaker / remind / enforce / wouldReject。
  assert.equal(book.wouldReject, undefined)
  assert.equal(book.remind, undefined)
  assert.equal(book.enforce, undefined)
})

test('config: readable load-time errors for every malformed field', () => {
  const cases = [
    [null, /budget must be an object/],
    [[], /budget must be an object/],
    ['observe', /budget must be an object/],
    [{ enabled: 'yes' }, /budget\.enabled must be a boolean/],
    [{ enabled: null }, /budget\.enabled must be a boolean/],
    [{ diagnostics: 1 }, /budget\.diagnostics must be a boolean/],
    [{ diagnostics: 'true' }, /budget\.diagnostics must be a boolean/],
    [{ mode: 'remind' }, /阶段 1 未实现，请改 observe/],
    [{ mode: 'enforce' }, /阶段 1 未实现，请改 observe/],
    [{ mode: 'watch' }, /budget\.mode must be 'observe'/],
    [{ mode: null }, /budget\.mode/],
    [{ limits: null }, /budget\.limits must be an object/],
    [{ limits: [] }, /budget\.limits must be an object/],
    [{ limits: { wallElapsedMs: 0 } }, /budget\.limits\.wallElapsedMs must be null or a positive safe integer/],
    [{ limits: { wallElapsedMs: -1 } }, /budget\.limits\.wallElapsedMs/],
    [{ limits: { wallElapsedMs: 1.5 } }, /budget\.limits\.wallElapsedMs/],
    [{ limits: { wallElapsedMs: '10' } }, /budget\.limits\.wallElapsedMs/],
    [{ limits: { wallElapsedMs: Number.MAX_SAFE_INTEGER + 1 } }, /budget\.limits\.wallElapsedMs/],
    [{ limits: { effectiveSteps: 0 } }, /budget\.limits\.effectiveSteps/],
    [{ limits: { effectiveSteps: Infinity } }, /budget\.limits\.effectiveSteps/],
    [{ limits: { unknownAxis: 1 } }, /budget\.limits\.unknownAxis 不是支持的字段/],
    [{ limits: { tokens: null } }, /budget\.limits\.tokens must be an object/],
    [{ limits: { tokens: [] } }, /budget\.limits\.tokens must be an object/],
    [{ limits: { tokens: { input: 0 } } }, /budget\.limits\.tokens\.input/],
    [{ limits: { tokens: { output: -5 } } }, /budget\.limits\.tokens\.output/],
    [{ limits: { tokens: { cacheRead: 2.5 } } }, /budget\.limits\.tokens\.cacheRead/],
    [{ limits: { tokens: { totalTokens: 100 } } }, /不是 token 桶/],
    [{ thresholds: [0.5, 0.8] }, /budget\.thresholds must be an array of exactly 3 numbers/],
    [{ thresholds: [0.5, 0.8, 1, 1] }, /exactly 3 numbers/],
    [{ thresholds: '0.5,0.8,1' }, /exactly 3 numbers/],
    [{ thresholds: [0, 0.5, 1] }, /budget\.thresholds\[0\] must be a number > 0 and <= 1/],
    [{ thresholds: [-0.1, 0.5, 1] }, /budget\.thresholds\[0\]/],
    [{ thresholds: [0.5, 0.8, 1.1] }, /budget\.thresholds\[2\]/],
    [{ thresholds: [0.5, 0.8, NaN] }, /budget\.thresholds\[2\]/],
    [{ thresholds: [0.5, Infinity, 1] }, /budget\.thresholds\[1\]/],
    [{ thresholds: ['0.5', 0.8, 1] }, /budget\.thresholds\[0\]/],
    [{ thresholds: [0.5, 0.5, 1] }, /budget\.thresholds must be strictly increasing/],
    [{ thresholds: [0.8, 0.5, 1] }, /strictly increasing/],
    [{ breaker: { repeatThreshold: 2 } }, /budget\.breaker 属阶段 2，阶段 1 未实现/],
    [{ foo: true }, /budget\.foo 不是阶段 1 支持的字段/],
  ]
  for (const [input, pattern] of cases) {
    assert.throws(() => resolveBudgetConfig(input), pattern, `expected readable error for ${JSON.stringify(input)}`)
  }
  // 边界合法值：恰为 1 的阈值、null 关闭某轴、false 开关。
  assert.doesNotThrow(() => resolveBudgetConfig({ enabled: false, limits: { wallElapsedMs: null, effectiveSteps: null }, thresholds: [0.1, 0.5, 1] }))
})

test('book: missing root / unknown observation never creates state', () => {
  const book = createBudgetBook()
  assert.equal(book.apply(null), false)
  assert.equal(book.apply({}), false)
  assert.equal(book.apply({ rootId: '   ', type: 'turn/start', time: 1 }), false)
  assert.equal(book.apply({ rootId: 'r', type: 'not/a/type', time: 1 }), false)
  assert.equal(book.apply({ rootId: 'r', type: 'delegation', time: 1, delegation: { kind: 'mystery' } }), false)
  assert.equal(book.snapshot('r', 10), null)
  assert.equal(book.snapshot('missing', 10), null)
  assert.equal(book.snapshotRequirement('missing', 10), null)
  assert.equal(book.reset('missing', { now: 10, reason: 'x' }), null)
  assert.equal(book.dispose('missing'), undefined)
})

test('book: basic snapshot shape, unknown usage, wall vs active, deep-copy isolation', () => {
  const book = createBudgetBook()
  assert.equal(book.apply({ rootId: 'r1', agentId: 'r1', sessionId: 's1', seq: 1, time: 1000, type: 'turn/start' }), true)

  const snap = book.snapshot('r1', 1500)
  assert.deepEqual(snap.scope, { kind: 'tree', id: 'r1' })
  assert.equal(snap.epoch, 1)
  assert.equal(snap.coverage, 'observed-only')
  assert.equal(snap.requirementId, null)
  assert.equal(snap.wallElapsedMs, 500)
  assert.equal(snap.rootActiveMs, 500)
  assert.equal(snap.agentActiveSum, 500)
  assert.deepEqual(snap.agents, [{ id: 'r1', active: true, activeMs: 500 }])
  assert.equal(snap.effectiveSteps, 0)
  assert.equal(snap.attempts, 0)
  unknownUsage(snap)
  assert.deepEqual(snap.delegations, { started: 0, completed: 0, errored: 0, aborted: 0 })
  assert.deepEqual(snap.failures, [])
  assert.deepEqual(snap.collect, {
    timeoutStreak: 0,
    reads: { read: 0, dispatch_collect: 0, wait_agent: 0, job_output: 0 },
    totalReads: 0,
  })
  assert.equal(snap.attribution.implementation.effectiveSteps, 0)
  assert.equal(snap.attribution.verificationToImplementationRatio, null)
  assert.deepEqual(snap.progress, {
    status: 'unknown',
    firstArtifactAt: null,
    firstArtifactBasis: null,
    lastProgressAt: null,
    lastProgressBasis: null,
  })
  assert.deepEqual(snap.thresholds, { reached: [], exceeded: [], audit: [] })
  assert.deepEqual(snap.interventions, [])
  assert.deepEqual(snap.limits, DEFAULTS.limits)

  assert.equal(book.apply({ rootId: 'r1', agentId: 'r1', sessionId: 's1', seq: 2, time: 1200, type: 'turn/end' }), true)
  const closed = book.snapshot('r1', 2000)
  assert.equal(closed.wallElapsedMs, 1000, 'wall keeps running after the turn closes')
  assert.equal(closed.rootActiveMs, 200, 'active time only counts the bounded interval')
  assert.equal(closed.agentActiveSum, 200)
  assert.deepEqual(closed.agents, [{ id: 'r1', active: false, activeMs: 200 }])

  // snapshot 是深拷贝：改返回值不影响账本内部状态。
  const baseline = structuredClone(closed)
  closed.scope.id = 'hacked'
  closed.agents[0].activeMs = 999
  closed.usage.input.value = 123
  closed.delegations.started = 99
  closed.collect.reads.read = 99
  closed.failures.push({ fake: true })
  closed.attribution.implementation.effectiveSteps = 99
  closed.progress.lastProgressAt = 1
  closed.thresholds.reached.push({ fake: true })
  closed.interventions.push({ fake: true })
  closed.limits.tokens.input = 1
  assert.deepEqual(book.snapshot('r1', 2000), baseline)
})

test('usage: four independent buckets, explicit zero is known, totalTokens stays independent', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'u1', agentId: 'u1', sessionId: 'su1', seq: 1, time: 0, type: 'turn/start' })
  book.apply({
    rootId: 'u1', agentId: 'u1', sessionId: 'su1', seq: 2, time: 10, type: 'assistant/message',
    usage: { input: 100, cacheRead: 20, cacheWrite: 5, output: 30, totalTokens: 999 },
  })
  let snap = book.snapshot('u1', 20)
  assert.equal(snap.effectiveSteps, 1)
  assert.equal(snap.attempts, 0)
  assert.deepEqual(snap.usage.input, { status: 'known', value: 100, observedSubtotal: 100 })
  assert.deepEqual(snap.usage.cacheRead, { status: 'known', value: 20, observedSubtotal: 20 })
  assert.deepEqual(snap.usage.cacheWrite, { status: 'known', value: 5, observedSubtotal: 5 })
  assert.deepEqual(snap.usage.output, { status: 'known', value: 30, observedSubtotal: 30 })
  assert.deepEqual(snap.usage.totalTokens, { status: 'known', value: 999, observedSubtotal: 999 }, 'host total is shown verbatim, not replaced by the bucket sum 155')

  // 第二条消息缺 cacheRead/cacheWrite 且 output 明确为 0。
  book.apply({
    rootId: 'u1', agentId: 'u1', sessionId: 'su1', seq: 3, time: 20, type: 'assistant/message',
    usage: { input: 50, output: 0, totalTokens: 1000 },
  })
  snap = book.snapshot('u1', 30)
  assert.equal(snap.effectiveSteps, 2)
  assert.deepEqual(snap.usage.input, { status: 'known', value: 150, observedSubtotal: 150 })
  assert.deepEqual(snap.usage.output, { status: 'known', value: 30, observedSubtotal: 30 }, 'explicit 0 is known and adds nothing')
  assert.deepEqual(snap.usage.cacheRead, { status: 'unknown', value: null, observedSubtotal: 20 }, 'unknown bucket keeps observed subtotal')
  assert.deepEqual(snap.usage.cacheWrite, { status: 'unknown', value: null, observedSubtotal: 5 })
  assert.deepEqual(snap.usage.totalTokens, { status: 'known', value: 1999, observedSubtotal: 1999 })

  // 显式全 0 是 known 的零；从未有贡献事件是 unknown。
  book.apply({
    rootId: 'u2', agentId: 'u2', sessionId: 'su2', seq: 1, time: 0, type: 'assistant/message',
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
  })
  const zeros = book.snapshot('u2', 5)
  for (const key of [...TOKEN_BUCKETS, 'totalTokens']) {
    assert.deepEqual(zeros.usage[key], { status: 'known', value: 0, observedSubtotal: 0 }, `${key} explicit zero is known`)
  }

  book.apply({ rootId: 'u3', agentId: 'u3', sessionId: 'su3', seq: 1, time: 0, type: 'assistant/message', data: { text: 'no usage field' } })
  const noUsage = book.snapshot('u3', 5)
  assert.equal(noUsage.effectiveSteps, 1)
  unknownUsage(noUsage)
})

test('usage: attempts are separate from effectiveSteps; usage-less attempt marks buckets unknown', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'a1', agentId: 'a1', sessionId: 'sa1', seq: 1, time: 0, type: 'turn/start' })
  book.apply({ rootId: 'a1', agentId: 'a1', sessionId: 'sa1', seq: 2, time: 10, type: 'assistant/attempt', data: { error: 'rate limited' } })
  let snap = book.snapshot('a1', 20)
  assert.equal(snap.effectiveSteps, 0, 'a failed attempt is not an effective model step')
  assert.equal(snap.attempts, 1)
  unknownUsage(snap)

  // 随后的成功消息仍是有效步；但失败尝试缺 usage，四桶整桶 unknown，只保留已观测小计。
  book.apply({
    rootId: 'a1', agentId: 'a1', sessionId: 'sa1', seq: 3, time: 30, type: 'assistant/message',
    usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, totalTokens: 15 },
  })
  snap = book.snapshot('a1', 40)
  assert.equal(snap.effectiveSteps, 1)
  assert.equal(snap.attempts, 1)
  assert.deepEqual(snap.usage.input, { status: 'unknown', value: null, observedSubtotal: 10 })
  assert.deepEqual(snap.usage.output, { status: 'unknown', value: null, observedSubtotal: 5 })
  assert.deepEqual(snap.usage.cacheRead, { status: 'unknown', value: null, observedSubtotal: 0 })
  assert.deepEqual(snap.usage.totalTokens, { status: 'unknown', value: null, observedSubtotal: 15 })

  // 带顶层 usage 的尝试只计 attempts 与 token，不进 effectiveSteps。
  book.apply({
    rootId: 'a2', agentId: 'a2', sessionId: 'sa2', seq: 1, time: 0, type: 'assistant/attempt',
    usage: { input: 4, cacheRead: 0, cacheWrite: 0, output: 2, totalTokens: 6 },
  })
  const withUsage = book.snapshot('a2', 10)
  assert.equal(withUsage.effectiveSteps, 0)
  assert.equal(withUsage.attempts, 1)
  assert.deepEqual(withUsage.usage.input, { status: 'known', value: 4, observedSubtotal: 4 })
  assert.deepEqual(withUsage.usage.output, { status: 'known', value: 2, observedSubtotal: 2 })
  assert.deepEqual(withUsage.usage.totalTokens, { status: 'known', value: 6, observedSubtotal: 6 })
})

test('idempotency: sessionId+seq replay, eventId fallback, late events and observation completion', () => {
  const book = createBudgetBook()
  const start = { rootId: 'i1', agentId: 'i1', sessionId: 'si1', seq: 1, time: 8, type: 'turn/start' }
  book.apply(start)
  const message = {
    rootId: 'i1', agentId: 'i1', sessionId: 'si1', seq: 2, time: 10, type: 'assistant/message',
    usage: { input: 10, output: 5, totalTokens: 15 },
  }
  assert.equal(book.apply(message), true)
  assert.equal(book.apply(message), true, 'exact replay is still attributed to the recognized root')
  assert.equal(book.apply(structuredClone(message)), true)
  let snap = book.snapshot('i1', 20)
  assert.equal(snap.effectiveSteps, 1, 'replay never double-counts a step')
  assert.deepEqual(snap.usage.input, { status: 'known', value: 10, observedSubtotal: 10 })
  assert.deepEqual(snap.usage.output, { status: 'known', value: 5, observedSubtotal: 5 })
  assert.deepEqual(snap.usage.cacheRead, { status: 'unknown', value: null, observedSubtotal: 0 })
  assert.deepEqual(snap.usage.cacheWrite, { status: 'unknown', value: null, observedSubtotal: 0 })
  assert.deepEqual(snap.usage.totalTokens, { status: 'known', value: 15, observedSubtotal: 15 })

  // 重放带来更完整的 usage：只把先前 unknown 的桶补成 known，不覆盖已 known 的贡献。
  assert.equal(book.apply({
    rootId: 'i1', agentId: 'i1', sessionId: 'si1', seq: 2, time: 10, type: 'assistant/message',
    usage: { input: 999, cacheRead: 2, cacheWrite: 1, output: 888, totalTokens: 777 },
  }), true)
  snap = book.snapshot('i1', 30)
  assert.equal(snap.effectiveSteps, 1)
  assert.deepEqual(snap.usage.input, { status: 'known', value: 10, observedSubtotal: 10 }, 'known input contribution is not overwritten')
  assert.deepEqual(snap.usage.output, { status: 'known', value: 5, observedSubtotal: 5 })
  assert.deepEqual(snap.usage.cacheRead, { status: 'known', value: 2, observedSubtotal: 2 }, 'unknown -> known is observation completion')
  assert.deepEqual(snap.usage.cacheWrite, { status: 'known', value: 1, observedSubtotal: 1 })
  assert.deepEqual(snap.usage.totalTokens, { status: 'known', value: 15, observedSubtotal: 15 })

  // 迟到事件（seq 更小、时间更早）只补自己的贡献一次，并把墙钟起点前移。
  const late = {
    rootId: 'i1', agentId: 'i1', sessionId: 'si1', seq: 0, time: 4, type: 'assistant/message',
    usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2 },
  }
  assert.equal(book.apply(late), true)
  assert.equal(book.apply(late), true)
  snap = book.snapshot('i1', 30)
  assert.equal(snap.effectiveSteps, 2)
  assert.deepEqual(snap.usage.input, { status: 'known', value: 11, observedSubtotal: 11 })
  assert.deepEqual(snap.usage.output, { status: 'known', value: 6, observedSubtotal: 6 })
  assert.deepEqual(snap.usage.cacheRead, { status: 'known', value: 2, observedSubtotal: 2 })
  assert.deepEqual(snap.usage.cacheWrite, { status: 'known', value: 1, observedSubtotal: 1 })
  assert.deepEqual(snap.usage.totalTokens, { status: 'known', value: 17, observedSubtotal: 17 })
  assert.equal(snap.wallElapsedMs, 26, 'first observed work is now the late event at t=4')

  // 不同 session 的相同 seq 是不同事件。
  book.apply({ rootId: 'i1', agentId: 'i1', sessionId: 'si2', seq: 2, time: 12, type: 'assistant/message', usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 } })
  assert.equal(book.snapshot('i1', 31).effectiveSteps, 3)

  // 缺 seq 的非会话生命周期观察用显式 eventId 幂等。
  const lifecycle = { rootId: 'i1', eventId: 'deleg-1', time: 15, type: 'delegation/start', delegation: { runId: 'run-1' } }
  book.apply(lifecycle)
  book.apply(lifecycle)
  assert.equal(book.snapshot('i1', 31).delegations.started, 1)

  // 无 usage 的 attempt 重放补全后 unknown -> known，attempts 仍只算 1。
  const aBook = createBudgetBook()
  aBook.apply({ rootId: 'a', agentId: 'a', sessionId: 'sa', seq: 1, time: 0, type: 'assistant/attempt' })
  unknownUsage(aBook.snapshot('a', 1))
  const enriched = {
    rootId: 'a', agentId: 'a', sessionId: 'sa', seq: 1, time: 0, type: 'assistant/attempt',
    usage: { input: 7, cacheRead: 0, cacheWrite: 0, output: 3, totalTokens: 10 },
  }
  aBook.apply(enriched)
  aBook.apply(enriched)
  let aSnap = aBook.snapshot('a', 2)
  assert.equal(aSnap.attempts, 1)
  assert.equal(aSnap.effectiveSteps, 0)
  assert.deepEqual(aSnap.usage.input, { status: 'known', value: 7, observedSubtotal: 7 })
  assert.deepEqual(aSnap.usage.output, { status: 'known', value: 3, observedSubtotal: 3 })
  assert.deepEqual(aSnap.usage.cacheRead, { status: 'known', value: 0, observedSubtotal: 0 })
  assert.deepEqual(aSnap.usage.cacheWrite, { status: 'known', value: 0, observedSubtotal: 0 })
  assert.deepEqual(aSnap.usage.totalTokens, { status: 'known', value: 10, observedSubtotal: 10 })
  // 已知贡献不因再次重放而翻倍。
  aBook.apply(structuredClone(enriched))
  aSnap = aBook.snapshot('a', 3)
  assert.equal(aSnap.attempts, 1)
  assert.equal(aSnap.usage.input.value, 7)
})

test('thresholds: observe only records reached/exceeded/audit; unknown axes and totalTokens are not evaluated', () => {
  const config = resolveBudgetConfig({
    limits: { wallElapsedMs: 1000, effectiveSteps: 10, tokens: { input: 100, output: 50 } },
    thresholds: [0.5, 0.8, 1],
  })
  const book = createBudgetBook(config)
  book.apply({ rootId: 'T', agentId: 'T', sessionId: 'sT', seq: 1, time: 0, type: 'turn/start' })
  for (let index = 1; index <= 11; index += 1) {
    book.apply({
      rootId: 'T', agentId: 'T', sessionId: 'sT', seq: index + 1, time: index * 10, type: 'assistant/message',
      usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, totalTokens: 15 },
    })
    if (index === 4) {
      const early = book.snapshot('T', 45)
      assert.deepEqual(early.thresholds, { reached: [], exceeded: [], audit: [] }, 'below 50% records nothing')
    }
    if (index === 5) {
      const half = book.snapshot('T', 50)
      assert.deepEqual(half.thresholds.reached.map(entry => `${entry.axis}@${entry.threshold}`).sort(), [
        'effectiveSteps@0.5', 'tokens.input@0.5', 'tokens.output@0.5',
      ])
      assert.deepEqual(half.thresholds.exceeded, [])
      assert.deepEqual(half.thresholds.audit.map(entry => entry.kind), ['reached', 'reached', 'reached'], '50% only records, no message/rejection exists')
    }
  }
  assert.deepEqual(book.snapshot('T', 110).thresholds.exceeded.map(entry => entry.axis).sort(), ['effectiveSteps', 'tokens.input', 'tokens.output'])
  let snap = book.snapshot('T', 1000)
  // 四轴：steps / input / output 各 3 个 reached，墙钟 1000/1000 加 3 个。
  assert.equal(snap.thresholds.reached.length, 12)
  assert.equal(snap.thresholds.exceeded.length, 4)
  assert.equal(snap.thresholds.audit.length, 16)
  const stepHalf = snap.thresholds.reached.find(entry => entry.axis === 'effectiveSteps' && entry.threshold === 0.5)
  assert.deepEqual(stepHalf, { axis: 'effectiveSteps', threshold: 0.5, ratio: 0.5, value: 5, limit: 10, time: 50 })
  const wallHalf = snap.thresholds.reached.find(entry => entry.axis === 'wallElapsedMs' && entry.threshold === 0.5)
  assert.deepEqual(wallHalf, { axis: 'wallElapsedMs', threshold: 0.5, ratio: 1, value: 1000, limit: 1000, time: 1000 }, 'entry records the ratio at the evaluation point that first crossed the threshold')
  assert.equal(snap.thresholds.audit.filter(entry => entry.kind === 'reached').length, 12)
  assert.equal(snap.thresholds.audit.filter(entry => entry.kind === 'exceeded').length, 4)
  assert.equal(new Set(snap.thresholds.reached.map(entry => `${entry.axis}@${entry.threshold}`)).size, 12, 'each axis/threshold is recorded once per epoch')
  assert.equal(new Set(snap.thresholds.exceeded.map(entry => entry.axis)).size, 4)
  assert.ok(!snap.thresholds.reached.some(entry => entry.axis === 'tokens.cacheRead' || entry.axis === 'tokens.cacheWrite' || entry.axis === 'tokens.totalTokens'))

  // 再次评估或越过 100% 不重复追加；更早的评估点也不会让 reached 回退。
  const later = book.snapshot('T', 2000)
  assert.equal(later.thresholds.reached.length, 12)
  assert.equal(later.thresholds.exceeded.length, 4)
  const earlier = book.snapshot('T', 400)
  assert.equal(earlier.thresholds.reached.length, 12, 'reached marks only rise within an epoch')
  assert.ok(earlier.thresholds.reached.some(entry => entry.axis === 'wallElapsedMs' && entry.threshold === 0.5))
  assert.ok(!('messages' in snap) && !('reminders' in snap) && !('rejections' in snap), 'observe snapshot carries no outward action')

  // unknown 轴不评估；totalTokens 即使巨大也不参与阈值。
  const unknownBook = createBudgetBook({
    limits: { wallElapsedMs: null, effectiveSteps: null, tokens: { output: 100 } },
    thresholds: [0.5, 0.8, 1],
  })
  unknownBook.apply({ rootId: 'U', agentId: 'U', sessionId: 'sU', seq: 1, time: 0, type: 'turn/start' })
  unknownBook.apply({
    rootId: 'U', agentId: 'U', sessionId: 'sU', seq: 2, time: 10, type: 'assistant/message',
    usage: { input: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 100000 },
  })
  const unknownSnap = unknownBook.snapshot('U', 20)
  assert.equal(unknownSnap.usage.output.status, 'unknown')
  assert.deepEqual(unknownSnap.thresholds, { reached: [], exceeded: [], audit: [] })

  // 各桶独立：input known 达阈值，output unknown 不评估。
  const mixed = createBudgetBook({ limits: { wallElapsedMs: null, effectiveSteps: null, tokens: { input: 100, output: 100 } } })
  mixed.apply({ rootId: 'M', agentId: 'M', sessionId: 'sM', seq: 1, time: 0, type: 'assistant/message', usage: { input: 50, totalTokens: 50 } })
  const mixedSnap = mixed.snapshot('M', 10)
  assert.deepEqual(mixedSnap.thresholds.reached.map(entry => entry.axis), ['tokens.input'])
  assert.deepEqual(mixedSnap.thresholds.exceeded, [])
})

test('delegations: explicit started/terminal only; outcomes separated; missing terminal is not aborted', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'D', agentId: 'D', sessionId: 'sD', seq: 1, time: 0, type: 'turn/start' })
  const start1 = { rootId: 'D', type: 'delegation/start', eventId: 'ds1', time: 100, delegation: { runId: 'run1', agentId: 'child-1' } }
  assert.equal(book.apply(start1), true)
  assert.equal(book.apply(start1), true, 'replayed start counts once')
  book.apply({ rootId: 'D', type: 'delegation/started', eventId: 'ds2', time: 110, delegation: { runId: 'run2' } })
  book.apply({ rootId: 'D', type: 'delegation', eventId: 'ds3', time: 120, delegation: { kind: 'started', runId: 'run3' } })
  // guard 拒绝不是新委派，不计 started；也不是真实失败。
  book.apply({ rootId: 'D', agentId: 'D', sessionId: 'sD', seq: 2, time: 130, type: 'tool/result', status: 'rejected', data: { toolName: 'subagent', arguments: { prompt: 'x' }, error: 'budget' } })

  const end1 = { rootId: 'D', type: 'delegation/terminal', eventId: 'dt1', time: 200, delegation: { runId: 'run1', outcome: 'completed' } }
  book.apply(end1)
  book.apply(end1)
  book.apply({ rootId: 'D', type: 'delegation/end', eventId: 'dt2', time: 210, delegation: { runId: 'run2', stopReason: 'aborted' } })
  book.apply({ rootId: 'D', type: 'subagent/end', eventId: 'dt3', time: 220, delegation: { runId: 'run3', status: 'max-tokens' } })
  book.apply({ rootId: 'D', type: 'delegation/terminal', eventId: 'dt4', time: 230, delegation: { runId: 'run4' } })
  book.apply({ rootId: 'D', type: 'delegation', eventId: 'dt5', time: 240, delegation: { kind: 'terminal', runId: 'run5', status: 'refusal' } })
  book.apply({ rootId: 'D', type: 'delegation/terminal', eventId: 'dt6', time: 250, delegation: { runId: 'run6', stopReason: 'unknown-reason' } })

  const snap = book.snapshot('D', 300)
  assert.deepEqual(snap.delegations, { started: 3, completed: 1, errored: 4, aborted: 1 })
  assert.deepEqual(snap.failures, [], 'guard rejection is not real failure evidence')
  assert.deepEqual(snap.agents.map(agent => agent.id), ['D'], 'delegation start/end are not agent activeMs boundaries or extra agents')
  assert.equal(snap.rootActiveMs, 300, 'root turn interval is untouched by delegation events')

  // 只有 start、永远没有终态：不推断 aborted。
  const pending = createBudgetBook()
  pending.apply({ rootId: 'E', type: 'delegation/start', eventId: 'e1', time: 100, delegation: { runId: 'r1', agentId: 'child-x' } })
  let pendingSnap = pending.snapshot('E', 300)
  assert.deepEqual(pendingSnap.delegations, { started: 1, completed: 0, errored: 0, aborted: 0 })
  assert.equal(pendingSnap.wallElapsedMs, 200, 'delegation start is a work event for wall clock')
  assert.equal(pendingSnap.rootActiveMs, null, 'no status boundary for root -> active unknown')
  assert.equal(pendingSnap.agentActiveSum, null)
  assert.deepEqual(pendingSnap.agents, [])
})

test('active time: status/turn boundaries accumulate per agent; sum may exceed wall; unknown opening stays unknown', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'A', agentId: 'A', sessionId: 'sA', seq: 1, time: 1000, type: 'turn/start' })
  book.apply({
    rootId: 'A', agentId: 'A', sessionId: 'sA', seq: 2, time: 1100, type: 'assistant/message',
    usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2 },
  })
  assert.deepEqual(book.snapshot('A', 1600).agents, [{ id: 'A', active: true, activeMs: 600 }])
  book.apply({ rootId: 'A', agentId: 'A', sessionId: 'sA', seq: 3, time: 1300, type: 'turn/end' })
  book.apply({ rootId: 'A', type: 'delegation/start', eventId: 'dlg-1', time: 1400, delegation: { runId: 'r1', agentId: 'B-1' } })
  book.apply({ rootId: 'A', agentId: 'B-1', type: 'agent/status', eventId: 'b1-active', time: 1500, status: 'active' })
  book.apply({ rootId: 'A', agentId: 'B-2', type: 'agent/status', eventId: 'b2-active', time: 1700, status: 'running' })

  let snap = book.snapshot('A', 2000)
  assert.equal(snap.wallElapsedMs, 1000, 'wall runs from first work at t=1000 to evaluation point')
  assert.equal(snap.rootActiveMs, 300, 'root only active 1000..1300')
  assert.deepEqual(snap.agents, [
    { id: 'A', active: false, activeMs: 300 },
    { id: 'B-1', active: true, activeMs: 500 },
    { id: 'B-2', active: true, activeMs: 300 },
  ])
  assert.equal(snap.agentActiveSum, 1100, 'sum of agent active intervals is not wall clock')

  book.apply({ rootId: 'A', agentId: 'B-1', type: 'agent/status', eventId: 'b1-idle', time: 2100, status: 'inactive' })
  snap = book.snapshot('A', 2300)
  assert.equal(snap.wallElapsedMs, 1300)
  assert.equal(snap.rootActiveMs, 300)
  assert.deepEqual(snap.agents, [
    { id: 'A', active: false, activeMs: 300 },
    { id: 'B-1', active: false, activeMs: 600 },
    { id: 'B-2', active: true, activeMs: 600 },
  ])
  assert.equal(snap.agentActiveSum, 1500)
  assert.notEqual(snap.agentActiveSum, snap.wallElapsedMs)

  // 只有工作事件、从未见 status/turn 边界：开端未知 -> activeMs unknown，不冒充 0 或墙钟。
  book.apply({
    rootId: 'U', agentId: 'U', sessionId: 'sU', seq: 1, time: 100, type: 'assistant/message',
    usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2 },
  })
  snap = book.snapshot('U', 200)
  assert.equal(snap.wallElapsedMs, 100)
  assert.equal(snap.rootActiveMs, null)
  assert.equal(snap.agentActiveSum, null)
  assert.deepEqual(snap.agents, [{ id: 'U', active: null, activeMs: null }])
  book.apply({ rootId: 'U', agentId: 'U', type: 'agent/status', eventId: 'u-active', time: 150, status: 'active' })
  book.apply({ rootId: 'U', agentId: 'U', type: 'agent/status', eventId: 'u-idle', time: 250, status: 'idle' })
  snap = book.snapshot('U', 400)
  assert.equal(snap.rootActiveMs, null, 'once the opening is unknown the total stays unknown for the epoch')
  assert.deepEqual(snap.agents, [{ id: 'U', active: false, activeMs: null }])
  assert.equal(snap.agentActiveSum, null)

  // 明确边界下的零活跃是 known 0，与墙钟区分。
  book.apply({ rootId: 'Z0', agentId: 'Z0', sessionId: 'sZ0', seq: 1, time: 100, type: 'turn/start' })
  book.apply({ rootId: 'Z0', agentId: 'Z0', sessionId: 'sZ0', seq: 2, time: 100, type: 'turn/end' })
  snap = book.snapshot('Z0', 500)
  assert.equal(snap.wallElapsedMs, 400)
  assert.equal(snap.rootActiveMs, 0)
  assert.equal(snap.agentActiveSum, 0)
  assert.deepEqual(snap.agents, [{ id: 'Z0', active: false, activeMs: 0 }])

  // 闭合边界先于开端出现：同样未知。
  book.apply({ rootId: 'W', agentId: 'W', sessionId: 'sW', seq: 1, time: 100, type: 'turn/end' })
  snap = book.snapshot('W', 200)
  assert.equal(snap.wallElapsedMs, 100)
  assert.equal(snap.rootActiveMs, null)
  assert.deepEqual(snap.agents, [{ id: 'W', active: false, activeMs: null }])

  // 首个 status 就是 idle 等于闭合了开端未见的状态区间：保守记 unknown。
  book.apply({ rootId: 'I0', agentId: 'I0', type: 'agent/status', eventId: 'i0-idle', time: 100, status: 'idle' })
  assert.equal(book.snapshot('I0', 200).rootActiveMs, null)
})

test('active time: status and turn sources union independently; disposed force-closes every source; unknown opening stays unknown', () => {
  const book = createBudgetBook()
  const T0 = 1000
  const T1 = 1100
  const T2 = 1300
  const T3 = 1600

  // 宿主真实序列：status running(T0) -> turn/start(T1) -> turn/end(T2) -> idle(T3)。
  book.apply({ rootId: 'U1', agentId: 'U1', type: 'agent/status', eventId: 'u1-running', time: T0, status: 'running' })
  assert.deepEqual(book.snapshot('U1', T1).agents, [{ id: 'U1', active: true, activeMs: T1 - T0 }])
  book.apply({ rootId: 'U1', agentId: 'U1', sessionId: 'sU1', seq: 1, time: T1, type: 'turn/start' })
  assert.deepEqual(book.snapshot('U1', T1).agents, [{ id: 'U1', active: true, activeMs: T1 - T0 }],
    'turn/start while status is already open does not restart the aggregate interval')
  book.apply({ rootId: 'U1', agentId: 'U1', sessionId: 'sU1', seq: 2, time: T2, type: 'turn/end' })
  let snap = book.snapshot('U1', T2)
  assert.deepEqual(snap.agents, [{ id: 'U1', active: true, activeMs: T2 - T0 }],
    'turn/end closes only the turn source; status running keeps the agent active')
  assert.equal(snap.rootActiveMs, T2 - T0)
  assert.equal(snap.agentActiveSum, T2 - T0)
  book.apply({ rootId: 'U1', agentId: 'U1', type: 'agent/status', eventId: 'u1-idle', time: T3, status: 'idle' })
  snap = book.snapshot('U1', T3 + 500)
  assert.deepEqual(snap.agents, [{ id: 'U1', active: false, activeMs: T3 - T0 }],
    'only status idle closes the remaining source; total is T3-T0 and no longer grows')
  assert.equal(snap.rootActiveMs, T3 - T0)
  assert.equal(snap.agentActiveSum, T3 - T0)

  // turn-only 仍然只由 turn/start 与 turn/end 开闭。
  book.apply({ rootId: 'TURN', agentId: 'TURN', sessionId: 'sTURN', seq: 1, time: T0, type: 'turn/start' })
  book.apply({ rootId: 'TURN', agentId: 'TURN', sessionId: 'sTURN', seq: 2, time: T2, type: 'turn/end' })
  assert.deepEqual(book.snapshot('TURN', T3).agents, [{ id: 'TURN', active: false, activeMs: T2 - T0 }])

  // status 先关、turn 还开着：并集继续活跃，直到 turn/end 才闭合。
  book.apply({ rootId: 'OR', agentId: 'OR', type: 'agent/status', eventId: 'or-running', time: T0, status: 'running' })
  book.apply({ rootId: 'OR', agentId: 'OR', sessionId: 'sOR', seq: 1, time: T1, type: 'turn/start' })
  book.apply({ rootId: 'OR', agentId: 'OR', type: 'agent/status', eventId: 'or-idle', time: T2, status: 'idle' })
  assert.deepEqual(book.snapshot('OR', T2).agents, [{ id: 'OR', active: true, activeMs: T2 - T0 }])
  book.apply({ rootId: 'OR', agentId: 'OR', sessionId: 'sOR', seq: 2, time: T3, type: 'turn/end' })
  assert.deepEqual(book.snapshot('OR', T3).agents, [{ id: 'OR', active: false, activeMs: T3 - T0 }])

  // disposed 强制清空 status + turn 两个来源并闭合：缺 turn/end 也不会永活跃。
  book.apply({ rootId: 'D', agentId: 'D', type: 'agent/status', eventId: 'd-running', time: T0, status: 'running' })
  book.apply({ rootId: 'D', agentId: 'D', sessionId: 'sD', seq: 1, time: T1, type: 'turn/start' })
  assert.deepEqual(book.snapshot('D', 1200).agents, [{ id: 'D', active: true, activeMs: 200 }])
  book.apply({ rootId: 'D', agentId: 'D', type: 'agent/status', eventId: 'd-disposed', time: 1500, status: 'disposed' })
  snap = book.snapshot('D', 9000)
  assert.deepEqual(snap.agents, [{ id: 'D', active: false, activeMs: 500 }], 'disposed closes at T=1500 from the first opening at T0')
  assert.equal(snap.rootActiveMs, 500)
  assert.equal(snap.agentActiveSum, 500)

  // 并集不能把未知开端洗成 known：工作事件先到，随后两个来源都开闭，累计仍为 unknown。
  book.apply({
    rootId: 'X', agentId: 'X', sessionId: 'sX', seq: 1, time: 900, type: 'assistant/message',
    usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2 },
  })
  book.apply({ rootId: 'X', agentId: 'X', type: 'agent/status', eventId: 'x-running', time: 1000, status: 'running' })
  book.apply({ rootId: 'X', agentId: 'X', sessionId: 'sX', seq: 2, time: 1100, type: 'turn/start' })
  book.apply({ rootId: 'X', agentId: 'X', sessionId: 'sX', seq: 3, time: 1200, type: 'turn/end' })
  book.apply({ rootId: 'X', agentId: 'X', type: 'agent/status', eventId: 'x-idle', time: 1300, status: 'idle' })
  snap = book.snapshot('X', 1500)
  assert.deepEqual(snap.agents, [{ id: 'X', active: false, activeMs: null }])
  assert.equal(snap.rootActiveMs, null)
  assert.equal(snap.agentActiveSum, null)
})

test('failures: real failure fingerprints ignore volatile decorations but separate causes and arguments', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'F', agentId: 'F', sessionId: 'sF', seq: 1, time: 1000, type: 'turn/start' })
  let seq = 1
  const tool = (toolName, args, status, extra = {}) => {
    seq += 1
    return book.apply({
      rootId: 'F', agentId: 'F', sessionId: 'sF', seq, time: 1000 + seq * 10, type: 'tool/result', status,
      data: { toolName, arguments: args, ...extra },
    })
  }
  const shellArgs = { command: 'node --test', cwd: 'D:\\x' }
  tool('shell', shellArgs, 'failure', { error: 'Error: boom at 2026-12-19T10:00:00.123Z id 550e8400-e29b-41d4-a716-446655440000' })
  let snap = book.snapshot('F', 1100)
  assert.equal(snap.failures.length, 1)
  assert.equal(snap.failures[0].tool, 'shell')
  assert.equal(snap.failures[0].consecutive, 1)
  assert.equal(snap.failures[0].error, 'Error: boom at <timestamp> id <id>')
  assert.equal(snap.failures[0].firstTime, 1020)
  assert.equal(snap.failures[0].lastTime, 1020)
  const fpBoom = snap.failures[0].fingerprint
  assert.equal(typeof fpBoom, 'string')

  // 同一工具/参数/错误的易变装饰不同 -> 同一指纹、连续次数 +1。
  tool('shell', { cwd: 'D:\\x', command: 'node --test' }, 'failure', { error: 'Error: boom at 2026-12-20T11:22:33.000Z id 123e4567-e89b-12d3-a456-426614174000' })
  snap = book.snapshot('F', 1100)
  assert.equal(snap.failures.length, 1)
  assert.equal(snap.failures[0].fingerprint, fpBoom, 'timestamp / uuid / argument key order are normalized')
  assert.equal(snap.failures[0].consecutive, 2)
  assert.equal(snap.failures[0].firstTime, 1020)
  assert.equal(snap.failures[0].lastTime, 1030)

  // 同参数不同错误是不同指纹，旧指纹证据独立保留。
  tool('shell', shellArgs, 'failure', { error: 'Error: disk full' })
  snap = book.snapshot('F', 1100)
  assert.equal(snap.failures.length, 2)
  const fpDisk = snap.failures.find(entry => entry.error === 'Error: disk full').fingerprint
  assert.notEqual(fpDisk, fpBoom)
  assert.equal(snap.failures.find(entry => entry.fingerprint === fpBoom).consecutive, 2)

  // 同错误不同参数也是不同指纹。
  tool('shell', { command: 'node --version', cwd: 'D:\\x' }, 'failure', { error: 'Error: disk full' })
  snap = book.snapshot('F', 1100)
  assert.equal(snap.failures.length, 3)
  const fpDiskOtherArgs = snap.failures.find(entry => entry.arguments.includes('node --version')).fingerprint
  assert.notEqual(fpDiskOtherArgs, fpDisk)
  assert.equal(snap.failures.find(entry => entry.fingerprint === fpDisk).consecutive, 1)

  // 第三次同指纹失败只递增该指纹。
  tool('shell', { command: 'node --test', cwd: 'D:\\x' }, 'failure', { error: 'Error: boom at 2026-12-21T01:02:03Z id 0a1b2c3d4e5f6071' })
  snap = book.snapshot('F', 1100)
  assert.equal(snap.failures.find(entry => entry.fingerprint === fpBoom).consecutive, 3)
  assert.equal(snap.failures.length, 3)

  // 取消 / 策略拒绝 / 无法判断都不是真实失败：不增计数、不清零。
  const before = structuredClone(snap.failures)
  tool('shell', shellArgs, 'rejected', { error: 'blocked by policy' })
  tool('shell', shellArgs, 'cancelled')
  tool('shell', shellArgs, 'unknown')
  snap = book.snapshot('F', 1100)
  assert.deepEqual(snap.failures, before)

  // 真实成功只清同一工具 + 同一归一化参数的证据；无关调用不清零。
  tool('shell', shellArgs, 'success')
  snap = book.snapshot('F', 1100)
  assert.deepEqual(snap.failures.map(entry => entry.fingerprint), [fpDiskOtherArgs], 'boom and disk-full on the same invocation are cleared; other args remain')
  tool('shell', { command: 'echo hello', cwd: 'D:\\x' }, 'success')
  assert.deepEqual(book.snapshot('F', 1100).failures.map(entry => entry.fingerprint), [fpDiskOtherArgs], 'different args do not clear')
  tool('shell', { command: 'node --version', cwd: 'D:\\x' }, 'success')
  assert.deepEqual(book.snapshot('F', 1100).failures, [])

  // 取消/拒绝单独出现不会产生失败证据。
  const quiet = createBudgetBook()
  quiet.apply({ rootId: 'Q', agentId: 'Q', sessionId: 'sQ', seq: 1, time: 0, type: 'turn/start' })
  quiet.apply({ rootId: 'Q', agentId: 'Q', sessionId: 'sQ', seq: 2, time: 10, type: 'tool/result', status: 'rejected', data: { toolName: 'shell', arguments: { command: 'x' }, error: 'policy' } })
  quiet.apply({ rootId: 'Q', agentId: 'Q', sessionId: 'sQ', seq: 3, time: 20, type: 'tool/result', status: 'cancelled', data: { toolName: 'shell', arguments: { command: 'x' }, error: 'user cancelled' } })
  assert.deepEqual(quiet.snapshot('Q', 30).failures, [])
})

test('failures: distinct non-volatile error details stay distinct (no over-normalization)', () => {
  const book = createBudgetBook()
  let seq = 0
  const apply = (error) => {
    seq += 1
    book.apply({
      rootId: 'F', agentId: 'F', sessionId: 'sF', seq, time: seq * 10, type: 'tool/result', status: 'failure',
      data: { toolName: 'shell', arguments: { command: 'run' }, error },
    })
  }
  apply('exit code 3221225477')
  apply('exit code 3221225476')
  apply('exit code 3221225477')
  const snap = book.snapshot('F', 100)
  assert.equal(snap.failures.length, 2, 'decimal exit codes are not volatile identifiers')
  assert.deepEqual(snap.failures.map(entry => entry.error).sort(), ['exit code 3221225476', 'exit code 3221225477'])
  assert.equal(snap.failures.find(entry => entry.error === 'exit code 3221225477').consecutive, 2)
  assert.equal(snap.failures.find(entry => entry.error === 'exit code 3221225476').consecutive, 1)

  // 额外的显式完整指纹原样采用。
  book.apply({
    rootId: 'F', agentId: 'F', sessionId: 'sF', seq: 50, time: 500, type: 'tool/result', status: 'failure',
    data: { toolName: 'write', arguments: { path: 'a' }, error: 'EACCES', fingerprint: 'write|a|EACCES' },
  })
  assert.ok(book.snapshot('F', 600).failures.some(entry => entry.fingerprint === 'write|a|EACCES'))
})

test('failures: structured data.error keeps name/code/reason/message/error distinct even with identical surrounding text', () => {
  const book = createBudgetBook()
  let seq = 0
  const apply = ({ name = 'ToolError', code = 'EACCES', reason = 'permission denied', message = 'tool failed', error = 'failed' } = {}) => {
    seq += 1
    return book.apply({
      rootId: 'S', agentId: 'S', sessionId: 'sS', seq, time: seq * 10, type: 'tool/result', status: 'failure',
      data: { toolName: 'shell', arguments: { command: 'build' }, error: { name, code, reason, message, error } },
    })
  }
  apply({ reason: 'permission denied' })
  apply({ reason: 'read-only file system' })
  apply({ code: 'ENOSPC', reason: 'permission denied' })
  apply({ reason: 'permission denied' })
  let snap = book.snapshot('S', 100)
  assert.equal(snap.failures.length, 3, 'same tool + arguments + message/error text but different reason/code stay separate')
  const denied = snap.failures.find(entry => entry.error.includes('code=EACCES') && entry.error.includes('reason=permission denied'))
  const readOnly = snap.failures.find(entry => entry.error.includes('reason=read-only file system'))
  const noSpace = snap.failures.find(entry => entry.error.includes('code=ENOSPC'))
  assert.ok(denied && readOnly && noSpace)
  assert.equal(denied.consecutive, 2, 'same code + same reason repeats the same fingerprint')
  assert.equal(readOnly.consecutive, 1, 'same tool/args/code but different reason starts at 1')
  assert.equal(noSpace.consecutive, 1, 'same tool/args/reason but different code starts at 1')
  assert.notEqual(readOnly.fingerprint, denied.fingerprint)
  assert.notEqual(noSpace.fingerprint, denied.fingerprint)
  assert.ok(denied.error.includes('name=ToolError'))
  assert.ok(denied.error.includes('message=tool failed'))
  assert.ok(denied.error.includes('error=failed'))
})

test('collect: legal repeated reads only count in collect; timeoutStreak follows only explicit dispatch_collect results', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'C', agentId: 'C', sessionId: 'sC', seq: 1, time: 1000, type: 'turn/start' })
  let seq = 1
  const applyTool = (toolName, status, extra = {}) => {
    seq += 1
    return book.apply({
      rootId: 'C', agentId: 'C', sessionId: 'sC', seq, time: 1000 + seq * 10, type: 'tool/result', status,
      data: { toolName, ...extra },
    })
  }
  applyTool('read', 'failure', { arguments: { file: 'a.md' }, error: 'EIO' })
  applyTool('read', 'failure', { arguments: { file: 'a.md' }, error: 'EIO' })
  applyTool('wait_agent', 'failure', { arguments: { id: 'x' } })
  applyTool('job_output', 'failure', { arguments: { id: 'j' } })
  applyTool('dispatch_collect', 'failure', { arguments: {} })
  let snap = book.snapshot('C', 2000)
  assert.deepEqual(snap.failures, [], 'repeated reads never enter failure evidence')
  assert.deepEqual(snap.collect, {
    timeoutStreak: 0,
    reads: { read: 2, dispatch_collect: 1, wait_agent: 1, job_output: 1 },
    totalReads: 5,
  }, 'a failure without explicit timeout evidence does not fabricate a streak')

  applyTool('dispatch_collect', 'timeout', { arguments: {} })
  assert.equal(book.snapshot('C', 2000).collect.timeoutStreak, 1)
  applyTool('dispatch_collect', 'failure', { arguments: {}, timeout: true })
  assert.equal(book.snapshot('C', 2000).collect.timeoutStreak, 2)

  // 其它调用不清零：read、job_output、普通工具都不影响 collect streak。
  applyTool('read', 'success', { arguments: { file: 'a.md' } })
  applyTool('job_output', 'success', { arguments: { id: 'j' } })
  applyTool('shell', 'success', { arguments: { command: 'echo ok' } })
  snap = book.snapshot('C', 2000)
  assert.equal(snap.collect.timeoutStreak, 2)
  assert.deepEqual(snap.collect.reads, { read: 3, dispatch_collect: 3, wait_agent: 1, job_output: 2 })
  assert.equal(snap.collect.totalReads, 9)
  assert.deepEqual(snap.failures, [], 'successful shell without prior failure evidence stays empty')

  // 无法判断超时（failure 且无显式标记）只记结果，不改 streak。
  applyTool('dispatch_collect', 'failure', { arguments: {} })
  assert.equal(book.snapshot('C', 2000).collect.timeoutStreak, 2)

  // 明确非超时结果清零。
  applyTool('dispatch_collect', 'success', { arguments: {} })
  assert.equal(book.snapshot('C', 2000).collect.timeoutStreak, 0)
  applyTool('dispatch_collect', 'timeout', { arguments: {} })
  assert.equal(book.snapshot('C', 2000).collect.timeoutStreak, 1)
  applyTool('dispatch_collect', 'failure', { arguments: {}, timeout: false })
  assert.equal(book.snapshot('C', 2000).collect.timeoutStreak, 0)
  applyTool('dispatch_collect', 'timeout', { arguments: {} })
  assert.equal(book.snapshot('C', 2000).collect.timeoutStreak, 1)
  applyTool('dispatch_collect', 'cancelled', { arguments: {} })
  assert.equal(book.snapshot('C', 2000).collect.timeoutStreak, 0)

  snap = book.snapshot('C', 2000)
  assert.deepEqual(snap.collect, {
    timeoutStreak: 0,
    reads: { read: 3, dispatch_collect: 9, wait_agent: 1, job_output: 2 },
    totalReads: 15,
  })
  assert.deepEqual(snap.failures, [], 'collect timeouts are never real-failure fingerprints')
})

test('attribution: only explicit phase marks cost; unknown does not contaminate; ratio only when both sides known', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'P', agentId: 'P', sessionId: 'sP', seq: 1, time: 0, type: 'turn/start' })
  book.apply({
    rootId: 'P', agentId: 'P', sessionId: 'sP', seq: 2, time: 10, type: 'assistant/message', phase: 'implementation',
    usage: { input: 100, cacheRead: 10, cacheWrite: 5, output: 50, totalTokens: 999 },
  })
  let snap = book.snapshot('P', 20)
  assert.equal(snap.attribution.implementation.effectiveSteps, 1)
  assert.equal(snap.attribution.implementation.attempts, 0)
  assert.deepEqual(snap.attribution.implementation.usage.input, { status: 'known', value: 100, observedSubtotal: 100 })
  assert.deepEqual(snap.attribution.implementation.usage.cacheRead, { status: 'known', value: 10, observedSubtotal: 10 })
  assert.deepEqual(snap.attribution.implementation.usage.cacheWrite, { status: 'known', value: 5, observedSubtotal: 5 })
  assert.deepEqual(snap.attribution.implementation.usage.output, { status: 'known', value: 50, observedSubtotal: 50 })
  assert.deepEqual(snap.attribution.verification.usage.input, UNKNOWN_BUCKET)
  assert.deepEqual(snap.attribution.unknown.usage.input, UNKNOWN_BUCKET)
  assert.equal(snap.attribution.verificationToImplementationRatio, null, 'no verification cost observed yet')

  // 未标记消息只进 unknown，不按工具或文本猜实现/验证。
  book.apply({
    rootId: 'P', agentId: 'P', sessionId: 'sP', seq: 3, time: 20, type: 'assistant/message',
    usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 1000 },
  })
  snap = book.snapshot('P', 30)
  assert.equal(snap.attribution.unknown.effectiveSteps, 1)
  assert.deepEqual(snap.attribution.unknown.usage.input, { status: 'known', value: 1000, observedSubtotal: 1000 })
  assert.equal(snap.attribution.implementation.effectiveSteps, 1)
  assert.equal(snap.attribution.verification.effectiveSteps, 0)
  assert.equal(snap.attribution.verificationToImplementationRatio, null)

  // 显式验证消息：两侧四桶都 known 才有比值；用四桶之和，不用宿主 totalTokens。
  book.apply({
    rootId: 'P', agentId: 'P', sessionId: 'sP', seq: 4, time: 30, type: 'assistant/message', phase: 'verification',
    usage: { input: 40, cacheRead: 0, cacheWrite: 0, output: 10, totalTokens: 60 },
  })
  snap = book.snapshot('P', 40)
  assert.equal(snap.attribution.verification.effectiveSteps, 1)
  assert.deepEqual(snap.attribution.verification.usage.output, { status: 'known', value: 10, observedSubtotal: 10 })
  assert.equal(snap.attribution.verificationToImplementationRatio, 50 / 165)

  // 带 usage 的 attempt 进 attempts 与对应 phase 的 token，但不进 effectiveSteps。
  book.apply({
    rootId: 'P', agentId: 'P', sessionId: 'sP', seq: 5, time: 40, type: 'assistant/attempt', phase: 'verification',
    usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 5 },
  })
  snap = book.snapshot('P', 50)
  assert.equal(snap.attribution.verification.attempts, 1)
  assert.equal(snap.attribution.verification.effectiveSteps, 1)
  assert.deepEqual(snap.attribution.verification.usage.input, { status: 'known', value: 45, observedSubtotal: 45 })
  assert.equal(snap.attribution.verificationToImplementationRatio, 55 / 165)
  assert.equal(snap.effectiveSteps, 3)
  assert.equal(snap.attempts, 1)

  // 验证侧一条消息缺 cacheRead/cacheWrite -> 该侧 unknown，比值暂不可展示。
  const partial = {
    rootId: 'P', agentId: 'P', sessionId: 'sP', seq: 6, time: 50, type: 'assistant/message', phase: 'verification',
    usage: { input: 10, output: 5, totalTokens: 15 },
  }
  book.apply(partial)
  snap = book.snapshot('P', 60)
  assert.deepEqual(snap.attribution.verification.usage.cacheRead, { status: 'unknown', value: null, observedSubtotal: 0 })
  assert.deepEqual(snap.attribution.verification.usage.cacheWrite, { status: 'unknown', value: null, observedSubtotal: 0 })
  assert.deepEqual(snap.attribution.verification.usage.input, { status: 'known', value: 55, observedSubtotal: 55 })
  assert.equal(snap.attribution.verificationToImplementationRatio, null)

  // 重放补全同一事件的两个缺桶：unknown -> known，不重复计步；比值恢复。
  book.apply({
    rootId: 'P', agentId: 'P', sessionId: 'sP', seq: 6, time: 50, type: 'assistant/message', phase: 'verification',
    usage: { input: 10, cacheRead: 3, cacheWrite: 0, output: 5, totalTokens: 18 },
  })
  snap = book.snapshot('P', 70)
  assert.equal(snap.effectiveSteps, 4)
  assert.equal(snap.attribution.verification.effectiveSteps, 2)
  assert.equal(snap.attribution.verification.attempts, 1)
  assert.deepEqual(snap.attribution.verification.usage.cacheRead, { status: 'known', value: 3, observedSubtotal: 3 })
  assert.deepEqual(snap.attribution.verification.usage.cacheWrite, { status: 'known', value: 0, observedSubtotal: 0 })
  assert.deepEqual(snap.attribution.verification.usage.output, { status: 'known', value: 15, observedSubtotal: 15 })
  assert.equal(snap.attribution.verificationToImplementationRatio, 73 / 165, 'verification 55+3+0+15=73 over implementation 165; totalTokens ignored')
})

test('progress: only explicit evidence counts; artifact vs generic progress, late earlier evidence, no guessing from tool names', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'G', agentId: 'G', sessionId: 'sG', seq: 1, time: 0, type: 'turn/start' })
  book.apply({
    rootId: 'G', agentId: 'G', sessionId: 'sG', seq: 2, time: 100, type: 'assistant/message',
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
  })
  // 成功的 write 工具结果本身不是产物证据。
  book.apply({
    rootId: 'G', agentId: 'G', sessionId: 'sG', seq: 3, time: 150, type: 'tool/result', status: 'success',
    data: { toolName: 'write', arguments: { path: 'report.md' } },
  })
  assert.deepEqual(book.snapshot('G', 500).progress, {
    status: 'unknown', firstArtifactAt: null, firstArtifactBasis: null, lastProgressAt: null, lastProgressBasis: null,
  })

  // 任意事件显式携带 progress 证据（这里是 assistant/message）。
  book.apply({
    rootId: 'G', agentId: 'G', sessionId: 'sG', seq: 4, time: 200, type: 'assistant/message',
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
    progress: { basis: 'draft ready' },
  })
  assert.deepEqual(book.snapshot('G', 500).progress, {
    status: 'known', firstArtifactAt: null, firstArtifactBasis: null, lastProgressAt: 200, lastProgressBasis: 'draft ready',
  })

  book.apply({ rootId: 'G', agentId: 'G', eventId: 'p-art', time: 300, type: 'progress', progress: { kind: 'artifact', basis: 'report.md written' } })
  let snap = book.snapshot('G', 500)
  assert.deepEqual(snap.progress, {
    status: 'known', firstArtifactAt: 300, firstArtifactBasis: 'report.md written', lastProgressAt: 300, lastProgressBasis: 'report.md written',
  })

  // 迟到的更早产物证据把首个产物时间前移，但不覆盖更晚的最近进展。
  book.apply({ rootId: 'G', agentId: 'G', eventId: 'p-late', time: 250, type: 'progress', progress: { artifact: true, basis: 'patch delivered' } })
  snap = book.snapshot('G', 500)
  assert.equal(snap.progress.firstArtifactAt, 250)
  assert.equal(snap.progress.firstArtifactBasis, 'patch delivered')
  assert.equal(snap.progress.lastProgressAt, 300)
  assert.equal(snap.progress.lastProgressBasis, 'report.md written')

  // tool/result 上的显式 progress 证据，且 progress.at 可显式给出证据时间。
  book.apply({
    rootId: 'G', agentId: 'G', sessionId: 'sG', seq: 5, time: 350, type: 'tool/result', status: 'success',
    data: { toolName: 'write', arguments: { path: 'notes.md' } },
    progress: { basis: 'notes deliverable', artifact: true, at: 360 },
  })
  snap = book.snapshot('G', 500)
  assert.deepEqual(snap.progress, {
    status: 'known', firstArtifactAt: 250, firstArtifactBasis: 'patch delivered', lastProgressAt: 360, lastProgressBasis: 'notes deliverable',
  })
  // 时间流逝不产生新进展；证据缺失字段保持 unknown/null。
  assert.deepEqual(book.snapshot('G', 10000).progress, snap.progress)

  // 不以事件时间自动推断进展：没有 progress 证据的普通消息不改变任何进展字段。
  book.apply({
    rootId: 'G', agentId: 'G', sessionId: 'sG', seq: 6, time: 400, type: 'assistant/message',
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 }, data: { text: 'done' },
  })
  assert.deepEqual(book.snapshot('G', 500).progress, snap.progress)
})

test('requirements: explicit binding only, future events only, independent ledgers, isolation and rebind', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'R1', agentId: 'R1', sessionId: 'sR1', seq: 1, time: 0, type: 'turn/start' })
  book.apply({
    rootId: 'R1', agentId: 'R1', sessionId: 'sR1', seq: 2, time: 10, type: 'assistant/message',
    usage: { input: 10, cacheRead: 1, cacheWrite: 0, output: 5, totalTokens: 16 },
  })
  assert.equal(book.snapshotRequirement('req-A', 20), null, 'never bound -> null')
  const treeBefore = book.snapshot('R1', 20)

  assert.equal(book.bindRequirement('R1', 'req-A'), 'req-A', 'returns the requirement snapshot key')
  assert.equal(book.snapshotRequirement('req-A', 20), null, 'bound but no events yet -> null')
  let tree = book.snapshot('R1', 20)
  assert.equal(tree.requirementId, 'req-A')
  assert.deepEqual(tree.interventions, [{ kind: 'bind', time: 10, requirementId: 'req-A', previousRequirementId: null }])
  assert.deepEqual(tree.usage, treeBefore.usage, 'binding never backfills history observed before the bind')
  assert.equal(tree.effectiveSteps, 1)
  assert.equal(book.bindRequirement('R1', 'req-A'), 'req-A')
  assert.equal(book.snapshot('R1', 20).interventions.length, 1, 'idempotent bind does not duplicate audit')

  // 绑定后到达的事件同时进入 tree 与 requirement 两本账本。
  book.apply({
    rootId: 'R1', agentId: 'R1', sessionId: 'sR1', seq: 3, time: 20, type: 'assistant/message',
    usage: { input: 20, cacheRead: 2, cacheWrite: 1, output: 5, totalTokens: 28 },
  })
  let req = book.snapshotRequirement('req-A', 30)
  assert.deepEqual(req.scope, { kind: 'requirement', id: 'req-A' })
  assert.equal(req.epoch, 1)
  assert.equal(req.coverage, 'observed-only')
  assert.equal(req.effectiveSteps, 1, 'requirement counts only post-bind events')
  assert.equal(req.attempts, 0)
  assert.deepEqual(req.usage.input, { status: 'known', value: 20, observedSubtotal: 20 })
  assert.deepEqual(req.usage.cacheRead, { status: 'known', value: 2, observedSubtotal: 2 })
  assert.deepEqual(req.usage.cacheWrite, { status: 'known', value: 1, observedSubtotal: 1 })
  assert.deepEqual(req.usage.output, { status: 'known', value: 5, observedSubtotal: 5 })
  assert.deepEqual(req.usage.totalTokens, { status: 'known', value: 28, observedSubtotal: 28 })
  assert.equal(req.wallElapsedMs, 10, 'requirement wall starts at its first observed post-bind work')
  assert.equal(req.rootActiveMs, null, 'rootActiveMs is a tree-root measure; requirement view reports null')
  tree = book.snapshot('R1', 30)
  assert.equal(tree.effectiveSteps, 2)
  assert.deepEqual(tree.usage.input, { status: 'known', value: 30, observedSubtotal: 30 })
  assert.deepEqual(tree.usage.totalTokens, { status: 'known', value: 44, observedSubtotal: 44 })
  assert.equal(tree.wallElapsedMs, 30)
  assert.equal(tree.rootActiveMs, 30)

  // 未绑定树绝不猜归属：不建需求视图、不改已绑定需求。
  book.apply({
    rootId: 'R3', agentId: 'R3', sessionId: 'sR3', seq: 1, time: 40, type: 'assistant/message',
    usage: { input: 999, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 999 },
  })
  assert.equal(book.snapshotRequirement('R3', 50), null)
  req = book.snapshotRequirement('req-A', 50)
  assert.equal(req.effectiveSteps, 1)
  assert.deepEqual(req.usage.input, { status: 'known', value: 20, observedSubtotal: 20 })
  assert.equal(book.snapshot('R3', 50).effectiveSteps, 1)
  assert.equal(book.snapshot('R3', 50).usage.input.value, 999)

  // 第二个 root 显式绑定到同一 requirement：需求聚合两棵树，各自 tree 仍隔离。
  assert.equal(book.bindRequirement('R2', 'req-A'), 'req-A')
  book.apply({ rootId: 'R2', agentId: 'R2', sessionId: 'sR2', seq: 1, time: 100, type: 'turn/start' })
  book.apply({
    rootId: 'R2', agentId: 'R2', sessionId: 'sR2', seq: 2, time: 110, type: 'assistant/message',
    usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 5 },
  })
  req = book.snapshotRequirement('req-A', 120)
  assert.equal(req.effectiveSteps, 2)
  assert.deepEqual(req.usage.input, { status: 'known', value: 25, observedSubtotal: 25 })
  assert.deepEqual(req.usage.cacheRead, { status: 'known', value: 2, observedSubtotal: 2 })
  assert.deepEqual(req.usage.cacheWrite, { status: 'known', value: 1, observedSubtotal: 1 })
  assert.deepEqual(req.usage.output, { status: 'known', value: 5, observedSubtotal: 5 })
  assert.deepEqual(req.usage.totalTokens, { status: 'known', value: 33, observedSubtotal: 33 })
  let r2 = book.snapshot('R2', 120)
  assert.equal(r2.effectiveSteps, 1)
  assert.deepEqual(r2.usage.input, { status: 'known', value: 5, observedSubtotal: 5 })
  assert.equal(r2.requirementId, 'req-A')
  let r1 = book.snapshot('R1', 120)
  assert.equal(r1.effectiveSteps, 2)
  assert.equal(r1.effectiveSteps + r2.effectiveSteps, req.effectiveSteps + 1, 'R1 pre-bind step is in tree only; requirement holds R1 post-bind + R2')
  assert.equal(book.snapshot('R3', 120).effectiveSteps, 1)

  // 重绑：R1 后续只进 req-B；旧需求账本保留历史且不再增长；审计记录前后键。
  assert.equal(book.bindRequirement('R1', 'req-B'), 'req-B')
  tree = book.snapshot('R1', 120)
  assert.equal(tree.requirementId, 'req-B')
  assert.deepEqual(tree.interventions[1], { kind: 'rebind', time: 20, requirementId: 'req-B', previousRequirementId: 'req-A' })
  assert.equal(book.snapshotRequirement('req-B', 120), null)
  book.apply({
    rootId: 'R1', agentId: 'R1', sessionId: 'sR1', seq: 4, time: 130, type: 'assistant/message',
    usage: { input: 7, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 7 },
  })
  assert.equal(book.snapshot('R1', 140).effectiveSteps, 3)
  const reqA = book.snapshotRequirement('req-A', 140)
  assert.equal(reqA.effectiveSteps, 2, 'req-A no longer receives R1 events after rebind')
  assert.deepEqual(reqA.usage.input, { status: 'known', value: 25, observedSubtotal: 25 })
  const reqB = book.snapshotRequirement('req-B', 140)
  assert.equal(reqB.effectiveSteps, 1)
  assert.deepEqual(reqB.usage.input, { status: 'known', value: 7, observedSubtotal: 7 })
  assert.equal(reqB.epoch, 1)
})

test('requirements: empty ids throw readable errors; tree and requirement key spaces do not collide', () => {
  const book = createBudgetBook()
  assert.throws(() => book.bindRequirement('R', ''), /requirement id must be a non-empty string/)
  assert.throws(() => book.bindRequirement('R', '   '), /requirement id must be a non-empty string/)
  assert.throws(() => book.bindRequirement('R', undefined), /requirement id must be a non-empty string/)
  assert.throws(() => book.bindRequirement('R', 42), /requirement id must be a non-empty string/)
  assert.throws(() => book.bindRequirement('', 'req'), /non-empty rootId/)
  assert.throws(() => book.bindRequirement('   ', 'req'), /non-empty rootId/)
  assert.throws(() => book.bindRequirement(undefined, 'req'), /non-empty rootId/)

  book.apply({ rootId: 'R', agentId: 'R', sessionId: 'sR', seq: 1, time: 0, type: 'turn/start' })
  assert.equal(book.bindRequirement('R', 'shared'), 'shared')
  book.apply({
    rootId: 'R', agentId: 'R', sessionId: 'sR', seq: 2, time: 10, type: 'assistant/message',
    usage: { input: 3, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 3 },
  })
  // 一个 rootId 恰好等于需求 id：它是另一棵未绑定的树，不得串入需求账本。
  book.apply({
    rootId: 'shared', agentId: 'shared', sessionId: 'sX', seq: 1, time: 20, type: 'assistant/message',
    usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 100 },
  })
  assert.equal(book.snapshot('shared', 30).effectiveSteps, 1)
  assert.deepEqual(book.snapshot('shared', 30).usage.input, { status: 'known', value: 100, observedSubtotal: 100 })
  assert.equal(book.snapshot('shared', 30).requirementId, null)
  const req = book.snapshotRequirement('shared', 30)
  assert.equal(req.effectiveSteps, 1)
  assert.deepEqual(req.usage.input, { status: 'known', value: 3, observedSubtotal: 3 })
})

test('requirements: bind before any event is audited internally, stays null externally, refuses reset, then materializes both ledgers', () => {
  const book = createBudgetBook()
  assert.equal(book.bindRequirement('R0', 'req-empty'), 'req-empty')
  assert.equal(book.snapshot('R0', 100), null, 'bound tree with zero applied events exposes no snapshot')
  assert.equal(book.snapshotRequirement('req-empty', 100), null, 'bound requirement with zero applied events remains null')
  assert.equal(book.reset('R0', { now: 100, reason: 'nothing observed yet' }), null, 'reset on a bound-but-empty tree returns null')
  assert.equal(book.reset('R0', { now: 100 }), null, 'empty reset short-circuits before mutating or validating the reason')
  assert.equal(book.bindRequirement('R0', 'req-empty'), 'req-empty')
  assert.equal(book.snapshot('R0', 110), null, 'idempotent bind still shows no account before events')

  // 首个事件物化可见账：epoch 未被空 reset 推进，绑定与 bind 审计都保留。
  assert.equal(book.apply({
    rootId: 'R0', agentId: 'R0', sessionId: 'sR0', seq: 1, time: 120, type: 'assistant/message',
    usage: { input: 4, cacheRead: 0, cacheWrite: 0, output: 2, totalTokens: 6 },
  }), true)
  const tree = book.snapshot('R0', 200)
  assert.ok(tree)
  assert.equal(tree.epoch, 1, 'refused empty reset did not bump the epoch')
  assert.equal(tree.requirementId, 'req-empty')
  assert.equal(tree.effectiveSteps, 1)
  assert.deepEqual(tree.usage.input, { status: 'known', value: 4, observedSubtotal: 4 })
  assert.deepEqual(tree.interventions, [{ kind: 'bind', time: null, requirementId: 'req-empty', previousRequirementId: null }],
    'bind audit is preserved and becomes visible with the first materialized snapshot')

  const requirement = book.snapshotRequirement('req-empty', 200)
  assert.ok(requirement)
  assert.deepEqual(requirement.scope, { kind: 'requirement', id: 'req-empty' })
  assert.equal(requirement.epoch, 1)
  assert.equal(requirement.effectiveSteps, 1)
  assert.deepEqual(requirement.usage.input, { status: 'known', value: 4, observedSubtotal: 4 })
  assert.deepEqual(requirement.usage.output, { status: 'known', value: 2, observedSubtotal: 2 })
  assert.equal(requirement.wallElapsedMs, 80)
})

test('reset: new epoch clears counts/thresholds/failures/collect/progress, audits reason, keeps idempotency and binding', () => {
  const config = resolveBudgetConfig({
    limits: { wallElapsedMs: 1000, effectiveSteps: 2, tokens: { input: 100 } },
    thresholds: [0.5, 0.8, 1],
  })
  const book = createBudgetBook(config)
  const base = { rootId: 'Z', agentId: 'Z', sessionId: 'sZ' }
  book.apply({ ...base, seq: 1, time: 1000, type: 'turn/start' })
  book.apply({ ...base, seq: 2, time: 1100, type: 'assistant/message', usage: { input: 50, cacheRead: 1, cacheWrite: 2, output: 10, totalTokens: 63 } })
  book.apply({ ...base, seq: 3, time: 1200, type: 'assistant/attempt', usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 } })
  book.apply({ ...base, seq: 4, time: 1300, type: 'tool/result', status: 'failure', data: { toolName: 'shell', arguments: { command: 'bad' }, error: 'E1' } })
  book.apply({ ...base, seq: 5, time: 1400, type: 'tool/result', status: 'timeout', data: { toolName: 'dispatch_collect' } })
  book.apply({ rootId: 'Z', type: 'delegation/start', eventId: 'z-d1', time: 1500, delegation: { runId: 'zrun' } })
  book.apply({
    ...base, seq: 6, time: 1600, type: 'tool/result', status: 'success',
    data: { toolName: 'read', arguments: { file: 'a' } }, progress: { artifact: true, basis: 'report.md written' },
  })
  book.apply({ ...base, seq: 7, time: 1700, type: 'turn/end' })

  let before = book.snapshot('Z', 2000)
  assert.equal(before.epoch, 1)
  assert.equal(before.wallElapsedMs, 1000)
  assert.equal(before.rootActiveMs, 700)
  assert.equal(before.effectiveSteps, 1)
  assert.equal(before.attempts, 1)
  assert.deepEqual(before.usage.input, { status: 'known', value: 50, observedSubtotal: 50 })
  assert.deepEqual(before.usage.totalTokens, { status: 'known', value: 63, observedSubtotal: 63 })
  assert.equal(before.failures.length, 1)
  assert.equal(before.failures[0].tool, 'shell')
  assert.equal(before.failures[0].consecutive, 1)
  assert.equal(before.collect.timeoutStreak, 1)
  assert.deepEqual(before.collect.reads, { read: 1, dispatch_collect: 1, wait_agent: 0, job_output: 0 })
  assert.equal(before.delegations.started, 1)
  assert.equal(before.progress.firstArtifactAt, 1600)
  assert.equal(before.progress.lastProgressBasis, 'report.md written')
  const reachedBefore = before.thresholds.reached.map(entry => `${entry.axis}@${entry.threshold}`).sort()
  assert.deepEqual(reachedBefore, [
    'effectiveSteps@0.5', 'tokens.input@0.5', 'wallElapsedMs@0.5', 'wallElapsedMs@0.8', 'wallElapsedMs@1',
  ])
  assert.deepEqual(before.thresholds.exceeded.map(entry => entry.axis), ['wallElapsedMs'])
  assert.deepEqual(before.interventions, [])

  const reset = book.reset('Z', { now: 2000, reason: '  user requested fresh epoch  ' })
  assert.deepEqual(reset.scope, { kind: 'tree', id: 'Z' })
  assert.equal(reset.epoch, 2)
  assert.equal(reset.coverage, 'observed-only')
  assert.equal(reset.effectiveSteps, 0)
  assert.equal(reset.attempts, 0)
  unknownUsage(reset)
  assert.deepEqual(reset.delegations, { started: 0, completed: 0, errored: 0, aborted: 0 })
  assert.deepEqual(reset.failures, [])
  assert.deepEqual(reset.collect, {
    timeoutStreak: 0, reads: { read: 0, dispatch_collect: 0, wait_agent: 0, job_output: 0 }, totalReads: 0,
  })
  assert.deepEqual(reset.progress, {
    status: 'unknown', firstArtifactAt: null, firstArtifactBasis: null, lastProgressAt: null, lastProgressBasis: null,
  })
  assert.deepEqual(reset.thresholds, { reached: [], exceeded: [], audit: [] })
  assert.deepEqual(reset.agents, [])
  assert.equal(reset.wallElapsedMs, null)
  assert.equal(reset.rootActiveMs, null)
  assert.equal(reset.agentActiveSum, null)
  assert.equal(reset.attribution.implementation.effectiveSteps, 0)
  assert.equal(reset.attribution.verificationToImplementationRatio, null)
  assert.equal(reset.requirementId, null)
  assert.deepEqual(reset.interventions, [
    { kind: 'reset', time: 2000, reason: 'user requested fresh epoch', fromEpoch: 1, toEpoch: 2 },
  ])
  assert.equal(book.snapshot('Z', 2500), null, 'reset clears appliedCount: an epoch with no observed event has no visible snapshot')

  // 旧 epoch 事件的重放（已见身份）不灌回新 epoch。
  const replay = book.apply({ ...base, seq: 2, time: 1100, type: 'assistant/message', usage: { input: 50, cacheRead: 1, cacheWrite: 2, output: 10, totalTokens: 63 } })
  assert.equal(replay, true, 'still attributed to the recognized root')
  assert.equal(book.snapshot('Z', 2500), null, 'old-epoch replay does not materialize the new epoch')
  // reset 前发生、reset 后才到达的旧事件也不计入新 epoch。
  book.apply({ ...base, seq: 8, time: 1500, type: 'tool/result', status: 'failure', data: { toolName: 'shell', arguments: { command: 'late old' }, error: 'old' } })
  assert.equal(book.snapshot('Z', 2500), null, 'late pre-reset event does not materialize the new epoch')

  // 新 epoch 从自己的首个工作事件重新计时与累计。
  book.apply({ ...base, seq: 9, time: 2100, type: 'turn/start' })
  book.apply({ ...base, seq: 10, time: 2200, type: 'assistant/message', usage: { input: 7, cacheRead: 0, cacheWrite: 0, output: 2, totalTokens: 9 } })
  const after = book.snapshot('Z', 2300)
  assert.equal(after.epoch, 2)
  assert.equal(after.wallElapsedMs, 200)
  assert.equal(after.rootActiveMs, 200)
  assert.equal(after.agentActiveSum, 200)
  assert.equal(after.effectiveSteps, 1)
  assert.equal(after.attempts, 0)
  assert.deepEqual(after.usage.input, { status: 'known', value: 7, observedSubtotal: 7 })
  assert.deepEqual(after.usage.output, { status: 'known', value: 2, observedSubtotal: 2 })
  assert.deepEqual(after.usage.totalTokens, { status: 'known', value: 9, observedSubtotal: 9 })
  assert.deepEqual(after.failures, [])
  assert.equal(after.collect.timeoutStreak, 0)
  assert.deepEqual(after.progress, {
    status: 'unknown', firstArtifactAt: null, firstArtifactBasis: null, lastProgressAt: null, lastProgressBasis: null,
  })
  assert.deepEqual(after.thresholds.reached.map(entry => `${entry.axis}@${entry.threshold}`), ['effectiveSteps@0.5'], 'thresholds re-arm in the new epoch')
  assert.deepEqual(after.thresholds.exceeded, [])
  assert.equal(after.interventions.length, 1, 'reset audit survives into the new epoch snapshot')
  assert.deepEqual(after.interventions[0], { kind: 'reset', time: 2000, reason: 'user requested fresh epoch', fromEpoch: 1, toEpoch: 2 })

  // 缺少原因不静默 reset，也不改动当前 epoch。
  assert.throws(() => book.reset('Z', { now: 2400 }), /reset requires a non-empty reason/)
  assert.throws(() => book.reset('Z', { now: 2400, reason: '   ' }), /reset requires a non-empty reason/)
  assert.equal(book.snapshot('Z', 2400).epoch, 2)
  assert.equal(book.snapshot('Z', 2400).effectiveSteps, 1)
})

test('reset: bound requirement ledger is independent and survives a tree reset', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'B', agentId: 'B', sessionId: 'sB', seq: 1, time: 0, type: 'turn/start' })
  assert.equal(book.bindRequirement('B', 'req-B'), 'req-B')
  book.apply({ rootId: 'B', agentId: 'B', sessionId: 'sB', seq: 2, time: 10, type: 'assistant/message', usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 5 } })
  assert.equal(book.snapshotRequirement('req-B', 20).effectiveSteps, 1)

  const afterReset = book.reset('B', { now: 20, reason: 'restart work' })
  assert.equal(afterReset.epoch, 2)
  assert.equal(afterReset.effectiveSteps, 0)
  assert.equal(afterReset.requirementId, 'req-B', 'explicit binding is not lost on reset')
  assert.ok(afterReset.interventions.some(entry => entry.kind === 'reset'))
  const reqAfterReset = book.snapshotRequirement('req-B', 20)
  assert.equal(reqAfterReset.effectiveSteps, 1, 'requirement ledger is independent of tree reset')
  assert.deepEqual(reqAfterReset.usage.input, { status: 'known', value: 5, observedSubtotal: 5 })

  book.apply({ rootId: 'B', agentId: 'B', sessionId: 'sB', seq: 3, time: 30, type: 'assistant/message', usage: { input: 7, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 7 } })
  const tree = book.snapshot('B', 40)
  assert.equal(tree.epoch, 2)
  assert.equal(tree.effectiveSteps, 1)
  assert.deepEqual(tree.usage.input, { status: 'known', value: 7, observedSubtotal: 7 })
  const req = book.snapshotRequirement('req-B', 40)
  assert.equal(req.epoch, 1)
  assert.equal(req.effectiveSteps, 2)
  assert.deepEqual(req.usage.input, { status: 'known', value: 12, observedSubtotal: 12 })
})

test('dispose: releases one tree or all memory without touching other scopes', () => {
  const book = createBudgetBook()
  book.apply({ rootId: 'A', agentId: 'A', sessionId: 'sA', seq: 1, time: 0, type: 'turn/start' })
  assert.equal(book.bindRequirement('A', 'req-A'), 'req-A')
  book.apply({ rootId: 'A', agentId: 'A', sessionId: 'sA', seq: 2, time: 10, type: 'assistant/message', usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 5 } })
  book.apply({ rootId: 'B', agentId: 'B', sessionId: 'sB', seq: 1, time: 0, type: 'turn/start' })
  assert.equal(book.bindRequirement('B', 'req-B'), 'req-B')
  book.apply({ rootId: 'B', agentId: 'B', sessionId: 'sB', seq: 2, time: 10, type: 'assistant/message', usage: { input: 8, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 8 } })
  assert.equal(book.snapshotRequirement('req-A', 20).effectiveSteps, 1)
  assert.equal(book.snapshotRequirement('req-B', 20).effectiveSteps, 1)

  book.dispose('A')
  assert.equal(book.snapshot('A', 20), null)
  assert.equal(book.snapshot('B', 20).effectiveSteps, 1)
  assert.equal(book.snapshotRequirement('req-A', 20).effectiveSteps, 1, 'requirement ledger memory remains after its tree is released')
  assert.equal(book.snapshotRequirement('req-B', 20).effectiveSteps, 1)

  // 释放后的 root 再来事件会重新起账；旧绑定已移除，不再路由到 req-A。
  book.apply({ rootId: 'A', agentId: 'A', sessionId: 'sA', seq: 3, time: 30, type: 'assistant/message', usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 1 } })
  const fresh = book.snapshot('A', 40)
  assert.equal(fresh.epoch, 1)
  assert.equal(fresh.effectiveSteps, 1)
  assert.deepEqual(fresh.usage.input, { status: 'known', value: 1, observedSubtotal: 1 })
  assert.equal(fresh.requirementId, null)
  assert.equal(book.snapshotRequirement('req-A', 40).effectiveSteps, 1, 'req-A did not receive the event after dispose removed the binding')

  book.dispose('missing')
  book.dispose()
  assert.equal(book.snapshot('A', 50), null)
  assert.equal(book.snapshot('B', 50), null)
  assert.equal(book.snapshotRequirement('req-A', 50), null)
  assert.equal(book.snapshotRequirement('req-B', 50), null)
  assert.equal(book.bindRequirement('A', 'req-new'), 'req-new', 'book stays usable after dispose all')
  assert.equal(book.snapshotRequirement('req-new', 50), null)
})
