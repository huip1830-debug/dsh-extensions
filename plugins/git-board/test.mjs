// git-board 离线回归测试：node:test + node:assert，零网络、零 DSH、零第三方依赖。
// 每个用例输出一行 PASS/FAIL，末行输出 `fail 0`。

import { test } from 'node:test'
import assert from 'node:assert'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseStatusV2, parseLsRemote, parseLog, parseUpstream } from './lib/parse.mjs'
import {
  decideRemoteState,
  normalizeProject,
  pickRemote,
  pruneRegistry,
  dayKey,
  bucketByDay,
  projectActivity,
  buildRecentWork,
  sessionCwdOf,
} from './lib/model.mjs'
import { readRegistry, writeRegistry } from './lib/store.mjs'
import { apply } from './plugin.mjs'

// --- client.js pure helpers ------------------------------------------------
//
// client.js is a hand-written lazy-CJS registration script: at load time it
// calls `window.__ModuleLoader__.load({ id, factory })` and gets `react` /
// `react-dom` from the loader's seed table. In Node we stand up the same shape
// as a stub, hand the factory a `createRequire`-backed require with minimal
// React seeds, and keep the exports object the factory returns. A load failure
// must fail the run loudly instead of silently skipping the pure-helper cases.
const nodeRequire = createRequire(import.meta.url)

const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props === null || props === undefined ? {} : props, children }
  },
  Fragment: Symbol('React.Fragment'),
  useEffect() {},
  useRef(value) {
    return { current: value }
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
}
const ReactDOMStub = {
  createPortal(element) {
    return element
  },
}

let clientExports
try {
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        if (definition === null || typeof definition !== 'object' || typeof definition.factory !== 'function') {
          throw new TypeError('client.js called __ModuleLoader__.load without a factory')
        }
        clientExports = definition.factory((specifier) => {
          if (specifier === 'react') return ReactStub
          if (specifier === 'react-dom') return ReactDOMStub
          return nodeRequire(specifier)
        })
      },
    },
  }
  await import('./client.js')
} catch (error) {
  console.log('FAIL load plugins/git-board/client.js')
  console.log(error && error.stack ? error.stack : String(error))
  throw error
} finally {
  delete globalThis.window
}

if (clientExports === null || typeof clientExports !== 'object'
  || clientExports.pure === null || typeof clientExports.pure !== 'object') {
  throw new Error('plugins/git-board/client.js did not expose exports.pure; pure-helper regressions cannot run')
}
const pure = clientExports.pure

const DAY_MS = 86400000
const TZ_CN = 480
let passCount = 0
let failCount = 0

function check(name, fn) {
  test(name, async () => {
    try {
      await fn()
      passCount += 1
      console.log(`PASS ${name}`)
    } catch (error) {
      failCount += 1
      console.log(`FAIL ${name}`)
      throw error
    }
  })
}

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_64 = 'c'.repeat(64)

// 1. status v2 -------------------------------------------------------------

check('status v2 parses branch/upstream/ahead/behind/dirty', () => {
  const text = [
    '# branch.oid 1111111111111111111111111111111111111111',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -3',
    '1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb src/a.mjs',
    '? scratch.txt',
    '',
  ].join('\n')
  const status = parseStatusV2(text)
  assert.equal(status.branch, 'main')
  assert.equal(status.detached, false)
  assert.equal(status.upstream, 'origin/main')
  assert.equal(status.ahead, 2)
  assert.equal(status.behind, 3)
  assert.equal(status.dirty, 2)
})

check('status v2 without upstream leaves ahead/behind null', () => {
  const text = ['# branch.oid 1111111111111111111111111111111111111111', '# branch.head feature/x'].join('\r\n')
  const status = parseStatusV2(text)
  assert.equal(status.branch, 'feature/x')
  assert.equal(status.detached, false)
  assert.equal(status.upstream, null)
  assert.equal(status.ahead, null)
  assert.equal(status.behind, null)
  assert.equal(status.dirty, 0)
  assert.equal(parseStatusV2('').branch, null)
  assert.equal(parseStatusV2('').dirty, 0)
})

check('status v2 detects detached HEAD', () => {
  const text = ['# branch.oid 1111111111111111111111111111111111111111', '# branch.head (detached)', '? x'].join('\n')
  const status = parseStatusV2(text)
  assert.equal(status.detached, true)
  assert.equal(status.branch, null)
  assert.equal(status.upstream, null)
  assert.equal(status.dirty, 1)
})

// 2. ls-remote -------------------------------------------------------------

check('ls-remote parses a 40/64 hex sha and rejects junk', () => {
  assert.equal(parseLsRemote(`${SHA_A}\trefs/heads/main\n`), SHA_A)
  assert.equal(parseLsRemote(`${SHA_64}\trefs/heads/main`), SHA_64)
  assert.equal(parseLsRemote(`${SHA_A}\trefs/heads/main\n${SHA_B}\trefs/heads/next\n`), SHA_A)
  assert.equal(parseLsRemote(''), null)
  assert.equal(parseLsRemote('   \n\t\n'), null)
  assert.equal(parseLsRemote('fatal: could not read from remote repository'), null)
  assert.equal(parseLsRemote('deadbeef\trefs/heads/main'), null)
})

