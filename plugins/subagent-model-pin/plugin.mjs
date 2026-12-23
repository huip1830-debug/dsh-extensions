// subagent-model-pin — 0.8.0 (DSH 0.3.x).
//
// The official "子智能体 / subagents" setting now owns the default route for
// plain delegated children (`defaultModel`), and the stock `subagent` tool
// already consumes it. The same holds for dispatch-protocol's model-selectable
// tools (`subagent_exec`, `subagent_readonly`, `subagent_spike` from
// dispatch-protocol 0.32.0: `modelSelection: true`, no `agentOptions` pin).
// This plugin therefore no longer intercepts or re-selects those official
// model-selectable delegations: it keeps only the fallbacks the official
// capability does not cover — `subagent_fork`, workflow children (no descriptor
// label) and continuations that recorded no route — plus the top-level `sandbox`
// narrowing.
//
// Host facts this file depends on (0.3.0-rc.1):
//   - `subagentModelSelection.defaultRoute()` returns `{ provider, model }` or
//     undefined; the service is optional and is read through `ctx.get()` so a
//     missing service degrades instead of breaking plugin activation.
//   - `agent/created` fires serially before the child's first `preStep`, and
//     `agent.model.select()` is the supported write path (it appends a durable
//     `model/selection` event). `agent.model.current()` projects the route the
//     child was created with.
//   - `session.snapshotEvents()` returns committed events: the child's
//     `subagent/descriptor` (`mode`, `label`, and for continuable children
//     `agentProvider` / `agentModel`), and the parent's `tool/call`
//     (`name` plus the JSON-encoded model-facing `arguments`).
//
// Why the parent tool-call scan: the event layer carries no record of *why* a
// child route was chosen, and `resolveChildAgentOptions()` merges the parent
// route into the child unconditionally. The delegating call's arguments are the
// only durable evidence of an explicit choice; its `description` equals the
// child's descriptor label (scanned newest-first: siblings with identical
// descriptions can collide, so distinct short descriptions are expected).
//
// `DELEGATION_TOOLS` below answers "which tool/call names are delegation calls".
// `subagent_fork` is the only member without route arguments (always explicit=false,
// lands in the fork fallback branch); every other member is a model-selectable
// `@deepseek-ai/dsh-tool-subagent` spawn instance and short-circuits to keep.

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { SANDBOX_MODES, readOptionalString, readVolatile } from './lib/routes.mjs'

/**
 * Delegation tool names recognised in the parent's `tool/call` events.
 *
 * Membership identifies a delegation call; the branch decision is made on
 * `data.name` (see the created handler below). `subagent_fork` is the only
 * non-model-selectable member; the other four are official model-selectable
 * spawn tools that already resolve `defaultModel` or an explicit route before
 * child creation, so `agent/created` must never re-select over them (not even
 * when their chosen route equals the parent route).
 */
export const DELEGATION_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'subagent_exec',
  'subagent_readonly',
  'subagent_spike',
])

/**
 * Log path, resolved per write so tests can redirect it and the file only
 * appears once diagnostics are actually enabled.
 */
function logPath() {
  return process.env.SUBAGENT_MODEL_PIN_LOG ?? join(process.env.TEMP ?? '.', 'subagent-model-pin.log')
}

/** Append one diagnostic line; never let logging break the host. */
function writeLog(message) {
  try {
    appendFileSync(logPath(), `${new Date().toISOString()} ${message}\n`)
  } catch {
    // logging must never break the host
  }
}

const sandboxSchema = z.union([
  z.const('read-only'),
  z.const('workspace-write'),
  z.const('danger-full-access'),
])

/**
 * The retired role-table entry shape.
 *
 * Kept in the schema on purpose: old profiles still carry `roles`, and a
 * load-time rejection would take the whole plugin down. The field is accepted
 * and ignored at runtime — `apply()` warns once and never reads an entry.
 */
const roleSchema = z.object({
  match: z.string().required(),
  provider: z.string().required(),
  model: z.string().required(),
  reasoningEffort: z.string(),
  sandbox: sandboxSchema,
})

