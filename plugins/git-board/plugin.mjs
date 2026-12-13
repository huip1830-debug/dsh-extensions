// git-board — Host 半区：项目注册表 + 本地 git 读取 + 远端检查 + 同步 + `/git-board` 命令。
//
// 设计稿：docs/superpowers/specs/2026-12-02-git-board-design.md §4（数据模型）、§5（Host
// 半区）、§6（失败面）、§8（配置项）；批间契约：docs/superpowers/plans/2026-12-02-git-board-plan.md §1。
//
// 边界（新产品原则的落点，逐条可对照）：
//   - 零轮询：没有定时器轮询、没有网络。采集分三处，都是显式时机、都是
//     `<dir>/.git` 存在性判断（不跑 git、不发请求、不遍历目录树）：
//       a. 插件启动时扫一遍 DSH 工作区列表（`workspaceRegistry.list()`，内存投影）；
//       b. 每条 `/git-board` 命令再扫一遍工作区列表，并补采调用方会话目录；
//       c. `agent/created` 只采新会话的目录。
//     唯一常驻的定时器是注册表 1 秒写防抖，随插件卸载清理。
//   - 只读业务代码：唯一写操作是用户显式 `/git-board sync <path>` 的
//     `fetch <remote> --prune` + `pull --rebase [--autostash]`；不 push、不 commit、
//     不用 `-X ours|theirs` 自动解冲突。
//   - fail-open：未装 git、超时、非零退出、注册表坏文件、命令服务缺席都转成结构化降级，
//     绝不把异常抛给宿主回合。所有 handler 全程 try/catch。
//   - 不写用户项目：注册表与诊断日志只在 `<tmpdir>/git-board/`。
//
// 纯逻辑在 `lib/`（parse / model / store，已有离线回归），本文件只做 IO 与编排。

import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { parseLog, parseLsRemote, parseStatusV2, parseUpstream } from './lib/parse.mjs'
import {
  bucketByDay,
  buildRecentWork,
  decideRemoteState,
  normalizeProject,
  pickRemote,
  pruneRegistry,
  sessionCwdOf,
} from './lib/model.mjs'
import { readRegistry, writeRegistry } from './lib/store.mjs'

export const name = 'git-board'
export const inject = []

// ---------------------------------------------------------------------------
// 常量与契约

/** 命令返回文本通道的版本前缀（spike S2）：前缀后必须是纯 JSON，不拼任何其它字符。 */
const PAYLOAD_PREFIX = '@@git-board:1@@'

/** 非法参数的唯一回执（设计稿 §5.4）。 */
const USAGE = '用法：/git-board [snapshot|recent <7|14|30>|check [path]|sync <path>|ignore <path>]'

/** 近期工作窗口只允许这三档（设计稿 §4、§8）。 */
const WINDOWS = [7, 14, 30]

/** git 输出缓冲上限：4MB（设计稿 §5.2）。 */
const MAX_BUFFER = 4 * 1024 * 1024

/**
 * 环境净化要删除的变量，两类：
 *   1. 交互：不让 git 打开编辑器 / pager 挂住宿主进程；
 *   2. 指错仓库：宿主机上继承来的仓库定向变量会让命令指向别的仓库（甚至别的
 *      worktree 的 index），同步时造成误读、误写、误 abort。
 * `GIT_SSH` / `GIT_SSH_COMMAND` 是认证所需，刻意保留。
 */
const GIT_ENV_DROP = [
  'GIT_EDITOR', 'GIT_PAGER', 'GIT_SEQUENCE_EDITOR',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_COMMON_DIR',
]

/**
 * 本地只读命令（status/log/rev-parse）的超时下限。
 * `probeTimeoutMs` 的语义是单次 `ls-remote`（设计稿 §8），本地大仓库的 `status` 可能
 * 明显更慢，因此取二者较大值，避免把「仓库大」误报成「超时」。
 */
const LOCAL_TIMEOUT_FLOOR_MS = 5000

/** fetch/pull 的超时下限：一次真实网络往返 + 对象下载通常远超 2s。 */
const SYNC_TIMEOUT_FLOOR_MS = 30000

/** 注册表写防抖（设计稿 §5.1：1 秒）。 */
const REGISTRY_WRITE_DELAY_MS = 1000

/** 配置默认值（设计稿 §8），逐字对应，缺字段回退这里。 */
const DEFAULTS = Object.freeze({
  enabled: true,
  // 默认要装得下「所有工作区」：启动扫一遍 DSH 工作区列表，命中 git 仓库即入表。
  // 读/检查成本与条目数线性相关，50 是保守上限（大多数机器只有个位数工作区）。
  maxProjects: 50,
  retentionDays: 30,
  autoCheckOnOpen: true,
  // `ls-remote` 是唯一一次真实网络往返。默认给 8s：自建 git 服务/CDN 冷启动常超过 2s
  // （本机实测一个自建仓库 2.6s），2s 会把「慢」误报成「失败」。远端彻底不可达时按
  // 该值超时，`probeConcurrency` 并发兜底。
  probeTimeoutMs: 8000,
  probeConcurrency: 4,
  maxCommitsPerProject: 5,
  recentWindowDays: 14,
  sync: Object.freeze({ enabled: true, autostash: true }),
  log: false,
})

