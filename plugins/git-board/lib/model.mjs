// git-board 纯逻辑层：状态判定、注册表剪枝、按天分桶、排行与近期工作聚合。
// 时间、时区全部由参数注入，保证测试确定性。

const DAY_MS = 86400000

function pad2(value) {
  return value < 10 ? `0${value}` : String(value)
}

function formatDate(year, month, day) {
  return `${year}-${pad2(month)}-${pad2(day)}`
}

function compareText(a, b) {
  // 码点比较，避免依赖宿主 locale 的排序结果。
  return a < b ? -1 : a > b ? 1 : 0
}

function lastPathSegment(value) {
  const trimmed = String(value ?? '').replace(/[\\/]+$/, '')
  if (trimmed.length === 0) return ''
  const parts = trimmed.split(/[\\/]+/)
  return parts[parts.length - 1] || trimmed
}

function parseMs(isoString) {
  const ms = typeof isoString === 'number' ? isoString : Date.parse(isoString)
  return Number.isFinite(ms) ? ms : null
}

// 活跃天数口径：显式注入 tzOffsetMinutes 时与 bucketByDay 共用 dayKey；
// 未注入时沿用提交自带日历日（ISO 前缀），保证既有调用方行为不变。
const ISO_DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})(?:[T ]|$)/

function commitDayKey(date) {
  if (typeof date === 'string') {
    const match = ISO_DATE_PREFIX.exec(date)
    if (match) return match[1]
  }
  return dayKey(date, 0)
}

function activityDayKey(date, tzOffsetMinutes) {
  return Number.isFinite(tzOffsetMinutes) ? dayKey(date, tzOffsetMinutes) : commitDayKey(date)
}

/**
 * 远端状态判定：任一 SHA 缺失为 unknown，相等 fresh，否则 stale。
 * @param {{remoteSha?: string|null, localSha?: string|null}} input
 * @returns {'fresh'|'stale'|'unknown'}
 */
export function decideRemoteState({ remoteSha, localSha } = {}) {
  if (!remoteSha || !localSha) return 'unknown'
  return String(remoteSha) === String(localSha) ? 'fresh' : 'stale'
}

/**
 * 注册表条目归一化：id 优先 realpath，回退 path；name 为 path 末段。
 * @param {{path?: string, realpath?: string|null, seenAt?: number}} input
 * @returns {{id: string, name: string, path: string, lastSeenAt: number}}
 */
export function normalizeProject({ path = '', realpath = null, seenAt = 0 } = {}) {
  const projectPath = typeof path === 'string' ? path : ''
  const id =
    typeof realpath === 'string' && realpath.length > 0 ? realpath : projectPath
  return {
    id,
    name: lastPathSegment(projectPath),
    path: projectPath,
    lastSeenAt: Number.isFinite(seenAt) ? seenAt : 0,
  }
}

/**
 * 会话工作目录：宿主 0.2.x 的 `Session` 不暴露顶层 `cwd`，原始项目目录在
 * `session.header.cwd`（dsh-session `SessionHeader.cwd`）；旧宿主可能只有顶层
 * `session.cwd`，两种形状都读。读不到时返回空串，调用方按「无 cwd」跳过。
 * 纯函数：不读磁盘、不碰命令。
 * @param {{session?: {header?: {cwd?: string}, cwd?: string}}} agent
 * @returns {string}
 */
export function sessionCwdOf(agent) {
  const session = agent !== null && typeof agent === 'object' ? agent.session : undefined
  if (session === null || typeof session !== 'object') return ''
  const header = session.header
  const fromHeader = header !== null && typeof header === 'object' ? header.cwd : undefined
  if (typeof fromHeader === 'string' && fromHeader.trim() !== '') return fromHeader
  const legacy = session.cwd
  return typeof legacy === 'string' && legacy.trim() !== '' ? legacy : ''
}

/**
 * 选一个检查用的远端：upstream 声明的远端优先（存在才取），否则 `origin`，
 * 再否则列表里的第一个。空列表返回空串——调用方据此判定「无远端」，
 * 绝不硬编码一个不存在的 `origin` 去联网。
 * @param {unknown} remotes - `git remote` 的名字列表
 * @param {string} [preferred] - upstream 的远端名
 * @returns {string}
 */
export function pickRemote(remotes, preferred = '') {
  const list = Array.isArray(remotes) ? remotes : []
  if (list.length === 0) return ''
  if (typeof preferred === 'string' && preferred !== '' && list.includes(preferred)) return preferred
  if (list.includes('origin')) return 'origin'
  return typeof list[0] === 'string' ? list[0] : ''
}

