// git-board 离线回归测试：node:test + node:assert，零网络、零 DSH、零第三方依赖。
// 每个用例输出一行 PASS/FAIL，末行输出 `fail 0`。

import { test } from 'node:test'
import assert from 'node:assert'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseStatusV2, parseLsRemote, parseLog, parseUpstream } from './lib/parse.mjs'
import {
  decideRemoteState,
  normalizeProject,
  pruneRegistry,
  dayKey,
  bucketByDay,
  projectActivity,
  buildRecentWork,
} from './lib/model.mjs'
import { readRegistry, writeRegistry } from './lib/store.mjs'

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

// 汇总 ---------------------------------------------------------------------

process.on('exit', () => {
  process.stdout.write(`pass ${passCount}\nfail ${failCount}\n`)
  if (failCount > 0) process.exitCode = 1
})
