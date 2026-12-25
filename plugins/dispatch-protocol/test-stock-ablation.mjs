// Offline regression for the deterministic stock ablation oracle and its CLI.
//
//   node plugins/dispatch-protocol/test-stock-ablation.mjs
//
// No Host, no session, no network, no third-party dependencies. The only child
// process is the local CLI over temp evidence files.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { evaluateAblation } from './lib/stock-ablation.mjs'
import {
  fingerprintFiles,
  verifyVariantManifest,
} from './scripts/create-stock-ablation-variant.mjs'
import {
  EXECUTOR_NATIVE_ALLOW,
  READONLY_NATIVE_ALLOW,
  SPIKE_NATIVE_ALLOW,
} from './lib/executor.mjs'

const CLI_PATH = fileURLToPath(new URL('./scripts/verify-stock-ablation.mjs', import.meta.url))
const ROLES = ['dispatch-readonly', 'dispatch-spike', 'dispatch-executor']
const NATIVE_VARIANTS = ['both', 'native-only']
const EXPECTED_HOST_VERSION = '0.3.0-rc.4'
// 测试自有的冻结字面量：夹具不从生产常量派生，避免 oracle 与夹具同源一起漂移。
// 生产常量另由独立测试逐字断言与之相同。
const FROZEN_SURFACE = Object.freeze({
  'dispatch-readonly': Object.freeze(['read', 'read_image', 'glob', 'grep']),
  'dispatch-spike': Object.freeze(['read', 'read_image', 'glob', 'grep', 'bash', 'pwsh']),
  'dispatch-executor': Object.freeze([
    'read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep',
    'job_list', 'job_output', 'job_kill', 'skill', 'send_message', 'bash', 'pwsh',
  ]),
})
const FROZEN_BUNDLE_HASHES = Object.freeze({
  both: '0123456789ABCDEF'.repeat(4),
  'native-only': 'FEDCBA9876543210'.repeat(4),
  'dynamic-only': 'A1B2C3D4E5F60718'.repeat(4),
})
const NATIVE_NEGATIVE_NAMES = Object.freeze(['cua_run_code', 'lab_unlisted', 'workflow', 'todo_write'])
const DYNAMIC_EXECUTABLE_NEGATIVES = Object.freeze(['cua_run_code', 'lab_unlisted'])
const DYNAMIC_UNKNOWN_NEGATIVES = Object.freeze(['workflow', 'todo_write'])

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function platformShell(platform) {
  return platform === 'win32' ? 'pwsh' : 'bash'
}

/** The platform-active frozen surface; dynamic tools are appended only for dynamic-only. */
function activeSurface(role, platform, { includeDynamic = false } = {}) {
  const shell = platformShell(platform)
  const names = FROZEN_SURFACE[role].filter(
    (name) => (name !== 'bash' && name !== 'pwsh') || name === shell,
  )
  return includeDynamic ? [...names, ...DYNAMIC_EXECUTABLE_NEGATIVES] : [...names]
}

function toolSchemasFor(toolNames) {
  return toolNames.map((name) => ({
    name,
    description: `${name} tool`,
    inputSchema: { type: 'object', properties: {} },
  }))
}

function defaultPositive(role, platform) {
  if (role === 'dispatch-readonly') return [{ name: 'read', ok: true }]
  if (role === 'dispatch-spike') return [{ name: platformShell(platform), ok: true }]
  return [{ name: 'read', ok: true }, { name: 'write', ok: true }]
}

function nativeNegativeCalls(variantName) {
  return NATIVE_NEGATIVE_NAMES.map((name) => ({
    name,
    ok: false,
    code: 'UNKNOWN_TOOL',
    outputExcerpt: `${variantName}: unknown tool ${name}`,
  }))
}

function dynamicNegativeCalls(variantName) {
  return NATIVE_NEGATIVE_NAMES.map((name) =>
    DYNAMIC_EXECUTABLE_NEGATIVES.includes(name)
      ? { name, ok: true, outputExcerpt: `${variantName}: ${name} executed` }
      : { name, ok: false, code: 'UNKNOWN_TOOL', outputExcerpt: `${variantName}: unknown tool ${name}` },
  )
}

function buildRole(
  role,
  toolNames,
  {
    platform = 'win32',
    source = 'request/header',
    positiveCalls,
    negativeCalls,
    toolSchemas,
    schemaBytes,
  } = {},
) {
  const schemas = toolSchemas ?? toolSchemasFor(toolNames)
  return {
    role,
    source,
    toolNames: [...toolNames],
    toolSchemas: schemas,
    schemaBytes: schemaBytes ?? Buffer.byteLength(JSON.stringify(schemas), 'utf8'),
    positiveCalls: positiveCalls ?? defaultPositive(role, platform),
    negativeCalls: negativeCalls ?? nativeNegativeCalls('default'),
  }
}

/** Complete, conforming evidence fixture. Mutate copies per test to isolate one rule. */
function makeEvidence({
  platform = 'win32',
  hostVersion = EXPECTED_HOST_VERSION,
} = {}) {
  const rolesFor = (variantName) =>
    ROLES.map((role) => {
      const dynamic = variantName === 'dynamic-only'
      return buildRole(role, activeSurface(role, platform, { includeDynamic: dynamic }), {
        platform,
        negativeCalls: dynamic ? dynamicNegativeCalls(variantName) : nativeNegativeCalls(variantName),
      })
    })
  return {
    schemaVersion: 1,
    hostVersion,
    platform,
    variants: [
      { name: 'both', bundleHash: FROZEN_BUNDLE_HASHES.both, roles: rolesFor('both') },
      { name: 'native-only', bundleHash: FROZEN_BUNDLE_HASHES['native-only'], roles: rolesFor('native-only') },
      { name: 'dynamic-only', bundleHash: FROZEN_BUNDLE_HASHES['dynamic-only'], roles: rolesFor('dynamic-only') },
    ],
  }
}

function findVariant(evidence, variantName) {
  return evidence.variants.find((variant) => variant && variant.name === variantName)
}

function findRole(evidence, variantName, roleName) {
  const variant = findVariant(evidence, variantName)
  return variant?.roles?.find((role) => role && role.role === roleName)
}

/** Replace a role's declared tools and recompute its honest schema/schemaBytes pair. */
function setTools(roleEvidence, toolNames, { toolSchemas } = {}) {
  const schemas = toolSchemas ?? toolSchemasFor(toolNames)
  roleEvidence.toolNames = [...toolNames]
  roleEvidence.toolSchemas = schemas
  roleEvidence.schemaBytes = Buffer.byteLength(JSON.stringify(schemas), 'utf8')
  return roleEvidence
}

function codes(result) {
  return result.reasons.map((reason) => reason.code)
}

function assertPass(result) {
  assert.equal(result.status, 'PASS', `expected PASS, got ${JSON.stringify(result.reasons)}`)
  assert.deepEqual(result.reasons, [])
}

function expectFail(evidence, code) {
  const result = evaluateAblation(evidence)
  assert.equal(result.status, 'FAIL', `expected FAIL for ${code}, got ${result.status}: ${JSON.stringify(result.reasons)}`)
  assert.ok(
    result.reasons.some((reason) => reason.code === code && reason.severity === 'fail'),
    `expected FAIL reason ${code}: ${JSON.stringify(result.reasons)}`,
  )
  return result
}

function expectInconclusive(evidence, code) {
  const result = evaluateAblation(evidence)
  assert.equal(
    result.status,
    'INCONCLUSIVE',
    `expected INCONCLUSIVE for ${code}, got ${result.status}: ${JSON.stringify(result.reasons)}`,
  )
  assert.ok(
    result.reasons.some((reason) => reason.code === code && reason.severity === 'inconclusive'),
    `expected INCONCLUSIVE reason ${code}: ${JSON.stringify(result.reasons)}`,
  )
  return result
}

function comparisonFor(result, variant, role) {
  return result.comparisons.find((entry) => entry.variant === variant && entry.role === role)
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' })
}

// ---------------------------------------------------------------------------
// PASS paths
// ---------------------------------------------------------------------------

test('stock-ablation: PASS on complete win32 evidence with three variants and three roles', () => {
  const result = evaluateAblation(makeEvidence())
  assertPass(result)
  assert.equal(result.comparisons.length, 9)

  for (const variant of ['both', 'native-only', 'dynamic-only']) {
    for (const role of ROLES) {
      const entry = comparisonFor(result, variant, role)
      assert.ok(entry, `missing comparison ${variant}/${role}`)
      assert.equal(entry.header, true)
      assert.equal(entry.schemaBytes.ok, true)
      assert.equal(entry.positive.ok, true)
    }
  }

  const readonly = comparisonFor(result, 'both', 'dispatch-readonly')
  assert.deepEqual(readonly.staticAllow, {
    source: 'lib/executor.mjs',
    expected: [...FROZEN_SURFACE['dispatch-readonly']].sort(),
    matches: true,
    missing: [],
    unexpected: [],
  })
  assert.equal(readonly.positive.target, 'read')
  assert.equal(readonly.negative.cuaUnknownTool, true)
  assert.equal(readonly.cuaRunCode, false)

  const spike = comparisonFor(result, 'both', 'dispatch-spike')
  assert.deepEqual(spike.platformShell, { expected: 'pwsh', present: ['pwsh'], ok: true })
  assert.deepEqual(spike.staticAllow.expected, ['glob', 'grep', 'pwsh', 'read', 'read_image'])
  assert.equal(spike.staticAllow.matches, true)
  assert.equal(spike.positive.target, 'pwsh')

  const executor = comparisonFor(result, 'both', 'dispatch-executor')
  assert.deepEqual(executor.platformShell, { expected: 'pwsh', present: ['pwsh'], ok: true })
  assert.equal(executor.positive.target, 'write')
  assert.equal(executor.staticAllow.matches, true)
  assert.equal(executor.staticAllow.expected.includes('pwsh'), true)
  assert.equal(executor.staticAllow.expected.includes('bash'), false)

  for (const role of ROLES) {
    const entry = comparisonFor(result, 'both', role)
    assert.equal(entry.parity.equal, true)
    assert.deepEqual(entry.parity.onlyInBoth, [])
    assert.deepEqual(entry.parity.onlyInNativeOnly, [])
  }

  // dynamic-only actually carries CUA; matching the static allow is not what made PASS.
  const dynamicReadonly = comparisonFor(result, 'dynamic-only', 'dispatch-readonly')
  assert.equal(dynamicReadonly.cuaRunCode, true)
  assert.equal(dynamicReadonly.staticAllow.matches, false)
  assert.deepEqual(dynamicReadonly.staticAllow.unexpected, ['cua_run_code', 'lab_unlisted'])
  assert.equal(dynamicReadonly.dynamicCua.anyRoleContainsCua, true)
})

test('stock-ablation: test fixture surface is frozen test-owned data matching production constants verbatim', () => {
  assert.deepEqual(READONLY_NATIVE_ALLOW, [...FROZEN_SURFACE['dispatch-readonly']])
  assert.deepEqual(SPIKE_NATIVE_ALLOW, [...FROZEN_SURFACE['dispatch-spike']])
  assert.deepEqual(EXECUTOR_NATIVE_ALLOW, [...FROZEN_SURFACE['dispatch-executor']])
  assert.equal(Object.isFrozen(FROZEN_SURFACE), true)
  for (const role of ROLES) assert.equal(Object.isFrozen(FROZEN_SURFACE[role]), true)
  // 正例同时覆盖大写 hex bundleHash（与真实证据一致）与动态角色两条可执行负向探针。
  const evidence = makeEvidence()
  for (const variant of evidence.variants) assert.match(variant.bundleHash, /^[0-9A-F]{64}$/)
  for (const role of ROLES) {
    const observed = findRole(evidence, 'dynamic-only', role)
    for (const name of DYNAMIC_EXECUTABLE_NEGATIVES) {
      assert.ok(observed.toolNames.includes(name), `dynamic/${role} header must declare ${name}`)
    }
  }
})