/**
 * 注册表剪枝：按 id 去重保留 lastSeenAt 最新，丢弃超期条目，按 lastSeenAt 降序截断。
 * 纯函数：不修改入参。
 * @param {Array<object>} entries
 * @param {{now?: number, maxProjects?: number, retentionDays?: number}} options
 * @returns {Array<object>}
 */
export function pruneRegistry(entries, { now = Date.now(), maxProjects = Infinity, retentionDays = Infinity } = {}) {
  const input = Array.isArray(entries) ? entries : []
  const latest = new Map()
  for (const entry of input) {
    if (!entry || typeof entry !== 'object') continue
    const id = typeof entry.id === 'string' ? entry.id : ''
    if (id.length === 0) continue
    const seenAt = Number.isFinite(entry.lastSeenAt) ? entry.lastSeenAt : 0
    const previous = latest.get(id)
    if (!previous || seenAt > previous.lastSeenAt) {
      latest.set(id, { ...entry, id, lastSeenAt: seenAt })
    }
  }

  let kept = [...latest.values()]
  if (Number.isFinite(now) && Number.isFinite(retentionDays)) {
    const maxAge = retentionDays * DAY_MS
    kept = kept.filter((entry) => now - entry.lastSeenAt <= maxAge)
  }
  kept.sort((a, b) => b.lastSeenAt - a.lastSeenAt || compareText(a.id, b.id))
  if (Number.isFinite(maxProjects) && maxProjects >= 0) {
    kept = kept.slice(0, Math.floor(maxProjects))
  }
  return kept
}

/**
 * 把 ISO 时刻按给定时区偏移换算成 'YYYY-MM-DD'（东八区 = 480）。
 * @param {string} isoString
 * @param {number} tzOffsetMinutes
 * @returns {string|null}
 */
export function dayKey(isoString, tzOffsetMinutes = 0) {
  const ms = parseMs(isoString)
  if (ms === null) return null
  const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0
  const shifted = new Date(ms + offset * 60000)
  return formatDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate())
}

/**
 * 按天分桶：日期升序、连续补 0，最后一天是 now 在给定时区的当天，长度 = windowDays。
 * @param {Array<{projectId: string, date: string}>} commits
 * @param {{windowDays: number, now: number, tzOffsetMinutes: number}} options
 * @returns {Array<{date: string, total: number, byProject: Record<string, number>}>}
 */
export function bucketByDay(commits, { windowDays = 0, now = Date.now(), tzOffsetMinutes = 0 } = {}) {
  const list = Array.isArray(commits) ? commits : []
  const length = Number.isFinite(windowDays) ? Math.max(0, Math.floor(windowDays)) : 0
  if (length === 0) return []
  const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0
  const nowMs = Number.isFinite(now) ? now : Date.now()
  const endKey = dayKey(nowMs, offset)
  if (endKey === null) return []

  const [endYear, endMonth, endDay] = endKey.split('-').map(Number)
  const endShiftedMs = Date.UTC(endYear, endMonth - 1, endDay)
  const buckets = new Map()
  const days = []
  for (let index = length - 1; index >= 0; index -= 1) {
    const shifted = new Date(endShiftedMs - index * DAY_MS)
    const date = formatDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate())
    const bucket = { date, total: 0, byProject: {} }
    buckets.set(date, bucket)
    days.push(bucket)
  }

  for (const commit of list) {
    if (!commit || typeof commit !== 'object') continue
    const key = dayKey(commit.date, offset)
    const bucket = key === null ? undefined : buckets.get(key)
    if (!bucket) continue
    const projectId = commit.projectId == null ? '' : String(commit.projectId)
    bucket.total += 1
    bucket.byProject[projectId] = (bucket.byProject[projectId] || 0) + 1
  }
  return days
}

/**
 * 项目活跃度：commits 降序，同数按 name 升序。registry 内零提交项目也保留。
 * @param {Array<{projectId: string, projectName?: string, date: string}>} commits
 * @param {Array<{id?: string, projectId?: string, name?: string}>} projects
 * @param {number} [tzOffsetMinutes] 显式传入时按该时区计活跃天数（与 bucketByDay 同口径）；省略时沿用提交自带日历日。
 * @returns {Array<{projectId: string, name: string, commits: number, activeDays: number, lastCommitAt: string|null}>}
 */
