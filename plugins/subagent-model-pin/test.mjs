// Offline regression for plugin.mjs / client.js / package.json — no DSH process.
//
//   node test.mjs
//
// 0.6.0 contract (spec 2026-12-13-dsh-0.3-plugin-compatibility-design.md §5):
//   - the official `subagentModelSelection.defaultRoute()` is the only routing
//     source; plain `subagent` children are never intercepted or re-selected;
//   - the plugin keeps only the subagent_fork / workflow / unrecorded
//     continuation fallbacks plus the top-level `sandbox` narrowing;
//   - 0.8.0: dispatch-protocol's model-selectable tools (`subagent_exec`,
//     `subagent_readonly`, `subagent_spike`) are official-owned like `subagent`:
//     matching parent `tool/call` keeps the creation route without reading
//     `defaultRoute()` or warning when no official default is set;
//   - the retired route config fields still load, warn once, and never drive a
//     route; `select()` carries provider+model only.
//
// The harness fakes the extension points the plugin uses: `agent/created`,
// `ctx.logger`, the optional `subagentModelSelection` service, `sessions`
// (`session.snapshotEvents()` / `requestHeader()`), `llm.listProviders()` and
// the per-agent AgentModel (`current()` / `select()`). Every config goes
// through the real schemastery `Config`, so volatile references are exercised.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as plugin from './plugin.mjs'

/** The route the official subagent setting reports. */
const DEFAULT_ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' }
/** The route the parent session requested (the child's inherited default). */
const PARENT_ROUTE = { provider: 'parent-provider', model: 'parent-model' }
/** A distinct official default, used where "different from parent" matters. */
const OTHER_ROUTE = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }

const PLUGIN_ROOT = new URL('./', import.meta.url)

/**
 * Fake AgentModel: `current()` projects `pending ?? lastUsed ?? creation options`
 * and `select()` appends a durable `model/selection` event.
 * @param options - creation-time route.
 * @param recorded - an already-recorded selection (resume).
 * @param append - sink for appended events.
 */
function createAgentModel({ options, recorded, append }) {
  let pending = recorded === undefined ? null : { ...recorded }
  let lastUsed = null
  let selectCalls = 0
  return {
    get selectCalls() {
      return selectCalls
    },
    current() {
      const recordedSelection = pending ?? lastUsed
      if (recordedSelection !== null) return { ...recordedSelection }
      if (typeof options?.provider === 'string' && typeof options.model === 'string') return { ...options }
      return undefined
    },
    select(next) {
      selectCalls += 1
      const chosen = { provider: next.provider, model: next.model }
      if (next.reasoningEffort !== undefined) chosen.reasoningEffort = next.reasoningEffort
      const previous = pending ?? lastUsed
      if (previous !== null && previous.provider === chosen.provider
        && previous.model === chosen.model && previous.reasoningEffort === chosen.reasoningEffort) return
      pending = chosen
      append('model/selection', chosen)
    },
  }
}

/**
 * Build a fake host context around the plugin.
 * @param rawConfig - plugin config, validated through the real `Config` schema.
 * @param options - `route`: what defaultRoute() returns (a value or a function);
 *   `service: false` removes the service; `providers`, `llm` control the LLM fake.
 */
