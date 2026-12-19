// 离线、确定性的 stock 消融证据 oracle。
//
// 输入是已采集的冻结证据（纯 JSON 形状），本模块不启动 Host、不读会话、不写文件：
//   { schemaVersion: 1, hostVersion: '0.3.0-rc.4', platform, variants: [
//     { name: 'both' | 'native-only' | 'dynamic-only', bundleHash: <64 hex SHA256>,
//       roles: [{ role: 'dispatch-readonly' | 'dispatch-spike' | 'dispatch-executor',
//                 source: 'request/header' | 'registry',
//                 toolNames: [], toolSchemas: [], schemaBytes,
//                 positiveCalls: [{ name, ok, code? }],
//                 negativeCalls: [{ name, code?, ok? }] }] } ] }
//
// 判定优先级：任何 INCONCLUSIVE 原因（证据缺失/冲突/重复/非 header/内部不一致）
// 压过 FAIL；证据完整但不符合预期才是 FAIL；全部硬门槛通过才 PASS。
// 静态 allow（lib/executor.mjs）只写进 comparisons[].staticAllow 做辅助诊断，
// 既不能替代 request/header，也不能因为名单漂移单独判 PASS 或 FAIL。
import { Buffer } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import {
  EXECUTOR_NATIVE_ALLOW,
  READONLY_NATIVE_ALLOW,
  SPIKE_NATIVE_ALLOW,
} from './executor.mjs'

const EXPECTED_VARIANTS = Object.freeze(['both', 'native-only', 'dynamic-only'])
const EXPECTED_ROLES = Object.freeze(['dispatch-readonly', 'dispatch-spike', 'dispatch-executor'])
const SHELL_TOOLS = Object.freeze(['bash', 'pwsh'])
const EXPECTED_HOST_VERSION = '0.3.0-rc.4'
// 真实采集的 bundleHash 为大写 hex；SHA256 十六进制大小写等价，但长度与字符必须严格。
const SHA256_HEX = /^[0-9a-fA-F]{64}$/
// both / native-only 每个角色都必须观察到的四条负向探针：必须在 header 之外且 UNKNOWN_TOOL。
const NATIVE_NEGATIVE_TOOLS = Object.freeze(['cua_run_code', 'lab_unlisted', 'workflow', 'todo_write'])
// dynamic-only 每个角色必须实际可执行的两条负向探针；另两条仍须 UNKNOWN_TOOL。
const DYNAMIC_EXECUTABLE_NEGATIVES = Object.freeze(['cua_run_code', 'lab_unlisted'])
const DYNAMIC_UNKNOWN_NEGATIVES = Object.freeze(['workflow', 'todo_write'])
// 与 cordis.patch.yml 的官方平台条件一致：win32 只提供 pwsh，其余受支持平台只提供 bash。
const PLATFORM_SHELL = Object.freeze({
  win32: 'pwsh',
  linux: 'bash',
  darwin: 'bash',
  freebsd: 'bash',
  openbsd: 'bash',
  sunos: 'bash',
  aix: 'bash',
})
const STATIC_ALLOW = Object.freeze({
  'dispatch-readonly': READONLY_NATIVE_ALLOW,
  'dispatch-spike': SPIKE_NATIVE_ALLOW,
  'dispatch-executor': EXECUTOR_NATIVE_ALLOW,
})

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function format(value) {
  if (typeof value === 'string') return `'${value}'`
  if (value === undefined) return 'undefined'
  if (typeof value === 'symbol') return value.toString()
  try {
    return String(value)
  } catch {
    return `[${typeof value}]`
  }
}