/**
 * Activation-time config schema.
 *
 * 0.6.0 retires the routing fields: `provider`, `model`, `reasoningEffort`,
 * `force` and `injectDelegationDefaults` are still accepted so old profiles and
 * old settings documents keep loading, but they no longer drive any runtime
 * decision. They stay `.volatile()` only so a settings document written by the
 * 0.5.0 config card keeps resolving; nothing writes them any more.
 *
 * `debug`, `depth`, `sandbox` and `roles` keep their 0.5.0 semantics (`roles`
 * accepted but ignored).
 */
export const Config = z.object({
  provider: z.string().volatile(),
  model: z.string().volatile(),
  reasoningEffort: z.string().volatile(),
  debug: z.boolean().default(false).volatile(),
  roles: z.array(roleSchema),
  force: z.boolean(),
  depth: z.number(),
  sandbox: sandboxSchema,
  injectDelegationDefaults: z.boolean(),
})

/**
 * Read the child's own `subagent/descriptor`.
 *
 * Scans backwards because a fork seed may replay an ancestor descriptor before
 * the child's own one; the last matching event belongs to this child.
 * @param agent - the newly created child agent.
 * @returns the descriptor data object, or undefined when unavailable.
 */
function readChildDescriptor(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? []
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type === 'subagent/descriptor' && event.data !== null && typeof event.data === 'object') {
        return event.data
      }
    }
  } catch {
    // fall through to unknown
  }
  return undefined
}

/**
 * Find the delegation call that produced this child.
 *
 * Only fields actually present in the model-facing arguments count as an
 * explicit route: `subagent_fork` exposes none, so its calls are explicit=false.
 * Non-fork matches ignore `explicit` because they keep unconditionally.
 * @param parent - the delegating Session.
 * @param label - the child's descriptor label.
 * @returns `{ explicit, name }` for the matching call, or undefined when no
 *   matching committed call can be found.
 */
function readDelegationChoice(parent, label) {
  if (label === undefined) return undefined
  try {
    const events = parent?.snapshotEvents?.() ?? []
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type !== 'tool/call') continue
      const data = event.data ?? {}
      if (typeof data.name !== 'string' || !DELEGATION_TOOLS.has(data.name)) continue
      let args
      try {
        args = JSON.parse(data.arguments)
      } catch {
        continue
      }
      if (args?.description !== label) continue
      const explicit = args.provider !== undefined
        || args.model !== undefined
        || args.reasoning_effort !== undefined
      return { explicit, name: data.name }
    }
  } catch {
    // fall through to unknown
  }
  return undefined
}

/**
 * Narrow one child session to the top-level `sandbox` mode.
 *
 * The child's permission scope is fixed when the delegation starts and can
 * never be widened from inside; `session.append('sandbox/mode', …)` is the
 * durable write path and the last event wins, so appending here (before the
 * child's first tool call) confines it without touching the parent.
 * @param agent - the newly created child agent.
 * @param mode - the sandbox mode to append.
 * @param log - diagnostic sink.
 */
function applyPinnedSandbox(agent, mode, log) {
  try {
    const session = agent?.session
    if (session === undefined || typeof session.append !== 'function') return
    const events = session.snapshotEvents?.() ?? []
    const current = [...events].reverse().find((event) => event?.type === 'sandbox/mode')?.data?.mode
    if (current === mode) return
    session.append('sandbox/mode', { mode })
    log(`sandbox ${mode} -> ${agent?.id} (was ${String(current)})`)
  } catch (error) {
    // Narrowing is best-effort; never break a delegation on it.
    log(`sandbox ${mode} ERROR ${error?.message ?? error}`)
  }
}

/**
 * Read the route the child's AgentModel resolves to right now.
 *
 * `current()` projects `pending ?? lastUsed` and falls back to the route the
 * agent was constructed with. On resume the descriptor route was already
 * selected during setup (before `agent/created` is announced), so this is the
 * restored route; otherwise it is the creation-time route (the official
 * tool's choice, else the parent route merged in by `resolveChildAgentOptions`).
 * @param agent - the newly created child agent.
 * @returns `{ provider, model }`, or undefined when no route is recorded yet.
 */