function createHarness(rawConfig = {}, { route = DEFAULT_ROUTE, service = true, providers = [], llm = true } = {}) {
  const rootEvents = new Map()
  const onNames = []
  const sessions = new Map()
  const warnings = []
  let defaultRouteCalls = 0
  const routeReader = typeof route === 'function' ? route : () => route

  const ctx = {
    on(name, listener) {
      onNames.push(name)
      const list = rootEvents.get(name) ?? []
      list.push(listener)
      rootEvents.set(name, list)
      return () => {}
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(id) }
      if (name === 'subagentModelSelection') {
        if (!service) return undefined
        return {
          defaultRoute() {
            defaultRouteCalls += 1
            return routeReader()
          },
        }
      }
      if (name === 'llm' && llm) {
        return { listProviders: () => providers.map((id) => ({ id, name: id })) }
      }
      return undefined
    },
    logger: {
      warn(message) {
        warnings.push(String(message))
      },
    },
  }

  const config = plugin.Config(rawConfig)
  plugin.apply(ctx, config)

  const session = ({ events = [], parentRoute } = {}) => ({
    snapshotEvents: () => events,
    requestHeader: () => (parentRoute === undefined ? undefined : { config: parentRoute }),
  })

  return {
    config,
    sessions,
    session,
    onNames,
    warnings,
    defaultRouteCalls: () => defaultRouteCalls,

    /**
     * Create a child agent, run the `agent/created` listeners, and report what
     * the plugin did to it. No `subagent/descriptor` in `events` models a
     * workflow child (no label).
     */
    async createChild({ id = 'child-1', header = { origin: 'subagent', parentSession: 'parent' }, events = [], options, recorded, selectThrows = false } = {}) {
      const appended = []
      const sink = (type, data) => {
        appended.push({ type, data })
        events.push({ type, data })
      }
      const agent = {
        id,
        session: {
          header,
          snapshotEvents: () => events,
          append: sink,
        },
        model: createAgentModel({ options, recorded, append: sink }),
      }
      if (selectThrows) {
        agent.model.select = () => {
          throw new Error('select failed')
        }
      }
      for (const listener of rootEvents.get('agent/created') ?? []) await listener({ agent })
      return {
        agent,
        appended,
        /** Route selections the plugin appended, in order. */
        selections: appended.filter((event) => event.type === 'model/selection').map((event) => event.data),
        /** Current route after the created handlers ran. */
        current: () => agent.model.current(),
        /** How many times the created handlers called `agent.model.select()`. */
        selectCalls: () => agent.model.selectCalls,
      }
    },
  }
}

/** A `subagent/descriptor` event. */
const descriptor = ({ label, mode = 'continuable', agentProvider, agentModel } = {}) => [{
  type: 'subagent/descriptor',
  data: {
    mode,
    ...(label === undefined ? {} : { label }),
    ...(agentProvider === undefined ? {} : { agentProvider }),
    ...(agentModel === undefined ? {} : { agentModel }),
  },
}]

/** A parent `tool/call` event for a delegation tool. */
const delegationCall = (name, description, args = {}) => [{
  type: 'tool/call',
  data: { name, arguments: JSON.stringify({ description, ...args }) },
}]

const sandboxEvents = (child) => child.appended.filter((event) => event.type === 'sandbox/mode')
const routeSelection = (route) => [{ provider: route.provider, model: route.model }]

// --- 0.6.0: the retired injection path is gone ------------------------------

test('0.6.0: no tools/execute listener is registered', () => {
  const h = createHarness()
  assert.equal(h.onNames.includes('tools/execute'), false)
  assert.deepEqual(h.onNames, ['agent/created'])
})

test('0.8.0: DELEGATION_TOOLS names subagent, subagent_fork and the three model-selectable dispatch tools', () => {
  assert.deepEqual(
    [...plugin.DELEGATION_TOOLS].sort(),
    ['subagent', 'subagent_exec', 'subagent_fork', 'subagent_readonly', 'subagent_spike'],
  )
  assert.equal(plugin.DELEGATION_TOOLS.has('workflow'), false)
})

// --- official default route: three states -----------------------------------

test('defaultRoute present: a workflow child selects exactly provider and model', async () => {
  const h = createHarness()
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, routeSelection(DEFAULT_ROUTE))
  assert.equal(child.selectCalls(), 1)
  assert.equal('reasoningEffort' in child.selections[0], false)
  assert.deepEqual(h.warnings, [])
})

test('defaultRoute returns undefined: keep the parent route, warn once', async () => {
  const h = createHarness({}, { route: () => undefined })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const first = await h.createChild({ options: { ...PARENT_ROUTE } })
  assert.deepEqual(first.selections, [])
  assert.deepEqual(first.current(), PARENT_ROUTE)
  assert.equal(first.selectCalls(), 0)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /默认模型/)

  const second = await h.createChild({ id: 'child-2', options: { ...PARENT_ROUTE } })
  assert.deepEqual(second.selections, [])
  assert.equal(h.warnings.length, 1, 'only one warning per activation')
})