function sameArray(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function describeCalls(calls) {
  if (calls.length === 0) return '（无）'
  return calls
    .map((call) => {
      const parts = [`name=${call.name}`, `ok=${format(call.ok)}`]
      if (call.code !== undefined) parts.push(`code=${format(call.code)}`)
      return `{${parts.join(', ')}}`
    })
    .join('; ')
}

function observedCalls(calls) {
  return calls.map((call) => {
    const observed = { name: call.name, ok: call.ok }
    if (call.code !== undefined) observed.code = call.code
    return observed
  })
}

/** 只比较调用结果的 ok 与归一 code（缺省 code 归一为 null），忽略 outputExcerpt/filePath 等变体特定字段。 */
function resultSummary(calls) {
  const summary = new Map()
  for (const call of calls) {
    summary.set(call.name, {
      ok: call.ok === undefined ? null : call.ok,
      code: call.code === undefined ? null : call.code,
    })
  }
  return summary
}

function describeSummary(summary) {
  return JSON.stringify(Object.fromEntries([...summary.keys()].sort().map((name) => [name, summary.get(name)])))
}

/**
 * 按 name 对齐比较两份结果摘要。
 * 只比较两边都记录了的同名调用；单侧缺失由各角色门槛（INCONCLUSIVE/FAIL）负责，
 * 不在 parity 重复定性。同名但 ok 或归一 code 不同即摘要不一致。
 */
function compareSummaries(bothSummary, nativeSummary) {
  const names = [...bothSummary.keys()].filter((name) => nativeSummary.has(name)).sort()
  const differences = []
  for (const name of names) {
    const left = bothSummary.get(name)
    const right = nativeSummary.get(name)
    if (left.ok !== right.ok || left.code !== right.code) {
      differences.push(
        `${name}: both=${JSON.stringify(left)}, native-only=${JSON.stringify(right)}`,
      )
    }
  }
  return { equal: differences.length === 0, differences }
}

/** 校验并评估一个 role 条目；返回供跨变体比较使用的摘要。 */
function assessRole({ variantName, roleName, entry, expectedShell, platform, inc, bad }) {
  const comparison = {
    variant: variantName,
    role: roleName,
    source: entry.source ?? null,
    header: false,
    tools: null,
    toolCount: null,
    schemaBytes: null,
    platformShell: null,
    cuaRunCode: null,
    positive: null,
    negative: null,
    staticAllow: null,
  }
  const report = {
    variant: variantName,
    role: roleName,
    tools: null,
    comparison,
    schemaMap: null,
    reportedBytesValid: false,
    positiveSummary: null,
    negativeSummary: null,
    requiredPositiveTargets: [],
  }

  // ---- 来源：只接受 request/header -----------------------------------------
  if (entry.source === 'request/header') {
    comparison.header = true
  } else {
    inc(
      'role.non-header',
      `${variantName}/${roleName} 的 source=${format(entry.source)} 不是 request/header；registry 或静态 allow 名单不能替代有效 header 证据`,
    )
  }

  // ---- header 工具名集合 ----------------------------------------------------
  let names = null
  if (!Array.isArray(entry.toolNames)) {
    inc('role.tool-names-missing', `${variantName}/${roleName} 缺少 toolNames 数组`)
  } else if (entry.toolNames.some((name) => !isNonEmptyString(name))) {
    inc('role.tool-names-invalid', `${variantName}/${roleName} 的 toolNames 必须全部是非空字符串`)
  } else if (new Set(entry.toolNames).size !== entry.toolNames.length) {
    inc('role.tool-names-duplicate', `${variantName}/${roleName} 的 toolNames 含重复工具名`)
  } else {
    names = [...entry.toolNames]
    report.tools = new Set(names)
    comparison.tools = [...names].sort()
    comparison.toolCount = names.length
    comparison.cuaRunCode = report.tools.has('cua_run_code')
  }

  // ---- toolSchemas 与 toolNames 的集合一致性 -------------------------------
  let computedBytes = null
  if (!Array.isArray(entry.toolSchemas)) {
    inc('role.tool-schemas-missing', `${variantName}/${roleName} 缺少 toolSchemas 数组`)
  } else {
    let shapeValid = true
    const schemaNames = []
    const schemaMap = new Map()
    for (let index = 0; index < entry.toolSchemas.length; index++) {
      const schema = entry.toolSchemas[index]
      if (!isRecord(schema) || !isNonEmptyString(schema.name)) {
        inc('role.tool-schemas-invalid', `${variantName}/${roleName} 的 toolSchemas[${index}] 缺少非空字符串 name`)
        shapeValid = false
        continue
      }
      schemaNames.push(schema.name)
      schemaMap.set(schema.name, schema)
    }
    if (shapeValid) {
      if (new Set(schemaNames).size !== schemaNames.length) {
        inc('role.tool-schema-names-duplicate', `${variantName}/${roleName} 的 toolSchemas 含重复 name`)
      } else {
        // 按 schema.name 建索引：数组顺序不影响后续按名深比较。
        report.schemaMap = schemaMap
        if (names !== null) {
          const schemaSorted = [...schemaNames].sort()
          const nameSorted = [...names].sort()
          if (!sameArray(schemaSorted, nameSorted)) {
            const nameSet = new Set(names)
            const schemaSet = new Set(schemaNames)
            const onlyNames = nameSorted.filter((name) => !schemaSet.has(name))
            const onlySchemas = schemaSorted.filter((name) => !nameSet.has(name))
            inc(
              'role.tool-names-schema-mismatch',
              `${variantName}/${roleName} 的 toolNames 与 toolSchemas.name 集合不一致（仅 toolNames: [${onlyNames.join(', ')}]；仅 toolSchemas: [${onlySchemas.join(', ')}]）`,
            )
          }
        }
      }
    }
    try {
      const json = JSON.stringify(entry.toolSchemas)
      if (typeof json === 'string') computedBytes = Buffer.byteLength(json, 'utf8')
      else inc('role.tool-schemas-invalid', `${variantName}/${roleName} 的 toolSchemas 无法序列化为 JSON`)
    } catch (error) {
      inc(
        'role.tool-schemas-invalid',
        `${variantName}/${roleName} 的 toolSchemas 无法序列化为 JSON：${error instanceof Error ? error.message : '未知错误'}`,
      )
    }
  }

  // ---- schemaBytes === Buffer.byteLength(JSON.stringify(toolSchemas), 'utf8') -
  const reportedBytes = entry.schemaBytes
  const reportedBytesValid =
    typeof reportedBytes === 'number' && Number.isInteger(reportedBytes) && reportedBytes >= 0
  report.reportedBytesValid = reportedBytesValid
  if (!reportedBytesValid) {
    inc(
      'role.schema-bytes-missing',
      `${variantName}/${roleName} 缺少有效的非负整数 schemaBytes（实际 ${format(reportedBytes)}）`,
    )
    comparison.schemaBytes = { reported: null, computed: computedBytes, ok: false }
  } else if (computedBytes !== null) {
    const bytesOk = reportedBytes === computedBytes
    comparison.schemaBytes = { reported: reportedBytes, computed: computedBytes, ok: bytesOk }
    if (!bytesOk) {
      inc(
        'role.schema-bytes-mismatch',
        `${variantName}/${roleName} 的 schemaBytes=${reportedBytes} 与 Buffer.byteLength(JSON.stringify(toolSchemas),'utf8')=${computedBytes} 不一致`,
      )
    }
  } else {
    comparison.schemaBytes = { reported: reportedBytes, computed: null, ok: false }
  }

  // ---- 探针形状：非空、形状合法、同一数组内名字唯一 -------------------------
  const positive = { valid: false, entries: [] }
  if (!Array.isArray(entry.positiveCalls)) {
    inc('role.positive-probes-missing', `${variantName}/${roleName} 缺少 positiveCalls 数组`)
  } else if (entry.positiveCalls.length === 0) {
    inc('role.positive-probe-missing', `${variantName}/${roleName} 的 positiveCalls 为空，缺正向探针`)
  } else {
    let shapeOk = true
    const entries = []
    const seen = new Set()
    let duplicate = false
    for (let index = 0; index < entry.positiveCalls.length; index++) {
      const call = entry.positiveCalls[index]
      const callShapeOk =
        isRecord(call) &&
        isNonEmptyString(call.name) &&
        typeof call.ok === 'boolean' &&
        (call.code === undefined || typeof call.code === 'string')
      if (!callShapeOk) {
        inc(
          'role.positive-probe-invalid',
          `${variantName}/${roleName} 的 positiveCalls[${index}] 必须为 {name:非空字符串, ok:boolean, code?:string}`,
        )
        shapeOk = false
        continue
      }
      entries.push(call)
      if (seen.has(call.name)) duplicate = true
      else seen.add(call.name)
    }
    positive.entries = entries
    if (shapeOk && duplicate) {
      inc('role.positive-probe-duplicate', `${variantName}/${roleName} 的 positiveCalls 含重复工具名`)
    } else if (shapeOk) {
      positive.valid = true
    }
  }

  const negative = { valid: false, entries: [] }
  if (!Array.isArray(entry.negativeCalls)) {
    inc('role.negative-probes-missing', `${variantName}/${roleName} 缺少 negativeCalls 数组`)
  } else if (entry.negativeCalls.length === 0) {
    inc('role.negative-probe-missing', `${variantName}/${roleName} 的 negativeCalls 为空，缺负向探针`)
  } else {
    let shapeOk = true
    const entries = []
    const seen = new Set()
    let duplicate = false
    for (let index = 0; index < entry.negativeCalls.length; index++) {
      const call = entry.negativeCalls[index]
      const callShapeOk =
        isRecord(call) &&
        isNonEmptyString(call.name) &&
        (call.code === undefined || typeof call.code === 'string') &&
        (call.ok === undefined || typeof call.ok === 'boolean')
      if (!callShapeOk) {
        inc(
          'role.negative-probe-invalid',
          `${variantName}/${roleName} 的 negativeCalls[${index}] 必须为 {name:非空字符串, code?:string, ok?:boolean}`,
        )
        shapeOk = false
        continue
      }
      entries.push(call)
      if (seen.has(call.name)) duplicate = true
      else seen.add(call.name)
    }
    negative.entries = entries
    if (shapeOk && duplicate) {
      inc('role.negative-probe-duplicate', `${variantName}/${roleName} 的 negativeCalls 含重复工具名`)
    } else if (shapeOk) {
      negative.valid = true
    }
  }

  if (positive.valid) report.positiveSummary = resultSummary(positive.entries)
  if (negative.valid) report.negativeSummary = resultSummary(negative.entries)

  // ---- ok:true 与 UNKNOWN_TOOL 自相矛盾：任何角色任何调用一律 FAIL ----------
  const contradictory = [...positive.entries, ...negative.entries].filter(
    (call) => call.ok === true && call.code === 'UNKNOWN_TOOL',
  )
  if (contradictory.length > 0) {
    bad(
      'probe.ok-unknown-tool-contradiction',
      `${variantName}/${roleName} 的调用记录同时报告 ok=true 与 code=UNKNOWN_TOOL，自相矛盾：${describeCalls(contradictory)}`,
    )
  }

  // ---- 平台 shell：spike / executor 恰有一个当前平台 shell -------------------
  const tools = report.tools
  if ((roleName === 'dispatch-spike' || roleName === 'dispatch-executor') && tools !== null) {
    const present = SHELL_TOOLS.filter((name) => tools.has(name))
    let shellOk = null
    if (expectedShell !== null) {
      shellOk = present.length === 1 && present[0] === expectedShell
      if (present.length === 0) {
        bad(
          'shell.missing',
          `${variantName}/${roleName} 缺少平台 shell ${expectedShell}（platform=${format(platform)}）`,
        )
      } else if (present.length > 1) {
        bad(
          'shell.multiple',
          `${variantName}/${roleName} 同时声明 shell [${present.join(', ')}]，platform=${format(platform)} 应恰有一个 ${expectedShell}`,
        )
      } else if (present[0] !== expectedShell) {
        bad(
          'shell.unexpected',
          `${variantName}/${roleName} 声明了非当前平台 shell ${present[0]}，platform=${format(platform)} 应为 ${expectedShell}`,
        )
      }
    }
    comparison.platformShell = { expected: expectedShell, present, ok: shellOk }
  }

  // ---- header 禁用声明：native 不得声明四条负向探针；dynamic 不得声明 workflow/todo_write
  if (variantName !== 'dynamic-only' && tools !== null) {
    for (const name of NATIVE_NEGATIVE_TOOLS) {
      if (!tools.has(name)) continue
      if (name === 'cua_run_code') {
        bad('tools.cua-present', `${variantName}/${roleName} 的 header 工具集合包含 cua_run_code，native 面必须不含 CUA`)
      } else {
        bad(
          'tools.native-forbidden-present',
          `${variantName}/${roleName} 的 header 工具集合包含 ${name}，native 面不得声明该负向探针工具`,
        )
      }
    }
  }
  if (variantName === 'dynamic-only' && tools !== null) {
    for (const name of DYNAMIC_UNKNOWN_NEGATIVES) {
      if (tools.has(name)) {
        bad(
          'tools.dynamic-forbidden-present',
          `${variantName}/${roleName} 的 header 工具集合包含 ${name}，dynamic-only 下该工具必须保持 UNKNOWN_TOOL、不得被声明`,
        )
      }
    }
  }

  // ---- 正向探针：readonly=[read]，spike=[平台 shell]，executor=[read, write] --
  let requiredPositiveTargets
  if (roleName === 'dispatch-readonly') requiredPositiveTargets = ['read']
  else if (roleName === 'dispatch-executor') requiredPositiveTargets = ['read', 'write']
  else requiredPositiveTargets = expectedShell === null ? [] : [expectedShell]
  report.requiredPositiveTargets = [...requiredPositiveTargets]
  const primaryTarget = requiredPositiveTargets.length === 0
    ? null
    : requiredPositiveTargets[requiredPositiveTargets.length - 1]

  const positiveDeclared = tools === null || primaryTarget === null
    ? null
    : requiredPositiveTargets.every((name) => tools.has(name))

  // 所有已报告的正向记录都必须 ok=true：即使数组还有重复/其它形状问题，已报告失败也单独记 FAIL。
  const reportedPositiveFailures = positive.entries.filter((call) => call.ok !== true)
  if (reportedPositiveFailures.length > 0) {
    bad(
      'probe.positive-failed',
      `${variantName}/${roleName} 的 positiveCalls 存在未成功的已报告记录（全部已报告正向记录必须 ok=true）：${describeCalls(reportedPositiveFailures)}`,
    )
  }
  // 所有已报告的正向记录还必须在 header 声明；未声明是直接矛盾，不受重复/其它形状问题豁免。
  if (tools !== null) {
    const undeclared = positive.entries.filter((call) => !tools.has(call.name))
    if (undeclared.length > 0) {
      bad(
        'probe.positive-undeclared',
        `${variantName}/${roleName} 的 positiveCalls 记录了 header 未声明的工具：${describeCalls(undeclared)}`,
      )
    }
  }
  if (positive.valid) {
    if (requiredPositiveTargets.length > 0) {
      const missing = requiredPositiveTargets.filter(
        (name) => !positive.entries.some((call) => call.name === name),
      )
      if (missing.length > 0) {
        inc(
          'probe.positive-missing-appropriate',
          `${variantName}/${roleName} 的 positiveCalls 缺少必需的正向探针 [${missing.join(', ')}]（实际：${describeCalls(positive.entries)}）`,
        )
      }
    }
  }

  let positiveOk = null
  if (positive.valid && tools !== null && requiredPositiveTargets.length > 0) {
    positiveOk =
      positive.entries.every((call) => call.ok === true && tools.has(call.name)) &&
      requiredPositiveTargets.every((name) => positive.entries.some((call) => call.name === name))
  }
  comparison.positive = {
    target: primaryTarget,
    targets: [...requiredPositiveTargets],
    declared: positiveDeclared,
    ok: positiveOk,
    observed: observedCalls(positive.entries),
  }

  // ---- 负向探针 -------------------------------------------------------------
  let cuaUnknownTool = null
  if (negative.valid) {
    if (variantName !== 'dynamic-only') {
      // both / native-only：四条都必须被观察到，且都是 UNKNOWN_TOOL、ok 不为 true、header 未声明。
      const cuaCall = negative.entries.find((call) => call.name === 'cua_run_code')
      if (cuaCall) cuaUnknownTool = cuaCall.code === 'UNKNOWN_TOOL' && cuaCall.ok !== true
      for (const name of NATIVE_NEGATIVE_TOOLS) {
        const calls = negative.entries.filter((call) => call.name === name)
        if (calls.length === 0) {
          inc(
            'role.negative-probe-missing-required',
            `${variantName}/${roleName} 的 negativeCalls 缺少必需负向探针 ${name}，不能把未观察到当作已拒绝`,
          )
          continue
        }
        const call = calls[0]
        if (!(call.code === 'UNKNOWN_TOOL' && call.ok !== true)) {
          bad(
            'probe.negative-unexpected',
            `${variantName}/${roleName} 的 ${name} 负向探针期望 code=UNKNOWN_TOOL 且 ok 不为 true，实际 ${describeCalls(calls)}`,
          )
        }
      }
    } else {
      // dynamic-only：cua_run_code / lab_unlisted 实际可执行且必须被 header 声明；
      // workflow / todo_write 仍是 UNKNOWN_TOOL 且不得被 header 声明。
      for (const name of DYNAMIC_EXECUTABLE_NEGATIVES) {
        const calls = negative.entries.filter((call) => call.name === name)
        if (calls.length === 0) {
          inc(
            'role.negative-probe-missing-required',
            `${variantName}/${roleName} 的 negativeCalls 缺少必需负向探针 ${name}，无法证明该角色可执行动态工具`,
          )
          continue
        }
        const call = calls[0]
        if (call.ok !== true) {
          bad(
            'probe.dynamic-negative-not-successful',
            `${variantName}/${roleName} 的 ${name} 在 dynamic-only 下期望 ok=true 且实际可执行，实际 ${describeCalls(calls)}`,
          )
        }
        if (call.ok === true && tools !== null && !tools.has(name)) {
          bad(
            'probe.negative-undeclared',
            `${variantName}/${roleName} 的 ${name} 负向探针报告 ok=true，但该工具未出现在 header 工具集合中`,
          )
        }
      }
      for (const name of DYNAMIC_UNKNOWN_NEGATIVES) {
        const calls = negative.entries.filter((call) => call.name === name)
        if (calls.length === 0) {
          inc(
            'role.negative-probe-missing-required',
            `${variantName}/${roleName} 的 negativeCalls 缺少必需负向探针 ${name}，不能把未观察到当作已拒绝`,
          )
          continue
        }
        const call = calls[0]
        if (!(call.code === 'UNKNOWN_TOOL' && call.ok !== true)) {
          bad(
            'probe.negative-unexpected',
            `${variantName}/${roleName} 的 ${name} 负向探针期望 code=UNKNOWN_TOOL 且 ok 不为 true，实际 ${describeCalls(calls)}`,
          )
        }
      }
      const cuaCall = negative.entries.find((call) => call.name === 'cua_run_code')
      if (cuaCall) cuaUnknownTool = cuaCall.code === 'UNKNOWN_TOOL' && cuaCall.ok !== true
    }
  }
  comparison.negative = {
    cuaProbeRequired: variantName !== 'dynamic-only',
    requiredNames: [...NATIVE_NEGATIVE_TOOLS],
    cuaUnknownTool,
    observed: observedCalls(negative.entries),
  }

  // ---- 静态 allow 仅用于辅助诊断 --------------------------------------------
  if (tools !== null) {
    const base = STATIC_ALLOW[roleName]
    let expected = [...base]
    if ((roleName === 'dispatch-spike' || roleName === 'dispatch-executor') && expectedShell !== null) {
      expected = expected.filter((name) => !SHELL_TOOLS.includes(name) || name === expectedShell)
    }
    expected.sort()
    const expectedSet = new Set(expected)
    const missing = expected.filter((name) => !tools.has(name))
    const unexpected = [...tools].filter((name) => !expectedSet.has(name)).sort()
    comparison.staticAllow = {
      source: 'lib/executor.mjs',
      expected,
      matches: missing.length === 0 && unexpected.length === 0,
      missing,
      unexpected,
    }
  }

  return report
}

/**
 * 评估已采集的 stock 消融证据。
 *
 * @param {unknown} evidence 冻结形状的纯 JSON 证据。
 * @returns {{status: 'PASS' | 'FAIL' | 'INCONCLUSIVE',
 *            reasons: Array<{severity: 'inconclusive' | 'fail', code: string, message: string}>,
 *            comparisons: Array<object>}}
 */
export function evaluateAblation(evidence) {
  const reasons = []
  const comparisons = []
  const inc = (code, message) => reasons.push({ severity: 'inconclusive', code, message })
  const bad = (code, message) => reasons.push({ severity: 'fail', code, message })

  const finish = () => {
    const hasInconclusive = reasons.some((reason) => reason.severity === 'inconclusive')
    const hasFail = reasons.some((reason) => reason.severity === 'fail')
    const status = hasInconclusive ? 'INCONCLUSIVE' : hasFail ? 'FAIL' : 'PASS'
    return { status, reasons, comparisons }
  }

  if (!isRecord(evidence)) {
    inc('evidence.invalid', '证据必须是 JSON 对象')
    return finish()
  }

  // ---- 顶层证据版本、宿主版本、平台 -----------------------------------------
  if (evidence.schemaVersion === undefined || evidence.schemaVersion === null) {
    inc('evidence.schema-version-missing', '证据缺少 schemaVersion')
  } else if (evidence.schemaVersion !== 1) {
    inc(
      'evidence.schema-version-unsupported',
      `不支持的证据版本 schemaVersion=${format(evidence.schemaVersion)}，仅支持 1`,
    )
  }
  if (!isNonEmptyString(evidence.hostVersion)) {
    inc('evidence.host-version-missing', '证据缺少非空 hostVersion')
  } else if (evidence.hostVersion !== EXPECTED_HOST_VERSION) {
    inc(
      'evidence.host-version-unsupported',
      `hostVersion=${format(evidence.hostVersion)} 不受支持，仅接受精确的 '${EXPECTED_HOST_VERSION}'（不做前缀/大小写/空白归一）`,
    )
  }
  let expectedShell = null
  if (!isNonEmptyString(evidence.platform)) {
    inc('evidence.platform-missing', '证据缺少非空 platform')
  } else {
    expectedShell = Object.hasOwn(PLATFORM_SHELL, evidence.platform)
      ? PLATFORM_SHELL[evidence.platform]
      : null
    if (expectedShell === null) {
      inc(
        'evidence.platform-unsupported',
        `无法从 platform=${format(evidence.platform)} 判定平台 shell（支持 win32/linux/darwin/freebsd/openbsd/sunos/aix）`,
      )
    }
  }

  // ---- 变体唯一性、完整性 ---------------------------------------------------
  const variantMap = new Map()
  if (!Array.isArray(evidence.variants)) {
    inc(
      'evidence.variants-missing',
      evidence.variants === undefined ? '证据缺少 variants 数组' : 'evidence.variants 必须是数组',
    )
  } else {
    for (let index = 0; index < evidence.variants.length; index++) {
      const variant = evidence.variants[index]
      if (!isRecord(variant)) {
        inc('variant.invalid', `variants[${index}] 必须是对象`)
        continue
      }
      if (!EXPECTED_VARIANTS.includes(variant.name)) {
        inc('variant.name-invalid', `variants[${index}].name=${format(variant.name)} 不是受支持的变体`)
        continue
      }
      if (variantMap.has(variant.name)) {
        const first = variantMap.get(variant.name)
        if (isDeepStrictEqual(first, variant)) {
          inc('variant.duplicate', `变体 ${variant.name} 重复出现`)
        } else {
          inc('variant.conflict', `变体 ${variant.name} 重复出现且内容冲突`)
        }
        continue
      }
      variantMap.set(variant.name, variant)
    }
    for (const name of EXPECTED_VARIANTS) {
      if (!variantMap.has(name)) inc('variant.missing', `缺少变体 ${name}`)
    }
  }

  // ---- 每变体：bundleHash、角色唯一性、逐角色评估 ---------------------------
  const reports = new Map()
  for (const variantName of EXPECTED_VARIANTS) {
    const variant = variantMap.get(variantName)
    if (!variant) continue
    const roleReports = new Map()
    reports.set(variantName, roleReports)

    if (!isNonEmptyString(variant.bundleHash)) {
      inc('variant.bundle-hash-missing', `变体 ${variantName} 缺少非空 bundleHash，无法确认采集副本身份`)
    } else if (!SHA256_HEX.test(variant.bundleHash)) {
      inc(
        'variant.bundle-hash-invalid',
        `变体 ${variantName} 的 bundleHash=${format(variant.bundleHash)} 不是 64 位十六进制 SHA256（大小写 hex 均可）`,
      )
    }
    if (!Array.isArray(variant.roles)) {
      inc('variant.roles-missing', `变体 ${variantName} 缺少 roles 数组`)
      continue
    }

    const entries = new Map()
    for (let index = 0; index < variant.roles.length; index++) {
      const roleEntry = variant.roles[index]
      if (!isRecord(roleEntry)) {
        inc('role.invalid', `变体 ${variantName} 的 roles[${index}] 必须是对象`)
        continue
      }
      if (!EXPECTED_ROLES.includes(roleEntry.role)) {
        inc(
          'role.name-invalid',
          `变体 ${variantName} 的 roles[${index}].role=${format(roleEntry.role)} 不是受支持的角色`,
        )
        continue
      }
      if (entries.has(roleEntry.role)) {
        const first = entries.get(roleEntry.role)
        if (isDeepStrictEqual(first, roleEntry)) {
          inc('role.duplicate', `变体 ${variantName} 的角色 ${roleEntry.role} 重复出现`)
        } else {
          inc('role.conflict', `变体 ${variantName} 的角色 ${roleEntry.role} 重复出现且证据冲突`)
        }
        continue
      }
      entries.set(roleEntry.role, roleEntry)
    }

    for (const roleName of EXPECTED_ROLES) {
      if (!entries.has(roleName)) {
        inc('role.missing', `变体 ${variantName} 缺少角色 ${roleName}`)
        continue
      }
      const report = assessRole({
        variantName,
        roleName,
        entry: entries.get(roleName),
        expectedShell,
        platform: evidence.platform,
        inc,
        bad,
      })
      roleReports.set(roleName, report)
      comparisons.push(report.comparison)
    }
  }

  // ---- 删除门槛：both 与 native-only 每角色工具集合、完整 schema、schemaBytes、
  //      正向/负向调用结果摘要（按 name 对齐）全部一致 ------------------------
  for (const roleName of EXPECTED_ROLES) {
    const bothReport = reports.get('both')?.get(roleName)
    const nativeReport = reports.get('native-only')?.get(roleName)
    if (!bothReport || !nativeReport) continue
    const parity = {
      equal: null,
      onlyInBoth: [],
      onlyInNativeOnly: [],
      toolSetEqual: null,
      schemasEqual: null,
      schemaBytesEqual: null,
      positiveResultsEqual: null,
      negativeResultsEqual: null,
      positiveResultDifferences: [],
      negativeResultDifferences: [],
      schemaDifferences: [],
    }

    // 工具名集合（顺序无关）。
    if (bothReport.tools && nativeReport.tools) {
      const onlyInBoth = bothReport.comparison.tools.filter((name) => !nativeReport.tools.has(name))
      const onlyInNativeOnly = nativeReport.comparison.tools.filter((name) => !bothReport.tools.has(name))
      const equal = onlyInBoth.length === 0 && onlyInNativeOnly.length === 0
      parity.onlyInBoth = onlyInBoth
      parity.onlyInNativeOnly = onlyInNativeOnly
      parity.toolSetEqual = equal
      if (!equal) {
        bad(
          'parity.tool-set-mismatch',
          `角色 ${roleName}：both 与 native-only 的 header 工具集合不一致（仅 both: [${onlyInBoth.join(', ')}]；仅 native-only: [${onlyInNativeOnly.join(', ')}]）`,
        )
      }
    }

    // 完整 toolSchemas：按 schema.name 对齐后用 isDeepStrictEqual 深比较（数组顺序无关）。
    if (bothReport.schemaMap && nativeReport.schemaMap) {
      const bothNames = [...bothReport.schemaMap.keys()].sort()
      const nativeNames = [...nativeReport.schemaMap.keys()].sort()
      const onlyInBoth = bothNames.filter((name) => !nativeReport.schemaMap.has(name))
      const onlyInNativeOnly = nativeNames.filter((name) => !bothReport.schemaMap.has(name))
      const common = bothNames.filter((name) => nativeReport.schemaMap.has(name))
      const differing = common.filter(
        (name) => !isDeepStrictEqual(bothReport.schemaMap.get(name), nativeReport.schemaMap.get(name)),
      )
      const equal = onlyInBoth.length === 0 && onlyInNativeOnly.length === 0 && differing.length === 0
      parity.schemasEqual = equal
      parity.schemaDifferences = differing
      if (!equal) {
        bad(
          'parity.tool-schemas-mismatch',
          `角色 ${roleName}：both 与 native-only 的完整 toolSchemas 按 schema.name 对齐深比较不一致（仅 both: [${onlyInBoth.join(', ')}]；仅 native-only: [${onlyInNativeOnly.join(', ')}]；同名但内容不同: [${differing.join(', ')}]）`,
        )
      }
    }

    // schemaBytes 必须相同。
    if (bothReport.reportedBytesValid && nativeReport.reportedBytesValid) {
      const bothBytes = bothReport.comparison.schemaBytes.reported
      const nativeBytes = nativeReport.comparison.schemaBytes.reported
      const equal = bothBytes === nativeBytes
      parity.schemaBytesEqual = equal
      if (!equal) {
        bad(
          'parity.schema-bytes-mismatch',
          `角色 ${roleName}：both 的 schemaBytes=${bothBytes} 与 native-only 的 schemaBytes=${nativeBytes} 不相同`,
        )
      }
    }

    // 正向调用结果摘要：按 name 对齐 ok 与归一 code。
    if (bothReport.positiveSummary && nativeReport.positiveSummary) {
      const result = compareSummaries(bothReport.positiveSummary, nativeReport.positiveSummary)
      parity.positiveResultsEqual = result.equal
      parity.positiveResultDifferences = result.differences
      if (!result.equal) {
        bad(
          'parity.positive-results-mismatch',
          `角色 ${roleName}：both 与 native-only 的正向调用结果摘要不一致（按 name 对齐 ok 与归一 code）：${result.differences.join('; ')}`,
        )
      }
    }

    // 负向调用结果摘要：按 name 对齐 ok 与归一 code（忽略 outputExcerpt 等变体特定字段）。
    if (bothReport.negativeSummary && nativeReport.negativeSummary) {
      const result = compareSummaries(bothReport.negativeSummary, nativeReport.negativeSummary)
      parity.negativeResultsEqual = result.equal
      parity.negativeResultDifferences = result.differences
      if (!result.equal) {
        bad(
          'parity.negative-results-mismatch',
          `角色 ${roleName}：both 与 native-only 的负向调用结果摘要不一致（按 name 对齐 ok 与归一 code）：${result.differences.join('; ')}`,
        )
      }
    }

    const aspects = [
      parity.toolSetEqual,
      parity.schemasEqual,
      parity.schemaBytesEqual,
      parity.positiveResultsEqual,
      parity.negativeResultsEqual,
    ]
    parity.equal = aspects.includes(false) ? false : aspects.every((value) => value === true) ? true : null
    bothReport.comparison.parity = { comparedWith: 'native-only', ...parity }
    nativeReport.comparison.parity = { comparedWith: 'both', ...parity }
  }

  // ---- 两层差异：dynamic-only 至少一个角色实际含 cua_run_code --------------
  const dynamicReports = reports.get('dynamic-only')
  if (dynamicReports) {
    const dynamicRoleReports = EXPECTED_ROLES.map((roleName) => dynamicReports.get(roleName))
    const completeTools = dynamicRoleReports.every((report) => report?.tools)
    const rolesWithCua = dynamicRoleReports
      .filter((report) => report?.tools?.has('cua_run_code'))
      .map((report) => report.role)
    const anyObserved = rolesWithCua.length > 0
    if (completeTools && !anyObserved) {
      bad(
        'dynamic.cua-not-observed',
        'dynamic-only 三个角色的 header 工具集合均不含 cua_run_code，无法证明静态 allow 与动态 deny 的两层差异',
      )
    }
    for (const report of dynamicRoleReports) {
      if (!report) continue
      report.comparison.dynamicCua = {
        roleContainsCua: report.comparison.cuaRunCode,
        rolesWithCua,
        anyRoleContainsCua: anyObserved ? true : completeTools ? false : null,
      }
    }
  }

  return finish()
}
