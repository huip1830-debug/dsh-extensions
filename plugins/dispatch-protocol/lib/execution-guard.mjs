// full 根代理执行工具守卫（0.31.0）：把“主控只做控制面”落到工具边界。
//
// 0.30.x 的 writePolicy 只处理带路径的 write/edit；cua_run_code 没有路径，
// 也不是 writePolicy.tools 的成员，full 根代理可在真实会话里直接调用它完成
// 真实环境操作，规则 1 仍只是提示词。executionGuard 只按工具名拦截 full 根
// 代理的明确执行工具（默认 cua_run_code），不依赖参数解析、不引入提示词改动。
// 子代理（origin === 'subagent'）一律放行；override 复用 writePolicy 的同一
// 文件与同一新鲜度规则。

import { join } from 'node:path'
import { DEFAULT_OVERRIDE_PATH, normalizePath, readOverride } from './write-policy.mjs'

/** 默认只拦官方 CUA 的 program-mode 工具；其他工具由用户显式追加。 */
export const DEFAULT_EXECUTION_GUARD_TOOLS = ['cua_run_code']

/**
 * Validate the `executionGuard` config section.
 *
 * 非法值加载期报错，不静默退回空名单——空名单会让守卫“配置了但永不命中”。
 * @param source - raw `executionGuard` object from the profile patch layer.
 * @returns resolved `{ enabled, tools }`.
 */
export function resolveExecutionGuard(source = {}) {
  const config = source ?? {}
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error('dispatch-protocol: executionGuard must be an object')
  }
  const enabled = config.enabled === undefined ? true : config.enabled
  if (typeof enabled !== 'boolean') {
    throw new Error('dispatch-protocol: executionGuard.enabled must be a boolean')
  }
  const tools = config.tools === undefined ? DEFAULT_EXECUTION_GUARD_TOOLS : config.tools
  if (!Array.isArray(tools) || tools.length === 0
    || tools.some(tool => typeof tool !== 'string' || tool.trim() === '')) {
    throw new Error('dispatch-protocol: executionGuard.tools must be a non-empty array of non-empty strings')
  }
  return { enabled, tools }
}

/**
 * Decide one tool call against the execution guard without host state.
 *
 * 非目标工具返回 `not-guarded`；目标工具只接受与 writePolicy 相同的新鲜
 * override。`config.enabled === false` 也返回 `not-guarded`，调用方不得记录。
 * @param options - `{ tool, cwd, config, overridePath, sessionStart }`.
 * @returns `{ decision: 'allow' | 'deny', reason, tool }`.
 */
export function evaluateExecutionGuard({ tool, cwd, config, overridePath = DEFAULT_OVERRIDE_PATH, sessionStart } = {}) {
  const policy = config ?? resolveExecutionGuard()
  if (policy.enabled !== true || typeof tool !== 'string' || !policy.tools.includes(tool)) {
    return { decision: 'allow', reason: 'not-guarded', tool }
  }

  const normalizedCwd = normalizePath(cwd)
  const normalizedOverride = normalizePath(overridePath)
  const overrideFile = normalizedCwd === undefined || normalizedOverride === undefined
    ? overridePath
    : join(normalizedCwd, normalizedOverride)
  const override = readOverride(overrideFile, sessionStart)
  if (override.ok) return { decision: 'allow', reason: override.reason, tool }
  return {
    decision: 'deny',
    reason: override.reason === 'missing' ? 'no-override' : override.reason,
    tool,
  }
}

/**
 * Render the one model-facing rejection string for a full root execution tool.
 * @param options - `{ tool, overridePath }`.
 * @returns text naming the blocked tool, why, and the two exits.
 */
export function renderExecutionDenyText({ tool, overridePath = DEFAULT_OVERRIDE_PATH } = {}) {
  const path = typeof overridePath === 'string' && overridePath !== '' ? overridePath : DEFAULT_OVERRIDE_PATH
  const name = typeof tool === 'string' && tool !== '' ? tool : '该工具'
  return `[dispatch-protocol] 拦截：full 档主控不能直接调用 ${name}；这是执行面工具，主控只做控制面。\n两条出路：①把它派给带该能力的子代理（例如 subagent + standard）；②若用户本轮明确要求主控亲自做，先写 ${path}（如 {"reason":"用户要求主控直接执行 CUA"}）再重试。`
}