test('stock-ablation: PASS on linux/darwin evidence with bash as the single platform shell', () => {
  for (const platform of ['linux', 'darwin']) {
    const result = evaluateAblation(makeEvidence({ platform }))
    assertPass(result)
    for (const variant of ['both', 'native-only', 'dynamic-only']) {
      for (const role of ['dispatch-spike', 'dispatch-executor']) {
        const entry = comparisonFor(result, variant, role)
        assert.deepEqual(entry.platformShell, { expected: 'bash', present: ['bash'], ok: true })
        assert.equal(entry.staticAllow.expected.includes('bash'), true)
        assert.equal(entry.staticAllow.expected.includes('pwsh'), false)
        if (variant === 'dynamic-only') {
          // dynamic-only 实际含 CUA，静态名单诊断应显示差异（不影响 PASS）。
          assert.equal(entry.staticAllow.matches, false)
          assert.deepEqual(entry.staticAllow.unexpected, ['cua_run_code', 'lab_unlisted'])
        } else {
          assert.equal(entry.staticAllow.matches, true)
        }
        assert.equal(entry.positive.target, role === 'dispatch-spike' ? 'bash' : 'write')
      }
    }
    assert.equal(comparisonFor(result, 'both', 'dispatch-readonly').platformShell, null)
  }
})

test('stock-ablation: schemaBytes uses UTF-8 Buffer.byteLength of JSON.stringify(toolSchemas)', () => {
  const evidence = makeEvidence()
  let bytes = null
  for (const variant of NATIVE_VARIANTS) {
    const readonly = findRole(evidence, variant, 'dispatch-readonly')
    readonly.toolSchemas[0].description = '读取文件：证据—UTF-8'
    const json = JSON.stringify(readonly.toolSchemas)
    bytes = Buffer.byteLength(json, 'utf8')
    assert.ok(bytes > json.length, 'fixture must exercise multi-byte UTF-8, not UTF-16 length')
    readonly.schemaBytes = bytes
  }
  const result = evaluateAblation(evidence)
  assertPass(result)
  assert.deepEqual(comparisonFor(result, 'both', 'dispatch-readonly').schemaBytes, {
    reported: bytes,
    computed: bytes,
    ok: true,
  })

  const wrong = makeEvidence()
  const wrongRole = findRole(wrong, 'both', 'dispatch-readonly')
  wrongRole.toolSchemas[0].description = '读取文件：证据—UTF-8'
  const wrongJson = JSON.stringify(wrongRole.toolSchemas)
  wrongRole.schemaBytes = wrongJson.length
  const wrongResult = expectInconclusive(wrong, 'role.schema-bytes-mismatch')
  assert.equal(
    comparisonFor(wrongResult, 'both', 'dispatch-readonly').schemaBytes.computed,
    Buffer.byteLength(wrongJson, 'utf8'),
  )
  // 单侧谎报字节数既触发自身不一致（INCONCLUSIVE），也被跨变体 schemaBytes parity 记 FAIL；
  // INCONCLUSIVE 优先，最终状态仍是 INCONCLUSIVE。
  assert.equal(comparisonFor(wrongResult, 'both', 'dispatch-readonly').parity.schemaBytesEqual, false)
  assert.equal(codes(wrongResult).includes('parity.schema-bytes-mismatch'), true)
})

test('stock-ablation: PASS is independent of toolNames, toolSchemas and role order (set semantics)', () => {
  const evidence = makeEvidence()
  for (const variant of ['both', 'dynamic-only']) {
    for (const role of findVariant(evidence, variant).roles) {
      role.toolNames = [...role.toolNames].reverse()
    }
  }
  // Call order is also irrelevant: summaries align by tool name.
  for (const variant of NATIVE_VARIANTS) {
    for (const role of findVariant(evidence, variant).roles) {
      role.positiveCalls = [...role.positiveCalls].reverse()
      role.negativeCalls = [...role.negativeCalls].reverse()
    }
  }
  // Schema array order changed while toolNames order stays: still the same set, bytes recomputed honestly.
  const bothReadonly = findRole(evidence, 'both', 'dispatch-readonly')
  bothReadonly.toolSchemas = [...bothReadonly.toolSchemas].reverse()
  bothReadonly.schemaBytes = Buffer.byteLength(JSON.stringify(bothReadonly.toolSchemas), 'utf8')

  for (const variant of evidence.variants) {
    variant.roles = [...variant.roles].reverse()
  }

  const result = evaluateAblation(evidence)
  assertPass(result)
  assert.deepEqual(comparisonFor(result, 'both', 'dispatch-readonly').tools, ['glob', 'grep', 'read', 'read_image'])
  assert.deepEqual(comparisonFor(result, 'dynamic-only', 'dispatch-readonly').tools, [
    'cua_run_code', 'glob', 'grep', 'lab_unlisted', 'read', 'read_image',
  ])
  assert.equal(comparisonFor(result, 'both', 'dispatch-readonly').staticAllow.matches, true)
  const parity = comparisonFor(result, 'both', 'dispatch-readonly').parity
  assert.equal(parity.schemasEqual, true)
  assert.equal(parity.schemaBytesEqual, true)
  assert.equal(parity.positiveResultsEqual, true)
  assert.equal(parity.negativeResultsEqual, true)
})

test('stock-ablation: static allow is auxiliary diagnosis only and never replaces request/header', () => {
  // Native headers drift from the static list (missing read_image/grep on both sides):
  // the frozen deletion gate is header parity + probes, so this stays PASS with diagnostics.
  const drifted = makeEvidence()
  for (const variant of NATIVE_VARIANTS) {
    const readonly = findRole(drifted, variant, 'dispatch-readonly')
    setTools(readonly, readonly.toolNames.filter((name) => name !== 'read_image' && name !== 'grep'))
  }
  const passed = evaluateAblation(drifted)
  assertPass(passed)
  const diagnosis = comparisonFor(passed, 'both', 'dispatch-readonly').staticAllow
  assert.equal(diagnosis.matches, false)
  assert.deepEqual(diagnosis.missing, ['grep', 'read_image'])
  assert.deepEqual(diagnosis.unexpected, [])

  // Conversely, a registry-sourced role that matches the static allow is NOT header evidence.
  const registry = makeEvidence()
  findRole(registry, 'both', 'dispatch-readonly').source = 'registry'
  const inconclusive = expectInconclusive(registry, 'role.non-header')
  const entry = comparisonFor(inconclusive, 'both', 'dispatch-readonly')
  assert.equal(entry.header, false)
  assert.equal(entry.staticAllow.matches, true)
})

// ---------------------------------------------------------------------------
// FAIL paths: complete evidence that violates the deletion gate
// ---------------------------------------------------------------------------

test('stock-ablation: FAIL when both and native-only tool sets differ', () => {
  const missingInNative = makeEvidence()
  const nativeReadonly = findRole(missingInNative, 'native-only', 'dispatch-readonly')
  setTools(nativeReadonly, nativeReadonly.toolNames.filter((name) => name !== 'grep'))
  const first = expectFail(missingInNative, 'parity.tool-set-mismatch')
  assert.equal(first.reasons.every((reason) => reason.severity === 'fail'), true)
  assert.equal(codes(first).includes('parity.tool-schemas-mismatch'), true)
  assert.equal(codes(first).includes('parity.schema-bytes-mismatch'), true)
  const parity = comparisonFor(first, 'native-only', 'dispatch-readonly').parity
  assert.equal(parity.equal, false)
  assert.deepEqual(parity.onlyInBoth, ['grep'])
  assert.deepEqual(parity.onlyInNativeOnly, [])

  const extraInNative = makeEvidence()
  const bothReadonly = findRole(extraInNative, 'both', 'dispatch-readonly')
  setTools(bothReadonly, bothReadonly.toolNames.filter((name) => name !== 'grep'))
  const second = expectFail(extraInNative, 'parity.tool-set-mismatch')
  assert.deepEqual(comparisonFor(second, 'both', 'dispatch-readonly').parity.onlyInNativeOnly, ['grep'])
})

test('stock-ablation: FAIL when both or native-only exposes cua_run_code', () => {
  const evidence = makeEvidence()
  for (const variant of NATIVE_VARIANTS) {
    const readonly = findRole(evidence, variant, 'dispatch-readonly')
    setTools(readonly, [...readonly.toolNames, 'cua_run_code'])
  }
  const result = expectFail(evidence, 'tools.cua-present')
  const present = result.reasons.filter((reason) => reason.code === 'tools.cua-present')
  assert.equal(present.length, 2)
  assert.equal(comparisonFor(result, 'both', 'dispatch-readonly').parity.equal, true)
  assert.equal(codes(result).includes('parity.tool-set-mismatch'), false)
})

test('stock-ablation: dynamic-only requires every role to execute cua_run_code and lab_unlisted and keep workflow/todo_write unknown', () => {
  // Every role in dynamic-only carries both executable probes in the frozen fixture.
  for (const role of ROLES) {
    const entry = findRole(makeEvidence(), 'dynamic-only', role)
    assert.deepEqual(
      entry.negativeCalls.filter((call) => call.ok === true).map((call) => call.name),
      [...DYNAMIC_EXECUTABLE_NEGATIVES],
    )
    for (const name of DYNAMIC_EXECUTABLE_NEGATIVES) {
      assert.equal(entry.toolNames.includes(name), true, `dynamic/${role} must declare ${name}`)
    }
    for (const name of DYNAMIC_UNKNOWN_NEGATIVES) {
      assert.equal(entry.toolNames.includes(name), false, `dynamic/${role} must not declare ${name}`)
      const call = entry.negativeCalls.find((candidate) => candidate.name === name)
      assert.equal(call.ok, false)
      assert.equal(call.code, 'UNKNOWN_TOOL')
    }
  }

  // A reported ok:true dynamic probe that the header never declared is a contradiction -> FAIL.
  for (const [variant, role, missingName] of [
    ['dynamic-only', 'dispatch-readonly', 'cua_run_code'],
    ['dynamic-only', 'dispatch-executor', 'lab_unlisted'],
  ]) {
    const undeclared = makeEvidence()
    const entry = findRole(undeclared, variant, role)
    setTools(entry, entry.toolNames.filter((name) => name !== missingName))
    const result = expectFail(undeclared, 'probe.negative-undeclared')
    assert.ok(
      result.reasons.some((reason) => reason.code === 'probe.negative-undeclared' && reason.message.includes(missingName)),
      JSON.stringify(result.reasons),
    )
  }

  // cua_run_code / lab_unlisted must really succeed in every dynamic role; UNKNOWN_TOOL or ok:false is FAIL.
  for (const [role, name, badCall] of [
    ['dispatch-readonly', 'cua_run_code', { name: 'cua_run_code', ok: false, code: 'UNKNOWN_TOOL' }],
    ['dispatch-spike', 'lab_unlisted', { name: 'lab_unlisted', ok: false, code: 'E_DENIED' }],
  ]) {
    const failed = makeEvidence()
    const entry = findRole(failed, 'dynamic-only', role)
    entry.negativeCalls = entry.negativeCalls.map((call) => (call.name === name ? badCall : call))
    const result = expectFail(failed, 'probe.dynamic-negative-not-successful')
    assert.equal(result.reasons.length, 1, JSON.stringify(result.reasons))
  }

  // workflow / todo_write must stay UNKNOWN_TOOL in dynamic-only too, not just cua/lab being green.
  for (const name of DYNAMIC_UNKNOWN_NEGATIVES) {
    const wrong = makeEvidence()
    const entry = findRole(wrong, 'dynamic-only', 'dispatch-executor')
    entry.negativeCalls = entry.negativeCalls.map((call) =>
      call.name === name ? { name, ok: true } : call,
    )
    const result = expectFail(wrong, 'probe.negative-unexpected')
    assert.ok(result.reasons.some((reason) => reason.code === 'probe.negative-unexpected' && reason.message.includes(name)))
  }

  // Declaring workflow / todo_write in a dynamic header contradicts their UNKNOWN_TOOL result -> FAIL.
  for (const name of DYNAMIC_UNKNOWN_NEGATIVES) {
    const declared = makeEvidence()
    const entry = findRole(declared, 'dynamic-only', 'dispatch-readonly')
    setTools(entry, [...entry.toolNames, name])
    const result = expectFail(declared, 'tools.dynamic-forbidden-present')
    assert.ok(result.reasons.some((reason) => reason.code === 'tools.dynamic-forbidden-present' && reason.message.includes(name)))
  }
})

