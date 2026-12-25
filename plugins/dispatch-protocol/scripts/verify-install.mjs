#!/usr/bin/env node
/**
 * verify-install.mjs — dispatch-protocol 安装核验（发布流程防漂移）
 *
 * 用途：核验 ~/.dsh/profiles/<profile>/node_modules/dispatch-protocol/ 的安装副本
 *       是否与仓库 plugins/dispatch-protocol/ 一致，以及三组 insert：
 *       0.21.0 `preset-dispatch-readonly` + `tool-subagent-readonly`、
 *       0.25.0 `preset-dispatch-spike` + `tool-subagent-spike`（0.32.0 起均为
 *       `modelSelection: true` / `modelDiscovery: false` / 无 `agentOptions`
 *       的五字段形态），以及 0.30.0 `preset-dispatch-executor` +
 *       `tool-subagent-exec`（同样五字段无钉路，另核 stock 组合、条件 shell、
 *       persona/compaction）；
 *       三类 dispatch preset 的官方 native allow 根（direct 层唯一
 *       `tool-registry-native`、name 与精确 allow）也纳入核验。
 *       profile 侧另核 0.25.0 的 roles 退役迁移（roles 表运行时忽略：
 *       纯路由角色是 WARN，带 `sandbox` 字段的角色失效方向是放宽约束，必须 FAIL）
 *       与 `readonlySandbox.presets` 是否仍收窄 spike。
 *
 * 依据：docs/superpowers/specs/2026-11-25-subagent-route-structural-ownership-design.md
 *       §4.1（roles 退役：路由失效安全、沙箱失效放宽）、§6.3（检查项清单）、
 *       §9（两处工具钉路不再互相踩踏，不一致只剩运维统一性问题，故 route-coverage 只 WARN）；
 *       0.4.1 patch plan §6 / 评审主文档 §10.3-P1（只读沙箱失守的实证）。
 *       本脚本是发布流程的防漂移核验：插件走 GitHub 依赖安装到 profile 后，
 *       用本脚本在发布前后各跑一次。
 *
 * 用法：
 *   node plugins/dispatch-protocol/scripts/verify-install.mjs [--profile <name>]
 *   --profile  指定 profile 名（默认 desktop），即 ~/.dsh/profiles/<name>/
 *
 * 输出：每行 [PASS] <name> — <detail> / [WARN] <name> — <detail> /
 *       [FAIL] <name> — <detail>；WARN 只提示，不计 fail。检查项为
 *       installed-dir / version / files / readonly-tool / spike-tool /
 *       readonly-spike-roots / executor-bundle / whitelist-mode /
 *       route-coverage / roles-migration / presets-override
 *       （whitelist-mode 恒 PASS，只把官方 defaultModel 真相源与 model-pin 的兜底边界说清；
 *       0.32.0 起 route-coverage 改为 WARN 级检查 profile 覆盖是否用 `agentOptions`
 *       或 `modelSelection: false` 绕开官方统一 defaultModel（0.25.0 的钉路一致性比对退役）；
 *       roles-migration 继续承担 model-pin 退役 roles 表的迁移提示）。
 *       任一 FAIL → 进程退出码 1；无 FAIL → 退出码 0。
 *
 * 约束：纯只读脚本，只读文件与目录，不写任何文件（无临时文件、无日志）。
 *       行级解析 cordis.patch.yml，不引 YAML 依赖。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXECUTOR_NATIVE_ALLOW, READONLY_NATIVE_ALLOW, SPIKE_NATIVE_ALLOW } from '../lib/executor.mjs';

const EM_DASH = '—'; // U+2014，输出格式固定为 "[PASS] name — detail"

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
// 仓库根：相对脚本位置 ../../..（plugins/dispatch-protocol/scripts → 仓库根）
const repoRoot = path.resolve(scriptDir, '../../..');
const repoPluginDir = path.join(repoRoot, 'plugins', 'dispatch-protocol');

const results = []; // 每项 { ok: boolean }

function pass(name, detail) {
  results.push({ ok: true });
  console.log(`[PASS] ${name} ${EM_DASH} ${detail}`);
}

function fail(name, detail) {
  results.push({ ok: false });
  console.log(`[FAIL] ${name} ${EM_DASH} ${detail}`);
}

// 0.25.0：WARN 级只提示、不影响退出码（results 不记账）。用于「两份事实已消除、
// 不一致只是运维不统一」的场景（spec §9）——不把提示升级成发布闸门。
function warn(name, detail) {
  console.log(`[WARN] ${name} ${EM_DASH} ${detail}`);
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readJsonVersion(pkgPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

// 递归列出目录下的普通文件（相对路径统一用 '/'，便于跨平台比对与展示）。
// 按契约排除 node_modules（插件依赖不属于发布内容）。
function listFiles(rootDir, relBase = '') {
  const out = [];
  const abs = relBase ? path.join(rootDir, relBase) : rootDir;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...listFiles(rootDir, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

// ---- 参数解析 ---------------------------------------------------------------

function parseArgs(argv) {
  let profile = 'desktop';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') {
      if (i + 1 >= argv.length) return { error: '--profile 缺少参数值' };
      profile = argv[++i];
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length);
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else {
      return { error: `未知参数: ${arg}` };
    }
  }
  if (!profile) return { error: '--profile 参数值为空' };
  return { profile };
}

// ---- 行级解析 cordis.patch.yml ----------------------------------------------

const INDENT_OF = (line) => {
  const m = line.match(/^[ \t]*/);
  return m ? m[0].length : 0;
};

// 返回 { start, end }：`roles:` 段的行号范围（0 基，左闭右开）。
// 段从 roles: 行之后开始，到第一个缩进 <= roles: 缩进的非空非注释行为止。
// 只取文件中第一个 roles: 段（profile 契约里 roles 只出现一次；注释行不参与判定）。
export function findRolesSegment(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*roles:\s*(#.*)?$/.test(line)) {
      const indent = INDENT_OF(line);
      let end = lines.length;
      for (let j = i + 1; j < lines.length; j += 1) {
        const s = lines[j].trim();
        if (s === '' || s.startsWith('#')) continue;
        if (INDENT_OF(lines[j]) <= indent) {
          end = j;
          break;
        }
      }
      return { start: i + 1, end };
    }
  }
  return null;
}