check('decideRemoteState returns fresh for equal shas, stale for differs, unknown when missing', () => {
  assert.equal(decideRemoteState({ remoteSha: SHA_A, localSha: SHA_A }), 'fresh')
  assert.equal(decideRemoteState({ remoteSha: SHA_A, localSha: SHA_B }), 'stale')
  assert.equal(decideRemoteState({ remoteSha: null, localSha: SHA_A }), 'unknown')
  assert.equal(decideRemoteState({ remoteSha: SHA_A, localSha: '' }), 'unknown')
  assert.equal(decideRemoteState({ remoteSha: SHA_A }), 'unknown')
  assert.equal(decideRemoteState({}), 'unknown')
  assert.equal(decideRemoteState(), 'unknown')
})

check('normalizeProject prefers realpath, falls back to path and takes the last segment as name', () => {
  const winPath = 'C:\\work\\alpha\\'
  const winReal = 'C:\\real\\alpha'
  assert.deepEqual(normalizeProject({ path: winPath, realpath: winReal, seenAt: 7 }), {
    id: winReal,
    name: 'alpha',
    path: winPath,
    lastSeenAt: 7,
  })
  const posixPath = '/srv/repos/beta/'
  assert.deepEqual(normalizeProject({ path: posixPath, realpath: null, seenAt: 3 }), {
    id: posixPath,
    name: 'beta',
    path: posixPath,
    lastSeenAt: 3,
  })
  assert.deepEqual(normalizeProject({ path: '/srv/repos/beta' }), {
    id: '/srv/repos/beta',
    name: 'beta',
    path: '/srv/repos/beta',
    lastSeenAt: 0,
  })
  assert.equal(normalizeProject({}).id, '')
  assert.equal(normalizeProject({}).name, '')
})

// 3. log -------------------------------------------------------------------

check('log parses multiple lines, keeps tabs in subject, skips empty and truncated', () => {
  const text = [
    `${SHA_A}\tAlice\t2026-12-01T10:00:00+08:00\tfeat: first`,
    `${SHA_B}\tBob\t2026-12-02T09:30:00+08:00\tfix: subject\twith\ttabs`,
    '',
    'truncated line without all fields',
  ].join('\n')
  const commits = parseLog(text)
  assert.equal(commits.length, 2)
  assert.deepEqual(commits[0], {
    sha: SHA_A,
    author: 'Alice',
    date: '2026-12-01T10:00:00+08:00',
    subject: 'feat: first',
  })
  assert.equal(commits[1].subject, 'fix: subject\twith\ttabs')
  assert.deepEqual(parseLog(''), [])
  assert.deepEqual(parseLog('onlysha\tauthor\t2026-12-01'), [])
})

check('upstream parser trims and treats empty as null', () => {
  assert.equal(parseUpstream('origin/main\n'), 'origin/main')
  assert.equal(parseUpstream('  upstream/main  '), 'upstream/main')
  assert.equal(parseUpstream(''), null)
  assert.equal(parseUpstream('   \n'), null)
})

// 4. pruneRegistry ---------------------------------------------------------

check('pruneRegistry dedupes by newest, drops expired, sorts and truncates', () => {
  const now = 1_000 * DAY_MS
  const entries = [
    { id: 'a', name: 'a', path: 'a', lastSeenAt: now - 10 * DAY_MS },
    { id: 'a', name: 'a', path: 'a', lastSeenAt: now - 1 * DAY_MS },
    { id: 'b', name: 'b', path: 'b', lastSeenAt: now - 2 * DAY_MS },
    { id: 'c', name: 'c', path: 'c', lastSeenAt: now - 31 * DAY_MS },
    { id: 'd', name: 'd', path: 'd', lastSeenAt: now - 30 * DAY_MS },
  ]
  const pruned = pruneRegistry(entries, { now, maxProjects: 10, retentionDays: 30 })
  assert.deepEqual(pruned.map((entry) => entry.id), ['a', 'b', 'd'])
  assert.equal(pruned[0].lastSeenAt, now - DAY_MS)
  assert.equal(entries.length, 5, 'input must not be mutated')

  assert.deepEqual(
    pruneRegistry(entries, { now, maxProjects: 2, retentionDays: 30 }).map((entry) => entry.id),
    ['a', 'b'],
  )
  assert.deepEqual(pruneRegistry([], { now, maxProjects: 12, retentionDays: 30 }), [])
  assert.deepEqual(pruneRegistry(null, { now, maxProjects: 12, retentionDays: 30 }), [])
  assert.deepEqual(pruneRegistry(entries, { now, maxProjects: 0, retentionDays: 30 }), [])
})

// 5. dayKey / bucketByDay --------------------------------------------------

check('dayKey maps UTC instants into the injected timezone', () => {
  assert.equal(dayKey('2026-11-30T16:30:00.000Z', TZ_CN), '2026-12-01')
  assert.equal(dayKey('2026-12-01T15:59:59.000Z', TZ_CN), '2026-12-01')
  assert.equal(dayKey('2026-12-01T16:00:00.000Z', TZ_CN), '2026-12-02')
  assert.equal(dayKey('2026-12-01T16:00:00.000Z', 0), '2026-12-01')
  assert.equal(dayKey('not-a-date', TZ_CN), null)
})