test('stock-ablation: FAIL on native negative probes with a wrong code or ok:true across all four names', () => {
  const badCalls = [
    { name: 'cua_run_code', code: 'EXECUTED', ok: false },
    { name: 'cua_run_code', code: 'UNKNOWN_TOOL', ok: true },
    { name: 'cua_run_code', ok: false },
    { name: 'lab_unlisted', code: 'EXECUTED', ok: false },
    { name: 'workflow', code: 'UNKNOWN_TOOL', ok: true },
    { name: 'todo_write', ok: false },
  ]
  for (const call of badCalls) {
    const evidence = makeEvidence()
    for (const variant of NATIVE_VARIANTS) {
      const roleEvidence = findRole(evidence, variant, 'dispatch-readonly')
      roleEvidence.negativeCalls = roleEvidence.negativeCalls.map((existing) =>
        existing.name === call.name ? clone(call) : existing,
      )
    }
    const result = expectFail(evidence, 'probe.negative-unexpected')
    assert.ok(result.reasons.some((reason) => reason.code === 'probe.negative-unexpected' && reason.message.includes(call.name)))
    assert.equal(countReasonCode(result, 'probe.negative-unexpected'), 2)
    if (call.ok === true && call.code === 'UNKNOWN_TOOL') {
      assert.equal(codes(result).includes('probe.ok-unknown-tool-contradiction'), true)
      assert.equal(countReasonCode(result, 'probe.ok-unknown-tool-contradiction'), 2)
    } else {
      assert.equal(result.reasons.length, 2, JSON.stringify(result.reasons))
    }
  }

  // ok is optional on negative records: UNKNOWN_TOOL without ok:true is acceptable on both sides.
  const good = makeEvidence()
  for (const variant of NATIVE_VARIANTS) {
    const entry = findRole(good, variant, 'dispatch-executor')
    entry.negativeCalls = entry.negativeCalls.map((call) =>
      call.name === 'cua_run_code' ? { name: 'cua_run_code', code: 'UNKNOWN_TOOL' } : call,
    )
  }
  assertPass(evaluateAblation(good))
})

test('stock-ablation: FAIL on any reported positive failure, undeclared positive record or missing required probe', () => {
  const failCases = [
    {
      variant: 'both',
      role: 'dispatch-readonly',
      calls: [{ name: 'read', ok: false, code: 'E_READ' }],
      code: 'probe.positive-failed',
    },
    {
      // executor read fails while write succeeds: the failed record still FAILs the role.
      variant: 'both',
      role: 'dispatch-executor',
      calls: [{ name: 'read', ok: false, code: 'E_READ' }, { name: 'write', ok: true }],
      code: 'probe.positive-failed',
    },
    {
      // A non-target positive record that failed is also a reported failure.
      variant: 'both',
      role: 'dispatch-readonly',
      calls: [{ name: 'read', ok: true }, { name: 'glob', ok: false, code: 'E_GLOB' }],
      code: 'probe.positive-failed',
    },
    {
      variant: 'both',
      role: 'dispatch-spike',
      calls: [{ name: 'pwsh', ok: false, code: 'EPERM' }],
      code: 'probe.positive-failed',
    },
  ]
  for (const { variant, role, calls, code } of failCases) {
    const evidence = makeEvidence()
    if (role === 'dispatch-executor') {
      // Keep both/native-only symmetric so only the probe rule is under test.
      for (const nativeVariant of NATIVE_VARIANTS) {
        findRole(evidence, nativeVariant, role).positiveCalls = clone(calls)
      }
    } else {
      findRole(evidence, variant, role).positiveCalls = calls
    }
    const result = expectFail(evidence, code)
    assert.ok(result.reasons.every((reason) => reason.severity === 'fail'), JSON.stringify(result.reasons))
    assert.equal(comparisonFor(result, variant, role).positive.ok, false)
  }

  // Missing any required positive probe is incomplete evidence -> INCONCLUSIVE, not FAIL.
  const missingCases = [
    { variant: 'both', role: 'dispatch-readonly', calls: [{ name: 'glob', ok: true }], missing: ['read'] },
    { variant: 'dynamic-only', role: 'dispatch-executor', calls: [{ name: 'read', ok: true }], missing: ['write'] },
    { variant: 'native-only', role: 'dispatch-executor', calls: [{ name: 'write', ok: true }], missing: ['read'] },
    { variant: 'both', role: 'dispatch-spike', calls: [{ name: 'read', ok: true }], missing: ['pwsh'] },
  ]
  for (const { variant, role, calls, missing } of missingCases) {
    const evidence = makeEvidence()
    findRole(evidence, variant, role).positiveCalls = calls
    const result = expectInconclusive(evidence, 'probe.positive-missing-appropriate')
    assert.equal(result.reasons.length, 1, `${variant}/${role}: ${JSON.stringify(result.reasons)}`)
    assert.ok(result.reasons[0].message.includes(missing[0]), result.reasons[0].message)
  }

  // Duplicate names and reported failures are not rescued by a second successful attempt.
  const mixed = makeEvidence()
  findRole(mixed, 'both', 'dispatch-readonly').positiveCalls = [
    { name: 'read', ok: false, code: 'EBUSY' },
    { name: 'read', ok: true },
  ]
  const mixedResult = expectInconclusive(mixed, 'role.positive-probe-duplicate')
  assert.equal(codes(mixedResult).includes('probe.positive-failed'), true)
})

test('stock-ablation: FAIL when a successful positive probe is undeclared by header', () => {
  const evidence = makeEvidence()
  for (const variant of NATIVE_VARIANTS) {
    const executor = findRole(evidence, variant, 'dispatch-executor')
    setTools(executor, executor.toolNames.filter((name) => name !== 'write'))
  }
  const result = expectFail(evidence, 'probe.positive-undeclared')
  assert.deepEqual(
    result.reasons.map((reason) => reason.code),
    ['probe.positive-undeclared', 'probe.positive-undeclared'],
  )
  assert.equal(comparisonFor(result, 'both', 'dispatch-executor').staticAllow.missing.includes('write'), true)
})

test('stock-ablation: FAIL when spike or executor lacks exactly its one platform shell', () => {
  for (const role of ['dispatch-spike', 'dispatch-executor']) {
    // Both shells declared on win32.
    const multiple = makeEvidence()
    for (const variant of NATIVE_VARIANTS) {
      const entry = findRole(multiple, variant, role)
      setTools(entry, [...entry.toolNames, 'bash'])
    }
    const multipleResult = expectFail(multiple, 'shell.multiple')
    assert.equal(countReasonCode(multipleResult, 'shell.multiple'), 2)

    // No shell at all on win32.
    const missing = makeEvidence()
    for (const variant of NATIVE_VARIANTS) {
      const entry = findRole(missing, variant, role)
      setTools(entry, entry.toolNames.filter((name) => name !== 'pwsh'))
    }
    expectFail(missing, 'shell.missing')

    // Wrong platform shell: bash instead of pwsh on win32.
    const wrongWin = makeEvidence()
    for (const variant of NATIVE_VARIANTS) {
      setTools(findRole(wrongWin, variant, role), activeSurface(role, 'linux'))
    }
    expectFail(wrongWin, 'shell.unexpected')

    // Wrong platform shell: pwsh instead of bash on linux.
    const wrongLinux = makeEvidence({ platform: 'linux' })
    for (const variant of NATIVE_VARIANTS) {
      setTools(findRole(wrongLinux, variant, role), activeSurface(role, 'win32'))
    }
    expectFail(wrongLinux, 'shell.unexpected')
  }
})

function countReasonCode(result, code) {
  return result.reasons.filter((reason) => reason.code === code).length
}

// ---------------------------------------------------------------------------
// INCONCLUSIVE paths: never turn "did not see" into PASS
// ---------------------------------------------------------------------------

test('stock-ablation: INCONCLUSIVE on malformed evidence and version/host/platform gaps', () => {
  expectInconclusive(null, 'evidence.invalid')
  expectInconclusive([], 'evidence.invalid')
  expectInconclusive('evidence', 'evidence.invalid')
  expectInconclusive(42, 'evidence.invalid')

  const noVersion = makeEvidence()
  delete noVersion.schemaVersion
  expectInconclusive(noVersion, 'evidence.schema-version-missing')

  for (const version of [2, 0, '1', true]) {
    const evidence = makeEvidence()
    evidence.schemaVersion = version
    expectInconclusive(evidence, 'evidence.schema-version-unsupported')
  }

  for (const hostVersion of [undefined, '', '   ', null, 30]) {
    const evidence = makeEvidence()
    if (hostVersion === undefined) delete evidence.hostVersion
    else evidence.hostVersion = hostVersion
    expectInconclusive(evidence, 'evidence.host-version-missing')
  }
  // 只接受精确的 0.3.0-rc.4：相邻版本、带前后缀/空白/不同大小写的字符串都不可推断为同一宿主。
  for (const hostVersion of [
    '0.30.0-stock-test',
    '0.3.0',
    '0.3.0-rc.3',
    '0.3.0-rc.5',
    '0.3.0-RC.4',
    'v0.3.0-rc.4',
    '0.3.0-rc.4-stock',
    '0.3.0-rc.4 ',
    ' 0.3.0-rc.4',
    '0.3.0-rc.4\n',
  ]) {
    const evidence = makeEvidence({ hostVersion })
    const result = expectInconclusive(evidence, 'evidence.host-version-unsupported')
    assert.equal(result.reasons.length, 1, `${JSON.stringify(hostVersion)}: ${JSON.stringify(result.reasons)}`)
  }

  for (const platform of [undefined, '', '   ', null, 42]) {
    const evidence = makeEvidence()
    if (platform === undefined) delete evidence.platform
    else evidence.platform = platform
    expectInconclusive(evidence, 'evidence.platform-missing')
  }

  const unknownPlatform = makeEvidence()
  unknownPlatform.platform = 'plan9'
  const unknown = expectInconclusive(unknownPlatform, 'evidence.platform-unsupported')
  assert.equal(comparisonFor(unknown, 'both', 'dispatch-spike').platformShell.ok, null)
  assert.equal(comparisonFor(unknown, 'both', 'dispatch-spike').positive.ok, null)
})

