#!/usr/bin/env node
/**
 * create-stock-ablation-variant.mjs — 从插件源码目录生成可重复的消融临时变体。
 *
 * 用法：
 *   node plugins/dispatch-protocol/scripts/create-stock-ablation-variant.mjs \
 *     --source <pluginDir> --variant both|native-only|dynamic-only --output <newEmptyDir>
 *
 * 退出码：
 *   0  已生成；stdout 仅一行简短结果与两个 SHA-256 指纹
 *   1  拒绝或失败（输出已存在、源码形状漂移、读写失败等），不覆盖任何既有文件
 *   2  参数错误（未知/重复/缺失参数或不支持的 variant）
 *
 * 安全边界：
 *   - --output 必须不存在；只清理本次调用新建的不完整输出（及其新建的空父目录）。
 *   - 永不写入 --source；output 位于 source 内（含经符号链接解析后）会被拒绝。
 *   - 复制整个源码树，但跳过任意层级的 node_modules 与已有 variant-manifest.json。
 *   - 仅支持普通文件和目录；符号链接等特殊条目视为源形状不明并拒绝。
 *
 * 三个变体：
 *   both          原样复制（输出指纹与源指纹相等）。
 *   native-only   双兼容冻结契约（主控裁决 B）：
 *                   - 旧源：plugin.mjs 中存在唯一的 apply 装配行
 *                     `const refreshExecutorRoles = registerExecutorRoles(ctx, config)`
 *                     时，只把它替换为无副作用的 `const refreshExecutorRoles = () => {}`，
 *                     不改函数定义、refresh 列表、root visibility 或 waveWait。
 *                   - 新基线（已是 native-only）：没有任何 registerExecutorRoles 活动装配，
 *                     且 root visibility / waveWait / refresh 列表关键保留面完整时为原样复制，
 *                     manifest 额外标 `alreadyNativeOnly: true`、`changeList: []`。
 *                   - 多处装配、无法归类的活动装配、关键保留面缺失或有孤立的角色 refresh
 *                     引用时一律失败，不猜测性改写。
 *   dynamic-only  只删除 cordis.patch.yml 中 readonly/spike/executor 三个 preset 直接
 *                 plugins 层各自的 tool-registry-native 节点（id/name/allow 必须与冻结
 *                 形状逐行一致，全文件必须恰有 3 个），其余字节原样拼回。
 *
 * 指纹算法（sha256，输出为 64 位小写十六进制）：
 *   收集所有普通文件，跳过任意层级的 node_modules 与 variant-manifest.json（即 manifest
 *   自身从不参与指纹）；相对路径统一用 `/` 分隔，按 UTF-16 code unit 升序排序。
 *   对每个文件依次向哈希写入 ASCII `<pathUtf8ByteLength>:<contentByteLength>:`、
 *   路径的 UTF-8 字节、文件原始字节。没有时间戳、绝对路径或平台相关信息。
 *
 * variant-manifest.json（UTF-8、两空格缩进、末尾换行）：
 *   { schemaVersion: 1, variant, sourceFingerprint, outputFingerprint,
 *     alreadyNativeOnly?, changeList }
 *   alreadyNativeOnly 仅在“新基线已是 native-only、零改动”时出现且恒为 true；
 *   manifest 自身不参与任一指纹，因此新基线的 both 与 native-only 的 outputFingerprint
 *   相同（源指纹也相同），但两者 manifest 的 variant/可选标记不同，manifest 文件字节不同。
 *   changeList 为确定性数组：
 *     both -> []
 *     native-only -> [{ file: 'plugin.mjs', kind: 'replace', line, from, to }]
 *     dynamic-only -> 每块一个
 *       { file: 'cordis.patch.yml', kind: 'remove', startLine, endLine,
 *         presetId, nodeId, nodeName, allow }
 *     行号为原始源文件中的 1-based 行号，按文件顺序排列。
 *
 * 约束：纯 Node 标准库、离线、不启动 Host、不读取 profile/会话；被 import 时无副作用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const VARIANTS = Object.freeze(['both', 'native-only', 'dynamic-only'])
const MANIFEST_NAME = 'variant-manifest.json'
const MANIFEST_SCHEMA_VERSION = 1
const SKIPPED_NAMES = new Set(['node_modules', MANIFEST_NAME])
const SHA256_RE = /^[0-9a-f]{64}$/

const NATIVE_ANCHOR_RE = /^( +)const refreshExecutorRoles = registerExecutorRoles\(ctx, config\)$/
const NATIVE_REPLACEMENT = 'const refreshExecutorRoles = () => {}'
const NATIVE_PRESERVED_LINES = Object.freeze([
  '  const refreshUpgradeTool = registerUpgradeTool(ctx, config, () => refreshRef.current)',
  '  const refreshWaveWait = registerWaveWait(ctx, config)',
  '  const refreshExecutorVisibility = registerExecutorVisibility(ctx, config)',
  'function registerWaveWait(ctx, config) {',
  'function registerExecutorVisibility(ctx, config) {',
])
const NATIVE_REFRESH_LIST_RE = /const refreshAgent = registerAgentVisibilityRefresh\(ctx, \[([\s\S]*?)\]\)/g

const NODE_ID = 'tool-registry-native'
const NODE_NAME = '@deepseek-ai/dsh-tool-registry-native'
const EXPECTED_NATIVE_ROOTS = Object.freeze({
  'preset-dispatch-readonly': Object.freeze(['read', 'read_image', 'glob', 'grep']),
  'preset-dispatch-spike': Object.freeze(['read', 'read_image', 'glob', 'grep', 'bash', 'pwsh']),
  'preset-dispatch-executor': Object.freeze([
    'read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep',
    'job_list', 'job_output', 'job_kill', 'skill', 'send_message', 'bash', 'pwsh',
  ]),
})
const TARGET_PRESETS = Object.freeze(Object.keys(EXPECTED_NATIVE_ROOTS))

export class GeneratorError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'GeneratorError'
    this.code = code
  }
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function describeError(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string') return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

function displayPath(target) {
  return JSON.stringify(target)
}

/**
 * 确定性目录指纹的底层实现：files 为 Map/对象/可迭代条目，值为 Buffer 或 { bytes }。
 * 键必须是 `/` 分隔的相对路径；排序与帧格式见文件头。
 */