function readCurrentRoute(agent) {
  try {
    const current = agent?.model?.current?.()
    if (typeof current?.provider === 'string' && typeof current.model === 'string') {
      return { provider: current.provider, model: current.model }
    }
  } catch {
    // An unreadable model counts as "no route", so the fallback still applies.
  }
  return undefined
}

/** Compare two routes by `(provider, model)` only. */
function sameRoute(left, right) {
  return left !== undefined && right !== undefined
    && left.provider === right.provider && left.model === right.model
}

/** Render an optional route for the diagnostic log. */
function routeText(route) {
  return route === undefined ? '-' : `${route.provider}/${route.model}`
}

/**
 * Read the official subagent default route through the optional service.
 *
 * `subagentModelSelection` is deliberately not in `inject`: a missing service is
 * the normal degradation path (no official default configured / older host), and
 * the plugin must keep working without it. Every failure mode funnels into
 * `undefined` plus a single migration-style warning per activation; later
 * attempts only write debug logs.
 * @param ctx - the host context.
 * @param onUnavailable - called with a short reason on the first failed read.
 * @returns `{ provider, model }` or undefined.
 */
function readOfficialDefaultRoute(ctx, onUnavailable) {
  let service
  try {
    service = ctx?.get?.('subagentModelSelection')
  } catch (error) {
    onUnavailable(`ctx.get threw: ${error?.message ?? error}`)
    return undefined
  }
  if (service === undefined || service === null) {
    onUnavailable('the subagentModelSelection service is not available')
    return undefined
  }
  let route
  try {
    route = typeof service.defaultRoute === 'function' ? service.defaultRoute() : undefined
  } catch (error) {
    onUnavailable(`defaultRoute() threw: ${error?.message ?? error}`)
    return undefined
  }
  if (route === undefined || route === null) {
    onUnavailable('defaultRoute() returned undefined (no official default model configured)')
    return undefined
  }
  if (typeof route.provider !== 'string' || route.provider.length === 0
    || typeof route.model !== 'string' || route.model.length === 0) {
    onUnavailable('defaultRoute() returned an unusable provider/model pair')
    return undefined
  }
  // Only the route fields are taken over: reasoning effort is never carried.
  return { provider: route.provider, model: route.model }
}

/**
 * Whether the target provider is registered with the LLM service.
 *
 * `listProviders()` is the only synchronous query; a model id cannot be checked
 * without awaiting an adapter, so "this model exists" stays the operator's
 * responsibility. An unanswerable query returns undefined and the select proceeds.
 * @param ctx - the host context.
 * @param provider - the provider id the default route wants.
 * @returns true/false when the runtime can answer, undefined when it cannot.
 */
function providerRegistered(ctx, provider) {
  try {
    const providers = ctx?.get?.('llm')?.listProviders?.()
    if (!Array.isArray(providers) || providers.length === 0) return undefined
    return providers.some((entry) => entry?.id === provider)
  } catch {
    return undefined
  }
}

export const name = 'subagent-model-pin'
export const inject = ['sessions']