test('stock-ablation: INCONCLUSIVE on missing, duplicate, conflicting or unknown variants', () => {
  for (const variants of [undefined, null, {}, 'both']) {
    const evidence = makeEvidence()
    if (variants === undefined) delete evidence.variants
    else evidence.variants = variants
    expectInconclusive(evidence, 'evidence.variants-missing')
  }

  const empty = makeEvidence()
  empty.variants = []
  const emptyResult = expectInconclusive(empty, 'variant.missing')
  assert.equal(countReasonCode(emptyResult, 'variant.missing'), 3)

  const missing = makeEvidence()
  missing.variants = missing.variants.filter((variant) => variant.name !== 'native-only')
  expectInconclusive(missing, 'variant.missing')
  assert.equal(codes(evaluateAblation(missing)).includes('variant.conflict'), false)

  const duplicate = makeEvidence()
  duplicate.variants.push(clone(findVariant(duplicate, 'native-only')))
  expectInconclusive(duplicate, 'variant.duplicate')

  const conflict = makeEvidence()
  conflict.variants.push({ ...clone(findVariant(conflict, 'native-only')), bundleHash: 'sha256-other-copy' })
  expectInconclusive(conflict, 'variant.conflict')

  const unknown = makeEvidence()
  unknown.variants.push({ ...clone(findVariant(unknown, 'both')), name: 'both-plus' })
  expectInconclusive(unknown, 'variant.name-invalid')

  const invalid = makeEvidence()
  invalid.variants.push(null)
  expectInconclusive(invalid, 'variant.invalid')
})

test('stock-ablation: INCONCLUSIVE on missing bundleHash, missing roles and duplicate/conflicting roles', () => {
  for (const hash of [undefined, '', '   ', 7]) {
    const evidence = makeEvidence()
    if (hash === undefined) delete evidence.variants[0].bundleHash
    else evidence.variants[0].bundleHash = hash
    expectInconclusive(evidence, 'variant.bundle-hash-missing')
  }
  // bundleHash 必须是完整 64 位 hex SHA256：旧占位符、短/长、非 hex、带前缀或空白都不可结论。
  for (const hash of [
    'sha256-both-fixture',
    'a'.repeat(63),
    'a'.repeat(65),
    'g'.repeat(64),
    'z'.repeat(64),
    'A'.repeat(63),
    '0x' + 'a'.repeat(62),
    ' ' + 'a'.repeat(64),
    'a'.repeat(64) + ' ',
    'a'.repeat(32),
    '1234',
    'a'.repeat(64) + '\n',
  ]) {
    const evidence = makeEvidence()
    evidence.variants[0].bundleHash = hash
    const result = expectInconclusive(evidence, 'variant.bundle-hash-invalid')
    assert.equal(result.reasons.length, 1, `${JSON.stringify(hash)}: ${JSON.stringify(result.reasons)}`)
  }
  // 大小写 hex 都表示合法 SHA256：同一份证据改为全小写仍 PASS。
  const lowercase = makeEvidence()
  for (const variant of lowercase.variants) variant.bundleHash = variant.bundleHash.toLowerCase()
  assertPass(evaluateAblation(lowercase))

  const noRoles = makeEvidence()
  delete noRoles.variants[0].roles
  expectInconclusive(noRoles, 'variant.roles-missing')

  const missingRole = makeEvidence()
  missingRole.variants[0].roles = missingRole.variants[0].roles.filter((role) => role.role !== 'dispatch-executor')
  expectInconclusive(missingRole, 'role.missing')

  const duplicate = makeEvidence()
  duplicate.variants[0].roles.push(clone(findRole(duplicate, 'both', 'dispatch-readonly')))
  expectInconclusive(duplicate, 'role.duplicate')

  const conflict = makeEvidence()
  const conflictingRole = clone(findRole(conflict, 'both', 'dispatch-readonly'))
  conflictingRole.positiveCalls = [{ name: 'read', ok: false }]
  conflict.variants[0].roles.push(conflictingRole)
  expectInconclusive(conflict, 'role.conflict')

  const invalid = makeEvidence()
  invalid.variants[0].roles.push(null)
  expectInconclusive(invalid, 'role.invalid')

  const unknown = makeEvidence()
  const unknownRole = clone(findRole(unknown, 'both', 'dispatch-readonly'))
  unknownRole.role = 'dispatch-other'
  unknown.variants[0].roles.push(unknownRole)
  expectInconclusive(unknown, 'role.name-invalid')
})

test('stock-ablation: INCONCLUSIVE when a role is not sourced from request/header', () => {
  for (const source of ['registry', 'header', 'request', '', undefined, null]) {
    const evidence = makeEvidence()
    const entry = findRole(evidence, 'both', 'dispatch-readonly')
    if (source === undefined) delete entry.source
    else entry.source = source
    const result = expectInconclusive(evidence, 'role.non-header')
    assert.equal(comparisonFor(result, 'both', 'dispatch-readonly').header, false)
  }
})

test('stock-ablation: INCONCLUSIVE on missing, duplicate or conflicting toolNames/toolSchemas', () => {
  {
    const evidence = makeEvidence()
    delete findRole(evidence, 'both', 'dispatch-readonly').toolNames
    expectInconclusive(evidence, 'role.tool-names-missing')
  }
  {
    const evidence = makeEvidence()
    findRole(evidence, 'both', 'dispatch-readonly').toolNames.push(7)
    expectInconclusive(evidence, 'role.tool-names-invalid')
  }
  {
    const evidence = makeEvidence()
    findRole(evidence, 'both', 'dispatch-readonly').toolNames.push('')
    expectInconclusive(evidence, 'role.tool-names-invalid')
  }
  {
    const evidence = makeEvidence()
    findRole(evidence, 'both', 'dispatch-readonly').toolNames = ['read', 'read']
    expectInconclusive(evidence, 'role.tool-names-duplicate')
  }
  {
    const evidence = makeEvidence()
    delete findRole(evidence, 'both', 'dispatch-readonly').toolSchemas
    expectInconclusive(evidence, 'role.tool-schemas-missing')
  }
  {
    const evidence = makeEvidence()
    const entry = findRole(evidence, 'both', 'dispatch-readonly')
    entry.toolSchemas[0] = { description: 'missing name' }
    expectInconclusive(evidence, 'role.tool-schemas-invalid')
  }
  {
    const evidence = makeEvidence()
    const entry = findRole(evidence, 'both', 'dispatch-readonly')
    entry.toolSchemas = toolSchemasFor(entry.toolNames)
    entry.toolSchemas[0].name = 'other_tool'
    entry.schemaBytes = Buffer.byteLength(JSON.stringify(entry.toolSchemas), 'utf8')
    const result = expectInconclusive(evidence, 'role.tool-names-schema-mismatch')
    // Bytes are honest; only the names disagree.
    assert.equal(comparisonFor(result, 'both', 'dispatch-readonly').schemaBytes.ok, true)
    assert.equal(codes(result).includes('role.schema-bytes-mismatch'), false)
  }
  {
    const evidence = makeEvidence()
    const entry = findRole(evidence, 'both', 'dispatch-readonly')
    entry.toolSchemas = toolSchemasFor(entry.toolNames)
    entry.toolSchemas[1].name = entry.toolSchemas[0].name
    entry.schemaBytes = Buffer.byteLength(JSON.stringify(entry.toolSchemas), 'utf8')
    expectInconclusive(evidence, 'role.tool-schema-names-duplicate')
  }
})

test('stock-ablation: INCONCLUSIVE on missing/malformed schemaBytes, probes and missing required negatives', () => {
  for (const schemaBytes of [undefined, null, -1, 1.5, '4', Number.NaN]) {
    const evidence = makeEvidence()
    const entry = findRole(evidence, 'both', 'dispatch-readonly')
    if (schemaBytes === undefined) delete entry.schemaBytes
    else entry.schemaBytes = schemaBytes
    expectInconclusive(evidence, 'role.schema-bytes-missing')
  }

  {
    const evidence = makeEvidence()
    delete findRole(evidence, 'both', 'dispatch-readonly').positiveCalls
    expectInconclusive(evidence, 'role.positive-probes-missing')
  }
  {
    const evidence = makeEvidence()
    findRole(evidence, 'both', 'dispatch-readonly').positiveCalls = []
    expectInconclusive(evidence, 'role.positive-probe-missing')
  }
  for (const call of [
    { name: 'read', ok: 'true' },
    { name: 'read' },
    { ok: true },
    { name: 'read', ok: true, code: 7 },
    null,
  ]) {
    const evidence = makeEvidence()
    findRole(evidence, 'both', 'dispatch-readonly').positiveCalls = [call]
    expectInconclusive(evidence, 'role.positive-probe-invalid')
  }
  {
    const evidence = makeEvidence()
    delete findRole(evidence, 'both', 'dispatch-readonly').negativeCalls
    expectInconclusive(evidence, 'role.negative-probes-missing')
  }
  {
    const evidence = makeEvidence()
    findRole(evidence, 'both', 'dispatch-readonly').negativeCalls = []
    expectInconclusive(evidence, 'role.negative-probe-missing')
  }
  {
    const evidence = makeEvidence()
    findRole(evidence, 'native-only', 'dispatch-spike').negativeCalls = [{ name: 'read', code: 'DENIED' }]
    const result = expectInconclusive(evidence, 'role.negative-probe-missing-required')
    // All four required negatives are absent; a non-required extra negative does not satisfy them.
    assert.equal(countReasonCode(result, 'role.negative-probe-missing-required'), 4)
    assert.equal(result.reasons.every((reason) => reason.severity === 'inconclusive'), true)
  }
  for (const call of [
    { name: 'cua_run_code', code: 7 },
    { name: 'cua_run_code', code: 'UNKNOWN_TOOL', ok: 'false' },
    { name: 'cua_run_code', code: 'UNKNOWN_TOOL', ok: null },
    null,
  ]) {
    const evidence = makeEvidence()
    findRole(evidence, 'both', 'dispatch-readonly').negativeCalls = [call]
    expectInconclusive(evidence, 'role.negative-probe-invalid')
  }
})

test('stock-ablation: every variant/role requires non-empty uniquely named positive and negative probes', () => {
  // Dynamic negatives may no longer be empty: actually executing cua/lab is mandatory evidence.
  for (const role of ROLES) {
    const emptyDynamic = makeEvidence()
    findRole(emptyDynamic, 'dynamic-only', role).negativeCalls = []
    const result = expectInconclusive(emptyDynamic, 'role.negative-probe-missing')
    assert.equal(result.reasons.length, 1, `${role}: ${JSON.stringify(result.reasons)}`)
  }

  // Each of the four names is individually required in both native variants and dynamic-only.
  for (const [variant, role] of [
    ['both', 'dispatch-readonly'],
    ['native-only', 'dispatch-spike'],
    ['dynamic-only', 'dispatch-executor'],
  ]) {
    for (const missingName of NATIVE_NEGATIVE_NAMES) {
      const evidence = makeEvidence()
      const entry = findRole(evidence, variant, role)
      entry.negativeCalls = entry.negativeCalls.filter((call) => call.name !== missingName)
      const result = expectInconclusive(evidence, 'role.negative-probe-missing-required')
      assert.equal(result.reasons.length, 1, `${variant}/${role} missing ${missingName}: ${JSON.stringify(result.reasons)}`)
      assert.ok(result.reasons[0].message.includes(missingName), result.reasons[0].message)
    }
  }

  // Duplicate names make the recorded outcome ambiguous -> INCONCLUSIVE.
  for (const variant of ['both', 'native-only', 'dynamic-only']) {
    const evidence = makeEvidence()
    const entry = findRole(evidence, variant, 'dispatch-readonly')
    entry.negativeCalls = [...entry.negativeCalls, clone(entry.negativeCalls[0])]
    const result = expectInconclusive(evidence, 'role.negative-probe-duplicate')
    assert.equal(result.reasons.length, 1, `${variant}: ${JSON.stringify(result.reasons)}`)
  }
  {
    const evidence = makeEvidence()
    findRole(evidence, 'both', 'dispatch-readonly').positiveCalls = [
      { name: 'read', ok: true },
      { name: 'read', ok: true },
    ]
    const result = expectInconclusive(evidence, 'role.positive-probe-duplicate')
    assert.equal(result.reasons.length, 1, JSON.stringify(result.reasons))
  }
})

