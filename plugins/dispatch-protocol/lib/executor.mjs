// 0.30.0 阶段 B：精简执行角色（executor）与只读/spike 收紧共用的冻结常量。
//
// 一份名单只在这里维护：preset/工具名、readonly/spike 的额外 deny、executor
// 的必需工具与 deny 工具，以及三类 preset 的官方 native allow 白名单。
// plugin.mjs 的可见性协调器与角色 deny、verify-install 的安装核验都从这里读取，
// 避免第二份真相。

/** 精简执行角色的委派工具名。 */
export const EXECUTOR_TOOL_NAME = 'subagent_exec'

/** 精简执行角色的 preset id。 */
export const EXECUTOR_PRESET_ID = 'dispatch-executor'

/** readonly/spike 额外 deny 的全部委派与 workflow 工具。 */
export const DELEGATION_AND_WORKFLOW_TOOLS = [
  'subagent',
  'subagent_fork',
  'subagent_readonly',
  'subagent_spike',
  'subagent_exec',
  'workflow',
]

/** 只读评审与只读实测角色额外移除的工具（保留 read/grep/glob 与 spike shell）。 */
export const READONLY_SPIKE_DENY_TOOLS = ['cua_run_code', ...DELEGATION_AND_WORKFLOW_TOOLS]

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

/** executor 的非执行工具面；绝不含必需工具、send_message、job_*、bash/pwsh。 */
export const EXECUTOR_DENY_TOOLS = [
  'cua_run_code',
  'create_goal',
  'get_goal',
  'update_goal',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'todo_write',
  'plugin_manager',
  'workflow',
  'subagent',
  'subagent_fork',
  'subagent_readonly',
  'subagent_spike',
  'subagent_exec',
  'list_subagent_models',
  'dispatch_collect',
  'dispatch_upgrade_full',
  'wait_agent',
  'list_agents',
  'interrupt_agent',
  'ask_user_question',
  'web_search',
  'web_fetch',
  'present',
  'load_workspace_dependencies',
  'cordis_inspect',
]