export function fingerprintFiles(files) {
  const rawEntries = files instanceof Map
    ? [...files.entries()]
    : Array.isArray(files)
      ? files
      : Object.entries(files)
  const entries = rawEntries.map(([relativePath, value]) => {
    const bytes = Buffer.isBuffer(value)
      ? value
      : value && Buffer.isBuffer(value.bytes)
        ? value.bytes
        : Buffer.from(value)
    return [String(relativePath), bytes]
  })
  entries.sort(([left], [right]) => compareStrings(left, right))
  const hash = createHash('sha256')
  for (const [relativePath, bytes] of entries) {
    const pathBytes = Buffer.from(relativePath, 'utf8')
    hash.update(`${pathBytes.length}:${bytes.length}:`, 'ascii')
    hash.update(pathBytes)
    hash.update(bytes)
  }
  return hash.digest('hex')
}

/**
 * 读取一棵普通文件树。返回的 files 值带 bytes/mode，供复制与指纹共用。
 * 跳过 node_modules 与 variant-manifest.json（任意层级），拒绝链接/设备等特殊条目。
 */
function readTree(root, role) {
  const files = new Map()
  const directories = []
  const walk = (absoluteDir, relativeDir) => {
    let entries
    try {
      entries = fs.readdirSync(absoluteDir, { withFileTypes: true })
    } catch (error) {
      throw new GeneratorError(`${role}.read`, `无法读取${role === 'source' ? '源' : '输出'}目录 ${JSON.stringify(absoluteDir)}：${describeError(error)}`)
    }
    entries.sort((left, right) => compareStrings(left.name, right.name))
    for (const entry of entries) {
      if (SKIPPED_NAMES.has(entry.name)) continue
      const absolute = path.join(absoluteDir, entry.name)
      const relative = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      if (entry.isSymbolicLink()) {
        throw new GeneratorError(`${role}.unsupported-entry`, `不支持符号链接条目 ${relative}：无法确定其字节与目标范围，请提供只含普通文件和目录的插件副本。`)
      }
      if (entry.isDirectory()) {
        directories.push(relative)
        walk(absolute, relative)
      } else if (entry.isFile()) {
        try {
          const stat = fs.lstatSync(absolute)
          files.set(relative, { bytes: fs.readFileSync(absolute), mode: stat.mode & 0o777 })
        } catch (error) {
          throw new GeneratorError(`${role}.read`, `无法读取文件 ${relative}：${describeError(error)}`)
        }
      } else {
        throw new GeneratorError(`${role}.unsupported-entry`, `不支持特殊条目 ${relative}：只能复制普通文件和目录。`)
      }
    }
  }
  walk(root, '')
  return { files, directories }
}

function decodeUtf8(bytes, label) {
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw new GeneratorError('source.encoding', `${label} 不是可往返的 UTF-8 文本，拒绝按文本改写。`)
  }
  return text
}