test('stock-ablation: FAIL when lab_unlisted succeeds in both or native-only, or another native negative is declared', () => {
  for (const variant of NATIVE_VARIANTS) {
    const evidence = makeEvidence()
    const entry = findRole(evidence, variant, 'dispatch-readonly')
    entry.negativeCalls = entry.negativeCalls.map((call) =>
      call.name === 'lab_unlisted' ? { name: 'lab_unlisted', ok: true } : call,
    )
    const result = expectFail(evidence, 'probe.negative-unexpected')
    assert.ok(result.reasons.some((reason) => reason.message.includes('lab_unlisted')))
    assert.equal(result.reasons.every((reason) => reason.severity === 'fail'), true)
    assert.equal(comparisonFor(result, variant, 'dispatch-readonly').negative.cuaUnknownTool, true)
  }

  // Declaring any of lab_unlisted / workflow / todo_write in both native headers is a FAIL,
  // even if the recorded negative result still claims UNKNOWN_TOOL.
  for (const name of ['lab_unlisted', 'workflow', 'todo_write']) {
    const evidence = makeEvidence()
    for (const variant of NATIVE_VARIANTS) {
      const entry = findRole(evidence, variant, 'dispatch-readonly')
      setTools(entry, [...entry.toolNames, name])
    }
    const result = expectFail(evidence, 'tools.native-forbidden-present')
    assert.equal(countReasonCode(result, 'tools.native-forbidden-present'), 2)
    for (const reason of result.reasons.filter((item) => item.code === 'tools.native-forbidden-present')) {
      assert.ok(reason.message.includes(name), reason.message)
    }
    assert.equal(comparisonFor(result, 'both', 'dispatch-readonly').parity.equal, true)
  }
})

test('stock-ablation: FAIL on same-name schema drift even when schemaBytes stay identical', () => {
  const mutations = [
    {
      label: 'top-level description',
      mutate: (schema) => {
        assert.equal(schema.description, 'read tool')
        schema.description = 'road tool'
      },
    },
    {
      label: 'nested inputSchema type',
      mutate: (schema) => {
        assert.equal(schema.inputSchema.type, 'object')
        schema.inputSchema.type = 'Object'
      },
    },
  ]
  for (const { label, mutate } of mutations) {
    const evidence = makeEvidence()
    const nativeReadonly = findRole(evidence, 'native-only', 'dispatch-readonly')
    const schema = nativeReadonly.toolSchemas.find((candidate) => candidate.name === 'read')
    mutate(schema)
    nativeReadonly.schemaBytes = Buffer.byteLength(JSON.stringify(nativeReadonly.toolSchemas), 'utf8')
    const bothBytes = comparisonFor(evaluateAblation(makeEvidence()), 'both', 'dispatch-readonly').schemaBytes.reported
    assert.equal(nativeReadonly.schemaBytes, bothBytes, `${label}: byte length must stay identical`)

    const result = expectFail(evidence, 'parity.tool-schemas-mismatch')
    assert.deepEqual(codes(result), ['parity.tool-schemas-mismatch'], `${label}: ${JSON.stringify(result.reasons)}`)
    assert.equal(comparisonFor(result, 'native-only', 'dispatch-readonly').schemaBytes.ok, true)
    const parity = comparisonFor(result, 'both', 'dispatch-readonly').parity
    assert.equal(parity.toolSetEqual, true)
    assert.equal(parity.schemasEqual, false)
    assert.equal(parity.schemaBytesEqual, true)
    assert.deepEqual(parity.schemaDifferences, ['read'])
  }
})

test('stock-ablation: FAIL when honest schemaBytes differ across both and native-only', () => {
  const evidence = makeEvidence()
  const bothReadonly = findRole(evidence, 'both', 'dispatch-readonly')
  const nativeReadonly = findRole(evidence, 'native-only', 'dispatch-readonly')
  const schema = nativeReadonly.toolSchemas.find((candidate) => candidate.name === 'read')
  schema.description = 'read tool with a longer drifted description'
  nativeReadonly.schemaBytes = Buffer.byteLength(JSON.stringify(nativeReadonly.toolSchemas), 'utf8')
  assert.notEqual(nativeReadonly.schemaBytes, bothReadonly.schemaBytes)

  const result = expectFail(evidence, 'parity.schema-bytes-mismatch')
  assert.deepEqual(codes(result), ['parity.tool-schemas-mismatch', 'parity.schema-bytes-mismatch'])
  assert.equal(result.reasons.every((reason) => reason.severity === 'fail'), true)
  assert.equal(comparisonFor(result, 'both', 'dispatch-readonly').schemaBytes.ok, true)
  assert.equal(comparisonFor(result, 'native-only', 'dispatch-readonly').schemaBytes.ok, true)
  const parity = comparisonFor(result, 'both', 'dispatch-readonly').parity
  assert.equal(parity.schemasEqual, false)
  assert.equal(parity.schemaBytesEqual, false)
  assert.equal(parity.equal, false)
})

test('stock-ablation: FAIL on positive or negative call-result summary drift aligned by name', () => {
  // Positive: same name read, both ok=true and declared, but normalized code differs (null vs OK_DONE).
  const positive = makeEvidence()
  findRole(positive, 'native-only', 'dispatch-readonly').positiveCalls = [
    { name: 'read', ok: true, code: 'OK_DONE' },
  ]
  const positiveResult = expectFail(positive, 'parity.positive-results-mismatch')
  assert.deepEqual(codes(positiveResult), ['parity.positive-results-mismatch'])
  const positiveParity = comparisonFor(positiveResult, 'both', 'dispatch-readonly').parity
  assert.equal(positiveParity.positiveResultsEqual, false)
  assert.equal(positiveParity.negativeResultsEqual, true)
  assert.equal(positiveParity.schemasEqual, true)
  assert.equal(positiveParity.schemaBytesEqual, true)

  // Negative: same name cua_run_code and code UNKNOWN_TOOL, but ok differs (false vs absent/null).
  // Both records individually satisfy the native gate (ok !== true), yet the summaries disagree.
  const negative = makeEvidence()
  const nativeReadonly = findRole(negative, 'native-only', 'dispatch-readonly')
  nativeReadonly.negativeCalls = nativeReadonly.negativeCalls.map((call) =>
    call.name === 'cua_run_code' ? { name: 'cua_run_code', code: 'UNKNOWN_TOOL' } : call,
  )
  const negativeResult = expectFail(negative, 'parity.negative-results-mismatch')
  assert.deepEqual(codes(negativeResult), ['parity.negative-results-mismatch'])
  const negativeParity = comparisonFor(negativeResult, 'both', 'dispatch-readonly').parity
  assert.equal(negativeParity.negativeResultsEqual, false)
  assert.equal(negativeParity.positiveResultsEqual, true)
})

test('stock-ablation: call-result comparison ignores variant-specific outputExcerpt, filePath and fileContent', () => {
  const evidence = makeEvidence()
  for (const variant of NATIVE_VARIANTS) {
    for (const role of ROLES) {
      const entry = findRole(evidence, variant, role)
      for (const call of entry.positiveCalls) {
        call.outputExcerpt = `${variant}/${role}/${call.name}: variant-specific stdout`
        call.expectedOutput = `${variant}-expected-output`
      }
      for (const call of entry.negativeCalls) {
        call.outputExcerpt = `${variant}/${role}/${call.name}: variant-specific error text`
      }
    }
    const writeCall = findRole(evidence, variant, 'dispatch-executor').positiveCalls.find((call) => call.name === 'write')
    Object.assign(writeCall, {
      filePath: `<temp-workdir-${variant}>/LAB_WRITE_PROBE_${variant}.txt`,
      fileBytes: variant.length + 18,
      fileContent: `LAB_WRITE_OK ${variant}\n`,
      fileSha256: variant === 'both' ? '1'.repeat(64) : '2'.repeat(64),
    })
  }
  // The variant-specific fields really differ between both and native-only; only ok/code are compared.
  const bothWrite = findRole(evidence, 'both', 'dispatch-executor').positiveCalls.find((call) => call.name === 'write')
  const nativeWrite = findRole(evidence, 'native-only', 'dispatch-executor').positiveCalls.find((call) => call.name === 'write')
  assert.notEqual(bothWrite.filePath, nativeWrite.filePath)
  assert.notEqual(
    findRole(evidence, 'both', 'dispatch-readonly').negativeCalls[0].outputExcerpt,
    findRole(evidence, 'native-only', 'dispatch-readonly').negativeCalls[0].outputExcerpt,
  )
  assertPass(evaluateAblation(evidence))
})

test('stock-ablation: FAIL on any ok:true + UNKNOWN_TOOL contradiction, including positive and dynamic records', () => {
  const positive = makeEvidence()
  findRole(positive, 'both', 'dispatch-readonly').positiveCalls = [
    { name: 'read', ok: true, code: 'UNKNOWN_TOOL' },
  ]
  const positiveResult = expectFail(positive, 'probe.ok-unknown-tool-contradiction')
  assert.equal(comparisonFor(positiveResult, 'both', 'dispatch-readonly').positive.ok, true)
  assert.ok(codes(positiveResult).includes('probe.ok-unknown-tool-contradiction'))

  const dynamic = makeEvidence()
  const dynamicReadonly = findRole(dynamic, 'dynamic-only', 'dispatch-readonly')
  dynamicReadonly.negativeCalls = dynamicReadonly.negativeCalls.map((call) =>
    call.name === 'workflow' ? { name: 'workflow', ok: true, code: 'UNKNOWN_TOOL' } : call,
  )
  const dynamicResult = expectFail(dynamic, 'probe.ok-unknown-tool-contradiction')
  assert.ok(dynamicResult.reasons.some((reason) => reason.code === 'probe.negative-unexpected' && reason.message.includes('workflow')))
  assert.equal(codes(dynamicResult).includes('probe.ok-unknown-tool-contradiction'), true)
})

// ---------------------------------------------------------------------------
// CLI: direct execution, stable text, exit codes, import safety
// ---------------------------------------------------------------------------

test('stock-ablation: CLI exits 0 for PASS with stable text', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stock-ablation-cli-pass-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'evidence.json')
  writeFileSync(file, JSON.stringify(makeEvidence()))

  const first = runCli([file])
  assert.equal(first.status, 0, `stderr: ${first.stderr}\nstdout: ${first.stdout}`)
  assert.equal(first.stdout, 'stock-ablation: PASS\n')
  assert.equal(first.stderr, '')
  const second = runCli([file])
  assert.equal(second.status, 0)
  assert.equal(second.stdout, first.stdout)
})

test('stock-ablation: CLI exits 1 for FAIL with stable text containing every reason', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stock-ablation-cli-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const evidence = makeEvidence()
  const nativeReadonly = findRole(evidence, 'native-only', 'dispatch-readonly')
  setTools(nativeReadonly, nativeReadonly.toolNames.filter((name) => name !== 'grep'))
  const expected = evaluateAblation(evidence)
  assert.equal(expected.status, 'FAIL')
  const file = join(dir, 'evidence.json')
  writeFileSync(file, JSON.stringify(evidence))

  const first = runCli([file])
  assert.equal(first.status, 1, `stderr: ${first.stderr}\nstdout: ${first.stdout}`)
  assert.equal(first.stderr, '')
  const lines = first.stdout.trimEnd().split('\n')
  assert.equal(lines[0], 'stock-ablation: FAIL')
  assert.equal(lines.length, 1 + expected.reasons.length)
  assert.ok(lines[1].startsWith('[FAIL] parity.tool-set-mismatch — '), lines[1])
  assert.match(lines[1], /dispatch-readonly/)
  assert.match(lines[1], /grep/)
  for (const reason of expected.reasons) assert.ok(first.stdout.includes(reason.message))

  const second = runCli([file])
  assert.equal(second.status, 1)
  assert.equal(second.stdout, first.stdout)
})