// ---------------------------------------------------------------------------
// 配置解析：任何非法输入都不抛，未知字段忽略

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function boolOf(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/** 整数解析：非有限数字回退默认；有限数字取整并夹在 [min, max]。 */
function intOf(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  if (floored < min) return min
  if (floored > max) return max
  return floored
}

function windowOf(value, fallback) {
  return WINDOWS.includes(value) ? value : fallback
}

/**
 * 解析插件配置：缺字段回退默认、未知字段忽略、非法类型回退默认，绝不抛。
 * @param {unknown} rawConfig
 * @returns {object} 已归一化的配置
 */
function resolveConfig(rawConfig) {
  const raw = isPlainObject(rawConfig) ? rawConfig : {}
  const sync = isPlainObject(raw.sync) ? raw.sync : {}
  return {
    enabled: boolOf(raw.enabled, DEFAULTS.enabled),
    // 0 是合法档位（注册表清空），但不能为负；上限只是防呆。
    maxProjects: intOf(raw.maxProjects, DEFAULTS.maxProjects, 0, 1000),
    retentionDays: intOf(raw.retentionDays, DEFAULTS.retentionDays, 0, 36500),
    autoCheckOnOpen: boolOf(raw.autoCheckOnOpen, DEFAULTS.autoCheckOnOpen),
    probeTimeoutMs: intOf(raw.probeTimeoutMs, DEFAULTS.probeTimeoutMs, 100, 600000),
    probeConcurrency: intOf(raw.probeConcurrency, DEFAULTS.probeConcurrency, 1, 64),
    maxCommitsPerProject: intOf(raw.maxCommitsPerProject, DEFAULTS.maxCommitsPerProject, 1, 200),
    recentWindowDays: windowOf(raw.recentWindowDays, DEFAULTS.recentWindowDays),
    sync: {
      enabled: boolOf(sync.enabled, DEFAULTS.sync.enabled),
      autostash: boolOf(sync.autostash, DEFAULTS.sync.autostash),
    },
    log: boolOf(raw.log, DEFAULTS.log),
  }
}

// ---------------------------------------------------------------------------
// 小工具

function messageOf(error) {
  if (error === null || error === undefined) return 'unknown'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

function shortSha(sha) {
  return typeof sha === 'string' ? sha.slice(0, 7) : String(sha ?? '')
}

/** 从 upstream（`origin/main`）取 remote，缺省 `origin`（设计稿 §5.3）。 */
function remoteOf(upstream) {
  if (typeof upstream !== 'string' || upstream === '') return 'origin'
  const at = upstream.indexOf('/')
  return at > 0 ? upstream.slice(0, at) : upstream
}

/** 从 upstream 取远端分支名（`origin/feature/x` → `feature/x`）。 */
function upstreamBranchOf(upstream) {
  if (typeof upstream !== 'string') return ''
  const at = upstream.indexOf('/')
  return at >= 0 ? upstream.slice(at + 1) : ''
}

/** 比较用的路径键：去掉尾部分隔符；Windows 大小写不敏感。 */
function pathKey(value) {
  const text = typeof value === 'string' ? value : ''
  const trimmed = text.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** `recent <n>` 的窗口起点：本地零点换算成 ISO（与 buildRecentWork 的 since 同口径）。 */
function windowSinceIso(windowDays, now, tzOffsetMinutes) {
  const days = bucketByDay([], { windowDays, now, tzOffsetMinutes })
  if (!Array.isArray(days) || days.length === 0) return new Date(now).toISOString()
  const [year, month, day] = String(days[0].date).split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day) - tzOffsetMinutes * 60000).toISOString()
}

/** 以固定并发跑一组任务；任何单任务异常丢弃该结果，不影响其它项目。 */
async function mapLimit(items, limit, task) {
  const list = Array.isArray(items) ? items : []
  const size = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1
  const results = new Array(list.length)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= list.length) return
      try {
        results[index] = await task(list[index], index)
      } catch {
        results[index] = undefined
      }
    }
  }
  const workers = []
  for (let index = 0; index < Math.min(size, list.length); index += 1) workers.push(worker())
  await Promise.all(workers)
  return results
}

// ---------------------------------------------------------------------------
// git 执行（设计要求 3）：execFile + 环境净化 + 一切错误转 { ok:false, reason }

/**
 * 净化后的环境：禁交互提示、稳定 locale，去掉编辑器/pager 与仓库定向变量
 * （`GIT_SSH*` 保留，认证需要）。
 */
function gitEnv() {
  const env = { ...process.env }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_ASKPASS = ''
  env.GIT_OPTIONAL_LOCKS = '0'
  env.LC_ALL = 'C'
  for (const key of GIT_ENV_DROP) delete env[key]
  return env
}

/** 把 execFile 的错误转成结构化失败（可读 reason + message）。 */
function gitFailure(error, stderr) {
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
  const stderrText = typeof stderr === 'string' && stderr.trim() !== ''
    ? stderr.trim()
    : (error !== null && typeof error === 'object' && typeof error.stderr === 'string' ? error.stderr.trim() : '')
  const firstLine = stderrText.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '')

  if (code === 'ENOENT') {
    return { ok: false, reason: 'no-git', message: '未安装 git 或 git 不在 PATH 中' }
  }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return { ok: false, reason: 'max-buffer', message: 'git 输出超过 4MB 缓冲区' }
  }
  if ((error !== null && typeof error === 'object' && (error.killed === true || Boolean(error.signal))) || code === 'ETIMEDOUT') {
    return { ok: false, reason: 'timeout', message: 'git 命令超时（网络慢或仓库过大）' }
  }
  if (/index\.lock/.test(stderrText)) {
    return { ok: false, reason: 'busy', message: `仓库正被其它 git 操作占用${firstLine === undefined ? '' : `：${firstLine}`}` }
  }
  if (/Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey\)|Host key verification failed/i.test(stderrText)) {
    return { ok: false, reason: 'auth', message: `需要认证${firstLine === undefined ? '' : `：${firstLine}`}` }
  }
  const fallback = firstLine !== undefined
    ? firstLine
    : (error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error))
  return { ok: false, reason: 'exit', message: fallback }
}

/**
 * 执行一次 git：不经 shell、不弹窗、有限超时与缓冲。
 * @param {string[]} args
 * @param {{cwd: string, timeout: number}} options
 * @returns {Promise<{ok: true, stdout: string, stderr: string} | {ok: false, reason: string, message: string}>}
 */
function runGit(args, { cwd, timeout }) {
  return new Promise((done) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      done(value)
    }
    try {
      execFile(
        'git',
        args,
        {
          cwd,
          timeout,
          windowsHide: true,
          maxBuffer: MAX_BUFFER,
          env: gitEnv(),
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
          const err = typeof stderr === 'string' ? stderr : ''
          if (error === null || error === undefined) {
            finish({ ok: true, stdout: out, stderr: err })
            return
          }
          finish(gitFailure(error, err))
        },
      )
    } catch (error) {
      finish(gitFailure(error, ''))
    }
  })
}

// ---------------------------------------------------------------------------
// 快照（设计要求 4）：每项目一次并发读取，组装 ProjectRow 与窗口内 CommitEntry

function toCommit(parsed) {
  return {
    sha: parsed.sha,
    subject: parsed.subject,
    author: parsed.author,
    date: parsed.date,
  }
}