export function apply(ctx, config) {
  // Diagnostics are opt-in and hot-switchable: the volatile `debug` field is
  // re-read on every write, so toggling it from the config card takes effect
  // without a restart.
  const log = (message) => {
    if (readVolatile(config?.debug) === true) writeLog(message)
  }

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // A logger hiccup must never block activation.
    }
  }

  const depth = config?.depth
  // The only sandbox narrowing left: the top-level field, applied to every
  // subagent at the configured depth. YAML-only, not volatile.
  const sandbox = config?.sandbox

  if (sandbox !== undefined && !SANDBOX_MODES.includes(sandbox)) {
    // `sandbox` stays the one load-time validation: its failure direction is a
    // *widened* permission scope.
    throw new Error(`subagent-model-pin: config.sandbox must be one of ${SANDBOX_MODES.join(', ')}`)
  }

  // 0.6.0: the routing fields are retired. Old profiles keep loading (the schema
  // still accepts them), but they no longer decide any route. Warn once per
  // activation, not per field — a silent loss matters most for users whose pin
  // suddenly stopped applying.
  const retiredRouteValues = [
    readOptionalString(config?.provider),
    readOptionalString(config?.model),
    readOptionalString(config?.reasoningEffort),
  ].filter((value) => value !== undefined)
  const force = config?.force === true
  const injectDefaults = config?.injectDelegationDefaults === true
  if (retiredRouteValues.length > 0 || force || injectDefaults) {
    warn('subagent-model-pin: provider/model/reasoningEffort/force/injectDelegationDefaults 已退役并被忽略——普通 subagent 的默认路由改由官方「子智能体」设置的 defaultModel 决定；本插件只保留 subagent_fork、workflow 与未记录路由的 continuation 兜底。请在设置页配置默认模型，详见 README「从 0.5.0 迁移」')
  }

  // 0.5.0: the role table is retired. Every entry is ignored at runtime.
  const roles = readVolatile(config?.roles)
  if (Array.isArray(roles) && roles.length > 0) {
    warn('subagent-model-pin: roles 已退役——普通子代理与 dispatch 三类工具（exec/readonly/spike）的默认路由都由官方「子智能体」设置的 defaultModel 决定，preset 与 readonlySandbox 只管工具面与沙箱；详见 README 版本历史')
  }

  log(`apply() called with depth=${String(depth)} sandbox=${String(sandbox)} roles=${Array.isArray(roles) ? roles.length : 0} (retired, ignored) retiredRoute=${retiredRouteValues.length > 0}`)

  /** Warn once per activation when the official default route cannot be read. */
  let defaultRouteWarned = false
  const noteDefaultRouteUnavailable = (reason) => {
    log(`defaultRoute unavailable (${reason}); keep the creation route`)
    if (defaultRouteWarned) return
    defaultRouteWarned = true
    warn(`subagent-model-pin: 读不到官方「子智能体」默认模型（${reason}）；本次保留创建时的路由，未做兜底。请在设置页配置默认模型，详见 README。`)
  }

  /** Route the delegating session last requested; undefined when unknown. */
  const readParentRoute = (parentId) => {
    if (typeof parentId !== 'string' || parentId.length === 0) return undefined
    try {
      const route = ctx.get('sessions')?.get?.(parentId)?.requestHeader?.()?.config
      if (route === undefined || typeof route.provider !== 'string' || typeof route.model !== 'string') return undefined
      return { provider: route.provider, model: route.model }
    } catch {
      return undefined
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    const header = agent?.session?.header
    log(`agent/created id=${agent?.id} origin=${header?.origin} depth=${header?.delegationDepth}`)
    // R1: only subagents, and only at the configured delegation depth.
    if (header?.origin !== 'subagent') return
    if (depth !== undefined && (header.delegationDepth ?? 0) !== depth) return

    const parentId = header.parentSession

    // Sandbox narrowing happens here, before the child's first tool call. It is
    // independent of the routing decision and of the official default route.
    if (sandbox !== undefined) applyPinnedSandbox(agent, sandbox, log)

    const parent = ctx.get('sessions')?.get?.(parentId)
    const descriptor = readChildDescriptor(agent)
    const label = typeof descriptor?.label === 'string' ? descriptor.label : undefined
    const choice = readDelegationChoice(parent, label)
    const cur = readCurrentRoute(agent)
    const parentRoute = readParentRoute(parentId)
    log(`delegation label=${JSON.stringify(label)} mode=${String(descriptor?.mode)} call=${choice === undefined ? '-' : `${choice.name} explicit=${choice.explicit}`} cur=${routeText(cur)} parent=${routeText(parentRoute)} recorded=${String(descriptor?.agentProvider !== undefined && descriptor?.agentModel !== undefined)}`)

    /**
     * The child only falls back when its current route still equals the parent
     * route (i.e. it merely inherited it). An unknown parent route counts as
     * "cannot prove inheritance": the fallback keeps the creation route, which
     * matches the "宁可少覆盖，不误覆盖" rule.
     */
    const inheritedFromParent = sameRoute(cur, parentRoute)

    /**
     * Branch table (first hit wins):
     *   R2  choice && choice.name !== 'subagent_fork'
     *                                        -> keep (official model-selectable tool owns it)
     *   R3  choice.name === 'subagent_fork'   -> explicit ? keep : fork fallback
     *   R4  descriptor recorded a route       -> keep (continuation/resume)
     *   R5  labelled, no matching call        -> continuable ? fallback : keep
     *       (one-shot labelled children from non-continuable / external
     *       backends land in the non-continuable keep branch)
     *       `mode` is a required v3 base field and must be one-shot|continuable
     *       (dsh-subagent/lib/index.js:635-641, :694-696), so a descriptor
     *       without it cannot prove a continuation: keep, do not fall back.
     *   R6  workflow child (no label)         -> fallback when inherited
     * fallback = current route equals the parent route -> select defaultRoute().
     */
    let select = false
    let reason
    if (choice !== undefined && choice.name !== 'subagent_fork') {
      // Official model-selectable tools (`subagent`, `subagent_exec`,
      // `subagent_readonly`, `subagent_spike`) consume `defaultModel` (or an
      // authorized explicit route) inside the tool call before child creation.
      // Never re-select here: when the chosen route equals the parent route
      // (either explicit or because `defaultModel` is unset), falling through
      // to R5 would wrongly overwrite an explicit choice with `defaultRoute()`
      // or warn about an unset `defaultModel` that the official tool accepts.
      reason = 'official-subagent'
    } else if (choice !== undefined && choice.name === 'subagent_fork') {
      if (choice.explicit) {
        reason = 'explicit'
      } else if (inheritedFromParent) {
        select = true
        reason = 'fork'
      } else {
        reason = 'fork-route-differs'
      }
    } else if (descriptor?.agentProvider !== undefined && descriptor?.agentModel !== undefined) {
      // Continuation/resume: the descriptor already records the route to restore.
      reason = 'recorded-route'
    } else if (label !== undefined) {
      if (descriptor?.mode === 'continuable' && inheritedFromParent) {
        // A resumable child without a recorded route and no visible delegating
        // call: cold resume. Fall back to the official default route.
        select = true
        reason = 'continuation'
      } else if (descriptor?.mode === 'continuable') {
        reason = 'continuation-route-differs'
      } else {
        // One-shot child from a non-continuable / external backend, or a
        // descriptor whose `mode` is missing/unknown and therefore not a legal
        // 0.3.x v3 descriptor: its creation route is final. (Local spawn
        // children always carry `mode: 'continuable'` — dsh-subagent
        // lib/index.js:1614-1618 — and are matched via DELEGATION_TOOLS above.)
        reason = 'tool-pinned'
      }
    } else if (inheritedFromParent) {
      // Workflow child: no descriptor label, inherited the parent route.
      select = true
      reason = 'workflow'
    } else {
      reason = 'workflow-route-differs'
    }

    if (!select) {
      log(`keep ${routeText(cur)} (${reason})`)
      return
    }

    // Only read the official default route when a fallback actually applies, so
    // a keep branch never produces a warning about an unconfigured setting.
    const target = readOfficialDefaultRoute(ctx, noteDefaultRouteUnavailable)
    if (target === undefined) {
      log(`skip select (${reason}): no official default route`)
      return
    }
    if (typeof agent?.model?.select !== 'function') {
      log(`skip select -> ${routeText(target)} (${reason}): agent.model.select is unavailable`)
      return
    }
    // Route validity is ours: select() validates no allow-list. The provider
    // half is checkable synchronously; a provider that no adapter serves would
    // only fail later at dispatch, so skip the fallback and keep the inherited
    // route.
    if (providerRegistered(ctx, target.provider) === false) {
      log(`skip select -> ${routeText(target)} (${reason}): provider "${target.provider}" is not registered with llm`)
      return
    }

    // Route fields only: reasoning effort is never carried over from the
    // retired config, and the official default route carries none either.
    try {
      agent.model.select({ provider: target.provider, model: target.model })
      log(`select ${routeText(target)} over ${routeText(cur)} (${reason})`)
    } catch (error) {
      // Routing is best-effort: never break a delegation on it.
      log(`agent/created select ERROR ${error?.message ?? error}`)
    }
  })
}
