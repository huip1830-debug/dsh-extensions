// 0.30.0 阶段 B：精简执行角色（executor）与只读/spike 收紧共用的冻结常量。
//
// 一份名单只在这里维护：preset/工具名、executor 的必需工具，以及三类 preset
// 的官方 native allow 白名单。plugin.mjs 的可见性协调器、lib/stock-ablation.mjs
// 与 verify-install 的安装核验都从这里读取，避免第二份真相。
//
// 0.30.1：删除三类角色的动态 deny 名单（DELEGATION_AND_WORKFLOW_TOOLS、
// READONLY_SPIKE_DENY_TOOLS、EXECUTOR_DENY_TOOLS）。rc.4 隔离 lab 消融实证
// native allow 正常覆盖时动态层对工具声明与调用面无增量；角色工具面只由下方
// 静态 native allow 决定。

/** 精简执行角色的委派工具名。 */
export const EXECUTOR_TOOL_NAME = 'subagent_exec'

/** 精简执行角色的 preset id。 */
export const EXECUTOR_PRESET_ID = 'dispatch-executor'

/** 0.30.0 DSH 最佳实践：readonly 官方 native allow 白名单。 */
export const READONLY_NATIVE_ALLOW = ['read', 'read_image', 'glob', 'grep']

/** 0.30.0 DSH 最佳实践：spike 官方 native allow 白名单（平台条件仍只提供一种 shell）。 */
export const SPIKE_NATIVE_ALLOW = ['read', 'read_image', 'glob', 'grep', 'bash', 'pwsh']

/** executor 的必需模型工具基线；另加当前平台可用的 bash 或 pwsh 恰好一种。 */
export const EXECUTOR_REQUIRED_TOOLS = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'read_image',
  'glob',
  'grep',
  'job_list',
  'job_output',
  'job_kill',
  'skill',
  'send_message',
]

/** 0.30.0 DSH 最佳实践：executor 官方 native allow 白名单（必需工具 + 双 shell allow）。 */
export const EXECUTOR_NATIVE_ALLOW = [...EXECUTOR_REQUIRED_TOOLS, 'bash', 'pwsh']