/**
 * 该项目的空行（读取失败时的降级形态，字段仍严格照 §4）。
 * `dirty` 用 null 表示「未知」，绝不用 0 冒充「干净」。
 */
function emptyRow(entry) {
  return {
    id: entry.id,
    name: entry.name !== '' ? entry.name : basename(entry.path || ''),
    path: entry.path,
    branch: null,
    detached: false,
    upstream: null,
    // `git remote` 的名字列表；空数组 = 这个仓库没有配置任何远端（本地仓库），
    // 此时远端检查与同步都没有意义，状态直接是 `none`，不冒充失败。
    remotes: [],
    dirty: null,
    ahead: null,
    behind: null,
    remoteState: 'unknown',
    checkedAt: null,
    lastCommit: null,
    recentCommits: [],
  }
}

/**
 * 本地读取失败的分类诊断（写进 `remoteDetail`）。
 * 未装 git → `no-git`；git 能跑但目录不是仓库 → `not-a-repo`；其余用 git 失败的
 * 具体 reason（`timeout` / `max-buffer` / `busy` / `exit` …），再附首行原文。
 */
function localFailureDetail(failure) {
  if (failure.reason === 'no-git') return 'no-git：未安装 git 或 git 不在 PATH 中'
  if (/not a git repository|not a repository/i.test(failure.message)) return 'not-a-repo：该目录不是 git 仓库'
  return `${failure.reason}：${failure.message}`
}

/**
 * 读一个项目的本地状态。
 * @returns {Promise<{row: object, commits: Array<object>}>}
 */
async function readProject(entry, settings) {
  const row = emptyRow(entry)
  const commits = []
  const cwd = entry.path
  const timeout = settings.localTimeoutMs
  const maxCommits = settings.maxCommitsPerProject
  try {
    // rev-parse --show-toplevel：worktree / 子目录会话都以仓库根为准。
    const [topResult, branchResult, statusResult, upstreamResult, remotesResult] = await Promise.all([
      runGit(['rev-parse', '--show-toplevel'], { cwd, timeout }),
      runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout }),
      runGit(['status', '--porcelain=v2', '--branch'], { cwd, timeout }),
      runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd, timeout }),
      runGit(['remote'], { cwd, timeout }),
    ])

    if (topResult.ok && topResult.stdout.trim() !== '') {
      row.path = topResult.stdout.trim()
      row.name = basename(row.path) || row.name
    }

    // 仓库级探测（toplevel / HEAD / status）任一失败即「本地读取失败」：branch 保持
    // null、dirty 保持 null（未知，不是 0）、remoteState 置 error 并写明原因；
    // 不再拿解析出的空值去猜 detached / 干净。
    const decisive = !topResult.ok
      ? topResult
      : (!branchResult.ok ? branchResult : (!statusResult.ok ? statusResult : null))
    if (decisive !== null) {
      row.remoteState = 'error'
      row.remoteDetail = localFailureDetail(decisive)
      settings.log(`read project failed (${row.id}): ${decisive.reason} ${decisive.message}`)
      return { row, commits }
    }

    const status = parseStatusV2(statusResult.stdout)
    const branchName = branchResult.ok ? branchResult.stdout.trim() : ''
    // detached 只在 `rev-parse --abbrev-ref HEAD` 成功且结果确为 HEAD 时成立。
    const detached = branchName === 'HEAD'
    row.detached = detached
    row.branch = detached
      ? null
      : (branchName !== '' ? branchName : (typeof status.branch === 'string' ? status.branch : null))
    row.dirty = typeof status.dirty === 'number' ? status.dirty : null
    // 无 upstream（命令失败）即 null；ahead/behind 只在有 upstream 时有意义。
    row.upstream = upstreamResult.ok ? parseUpstream(upstreamResult.stdout) : null
    row.ahead = row.upstream === null ? null : (typeof status.ahead === 'number' ? status.ahead : null)
    row.behind = row.upstream === null ? null : (typeof status.behind === 'number' ? status.behind : null)
    // `git remote` 读取失败的仓库按「无远端」处理：不猜一个不存在的 origin 去联网。
    row.remotes = remotesResult.ok
      ? remotesResult.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
      : []
    if (row.remotes.length === 0) {
      // 本地仓库（从未配置远端）：这是正常状态，不是失败；检查/同步都无从谈起。
      row.remoteState = 'none'
      delete row.remoteDetail
    }

    const logResult = await runGit(
      ['log', '-n', String(maxCommits), '--date=iso-strict', '--pretty=format:%H%x09%an%x09%ad%x09%s'],
      { cwd, timeout },
    )
    if (logResult.ok) {
      row.recentCommits = parseLog(logResult.stdout).slice(0, maxCommits).map(toCommit)
      row.lastCommit = row.recentCommits.length > 0 ? row.recentCommits[0] : null
    }

    if (typeof settings.sinceIso === 'string' && settings.sinceIso !== '') {
      const windowResult = await runGit(
        ['log', `--since=${settings.sinceIso}`, '--no-merges', '--date=iso-strict', '--pretty=format:%H%x09%an%x09%ad%x09%s'],
        { cwd, timeout },
      )
      if (windowResult.ok) {
        for (const parsed of parseLog(windowResult.stdout)) {
          commits.push({
            projectId: row.id,
            projectName: row.name,
            sha: parsed.sha,
            subject: parsed.subject,
            author: parsed.author,
            date: parsed.date,
          })
        }
      }
    }
  } catch (error) {
    // 理论上到不了这里（runGit 不抛）；兜底仍返回降级行，不拖垮整份快照。
    settings.log(`read project failed (${row.id}): ${messageOf(error)}`)
  }
  return { row, commits }
}

/**
 * 读全部注册项目：最多 maxProjects 个、并发 probeConcurrency。
 * @returns {Promise<{rows: Array<object>, commits: Array<object>}>}
 */
async function readAllProjects(entries, config, settings) {
  const limited = entries.slice(0, Math.max(0, config.maxProjects))
  const results = await mapLimit(limited, config.probeConcurrency, (entry) => readProject(entry, settings))
  const rows = []
  const commits = []
  for (const result of results) {
    if (result === null || result === undefined) continue
    rows.push(result.row)
    for (const commit of result.commits) commits.push(commit)
  }
  return { rows, commits }
}