test('defaultRoute service missing: keep the parent route, warn once', async () => {
  const h = createHarness({}, { service: false })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [])
  assert.deepEqual(child.current(), PARENT_ROUTE)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /子智能体/)
})

test('defaultRoute throws: keep the parent route, warn once', async () => {
  const h = createHarness({}, {
    route: () => {
      throw new Error('settings unavailable')
    },
  })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [])
  assert.equal(h.warnings.length, 1)
})

test('defaultRoute returning an unusable pair counts as unavailable', async () => {
  const h = createHarness({}, { route: { provider: '', model: '' } })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [])
  assert.equal(h.warnings.length, 1)
})

test('a keep branch never reads or warns about the default route', async () => {
  const h = createHarness({}, { route: undefined })
  h.sessions.set('parent', h.session({
    events: delegationCall('subagent', 'Plain task'),
    parentRoute: PARENT_ROUTE,
  }))
  const child = await h.createChild({ events: descriptor({ label: 'Plain task' }), options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [])
  assert.equal(h.defaultRouteCalls(), 0)
  assert.deepEqual(h.warnings, [])
})

// --- plain subagent: official owns it --------------------------------------

test('plain subagent is never re-selected, even when the default route differs', async () => {
  const h = createHarness({}, { route: OTHER_ROUTE })
  h.sessions.set('parent', h.session({
    events: delegationCall('subagent', 'Plain task'),
    parentRoute: PARENT_ROUTE,
  }))
  const child = await h.createChild({ events: descriptor({ label: 'Plain task' }), options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [])
  assert.equal(child.selectCalls(), 0)
  assert.deepEqual(child.current(), PARENT_ROUTE)
  assert.deepEqual(h.warnings, [])
})

test('a subagent call with an explicit route is kept untouched', async () => {
  const explicit = { provider: 'somewhere', model: 'strong-model' }
  const h = createHarness({}, { route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({
    events: delegationCall('subagent', 'Upgrade task', { provider: explicit.provider, model: explicit.model }),
    parentRoute: PARENT_ROUTE,
  }))
  const child = await h.createChild({ events: descriptor({ label: 'Upgrade task' }), options: { ...explicit } })

  assert.deepEqual(child.selections, [])
  assert.deepEqual(child.current(), explicit)
})

// --- fork fallback ----------------------------------------------------------

test('fork: an explicit=false subagent_fork call falls back to the default route', async () => {
  const h = createHarness({}, { route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({
    events: delegationCall('subagent_fork', 'Fork task'),
    parentRoute: PARENT_ROUTE,
  }))
  const child = await h.createChild({ events: descriptor({ label: 'Fork task' }), options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, routeSelection(DEFAULT_ROUTE))
  assert.deepEqual(h.warnings, [])
})

test('fork: a fork child already on a different route is kept', async () => {
  const explicit = { provider: 'somewhere', model: 'other-model' }
  const h = createHarness()
  h.sessions.set('parent', h.session({
    events: delegationCall('subagent_fork', 'Fork task'),
    parentRoute: PARENT_ROUTE,
  }))
  const child = await h.createChild({ events: descriptor({ label: 'Fork task' }), options: { ...explicit } })

  assert.deepEqual(child.selections, [])
  assert.deepEqual(child.current(), explicit)
})

test('fork: a route field in the call arguments counts as explicit', async () => {
  const h = createHarness()
  h.sessions.set('parent', h.session({
    events: delegationCall('subagent_fork', 'Fork task', { model: 'chosen-model' }),
    parentRoute: PARENT_ROUTE,
  }))
  const child = await h.createChild({ events: descriptor({ label: 'Fork task' }), options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [])
})

test('branch rule: the same explicit=false call keeps subagent but selects for fork', async () => {
  const scenario = async (name) => {
    const h = createHarness({}, { route: OTHER_ROUTE })
    h.sessions.set('parent', h.session({
      events: delegationCall(name, 'Same task'),
      parentRoute: PARENT_ROUTE,
    }))
    const child = await h.createChild({ events: descriptor({ label: 'Same task' }), options: { ...PARENT_ROUTE } })
    return child
  }

  const subagent = await scenario('subagent')
  assert.deepEqual(subagent.selections, [])
  const fork = await scenario('subagent_fork')
  assert.deepEqual(fork.selections, routeSelection(OTHER_ROUTE))
})

// --- workflow fallback ------------------------------------------------------

test('workflow: a child without a descriptor label falls back to the default route', async () => {
  const h = createHarness({}, { route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, routeSelection(DEFAULT_ROUTE))
})

test('workflow: a child already on a different route is kept', async () => {
  const h = createHarness()
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { provider: 'somewhere', model: 'other-model' } })

  assert.deepEqual(child.selections, [])
})

// --- continuation fallback --------------------------------------------------

test('continuation: no recorded route and no visible call falls back to the default route', async () => {
  const h = createHarness({}, { route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({
    events: descriptor({ label: 'Resumed task', mode: 'continuable' }),
    options: { ...PARENT_ROUTE },
  })

  assert.deepEqual(child.selections, routeSelection(DEFAULT_ROUTE))
})

test('continuation: a descriptor that recorded a route is kept', async () => {
  const recordedRoute = { provider: 'somewhere', model: 'recorded-model' }
  const h = createHarness({}, { route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({
    events: descriptor({
      label: 'Resumed task',
      mode: 'continuable',
      agentProvider: recordedRoute.provider,
      agentModel: recordedRoute.model,
    }),
    options: { ...PARENT_ROUTE },
  })

  assert.deepEqual(child.selections, [])
  assert.equal(child.selectCalls(), 0)
})

test('continuation: a resumed child already on the default route selects nothing', async () => {
  const h = createHarness({}, { route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({
    events: [...descriptor({ label: 'Resumed task' }), { type: 'model/selection', data: { ...DEFAULT_ROUTE } }],
    options: { ...PARENT_ROUTE },
    recorded: { ...DEFAULT_ROUTE },
  })

  assert.deepEqual(child.selections, [])
  assert.equal(child.selectCalls(), 0)
})

// --- tool-pinned children ---------------------------------------------------

test('one-shot: a one-shot labelled child from a non-continuable backend keeps its creation route', async () => {
  const h = createHarness({}, { route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({
    events: descriptor({ label: 'Survey the repo', mode: 'one-shot' }),
    options: { ...PARENT_ROUTE },
  })

  assert.deepEqual(child.selections, [])
  assert.equal(child.selectCalls(), 0)
})

test('tool-pinned: a descriptor without mode is kept and never reads the default route', async () => {
  // 0.3.0-rc.1 writes `mode` into every descriptor it appends and rejects any
  // payload whose mode is not one-shot/continuable (dsh-subagent/lib/index.js
  // :635-641 required base keys, :694-696 rejection, :732-739 snapshot). A
  // payload without mode is therefore not a legal current descriptor and cannot
  // prove a continuation: keep the creation route, never read defaultRoute().
  const h = createHarness({}, { route: OTHER_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({
    events: [{ type: 'subagent/descriptor', data: { label: 'Legacy task' } }],
    options: { ...PARENT_ROUTE },
  })

  assert.deepEqual(child.selections, [])
  assert.equal(child.selectCalls(), 0)
  assert.deepEqual(child.current(), PARENT_ROUTE)
  assert.equal(h.defaultRouteCalls(), 0)
  assert.deepEqual(h.warnings, [])
})

const DISPATCH_MODEL_TOOLS = ['subagent_exec', 'subagent_readonly', 'subagent_spike']

test('0.8.0: model-selectable dispatch tools with an official default route are kept without re-selecting', async () => {
  for (const toolName of DISPATCH_MODEL_TOOLS) {
    const h = createHarness({}, { route: OTHER_ROUTE })
    h.sessions.set('parent', h.session({
      events: delegationCall(toolName, 'Dispatch task'),
      parentRoute: PARENT_ROUTE,
    }))
    // The official tool already selected OTHER_ROUTE before child creation.
    const child = await h.createChild({
      events: descriptor({ label: 'Dispatch task' }),
      options: { ...OTHER_ROUTE },
    })

    assert.deepEqual(child.selections, [], toolName)
    assert.equal(child.selectCalls(), 0, toolName)
    assert.deepEqual(child.current(), OTHER_ROUTE, toolName)
    assert.equal(h.defaultRouteCalls(), 0, toolName)
    assert.deepEqual(h.warnings, [], toolName)
  }
})

test('0.8.0: an explicit route equal to the parent route is never overwritten by defaultModel', async () => {
  for (const toolName of DISPATCH_MODEL_TOOLS) {
    const h = createHarness({}, { route: OTHER_ROUTE })
    h.sessions.set('parent', h.session({
      events: delegationCall(toolName, 'Explicit parent route', {
        provider: PARENT_ROUTE.provider,
        model: PARENT_ROUTE.model,
      }),
      parentRoute: PARENT_ROUTE,
    }))
    const child = await h.createChild({
      events: descriptor({ label: 'Explicit parent route', mode: 'continuable' }),
      options: { ...PARENT_ROUTE },
    })

    assert.deepEqual(child.selections, [], toolName)
    assert.equal(child.selectCalls(), 0, `${toolName}: cur == parentRoute must not trigger the continuation fallback`)
    assert.deepEqual(child.current(), PARENT_ROUTE, toolName)
    assert.equal(h.defaultRouteCalls(), 0, toolName)
    assert.deepEqual(h.warnings, [], toolName)
  }
})

test('0.8.0: missing official defaultModel with parent inheritance neither selects nor warns on dispatch tools', async () => {
  for (const toolName of DISPATCH_MODEL_TOOLS) {
    const h = createHarness({}, { route: undefined })
    h.sessions.set('parent', h.session({
      events: delegationCall(toolName, 'Inherited task'),
      parentRoute: PARENT_ROUTE,
    }))
    const child = await h.createChild({
      events: descriptor({ label: 'Inherited task', mode: 'continuable' }),
      options: { ...PARENT_ROUTE },
    })

    assert.deepEqual(child.selections, [], toolName)
    assert.deepEqual(child.current(), PARENT_ROUTE, toolName)
    assert.equal(h.defaultRouteCalls(), 0, `${toolName}: official tool already handled the unset default`)
    assert.deepEqual(h.warnings, [], `${toolName}: no spurious missing-default warning`)
  }
})

test('0.8.0: profile-pinned agentOptions on a dispatch tool (rollback shape) is still respected when the call matches', async () => {
  const pinned = { provider: 'deepseek-official', model: 'deepseek-flash' }
  const h = createHarness({}, { route: OTHER_ROUTE })
  h.sessions.set('parent', h.session({
    events: delegationCall('subagent_readonly', 'Pinned review'),
    parentRoute: PARENT_ROUTE,
  }))
  const child = await h.createChild({
    events: descriptor({ label: 'Pinned review', mode: 'continuable' }),
    options: { ...pinned },
  })

  assert.deepEqual(child.selections, [])
  assert.deepEqual(child.current(), pinned)
  assert.equal(h.defaultRouteCalls(), 0)
})

// --- select payload and routing validity ------------------------------------

test('select never carries a reasoning effort, even when the retired config had one', async () => {
  const h = createHarness({ reasoningEffort: 'high' }, { route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [{ provider: DEFAULT_ROUTE.provider, model: DEFAULT_ROUTE.model }])
  assert.equal(h.warnings.length, 1, 'the retired field warns once')
})

test('selects when the default provider is registered with llm', async () => {
  const h = createHarness({}, { providers: [DEFAULT_ROUTE.provider], route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, routeSelection(DEFAULT_ROUTE))
})

test('skips the fallback when no adapter serves the default provider', async () => {
  const h = createHarness({}, { providers: [PARENT_ROUTE.provider], route: DEFAULT_ROUTE })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [])
  assert.deepEqual(child.current(), PARENT_ROUTE)
})

test('selects anyway when the runtime cannot answer the provider question', async () => {
  const h = createHarness({}, { llm: false })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, routeSelection(DEFAULT_ROUTE))
})

test('a select() throw never escapes the created handler', async () => {
  const h = createHarness()
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  await assert.doesNotReject(async () => {
    const child = await h.createChild({ options: { ...PARENT_ROUTE }, selectThrows: true })
    assert.deepEqual(child.current(), PARENT_ROUTE)
  })
})

// --- gates: origin and depth ------------------------------------------------

test('a non-subagent agent is left alone', async () => {
  const h = createHarness()
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ header: {}, options: { ...PARENT_ROUTE } })

  assert.deepEqual(child.selections, [])
  assert.deepEqual(child.current(), PARENT_ROUTE)
})

test('only the configured delegation depth is handled', async () => {
  const h = createHarness({ depth: 2 })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))

  const shallow = await h.createChild({
    header: { origin: 'subagent', parentSession: 'parent', delegationDepth: 1 },
    options: { ...PARENT_ROUTE },
  })
  assert.deepEqual(shallow.selections, [])

  const deep = await h.createChild({
    id: 'child-2',
    header: { origin: 'subagent', parentSession: 'parent', delegationDepth: 2 },
    options: { ...PARENT_ROUTE },
  })
  assert.deepEqual(deep.selections, routeSelection(DEFAULT_ROUTE))
})

// --- retired config fields still load --------------------------------------

test('retired route fields load, warn once and never drive the route', async () => {
  const h = createHarness({
    provider: 'legacy-provider',
    model: 'legacy-model',
    reasoningEffort: 'high',
    force: true,
    injectDelegationDefaults: true,
    sandbox: 'read-only',
  }, { route: DEFAULT_ROUTE })
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /已退役/)
  assert.match(h.warnings[0], /README/)

  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  const child = await h.createChild({ options: { ...PARENT_ROUTE } })

  // Route from defaultRoute, not from provider/model.
  assert.deepEqual(child.selections, routeSelection(DEFAULT_ROUTE))
  // The sandbox still narrows the child.
  assert.deepEqual(sandboxEvents(child), [{ type: 'sandbox/mode', data: { mode: 'read-only' } }])
  assert.equal(h.warnings.length, 1)
})

test('a legacy profile with only force:true warns once', () => {
  const h = createHarness({ force: true })
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /已退役/)
})

test('an empty config produces no warning', () => {
  assert.deepEqual(createHarness().warnings, [])
})

test('the Config schema accepts the retired fields and no provider/model default', () => {
  // Old profiles keep loading: the schema no longer requires provider/model and
  // no longer defaults them to ''.
  const h = createHarness({ injectDelegationDefaults: false })
  assert.equal(h.warnings.length, 0, 'false/absent values are not a retirement trigger')
  assert.equal(plugin.Config({ provider: '', model: '' }) !== undefined, true)
})

test('a retired roles table still loads and warns once', () => {
  const role = { match: 'Survey', provider: 'deepseek-official', model: 'deepseek-flash' }
  const h = createHarness({ roles: [role] })
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /roles 已退役/)
})

test('an unknown sandbox mode still fails at load', () => {
  assert.throws(() => createHarness({ sandbox: 'nope' }), /sandbox/)
})

test('the top-level sandbox narrows a child before its first tool call', async () => {
  const h = createHarness({ sandbox: 'read-only' })
  const child = await h.createChild({ events: descriptor({ label: 'Survey' }) })

  assert.deepEqual(sandboxEvents(child), [{ type: 'sandbox/mode', data: { mode: 'read-only' } }])
})

test('the top-level sandbox is not re-appended when the child already sits in that mode', async () => {
  const h = createHarness({ sandbox: 'read-only' })
  const child = await h.createChild({
    events: [...descriptor({ label: 'Survey' }), { type: 'sandbox/mode', data: { mode: 'read-only' } }],
  })

  assert.deepEqual(sandboxEvents(child), [])
})

test('the top-level sandbox does not touch a non-subagent', async () => {
  const h = createHarness({ sandbox: 'read-only' })
  const child = await h.createChild({ header: {} })

  assert.deepEqual(sandboxEvents(child), [])
})

// --- debug logging ----------------------------------------------------------

test('debug toggles live: the log stays silent until the volatile flag is on', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'smp-log-'))
  const logFile = join(dir, 'pin.log')
  process.env.SUBAGENT_MODEL_PIN_LOG = logFile
  t.after(() => {
    delete process.env.SUBAGENT_MODEL_PIN_LOG
    rmSync(dir, { recursive: true, force: true })
  })

  const { updateVolatile, createVolatile } = await import('@deepseek-ai/cosmokit')
  const h = createHarness({ debug: false })
  h.sessions.set('parent', h.session({ parentRoute: PARENT_ROUTE }))
  await h.createChild({ options: { ...PARENT_ROUTE } })
  assert.throws(() => readFileSync(logFile), /ENOENT/)

  updateVolatile(h.config.debug, createVolatile(true))
  h.sessions.set('parent-b', h.session({ parentRoute: PARENT_ROUTE }))
  await h.createChild({ id: 'child-2', header: { origin: 'subagent', parentSession: 'parent-b' }, options: { ...PARENT_ROUTE } })
  assert.match(readFileSync(logFile, 'utf8'), /select/)
})

// --- package manifest -------------------------------------------------------

test('package.json: 0.8.0, engines.dsh >=0.3.0-rc.1, no api-remotes client inject', () => {
  const manifest = JSON.parse(readFileSync(new URL('package.json', PLUGIN_ROOT), 'utf8'))
  assert.equal(manifest.version, '0.8.0')
  assert.deepEqual(manifest.engines, { dsh: '>=0.3.0-rc.1' })
  assert.equal(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes'), false)
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'))
  assert.ok(manifest.files.includes('test.mjs'))
})

test('package-lock.json is in sync with the package version', () => {
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', PLUGIN_ROOT), 'utf8'))
  assert.equal(lock.version, '0.8.0')
  assert.equal(lock.packages[''].version, '0.8.0')
})

// --- browser half -----------------------------------------------------------

test('client.js: no catalog request, no remote subscription, only the debug switch', () => {
  const source = readFileSync(new URL('client.js', PLUGIN_ROOT), 'utf8')
  assert.equal(source.includes('modelCatalog'), false)
  assert.equal(source.includes('remote.session'), false)
  assert.equal(source.includes('remote.$on'), false)
  assert.equal(source.includes('catalogGroups'), false)
  assert.equal(source.includes('catalogStatus'), false)
  // No route form: no `<Field>` select rows, no provider/model options.
  assert.equal(source.includes('providerOptions'), false)
  assert.equal(source.includes('h(Field'), false)
  assert.match(source, /const inject = \['slots', 'locale', 'configForms'\]/)
  assert.match(source, /toggleDebug/)
  assert.match(source, /defaultModel/)
})

test('client.js does not mount itself without configForms.whileServed', () => {
  const source = readFileSync(new URL('client.js', PLUGIN_ROOT), 'utf8')
  assert.match(source, /ctx\.configForms\.whileServed\(\[SETTINGS_NS\]/)
  assert.match(source, /name: 'plugins\.bundle\.config'/)
  assert.match(source, /key: 'subagent-model-pin'/)
})

// --- locale sync ------------------------------------------------------------

test('locale/en.json and zh.json keep the card and meta keys in sync', () => {
  const en = JSON.parse(readFileSync(new URL('locale/en.json', PLUGIN_ROOT), 'utf8'))
  const zh = JSON.parse(readFileSync(new URL('locale/zh.json', PLUGIN_ROOT), 'utf8'))
  assert.deepEqual(Object.keys(en).sort(), ['card', 'meta'])
  assert.deepEqual(Object.keys(en.meta).sort(), Object.keys(zh.meta).sort())
  assert.deepEqual(Object.keys(en.card).sort(), Object.keys(zh.card).sort())
  assert.ok(en.meta.title.length > 0 && zh.meta.title.length > 0)
})