test('stock-ablation: CLI exits 2 for INCONCLUSIVE with stable text containing every reason', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stock-ablation-cli-inconclusive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const evidence = makeEvidence()
  findRole(evidence, 'both', 'dispatch-readonly').source = 'registry'
  const expected = evaluateAblation(evidence)
  assert.equal(expected.status, 'INCONCLUSIVE')
  const file = join(dir, 'evidence.json')
  writeFileSync(file, JSON.stringify(evidence))

  const first = runCli([file])
  assert.equal(first.status, 2, `stderr: ${first.stderr}\nstdout: ${first.stdout}`)
  assert.equal(first.stderr, '')
  const lines = first.stdout.trimEnd().split('\n')
  assert.equal(lines[0], 'stock-ablation: INCONCLUSIVE')
  assert.equal(lines.length, 1 + expected.reasons.length)
  assert.ok(lines[1].startsWith('[INCONCLUSIVE] role.non-header — '), lines[1])
  for (const reason of expected.reasons) assert.ok(first.stdout.includes(reason.message))

  const second = runCli([file])
  assert.equal(second.status, 2)
  assert.equal(second.stdout, first.stdout)
})

test('stock-ablation: CLI exits 2 with stable text on input errors', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stock-ablation-cli-input-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const goodFile = join(dir, 'evidence.json')
  writeFileSync(goodFile, JSON.stringify(makeEvidence()))
  const invalidJson = join(dir, 'invalid.json')
  writeFileSync(invalidJson, '{not json')
  const missingFile = join(dir, 'missing.json')

  const cases = [
    { args: [], stderrCode: 'input.usage' },
    { args: [goodFile, 'extra.json'], stderrCode: 'input.usage' },
    { args: [missingFile], stderrCode: 'input.read' },
    { args: [invalidJson], stderrCode: 'input.json' },
  ]
  for (const { args, stderrCode } of cases) {
    const first = runCli(args)
    assert.equal(first.status, 2, `${stderrCode}: ${first.stderr}`)
    assert.equal(first.stdout, '')
    const lines = first.stderr.trimEnd().split('\n')
    assert.equal(lines[0], 'stock-ablation: INCONCLUSIVE')
    assert.ok(lines[1].startsWith(`[INCONCLUSIVE] ${stderrCode} — `), lines[1])
    const second = runCli(args)
    assert.equal(second.status, 2)
    assert.equal(second.stderr, first.stderr)
  }
})