/** `recent <n>` 只读窗口内的 `git log`（零网络），不重读 status/HEAD。 */
async function readWindowCommits(entries, sinceIso, settings) {
  const limited = entries.slice(0, Math.max(0, settings.maxProjects))
  const results = await mapLimit(limited, settings.probeConcurrency, async (entry) => {
    const result = await runGit(
      ['log', `--since=${sinceIso}`, '--no-merges', '--date=iso-strict', '--pretty=format:%H%x09%an%x09%ad%x09%s'],
      { cwd: entry.path, timeout: settings.localTimeoutMs },
    )
    if (!result.ok) {
      settings.log(`window log failed (${entry.id}): ${result.reason} ${result.message}`)
      return []
    }
    const name = entry.name !== '' ? entry.name : basename(entry.path || '')
    return parseLog(result.stdout).map((parsed) => ({
      projectId: entry.id,
      projectName: name,
      sha: parsed.sha,
      subject: parsed.subject,
      author: parsed.author,
      date: parsed.date,
    }))
  })
  const commits = []
  for (const result of results) {
    if (!Array.isArray(result)) continue
    for (const commit of result) commits.push(commit)
  }
  return commits
}

/** 组装 RecentWork（字段见 §4；时间线上限 = maxCommitsPerProject × 项目数）。 */
function recentWorkOf(commits, entries, windowDays, now, config) {
  const tzOffsetMinutes = -new Date().getTimezoneOffset()
  const maxTimeline = config.maxCommitsPerProject * Math.max(1, entries.length)
  return buildRecentWork({
    commits,
    projects: entries,
    windowDays,
    now,
    tzOffsetMinutes,
    maxTimeline,
  })
}

// ---------------------------------------------------------------------------
// 远端检查（设计要求 5）：ls-remote 与本地跟踪 ref 比对

/**
 * 检查单个项目的远端状态，原地更新 remoteState / remoteDetail / checkedAt。
 * 任何失败都置 `error` 并带可读原因；不抛。
 */
async function probeRemote(row, config, settings) {
  try {
    // 本地读取已失败：没有可信的 branch / upstream 基准，保留原诊断，不覆盖成
    // 「请先切到分支」这种误导性结论。
    if (row.remoteState === 'error') return
    // 没有配置任何远端（本地仓库）：状态就是 `none`，不打网络、不算失败。
    if (row.remoteState === 'none' || (Array.isArray(row.remotes) && row.remotes.length === 0)) {
      row.remoteState = 'none'
      row.checkedAt = null
      delete row.remoteDetail
      return
    }
    // detached 只可能由 `rev-parse --abbrev-ref HEAD` 成功且返回 HEAD 得到。
    if (row.detached === true) {
      row.remoteState = 'error'
      row.remoteDetail = '当前处于 detached HEAD，请先切到分支再检查'
      row.checkedAt = Date.now()
      return
    }
    // branch 为 null 但不是 detached：属于本地读取不完整，按 error 处理。
    if (typeof row.branch !== 'string' || row.branch === '') {
      row.remoteState = 'error'
      row.remoteDetail = '无法读取当前分支（本地仓库状态读取失败），跳过远端检查'
      row.checkedAt = Date.now()
      settings.log(`probe skipped (${row.id}): no branch`)
      return
    }
    const remote = pickRemote(row.remotes, remoteOf(row.upstream))
    if (remote === '') {
      row.remoteState = 'none'
      row.checkedAt = null
      delete row.remoteDetail
      return
    }
    // 有 upstream 时用它声明的远端分支；否则退回同名本地分支。
    const branch = upstreamBranchOf(row.upstream) !== '' ? upstreamBranchOf(row.upstream) : row.branch

    const remoteResult = await runGit(
      ['ls-remote', '--heads', remote, branch],
      { cwd: row.path, timeout: config.probeTimeoutMs },
    )
    if (!remoteResult.ok) {
      row.remoteState = 'error'
      // 超时是「慢」，不是「坏」：把上限写进提示，用户知道该调哪个配置项。
      row.remoteDetail = remoteResult.reason === 'timeout'
        ? `超时（${config.probeTimeoutMs}ms）：网络慢或仓库过大，可调大配置里的 probeTimeoutMs`
        : remoteResult.message
      row.checkedAt = Date.now()
      settings.log(`ls-remote failed (${row.id}): ${remoteResult.reason} ${remoteResult.message}`)
      return
    }

    const remoteSha = parseLsRemote(remoteResult.stdout)
    const localResult = await runGit(
      ['rev-parse', `refs/remotes/${remote}/${branch}`],
      { cwd: row.path, timeout: settings.localTimeoutMs },
    )
    const localShaRaw = localResult.ok ? localResult.stdout.trim() : ''
    const localSha = localShaRaw !== '' ? localShaRaw : null

    let state = decideRemoteState({ remoteSha, localSha })
    let detail
    if (remoteSha === null) {
      // 远端没有这个分支：不是「未知」，而是这次检查没有可比的远端（§6 失败面）。
      state = 'error'
      detail = `远端 ${remote} 上没有分支 ${branch}`
    } else if (localSha === null) {
      // 设计稿 §3.4：本地无该 ref 时直接 stale（从未 fetch 过）。
      state = 'stale'
      detail = `本地无 ${remote}/${branch} 跟踪分支（从未 fetch）`
    } else if (state === 'stale') {
      detail = `本地 ${shortSha(localSha)} → 远端 ${shortSha(remoteSha)}`
    }

    row.remoteState = state
    if (detail !== undefined) row.remoteDetail = detail
    else delete row.remoteDetail
    row.checkedAt = Date.now()
  } catch (error) {
    row.remoteState = 'error'
    row.remoteDetail = messageOf(error)
    row.checkedAt = Date.now()
    settings.log(`probe failed (${row.id}): ${messageOf(error)}`)
  }
}

/** 并发检查指定的若干行（默认全部），原地更新后返回同一数组。 */
async function applyRemoteChecks(rows, config, settings) {
  await mapLimit(rows, config.probeConcurrency, (row) => probeRemote(row, config, settings))
  return rows
}

// ---------------------------------------------------------------------------
// 同步（设计要求 6）：唯一写操作；只回滚「本次同步自己制造出来的」 rebase