// 把 roles: 段按 `- match: <value>` 切块；每块到段内下一个 `- match:` 行为止。
export function splitMatchBlocks(lines, segment) {
  const { start, end } = segment;
  const blocks = [];
  let current = null;
  for (let i = start; i < end; i += 1) {
    const m = lines[i].match(/^\s*-\s*match:\s*(.*?)\s*$/);
    if (m) {
      current = { match: m[1].replace(/^['"]|['"]$/g, ''), line: i + 1, body: [] };
      blocks.push(current);
    } else if (current) {
      current.body.push(lines[i]);
    }
  }
  return blocks;
}

// ---- 内容比较 ---------------------------------------------------------------

// 文本归一：把缓冲区按 UTF-8 解码为字符串，并把 CRLF / 孤立 CR 统一为 LF。
// 解码失败（二进制/非 UTF-8）返回 null，由调用方退回逐字节比较。
// 背景：仓库工作树在 core.autocrlf=true 下是 CRLF，安装副本（来自提交/pack）是 LF，
//       按字节比较会把「仅换行符不同」误判为内容漂移（Windows 验收永远过不了）。
export function normalizeText(buf) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  } catch {
    return null;
  }
}

// 判定两侧内容是否一致：两侧都能解码为文本时只比归一后内容；
// 任一侧解码失败则退回逐字节比较（保持原行为，二进制不会被放宽）。
export function contentsEqual(bufA, bufB) {
  const textA = normalizeText(bufA);
  const textB = normalizeText(bufB);
  if (textA !== null && textB !== null) return textA === textB;
  return bufA.equals(bufB);
}

// ---- 检查项 -----------------------------------------------------------------

function checkInstalledDir(installedDir) {
  if (isDirectory(installedDir)) {
    pass('installed-dir', installedDir);
    return;
  }
  fail('installed-dir', `不存在 ${installedDir}`);
}

function checkVersion(installedDir) {
  const repoPkgPath = path.join(repoPluginDir, 'package.json');
  const instPkgPath = path.join(installedDir, 'package.json');
  const repoVersion = readJsonVersion(repoPkgPath);
  const instVersion = readJsonVersion(instPkgPath);

  if (repoVersion === null) {
    fail('version', `仓库 package.json 缺失或无法解析: ${repoPkgPath}`);
    return;
  }
  if (instVersion === null) {
    fail('version', `installed package.json 缺失或无法解析: ${instPkgPath}`);
    return;
  }
  if (instVersion !== repoVersion) {
    fail('version', `installed ${instVersion} ≠ 仓库 ${repoVersion}`);
    return;
  }
  pass('version', `installed ${instVersion} = 仓库 ${repoVersion}`);
}

/**
 * 比较仓库插件目录与 installed 副本的文件集与内容（只读纯比较，不打印、不记账）。
 * 排除 node_modules（既有契约）与**仅仓库根**的 package-lock.json：后者只服务源码侧
 * `npm ci` 安装 devDependency，是 dev-only 工件——设计 §6.6 L293-295 写的是让离线测试
 * 与 CI 用 `npm ci` 装 devDependency 副本，devDependency 副本只供类型检查与独立测试，
 * `files` 保持运行时清单（docs/superpowers/specs/2026-12-13-dsh-0.3-plugin-compatibility-design.md）；
 * pnpm packlist 有意不把它放进运行包。它不是运行包缺失，也不该补进安装副本。不要泛化忽略
 * 其它 lockfile（如 pnpm-lock.yaml、子目录 package-lock.json）或其它路径。
 * @returns `{ relFiles, mismatches }`：relFiles 为过滤后相对 `/` 排序的文件列表；
 *   mismatches 文本沿用 `${rel}: installed 缺失` / `${rel}: 内容不同（… B）`。
 */
export function compareInstalledFiles(repoDir, installedDir) {
  const relFiles = listFiles(repoDir)
    .filter((rel) => rel !== 'package-lock.json')
    .sort((a, b) => a.localeCompare(b));
  const mismatches = [];
  for (const rel of relFiles) {
    const repoPath = path.join(repoDir, ...rel.split('/'));
    const instPath = path.join(installedDir, ...rel.split('/'));
    if (!isFile(instPath)) {
      mismatches.push(`${rel}: installed 缺失`);
      continue;
    }
    const repoBuf = fs.readFileSync(repoPath);
    const instBuf = fs.readFileSync(instPath);
    if (!contentsEqual(repoBuf, instBuf)) {
      // detail 保留原始字节数（诊断用）；判定只看归一后内容。
      mismatches.push(`${rel}: 内容不同（仓库 ${repoBuf.length} B / installed ${instBuf.length} B）`);
    }
  }
  return { relFiles, mismatches };
}

function checkFiles(installedDir) {
  if (!isDirectory(repoPluginDir)) {
    fail('files', `仓库插件目录不存在: ${repoPluginDir}`);
    return;
  }
  const { relFiles, mismatches } = compareInstalledFiles(repoPluginDir, installedDir);
  if (mismatches.length > 0) {
    for (const detail of mismatches) fail('files', detail);
    return;
  }
  pass('files', `${relFiles.length} 个文件与 installed 内容一致（文本按 UTF-8 归一后比较，忽略 CRLF/LF 差异）`);
}

// ---- 0.21.0 只读评审 preset / 委派工具 --------------------------------------
// 判定对象是**安装副本**的 cordis.patch.yml：两行 insert 由本插件 bundle patch
// 注入，profile 自己的 cordis.patch.yml 里未必出现（files 项已比对内容，本项
// 专门断言两行存在且关键字段正确——它们缺一，纪律文本引用的 subagent_readonly
// 就在宿主里不存在，评审会退回普通 subagent、工具面强制静默失效）。

// 返回 `- id: <id>` 所在 insert 项的行号（1 基）与块体；块到下一个缩进 <= 自身的
// `- id:` 行为止。行级解析，注释行与空行不参与边界判定。
export function findInsertBlock(lines, id) {
  for (let i = 0; i < lines.length; i += 1) {
    const head = lines[i].match(/^([ \t]*)-[ \t]*id:[ \t]*(\S+)[ \t]*(?:#.*)?$/);
    if (!head || head[2] !== id) continue;
    const indent = head[1].length;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const s = lines[j].trim();
      if (s === '' || s.startsWith('#')) continue;
      const next = lines[j].match(/^([ \t]*)-[ \t]*id:/);
      if (next && next[1].length <= indent) {
        end = j;
        break;
      }
    }
    return { line: i + 1, body: lines.slice(i + 1, end) };
  }
  return null;
}

export function findInsertField(body, key, value) {
  const pattern = new RegExp(`^[ \\t]*${key}:[ \\t]*${value}[ \\t]*$`);
  return body.some((line) => pattern.test(line));
}

function checkReadonlyTool(installedDir) {
  const ymlPath = path.join(installedDir, 'cordis.patch.yml');
  const lines = readYmlLines(ymlPath);
  if (lines === null) {
    fail('readonly-tool', `无法读取 ${ymlPath}`);
    return;
  }
  const { status, preset, tool, missing } = assessReadonlyTool(lines);
  if (status === 'missing') {
    const found = [
      preset === null ? '"- id: preset-dispatch-readonly"' : null,
      tool === null ? '"- id: tool-subagent-readonly"' : null,
    ].filter(Boolean);
    fail('readonly-tool', `未找到 ${found.join('、')}（${ymlPath}）`);
    return;
  }
  if (status === 'incomplete') {
    fail('readonly-tool', `"- id: tool-subagent-readonly"（L${tool.line}）字段不符：${missing.join('、')}`);
    return;
  }
  pass(
    'readonly-tool',
    `preset-dispatch-readonly（L${preset.line}）+ tool-subagent-readonly（L${tool.line}）五字段：provider: spawn / toolName: subagent_readonly / agentPreset: dispatch-readonly / modelSelection: true / modelDiscovery: false（无 agentOptions 钉路）`,
  );
}

// ---- 0.23.0 白名单模式提示（0.27.0 修正真相源） ------------------------------
// 0.3 起子代理默认路由的真相源是官方「子智能体」设置的 defaultModel；
// subagent-model-pin 0.6.0 删除了 tools/execute 注入与顶层 provider/model 的
// 运行语义，只保留 agent/created 对 defaultRoute() 的兜底。本项恒 PASS，把
// 「白名单只影响官方 subagent 工具」这件事变成可见，不再要求旧字段。

function checkWhitelistMode(ymlPath) {
  let lines;
  try {
    lines = fs.readFileSync(ymlPath, 'utf8').split(/\r?\n/);
  } catch {
    fail('whitelist-mode', `无法读取 ${ymlPath}`);
    return;
  }
  const row = findInsertBlock(lines, 'subagent-model-selection-settings');
  const enabled = row !== null && findInsertField(row.body, 'enabled', 'true');
  pass(
    'whitelist-mode',
    enabled
      ? `官方子智能体路由白名单已启用（L${row.line}）；默认路由仍以官方「子智能体」设置的 defaultModel 为准，model-pin 0.6.0 不再注入 tools/execute`
      : '未启用官方子智能体路由白名单；默认路由以官方「子智能体」设置 defaultModel 为准，model-pin 0.6.0 只在 agent/created 对 defaultRoute() 兜底（旧 provider/model 字段被忽略）',
  );
}

// ---- route-coverage（0.32.0：profile 覆盖是否绕开官方 defaultModel，WARN 级） ----
// 三类 dispatch 委派工具（exec / readonly / spike）的默认路由真相源统一是官方
// 「子智能体」设置的 defaultModel。bundle 已不带 agentOptions；若用户在 profile
// 用同 id 覆盖（config 整体替换、不深合并）重新写入 agentOptions、modelSelection:false
// 或顶层 model/effort/maxTokens 钉值，官方 defaultModel 就会被盖过——route-coverage
// 对此只 WARN 并给出修法，不 FAIL（显式保留钉路是合法回滚手段）。
// model-pin 顶层退役 provider/model 仍在时给退役迁移提示，不要求保留。

// 取块体内某个嵌套段（如 agentOptions:）的路由字段。
// 段从 `key:` 行之后开始，到第一个缩进 <= key 行缩进的非空非注释行为止。
// 键缺失返回 null（区别于「键在但值为空」——行级解析不区分 null 值）。
function extractRouteBlock(body, key) {
  for (let i = 0; i < body.length; i += 1) {
    const head = body[i].match(new RegExp(`^([ \\t]*)${key}:[ \\t]*(?:#.*)?$`))
    if (!head) continue
    const indent = head[1].length
    const route = {}
    for (let j = i + 1; j < body.length; j += 1) {
      const s = body[j].trim()
      if (s === '' || s.startsWith('#')) continue
      if (INDENT_OF(body[j]) <= indent) break
      const m = body[j].match(/^[ \t]*(provider|model|reasoningEffort):[ \t]*(\S+?)[ \t]*$/)
      if (m && route[m[1]] === undefined) route[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
    }
    return route
  }
  return null
}

// 取块体的「顶层」路由字段：同键多行时取缩进最小者（roles 等嵌套段里的同名键更深）。
function extractTopRoute(body) {
  const best = {}
  for (const line of body) {
    const m = line.match(/^([ \t]*)(provider|model|reasoningEffort):[ \t]*(\S+?)[ \t]*$/)
    if (!m) continue
    const indent = m[1].length
    if (best[m[2]] === undefined || indent < best[m[2]].indent) {
      best[m[2]] = { indent, value: m[3].replace(/^['"]|['"]$/g, '') }
    }
  }
  const route = {}
  for (const key of ['provider', 'model', 'reasoningEffort']) {
    if (best[key] !== undefined) route[key] = best[key].value
  }
  return route
}

const normEffort = (route) => route.reasoningEffort === undefined || route.reasoningEffort === '' ? undefined : route.reasoningEffort

const routeTextOf = (route) => route === null
  ? '缺失'
  : `${route.provider ?? '?'}/${route.model ?? '?'}${normEffort(route) === undefined ? '' : ` effort=${normEffort(route)}`}`

// 取 `- id:` 块体内 config: 下的直接键值（不含 name:/config: 包装层，也不含
// agentOptions: 里的嵌套键）。块体来自 findInsertBlock，首行非注释缩进即包装层缩进。
function directConfigEntries(body) {
  let toolTopIndent
  for (const line of body) {
    const s = line.trim()
    if (s === '' || s.startsWith('#')) continue
    toolTopIndent = INDENT_OF(line)
    break
  }
  if (toolTopIndent === undefined) return []
  let configIndent = null
  for (const line of body) {
    const s = line.trim()
    if (s === '' || s.startsWith('#')) continue
    const indent = INDENT_OF(line)
    if (indent <= toolTopIndent) continue
    if (configIndent === null || indent < configIndent) configIndent = indent
  }
  if (configIndent === null) return []
  const entries = []
  for (const line of body) {
    if (line.trim() === '' || line.trim().startsWith('#') || INDENT_OF(line) !== configIndent) continue
    const m = line.match(/^([ \t]*)([A-Za-z_][A-Za-z0-9_]*):(?:[ \t]+([^#]*?))?[ \t]*(?:#.*)?$/)
    if (!m) continue
    const value = (m[3] ?? '').trim().replace(/^['"]|['"]$/g, '')
    entries.push({ key: m[2], value })
  }
  return entries
}

// 单个工具行的 profile 覆盖检查：返回 { override, line, source, pinned, reasons, route }。
function toolOverrideStatus(profileLines, id) {
  const override = findInsertBlock(profileLines, id)
  if (override === null) {
    return { override: false, line: null, source: 'bundle 默认', pinned: false, reasons: [], route: null }
  }
  const entries = directConfigEntries(override.body)
  const has = (key) => entries.some((entry) => entry.key === key)
  const reasons = []
  if (has('agentOptions')) reasons.push('agentOptions 钉死创建路由（优先于官方 defaultModel）')
  for (const entry of entries) {
    if (entry.key === 'modelSelection' && entry.value === 'false') {
      reasons.push('modelSelection: false（宿主忽略官方 defaultModel）')
    }
  }
  for (const key of ['model', 'reasoningEffort', 'effort', 'maxTokens']) {
    if (has(key)) reasons.push(`config 顶层 ${key} 钉值`)
  }
  for (const entry of entries) {
    if (entry.key === 'provider' && entry.value !== '' && entry.value !== 'spawn') {
      reasons.push(`config 顶层 provider: ${entry.value}（应为 spawn）`)
    }
  }
  return {
    override: true,
    line: override.line,
    source: 'profile 覆盖',
    pinned: reasons.length > 0,
    reasons,
    route: extractRouteBlock(override.body, 'agentOptions'),
  }
}

// model-pin 顶层路由：profile 覆盖优先，缺省取 model-pin 安装副本（bundle）的
// cordis.patch.yml（安装副本是 profiles 目录外的另一份 bundle，不在本插件安装目录内）。
function effectiveModelPinRoute(profileLines, modelPinBundleLines) {
  const override = findInsertBlock(profileLines, 'subagent-model-pin')
  if (override !== null) {
    const route = extractTopRoute(override.body)
    if (route.provider !== undefined && route.model !== undefined) {
      return { route, source: 'profile 覆盖', line: override.line }
    }
  }
  if (modelPinBundleLines !== null) {
    const bundle = findInsertBlock(modelPinBundleLines, 'subagent-model-pin')
    if (bundle !== null) {
      const route = extractTopRoute(bundle.body)
      if (route.provider !== undefined && route.model !== undefined) {
        return { route, source: 'bundle 默认', line: bundle.line }
      }
    }
  }
  return null
}

/**
 * 检查 profile 覆盖是否让三类 dispatch 工具绕开官方「子智能体」defaultModel。
 * model-pin 顶层 provider/model 自 0.6.0 起被运行时忽略，只作为迁移提示。
 * 纯函数：输入 yml 行数组，返回判定；不读盘、不打印。
 * @param profileLines - profile 的 cordis.patch.yml 行
 * @param bundleLines - dispatch-protocol 安装副本的行（保留参数兼容调用签名；bundle 五字段由 readonly-tool / spike-tool / executor-bundle 各自核验）
 * @param modelPinBundleLines - subagent-model-pin 安装副本的行（可为 null）
 * @returns `{ level, status, routes, tools }`：status ∈ official-default |
 *   override-pin | model-pin-retired；level ∈ pass | warn；routes 含 readonly /
 *   spike / exec（`{ override, line, source, pinned, reasons, route }`）与
 *   modelPin（`{ route, source, line } | null`）；tools 为被 profile 钉路的工具键列表。
 */
export function assessRouteCoverage(profileLines, bundleLines, modelPinBundleLines) {
  void bundleLines
  const routes = {
    readonly: toolOverrideStatus(profileLines, 'tool-subagent-readonly'),
    spike: toolOverrideStatus(profileLines, 'tool-subagent-spike'),
    exec: toolOverrideStatus(profileLines, 'tool-subagent-exec'),
    modelPin: effectiveModelPinRoute(profileLines, modelPinBundleLines),
  }
  const pinnedTools = ['readonly', 'spike', 'exec'].filter(key => routes[key].pinned)
  if (pinnedTools.length > 0) {
    return { level: 'warn', status: 'override-pin', routes, tools: pinnedTools }
  }
  if (routes.modelPin !== null) {
    return { level: 'warn', status: 'model-pin-retired', routes, tools: [] }
  }
  return { level: 'pass', status: 'official-default', routes, tools: [] }
}

/**
 * 0.25.0 roles 退役迁移判定（spec §4.1）。纯函数：只读行数组，不读盘、不打印。
 * 失效方向不对称：角色路由失效安全（少一次覆盖），角色沙箱失效是**放宽约束**
 * （spike 不再收窄）——所以含 sandbox 字段的角色必须是 FAIL 级。
 * @returns `{ level, status, roles }`：status ∈ no-model-pin | no-roles |
 *   routing-only | sandbox | mixed；roles 元素 `{ match, line, sandbox }`（line 为文件行号）。
 */
export function assessRolesMigration(profileLines) {
  const modelPin = findInsertBlock(profileLines, 'subagent-model-pin')
  if (modelPin === null) return { level: 'pass', status: 'no-model-pin', roles: [] }
  const segment = findRolesSegment(modelPin.body)
  if (segment === null) return { level: 'pass', status: 'no-roles', roles: [] }
  const roles = splitMatchBlocks(modelPin.body, segment).map((block) => ({
    match: block.match,
    line: modelPin.line + block.line,
    sandbox: hasSandboxField(block.body),
  }))
  if (roles.length === 0) return { level: 'pass', status: 'no-roles', roles: [] }
  const sandboxed = roles.filter((role) => role.sandbox)
  if (sandboxed.length === 0) return { level: 'warn', status: 'routing-only', roles }
  return { level: 'fail', status: sandboxed.length === roles.length ? 'sandbox' : 'mixed', roles }
}

/** `sandbox:` 字段是否真的生效（注释掉的键不算）。 */
function hasSandboxField(body) {
  return body.some((line) => {
    const s = line.trim()
    if (s === '' || s.startsWith('#')) return false
    return /^\s*sandbox:\s*\S/.test(line.replace(/\s#.*$/, ''))
  })
}

/** 取块体内某个键的嵌套段（0 基行号范围 + key 行号，相对入参数组）。 */
function findKeySegment(body, key) {
  for (let i = 0; i < body.length; i += 1) {
    if (!new RegExp(`^\\s*${key}:\\s*(?:#.*)?$`).test(body[i])) continue
    const indent = INDENT_OF(body[i])
    let end = body.length
    for (let j = i + 1; j < body.length; j += 1) {
      const s = body[j].trim()
      if (s === '' || s.startsWith('#')) continue
      if (INDENT_OF(body[j]) <= indent) {
        end = j
        break
      }
    }
    return { start: i + 1, end, keyLine: i }
  }
  return null
}

/** 读嵌套段内的 `presets:` 列表；inline `[a, b]` 与块状 `- a` 两种写法都认。 */
function parsePresets(body, segment) {
  for (let i = segment.start; i < segment.end; i += 1) {
    const line = body[i].replace(/\s#.*$/, '')
    const inline = line.match(/^\s*presets:\s*\[(.*?)\]\s*$/)
    if (inline) {
      return inline[1].split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
    }
    if (!/^\s*presets:\s*$/.test(line)) continue
    const indent = INDENT_OF(body[i])
    const presets = []
    for (let j = i + 1; j < segment.end; j += 1) {
      const s = body[j].trim()
      if (s === '' || s.startsWith('#')) continue
      if (INDENT_OF(body[j]) <= indent) break
      const item = body[j].match(/^\s*-\s*(\S+)\s*$/)
      if (item) presets.push(item[1].replace(/^['"]|['"]$/g, ''))
    }
    return presets
  }
  return null
}

/**
 * 0.25.0 `readonlySandbox.presets` 覆盖判定（spec §5.3/§6.3）。纯函数。
 * 无覆盖 → 默认含 dispatch-spike；覆盖了且不含 → spike 子代理不收窄（fail-open）。
 * @returns `{ level, status, presets, line }`：status ∈ no-override |
 *   no-readonly-sandbox | no-presets | ok | missing-spike。
 */
export function assessPresetsOverride(profileLines) {
  const override = findInsertBlock(profileLines, 'dispatch-protocol')
  if (override === null) return { level: 'pass', status: 'no-override', presets: null, line: null }
  const segment = findKeySegment(override.body, 'readonlySandbox')
  if (segment === null) return { level: 'pass', status: 'no-readonly-sandbox', presets: null, line: null }
  const line = override.line + segment.keyLine
  const presets = parsePresets(override.body, segment)
  if (presets === null) return { level: 'pass', status: 'no-presets', presets: null, line }
  return presets.includes('dispatch-spike')
    ? { level: 'pass', status: 'ok', presets, line }
    : { level: 'warn', status: 'missing-spike', presets, line }
}

/**
 * 三类 dispatch 委派工具共用的「官方模型可选五字段、无钉路」工具实例核验。
 * 与 assessExecutorBundle 的工具段逐字同源（roleLabel 决定文案中的角色名）。
 */
function fiveFieldToolMissing(tool, { toolId, toolName, agentPreset, roleLabel }) {
  const missing = []
  for (const [key, value] of [
    ['provider', 'spawn'],
    ['toolName', toolName],
    ['agentPreset', agentPreset],
    ['modelSelection', 'true'],
    ['modelDiscovery', 'false'],
  ]) {
    if (!findInsertField(tool.body, key, value)) missing.push(`tool 缺字段 ${key}: ${value}`)
  }
  if (!bodyNameIs(tool.body, '@deepseek-ai/dsh-tool-subagent')) {
    missing.push(`${toolId} 缺 name: '@deepseek-ai/dsh-tool-subagent'`)
  }
  const toolWrapperKeys = new Set(['name', 'config'])
  const toolAllowedKeys = new Set(['provider', 'toolName', 'agentPreset', 'modelSelection', 'modelDiscovery'])
  const toolForbiddenKeys = new Set(['agentOptions', 'allowedAgentPresets', 'model', 'reasoningEffort', 'effort', 'maxTokens'])
  let toolTopIndent
  for (const line of tool.body) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const indentMatch = line.match(/^([ \t]*)/)
    toolTopIndent = indentMatch[1].length
    break
  }
  const toolWrapperCounts = new Map([['name', 0], ['config', 0]])
  for (const line of tool.body) {
    const wrapper = line.match(/^([ \t]*)(name|config):(?=[ \t]|$)/)
    if (wrapper === null || wrapper[1].length !== toolTopIndent) continue
    toolWrapperCounts.set(wrapper[2], toolWrapperCounts.get(wrapper[2]) + 1)
  }
  for (const key of ['name', 'config']) {
    const count = toolWrapperCounts.get(key)
    if (count > 1) missing.push(`工具顶层 ${key} 重复（只允许一次）`)
  }
  if (toolWrapperCounts.get('config') === 0) {
    missing.push(`${toolId} 缺顶层 config 块`)
  }
  const toolKeyCounts = new Map()
  const reportedKeys = new Set()
  for (const line of tool.body) {
    const match = line.match(/^[ \t]*([A-Za-z_][A-Za-z0-9_]*):(?=[ \t]|$)/)
    if (!match) continue
    const key = match[1]
    if (toolWrapperKeys.has(key)) continue
    toolKeyCounts.set(key, (toolKeyCounts.get(key) ?? 0) + 1)
    if (toolForbiddenKeys.has(key)) {
      if (!reportedKeys.has(key)) {
        reportedKeys.add(key)
        missing.push(`禁止字段 ${key}（${roleLabel} 工具不得钉路由/preset/effort/token）`)
      }
    } else if (!toolAllowedKeys.has(key) && !reportedKeys.has(key)) {
      reportedKeys.add(key)
      missing.push(`禁止字段 ${key}（${roleLabel} 工具 config 只允许五字段）`)
    }
  }
  for (const key of toolAllowedKeys) {
    if ((toolKeyCounts.get(key) ?? 0) > 1 && !reportedKeys.has(key)) {
      reportedKeys.add(key)
      missing.push(`字段 ${key} 重复（不得额外钉路）`)
    }
  }
  return missing
}

function assessModelSelectiveTool(lines, { presetId, toolId, toolName, agentPreset, roleLabel }) {
  const preset = findInsertBlock(lines, presetId)
  const tool = findInsertBlock(lines, toolId)
  if (preset === null || tool === null) return { level: 'fail', status: 'missing', preset, tool, missing: [] }
  const missing = fiveFieldToolMissing(tool, { toolId, toolName, agentPreset, roleLabel })
  for (const id of [presetId, toolId]) {
    if (countInsertRows(lines, id) > 1) missing.push(`重复 insert 行 ${id}`)
  }
  return missing.length === 0
    ? { level: 'pass', status: 'ok', preset, tool, missing }
    : { level: 'fail', status: 'incomplete', preset, tool, missing }
}

/**
 * 0.25.0 引入、0.32.0 改为官方 defaultModel 五字段形态的 spike 结构锚点。
 * 纯函数：只读 cordis.patch.yml 行数组。
 * @returns `{ level, status, preset, tool, missing }`：status ∈
 *   missing（块缺失） | incomplete（字段缺失或含钉路字段） | ok。
 */
export function assessSpikeTool(lines) {
  return assessModelSelectiveTool(lines, {
    presetId: 'preset-dispatch-spike',
    toolId: 'tool-subagent-spike',
    toolName: 'subagent_spike',
    agentPreset: 'dispatch-spike',
    roleLabel: 'spike',
  })
}

/**
 * 0.32.0 readonly 五字段核验（与 spike / executor 同一官方模型选择形态）。
 * 纯函数：只读 cordis.patch.yml 行数组。
 * @returns `{ level, status, preset, tool, missing }`：status 口径同 assessSpikeTool。
 */
export function assessReadonlyTool(lines) {
  return assessModelSelectiveTool(lines, {
    presetId: 'preset-dispatch-readonly',
    toolId: 'tool-subagent-readonly',
    toolName: 'subagent_readonly',
    agentPreset: 'dispatch-readonly',
    roleLabel: 'readonly',
  })
}

// ---- 0.30.0 executor preset / tool（阶段 B2 冻结核验接口） -------------------
// 行级计数复用 findInsertBlock 的同类 insert 行语法，不引入第二份 YAML parser。
function countInsertRows(lines, id) {
  let count = 0
  for (const line of lines) {
    const head = line.match(/^([ \t]*)-[ \t]*id:[ \t]*(\S+)[ \t]*(?:#.*)?$/)
    if (head && head[2] === id) count += 1
  }
  return count
}

function hasTrimmedLine(body, expected) {
  return body.some((line) => line.trim() === expected)
}

function bodyNameIs(body, expected) {
  return body.some((line) => {
    const match = line.match(/^[ \t]*name:[ \t]*(.+?)[ \t]*$/)
    return match !== null && match[1].replace(/^['"]|['"]$/g, '') === expected
  })
}

/** Collect only direct `plugins:` entry ids; deeper nested entries are ignored. */
function directPresetPluginIds(body) {
  let foundPlugins = false
  let pluginsIndent
  let directIndent
  const ids = []
  for (const line of body) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (!foundPlugins) {
      const pluginsLine = line.match(/^([ \t]*)plugins:[ \t]*(?:#.*)?$/)
      if (pluginsLine !== null) {
        foundPlugins = true
        pluginsIndent = pluginsLine[1].length
      }
      continue
    }
    const entry = line.match(/^([ \t]*)-[ \t]*id:[ \t]*(\S+)[ \t]*(?:#.*)?$/)
    if (entry !== null) {
      const indent = entry[1].length
      if (indent <= pluginsIndent) break
      if (directIndent === undefined) directIndent = indent
      if (indent === directIndent) ids.push(entry[2])
      continue
    }
    const indentMatch = line.match(/^([ \t]*)/)
    if (indentMatch !== null && indentMatch[1].length <= pluginsIndent) break
  }
  return { foundPlugins, ids }
}

/** Read a native-root `config.allow` list (inline flow or block sequence). */
function nativeAllowList(body) {
  for (let i = 0; i < body.length; i += 1) {
    const line = body[i]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const inline = line.match(/^([ \t]*)allow:[ \t]*\[(.*?)\][ \t]*(?:#.*)?$/)
    if (inline !== null) {
      const inner = inline[2].trim()
      if (inner === '') return []
      return inner.split(',').map(item => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
    }
    const block = line.match(/^([ \t]*)allow:[ \t]*(?:#.*)?$/)
    if (block === null) continue
    const allowIndent = block[1].length
    const values = []
    for (let j = i + 1; j < body.length; j += 1) {
      const next = body[j]
      const nextTrimmed = next.trim()
      if (nextTrimmed === '' || nextTrimmed.startsWith('#')) continue
      const indentMatch = next.match(/^([ \t]*)/)
      if (indentMatch[1].length <= allowIndent) break
      const item = next.match(/^([ \t]*)-[ \t]*(\S+)[ \t]*(?:#.*)?$/)
      if (item !== null) values.push(item[2].replace(/^['"]|['"]$/g, ''))
    }
    return values
  }
  return null
}

function sameAllowList(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length
    && actual.every((value, index) => value === expected[index])
}

const EXECUTOR_PRESET_PLUGINS = [
  ['tool-registry-native', '@deepseek-ai/dsh-tool-registry-native'],
  ['persona', '@deepseek-ai/dsh-persona'],
  ['agent-instructions', '@deepseek-ai/dsh-agent-instructions'],
  ['tool-fs', '@deepseek-ai/dsh-tool-fs'],
  ['tool-fs-search', '@deepseek-ai/dsh-tool-fs-search'],
  ['tool-bash', '@deepseek-ai/dsh-tool-bash'],
  ['tool-pwsh', '@deepseek-ai/dsh-tool-pwsh'],
  ['tool-jobs', '@deepseek-ai/dsh-tool-jobs'],
  ['skill-filesystem', '@deepseek-ai/dsh-skill-filesystem'],
  ['tool-skill', '@deepseek-ai/dsh-tool-skill'],
  ['tool-subagent-control', '@deepseek-ai/dsh-tool-subagent-control'],
  ['compaction', 'cordis:group'],
]

const OFFICIAL_SKILL_DIRS_LINE = "- !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')"

/**
 * 0.30.0 executor bundle 核验：preset-dispatch-executor 与 tool-subagent-exec 的
 * 唯一 insert、工具五字段、无 agentOptions/allowedAgentPresets/钉路，以及 preset
 * 必需 stock 组合、官方条件 shell、persona 停报约定与 compaction/pruner 配置。
 * 纯函数：只读 cordis.patch.yml 行数组，不读盘、不跑 CLI。
 * @param lines - cordis.patch.yml 按行拆分的数组。
 * @returns `{ level, status, preset, tool, missing, duplicates }`：level 为
 *   pass | fail；status 为 ok | missing | duplicate | incomplete；preset/tool 沿用
 *   findInsertBlock 的 `{ line, body } | null`；missing 为缺字段/禁用字段/组合偏差
 *   的可读字符串；duplicates 为重复的 insert 行 id。
 */
export function assessExecutorBundle(lines) {
  const preset = findInsertBlock(lines, 'preset-dispatch-executor')
  const tool = findInsertBlock(lines, 'tool-subagent-exec')
  const duplicates = ['preset-dispatch-executor', 'tool-subagent-exec']
    .filter(id => countInsertRows(lines, id) > 1)
  if (duplicates.length > 0) {
    return { level: 'fail', status: 'duplicate', preset, tool, missing: [], duplicates }
  }
  if (preset === null || tool === null) {
    return { level: 'fail', status: 'missing', preset, tool, missing: [], duplicates }
  }
  // Tool instance: exactly the five frozen fields, no route/preset/effort/token pin.
  const missing = fiveFieldToolMissing(tool, {
    toolId: 'tool-subagent-exec',
    toolName: 'subagent_exec',
    agentPreset: 'dispatch-executor',
    roleLabel: 'executor',
  })

  // Preset declaration and stock plugin composition.
  if (!bodyNameIs(preset.body, '@deepseek-ai/dsh-agent-preset')) {
    missing.push("preset 缺字段 name: '@deepseek-ai/dsh-agent-preset'")
  }
  if (!findInsertField(preset.body, 'id', 'dispatch-executor')) {
    missing.push('preset 缺字段 id: dispatch-executor')
  }
  if (!findInsertField(preset.body, 'order', '92')) {
    missing.push('preset 缺字段 order: 92')
  }
  const { foundPlugins, ids: directIds } = directPresetPluginIds(preset.body)
  if (!foundPlugins) missing.push('preset 缺 plugins: 配置块')
  const directCounts = new Map()
  for (const id of directIds) directCounts.set(id, (directCounts.get(id) ?? 0) + 1)
  const allowedPresetIds = new Set(EXECUTOR_PRESET_PLUGINS.map(([id]) => id))
  for (const [id, count] of directCounts) {
    if (!allowedPresetIds.has(id)) {
      missing.push(`preset plugins 含非允许直接插件 ${id}`)
    }
    if (count > 1) {
      missing.push(`preset plugins 直接插件重复 ${id}`)
    }
  }
  const entries = new Map()
  for (const [id, name] of EXECUTOR_PRESET_PLUGINS) {
    if (!directCounts.has(id)) {
      missing.push(`preset 缺必需插件 ${id}（${name}）`)
      continue
    }
    const entry = findInsertBlock(preset.body, id)
    if (entry === null) {
      missing.push(`preset 缺必需插件 ${id}（${name}）`)
      continue
    }
    entries.set(id, entry)
    if (!bodyNameIs(entry.body, name)) {
      missing.push(`preset 插件 ${id} 缺 name: ${name}`)
    }
  }
  const executorNative = entries.get('tool-registry-native')
  if (executorNative !== undefined) {
    const allow = nativeAllowList(executorNative.body)
    if (allow === null) {
      missing.push('tool-registry-native 缺 config.allow')
    } else if (!sameAllowList(allow, EXECUTOR_NATIVE_ALLOW)) {
      missing.push(
        `tool-registry-native allow 必须精确为 ${EXECUTOR_NATIVE_ALLOW.join(', ')}（实际 ${allow.join(', ')}）`,
      )
    }
  }

  const persona = entries.get('persona')
  if (persona !== undefined) {
    const personaText = persona.body.join('\n')
    if (!personaText.includes('NEEDS_CONTEXT')) {
      missing.push('persona 缺 NEEDS_CONTEXT 停报约定')
    }
    if (!personaText.includes('send_message')) {
      missing.push('persona 缺 send_message 上报约定')
    }
    // 0.33.0：executor 的最终回执预算与完整报告落盘路径是 persona 的行为契约。
    if (!personaText.includes('回执 ≤2KB')) {
      missing.push('persona 缺回执预算 ≤2KB')
    }
    if (!personaText.includes('dispatch/reports/')) {
      missing.push('persona 缺报告落盘路径 dispatch/reports/')
    }
  }
  const instructions = entries.get('agent-instructions')
  if (instructions !== undefined && !findInsertField(instructions.body, 'maxBytes', '65536')) {
    missing.push('agent-instructions 缺 maxBytes: 65536')
  }
  const fsEntry = entries.get('tool-fs')
  if (fsEntry !== undefined) {
    for (const key of ['read', 'readImage', 'write', 'edit', 'applyPatch']) {
      if (!findInsertField(fsEntry.body, key, 'true')) {
        missing.push(`tool-fs 缺 ${key}: true`)
      }
    }
  }
  const searchEntry = entries.get('tool-fs-search')
  if (searchEntry !== undefined
    && !findInsertField(searchEntry.body, 'sampleOverCapGlobResults', 'false')) {
    missing.push('tool-fs-search 缺 sampleOverCapGlobResults: false')
  }
  const bashEntry = entries.get('tool-bash')
  if (bashEntry !== undefined
    && !hasTrimmedLine(bashEntry.body, "disabled: !!js process.platform === 'win32'")) {
    missing.push("tool-bash 缺平台条件 disabled: !!js process.platform === 'win32'")
  }
  const pwshEntry = entries.get('tool-pwsh')
  if (pwshEntry !== undefined
    && !hasTrimmedLine(pwshEntry.body, "disabled: !!js process.platform !== 'win32'")) {
    missing.push("tool-pwsh 缺平台条件 disabled: !!js process.platform !== 'win32'")
  }
  const skillsEntry = entries.get('skill-filesystem')
  if (skillsEntry !== undefined && !hasTrimmedLine(skillsEntry.body, OFFICIAL_SKILL_DIRS_LINE)) {
    missing.push('skill-filesystem 缺官方 customSkillDirs 表达式（逐字保留 baseUrl 语义）')
  }
  const controlEntry = entries.get('tool-subagent-control')
  if (controlEntry !== undefined && !findInsertField(controlEntry.body, 'interrupt', 'false')) {
    missing.push('tool-subagent-control 缺 interrupt: false')
  }
  const compaction = entries.get('compaction')
  if (compaction !== undefined) {
    if (!findInsertField(compaction.body, 'group', 'true')) {
      missing.push('compaction 缺 group: true')
    }
    if (!findInsertField(compaction.body, 'compaction', 'true')) {
      missing.push('compaction 缺 isolate compaction: true')
    }
    if (!findInsertField(compaction.body, 'toolResultPruner', 'true')) {
      missing.push('compaction 缺 isolate toolResultPruner: true')
    }
    const basic = findInsertBlock(compaction.body, 'compaction-basic')
    if (basic === null) {
      missing.push('compaction 缺插件 compaction-basic')
    } else if (!bodyNameIs(basic.body, '@deepseek-ai/dsh-compaction-basic')) {
      missing.push('compaction-basic 缺 name: @deepseek-ai/dsh-compaction-basic')
    }
    const pruner = findInsertBlock(compaction.body, 'tool-result-pruner')
    if (pruner === null) {
      missing.push('compaction 缺插件 tool-result-pruner')
    } else {
      if (!bodyNameIs(pruner.body, '@deepseek-ai/dsh-compaction-tool-result-pruner')) {
        missing.push('tool-result-pruner 缺 name: @deepseek-ai/dsh-compaction-tool-result-pruner')
      }
      for (const [key, value] of [
        ['thresholdChars', '8192'],
        ['headChars', '4096'],
        ['tailChars', '1024'],
      ]) {
        if (!findInsertField(pruner.body, key, value)) {
          missing.push(`tool-result-pruner 缺 ${key}: ${value}`)
        }
      }
    }
  }

  return missing.length === 0
    ? { level: 'pass', status: 'ok', preset, tool, missing, duplicates }
    : { level: 'fail', status: 'incomplete', preset, tool, missing, duplicates }
}

/**
 * 0.30.0 readonly / spike preset 的官方 native allow 根核验。
 * 纯函数：只读 cordis.patch.yml 行数组。
 * @param lines - cordis.patch.yml 按行拆分的数组。
 * @returns `{ level, status, missing }`：status 为 ok | missing | incomplete；
 *   missing 为 native root 缺失/重复、name 或精确 allow 偏差的可读字符串。
 */
export function assessReadonlySpikeRoots(lines) {
  const targets = [
    ['preset-dispatch-readonly', 'dispatch-readonly', READONLY_NATIVE_ALLOW],
    ['preset-dispatch-spike', 'dispatch-spike', SPIKE_NATIVE_ALLOW],
  ]
  const presets = targets.map(([presetId]) => findInsertBlock(lines, presetId))
  if (presets.some(preset => preset === null)) {
    return { level: 'fail', status: 'missing', missing: [] }
  }
  const missing = []
  for (let index = 0; index < targets.length; index += 1) {
    const [presetId, presetName, expectedAllow] = targets[index]
    const preset = presets[index]
    const { ids: directIds } = directPresetPluginIds(preset.body)
    const nativeCount = directIds.filter(id => id === 'tool-registry-native').length
    if (nativeCount === 0) {
      missing.push(`${presetName} preset 直接层缺 tool-registry-native`)
      continue
    }
    if (nativeCount > 1) {
      missing.push(`${presetName} preset 直接层 tool-registry-native 重复（只允许一次）`)
    }
    const root = findInsertBlock(preset.body, 'tool-registry-native')
    if (root === null) {
      missing.push(`${presetName} preset 直接层缺 tool-registry-native`)
      continue
    }
    if (!bodyNameIs(root.body, '@deepseek-ai/dsh-tool-registry-native')) {
      missing.push(`${presetName} tool-registry-native 缺 name: @deepseek-ai/dsh-tool-registry-native`)
    }
    const allow = nativeAllowList(root.body)
    if (allow === null) {
      missing.push(`${presetName} tool-registry-native 缺 config.allow`)
    } else if (!sameAllowList(allow, expectedAllow)) {
      missing.push(
        `${presetName} tool-registry-native allow 必须精确为 ${expectedAllow.join(', ')}（实际 ${allow.join(', ')}）`,
      )
    }
  }
  return missing.length === 0
    ? { level: 'pass', status: 'ok', missing }
    : { level: 'fail', status: 'incomplete', missing }
}

/** 逐条读 yml 行；不可读返回 null（0.25.0 新增项共用）。 */
function readYmlLines(ymlPath) {
  try {
    return fs.readFileSync(ymlPath, 'utf8').split(/\r?\n/)
  } catch {
    return null
  }
}

/** route-coverage：profile 覆盖是否用 agentOptions / modelSelection:false 绕开官方 defaultModel（只 WARN）。 */
function checkRouteCoverage(installedDir, ymlPath) {
  const profileLines = readYmlLines(ymlPath)
  if (profileLines === null) {
    fail('route-coverage', `无法读取 ${ymlPath}`);
    return;
  }
  const bundleLines = readYmlLines(path.join(installedDir, 'cordis.patch.yml'));
  // model-pin 是同一 profile 的另一份安装副本（profiles 目录之外的独立 bundle），
  // 不在本插件安装目录内：取 node_modules/subagent-model-pin/cordis.patch.yml。
  const modelPinBundleLines = readYmlLines(path.join(installedDir, '..', 'subagent-model-pin', 'cordis.patch.yml'));
  const { status, routes } = assessRouteCoverage(profileLines, bundleLines, modelPinBundleLines);
  const detailOf = (name, entry) => {
    if (!entry.override) return `${name}=bundle 默认五字段`;
    const suffix = entry.pinned
      ? `绕开统一默认：${entry.reasons.join('、')}${entry.route !== null ? `（${routeTextOf(entry.route)}）` : ''}`
      : '未钉路';
    return `${name}=profile 覆盖 L${entry.line}（${suffix}）`;
  };
  const modelPinText = routes.modelPin === null
    ? 'model-pin=无退役顶层路由'
    : `model-pin 退役顶层 ${routes.modelPin.route.provider}/${routes.modelPin.route.model}（${routes.modelPin.source}，L${routes.modelPin.line}）`;
  const detail = [
    detailOf('readonly', routes.readonly),
    detailOf('spike', routes.spike),
    detailOf('exec', routes.exec),
    modelPinText,
  ].join('；');
  if (status === 'override-pin') {
    warn('route-coverage', `profile 覆盖用 agentOptions 或 modelSelection:false 盖过了官方 defaultModel（config 整体替换，bundle 五字段默认不生效）。要统一跟随官方设置：删除对应工具在 profile 的整段覆盖，或删掉 agentOptions 并设 modelSelection: true；若这是刻意保留的回滚钉路，可忽略本 WARN：${detail}`);
    return;
  }
  if (status === 'model-pin-retired') {
    warn('route-coverage', `model-pin 顶层 provider/model 自 0.6.0 起被运行时忽略；子代理默认路由的真相源是官方「子智能体」设置的 defaultModel（旧字段可删，不删也不生效）：${detail}`);
    return;
  }
  pass('route-coverage', `三类 dispatch 工具（exec/readonly/spike）默认模型统一由官方「子智能体」defaultModel 决定，无 profile 钉路覆盖：${detail}`);
}

/** roles-migration：roles 表已退役；带 sandbox 的角色必须 FAIL（失效方向是放宽约束）。 */
function checkRolesMigration(ymlPath) {
  const lines = readYmlLines(ymlPath)
  if (lines === null) {
    fail('roles-migration', `无法读取 ${ymlPath}`);
    return;
  }
  const { status, roles } = assessRolesMigration(lines);
  if (status === 'no-model-pin') {
    pass('roles-migration', 'profile 未覆盖 subagent-model-pin：无 roles 迁移面');
    return;
  }
  if (status === 'no-roles') {
    pass('roles-migration', 'model-pin 未配置 roles 表：无迁移面');
    return;
  }
  const locate = (list) => list.map((role) => `"- match: ${role.match}"（L${role.line}）`).join('、');
  const sandboxed = roles.filter((role) => role.sandbox);
  if (sandboxed.length > 0) {
    fail('roles-migration', `model-pin 0.5.0 起 roles 表运行时忽略，角色沙箱的失效方向是放宽约束（spike 不再收窄）：${locate(sandboxed)} 含 sandbox 字段。修法：删除 roles 表；spike 沙箱由 dispatch-protocol readonlySandbox 按 preset 收窄，子代理默认路由由官方「子智能体」defaultModel 统一决定`);
  }
  const routingOnly = roles.filter((role) => !role.sandbox);
  if (routingOnly.length > 0) {
    warn('roles-migration', `model-pin 0.5.0 起 roles 表运行时忽略，以下角色的 provider/model 不再生效（子代理默认路由统一看官方「子智能体」defaultModel）：${locate(routingOnly)}。修法：删除 roles 表，默认模型改到官方设置页「子智能体」里配置`);
  }
}

/** spike-tool：bundle 的 preset-dispatch-spike + tool-subagent-spike 结构锚点。 */
function checkSpikeTool(installedDir) {
  const ymlPath = path.join(installedDir, 'cordis.patch.yml');
  const lines = readYmlLines(ymlPath);
  if (lines === null) {
    fail('spike-tool', `无法读取 ${ymlPath}`);
    return;
  }
  const { status, preset, tool, missing } = assessSpikeTool(lines);
  if (status === 'missing') {
    const found = [
      preset === null ? '"- id: preset-dispatch-spike"' : null,
      tool === null ? '"- id: tool-subagent-spike"' : null,
    ].filter(Boolean);
    fail('spike-tool', `未找到 ${found.join('、')}（${ymlPath}）`);
    return;
  }
  if (status === 'incomplete') {
    fail('spike-tool', `"- id: tool-subagent-spike"（L${tool.line}）字段不符：${missing.join('、')}`);
    return;
  }
  pass(
    'spike-tool',
    `preset-dispatch-spike（L${preset.line}）+ tool-subagent-spike（L${tool.line}）五字段：provider: spawn / toolName: subagent_spike / agentPreset: dispatch-spike / modelSelection: true / modelDiscovery: false（无 agentOptions 钉路）`,
  );
}

/** readonly-spike-roots：readonly / spike preset 的官方 native allow 根核验。 */
export function checkReadonlySpikeRoots(installedDir) {
  const ymlPath = path.join(installedDir, 'cordis.patch.yml');
  const lines = readYmlLines(ymlPath);
  if (lines === null) {
    fail('readonly-spike-roots', `无法读取 ${ymlPath}`);
    return;
  }
  const { level, status, missing } = assessReadonlySpikeRoots(lines);
  if (status === 'missing') {
    fail('readonly-spike-roots', `未找到 "- id: preset-dispatch-readonly" 或 "- id: preset-dispatch-spike"（${ymlPath}）`);
    return;
  }
  if (status === 'incomplete' || level === 'fail') {
    fail('readonly-spike-roots', `readonly / spike native root 漂移：${missing.join('；')}（${ymlPath}）`);
    return;
  }
  pass(
    'readonly-spike-roots',
    'preset-dispatch-readonly / preset-dispatch-spike 直接层唯一 tool-registry-native，name 与精确 native allow 匹配',
  );
}

/** executor-bundle：唯一 insert、五字段无钉路与 stock 组合/条件 shell/persona/compaction 核验。 */
export function checkExecutorBundle(installedDir) {
  const ymlPath = path.join(installedDir, 'cordis.patch.yml');
  const lines = readYmlLines(ymlPath);
  if (lines === null) {
    fail('executor-bundle', `无法读取 ${ymlPath}`);
    return;
  }
  const { level, status, preset, tool, missing, duplicates } = assessExecutorBundle(lines);
  if (status === 'missing') {
    const found = [
      preset === null ? '"- id: preset-dispatch-executor"' : null,
      tool === null ? '"- id: tool-subagent-exec"' : null,
    ].filter(Boolean);
    fail('executor-bundle', `未找到 ${found.join('、')}（${ymlPath}）`);
    return;
  }
  if (status === 'duplicate') {
    fail('executor-bundle', `重复的 insert 行 id：${duplicates.join('、')}（${ymlPath}）`);
    return;
  }
  if (status === 'incomplete' || level === 'fail') {
    fail(
      'executor-bundle',
      `preset-dispatch-executor（L${preset.line}）+ tool-subagent-exec（L${tool.line}）漂移：${missing.join('；')}（${ymlPath}）`,
    );
    return;
  }
  pass(
    'executor-bundle',
    `preset-dispatch-executor（L${preset.line}）+ tool-subagent-exec（L${tool.line}）唯一 insert：五字段无钉路、stock 组合、官方条件 shell、persona 停报与 compaction/pruner 配置完整`,
  );
}

/** presets-override：profile 覆盖了 presets 却漏了 dispatch-spike → spike 不收窄，WARN。 */
function checkPresetsOverride(ymlPath) {
  const lines = readYmlLines(ymlPath);
  if (lines === null) {
    fail('presets-override', `无法读取 ${ymlPath}`);
    return;
  }
  const { status, presets, line } = assessPresetsOverride(lines);
  if (status === 'no-override') {
    pass('presets-override', 'profile 未覆盖 dispatch-protocol：readonlySandbox 用默认 presets（含 dispatch-spike）');
    return;
  }
  if (status === 'no-readonly-sandbox' || status === 'no-presets') {
    pass('presets-override', 'profile 覆盖了 dispatch-protocol 但未覆盖 readonlySandbox.presets：默认含 dispatch-spike，spike 仍收窄');
    return;
  }
  if (status === 'ok') {
    pass('presets-override', `readonlySandbox.presets（L${line}）含 dispatch-spike：${presets.join(', ')}`);
    return;
  }
  warn('presets-override', `readonlySandbox.presets（L${line}）= ${presets.join(', ')} 不含 dispatch-spike：spike 子代理不收窄（fail-open，继承父沙箱）。修法：把 dispatch-spike 加进 presets，或删除该覆盖用默认值`);
}

// ---- 主流程 -----------------------------------------------------------------

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log('用法: node plugins/dispatch-protocol/scripts/verify-install.mjs [--profile <name>]');
    return 0;
  }
  if (parsed.error) {
    console.error(`verify-install: ${parsed.error}（用法: --profile <name>，默认 desktop）`);
    return 1;
  }

  const profile = parsed.profile;
  const profileDir = path.join(os.homedir(), '.dsh', 'profiles', profile);
  const installedDir = path.join(profileDir, 'node_modules', 'dispatch-protocol');
  const ymlPath = path.join(profileDir, 'cordis.patch.yml');

  checkInstalledDir(installedDir);
  checkVersion(installedDir);
  checkFiles(installedDir);
  checkReadonlyTool(installedDir);
  checkSpikeTool(installedDir);
  checkReadonlySpikeRoots(installedDir);
  checkExecutorBundle(installedDir);
  checkWhitelistMode(ymlPath);
  checkRouteCoverage(installedDir, ymlPath);
  checkRolesMigration(ymlPath);
  checkPresetsOverride(ymlPath);

  return results.every((r) => r.ok) ? 0 : 1;
}

// 直接运行脚本时执行核验；被 import 时只暴露行级解析助手里及内容归一助手（供反例测试复用）。
const invokedAsScript =
  process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (invokedAsScript) {
  process.exitCode = main();
}