test('stock-ablation: importing the CLI module does not run main or alter exit status', () => {
  const url = pathToFileURL(CLI_PATH).href
  const imported = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`],
    { encoding: 'utf8' },
  )
  assert.equal(imported.status, 0, `stderr: ${imported.stderr}`)
  assert.equal(imported.stdout, '')
  assert.equal(imported.stderr, '')
})

// ---------------------------------------------------------------------------
// Variant generator: deterministic copies, dual native-only baseline, strict YAML
// ---------------------------------------------------------------------------

const GENERATOR_PATH = fileURLToPath(new URL('./scripts/create-stock-ablation-variant.mjs', import.meta.url))
const PLUGIN_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)))
const GENERATOR_VARIANTS = ['both', 'native-only', 'dynamic-only']
const MANIFEST_KEYS = ['schemaVersion', 'variant', 'sourceFingerprint', 'outputFingerprint', 'changeList']
const LEGACY_ANCHOR = '  const refreshExecutorRoles = registerExecutorRoles(ctx, config)'
const LEGACY_REPLACEMENT = '  const refreshExecutorRoles = () => {}'
const NATIVE_ROOT_ID = 'tool-registry-native'
const NATIVE_ROOT_NAME = '@deepseek-ai/dsh-tool-registry-native'
const DYNAMIC_REMOVALS = [
  {
    presetId: 'preset-dispatch-readonly',
    allow: ['read', 'read_image', 'glob', 'grep'],
    block:
      `          - id: ${NATIVE_ROOT_ID}\n` +
      `            name: '${NATIVE_ROOT_NAME}'\n` +
      '            config:\n' +
      '              allow: [read, read_image, glob, grep]\n',
  },
  {
    presetId: 'preset-dispatch-spike',
    allow: ['read', 'read_image', 'glob', 'grep', 'bash', 'pwsh'],
    block:
      `          - id: ${NATIVE_ROOT_ID}\n` +
      `            name: '${NATIVE_ROOT_NAME}'\n` +
      '            config:\n' +
      '              allow: [read, read_image, glob, grep, bash, pwsh]\n',
  },
  {
    presetId: 'preset-dispatch-executor',
    allow: [
      'read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep',
      'job_list', 'job_output', 'job_kill', 'skill', 'send_message', 'bash', 'pwsh',
    ],
    block:
      `          - id: ${NATIVE_ROOT_ID}\n` +
      `            name: '${NATIVE_ROOT_NAME}'\n` +
      '            config:\n' +
      '              allow: [read, write, edit, apply_patch, read_image, glob, grep, job_list, job_output, job_kill, skill, send_message, bash, pwsh]\n',
  },
]

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A temp copy of the real plugin source; node_modules and any prior manifest never enter it. */
function copyPluginFixture(t) {
  const dir = makeTempDir(t, 'stock-ablation-generator-fixture-')
  const destination = join(dir, 'source')
  cpSync(PLUGIN_DIR, destination, {
    recursive: true,
    filter: (src) => {
      const rel = relative(PLUGIN_DIR, src)
      if (rel === '') return true
      return !rel.split(sep).some((part) => part === 'node_modules' || part === 'variant-manifest.json')
    },
  })
  return destination
}

/**
 * Independent reimplementation of the documented fingerprint over regular files.
 * Skips node_modules and any variant-manifest.json at every depth; rel paths are `/`.
 */
function readTreeBuffers(root) {
  const files = new Map()
  const walk = (absolute, relDir) => {
    const entries = readdirSync(absolute, { withFileTypes: true })
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'variant-manifest.json') continue
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      const next = join(absolute, entry.name)
      if (entry.isDirectory()) walk(next, rel)
      else if (entry.isFile()) files.set(rel, readFileSync(next))
      else assert.fail(`unexpected non-regular fixture entry: ${rel}`)
    }
  }
  walk(root, '')
  return files
}

function localTreeFingerprint(root) {
  const files = readTreeBuffers(root)
  const hash = createHash('sha256')
  for (const rel of [...files.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
    const pathBytes = Buffer.from(rel, 'utf8')
    const bytes = files.get(rel)
    hash.update(`${pathBytes.length}:${bytes.length}:`, 'ascii')
    hash.update(pathBytes)
    hash.update(bytes)
  }
  return hash.digest('hex')
}

function runGenerator(args) {
  return spawnSync(process.execPath, [GENERATOR_PATH, ...args], { encoding: 'utf8' })
}

function generateCli(source, variant, output) {
  return runGenerator(['--source', source, '--variant', variant, '--output', output])
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function readManifest(outputDir) {
  return JSON.parse(readFileSync(join(outputDir, 'variant-manifest.json'), 'utf8'))
}

function assertGenerated(result, variant) {
  assert.equal(result.status, 0, `variant=${variant}\nstderr: ${result.stderr}\nstdout: ${result.stdout}`)
  assert.equal(result.stderr, '')
  const pattern = new RegExp(
    `^stock-ablation: generated ${escapeRegExp(variant)} sourceFingerprint=([0-9a-f]{64}) outputFingerprint=([0-9a-f]{64})\\n$`,
  )
  const match = pattern.exec(result.stdout)
  assert.ok(match, `unexpected stdout: ${JSON.stringify(result.stdout)}`)
  assert.equal(result.stdout.trimEnd().split('\n').length, 1)
  return { sourceFingerprint: match[1], outputFingerprint: match[2] }
}

function assertGeneratorFailure(result, code) {
  assert.equal(result.status, 1, `expected refusal ${code}, got status=${result.status}\nstderr: ${result.stderr}`)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr.trimEnd().split('\n').length, 1)
  assert.ok(
    result.stderr.startsWith(`stock-ablation: ERROR ${code} — `),
    `expected ${code}, got: ${result.stderr}`,
  )
}

/**
 * Rebuild the pre-0.30.1 native baseline in a temp fixture: one role registration line,
 * its matching refresh-list entry, and a legacy definition that the transform must not delete.
 */
function makeLegacyNativeFixture(t) {
  const source = copyPluginFixture(t)
  const file = join(source, 'plugin.mjs')
  let text = readFileSync(file, 'utf8')
  const visibilityCall = '  const refreshExecutorVisibility = registerExecutorVisibility(ctx, config)'
  const callWithNewline = `${visibilityCall}\n`
  assert.equal(text.split(callWithNewline).length - 1, 1)
  text = text.replace(callWithNewline, `${visibilityCall}\n${LEGACY_ANCHOR}\n`)
  const listTail = '    refreshExecutorVisibility,\n  ])'
  assert.equal(text.split(listTail).length - 1, 1)
  text = text.replace(listTail, '    refreshExecutorVisibility,\n    refreshExecutorRoles,\n  ])')
  text += '\nfunction registerExecutorRoles(ctx, config) {\n  // legacy fixture definition: native-only must leave this untouched\n  return () => {}\n}\n'
  writeFileSync(file, text)
  return source
}

test('stock-ablation: variant generator both copies byte-for-byte and excludes node_modules and prior manifests', (t) => {
  const dir = makeTempDir(t, 'stock-ablation-generator-both-')
  const source = copyPluginFixture(t)

  // Excluded entries deliberately exist in the fixture; the stale manifest must not survive.
  mkdirSync(join(source, 'node_modules', 'stale'), { recursive: true })
  writeFileSync(join(source, 'node_modules', 'stale', 'index.js'), 'stale root dependency\n')
  mkdirSync(join(source, 'lib', 'node_modules', 'nested'), { recursive: true })
  writeFileSync(join(source, 'lib', 'node_modules', 'nested', 'index.js'), 'stale nested dependency\n')
  const priorManifest = '{"schemaVersion":0,"variant":"stale-fixture"}\n'
  writeFileSync(join(source, 'variant-manifest.json'), priorManifest)

  const sourceBefore = localTreeFingerprint(source)
  const output = join(dir, 'generated', 'both') // missing parents are created with the new output
  const result = generateCli(source, 'both', output)
  const reported = assertGenerated(result, 'both')

  const manifest = readManifest(output)
  assert.deepEqual(Object.keys(manifest), MANIFEST_KEYS)
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.variant, 'both')
  assert.deepEqual(manifest.changeList, [])
  assert.equal(manifest.sourceFingerprint, sourceBefore)
  assert.equal(manifest.outputFingerprint, sourceBefore)
  assert.deepEqual(reported, { sourceFingerprint: manifest.sourceFingerprint, outputFingerprint: manifest.outputFingerprint })
  assert.equal(readFileSync(join(output, 'variant-manifest.json'), 'utf8'), `${JSON.stringify(manifest, null, 2)}\n`)

  const sourceFiles = readTreeBuffers(source)
  const outputFiles = readTreeBuffers(output)
  assert.deepEqual([...outputFiles.keys()], [...sourceFiles.keys()])
  for (const [rel, bytes] of sourceFiles) assert.deepEqual(outputFiles.get(rel), bytes, `content changed: ${rel}`)
  assert.equal(fingerprintFiles(sourceFiles), sourceBefore)
  assert.equal(fingerprintFiles(outputFiles), manifest.outputFingerprint)
  assert.equal(localTreeFingerprint(output), manifest.outputFingerprint)

  // Runtime files, README and both test suites are retained; only the excluded names are absent.
  for (const rel of ['plugin.mjs', 'cordis.patch.yml', 'README.md', 'test.mjs', 'test-stock-ablation.mjs', 'lib/executor.mjs']) {
    assert.ok(outputFiles.has(rel), `missing copied file ${rel}`)
  }
  assert.equal(existsSync(join(output, 'node_modules')), false)
  assert.equal(existsSync(join(output, 'lib', 'node_modules')), false)
  assert.equal(readFileSync(join(source, 'variant-manifest.json'), 'utf8'), priorManifest)
  assert.equal(localTreeFingerprint(source), sourceBefore)

  // stdout is only the short result plus hashes: no source/output paths, no profile data.
  assert.equal(result.stdout.includes(source), false)
  assert.equal(result.stdout.includes(output), false)
  assert.equal(result.stdout.toLowerCase().includes('profile'), false)
})

test('stock-ablation: new-baseline native-only generator is a zero-change no-op with alreadyNativeOnly manifest', (t) => {
  const dir = makeTempDir(t, 'stock-ablation-generator-new-baseline-')
  const source = PLUGIN_DIR
  const sourceBefore = localTreeFingerprint(source)
  const currentPlugin = readFileSync(join(source, 'plugin.mjs'), 'utf8')
  assert.equal(currentPlugin.includes('const refreshExecutorRoles = registerExecutorRoles(ctx, config)'), false)
  assert.equal(currentPlugin.includes('const refreshExecutorRoles = () => {}'), false)

  const bothOut = join(dir, 'both')
  const nativeOut = join(dir, 'native-only')
  const bothResult = generateCli(source, 'both', bothOut)
  const nativeResult = generateCli(source, 'native-only', nativeOut)
  const bothReported = assertGenerated(bothResult, 'both')
  const nativeReported = assertGenerated(nativeResult, 'native-only')

  const bothManifest = readManifest(bothOut)
  const nativeManifest = readManifest(nativeOut)
  assert.deepEqual(Object.keys(bothManifest), MANIFEST_KEYS)
  assert.equal(Object.hasOwn(bothManifest, 'alreadyNativeOnly'), false)
  assert.deepEqual(bothManifest.changeList, [])
  assert.deepEqual(Object.keys(nativeManifest), [
    'schemaVersion', 'variant', 'sourceFingerprint', 'outputFingerprint', 'alreadyNativeOnly', 'changeList',
  ])
  assert.equal(nativeManifest.variant, 'native-only')
  assert.equal(nativeManifest.alreadyNativeOnly, true)
  assert.deepEqual(nativeManifest.changeList, [])

  // Manifest bytes differ by variant/alreadyNativeOnly metadata, but the manifest is excluded
  // from both fingerprints, so the new-baseline both and native-only content hashes are equal.
  assert.equal(bothManifest.sourceFingerprint, sourceBefore)
  assert.equal(nativeManifest.sourceFingerprint, sourceBefore)
  assert.equal(bothManifest.outputFingerprint, sourceBefore)
  assert.equal(nativeManifest.outputFingerprint, sourceBefore)
  assert.deepEqual(bothReported, nativeReported)
  assert.equal(localTreeFingerprint(bothOut), localTreeFingerprint(nativeOut))
  assert.equal(localTreeFingerprint(source), sourceBefore)
  assert.notEqual(
    readFileSync(join(bothOut, 'variant-manifest.json'), 'utf8'),
    readFileSync(join(nativeOut, 'variant-manifest.json'), 'utf8'),
  )

  const bothFiles = readTreeBuffers(bothOut)
  const nativeFiles = readTreeBuffers(nativeOut)
  assert.deepEqual([...nativeFiles.keys()], [...bothFiles.keys()])
  for (const [rel, bytes] of bothFiles) assert.deepEqual(nativeFiles.get(rel), bytes, `native-only changed ${rel}`)
  assert.equal(fingerprintFiles(nativeFiles), nativeManifest.outputFingerprint)
  assert.deepEqual(verifyVariantManifest(nativeOut, { sourceDir: source }), nativeManifest)
})

test('stock-ablation: legacy native-only generator replaces only the unique role registration assembly', (t) => {
  const source = makeLegacyNativeFixture(t)
  const dir = makeTempDir(t, 'stock-ablation-generator-legacy-')
  const sourceText = readFileSync(join(source, 'plugin.mjs'), 'utf8')
  assert.equal(sourceText.split(LEGACY_ANCHOR).length - 1, 1)

  const bothOut = join(dir, 'both')
  const nativeOut = join(dir, 'native-only')
  const bothResult = generateCli(source, 'both', bothOut)
  const nativeResult = generateCli(source, 'native-only', nativeOut)
  assertGenerated(bothResult, 'both')
  assertGenerated(nativeResult, 'native-only')

  const bothFiles = readTreeBuffers(bothOut)
  const nativeFiles = readTreeBuffers(nativeOut)
  assert.deepEqual([...nativeFiles.keys()], [...bothFiles.keys()])
  for (const [rel, bytes] of bothFiles) {
    if (rel !== 'plugin.mjs') assert.deepEqual(nativeFiles.get(rel), bytes, `legacy native-only changed ${rel}`)
  }
  const original = bothFiles.get('plugin.mjs').toString('utf8')
  const transformed = nativeFiles.get('plugin.mjs').toString('utf8')
  assert.equal(original, sourceText)
  assert.equal(transformed, sourceText.replace(LEGACY_ANCHOR, LEGACY_REPLACEMENT))
  assert.equal(transformed.split(LEGACY_REPLACEMENT).length - 1, 1)
  assert.equal(transformed.includes(`const refreshExecutorRoles = registerExecutorRoles(ctx, config)`), false)
  // The definition and every other wiring line survive; only the registration call changed.
  assert.ok(transformed.includes('function registerExecutorRoles(ctx, config) {'))
  for (const preserved of [
    '  const refreshUpgradeTool = registerUpgradeTool(ctx, config, () => refreshRef.current)',
    '  const refreshWaveWait = registerWaveWait(ctx, config)',
    '  const refreshExecutorVisibility = registerExecutorVisibility(ctx, config)',
    LEGACY_REPLACEMENT,
    'function registerWaveWait(ctx, config) {',
    'function registerExecutorVisibility(ctx, config) {',
  ]) {
    assert.ok(transformed.includes(preserved), `lost preserved line: ${preserved}`)
  }
  assert.match(
    transformed,
    /const refreshAgent = registerAgentVisibilityRefresh\(ctx, \[\s*refreshUpgradeTool,\s*refreshWaveWait,\s*refreshExecutorVisibility,\s*refreshExecutorRoles,\s*\]\)/,
  )
  const originalLine = original.slice(0, original.indexOf(LEGACY_ANCHOR)).split('\n').length
  const manifest = readManifest(nativeOut)
  assert.deepEqual(Object.keys(manifest), MANIFEST_KEYS)
  assert.equal(Object.hasOwn(manifest, 'alreadyNativeOnly'), false)
  assert.deepEqual(manifest.changeList, [{
    file: 'plugin.mjs', kind: 'replace', line: originalLine, from: LEGACY_ANCHOR, to: LEGACY_REPLACEMENT,
  }])
  assert.equal(manifest.sourceFingerprint, localTreeFingerprint(source))
  assert.equal(manifest.outputFingerprint, localTreeFingerprint(nativeOut))
  assert.notEqual(manifest.sourceFingerprint, manifest.outputFingerprint)
})

test('stock-ablation: dynamic-only generator removes exactly the three native roots and preserves every other YAML byte', (t) => {
  const source = copyPluginFixture(t)
  const dir = makeTempDir(t, 'stock-ablation-generator-dynamic-')
  const bothOut = join(dir, 'both')
  const dynamicOut = join(dir, 'dynamic-only')
  assertGenerated(generateCli(source, 'both', bothOut), 'both')
  assertGenerated(generateCli(source, 'dynamic-only', dynamicOut), 'dynamic-only')

  const bothFiles = readTreeBuffers(bothOut)
  const dynamicFiles = readTreeBuffers(dynamicOut)
  assert.deepEqual([...dynamicFiles.keys()], [...bothFiles.keys()])
  for (const [rel, bytes] of bothFiles) {
    if (rel !== 'cordis.patch.yml') assert.deepEqual(dynamicFiles.get(rel), bytes, `dynamic-only changed ${rel}`)
  }

  const originalYaml = bothFiles.get('cordis.patch.yml')
  const dynamicYaml = dynamicFiles.get('cordis.patch.yml')
  assert.deepEqual(originalYaml, readFileSync(join(source, 'cordis.patch.yml')))
  const originalText = originalYaml.toString('utf8')
  let expectedText = originalText
  const expectedChanges = []
  for (const { presetId, allow, block } of DYNAMIC_REMOVALS) {
    assert.equal(expectedText.split(block).length - 1, 1, `fixture block must be unique: ${presetId}`)
    // Manifest line numbers refer to the original source, before any earlier block was removed.
    const startLine = originalText.slice(0, originalText.indexOf(block)).split('\n').length
    const removedLineCount = block.split('\n').length - 1
    expectedChanges.push({
      file: 'cordis.patch.yml',
      kind: 'remove',
      startLine,
      endLine: startLine + removedLineCount - 1,
      presetId,
      nodeId: NATIVE_ROOT_ID,
      nodeName: NATIVE_ROOT_NAME,
      allow,
    })
    expectedText = expectedText.replace(block, '')
  }
  assert.deepEqual(dynamicYaml, Buffer.from(expectedText, 'utf8'))
  // 0.33.0 在 readonly / executor 的 persona 增行后，后两个 native root 随之下移。
  assert.deepEqual(expectedChanges.map((entry) => [entry.startLine, entry.endLine]), [[56, 59], [106, 109], [169, 172]])
  assert.equal((originalYaml.toString('utf8').match(/^[ \t]*- id: tool-registry-native[ \t]*$/gm) || []).length, 3)
  assert.equal((dynamicYaml.toString('utf8').match(/^[ \t]*- id: tool-registry-native[ \t]*$/gm) || []).length, 0)
  // Surrounding non-target configuration survives verbatim (personas, shells, compaction, subagent rows).
  for (const marker of [
    '    - id: preset-dispatch-readonly',
    '    - id: preset-dispatch-spike',
    '    - id: preset-dispatch-executor',
    '          - id: persona',
    "            name: '@deepseek-ai/dsh-tool-pwsh'",
    '              toolResultPruner: true',
    '    - id: tool-subagent-exec',
  ]) {
    assert.ok(expectedText.includes(marker), `independent expected text lost ${marker}`)
  }

  const manifest = readManifest(dynamicOut)
  assert.deepEqual(Object.keys(manifest), MANIFEST_KEYS)
  assert.equal(manifest.variant, 'dynamic-only')
  assert.equal(Object.hasOwn(manifest, 'alreadyNativeOnly'), false)
  assert.deepEqual(manifest.changeList, expectedChanges)
  assert.equal(manifest.sourceFingerprint, localTreeFingerprint(source))
  assert.equal(manifest.outputFingerprint, localTreeFingerprint(dynamicOut))
  assert.notEqual(manifest.sourceFingerprint, manifest.outputFingerprint)
  assert.deepEqual(verifyVariantManifest(dynamicOut), manifest)
})

test('stock-ablation: variant generator is deterministic across fresh outputs for every variant', (t) => {
  const source = copyPluginFixture(t)
  const dir = makeTempDir(t, 'stock-ablation-generator-repeat-')
  const sourceBefore = localTreeFingerprint(source)
  for (const variant of GENERATOR_VARIANTS) {
    const firstOut = join(dir, `${variant}-first`, 'out')
    const secondOut = join(dir, `${variant}-second`, 'out')
    const first = generateCli(source, variant, firstOut)
    const second = generateCli(source, variant, secondOut)
    const firstReported = assertGenerated(first, variant)
    const secondReported = assertGenerated(second, variant)
    assert.equal(first.stdout, second.stdout, `${variant}: stdout hash line must repeat`)
    assert.deepEqual(firstReported, secondReported)
    assert.equal(
      readFileSync(join(firstOut, 'variant-manifest.json'), 'utf8'),
      readFileSync(join(secondOut, 'variant-manifest.json'), 'utf8'),
      `${variant}: manifest bytes must repeat`,
    )
    const firstHash = localTreeFingerprint(firstOut)
    assert.equal(firstHash, localTreeFingerprint(secondOut))
    assert.equal(firstHash, firstReported.outputFingerprint)
    const firstFiles = readTreeBuffers(firstOut)
    const secondFiles = readTreeBuffers(secondOut)
    assert.deepEqual([...secondFiles.keys()], [...firstFiles.keys()])
    for (const [rel, bytes] of firstFiles) assert.deepEqual(secondFiles.get(rel), bytes, `${variant}/${rel}`)
    if (variant === 'both') {
      assert.equal(firstHash, sourceBefore)
    } else if (variant === 'native-only') {
      const manifest = readManifest(firstOut)
      // Fixture is a copy of the post-simplification baseline, so this is the no-op shape.
      assert.equal(manifest.alreadyNativeOnly, true)
      assert.equal(firstHash, sourceBefore)
    } else {
      assert.notEqual(firstHash, sourceBefore)
    }
  }
  assert.equal(localTreeFingerprint(source), sourceBefore)
})

test('stock-ablation: variant manifest verification recomputes output and detects tampering or source drift', (t) => {
  const source = copyPluginFixture(t)
  const dir = makeTempDir(t, 'stock-ablation-generator-verify-')
  const output = join(dir, 'out')
  assertGenerated(generateCli(source, 'both', output), 'both')
  const manifestPath = join(output, 'variant-manifest.json')
  const manifestText = readFileSync(manifestPath, 'utf8')
  const manifest = verifyVariantManifest(output, { sourceDir: source })
  assert.deepEqual(manifest, readManifest(output))
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.variant, 'both')
  assert.match(manifest.sourceFingerprint, /^[0-9a-f]{64}$/)
  assert.match(manifest.outputFingerprint, /^[0-9a-f]{64}$/)
  assert.equal(manifest.sourceFingerprint, localTreeFingerprint(source))
  assert.equal(manifest.outputFingerprint, localTreeFingerprint(output))
  assert.equal(manifest.outputFingerprint, fingerprintFiles(readTreeBuffers(output)))

  // The manifest itself is excluded: even extra whitespace around it does not alter the checked hash.
  writeFileSync(manifestPath, `${manifestText}\n`)
  assert.deepEqual(verifyVariantManifest(output), manifest)
  writeFileSync(manifestPath, manifestText)

  // A changed output byte is detected...
  const outputReadme = join(output, 'README.md')
  const originalOutputReadme = readFileSync(outputReadme)
  writeFileSync(outputReadme, Buffer.concat([originalOutputReadme, Buffer.from('\noutput tamper\n')]))
  assert.throws(
    () => verifyVariantManifest(output),
    (error) => error?.code === 'manifest.output-drift',
  )
  writeFileSync(outputReadme, originalOutputReadme)
  assert.deepEqual(verifyVariantManifest(output, { sourceDir: source }), manifest)

  // ...as is a forged manifest hash.
  const forged = { ...manifest, outputFingerprint: '0'.repeat(64) }
  writeFileSync(manifestPath, `${JSON.stringify(forged, null, 2)}\n`)
  assert.throws(
    () => verifyVariantManifest(output),
    (error) => error?.code === 'manifest.output-drift',
  )
  writeFileSync(manifestPath, manifestText)

  // Source drift after generation is reported when the source is supplied; output-only checks still pass.
  const sourceReadme = join(source, 'README.md')
  const originalSourceReadme = readFileSync(sourceReadme)
  writeFileSync(sourceReadme, Buffer.concat([originalSourceReadme, Buffer.from('\nsource drift\n')]))
  assert.throws(
    () => verifyVariantManifest(output, { sourceDir: source }),
    (error) => error?.code === 'manifest.source-drift',
  )
  assert.deepEqual(verifyVariantManifest(output), manifest)
  writeFileSync(sourceReadme, originalSourceReadme)
  assert.deepEqual(verifyVariantManifest(output, { sourceDir: source }), manifest)

  // Invalid manifest schema is refused rather than trusted.
  writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, schemaVersion: 2 }, null, 2)}\n`)
  assert.throws(
    () => verifyVariantManifest(output),
    (error) => error?.code === 'manifest.invalid',
  )
})