export function projectActivity(commits, projects, tzOffsetMinutes) {
  const list = Array.isArray(commits) ? commits : []
  const registry = Array.isArray(projects) ? projects : []
  const meta = new Map()
  for (const project of registry) {
    if (!project || typeof project !== 'object') continue
    const rawId = project.projectId ?? project.id ?? project.path
    if (rawId == null) continue
    const projectId = String(rawId)
    if (!meta.has(projectId)) {
      meta.set(projectId, {
        name: project.name != null ? String(project.name) : projectId,
      })
    }
  }

  const stats = new Map()
  for (const commit of list) {
    if (!commit || typeof commit !== 'object' || commit.projectId == null) continue
    const projectId = String(commit.projectId)
    // 有注册表时忽略表外项目；注册表为空时从提交反推项目。
    if (meta.size > 0 && !meta.has(projectId)) continue
    if (!meta.has(projectId)) {
      meta.set(projectId, {
        name: commit.projectName != null ? String(commit.projectName) : projectId,
      })
    }
    const ms = parseMs(commit.date)
    if (ms === null) continue
    const key = activityDayKey(commit.date, tzOffsetMinutes)
    const stat = stats.get(projectId) || { commits: 0, days: new Set(), lastCommitAt: null, lastMs: -Infinity }
    stat.commits += 1
    if (key !== null) stat.days.add(key)
    if (ms >= stat.lastMs) {
      stat.lastMs = ms
      stat.lastCommitAt = String(commit.date)
    }
    stats.set(projectId, stat)
  }

  const rows = []
  for (const [projectId, info] of meta) {
    const stat = stats.get(projectId)
    rows.push({
      projectId,
      name: info.name,
      commits: stat ? stat.commits : 0,
      activeDays: stat ? stat.days.size : 0,
      lastCommitAt: stat ? stat.lastCommitAt : null,
    })
  }
  rows.sort((a, b) => b.commits - a.commits || compareText(a.name, b.name) || compareText(a.projectId, b.projectId))
  return rows
}

/**
 * 构造近期工作快照（字段见设计稿 §4 RecentWork）。
 * @param {{commits: Array<object>, projects: Array<object>, windowDays: number, now: number, tzOffsetMinutes: number, maxTimeline: number}} input
 * @returns {{windowDays: number, since: string, days: Array<object>, projects: Array<object>, totalCommits: number, activeProjects: number, timeline: Array<object>}}
 */
export function buildRecentWork({
  commits,
  projects,
  windowDays = 14,
  now = Date.now(),
  tzOffsetMinutes = 0,
  maxTimeline = Infinity,
} = {}) {
  const list = Array.isArray(commits) ? commits : []
  const registry = Array.isArray(projects) ? projects : []
  const length = Number.isFinite(windowDays) && windowDays > 0 ? Math.floor(windowDays) : 14
  const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0
  const nowMs = Number.isFinite(now) ? now : Date.now()

  const days = bucketByDay(list, { windowDays: length, now: nowMs, tzOffsetMinutes: offset })
  if (days.length === 0) {
    return {
      windowDays: length,
      since: new Date(nowMs).toISOString(),
      days,
      projects: projectActivity([], registry, offset),
      totalCommits: 0,
      activeProjects: 0,
      timeline: [],
    }
  }

  const [startYear, startMonth, startDay] = days[0].date.split('-').map(Number)
  const sinceMs = Date.UTC(startYear, startMonth - 1, startDay) - offset * 60000
  const since = new Date(sinceMs).toISOString()

  const inWindow = []
  for (const commit of list) {
    if (!commit || typeof commit !== 'object') continue
    const ms = parseMs(commit.date)
    if (ms === null || ms < sinceMs || ms > nowMs) continue
    inWindow.push({ commit, ms })
  }

  const projectRows = projectActivity(
    inWindow.map(({ commit }) => commit),
    registry,
    offset,
  )
  const nameById = new Map()
  for (const project of registry) {
    if (!project || typeof project !== 'object') continue
    const rawId = project.projectId ?? project.id ?? project.path
    if (rawId == null) continue
    if (project.name != null) nameById.set(String(rawId), String(project.name))
  }

  const limit = Number.isFinite(maxTimeline) ? Math.max(0, Math.floor(maxTimeline)) : Infinity
  const timeline = inWindow
    .slice()
    .sort((a, b) => b.ms - a.ms || compareText(String(a.commit.sha ?? ''), String(b.commit.sha ?? '')))
    .slice(0, limit === Infinity ? undefined : limit)
    .map(({ commit }) => {
      const projectId = commit.projectId == null ? '' : String(commit.projectId)
      const projectName =
        commit.projectName ?? nameById.get(projectId) ?? projectId
      return {
        projectId,
        projectName,
        sha: commit.sha,
        subject: commit.subject,
        author: commit.author,
        date: commit.date,
      }
    })

  return {
    windowDays: length,
    since,
    days,
    projects: projectRows,
    totalCommits: inWindow.length,
    activeProjects: projectRows.filter((row) => row.commits > 0).length,
    timeline,
  }
}