/** 冲突类失败的可读补充（设计稿 §6：报冲突并给两条出路）。 */
function conflictHint(message) {
  if (!/CONFLICT|Automatic merge failed|needs merge|Resolve all conflicts|unmerged/i.test(String(message))) return ''
  return '（冲突：可解决后 git rebase --continue，或 git rebase --abort 放弃本次同步；也可在单独的 worktree 中处理）'
}

/** rebase 的两个状态目录（`--git-path` 的入参）。 */
const REBASE_PATH_NAMES = ['rebase-merge', 'rebase-apply']

/**
 * 探测 rebase 是否进行中：`git rev-parse --git-path <name>` 给出本仓库（含 linked
 * worktree）内的真实路径，路径存在即视为进行中。不假设 cwd 就是 .git 所在目录。
 * @returns {Promise<'yes'|'no'|'unknown'>} `unknown` 表示两条探测命令都没给出可信结果
 */
async function detectRebase(cwd, timeout, log) {
  let unknown = false
  for (const name of REBASE_PATH_NAMES) {
    const result = await runGit(['rev-parse', '--git-path', name], { cwd, timeout })
    if (!result.ok) {
      unknown = true
      log(`rebase probe failed (${cwd}, ${name}): ${result.reason} ${result.message}`)
      continue
    }
    const relative = result.stdout.trim()
    if (relative === '') {
      unknown = true
      continue
    }
    if (existsSync(resolve(cwd, relative))) return 'yes'
  }
  return unknown ? 'unknown' : 'no'
}

/**
 * 恢复同步前状态：仅当「同步前没有 rebase、同步后出现」时才 `git rebase --abort`。
 * 同步前就存在的 rebase 一律不碰（同步入口已挡掉，这里再兜一层）。
 * @returns {Promise<string|null>} 追加到错误文案的恢复说明；无需 abort 时 null
 */
async function restoreRebaseState(cwd, timeout, preState, log) {
  if (preState !== 'no') return null
  const after = await detectRebase(cwd, timeout, log)
  if (after !== 'yes') return null
  try {
    const result = await runGit(['rebase', '--abort'], { cwd, timeout })
    if (result.ok) return '已执行 git rebase --abort 恢复同步前状态'
    log(`rebase --abort failed (${cwd}): ${result.reason} ${result.message}`)
    return `git rebase --abort 失败：${result.message}`
  } catch (error) {
    log(`rebase --abort threw (${cwd}): ${messageOf(error)}`)
    return `git rebase --abort 失败：${messageOf(error)}`
  }
}

/**
 * 同步单个项目：`fetch <remote> --prune` 再 `pull --rebase [--autostash] <remote> <branch>`。
 * 失败或冲突时，只在本次同步新制造出 rebase 的情况下 `git rebase --abort`，
 * 返回 `{ kind:'error', text }`。
 */
async function syncProject(entry, config, settings) {
  const cwd = entry.path
  const localTimeout = settings.localTimeoutMs
  const syncTimeout = Math.max(config.probeTimeoutMs, SYNC_TIMEOUT_FLOOR_MS)
  const name = entry.name !== '' ? entry.name : basename(cwd)

  let rebaseBefore = 'unknown'
  try {
    // 只读前置：先确认这是仓库、在分支上、有 upstream；任何一项失败都没碰过工作区，
    // 直接报错即可，不需要 rebase 收尾。
    const branchResult = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout: localTimeout })
    if (!branchResult.ok) {
      return errorOutcome(`无法读取当前分支：${branchResult.message}`)
    }
    const branch = branchResult.stdout.trim()
    if (branch === '' || branch === 'HEAD') {
      return errorOutcome('当前处于 detached HEAD，请先切到分支再同步')
    }
    const upstreamResult = await runGit(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      { cwd, timeout: localTimeout },
    )
    const upstream = upstreamResult.ok ? parseUpstream(upstreamResult.stdout) : null
    if (upstream === null) {
      const remotesResult = await runGit(['remote'], { cwd, timeout: localTimeout })
      const remotes = remotesResult.ok
        ? remotesResult.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
        : []
      if (remotes.length === 0) {
        return errorOutcome('当前仓库没有配置远端（git remote 为空），无法同步')
      }
      return errorOutcome('当前分支没有 upstream，无法同步（先 git push -u <remote> <branch>）')
    }
    const remote = remoteOf(upstream)
    const remoteBranch = upstreamBranchOf(upstream) !== '' ? upstreamBranchOf(upstream) : branch

    // 同步前置：已有 rebase 时绝不继续，避免把用户自己的 rebase 当成我们的失败回滚掉。
    rebaseBefore = await detectRebase(cwd, localTimeout, settings.log)
    if (rebaseBefore === 'yes') {
      return errorOutcome('当前仓库已有一个未完成的 rebase，请先处理（git rebase --continue 或 git rebase --abort）再同步')
    }
    if (rebaseBefore === 'unknown') {
      return errorOutcome('无法确认当前仓库是否已有未完成的 rebase，为避免误中止已存在的 rebase，本次同步已跳过')
    }
    // 之后的失败路径复用这一个收尾函数：只 abort「同步前没有、同步后出现」的 rebase。
    const failSync = async (text) => {
      const recovery = await restoreRebaseState(cwd, localTimeout, rebaseBefore, settings.log)
      return errorOutcome(recovery === null ? text : `${text}（${recovery}）`)
    }

    const fetchResult = await runGit(['fetch', remote, '--prune'], { cwd, timeout: syncTimeout })
    if (!fetchResult.ok) {
      return failSync(`fetch 失败：${fetchResult.message}`)
    }

    const pullArgs = ['pull', '--rebase']
    if (config.sync.autostash) pullArgs.push('--autostash')
    pullArgs.push(remote, remoteBranch)
    const pullResult = await runGit(pullArgs, { cwd, timeout: syncTimeout })
    if (!pullResult.ok) {
      return failSync(`同步失败：${pullResult.message}${conflictHint(pullResult.message)}`)
    }
    // `--autostash` 的弹回失败不一定改退出码：git 会在 rebase 成功后尝试 stash apply，
    // 冲突时只打印 "Applying autostash resulted in conflicts."（设计稿 §6：中止并报告，
    // 不强制覆盖工作区；改动仍安全地留在 stash 里）。
    const pullOutput = `${pullResult.stdout}\n${pullResult.stderr}`
    if (config.sync.autostash && /Applying autostash resulted in conflicts/i.test(pullOutput)) {
      return failSync(
        '同步失败：rebase 已结束，但 --autostash 的改动弹回时冲突；改动仍在 git stash 中，'
        + '请手动 git stash pop 解决（不强制覆盖工作区）',
      )
    }

    const autostashText = config.sync.autostash ? ' --autostash' : ''
    return successText(`已同步 ${name}：fetch ${remote} --prune，pull --rebase${autostashText} ${remote}/${remoteBranch}`)
  } catch (error) {
    // 兜底：中途抛异常时同样只在本次同步新制造出 rebase 的情况下回滚。
    const recovery = await restoreRebaseState(cwd, localTimeout, rebaseBefore, settings.log)
    const text = `同步失败：${messageOf(error)}`
    return errorOutcome(recovery === null ? text : `${text}（${recovery}）`)
  }
}