/** 保留每行原始 EOL 的行表；行号 1-based。 */
function splitLines(text) {
  const lines = []
  let start = 0
  let index = 0
  let lineNumber = 1
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (code === 10) {
      lines.push({ raw: text.slice(start, index + 1), text: text.slice(start, index), eol: '\n', line: lineNumber++ })
      index += 1
      start = index
    } else if (code === 13) {
      let end = index + 1
      let eol = '\r'
      if (text.charCodeAt(index + 1) === 10) {
        end = index + 2
        eol = '\r\n'
      }
      lines.push({ raw: text.slice(start, end), text: text.slice(start, index), eol, line: lineNumber++ })
      index = end
      start = end
    } else {
      index += 1
    }
  }
  if (start < text.length) {
    lines.push({ raw: text.slice(start), text: text.slice(start), eol: '', line: lineNumber })
  }
  return lines
}

function nativePreservedError(detail) {
  return new GeneratorError(
    'native-only.preserved-missing',
    `native-only 关键保留面不完整（${detail}）；root visibility / waveWait / refresh 装配是独立保护面，源码形状已漂移，拒绝生成。`,
  )
}

/** 仅用于已无旧装配时的活动代码扫描：忽略整行注释，保留真正的调用/定义行。 */
function isActiveCodeLine(text) {
  const trimmed = text.trimStart()
  return trimmed !== '' && !trimmed.startsWith('//') && !trimmed.startsWith('/*') && !trimmed.startsWith('*')
}

function transformNativeOnly(sourceFiles) {
  const entry = sourceFiles.get('plugin.mjs')
  if (!entry) {
    throw new GeneratorError('native-only.source-missing', 'native-only 需要源根目录的 plugin.mjs；未找到，拒绝生成。')
  }
  const text = decodeUtf8(entry.bytes, 'plugin.mjs')
  const lines = splitLines(text)
  const matches = []
  for (let index = 0; index < lines.length; index++) {
    const match = NATIVE_ANCHOR_RE.exec(lines[index].text)
    if (match) matches.push({ index, indent: match[1] })
  }
  if (matches.length > 1) {
    throw new GeneratorError(
      'native-only.anchor-multiple',
      `plugin.mjs 中找到 ${matches.length} 处 \`const refreshExecutorRoles = registerExecutorRoles(ctx, config)\` 装配行（应至多 1 处）；源码形状已漂移，拒绝猜测性改写。`,
    )
  }

  // 无论新旧源，都要求独立保留面仍在：两个协调器定义与装配、upgrade 装配、复合 refresh 列表。
  for (const required of NATIVE_PRESERVED_LINES) {
    const count = lines.filter((line) => line.text === required).length
    if (count !== 1) {
      throw nativePreservedError(`${JSON.stringify(required)} 出现 ${count} 次，应恰好 1 次`)
    }
  }
  const listMatches = [...text.matchAll(NATIVE_REFRESH_LIST_RE)]
  if (listMatches.length !== 1) {
    throw nativePreservedError(`registerAgentVisibilityRefresh 装配块出现 ${listMatches.length} 次，应恰好 1 次`)
  }
  const refreshTokens = listMatches[0][1]
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter((token) => token !== '')
  for (const required of ['refreshUpgradeTool', 'refreshWaveWait', 'refreshExecutorVisibility']) {
    if (!refreshTokens.includes(required)) throw nativePreservedError(`refresh 列表缺少 ${required}`)
  }
  if (new Set(refreshTokens).size !== refreshTokens.length) {
    throw nativePreservedError('refresh 列表含重复项')
  }

  if (matches.length === 0) {
    // 新基线：必须确实没有任何活动的 registerExecutorRoles 装配，且 refresh 列表不再引用角色 refresh。
    const activeRoleReferences = lines.filter((line) => {
      if (!isActiveCodeLine(line.text) || !line.text.includes('registerExecutorRoles')) return false
      return !/^\s*(?:export\s+)?(?:async\s+)?function\s+registerExecutorRoles\b/.test(line.text)
        && !/^\s*(?:export\s+)?(?:const|let|var)\s+registerExecutorRoles\s*=/.test(line.text)
    })
    if (activeRoleReferences.length > 0) {
      throw new GeneratorError(
        'native-only.anchor-shape',
        `plugin.mjs 没有冻结装配行，但仍有 ${activeRoleReferences.length} 行活动的 registerExecutorRoles 引用（首处第 ${activeRoleReferences[0].line} 行）；无法判定角色层已停用，拒绝生成。`,
      )
    }
    if (refreshTokens.includes('refreshExecutorRoles')) {
      throw new GeneratorError(
        'native-only.refresh-orphan',
        'plugin.mjs 已无 registerExecutorRoles 装配，但复合 refresh 列表仍引用 refreshExecutorRoles；源码处于半移除形状，拒绝判定为 already-native-only。',
      )
    }
    return {
      files: new Map(sourceFiles),
      changeList: [],
      alreadyNativeOnly: true,
    }
  }
  if (!refreshTokens.includes('refreshExecutorRoles')) {
    throw nativePreservedError('存在 registerExecutorRoles 装配，但复合 refresh 列表未引用 refreshExecutorRoles')
  }
  const target = matches[0]
  const from = lines[target.index].text
  const to = `${target.indent}${NATIVE_REPLACEMENT}`
  const rewritten = lines
    .map((line, index) => (index === target.index ? `${to}${line.eol}` : line.raw))
    .join('')
  const files = new Map(sourceFiles)
  files.set('plugin.mjs', { ...entry, bytes: Buffer.from(rewritten, 'utf8') })
  return {
    files,
    changeList: [{ file: 'plugin.mjs', kind: 'replace', line: target.index + 1, from, to }],
  }
}