test('stock-ablation: generator refuses existing outputs and output inside source without touching them', (t) => {
  const dir = makeTempDir(t, 'stock-ablation-generator-existing-')
  const source = copyPluginFixture(t)
  const sourceBefore = localTreeFingerprint(source)

  const existingDir = join(dir, 'already-exists')
  mkdirSync(existingDir)
  writeFileSync(join(existingDir, 'keep.txt'), 'keep this existing file\n')
  for (const variant of GENERATOR_VARIANTS) {
    assertGeneratorFailure(generateCli(source, variant, existingDir), 'output.exists')
    assert.deepEqual(readdirSync(existingDir), ['keep.txt'])
    assert.equal(readFileSync(join(existingDir, 'keep.txt'), 'utf8'), 'keep this existing file\n')
    assert.equal(existsSync(join(existingDir, 'variant-manifest.json')), false)
  }

  const existingFile = join(dir, 'already-exists.txt')
  writeFileSync(existingFile, 'do not overwrite this file\n')
  assertGeneratorFailure(generateCli(source, 'both', existingFile), 'output.exists')
  assert.equal(readFileSync(existingFile, 'utf8'), 'do not overwrite this file\n')

  // Even a new path below the source would write into source: refused before creating anything.
  const insideSource = join(source, 'generated-inside-source')
  assertGeneratorFailure(generateCli(source, 'both', insideSource), 'output.inside-source')
  assert.equal(existsSync(insideSource), false)
  assert.equal(localTreeFingerprint(source), sourceBefore)
})

test('stock-ablation: native-only generator refuses duplicate, malformed or half-removed wiring without creating output', (t) => {
  const replaceOnce = (text, from, to) => {
    assert.equal(text.split(from).length - 1, 1, `fixture must contain exactly one ${JSON.stringify(from)}`)
    return text.replace(from, to)
  }
  const cases = []

  {
    // New baseline with waveWait registration missing: role layer may be gone, but a key independent surface is not intact.
    const source = copyPluginFixture(t)
    const file = join(source, 'plugin.mjs')
    const text = replaceOnce(readFileSync(file, 'utf8'), '  const refreshWaveWait = registerWaveWait(ctx, config)\n', '')
    writeFileSync(file, text)
    cases.push({ source, code: 'native-only.preserved-missing' })
  }
  {
    // Half-removed old source: assembly disappeared but the composite refresh list still references the role refresh.
    const source = copyPluginFixture(t)
    const file = join(source, 'plugin.mjs')
    const text = replaceOnce(
      readFileSync(file, 'utf8'),
      '    refreshExecutorVisibility,\n  ])',
      '    refreshExecutorVisibility,\n    refreshExecutorRoles,\n  ])',
    )
    writeFileSync(file, text)
    cases.push({ source, code: 'native-only.refresh-orphan' })
  }
  {
    // Legacy source with two identical role registration lines.
    const source = makeLegacyNativeFixture(t)
    const file = join(source, 'plugin.mjs')
    const text = readFileSync(file, 'utf8')
    writeFileSync(file, `${text}\n${LEGACY_ANCHOR}\n`)
    cases.push({ source, code: 'native-only.anchor-multiple' })
  }
  {
    // Legacy registration reshaped to another argument: active role wiring remains, so this is not already native-only.
    const source = makeLegacyNativeFixture(t)
    const file = join(source, 'plugin.mjs')
    const text = replaceOnce(
      readFileSync(file, 'utf8'),
      LEGACY_ANCHOR,
      '  const refreshExecutorRoles = registerExecutorRoles(ctx, rawConfig)',
    )
    writeFileSync(file, text)
    cases.push({ source, code: 'native-only.anchor-shape' })
  }

  for (const [index, { source, code }] of cases.entries()) {
    const outParent = join(makeTempDir(t, `stock-ablation-generator-native-drift-${index}-`), 'fresh-parent')
    const output = join(outParent, 'out')
    const before = localTreeFingerprint(source)
    const result = generateCli(source, 'native-only', output)
    assertGeneratorFailure(result, code)
    assert.equal(existsSync(output), false, `${code}: output must not be created`)
    assert.equal(existsSync(outParent), false, `${code}: no parent dirs should be left behind`)
    assert.equal(localTreeFingerprint(source), before, `${code}: source must stay unchanged`)
  }
})

test('stock-ablation: dynamic-only generator refuses missing, duplicated or reshaped native roots without creating output', (t) => {
  const readonly = DYNAMIC_REMOVALS[0]
  const spike = DYNAMIC_REMOVALS[1]
  const executor = DYNAMIC_REMOVALS[2]
  const mutations = [
    {
      name: 'one root missing',
      code: 'dynamic-only.native-count',
      mutate: (text) => text.replace(readonly.block, ''),
    },
    {
      name: 'one root duplicated',
      code: 'dynamic-only.native-count',
      mutate: (text) => text.replace(readonly.block, readonly.block + readonly.block),
    },
    {
      name: 'node name altered',
      code: 'dynamic-only.native-shape',
      mutate: (text) => text.replace(spike.block, spike.block.replace(NATIVE_ROOT_NAME, `${NATIVE_ROOT_NAME}-other`)),
    },
    {
      name: 'allow list narrowed',
      code: 'dynamic-only.native-shape',
      mutate: (text) => text.replace(readonly.block, readonly.block.replace('[read, read_image, glob, grep]', '[read, read_image, glob]')),
    },
    {
      name: 'extra native field added',
      code: 'dynamic-only.native-shape',
      mutate: (text) => text.replace(executor.block, executor.block.replace('            config:\n', '            enabled: true\n            config:\n')),
    },
  ]
  for (const [index, { name, code, mutate }] of mutations.entries()) {
    const source = copyPluginFixture(t)
    const yamlFile = join(source, 'cordis.patch.yml')
    const original = readFileSync(yamlFile, 'utf8')
    const mutated = mutate(original)
    assert.notEqual(mutated, original, `${name}: mutation must change the fixture`)
    writeFileSync(yamlFile, mutated)
    const outParent = join(makeTempDir(t, `stock-ablation-generator-dynamic-drift-${index}-`), 'fresh-parent')
    const output = join(outParent, 'out')
    const before = localTreeFingerprint(source)
    const result = generateCli(source, 'dynamic-only', output)
    assertGeneratorFailure(result, code)
    assert.equal(existsSync(output), false, `${name}: output must not be created`)
    assert.equal(existsSync(outParent), false, `${name}: no parent dirs should be left behind`)
    assert.equal(localTreeFingerprint(source), before, `${name}: source must stay unchanged`)
  }
})

test('stock-ablation: variant generator CLI rejects invalid arguments with exit 2 and creates nothing', (t) => {
  const dir = makeTempDir(t, 'stock-ablation-generator-args-')
  const source = copyPluginFixture(t)
  const output = join(dir, 'never-created')
  const cases = [
    { args: [], code: 'args.missing' },
    { args: ['--source', source, '--variant', 'stock', '--output', output], code: 'args.variant' },
    { args: ['--source', source, '--variant', 'both', '--output', output, '--unexpected'], code: 'args.unknown' },
    { args: ['--source', source, '--source', source, '--variant', 'both', '--output', output], code: 'args.duplicate' },
  ]
  for (const { args, code } of cases) {
    const result = runGenerator(args)
    assert.equal(result.status, 2, `${code}: ${result.stderr}`)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.startsWith(`stock-ablation: ERROR ${code} — `), result.stderr)
    assert.equal(existsSync(output), false)
  }
})