// ---------------------------------------------------------------------------
// 返回通道（设计要求 8）

/** 成功（结构化载荷）：文本通道是版本前缀 + 纯 JSON（宿主 strict schema，无 data 字段）。 */
function success(data) {
  try {
    return { kind: 'success', text: PAYLOAD_PREFIX + JSON.stringify(data) }
  } catch (error) {
    return errorOutcome(`结果序列化失败：${messageOf(error)}`)
  }
}

/** 仅文本回执（sync 的返回值形态）。 */
function successText(text) {
  return { kind: 'success', text: String(text) }
}

function errorOutcome(text) {
  return { kind: 'error', text: String(text) }
}

// ---------------------------------------------------------------------------
// 注册表（设计要求 2）：tmpdir 持久化、1 秒写防抖、随插件卸载清理

function createRegistry(config, log) {
  const file = join(tmpdir(), 'git-board', 'registry.json')

  let entries = []
  let updatedAt = Date.now()
  let timer = null

  try {
    const loaded = readRegistry(file)
    if (loaded.length > 0) {
      entries = pruneRegistry(loaded, {
        now: Date.now(),
        maxProjects: config.maxProjects,
        retentionDays: config.retentionDays,
      })
      updatedAt = Date.now()
    }
  } catch (error) {
    log(`registry load failed: ${messageOf(error)}`)
    entries = []
  }

  function flush() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    const written = writeRegistry(file, entries)
    if (written.ok) updatedAt = Date.now()
    else log(`registry write failed: ${written.reason}`)
    return written
  }

  function scheduleWrite() {
    if (timer !== null) clearTimeout(timer)
    try {
      timer = setTimeout(() => {
        timer = null
        flush()
      }, REGISTRY_WRITE_DELAY_MS)
      // 不因待写盘而拖住宿主进程退出（Node 允许定时器 unref）。
      if (timer !== null && typeof timer.unref === 'function') timer.unref()
    } catch (error) {
      log(`registry timer failed: ${messageOf(error)}`)
      flush()
    }
  }

  function prune(now) {
    entries = pruneRegistry(entries, {
      now,
      maxProjects: config.maxProjects,
      retentionDays: config.retentionDays,
    })
  }

  /** 合并同 id 的项目：id 相同即更新 lastSeenAt（设计稿 §5.1）。 */
  function upsert(entry) {
    const index = entries.findIndex((existing) => existing.id === entry.id)
    if (index >= 0) entries[index] = { ...entries[index], ...entry }
    else entries.push(entry)
    prune(Date.now())
    scheduleWrite()
  }

  function remove(id) {
    entries = entries.filter((entry) => entry.id !== id)
    return flush()
  }

  /** 卸载：清掉待触发的定时器，并落盘未写的变更（绝不把异常抛给宿主）。 */
  function dispose() {
    try {
      if (timer !== null) flush()
    } catch (error) {
      log(`registry dispose failed: ${messageOf(error)}`)
    }
  }

  return {
    get entries() { return entries },
    get updatedAt() { return updatedAt },
    upsert,
    remove,
    dispose,
  }
}

// ---------------------------------------------------------------------------
// 命令（设计要求 7）

/** 把 `rawInput` 拆成动词 + 剩余参数（保留路径里的空格）。 */
function splitCommand(text) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed === '') return { verb: '', rest: '' }
  const at = trimmed.search(/\s/)
  if (at < 0) return { verb: trimmed.toLowerCase(), rest: '' }
  return { verb: trimmed.slice(0, at).toLowerCase(), rest: trimmed.slice(at + 1).trim() }
}

// ---------------------------------------------------------------------------
// 会话 cwd / 工作区 → 注册表条目

/**
 * 宿主 `workingDirectory` 服务（可选）：`get(session)` 返回会话「当前」目录，
 * 能跟上会话内 `working_directory` 的切换；服务缺席时保持 null，只读会话头。
 */
let currentDirectoryOf = null

/**
 * 宿主 `workspaceRegistry` 服务（可选）：`list()` 是内存里的工作区投影
 * （`Workspace.path` 已是 canonical 路径），不触盘、不阻塞。
 */
let workspaceListOf = null

/**
 * 会话工作目录：原始目录来自 `session.header.cwd`（`0.3` 的 `Session` 只在
 * header 暴露 cwd），再用 `workingDirectory` 投影修正为当前目录。零网络、零 git 调用。
 * @param {object} agent
 * @returns {string} 绝对路径；读不到时为空串
 */
function sessionCwdOfAgent(agent) {
  const recorded = sessionCwdOf(agent)
  if (recorded === '' || currentDirectoryOf === null) return recorded
  try {
    const current = currentDirectoryOf(agent.session)
    return typeof current === 'string' && current !== '' ? current : recorded
  } catch {
    return recorded
  }
}

/**
 * 把一个目录加入注册表（仅当该目录本身是 git 仓库）。
 * 只判断 `<dir>/.git` 是否存在（文件或目录均算，兼容 worktree / submodule），
 * 不跑 git、不联网、不向上找父目录。
 * @param {object} registry
 * @param {unknown} directory 候选目录（工作区 path 或会话 cwd）
 * @param {(message: string) => void} log
 * @returns {object|undefined} 入表的条目；不是仓库或路径非法时 undefined
 */