function leadingSpaces(text) {
  let count = 0
  while (text.charCodeAt(count) === 32) count += 1
  return count
}

function isIgnorableYamlLine(text) {
  const trimmed = text.trim()
  return trimmed === '' || trimmed.startsWith('#')
}

function dynamicShapeError(presetId, detail) {
  return new GeneratorError('dynamic-only.native-shape', `${presetId} 的 tool-registry-native 节点形状不符合冻结源（${detail}）；拒绝少删、多删或猜测性改写。`)
}

/**
 * 严格行解析 cordis.patch.yml：只接受当前冻结缩进/键形，按原始行范围删除 3 个 native 根。
 */
function transformDynamicOnly(sourceFiles) {
  const entry = sourceFiles.get('cordis.patch.yml')
  if (!entry) {
    throw new GeneratorError('dynamic-only.source-missing', 'dynamic-only 需要源根目录的 cordis.patch.yml；未找到，拒绝生成。')
  }
  const text = decodeUtf8(entry.bytes, 'cordis.patch.yml')
  const lines = splitLines(text)

  // 1) 全文件结构行计数：必须恰好三个 `- id: tool-registry-native`，防止忽略范围外多出来的根。
  const allNativeLines = lines.filter((line) => /^[ \t]*- id: tool-registry-native[ \t]*$/.test(line.text))
  if (allNativeLines.length !== 3) {
    throw new GeneratorError(
      'dynamic-only.native-count',
      `cordis.patch.yml 含 ${allNativeLines.length} 个 tool-registry-native 节点行（应恰好 3 个：readonly/spike/executor 各一）；源码形状已漂移，拒绝生成。`,
    )
  }

  // 2) 定位三个目标 preset 顶层条目（当前源缩进 4）。重复/缺失都失败。
  const headers = new Map()
  for (let index = 0; index < lines.length; index++) {
    const match = /^ {4}- id: ([A-Za-z0-9_-]+)$/.exec(lines[index].text)
    if (!match || !TARGET_PRESETS.includes(match[1])) continue
    if (headers.has(match[1])) {
      throw new GeneratorError('dynamic-only.preset-duplicate', `cordis.patch.yml 中 preset ${match[1]} 出现多次；无法确定唯一 native 根，拒绝生成。`)
    }
    headers.set(match[1], index)
  }
  for (const presetId of TARGET_PRESETS) {
    if (!headers.has(presetId)) {
      throw new GeneratorError('dynamic-only.preset-missing', `cordis.patch.yml 中找不到顶层 preset ${presetId}；源码形状已漂移，拒绝生成。`)
    }
  }

  const sectionEnd = (start) => {
    for (let index = start + 1; index < lines.length; index++) {
      const textLine = lines[index].text
      if (isIgnorableYamlLine(textLine)) continue
      if (leadingSpaces(textLine) <= 4) return index
    }
    return lines.length
  }

  const removals = []
  for (const presetId of TARGET_PRESETS) {
    const expectedAllow = EXPECTED_NATIVE_ROOTS[presetId]
    const headerIndex = headers.get(presetId)
    const endIndex = sectionEnd(headerIndex)
    const slice = lines.slice(headerIndex + 1, endIndex)

    // 每个目标 preset 必须恰有一个直接 config:（缩进 6），其下恰有一个 plugins:（缩进 8）。
    const configIndexes = []
    const pluginsIndexes = []
    for (let offset = 0; offset < slice.length; offset++) {
      const textLine = slice[offset].text
      if (isIgnorableYamlLine(textLine)) continue
      const indent = leadingSpaces(textLine)
      if (textLine.startsWith('\t')) continue
      if (indent === 6 && textLine.slice(6) === 'config:') configIndexes.push(headerIndex + 1 + offset)
      if (indent === 8 && textLine.slice(8) === 'plugins:') pluginsIndexes.push(headerIndex + 1 + offset)
    }
    if (configIndexes.length !== 1) throw dynamicShapeError(presetId, `直接 config: 数量为 ${configIndexes.length}，应为 1`)
    if (pluginsIndexes.length !== 1) throw dynamicShapeError(presetId, `config 下直接 plugins: 数量为 ${pluginsIndexes.length}，应为 1`)
    if (pluginsIndexes[0] <= configIndexes[0] || pluginsIndexes[0] >= endIndex) {
      throw dynamicShapeError(presetId, 'plugins: 不在 config: 之下')
    }

    // plugins 段的结束：下一个非空非注释且缩进 <= 8 的结构行，或 preset 段结束。
    let pluginsEnd = endIndex
    for (let index = pluginsIndexes[0] + 1; index < endIndex; index++) {
      const textLine = lines[index].text
      if (isIgnorableYamlLine(textLine)) continue
      if (leadingSpaces(textLine) <= 8) {
        pluginsEnd = index
        break
      }
    }

    // plugins 直接层条目必须以 10 空格 + `- id: ...` 开头；更深缩进行属于当前条目。
    const items = []
    let current = null
    for (let index = pluginsIndexes[0] + 1; index < pluginsEnd; index++) {
      const textLine = lines[index].text
      if (isIgnorableYamlLine(textLine)) continue
      const indent = leadingSpaces(textLine)
      const body = textLine.slice(indent)
      if (indent === 10 && body.startsWith('- ')) {
        const match = /^- id: ([A-Za-z0-9_-]+)$/.exec(body)
        if (!match) throw dynamicShapeError(presetId, `plugins 直接条目第 ${lines[index].line} 行不是 \`- id: ...\` 形状`)
        current = { start: index, lastContent: index, id: match[1] }
        items.push(current)
      } else if (indent > 10) {
        if (!current) throw dynamicShapeError(presetId, `plugins 下第 ${lines[index].line} 行缺少直接条目归属`)
        current.lastContent = index
      } else {
        throw dynamicShapeError(presetId, `plugins 列表第 ${lines[index].line} 行缩进/形状异常（indent=${indent}）`)
      }
    }
    if (items.length === 0) throw dynamicShapeError(presetId, 'plugins 列表为空')

    const nativeItems = items.filter((item) => item.id === NODE_ID)
    if (nativeItems.length === 0) throw dynamicShapeError(presetId, `找不到直接层 id: ${NODE_ID}`)
    if (nativeItems.length > 1) throw dynamicShapeError(presetId, `直接层 id: ${NODE_ID} 出现 ${nativeItems.length} 次，应恰好 1 次`)

    const item = nativeItems[0]
    const block = lines.slice(item.start, item.lastContent + 1)
    const expectedLines = [
      `          - id: ${NODE_ID}`,
      `            name: '${NODE_NAME}'`,
      '            config:',
      `              allow: [${expectedAllow.join(', ')}]`,
    ]
    if (block.length !== expectedLines.length) {
      throw dynamicShapeError(presetId, `native 节点含 ${block.length} 行，应为 ${expectedLines.length} 行且无额外字段/注释`)
    }
    for (let offset = 0; offset < expectedLines.length; offset++) {
      if (block[offset].text !== expectedLines[offset]) {
        throw dynamicShapeError(presetId, `native 节点第 ${offset + 1} 行不匹配，期望 ${JSON.stringify(expectedLines[offset])}，实际 ${JSON.stringify(block[offset].text)}`)
      }
    }
    removals.push({
      start: item.start,
      end: item.lastContent + 1,
      presetId,
      allow: [...expectedAllow],
    })
  }

  removals.sort((left, right) => left.start - right.start)
  if (removals.length !== 3) {
    throw new GeneratorError('dynamic-only.native-count', `解析得到 ${removals.length} 个可删除 native 根（应恰好 3 个）；拒绝生成。`)
  }
  for (let index = 1; index < removals.length; index++) {
    if (removals[index].start < removals[index - 1].end) {
      throw new GeneratorError('dynamic-only.native-overlap', '三个 native 根的行范围发生重叠；源码形状不明，拒绝生成。')
    }
  }

  const removedLineIndexes = new Set()
  for (const removal of removals) {
    for (let index = removal.start; index < removal.end; index++) removedLineIndexes.add(index)
  }
  const rewritten = lines
    .filter((_, index) => !removedLineIndexes.has(index))
    .map((line) => line.raw)
    .join('')
  const files = new Map(sourceFiles)
  files.set('cordis.patch.yml', { ...entry, bytes: Buffer.from(rewritten, 'utf8') })
  return {
    files,
    changeList: removals.map((removal) => ({
      file: 'cordis.patch.yml',
      kind: 'remove',
      startLine: lines[removal.start].line,
      endLine: lines[removal.end - 1].line,
      presetId: removal.presetId,
      nodeId: NODE_ID,
      nodeName: NODE_NAME,
      allow: removal.allow,
    })),
  }
}