check('bucketByDay is ascending, zero-filled, cross-month and tz-aware', () => {
  const now = Date.parse('2026-12-02T04:00:00.000Z') // 东八区 2026-12-02 12:00
  const commits = [
    { projectId: 'p1', date: '2026-11-30T16:30:00.000Z' }, // 东八区 12-01 00:30
    { projectId: 'p1', date: '2026-12-01T03:00:00.000Z' }, // 东八区 12-01 11:00
    { projectId: 'p2', date: '2026-12-02T01:00:00.000Z' }, // 东八区 12-02 09:00
    { projectId: 'p2', date: '2026-11-01T00:00:00.000Z' }, // 窗口外
  ]
  const days = bucketByDay(commits, { windowDays: 4, now, tzOffsetMinutes: TZ_CN })
  assert.deepEqual(days.map((day) => day.date), ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'])
  assert.deepEqual(days.map((day) => day.total), [0, 0, 2, 1])
  assert.deepEqual(days[2].byProject, { p1: 2 })
  assert.deepEqual(days[3].byProject, { p2: 1 })
  assert.deepEqual(days[0].byProject, {})

  const empty = bucketByDay([], { windowDays: 7, now, tzOffsetMinutes: TZ_CN })
  assert.equal(empty.length, 7)
  assert.deepEqual(empty.map((day) => day.total), [0, 0, 0, 0, 0, 0, 0])
  assert.equal(empty[6].date, '2026-12-02')
})

// 6. projectActivity -------------------------------------------------------

check('projectActivity sorts by commits then name and computes active days', () => {
  const projects = [
    { id: 'p1', name: 'alpha' },
    { id: 'p2', name: 'beta' },
    { id: 'p3', name: 'aardvark' },
    { id: 'p4', name: 'gamma' },
  ]
  const commits = [
    { projectId: 'p1', projectName: 'alpha', sha: '1', date: '2026-12-01T01:00:00.000Z' },
    { projectId: 'p1', projectName: 'alpha', sha: '2', date: '2026-12-01T05:00:00.000Z' },
    { projectId: 'p1', projectName: 'alpha', sha: '3', date: '2026-12-02T01:00:00.000Z' },
    { projectId: 'p2', projectName: 'beta', sha: '4', date: '2026-12-01T09:00:00+08:00' },
    { projectId: 'p2', projectName: 'beta', sha: '5', date: '2026-12-02T00:30:00+08:00' },
    { projectId: 'p3', projectName: 'aardvark', sha: '6', date: '2026-12-01T02:00:00.000Z' },
    { projectId: 'p3', projectName: 'aardvark', sha: '7', date: '2026-12-02T00:00:00.000Z' },
  ]
  const rows = projectActivity(commits, projects)
  assert.deepEqual(rows.map((row) => row.projectId), ['p1', 'p3', 'p2', 'p4'])
  assert.deepEqual(rows[0], {
    projectId: 'p1',
    name: 'alpha',
    commits: 3,
    activeDays: 2,
    lastCommitAt: '2026-12-02T01:00:00.000Z',
  })
  assert.equal(rows[1].name, 'aardvark')
  assert.equal(rows[1].commits, 2)
  assert.equal(rows[1].activeDays, 2)
  assert.equal(rows[1].lastCommitAt, '2026-12-02T00:00:00.000Z')
  // 两条 +08:00 提交在 UTC 同一天、在提交自带日历上跨天：activeDays 取日历日 = 2。
  assert.equal(rows[2].activeDays, 2)
  assert.equal(rows[2].lastCommitAt, '2026-12-02T00:30:00+08:00')
  assert.deepEqual(rows[3], {
    projectId: 'p4',
    name: 'gamma',
    commits: 0,
    activeDays: 0,
    lastCommitAt: null,
  })
})

check('projectActivity counts active days in the injected timezone', () => {
  const projects = [{ id: 'p1', name: 'alpha' }]
  const commits = [
    { projectId: 'p1', projectName: 'alpha', sha: '1', date: '2026-12-01T20:00:00.000Z' }, // 东八区 12-02
    { projectId: 'p1', projectName: 'alpha', sha: '2', date: '2026-12-01T10:00:00.000Z' }, // 东八区 12-01
  ]
  // UTC 同一天，东八区跨两天：与 bucketByDay 同一时区口径。
  assert.equal(projectActivity(commits, projects, 0)[0].activeDays, 1)
  const cn = projectActivity(commits, projects, TZ_CN)
  assert.equal(cn[0].activeDays, 2)
  assert.equal(cn[0].commits, 2)
  assert.equal(cn[0].lastCommitAt, '2026-12-01T20:00:00.000Z')
})

// 7. buildRecentWork -------------------------------------------------------

check('buildRecentWork reports totals, since and a sorted truncated timeline', () => {
  const now = Date.parse('2026-12-02T04:00:00.000Z') // 东八区 2026-12-02 12:00
  const projects = [
    { id: 'p1', name: 'alpha' },
    { id: 'p2', name: 'beta' },
  ]
  const commits = [
    { projectId: 'p1', projectName: 'alpha', sha: 'a1', subject: 'older', author: 'A', date: '2026-12-01T02:00:00.000Z' },
    { projectId: 'p1', projectName: 'alpha', sha: 'a2', subject: 'newer', author: 'A', date: '2026-12-02T01:00:00.000Z' },
    { projectId: 'p2', projectName: 'beta', sha: 'b1', subject: 'beta work', author: 'B', date: '2026-11-30T03:00:00.000Z' },
    { projectId: 'p2', projectName: 'beta', sha: 'b0', subject: 'outside window', author: 'B', date: '2026-11-01T03:00:00.000Z' },
  ]
  const recent = buildRecentWork({
    commits,
    projects,
    windowDays: 3,
    now,
    tzOffsetMinutes: TZ_CN,
    maxTimeline: 2,
  })
  assert.equal(recent.windowDays, 3)
  assert.equal(recent.since, '2026-11-29T16:00:00.000Z')
  assert.deepEqual(recent.days.map((day) => day.date), ['2026-11-30', '2026-12-01', '2026-12-02'])
  assert.equal(recent.totalCommits, 3)
  assert.equal(recent.activeProjects, 2)
  assert.deepEqual(recent.projects.map((row) => [row.projectId, row.commits]), [['p1', 2], ['p2', 1]])
  assert.equal(recent.timeline.length, 2)
  assert.deepEqual(recent.timeline.map((entry) => entry.sha), ['a2', 'a1'])
  assert.equal(recent.timeline[0].projectName, 'alpha')
  assert.equal(recent.timeline[0].subject, 'newer')

  const quiet = buildRecentWork({ commits: [], projects, windowDays: 7, now, tzOffsetMinutes: TZ_CN, maxTimeline: 3 })
  assert.equal(quiet.totalCommits, 0)
  assert.equal(quiet.activeProjects, 0)
  assert.equal(quiet.days.length, 7)
  assert.deepEqual(quiet.timeline, [])
  assert.equal(quiet.projects.length, 2)
})

check('buildRecentWork forwards tzOffsetMinutes into day buckets and active days', () => {
  const now = Date.parse('2026-12-02T04:00:00.000Z') // 东八区 2026-12-02 12:00
  const projects = [{ id: 'p1', name: 'alpha' }]
  const commits = [
    { projectId: 'p1', projectName: 'alpha', sha: '1', date: '2026-12-01T20:00:00.000Z' }, // 东八区 12-02
    { projectId: 'p1', projectName: 'alpha', sha: '2', date: '2026-12-01T10:00:00.000Z' }, // 东八区 12-01
  ]
  const cn = buildRecentWork({ commits, projects, windowDays: 3, now, tzOffsetMinutes: TZ_CN })
  assert.deepEqual(cn.days.map((day) => day.total), [0, 1, 1])
  assert.equal(cn.projects[0].activeDays, 2)

  const utc = buildRecentWork({ commits, projects, windowDays: 3, now, tzOffsetMinutes: 0 })
  assert.deepEqual(utc.days.map((day) => day.total), [0, 2, 0])
  assert.equal(utc.projects[0].activeDays, 1)
  // 两种口径下总提交数一致，仅按天分布不同。
  assert.equal(cn.totalCommits, utc.totalCommits)
})

// 8. store -----------------------------------------------------------------

check('store round-trips atomically, tolerates bad JSON and reports write failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'git-board-test-'))
  try {
    const file = join(dir, 'nested', 'registry.json')
    const entries = [{ id: '/repo/a', name: 'a', path: '/repo/a', lastSeenAt: 123 }]
    assert.deepEqual(writeRegistry(file, entries), { ok: true })
    assert.deepEqual(readRegistry(file), entries)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), entries)

    const badFile = join(dir, 'bad.json')
    writeFileSync(badFile, '{ not json', 'utf8')
    assert.deepEqual(readRegistry(badFile), [])
    assert.deepEqual(readRegistry(join(dir, 'missing.json')), [])

    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'i am a file', 'utf8')
    const failure = writeRegistry(join(blocker, 'registry.json'), entries)
    assert.equal(failure.ok, false)
    assert.equal(typeof failure.reason, 'string')
    assert.ok(failure.reason.length > 0)

    // 目标路径是目录时 rename 失败，也不抛异常。
    mkdirSync(join(dir, 'as-dir.json'))
    const dirTarget = writeRegistry(join(dir, 'as-dir.json'), entries)
    assert.equal(dirTarget.ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 9. client.js pure helpers ------------------------------------------------

check('SNAPSHOT_LINE is the /git-board snapshot data entry', () => {
  assert.equal(pure.SNAPSHOT_LINE, '/git-board snapshot')
})

check('sessionKeyOf keeps a real session id and returns undefined for missing ids', () => {
  // New semantics (client.js:395-397): a missing SessionId no longer collapses
  // into a page-wide global bucket; each seat without a key skips the
  // session-scoped maps instead.
  assert.equal(pure.sessionKeyOf('s1'), 's1')
  assert.equal(pure.sessionKeyOf(undefined), undefined)
  assert.equal(pure.sessionKeyOf(''), undefined)
})

check('isUnsupportedOutcome separates an absent command from ordinary failures', () => {
  assert.equal(pure.isUnsupportedOutcome({ reason: 'unsupported' }), true)
  assert.equal(pure.isUnsupportedOutcome({ reason: 'no-service' }), false)
  assert.equal(pure.isUnsupportedOutcome({ reason: 'unknown-command' }), true)
  assert.equal(pure.isUnsupportedOutcome({ detail: 'unknown command: x' }), true)
})

check('syncCommandsOf previews --autostash only when autostash is enabled', () => {
  const project = { id: '/p', name: 'p', branch: 'main', upstream: 'origin/main' }
  const noStash = pure.syncCommandsOf(project, false)
  assert.equal(noStash.fetch, 'git fetch origin --prune')
  assert.equal(noStash.pull, 'git pull --rebase origin main')
  assert.doesNotMatch(noStash.pull, /--autostash/)
  const stash = pure.syncCommandsOf(project, true)
  assert.equal(stash.fetch, 'git fetch origin --prune')
  assert.equal(stash.pull, 'git pull --rebase --autostash origin main')
  assert.match(stash.pull, /--autostash/)
})

check('normalizeSnapshot passes autoCheck and sync through', () => {
  const normalized = pure.normalizeSnapshot({
    projects: [],
    autoCheck: false,
    sync: { enabled: false, autostash: true },
  })
  assert.deepEqual(normalized.projects, [])
  assert.equal(normalized.autoCheck, false)
  assert.deepEqual(normalized.sync, { enabled: false, autostash: true })
  // Absent fields stay absent instead of being invented.
  const bare = pure.normalizeSnapshot({ recent: {} })
  assert.equal(bare.autoCheck, undefined)
  assert.equal(bare.sync, undefined)
  assert.equal(pure.normalizeSnapshot(null), undefined)
})

// 10. Host 采集：会话 cwd → 注册表 -----------------------------------------
//
// 宿主 0.3 的 Session 只在 `session.header.cwd` 暴露原始项目目录（顶层没有 `cwd`）。
// 本节只读会话头：顶层 `session.cwd` 是 0.2 旧形状，不再回退；0.1.0 只读顶层的
// 采集回归由这一节覆盖。

function fakeCtx(workspaces = []) {
  const listeners = new Map()
  const cleanups = []
  const commands = []
  const workspaceList = () => workspaces
  const ctx = {
    on(name, listener) {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
    inject(names, callback) {
      if (Array.isArray(names) && names.includes('commands')) {
        callback({
          commands: {
            register(definition) {
              commands.push(definition)
              return () => {}
            },
          },
          effect(fn) {
            return fn === undefined ? undefined : fn()
          },
        })
      }
      if (Array.isArray(names) && names.includes('workspaceRegistry')) {
        callback({ workspaceRegistry: { list: workspaceList } })
      }
      // `workingDirectory` 缺席：正好覆盖「只读会话头」的降级路径。
      return () => {}
    },
  }
  return {
    ctx,
    commands,
    emit(name, payload) {
      const listener = listeners.get(name)
      if (typeof listener === 'function') listener(payload)
    },
    dispose() {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
  }
}

/** 把 tmpdir 指到一次性目录，让注册表落进测试沙箱；结束时恢复环境变量。 */
async function inSandbox(fn) {
  const root = mkdtempSync(join(tmpdir(), 'git-board-case-'))
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR }
  for (const key of Object.keys(saved)) process.env[key] = root
  try {
    return await fn(root)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
}

function makeRepo(root, name) {
  const dir = join(root, name)
  mkdirSync(join(dir, '.git'), { recursive: true })
  return dir
}

check('sessionCwdOf reads only session.header.cwd and ignores the legacy top-level cwd', () => {
  assert.equal(sessionCwdOf({ session: { header: { cwd: '/repo' }, cwd: '/legacy' } }), '/repo')
  assert.equal(sessionCwdOf({ session: { cwd: '/legacy' } }), '')
  assert.equal(sessionCwdOf({ session: { header: {} } }), '')
  assert.equal(sessionCwdOf({ session: null }), '')
  assert.equal(sessionCwdOf({}), '')
  assert.equal(sessionCwdOf(undefined), '')
})

check('agent/created collects the repo recorded at session.header.cwd', async () => {
  await inSandbox(async (root) => {
    const repo = makeRepo(root, 'repo')
    const app = fakeCtx()
    apply(app.ctx, { log: false })
    app.emit('agent/created', { agent: { session: { header: { cwd: repo } } }, source: 'startup' })
    app.dispose()
    const registry = readRegistry(join(root, 'git-board', 'registry.json'))
    assert.equal(registry.length, 1)
    assert.equal(registry[0].path, repo)
  })
})

check('agent/created ignores a legacy session.cwd-only shape and skips non-repos', async () => {
  await inSandbox(async (root) => {
    const legacy = makeRepo(root, 'legacy-repo')
    const plain = join(root, 'plain')
    mkdirSync(plain, { recursive: true })
    const app = fakeCtx()
    apply(app.ctx, { log: false })
    app.emit('agent/created', { agent: { session: { cwd: legacy } }, source: 'startup' })
    app.emit('agent/created', { agent: { session: { header: { cwd: plain } } }, source: 'startup' })
    app.emit('agent/created', { agent: { session: {} }, source: 'startup' })
    app.emit('agent/created', {})
    app.dispose()
    const registry = readRegistry(join(root, 'git-board', 'registry.json'))
    assert.deepEqual(registry, [])
    assert.equal(registry.some((entry) => entry.path === legacy), false)
  })
})

check('the snapshot command collects the calling session repo without agent/created', async () => {
  await inSandbox(async (root) => {
    const repo = makeRepo(root, 'opened-later')
    const app = fakeCtx()
    apply(app.ctx, { log: false })
    const definition = app.commands[0]
    assert.equal(definition.name, 'git-board')
    const outcome = await definition.handler({
      rawInput: ' snapshot',
      agent: { session: { header: { cwd: repo } } },
    })
    assert.equal(outcome.kind, 'success')
    assert.ok(outcome.text.startsWith('@@git-board:1@@'))
    const payload = JSON.parse(outcome.text.slice('@@git-board:1@@'.length))
    assert.equal(payload.projects.length, 1)
    assert.equal(payload.projects[0].path, repo)
    app.dispose()
    const registry = readRegistry(join(root, 'git-board', 'registry.json'))
    assert.equal(registry.length, 1)
    assert.equal(registry[0].path, repo)
    assert.equal(existsSync(join(repo, '.git')), true)
  })
})

check('the startup scan collects every git workspace from workspaceRegistry', async () => {
  await inSandbox(async (root) => {
    const repoA = makeRepo(root, 'ws-a')
    const repoB = makeRepo(root, 'ws-b')
    const plain = join(root, 'ws-plain')
    mkdirSync(plain, { recursive: true })
    const app = fakeCtx([
      { path: repoA },
      { path: repoB },
      { path: plain },
      { path: join(root, 'missing') },
      null,
      {},
    ])
    apply(app.ctx, { log: false })
    app.dispose()
    const registry = readRegistry(join(root, 'git-board', 'registry.json'))
    assert.deepEqual(registry.map((entry) => entry.path).sort(), [repoA, repoB].sort())
  })
})

check('opening the panel rescans workspaces added after startup', async () => {
  await inSandbox(async (root) => {
    const repoA = makeRepo(root, 'ws-a')
    const repoB = makeRepo(root, 'ws-b')
    const workspaces = [{ path: repoA }]
    const app = fakeCtx(workspaces)
    apply(app.ctx, { log: false })
    workspaces.push({ path: repoB })
    const definition = app.commands[0]
    const outcome = await definition.handler({ rawInput: ' snapshot', agent: { session: {} } })
    assert.equal(outcome.kind, 'success')
    const payload = JSON.parse(outcome.text.slice('@@git-board:1@@'.length))
    assert.deepEqual(payload.projects.map((row) => row.path).sort(), [repoA, repoB].sort())
    app.dispose()
    const registry = readRegistry(join(root, 'git-board', 'registry.json'))
    assert.deepEqual(registry.map((entry) => entry.path).sort(), [repoA, repoB].sort())
  })
})

// 11. 远端选择与本地化同步 ------------------------------------------------

check('pickRemote prefers the upstream remote, then origin, then the first remote', () => {
  assert.equal(pickRemote(['upstream', 'origin'], 'upstream'), 'upstream')
  assert.equal(pickRemote(['upstream', 'origin'], 'missing'), 'origin')
  assert.equal(pickRemote(['a', 'b'], 'missing'), 'a')
  assert.equal(pickRemote(['a'], ''), 'a')
  // 空列表是「没有远端」：绝不硬编码 origin 去联网（本地仓库的失败来源）。
  assert.equal(pickRemote([], 'origin'), '')
  assert.equal(pickRemote(undefined, 'origin'), '')
  assert.equal(pickRemote('origin', 'origin'), '')
})

check('locale/*.json mirrors the inline dictionaries key by key', () => {
  for (const lang of ['zh', 'en']) {
    const file = JSON.parse(readFileSync(new URL(`./locale/${lang}.json`, import.meta.url), 'utf8'))
    const inline = clientExports.dictionaries[lang]
    assert.deepEqual(Object.keys(file.ui).sort(), Object.keys(inline).sort(), `${lang}: key sets differ`)
    for (const [key, value] of Object.entries(inline)) {
      assert.equal(file.ui[key], value, `${lang}.${key}`)
    }
  }
})

// 12. 客户端入口与弹层尺寸 ------------------------------------------------
check('client registers the board icon in the session header and the blank-session hero row', () => {
  const registered = []
  const fakeCtx = {
    slots: {
      inject(name, factory) {
        return factory()
      },
      register(definition) {
        registered.push(definition.name)
        return () => {}
      },
    },
    locale: { register() { return () => {} } },
    effect(callback) { return callback() },
    on() { return () => {} },
  }
  clientExports.apply(fakeCtx)
  // A blank Session hides the header chrome (host `hideChrome`), so the header
  // seat disappears there; the hero row is the only seat rendered in that state.
  assert.deepEqual(registered, ['conversation.session.header.utilities', 'conversation.hero.options'])
})

check('the board panel sizes itself against the viewport instead of a fixed box', () => {
  const lines = clientExports.pure.DIALOG_CSS.split('\n')
  const panel = lines.find((line) => line.startsWith('.gb-panel{'))
  assert.ok(panel !== undefined, 'DIALOG_CSS must carry a .gb-panel rule')
  assert.match(panel, /width:min\(1680px,96vw\)/)
  assert.match(panel, /height:min\(1080px,90vh\)/)
})

check('the primary button uses the foreground token that flips with its fill', () => {
  // `--dsw-alias-label-on-color` is white in both themes, while the dark theme's
  // primary fill is near-white (bluish-50), so that pairing renders white on white.
  const lines = clientExports.pure.DIALOG_CSS.split('\n')
  const primary = lines.filter((line) => line.startsWith('.gb-btnPrimary'))
  assert.equal(primary.length, 2, 'DIALOG_CSS must carry exactly two .gb-btnPrimary rules')
  for (const line of primary) assert.match(line, /--dsw-alias-label-primary-foreground/)
  assert.ok(
    !clientExports.pure.DIALOG_CSS.includes('--dsw-alias-label-on-color'),
    'DIALOG_CSS must not use the always-white --dsw-alias-label-on-color token',
  )
})

check('error text uses a token the host theme actually defines', () => {
  const css = clientExports.pure.DIALOG_CSS
  const lines = css.split('\n')
  assert.ok(!css.includes('--dsw-alias-label-error'), 'the host defines no --dsw-alias-label-error token')
  for (const selector of ['.gb-banner{', '.gb-error{']) {
    const line = lines.find((candidate) => candidate.startsWith(selector))
    assert.ok(line !== undefined, `DIALOG_CSS must carry a ${selector} rule`)
    assert.match(line, /--dsw-alias-state-error-primary/)
  }
})

// 13. 工作区跳转（「打开」按钮的数据面） ------------------------------------
//
// 按钮的 DOM 行为只能靠宿主冒烟；这里覆盖可离线判定的三层：纯匹配函数、
// apply 组装的 navigator 桥（服务缺席 / 未匹配 / 成功 / 异常），以及 store 的
// 关闭与失败文案（BoardDialog 的成功分支就是 store.close()）。

check('normalizeWorkspacePath unifies slashes, trailing slashes and drive case only', () => {
  assert.equal(pure.normalizeWorkspacePath('C:\\work\\alpha\\'), 'C:/work/alpha')
  assert.equal(pure.normalizeWorkspacePath('c:/work/alpha'), 'C:/work/alpha')
  assert.equal(pure.normalizeWorkspacePath('/srv/repo//'), '/srv/repo')
  assert.equal(pure.normalizeWorkspacePath('/'), '/')
  assert.equal(pure.normalizeWorkspacePath('C:/'), 'C:')
  // 不做全串小写：Linux 上大小写不同是两个目录，小写化会误配。
  assert.equal(pure.normalizeWorkspacePath('/srv/Repo'), '/srv/Repo')
  assert.equal(pure.normalizeWorkspacePath(''), '')
  assert.equal(pure.normalizeWorkspacePath(undefined), '')
})

check('findWorkspaceByPath prefers exact equality, falls back to the normalized form', () => {
  const items = [
    { workspaceId: 'ws-slash', path: '/srv/repo/' },
    { workspaceId: 'ws-exact', path: '/srv/repo' },
    { workspaceId: 'ws-win', path: 'C:\\work\\alpha\\' },
  ]
  // 精确命中优先于规范化命中：ws-slash 规范化后也等于 /srv/repo，但取 ws-exact。
  assert.equal(pure.findWorkspaceByPath(items, '/srv/repo'), 'ws-exact')
  assert.equal(pure.findWorkspaceByPath(items, '/srv/repo/'), 'ws-slash')
  assert.equal(pure.findWorkspaceByPath(items, 'c:/work/alpha'), 'ws-win')
  // 大小写不同不算同一路径。
  assert.equal(pure.findWorkspaceByPath(items, '/srv/Repo'), null)
  assert.equal(pure.findWorkspaceByPath(items, ''), null)
  assert.equal(pure.findWorkspaceByPath(null, '/srv/repo'), null)
  // 字段缺失 / 非对象条目一律跳过，绝不抛异常。
  assert.equal(pure.findWorkspaceByPath([
    null,
    undefined,
    {},
    { workspaceId: '' },
    { path: '/x' },
    { workspaceId: 'ws-x' },
  ], '/x'), null)
  assert.equal(pure.findWorkspaceByPath([{ workspaceId: 'ws-x', path: '/x' }], '/x'), 'ws-x')
})

check('openFailureTextOf maps every jump failure reason to a readable locale key', () => {
  const t = (key) => key
  assert.equal(pure.openFailureTextOf({ ok: false, reason: 'not-workspace' }, t), 'openNotWorkspaceHint')
  assert.equal(pure.openFailureTextOf({ ok: false, reason: 'no-service' }, t), 'openWorkspaceNoService')
  assert.equal(pure.openFailureTextOf({ ok: false, reason: 'exception', detail: 'boom' }, t), 'boom')
  assert.equal(pure.openFailureTextOf({ ok: false, reason: 'exception' }, t), 'errorUnknown')
  assert.equal(pure.openFailureTextOf(null, t), 'errorUnknown')
})

/** 最小 client 插件 ctx：slots/locale/effect/on + 可注入的 `get(name)`。 */
function boardCtx(services = {}) {
  const cleanups = []
  const registered = []
  const ctx = {
    slots: {
      inject(name, factory) {
        return factory()
      },
      register(definition) {
        registered.push(definition.name)
        return () => {}
      },
    },
    locale: { register() { return () => {} } },
    get(name) { return services[name] },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
    on() { return () => {} },
  }
  return {
    ctx,
    registered,
    dispose() {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
  }
}

check('apply wires the navigator bridge and drops it on dispose', async () => {
  // 服务缺席（headless / 宿主改版）：match 返回 undefined → 整列不渲染；
  // jump 仍可调用，但归一为 no-service，不抛异常。
  const absent = boardCtx({})
  clientExports.apply(absent.ctx)
  const failOpenNav = clientExports.store.navigator()
  assert.ok(failOpenNav !== undefined, 'apply must install the navigator bridge')
  assert.equal(failOpenNav.match('/srv/repo'), undefined)
  assert.deepEqual(await failOpenNav.jump('/srv/repo'), { ok: false, reason: 'no-service' })
  absent.dispose()
  assert.equal(clientExports.store.navigator(), undefined, 'dispose must drop the navigator')

  const items = [
    { workspaceId: 'ws-a', path: '/srv/repo', sessionIds: ['s1'] },
    { workspaceId: 'ws-win', path: 'C:\\work\\alpha\\', sessionIds: [] },
  ]
  const calls = []
  const services = {
    workspaces: { list: { getSnapshot: () => ({ items }) } },
    uiWorkspace: {
      openWorkspace: async (workspaceId) => {
        calls.push(workspaceId)
      },
    },
  }
  const app = boardCtx(services)
  clientExports.apply(app.ctx)
  const nav = clientExports.store.navigator()
  assert.equal(nav.match('/srv/repo'), 'ws-a')
  assert.equal(nav.match('c:/work/alpha'), 'ws-win')
  assert.equal(nav.match('/srv/gamma'), null, 'unmatched path is null (button disabled)')
  assert.deepEqual(await nav.jump('/srv/repo'), { ok: true })
  assert.deepEqual(await nav.jump('/srv/gamma'), { ok: false, reason: 'not-workspace' })
  assert.deepEqual(calls, ['ws-a'])
  // openWorkspace 抛错 → reason:'exception' + 可读 detail，弹层不关。
  services.uiWorkspace.openWorkspace = async () => {
    throw new Error('open failed')
  }
  const failed = await nav.jump('/srv/repo')
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'exception')
  assert.match(failed.detail, /open failed/)
  // 守卫探测的是 openWorkspace：只有 connectWorkspace 的宿主按服务不可用处理
  //（0.6.0 的误判：connectWorkspace 只建会话、不切主视图，点了看似没反应）。
  services.uiWorkspace = { connectWorkspace: async () => 'session-legacy' }
  assert.equal(nav.match('/srv/repo'), undefined, 'connectWorkspace-only host must not render the open column')
  assert.deepEqual(await nav.jump('/srv/repo'), { ok: false, reason: 'no-service' })
  // workspaces 存在但 uiWorkspace 缺席：同样按服务缺席处理（不渲染）。
  services.uiWorkspace = undefined
  assert.equal(nav.match('/srv/repo'), undefined)
  app.dispose()
  assert.equal(clientExports.store.navigator(), undefined)
})

check('a successful jump closes the board; a failure keeps it open', async () => {
  clientExports.store.open('s1')
  clientExports.store.setNavigator({
    match() { return 'ws-a' },
    jump() { return Promise.resolve({ ok: true }) },
  })
  const success = await clientExports.store.navigator().jump('/srv/repo')
  if (success.ok === true) clientExports.store.close()
  assert.equal(clientExports.store.snapshot().open, false, 'success must close the modal')

  clientExports.store.open('s1')
  clientExports.store.setNavigator({
    match() { return 'ws-a' },
    jump() { return Promise.resolve({ ok: false, reason: 'not-workspace' }) },
  })
  const failure = await clientExports.store.navigator().jump('/srv/repo')
  assert.equal(failure.ok, false)
  assert.equal(clientExports.store.snapshot().open, true, 'failure must keep the modal open')
  clientExports.store.close()
  clientExports.store.setNavigator(undefined)
  assert.equal(clientExports.store.navigator(), undefined)
})

// 14. package manifest -----------------------------------------------------

check('package.json declares 0.7.0 and engines.dsh >=0.3.0-rc.1', () => {
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.version, '0.7.0')
  assert.deepEqual(manifest.engines, { dsh: '>=0.3.0-rc.1' })
})

// 汇总 ---------------------------------------------------------------------

process.on('exit', () => {
  process.stdout.write(`pass ${passCount}\nfail ${failCount}\n`)
  if (failCount > 0) process.exitCode = 1
})