function collectDirectory(registry, directory, log) {
  if (typeof directory !== 'string' || directory.trim() === '') return undefined
  let projectPath
  try {
    projectPath = resolve(directory)
  } catch {
    return undefined
  }
  if (!existsSync(join(projectPath, '.git'))) return undefined
  let realpath = null
  try {
    realpath = realpathSync(projectPath)
  } catch {
    realpath = null
  }
  const entry = normalizeProject({ path: projectPath, realpath, seenAt: Date.now() })
  if (typeof entry.id !== 'string' || entry.id === '') return undefined
  registry.upsert(entry)
  log(`collected project ${entry.id}`)
  return entry
}

/**
 * 补采一个会话的工作目录（`agent/created` 与每条 `/git-board` 命令都走这里）。
 * @returns {object|undefined} 入表的条目；不是仓库或读不到 cwd 时 undefined
 */
function collectProject(registry, agent, log) {
  return collectDirectory(registry, sessionCwdOfAgent(agent), log)
}

/**
 * 扫一遍 DSH 的工作区列表：每个工作区目录做一次 `<dir>/.git` 存在性判断，
 * 命中即入表。这是「所有工作区」的来源——服务缺席（headless 等）时返回 0，
 * 完全 fail-open。只在插件启动与每次 `/git-board` 命令时执行，不是轮询。
 * @returns {number} 本次命中的仓库数
 */
function scanWorkspaces(registry, log) {
  if (workspaceListOf === null) return 0
  let workspaces
  try {
    workspaces = workspaceListOf()
  } catch (error) {
    log(`workspace scan failed: ${messageOf(error)}`)
    return 0
  }
  if (!Array.isArray(workspaces)) return 0
  let found = 0
  for (const workspace of workspaces) {
    const directory = workspace !== null && typeof workspace === 'object' ? workspace.path : undefined
    if (collectDirectory(registry, directory, log) !== undefined) found += 1
  }
  log(`workspace scan: ${found}/${workspaces.length} repos`)
  return found
}

/** 会话 cwd（可选）：相对路径参数以它为基准。 */
function sessionCwd(agent) {
  const cwd = sessionCwdOfAgent(agent)
  return cwd === '' ? process.cwd() : cwd
}

/** 绝对化路径参数；失败时原样返回（后续按未命中处理）。 */
function resolvePathArg(rawArg, cwd) {
  const text = typeof rawArg === 'string' ? rawArg.trim() : ''
  if (text === '') return null
  try {
    return resolve(cwd, text)
  } catch {
    return text
  }
}

function findEntry(entries, targetPath) {
  if (typeof targetPath !== 'string' || targetPath === '') return undefined
  const wanted = pathKey(targetPath)
  return entries.find((entry) => pathKey(entry.path) === wanted || pathKey(entry.id) === wanted)
}

/**
 * 构造 `/git-board` handler。全程 try/catch：任何异常都变成 `{ kind:'error' }`，
 * 命令失败不影响宿主回合（设计要求 8）。
 */
function createHandler(config, registry, log) {
  // 客户端契约投影：纯配置读取，零 IO、零 git 调用（空参必须纯本地快速返回）。
  // 首次打开弹层时据此决定是否自动检查远端、同步确认框是否展示 --autostash。
  const contract = () => ({
    autoCheck: config.autoCheckOnOpen === true,
    sync: { enabled: config.sync.enabled === true, autostash: config.sync.autostash === true },
  })

  const makeSettings = (now, withCommits, windowDays) => {
    const tzOffsetMinutes = -new Date().getTimezoneOffset()
    return {
      localTimeoutMs: Math.max(config.probeTimeoutMs, LOCAL_TIMEOUT_FLOOR_MS),
      maxCommitsPerProject: config.maxCommitsPerProject,
      maxProjects: config.maxProjects,
      probeConcurrency: config.probeConcurrency,
      sinceIso: withCommits ? windowSinceIso(windowDays, now, tzOffsetMinutes) : '',
      log: makeLogger(config),
    }
  }

  return async function handler(input) {
    try {
      const payload = input !== null && typeof input === 'object' ? input : {}
      if (payload.rawInput !== undefined && typeof payload.rawInput !== 'string') {
        return errorOutcome(USAGE)
      }
      const { verb, rest } = splitCommand(payload.rawInput)
      const cwd = sessionCwd(payload.agent)
      const now = Date.now()

      // 每次命令先刷新注册表：扫一遍工作区列表 + 补采调用方会话目录。
      // 面板打开即识别当前仓库与所有 git 工作区，不必等新会话；纯 existsSync，
      // 零网络、零 git 调用。
      try {
        scanWorkspaces(registry, log)
        collectProject(registry, payload.agent, log)
      } catch (error) {
        log(`collect failed: ${messageOf(error)}`)
      }

      // 无参：只回一行回执文本（严格 schema 下不带 JSON）；完整载荷走 `snapshot`。
      if (verb === '') {
        const settings = makeSettings(now, false, config.recentWindowDays)
        const { rows } = await readAllProjects(registry.entries, config, settings)
        const behind = rows.filter((row) => typeof row.behind === 'number' && row.behind > 0).length
        return successText(`git-board：${rows.length} 个项目，${behind} 个落后（基于上次 fetch；面板由客户端打开）`)
      }

      // snapshot：完整载荷（本地字段，无网络），供客户端一次取全。
      if (verb === 'snapshot') {
        const settings = makeSettings(now, true, config.recentWindowDays)
        const { rows, commits } = await readAllProjects(registry.entries, config, settings)
        return success({
          projects: rows,
          recent: recentWorkOf(commits, registry.entries, config.recentWindowDays, now, config),
          registryUpdatedAt: registry.updatedAt,
          ...contract(),
        })
      }

      // recent <7|14|30>：只重算近期工作（零网络）。
      if (verb === 'recent') {
        if (!/^\d+$/.test(rest)) return errorOutcome(USAGE)
        const windowDays = Number(rest)
        if (!WINDOWS.includes(windowDays)) return errorOutcome(USAGE)
        const settings = makeSettings(now, true, windowDays)
        const commits = await readWindowCommits(registry.entries, settings.sinceIso, settings)
        return success({
          recent: recentWorkOf(commits, registry.entries, windowDays, now, config),
          registryUpdatedAt: registry.updatedAt,
          ...contract(),
        })
      }

      // check [path]：检查一个或全部，返回检查后的 projects。
      if (verb === 'check') {
        const settings = makeSettings(now, false, config.recentWindowDays)
        const { rows } = await readAllProjects(registry.entries, config, settings)
        let targets = rows
        if (rest !== '') {
          const target = resolvePathArg(rest, cwd)
          const entry = findEntry(registry.entries, target)
          if (entry === undefined) return errorOutcome(`未在注册表中找到项目：${rest}`)
          targets = rows.filter((row) => row.id === entry.id)
        }
        await applyRemoteChecks(targets, config, settings)
        return success({ projects: rows, registryUpdatedAt: registry.updatedAt, ...contract() })
      }

      // sync <path>：唯一写操作，只返回文本。
      if (verb === 'sync') {
        if (rest === '') return errorOutcome(USAGE)
        if (config.sync.enabled === false) return errorOutcome('同步已关闭（sync.enabled=false），当前只读')
        const target = resolvePathArg(rest, cwd)
        const entry = findEntry(registry.entries, target)
        if (entry === undefined) return errorOutcome(`未在注册表中找到项目：${rest}`)
        const settings = makeSettings(now, false, config.recentWindowDays)
        return await syncProject(entry, config, settings)
      }

      // ignore <path>：从注册表移除（不动磁盘），返回移除后的 projects。
      if (verb === 'ignore') {
        if (rest === '') return errorOutcome(USAGE)
        const target = resolvePathArg(rest, cwd)
        const entry = findEntry(registry.entries, target)
        if (entry === undefined) return errorOutcome(`未在注册表中找到项目：${rest}`)
        const written = registry.remove(entry.id)
        if (!written.ok) return errorOutcome(`移除失败（注册表写入失败）：${written.reason}`)
        const settings = makeSettings(now, false, config.recentWindowDays)
        const { rows } = await readAllProjects(registry.entries, config, settings)
        return success({ projects: rows, registryUpdatedAt: registry.updatedAt, ...contract() })
      }

      return errorOutcome(USAGE)
    } catch (error) {
      return errorOutcome(`git-board 执行失败：${messageOf(error)}`)
    }
  }
}