function isSameOrInside(parent, candidate) {
  const left = process.platform === 'win32' ? parent.toLowerCase() : parent
  const right = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const relativePath = path.relative(left, right)
  return relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath))
}

function canonicalizeMaybeMissing(target) {
  const tail = []
  let current = target
  for (;;) {
    try {
      const real = fs.realpathSync(current)
      return tail.length === 0 ? real : path.join(real, ...tail.reverse())
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      tail.push(path.basename(current))
      current = parent
    }
  }
}

function pathExistsNoFollow(target) {
  try {
    fs.lstatSync(target)
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    throw error
  }
}

function cleanupCreatedDirs(createdDirs, outputCreated, outputPath) {
  const notes = []
  if (outputCreated) {
    try {
      fs.rmSync(outputPath, { recursive: true, force: false })
    } catch (error) {
      notes.push(`无法清理不完整输出 ${JSON.stringify(outputPath)}：${describeError(error)}`)
    }
  }
  for (const directory of [...createdDirs].reverse()) {
    if (directory === outputPath) continue
    try {
      fs.rmdirSync(directory)
    } catch (error) {
      if (!error || error.code !== 'ENOENT') notes.push(`无法清理本次新建的空父目录 ${JSON.stringify(directory)}：${describeError(error)}`)
    }
  }
  return notes
}

