// git-board 纯逻辑层：git 文本输出解析（零依赖、无 IO、无时间依赖）。

const SHA_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i

function asText(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 解析 `git status --porcelain=v2 --branch`。
 * 只认 `# branch.*` 三行头与普通条目；未知头行（branch.oid 等）忽略。
 * @param {string} text
 * @returns {{branch: string|null, detached: boolean, upstream: string|null, ahead: number|null, behind: number|null, dirty: number}}
 */
export function parseStatusV2(text) {
  const result = {
    branch: null,
    detached: false,
    upstream: null,
    ahead: null,
    behind: null,
    dirty: 0,
  }
  for (const raw of asText(text).split(/\r?\n/)) {
    if (raw.length === 0) continue
    if (raw[0] === '#') {
      const line = raw.slice(1).trim()
      if (line.length === 0) continue
      const space = line.indexOf(' ')
      const key = space === -1 ? line : line.slice(0, space)
      const value = space === -1 ? '' : line.slice(space + 1).trim()
      if (key === 'branch.head') {
        if (value === '(detached)' || value === '') {
          result.detached = true
          result.branch = null
        } else {
          result.detached = false
          result.branch = value
        }
      } else if (key === 'branch.upstream') {
        result.upstream = value.length > 0 ? value : null
      } else if (key === 'branch.ab') {
        const match = /^\+(\d+)\s+-(\d+)$/.exec(value)
        if (match) {
          result.ahead = Number(match[1])
          result.behind = Number(match[2])
        }
      }
      continue
    }
    result.dirty += 1
  }
  return result
}

/**
 * 解析 `git ls-remote --heads <remote> <branch>`：取第一行第一个字段的 40/64 位 SHA。
 * @param {string} text
 * @returns {string|null}
 */
export function parseLsRemote(text) {
  const lines = asText(text).split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (line.length === 0) continue
    const fields = line.split(/\s+/)
    const sha = fields[0]
    return SHA_RE.test(sha) ? sha : null
  }
  return null
}

/**
 * 解析 `%H\t%an\t%ad\t%s` 的 git log 输出；subject 可含 tab。
 * 少于 4 段（被 maxBuffer 裁剪、非 log 输出）的行跳过。
 * @param {string} text
 * @returns {Array<{sha: string, author: string, date: string, subject: string}>}
 */
export function parseLog(text) {
  const commits = []
  for (const raw of asText(text).split(/\r?\n/)) {
    if (raw.length === 0) continue
    const parts = raw.split('\t')
    if (parts.length < 4) continue
    const sha = parts[0].trim()
    if (sha.length === 0) continue
    commits.push({
      sha,
      author: parts[1],
      date: parts[2],
      subject: parts.slice(3).join('\t'),
    })
  }
  return commits
}

/**
 * 解析 `git rev-parse --abbrev-ref --symbolic-full-name @{u}`：trim 后非空即上游名。
 * @param {string} text
 * @returns {string|null}
 */
export function parseUpstream(text) {
  if (typeof text !== 'string') return null
  const value = text.trim()
  return value.length > 0 ? value : null
}