/** 诊断日志：默认关闭；开启后只写 `<tmpdir>/git-board/diag.log`，绝不抛。 */
function makeLogger(config) {
  const file = join(tmpdir(), 'git-board', 'diag.log')
  return function log(message) {
    if (config.log !== true) return
    try {
      mkdirSync(join(tmpdir(), 'git-board'), { recursive: true })
      appendFileSync(file, `${new Date().toISOString()} ${String(message)}\n`, 'utf8')
    } catch {
      // 日志失败不影响任何行为。
    }
  }
}

/** 注册 `/git-board`：可选服务注入，宿主没有 commands 服务时静默跳过（设计要求 9）。 */
function registerCommand(ctx, handler) {
  if (typeof ctx?.inject !== 'function') return
  try {
    ctx.inject(['commands'], (cctx) => {
      try {
        const register = () => cctx.commands.register({
          name: 'git-board',
          description: '查看项目同步状态与近期工作，触发远端检查或同步',
          input: { hint: '[snapshot|recent <7|14|30>|check [path]|sync <path>|ignore <path>]' },
          handler,
        })
        if (typeof cctx.effect === 'function') return cctx.effect(register)
        return register()
      } catch {
        return undefined
      }
    })
  } catch {
    // 宿主拒绝可选注入（缺 commands 服务）：命令能力缺席，其余机制照常。
  }
}

// ---------------------------------------------------------------------------
// 插件入口

export function apply(ctx, rawConfig) {
  let config
  try {
    config = resolveConfig(rawConfig)
  } catch {
    config = resolveConfig(undefined)
  }

  // enabled=false：完全不注册监听、不采集 cwd、不注册命令（设计稿 §8）。
  if (config.enabled === false) return

  const log = makeLogger(config)
  let registry
  try {
    registry = createRegistry(config, log)
  } catch (error) {
    log(`registry init failed: ${messageOf(error)}`)
    registry = createRegistry(config, () => {})
  }

  // 注册表写入定时器随插件卸载清理（设计要求 2）。
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => {
        try {
          registry.dispose()
        } catch (error) {
          log(`registry dispose failed: ${messageOf(error)}`)
        }
      })
    }
  } catch (error) {
    log(`effect registration failed: ${messageOf(error)}`)
  }

  // 可选：工作目录服务能读到会话内切换后的当前目录（缺席时只读会话头，功能不受影响）。
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['workingDirectory'], (cctx) => {
        currentDirectoryOf = (session) => cctx.workingDirectory.get(session)
      })
    }
  } catch (error) {
    currentDirectoryOf = null
    log(`workingDirectory injection failed: ${messageOf(error)}`)
  }

  // 可选：启动时扫一遍 DSH 工作区列表（内存投影 + 每个目录一次 existsSync），
  // 让「所有 git 工作区」在打开面板之前就已经在注册表里。服务缺席时什么都不做。
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['workspaceRegistry'], (cctx) => {
        workspaceListOf = () => cctx.workspaceRegistry.list()
        try {
          scanWorkspaces(registry, log)
        } catch (error) {
          log(`startup workspace scan failed: ${messageOf(error)}`)
        }
      })
    }
  } catch (error) {
    workspaceListOf = null
    log(`workspaceRegistry injection failed: ${messageOf(error)}`)
  }

  // agent/created：零网络、零 git 调用，只判断 `<cwd>/.git` 是否存在（设计稿 §5.1）。
  try {
    if (typeof ctx?.on === 'function') {
      ctx.on('agent/created', (payload) => {
        try {
          const agent = payload !== null && typeof payload === 'object' ? payload.agent : undefined
          collectProject(registry, agent, log)
        } catch (error) {
          log(`agent/created failed: ${messageOf(error)}`)
        }
      })
    }
  } catch (error) {
    log(`agent/created registration failed: ${messageOf(error)}`)
  }

  try {
    registerCommand(ctx, createHandler(config, registry, log))
  } catch (error) {
    log(`command registration failed: ${messageOf(error)}`)
  }
}

// 契约说明（plan §1 只有文本通道）：`remote.commands.execute` 的 result 是 strict schema
// （只承认 kind/text/sourceEventSeq），结构化字段会被丢弃，因此一律不返回 `data`。
// 裸 `/git-board` 只回一行回执文本；`/git-board snapshot` 返回
// `'@@git-board:1@@' + 纯 JSON`（字段 projects/recent/registryUpdatedAt/autoCheck/sync），
// 客户端 `extractCommandPayload`（client.js:481-505）从文本通道解析。