/**
 * 生成一个消融变体并写 manifest。
 *
 * @param {{source: string, variant: 'both' | 'native-only' | 'dynamic-only', output: string}} options
 * @returns {{schemaVersion: 1, variant: string, sourceFingerprint: string,
 *            outputFingerprint: string, changeList: Array<object>}}
 */
export function createStockAblationVariant(options) {
  if (!options || typeof options !== 'object') {
    throw new GeneratorError('args.invalid', '需要 { source, variant, output } 选项对象。')
  }
  const { source, variant, output } = options
  if (!VARIANTS.includes(variant)) {
    throw new GeneratorError('args.variant', `不支持的 variant=${JSON.stringify(variant)}；只能是 both、native-only 或 dynamic-only。`)
  }
  if (typeof source !== 'string' || source.trim() === '') {
    throw new GeneratorError('args.source', '--source 必须是非空插件目录路径。')
  }
  if (typeof output !== 'string' || output.trim() === '') {
    throw new GeneratorError('args.output', '--output 必须是非空的新目录路径。')
  }

  const sourcePath = path.resolve(source)
  const outputPath = path.resolve(output)
  let sourceReal
  try {
    const stat = fs.statSync(sourcePath)
    if (!stat.isDirectory()) throw new GeneratorError('source.not-directory', `--source ${JSON.stringify(sourcePath)} 不是目录；请指向插件目录。`)
    sourceReal = fs.realpathSync(sourcePath)
  } catch (error) {
    if (error instanceof GeneratorError) throw error
    throw new GeneratorError('source.unreadable', `无法读取 --source ${JSON.stringify(sourcePath)}：${describeError(error)}。请检查路径或指向存在的插件目录。`)
  }

  // 先确认输出不存在，再读取或创建任何东西；lstat 对悬空符号链接也算已存在。
  let exists
  try {
    exists = pathExistsNoFollow(outputPath)
  } catch (error) {
    throw new GeneratorError('output.unusable', `无法检查 --output ${JSON.stringify(outputPath)}：${describeError(error)}。请换一个新的目录路径。`)
  }
  if (exists) {
    throw new GeneratorError('output.exists', `拒绝生成：--output ${JSON.stringify(outputPath)} 已存在；不会覆盖或删除任何既有文件/目录，请换一个尚不存在的新路径。`)
  }

  let outputCanonical
  try {
    outputCanonical = canonicalizeMaybeMissing(outputPath)
  } catch (error) {
    throw new GeneratorError('output.unusable', `无法解析 --output 的父路径：${describeError(error)}。请换一个新的目录路径。`)
  }
  if (isSameOrInside(sourceReal, outputCanonical) || isSameOrInside(sourcePath, outputCanonical)) {
    throw new GeneratorError('output.inside-source', '拒绝生成：--output 位于 --source 内（或与源相同）；生成器绝不写入源目录，请把输出放到源之外的新路径。')
  }

  const { files: sourceFiles, directories } = readTree(sourceReal, 'source')
  const sourceFingerprint = fingerprintFiles(sourceFiles)
  let transformed
  if (variant === 'both') {
    transformed = { files: new Map(sourceFiles), changeList: [] }
  } else if (variant === 'native-only') {
    transformed = transformNativeOnly(sourceFiles)
  } else {
    transformed = transformDynamicOnly(sourceFiles)
  }
  const outputFingerprint = fingerprintFiles(transformed.files)
  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    variant,
    sourceFingerprint,
    outputFingerprint,
  }
  if (transformed.alreadyNativeOnly === true) manifest.alreadyNativeOnly = true
  manifest.changeList = transformed.changeList
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`

  // 到这里为止没有任何写操作。以下创建与写入失败时只清理本次新建的目录/输出。
  const createdDirs = []
  let outputCreated = false
  try {
    const missing = []
    let cursor = outputPath
    for (;;) {
      let stat
      try {
        stat = fs.statSync(cursor)
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error
        const parent = path.dirname(cursor)
        if (parent === cursor) throw error
        missing.push(cursor)
        cursor = parent
        continue
      }
      if (!stat.isDirectory()) {
        throw new GeneratorError('output.parent-not-directory', `无法创建 --output：${JSON.stringify(cursor)} 已存在但不是目录；不会覆盖它，请换一个新路径。`)
      }
      break
    }
    if (missing.length === 0) {
      throw new GeneratorError('output.exists', `拒绝生成：--output ${JSON.stringify(outputPath)} 在生成期间已存在；不会覆盖既有内容。`)
    }
    for (const directory of missing.reverse()) {
      fs.mkdirSync(directory)
      createdDirs.push(directory)
      if (directory === outputPath) outputCreated = true
    }
    if (!outputCreated) throw new Error('未能以排他方式创建输出目录')

    for (const relativeDir of [...directories].sort(compareStrings)) {
      fs.mkdirSync(path.join(outputPath, ...relativeDir.split('/')), { recursive: true })
    }
    const orderedFiles = [...transformed.files.entries()].sort(([left], [right]) => compareStrings(left, right))
    for (const [relativeFile, entry] of orderedFiles) {
      const destination = path.join(outputPath, ...relativeFile.split('/'))
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.writeFileSync(destination, entry.bytes, { flag: 'wx', mode: entry.mode })
    }
    fs.writeFileSync(path.join(outputPath, MANIFEST_NAME), manifestText, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
  } catch (error) {
    const notes = cleanupCreatedDirs(createdDirs, outputCreated, outputPath)
    const primary = error instanceof GeneratorError
      ? error
      : new GeneratorError('output.write', `写入新变体失败：${describeError(error)}`)
    if (notes.length > 0) throw new GeneratorError(primary.code, `${primary.message}；清理异常：${notes.join('；')}`)
    throw primary
  }
  return manifest
}

/**
 * 核验一个已生成的输出目录：
 *   - 读取并校验 manifest 形状；重新计算输出树指纹（跳过 manifest 自身）必须等于 outputFingerprint。
 *   - 可选传入 sourceDir：同时比对当前源指纹，发现生成后的 source drift 则报错。
 * @param {string} outputDir
 * @param {{sourceDir?: string}} [options]
 */
export function verifyVariantManifest(outputDir, options = {}) {
  if (typeof outputDir !== 'string' || outputDir.trim() === '') {
    throw new GeneratorError('manifest.args', 'verifyVariantManifest 需要非空输出目录路径。')
  }
  const root = path.resolve(outputDir)
  const manifestPath = path.join(root, MANIFEST_NAME)
  let raw
  try {
    raw = fs.readFileSync(manifestPath, 'utf8')
  } catch (error) {
    throw new GeneratorError('manifest.missing', `无法读取 ${MANIFEST_NAME}：${describeError(error)}`)
  }
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch (error) {
    throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME} 不是合法 JSON：${describeError(error)}`)
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME} 顶层必须是对象。`)
  }
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME}.schemaVersion=${JSON.stringify(manifest.schemaVersion)}，仅支持 ${MANIFEST_SCHEMA_VERSION}。`)
  }
  if (!VARIANTS.includes(manifest.variant)) {
    throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME}.variant=${JSON.stringify(manifest.variant)} 不是受支持变体。`)
  }
  if (typeof manifest.sourceFingerprint !== 'string' || !SHA256_RE.test(manifest.sourceFingerprint)) {
    throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME}.sourceFingerprint 必须是 64 位小写 SHA-256 十六进制。`)
  }
  if (typeof manifest.outputFingerprint !== 'string' || !SHA256_RE.test(manifest.outputFingerprint)) {
    throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME}.outputFingerprint 必须是 64 位小写 SHA-256 十六进制。`)
  }
  if (!Array.isArray(manifest.changeList)) {
    throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME}.changeList 必须是数组。`)
  }
  if (Object.hasOwn(manifest, 'alreadyNativeOnly')) {
    if (manifest.alreadyNativeOnly !== true || manifest.variant !== 'native-only') {
      throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME}.alreadyNativeOnly 只能作为 native-only 零改动变体的 true 标记。`)
    }
    if (manifest.changeList.length !== 0 || manifest.sourceFingerprint !== manifest.outputFingerprint) {
      throw new GeneratorError('manifest.invalid', `${MANIFEST_NAME}.alreadyNativeOnly=true 要求 changeList=[] 且源/输出指纹相等。`)
    }
  }
  const actualOutput = fingerprintFiles(readTree(root, 'output').files)
  if (actualOutput !== manifest.outputFingerprint) {
    throw new GeneratorError('manifest.output-drift', `输出目录与 manifest 不一致：manifest.outputFingerprint=${manifest.outputFingerprint}，重新计算=${actualOutput}。`)
  }
  if (options && options.sourceDir !== undefined) {
    if (typeof options.sourceDir !== 'string' || options.sourceDir.trim() === '') {
      throw new GeneratorError('manifest.args', 'verifyVariantManifest 的 sourceDir 必须是非空路径。')
    }
    const actualSource = fingerprintFiles(readTree(path.resolve(options.sourceDir), 'source').files)
    if (actualSource !== manifest.sourceFingerprint) {
      throw new GeneratorError('manifest.source-drift', `源目录相对生成时已漂移：manifest.sourceFingerprint=${manifest.sourceFingerprint}，当前=${actualSource}。`)
    }
  }
  return manifest
}

function parseCliArgs(argv) {
  const allowed = new Set(['--source', '--variant', '--output'])
  const values = new Map()
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    if (!allowed.has(flag)) {
      throw new GeneratorError('args.unknown', `未知参数 ${JSON.stringify(flag)}；只接受 --source、--variant、--output，且各出现一次。`)
    }
    if (values.has(flag)) {
      throw new GeneratorError('args.duplicate', `参数 ${flag} 重复出现；每个参数只接受一次。`)
    }
    if (index + 1 >= argv.length) {
      throw new GeneratorError('args.missing-value', `参数 ${flag} 缺少取值。`)
    }
    const value = argv[index + 1]
    if (value.trim() === '') {
      throw new GeneratorError('args.empty-value', `参数 ${flag} 的取值不能为空。`)
    }
    values.set(flag, value)
  }
  for (const flag of allowed) {
    if (!values.has(flag)) {
      throw new GeneratorError('args.missing', `缺少必需参数 ${flag}。用法：node create-stock-ablation-variant.mjs --source <pluginDir> --variant both|native-only|dynamic-only --output <newEmptyDir>`)
    }
  }
  const variant = values.get('--variant')
  if (!VARIANTS.includes(variant)) {
    throw new GeneratorError('args.variant', `不支持的 variant=${JSON.stringify(variant)}；只能是 both、native-only 或 dynamic-only。`)
  }
  return { source: values.get('--source'), variant, output: values.get('--output') }
}

function main(argv) {
  try {
    const options = parseCliArgs(argv)
    const manifest = createStockAblationVariant(options)
    process.stdout.write(
      `stock-ablation: generated ${manifest.variant} sourceFingerprint=${manifest.sourceFingerprint} outputFingerprint=${manifest.outputFingerprint}\n`,
    )
    return 0
  } catch (error) {
    const known = error instanceof GeneratorError
    const code = known ? error.code : 'unexpected'
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`stock-ablation: ERROR ${code} — ${message}\n`)
    return known && code.startsWith('args.') ? 2 : 1
  }
}

// 直接运行脚本时才执行；被 import 时只加载模块。
const invokedAsScript =
  process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (invokedAsScript) {
  process.exitCode = main(process.argv.slice(2))
}
