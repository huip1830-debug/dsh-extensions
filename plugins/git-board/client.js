// git-board — browser half (batch B3): a header icon plus a self-drawn modal
// board. Nothing resident: the modal is a portal that unmounts on close, and the
// plugin registers exactly two conditional seats (session-header utilities and
// the blank-session hero row), never mounted together, plus the modal they open.
//
// Hand-written lazy-CJS registration script: the Host serves this file as-is
// (no build, no transpile), so it stays plain JS with `createElement` only. The
// module `id` must equal the npm package name. Runtime `require` is limited to
// the loader's platform seeds: only `react` and `react-dom` are used here; no
// DeepSeek runtime package is imported and no third-party library is bundled.
//
// Spec: docs/superpowers/specs/2026-12-02-git-board-design.md (§3 form and
// interaction, §4 data model, §6 failure surface, §8 config defaults). Frozen
// contract: docs/superpowers/plans/2026-12-02-git-board-plan.md §1. Spike
// evidence: dispatch/git-board-spike.md §2 (header seat, createPortal, Escape
// capture).
//
// Signal surfaces consumed (verified against the shipped desktop build, see the
// spike file for exact anchors):
//   - Slot `conversation.session.header.utilities`: `list`, `scope: 'session'`,
//     rendered right of the Session title next to the "more" menu; a session
//     scope entry's `inject` receives the SessionId, exactly like the input
//     dock this repository already uses (plugins/dispatch-protocol/client.js:550
//     and :555). A blank Session hides the whole header chrome, so that seat is
//     absent until the first message; `conversation.hero.options` (also
//     `list`/`scope: 'session'`) is rendered only in that blank state, which is
//     where the second registration puts the same icon.
//   - Write/read: `remote.commands.execute(sessionId, line, [])` resolves
//     `{ ok: true, value: { result: { kind, text? } } }` or
//     `{ ok: false, error: { code, message } }` — the same admission path the
//     `/` menu uses (plugins/dispatch-protocol/client.js:267-293).
//   - `command/executed` is a local Cordis event with positional arguments
//     `(sessionId, name, result)`; `name` has no leading slash. The listener is
//     an observer only: it never cancels the command.
//
// Payload channel (spike S2): `remote.commands.execute` answers a strict schema
// that cannot carry arbitrary fields, so the Host encodes the snapshot as
// `@@git-board:1@@` + JSON in `result.text`. The plan also keeps a structured
// `result.data` channel; both are read here (data first, then text), and
// malformed payloads become a readable error state instead of a white screen.
//
// Right column (spec §3.2): hand-drawn SVG daily bars (`dailyTotalsOf` →
// `DailyChart`), the top-five project ranking and the local-day grouped
// timeline, all rendered from `recent.days` / `recent.projects` /
// `recent.timeline`. No chart library, no build step; every colour is a
// `--dsw-alias-*` token or `currentColor`.

window.__ModuleLoader__.load({
  id: 'git-board',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement
    const { Fragment, useEffect, useRef, useState } = React

    // `react-dom` is part of the loader's static module table (the shipped
    // client bundles obtain `createPortal` from it). Loaded defensively so a
    // trimmed seed table degrades to inline rendering instead of a dead plugin.
    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch (error) {
      ReactDOM = null
    }
    const createPortal = ReactDOM !== null && typeof ReactDOM.createPortal === 'function'
      ? ReactDOM.createPortal
      : undefined

    /** Dictionary namespace owned by this bundle (must match locale/*.json). */
    const NS = 'git-board'

    /** Version tag of the command payload channel (spec §5.4, spike S2). */
    const PAYLOAD_PREFIX = '@@git-board:1@@'

    /** Slash command this client drives and observes. */
    const COMMAND_NAME = 'git-board'

    /** Recent-work windows the right column can request (spec §3.3.6). */
    const WINDOWS = [7, 14, 30]

    /** Default window; mirrors `recentWindowDays` in cordis.patch.yml (spec §8). */
    const DEFAULT_WINDOW = 14

    /**
     * Data entry used by the modal: `/git-board snapshot`. The bare `/git-board`
     * is the open-only entry (typing it opens the modal); it is never asked for
     * data, because the Host answers it with a one-line receipt.
     */
    const SNAPSHOT_LINE = '/' + COMMAND_NAME + ' snapshot'

    /**
     * Session-scoped client memory, alive for the whole page (module) lifetime.
     * Keys are SessionIds. A seat that cannot name its Session gets `undefined`
     * from `sessionKeyOf`, and every reader/writer below skips an `undefined`
     * key: that seat then checks on each open and uses the default window,
     * instead of sharing one page-wide bucket with every other seat.
     */
    const autoCheckedSessions = new Map()
    const windowDaysBySession = new Map()

    /** Printed once so a real-host trace can settle the seat `inject` shape. */
    let seatArgLogged = false

    /** Focusable descendants used by the modal's Tab loop. */
    const FOCUSABLE = [
      'button:not([disabled])',
      '[href]',
      'input:not([disabled])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
    ].join(',')

    // Mirrors locale/*.json `ui` (the plugin inventory reads meta.* there).
    // Both dictionaries carry the same keys; keep locale/en.json and
    // locale/zh.json in sync with these objects.
    const zh = {
      title: 'Git 项目检查台',
      open: '打开 Git 项目检查台',
      close: '关闭',
      loading: '加载中…',
      retry: '重试',
      errorBanner: '加载失败：{detail}',
      errorNoPayload: '命令没有返回 git-board 数据',
      errorParse: '返回数据无法解析：{detail}',
      errorShape: '返回数据结构不符合 git-board 契约',
      errorUnsupported: '当前宿主没有客户端命令执行面',
      errorNoSession: '无法确定会话',
      errorUnknown: '未知原因',
      emptyRegistry: '还没有采集到 git 项目，先在会话里打开一个仓库',
      projectStatus: '项目状态',
      projectsCount: '{count} 个项目',
      recentWork: '近期工作',
      colProject: '项目',
      colBranch: '分支',
      colDirty: '未提交',
      colAheadBehind: '落后 / 领先',
      colRemote: '远端',
      colActions: '操作',
      detached: 'detached',
      unknownValue: '—',
      aheadBehind: '↓{behind} ↑{ahead}',
      remoteUnknown: '未知',
      remotePending: '检查中',
      remoteFresh: '已同步',
      remoteStale: '落后',
      remoteError: '失败',
      remoteErrorDetail: '失败（{detail}）',
      remoteNone: '无远端',
      check: '检查',
      checking: '检查中…',
      sync: '同步',
      syncing: '同步中…',
      ignore: '忽略',
      ignoring: '忽略中…',
      openWorkspace: '打开',
      openingWorkspace: '跳转中…',
      openWorkspaceHint: '跳到该工作区的会话（无会话则新建）',
      openNotWorkspaceHint: '该目录不在 DSH 工作区列表中',
      openWorkspaceNoService: '当前宿主没有工作区跳转服务',
      openWorkspaceFailed: '跳转失败：{detail}',
      checkFailed: '检查失败：{detail}',
      autoCheckFailed: '自动检查失败：{detail}',
      syncFailed: '同步失败：{detail}',
      ignoreFailed: '忽略失败：{detail}',
      recentFailed: '近期工作加载失败：{detail}',
      detachedHint: '当前处于 detached HEAD，请先切到分支再检查或同步',
      noUpstreamHint: '没有 upstream，无法比较远端或同步',
      noRemoteHint: '该仓库没有配置远端（git remote 为空），无需检查或同步',
      syncDisabledHint: 'git-board 配置里已关闭同步（sync.enabled = false）',
      confirmTitle: '确认同步 {name}？',
      confirmIntro: '将执行以下命令：',
      confirmCancel: '取消',
      confirmRun: '执行同步',
      confirmConflictNote: '若发生冲突会中止 rebase 并恢复同步前状态。',
      windowLabel: '统计窗口',
      windowDays: '{days} 天',
      recentSummary: '{commits} 次提交 · {projects} 个活跃项目',
      recentEmpty: '窗口内没有提交',
      chartDaily: '每日提交',
      chartBarTitle: '{date} · {count} 次提交',
      rankTitle: '项目排行',
      rankValue: '{commits} · {ago}',
      timelineTitle: '时间线',
      timelineRow: '{time} · {project} · {subject}',
      timelineDayCount: '{count} 个提交',
      timelineExpandAll: '展开全部',
      timelineCollapse: '收起',
      relativeJustNow: '刚刚',
      relativeMinutes: '{n} 分钟前',
      relativeHours: '{n} 小时前',
      relativeDays: '{n} 天前',
      relativeMonths: '{n} 个月前',
      relativeYears: '{n} 年前',
    }

    const en = {
      title: 'Git project board',
      open: 'Open Git project board',
      close: 'Close',
      loading: 'Loading…',
      retry: 'Retry',
      errorBanner: 'Load failed: {detail}',
      errorNoPayload: 'The command returned no git-board payload',
      errorParse: 'The payload could not be parsed: {detail}',
      errorShape: 'The payload does not match the git-board contract',
      errorUnsupported: 'This host has no client command surface',
      errorNoSession: 'Cannot determine the session',
      errorUnknown: 'unknown reason',
      emptyRegistry: 'No git project has been collected yet. Open a repository in the session first.',
      projectStatus: 'Project status',
      projectsCount: '{count} projects',
      recentWork: 'Recent work',
      colProject: 'Project',
      colBranch: 'Branch',
      colDirty: 'Uncommitted',
      colAheadBehind: 'Behind / ahead',
      colRemote: 'Remote',
      colActions: 'Actions',
      detached: 'detached',
      unknownValue: '—',
      aheadBehind: '↓{behind} ↑{ahead}',
      remoteUnknown: 'Unknown',
      remotePending: 'Checking',
      remoteFresh: 'Up to date',
      remoteStale: 'Behind',
      remoteError: 'Failed',
      remoteErrorDetail: 'Failed ({detail})',
      check: 'Check',
      checking: 'Checking…',
      sync: 'Sync',
      syncing: 'Syncing…',
      ignore: 'Ignore',
      ignoring: 'Ignoring…',
      openWorkspace: 'Open',
      openingWorkspace: 'Opening…',
      openWorkspaceHint: 'Jump to this workspace’s session (starts one when there is none)',
      openNotWorkspaceHint: 'This directory is not in the DSH workspace list',
      openWorkspaceNoService: 'This host has no workspace navigation service',
      openWorkspaceFailed: 'Could not open the workspace: {detail}',
      checkFailed: 'Check failed: {detail}',
      autoCheckFailed: 'Auto check failed: {detail}',
      syncFailed: 'Sync failed: {detail}',
      ignoreFailed: 'Ignore failed: {detail}',
      recentFailed: 'Recent work failed to load: {detail}',
      detachedHint: 'Detached HEAD: switch to a branch before checking or syncing',
      noUpstreamHint: 'No upstream: cannot compare with the remote or sync',
      noRemoteHint: 'This repository has no remote configured (git remote is empty)',
      remoteNone: 'No remote',
      syncDisabledHint: 'Sync is disabled in the git-board config (sync.enabled = false)',
      confirmTitle: 'Sync {name}?',
      confirmIntro: 'These commands will run:',
      confirmCancel: 'Cancel',
      confirmRun: 'Sync now',
      confirmConflictNote: 'A conflict aborts the rebase and restores the pre-sync state.',
      windowLabel: 'Window',
      windowDays: '{days} days',
      recentSummary: '{commits} commits · {projects} active projects',
      recentEmpty: 'No commits in this window',
      chartDaily: 'Commits per day',
      chartBarTitle: '{date} · {count} commits',
      rankTitle: 'Top projects',
      rankValue: '{commits} · {ago}',
      timelineTitle: 'Timeline',
      timelineRow: '{time} · {project} · {subject}',
      timelineDayCount: '{count} commits',
      timelineExpandAll: 'Show all days',
      timelineCollapse: 'Collapse',
      relativeJustNow: 'just now',
      relativeMinutes: '{n} min ago',
      relativeHours: '{n} h ago',
      relativeDays: '{n} d ago',
      relativeMonths: '{n} mo ago',
      relativeYears: '{n} y ago',
    }

    // Injected like the official css modules: plain style tags rendered inside
    // the component tree, so they disappear with the header icon / modal. Every
    // colour is a `--dsw-alias-*` token; contrasts are derived with
    // fill-opacity/opacity instead of literal colour values.
    const HEADER_CSS = [
      '.gb-hdrBtn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;margin:0;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit}',
      '.gb-hdrBtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.gb-hdrBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    ].join('\n')

    const DIALOG_CSS = [
      '.gb-root{position:fixed;inset:0;z-index:1300;display:flex;align-items:center;justify-content:center;padding:calc(var(--dsh-frame-overlay-top,12px) + 8px) 16px 16px;background:var(--dsw-alias-bg-mask-1);font:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary)}',
      // 自适应尺寸：宽屏铺开到 1680px / 96vw，窄屏退到 92vh；两栏断点仍按视口宽度（≥900px）。
      '.gb-panel{display:flex;flex-direction:column;width:min(1680px,96vw);height:min(1080px,90vh);max-width:100%;max-height:100%;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);box-shadow:var(--dsw-elevation-panel);overflow:hidden;outline:none}',
      '.gb-head{display:flex;align-items:center;gap:8px;flex:none;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}',
      '.gb-title{font-weight:600;font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.gb-headNote{color:var(--dsw-alias-label-tertiary);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.gb-close{margin-left:auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:inherit;font-size:14px;line-height:1}',
      '.gb-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.gb-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.gb-body{display:grid;grid-template-columns:minmax(0,1fr);flex:1;min-height:0;overflow:auto}',
      '@media (min-width:900px){.gb-body{grid-template-columns:minmax(0,3fr) minmax(0,2fr);overflow:hidden}}',
      '.gb-col{display:flex;flex-direction:column;gap:8px;min-width:0;min-height:0;padding:12px 14px}',
      '@media (min-width:900px){.gb-col{overflow:auto}}',
      '.gb-colRight{border-top:1px solid var(--dsw-alias-border-l2)}',
      '@media (min-width:900px){.gb-colRight{border-top:0;border-left:1px solid var(--dsw-alias-border-l2)}}',
      '.gb-sectionHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.gb-sectionTitle{font-weight:600;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.gb-count{color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}',
      '.gb-banner{display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font-size:12px}',
      '.gb-bannerText{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis}',
      '.gb-banner .gb-btn{flex:none}',
      '.gb-notice{padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font-size:12px}',
      '.gb-centerState{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:160px;padding:16px;color:var(--dsw-alias-label-tertiary);font-size:12px;text-align:center}',
      '.gb-spinner{width:16px;height:16px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:gb-spin .9s linear infinite}',
      '@keyframes gb-spin{to{transform:rotate(360deg)}}',
      '@media (prefers-reduced-motion:reduce){.gb-spinner{animation:none}}',
      '.gb-skelList{display:flex;flex-direction:column;gap:6px}',
      '.gb-skelRow{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm)}',
      '.gb-skelBar{height:10px;border-radius:4px;background:var(--dsw-alias-bg-skeleton)}',
      '.gb-skelWide{flex:1}',
      '.gb-skelNarrow{width:48px}',
      '.gb-tableWrap{min-height:0;overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md)}',
      '.gb-table{width:100%;min-width:520px;border-collapse:collapse;font-size:12px}',
      '.gb-table th{position:sticky;top:0;z-index:1;padding:6px 8px;text-align:left;font-weight:500;white-space:nowrap;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.gb-table td{padding:6px 8px;vertical-align:middle;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.gb-table tr:last-child td{border-bottom:0}',
      '.gb-table tbody tr:hover td{background:var(--dsw-alias-bg-layer-2)}',
      '.gb-name{display:block;font-weight:500;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:320px}',
      '.gb-path{display:block;max-width:320px;color:var(--dsw-alias-label-tertiary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.gb-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}',
      '.gb-num{font-variant-numeric:tabular-nums}',
      '.gb-muted{color:var(--dsw-alias-label-tertiary)}',
      '.gb-warn{color:var(--dsw-alias-state-warn-label)}',
      '.gb-error{color:var(--dsw-alias-state-error-primary)}',
      '.gb-ok{color:var(--dsw-alias-state-success-primary)}',
      '.gb-actions{display:flex;flex-wrap:wrap;gap:4px}',
      '.gb-btn{font:inherit;font-size:12px;line-height:1.2;padding:3px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.gb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.gb-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.gb-btn:disabled{opacity:.45;cursor:default}',
      '.gb-btnPrimary{border-color:var(--dsw-alias-button-primary-fill);background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}',
      '.gb-btnPrimary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);border-color:var(--dsw-alias-button-primary-hover);color:var(--dsw-alias-label-primary-foreground)}',
      '.gb-confirmCell{padding:8px 10px;background:var(--dsw-alias-bg-layer-2)}',
      '.gb-confirm{display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.gb-confirmTitle{font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.gb-confirmIntro{color:var(--dsw-alias-label-tertiary)}',
      '.gb-cmd{display:block;padding:4px 6px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;overflow-wrap:anywhere}',
      '.gb-confirmNote{color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.gb-confirmActions{display:flex;gap:6px;justify-content:flex-end}',
      '.gb-seg{display:inline-flex;margin-left:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);overflow:hidden}',
      '.gb-segBtn{border:0;background:0 0;padding:3px 8px;font:inherit;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.gb-segBtn+.gb-segBtn{border-left:1px solid var(--dsw-alias-border-l2)}',
      '.gb-segBtn[aria-pressed="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:600}',
      '.gb-segBtn:disabled{opacity:.45;cursor:default}',
      '.gb-segBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
      '.gb-summary{color:var(--dsw-alias-label-secondary);font-size:12px;font-variant-numeric:tabular-nums}',
      '.gb-chart{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;flex:1;min-height:160px;padding:12px;border:1px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-tertiary);font-size:12px;text-align:center}',
      '.gb-recentBody{display:flex;flex-direction:column;gap:14px;min-height:0;padding-bottom:4px}',
      '.gb-block{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.gb-blockTitle{display:flex;align-items:center;gap:6px;font-weight:600;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.gb-blockTitle::before{content:"";flex:none;width:3px;height:10px;border-radius:2px;background:var(--dsw-alias-brand-primary)}',
      '.gb-chartDaily{display:flex;flex-direction:column;gap:4px;color:var(--dsw-alias-brand-primary)}',
      '.gb-chartDaily svg{display:block;width:100%;height:120px}',
      '.gb-chartAxis{display:flex;justify-content:space-between;gap:8px;color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}',
      '.gb-rank{display:flex;flex-direction:column;gap:6px}',
      '.gb-rankRow{display:grid;grid-template-columns:minmax(0,38%) minmax(0,1fr) auto;align-items:center;gap:8px;font-size:12px}',
      '.gb-rankName{color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.gb-rankTrack{height:6px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-3);overflow:hidden}',
      '.gb-rankBar{height:100%;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-brand-primary)}',
      '.gb-rankValue{color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}',
      // 时间线：按天分组 + 左侧时间槽 + 竖向轨道与节点 + 项目胶囊；悬停整行提亮。
      '.gb-timeline{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.gb-tlDay{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.gb-tlDayHead{display:flex;align-items:center;gap:8px;padding:2px 0;border-bottom:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;font-variant-numeric:tabular-nums}',
      '.gb-tlDayLabel{letter-spacing:.02em}',
      '.gb-tlDayCount{margin-left:auto;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-tertiary);font-size:10px;font-weight:500;line-height:16px}',
      '.gb-tlList{position:relative;margin:0;padding:2px 0;list-style:none;display:flex;flex-direction:column;gap:1px;min-width:0}',
      '.gb-tlList::before{content:"";position:absolute;left:62px;top:9px;bottom:9px;width:1px;background:var(--dsw-alias-border-l2)}',
      '.gb-tlItem{display:grid;grid-template-columns:42px 12px minmax(0,1fr);align-items:center;gap:8px;padding:3px 6px;border-radius:var(--dsw-radius-sm);min-width:0}',
      '.gb-tlItem:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.gb-tlTime{color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums;text-align:right}',
      '.gb-tlDot{justify-self:center;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-brand-primary);box-shadow:0 0 0 3px var(--dsw-alias-bg-layer-1)}',
      '.gb-tlItem:hover .gb-tlDot{box-shadow:0 0 0 3px var(--dsw-alias-bg-layer-2)}',
      '.gb-tlBody{display:flex;align-items:baseline;gap:8px;min-width:0}',
      '.gb-tlProject{flex:none;max-width:40%;padding:0 6px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:17px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.gb-tlSubject{flex:1;min-width:0;color:var(--dsw-alias-label-secondary);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.gb-tlItem:hover .gb-tlSubject{color:var(--dsw-alias-label-primary)}',
      '.gb-tlToggle{align-self:flex-start;margin-top:2px;display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}',
      '.gb-tlToggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.gb-tlToggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    ].join('\n')

    // --- pure helpers (exported for regression tests) -----------------------

    /** First non-empty string of `values`, or undefined. */
    function firstText(values) {
      for (const value of values) {
        if (typeof value === 'string' && value !== '') return value
      }
      return undefined
    }

    /** Strip a leading slash from a command name; tolerate junk. */
    function nameWithoutSlash(value) {
      const text = typeof value === 'string' ? value.trim() : ''
      return text.startsWith('/') ? text.slice(1) : text
    }

    /**
     * Resolve the SessionId a slot/lifecycle value names.
     * The seat's `inject` normally receives the SessionId string (a session
     * scope entry, like the input dock); an object shape is tolerated because
     * spec §10 records this as the one remaining UNKNOWN.
     * @param value - anything the host passes to `inject`.
     * @returns the SessionId, or undefined.
     */
    function sessionIdOf(value) {
      if (typeof value === 'string') return value === '' ? undefined : value
      if (value !== null && typeof value === 'object') {
        return firstText([value.sessionId, value.session, value.sessionID, value.id])
      }
      return undefined
    }

    /**
     * Stable key for the session-scoped client memory. `undefined` means the
     * seat cannot name its Session; callers must then skip the map entirely
     * (check on every open, default window) rather than funnel every
     * session-less seat into one shared bucket.
     * @param value - a SessionId or anything `sessionIdOf` accepts.
     * @returns the SessionId, or `undefined` when it cannot be resolved.
     */
    function sessionKeyOf(value) {
      return sessionIdOf(value)
    }

    /**
     * Normalize one `command/executed` emission, which the shipped host sends
     * positionally as `(sessionId, name, result)`. A single-event-object shape
     * is also accepted, reading `line` / `name` / `text` defensively (spec §10
     * keeps the shape unconfirmed for third-party observers).
     * @param args - the event arguments.
     * @returns `{ sessionId, name, line, result }` with empty strings for a
     *   shape that carries no command.
     */
    function commandInfoOf(args) {
      const list = Array.isArray(args) ? args : [args]
      const first = list[0]
      if (typeof first === 'string') {
        const rawName = typeof list[1] === 'string' ? list[1] : ''
        const name = nameWithoutSlash(rawName)
        return {
          sessionId: first === '' ? undefined : first,
          name,
          line: name === '' ? '' : '/' + name,
          result: list[2],
        }
      }
      if (first !== null && typeof first === 'object') {
        const sessionId = firstText([first.sessionId, first.session, first.sessionID])
        const rawName = firstText([first.name, first.commandName, first.command])
        const line = firstText([first.line, first.text, first.input, first.command])
        const name = rawName === undefined ? '' : nameWithoutSlash(rawName)
        return {
          sessionId,
          name,
          line: line === undefined ? (name === '' ? '' : '/' + name) : line,
          result: first.result,
        }
      }
      return { sessionId: undefined, name: '', line: '', result: undefined }
    }

    /**
     * True when an emission names `/git-board` (any subcommand included).
     * @param info - `commandInfoOf(...)` output.
     */
    function isBoardCommand(info) {
      if (info === null || typeof info !== 'object') return false
      const name = nameWithoutSlash(info.name)
      if (name !== '') return name === COMMAND_NAME
      const line = typeof info.line === 'string' ? info.line.trim() : ''
      return /^\/?git-board(?:\s|$)/.test(line)
    }

    /**
     * Contract projection carried by every payload (Host `contract()`):
     * `autoCheck` gates the one-shot check on open, `sync.enabled` gates the
     * sync button, `sync.autostash` decides the previewed pull command. Both
     * sync flags default to true for payloads that predate the contract.
     * @param value - a payload data object or a stored snapshot.
     */
    function syncSettingsOf(value) {
      const sync = value !== null && typeof value === 'object' && value.sync !== null && typeof value.sync === 'object'
        ? value.sync
        : undefined
      return {
        enabled: sync === undefined || sync.enabled !== false,
        autostash: sync === undefined || sync.autostash !== false,
      }
    }

    /** Normalize the snapshot carried by either channel; undefined when absent. */
    function normalizeSnapshot(value) {
      if (value === null || typeof value !== 'object') return undefined
      const hasProjects = Array.isArray(value.projects)
      const hasRecent = value.recent !== null && typeof value.recent === 'object'
      if (!hasProjects && !hasRecent) return undefined
      return {
        projects: hasProjects ? value.projects : undefined,
        recent: hasRecent ? value.recent : undefined,
        registryUpdatedAt: Number.isFinite(value.registryUpdatedAt) ? value.registryUpdatedAt : undefined,
        autoCheck: typeof value.autoCheck === 'boolean' ? value.autoCheck : undefined,
        sync: value.sync !== null && typeof value.sync === 'object' ? syncSettingsOf(value) : undefined,
      }
    }

    /**
     * Parse the `@@git-board:1@@` + JSON text channel.
     * @param text - the command result text.
     * @returns `{ ok: true, data }` or `{ ok: false, reason, detail? }`.
     */
    function parsePayloadText(text) {
      if (typeof text !== 'string' || text === '') return { ok: false, reason: 'payload' }
      const at = text.indexOf(PAYLOAD_PREFIX)
      if (at < 0) return { ok: false, reason: 'no-prefix' }
      const json = text.slice(at + PAYLOAD_PREFIX.length)
      let parsed
      try {
        parsed = JSON.parse(json)
      } catch (error) {
        return { ok: false, reason: 'parse', detail: String(error && error.message ? error.message : error) }
      }
      if (parsed === null || typeof parsed !== 'object') return { ok: false, reason: 'shape' }
      if (parsed.ok === false) {
        const detail = firstText([
          parsed.error,
          parsed.error && parsed.error.message,
          parsed.message,
          parsed.detail,
        ])
        return { ok: false, reason: 'handler', detail }
      }
      const data = parsed.data !== null && typeof parsed.data === 'object' ? parsed.data : parsed
      const normalized = normalizeSnapshot(data)
      if (normalized === undefined) return { ok: false, reason: 'shape' }
      return { ok: true, data: normalized }
    }

    /**
     * Read the snapshot out of a command outcome: structured `data` first (plan
     * §1), then the versioned text channel (spike S2).
     * @param outcome - `{ kind, text?, data? }`.
     */
    function extractCommandPayload(outcome) {
      if (outcome === null || typeof outcome !== 'object') return { ok: false, reason: 'payload' }
      if (outcome.kind === 'error') {
        return { ok: false, reason: 'handler', detail: typeof outcome.text === 'string' ? outcome.text : undefined }
      }
      // Accept either `{ projects, recent }` or an `{ ok, data }` wrapper here.
      const raw = outcome.data !== null && typeof outcome.data === 'object'
        && outcome.data.data !== null && typeof outcome.data.data === 'object'
        ? outcome.data.data
        : outcome.data
      const structured = normalizeSnapshot(raw)
      if (structured !== undefined) return { ok: true, data: structured }
      if (typeof outcome.text === 'string') {
        const parsed = parsePayloadText(outcome.text)
        if (parsed.ok === true) return parsed
        // A successful command that answers plain text (the Host's `/git-board
        // sync` receipt) is not a payload failure: mark it so the caller can
        // finish the row instead of showing a parse error.
        if (parsed.reason === 'no-prefix' && outcome.kind === 'success') {
          return { ok: false, reason: 'no-prefix', commandSucceeded: true, detail: outcome.text }
        }
        return parsed
      }
      if (outcome.kind === 'success') return { ok: false, reason: 'payload', commandSucceeded: true }
      return { ok: false, reason: 'payload' }
    }

    /**
     * Walk a whole `remote.commands.execute` answer down to a snapshot, falling
     * back layer by layer (`value.result` -> `value.text` -> string result) so a
     * host-shape change surfaces as a readable error, not a crash.
     * @param result - the RemoteResult (or a bare outcome / payload string).
     */
    function parseCommandResult(result) {
      if (typeof result === 'string') return parsePayloadText(result)
      if (result === null || typeof result !== 'object') return { ok: false, reason: 'rpc' }
      if (result.ok === undefined && typeof result.kind === 'string') return extractCommandPayload(result)
      if (result.ok !== true) {
        const error = result.error !== null && typeof result.error === 'object' ? result.error : undefined
        const detail = [error && error.code, error && error.message]
          .filter((part) => typeof part === 'string' && part !== '')
          .join(': ')
        return { ok: false, reason: 'rpc', detail: detail === '' ? undefined : detail }
      }
      const value = result.value
      if (typeof value === 'string') return parsePayloadText(value)
      if (value === null || typeof value !== 'object') {
        const loose = firstText([result.text])
        return loose === undefined ? { ok: false, reason: 'rpc' } : parsePayloadText(loose)
      }
      const parsed = extractCommandPayload(value.result)
      if (parsed.ok === true) return parsed
      // Layered fallback (spec §10, plan §1): a host-side shape change may park
      // the payload one level up, so an absent or prefix-less outcome text is
      // retried against `value.text` and then `result.text`.
      if (parsed.reason === 'payload' || parsed.reason === 'no-prefix') {
        const text = firstText([value.text, result.text])
        if (text !== undefined) return parsePayloadText(text)
      }
      return parsed
    }

    /** Human-readable reason for a failed outcome (locale-aware). */
    function reasonTextOf(outcome, t) {
      const translate = typeof t === 'function' ? t : (key) => key
      const detail = outcome !== null && typeof outcome === 'object' && typeof outcome.detail === 'string' && outcome.detail !== ''
        ? outcome.detail
        : undefined
      if (outcome === null || typeof outcome !== 'object') return translate('errorUnknown')
      if (outcome.reason === 'no-service' || outcome.reason === 'unsupported') return translate('errorUnsupported')
      if (outcome.reason === 'no-session') return translate('errorNoSession')
      if (outcome.reason === 'no-prefix' || outcome.reason === 'payload') return translate('errorNoPayload')
      if (outcome.reason === 'parse') return translate('errorParse', { detail: detail === undefined ? translate('errorUnknown') : detail })
      if (outcome.reason === 'shape') return translate('errorShape')
      return detail === undefined ? translate('errorUnknown') : detail
    }

    /**
     * Failure text for the row's open button (spec §5). Jump failures carry
     * their own reasons, so the generic command-reason table is not reused.
     */
    function openFailureTextOf(outcome, t) {
      const translate = typeof t === 'function' ? t : (key) => key
      if (outcome === null || typeof outcome !== 'object') return translate('errorUnknown')
      if (outcome.reason === 'not-workspace') return translate('openNotWorkspaceHint')
      if (outcome.reason === 'no-service') return translate('openWorkspaceNoService')
      const detail = typeof outcome.detail === 'string' && outcome.detail !== '' ? outcome.detail : undefined
      return detail === undefined ? translate('errorUnknown') : detail
    }

    /** Failure texts that mean the Host has no `/git-board` command at all. */
    const UNSUPPORTED_ERROR = /unknown[-_ ]?command|unsupported|not registered|command not found|未注册|未知命令/i

    /**
     * True when a failed outcome says the command itself is absent / not
     * registered, as opposed to a missing client service or a git/payload
     * failure. Only this class of failure hides the header icon.
     * @param outcome - `{ ok:false, reason, detail?, code? }`.
     */
    function isUnsupportedOutcome(outcome) {
      if (outcome === null || typeof outcome !== 'object') return false
      // No `remote.commands` on this client is a client-side gap (reason
      // `no-service`), not a missing command: it shows the error banner but
      // must never latch the icon off.
      if (outcome.reason === 'no-service') return false
      for (const value of [outcome.detail, outcome.code, outcome.reason]) {
        if (typeof value === 'string' && UNSUPPORTED_ERROR.test(value)) return true
      }
      return false
    }

    /** Behind/ahead pair, or undefined when the host could not tell. */
    function aheadBehindOf(project) {
      if (project === null || typeof project !== 'object') return undefined
      const ahead = Number.isFinite(project.ahead) ? project.ahead : undefined
      const behind = Number.isFinite(project.behind) ? project.behind : undefined
      if (ahead === undefined && behind === undefined) return undefined
      return { ahead: ahead === undefined ? 0 : ahead, behind: behind === undefined ? 0 : behind }
    }

    /** Command line for one table action; newlines cannot split the command. */
    function commandLineOf(subcommand, path) {
      const base = '/' + COMMAND_NAME + ' ' + subcommand
      if (typeof path !== 'string' || path === '') return base
      return base + ' ' + path.replace(/[\r\n]+/g, ' ')
    }

    function checkLine(path) {
      return commandLineOf('check', path)
    }

    function syncLine(path) {
      return commandLineOf('sync', path)
    }

    function ignoreLine(path) {
      return commandLineOf('ignore', path)
    }

    function recentLine(days) {
      return commandLineOf('recent', String(days))
    }

    /** Project path used as a command argument, with a defensive fallback. */
    function pathOf(project) {
      if (project === null || typeof project !== 'object') return ''
      if (typeof project.path === 'string' && project.path !== '') return project.path
      if (typeof project.id === 'string') return project.id
      return ''
    }

    /**
     * Argument for `/git-board check|sync|ignore`: prefer the row id (the
     * registry's canonical path, which still matches when the Session cwd is a
     * subdirectory and the displayed path is the repository root), then `path`.
     */
    function commandPathOf(project) {
      if (project === null || typeof project !== 'object') return ''
      if (typeof project.id === 'string' && project.id !== '') return project.id
      return pathOf(project)
    }

    /**
     * Canonical form of a workspace path for comparison (spec §3): uniform `/`,
     * drop trailing slashes, upper-case a drive letter. The rest of the string
     * keeps its case on purpose — on Linux `/srv/Repo` and `/srv/repo` are two
     * different directories, so a whole-string lower-case would mis-match.
     */
    function normalizeWorkspacePath(path) {
      if (typeof path !== 'string' || path === '') return ''
      let value = path.replace(/\\/g, '/')
      while (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1)
      return value.replace(/^([a-z]):/, (match, letter) => letter.toUpperCase() + ':')
    }

    /**
     * `workspaceId` of the workspace whose path matches `path`, else `null`.
     * Exact equality is tried across every item first; the normalized form is
     * only the fallback (spec §3), so a trailing slash or `c:` drive casing
     * cannot outrank an exact string hit.
     */
    function findWorkspaceByPath(items, path) {
      if (!Array.isArray(items) || typeof path !== 'string' || path === '') return null
      const usable = items.filter((item) => item !== null && typeof item === 'object'
        && typeof item.workspaceId === 'string' && item.workspaceId !== ''
        && typeof item.path === 'string' && item.path !== '')
      for (const item of usable) {
        if (item.path === path) return item.workspaceId
      }
      const target = normalizeWorkspacePath(path)
      if (target === '') return null
      for (const item of usable) {
        if (normalizeWorkspacePath(item.path) === target) return item.workspaceId
      }
      return null
    }

    /**
     * The two commands the sync confirmation lists (spec §5.3). Display only:
     * the Host re-derives them from the registry entry when `/git-board sync`
     * runs, so a stale row cannot smuggle in extra arguments.
     * `autostash` mirrors the contract's `sync.autostash`; absent means true
     * (the Host's own default), so the preview always matches the real run.
     */
    function syncCommandsOf(project, autostash) {
      const upstream = project !== null && typeof project === 'object' && typeof project.upstream === 'string'
        ? project.upstream
        : ''
      const slash = upstream.indexOf('/')
      const remote = slash > 0 ? upstream.slice(0, slash) : 'origin'
      const branch = slash > 0 && upstream.slice(slash + 1) !== ''
        ? upstream.slice(slash + 1)
        : (project !== null && typeof project === 'object' && typeof project.branch === 'string' && project.branch !== '' ? project.branch : 'HEAD')
      const autostashFlag = autostash === false ? '' : ' --autostash'
      return {
        fetch: 'git fetch ' + remote + ' --prune',
        pull: 'git pull --rebase' + autostashFlag + ' ' + remote + ' ' + branch,
      }
    }

    // --- modal state store --------------------------------------------------
    //
    // The seat entry and the `command/executed` listener are two doors into the
    // same modal, so their shared open state lives here. `execute` is wired by
    // `apply`; nothing touches the network or the DOM before a dialog mounts.

    function createBoardStore() {
      let state = { open: false, sessionId: undefined }
      // Module-wide latch: set when the Host says `/git-board` is unknown, so
      // the header icon stays hidden instead of reopening into the same error.
      // `reset()` clears it, so a transient answer can never hide the icon for
      // the whole page life: dispose/re-apply brings the button back.
      let unsupported = false
      let runner = undefined
      let navigator = undefined
      const listeners = new Set()
      const emit = () => {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch (error) {
            // One broken seat must not block the others.
          }
        }
      }
      return {
        subscribe(listener) {
          if (typeof listener !== 'function') return () => {}
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        snapshot() {
          return { open: state.open, sessionId: state.sessionId, unsupported }
        },
        markUnsupported() {
          if (unsupported === true) return
          unsupported = true
          emit()
        },
        isUnsupported() {
          return unsupported
        },
        open(sessionId) {
          const id = sessionIdOf(sessionId)
          state = { open: true, sessionId: id }
          emit()
        },
        close() {
          if (state.open !== true) return
          state = { open: false, sessionId: state.sessionId }
          emit()
        },
        reset() {
          const wasOpen = state.open === true
          const wasUnsupported = unsupported === true
          state = { open: false, sessionId: undefined }
          // Clearing the latch is part of the reset contract: a disposed or
          // re-applied plugin must be able to show its header icon again.
          unsupported = false
          if (wasOpen || wasUnsupported) emit()
        },
        setRunner(fn) {
          runner = typeof fn === 'function' ? fn : undefined
        },
        run(line, sessionId) {
          if (typeof runner !== 'function') return Promise.resolve({ ok: false, reason: 'no-service' })
          try {
            return Promise.resolve(runner(line, sessionId))
          } catch (error) {
            return Promise.resolve({ ok: false, reason: 'exception', detail: String(error && error.message ? error.message : error) })
          }
        },
        // Workspace navigator bridge (spec §4). The dialog never holds `ctx`;
        // it reads `nav.match` for the button state and `nav.jump` on click.
        // `undefined` means the host has no usable workspaces/uiWorkspace pair,
        // so the open column is not rendered at all (fail-open).
        setNavigator(nav) {
          navigator = nav === undefined || nav === null ? undefined : nav
        },
        navigator() {
          return navigator
        },
      }
    }

    const store = createBoardStore()

    // --- components ---------------------------------------------------------

    /** 16px inline "project / branch" glyph; no icon package involved. */
    function headerIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('circle', { cx: 4.5, cy: 3, r: 1.5, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('circle', { cx: 4.5, cy: 13, r: 1.5, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('circle', { cx: 11.5, cy: 6, r: 1.5, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M4.5 4.5v7', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
        h('path', { d: 'M4.5 7.5c0 2 7 1.5 7-0.5', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
      )
    }

    /**
     * Session-header seat: the icon plus (while open) the modal. The entry is a
     * `list`/`scope: 'session'` slot, so `sessionId` is the seat's Session; the
     * modal is portalled to `document.body` from inside this component and
     * unmounts completely when the store closes.
     */
    function HeaderButton(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const seatSessionId = sessionIdOf(props.sessionId)
      const [state, setState] = useState(store.snapshot())

      useEffect(() => store.subscribe(() => setState(store.snapshot())), [])

      // A seat that cannot resolve its SessionId acts as a wildcard: it must
      // still render the modal for an open request from any session.
      const open = state.open === true && (
        state.sessionId === undefined
        || seatSessionId === undefined
        || state.sessionId === seatSessionId
      )
      const label = t('open')
      const dialogSessionId = state.sessionId === undefined ? seatSessionId : state.sessionId

      const children = [h('style', { key: 'gb-css' }, HEADER_CSS)]
      if (state.unsupported !== true) {
        children.push(h('button', {
          key: 'gb-button',
          type: 'button',
          className: 'gb-hdrBtn',
          'aria-label': label,
          title: label,
          'data-git-board-header': '',
          onClick: () => {
            if (typeof props.open === 'function') props.open()
          },
        }, headerIcon()))
      }
      if (open) {
        children.push(h(BoardDialog, {
          key: 'gb-dialog',
          sessionId: dialogSessionId,
          t,
          onClose: () => store.close(),
        }))
      }
      return h(Fragment, null, children)
    }

    // --- recent-work rendering (spec §3.2 right column) ---------------------

    /** Two-digit padding for timeline clocks and local date keys. */
    function pad2(value) {
      return String(value).padStart(2, '0')
    }

    /** Local date key + clock + epoch ms of an ISO commit date; undefined on junk. */
    function localPartsOf(value) {
      const ms = typeof value === 'string' ? Date.parse(value) : NaN
      if (!Number.isFinite(ms)) return undefined
      const date = new Date(ms)
      return {
        key: date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()),
        time: pad2(date.getHours()) + ':' + pad2(date.getMinutes()),
        ms,
      }
    }

    /**
     * "How long ago" label. Built from locale keys only (never literal prose),
     * so the column stays bilingual without guessing a host locale here.
     */
    function relativeTimeText(value, t) {
      const parts = localPartsOf(value)
      if (parts === undefined) return undefined
      const diff = Date.now() - parts.ms
      if (!(diff > 60000)) return t('relativeJustNow')
      const minutes = Math.floor(diff / 60000)
      if (minutes < 60) return t('relativeMinutes', { n: minutes })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return t('relativeHours', { n: hours })
      const days = Math.floor(hours / 24)
      if (days < 30) return t('relativeDays', { n: days })
      const months = Math.floor(days / 30)
      if (months < 12) return t('relativeMonths', { n: months })
      return t('relativeYears', { n: Math.floor(months / 12) })
    }

    /** `recent.days` → `[{ date, total }]`; junk rows dropped, negatives clamped. */
    function dailyTotalsOf(recent) {
      const days = recent !== undefined && Array.isArray(recent.days) ? recent.days : []
      const rows = []
      days.forEach((day) => {
        if (day === null || typeof day !== 'object') return
        if (typeof day.date !== 'string' || day.date === '') return
        const total = Number.isFinite(day.total) && day.total > 0 ? day.total : 0
        rows.push({ date: day.date, total })
      })
      return rows
    }

    /** Top five projects by window commits, for the ranking bars. */
    function rankRowsOf(recent) {
      const projects = recent !== undefined && Array.isArray(recent.projects) ? recent.projects : []
      return projects
        .filter((row) => row !== null && typeof row === 'object')
        .map((row) => ({
          projectId: typeof row.projectId === 'string' && row.projectId !== '' ? row.projectId : '',
          name: typeof row.name === 'string' && row.name !== ''
            ? row.name
            : typeof row.projectId === 'string' ? row.projectId : '',
          commits: Number.isFinite(row.commits) && row.commits > 0 ? row.commits : 0,
          lastCommitAt: typeof row.lastCommitAt === 'string' && row.lastCommitAt !== '' ? row.lastCommitAt : undefined,
        }))
        .sort((left, right) => right.commits - left.commits)
        .slice(0, 5)
    }

    /**
     * Timeline grouped by the *local* calendar day of each commit (spec §3.2),
     * newest day first; order inside a day follows the Host payload.
     */
    function timelineGroupsOf(recent) {
      const entries = recent !== undefined && Array.isArray(recent.timeline) ? recent.timeline : []
      const seen = new Map()
      const groups = []
      entries.forEach((entry) => {
        if (entry === null || typeof entry !== 'object') return
        const parts = localPartsOf(entry.date)
        if (parts === undefined) return
        let group = seen.get(parts.key)
        if (group === undefined) {
          group = { key: parts.key, rows: [] }
          seen.set(parts.key, group)
          groups.push(group)
        }
        group.rows.push({
          time: parts.time,
          project: typeof entry.projectName === 'string' && entry.projectName !== ''
            ? entry.projectName
            : typeof entry.projectId === 'string' ? entry.projectId : '',
          subject: typeof entry.subject === 'string' ? entry.subject : '',
        })
      })
      groups.sort((left, right) => (left.key < right.key ? 1 : left.key > right.key ? -1 : 0))
      return groups
    }

    /**
     * Chart box in viewBox units; CSS pins the rendered height to 120px. The
     * viewBox is stretched horizontally only (preserveAspectRatio="none"), so
     * bars scale with the column while staying proportional to each other.
     */
    const CHART_VIEW_WIDTH = 100
    const CHART_VIEW_HEIGHT = 120
    const CHART_BASELINE = 96
    const CHART_TOP = 8

    /**
     * Hand-drawn SVG daily bars: one rect per day, height scaled to the window
     * peak, `currentColor` + `fill-opacity` for the tonal ramp, one baseline,
     * and only the first/last date under the plot. No chart library involved.
     */
    function DailyChart(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const days = props.days
      const max = props.max
      const slot = CHART_VIEW_WIDTH / days.length
      const barWidth = Math.max(1, slot * 0.62)
      const columns = days.map((day, index) => {
        const height = (day.total / max) * (CHART_BASELINE - CHART_TOP)
        const x = index * slot + (slot - barWidth) / 2
        return h('g', { key: 'gb-bar-' + day.date },
          h('title', null, t('chartBarTitle', { date: day.date, count: day.total })),
          // Full-column hit area: a zero-commit day keeps its slot (and its
          // tooltip) instead of shifting the remaining bars.
          h('rect', {
            x: index * slot,
            y: 0,
            width: slot,
            height: CHART_BASELINE,
            fill: 'currentColor',
            fillOpacity: 0,
          }),
          h('rect', {
            x,
            y: CHART_BASELINE - height,
            width: barWidth,
            height,
            fill: 'currentColor',
            fillOpacity: day.total === 0 ? 0 : 0.35 + 0.5 * (day.total / max),
          }))
      })
      const axis = days.length === 1
        ? [h('span', { key: 'gb-axis-0' }, days[0].date)]
        : [
          h('span', { key: 'gb-axis-0' }, days[0].date),
          h('span', { key: 'gb-axis-1' }, days[days.length - 1].date),
        ]
      return h('div', { className: 'gb-chartDaily', 'data-git-board-chart': 'daily' },
        h('svg', {
          viewBox: '0 0 ' + CHART_VIEW_WIDTH + ' ' + CHART_VIEW_HEIGHT,
          preserveAspectRatio: 'none',
          width: '100%',
          height: CHART_VIEW_HEIGHT,
          role: 'img',
          'aria-label': t('chartDaily'),
          focusable: 'false',
        },
          h('line', {
            x1: 0,
            y1: CHART_BASELINE,
            x2: CHART_VIEW_WIDTH,
            y2: CHART_BASELINE,
            stroke: 'currentColor',
            strokeOpacity: 0.3,
            strokeWidth: 1,
            vectorEffect: 'non-scaling-stroke',
          }),
          columns),
        h('div', { className: 'gb-chartAxis' }, axis))
    }

    /** Horizontal ranking bars: length = commits / peak commits, top five. */
    function ProjectRank(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const rows = props.rows
      const max = props.max
      return h('div', { className: 'gb-rank', 'data-git-board-rank': '' },
        rows.map((row, index) => {
          const ago = relativeTimeText(row.lastCommitAt, t)
          const width = max > 0 ? Math.max(0, Math.min(100, (row.commits / max) * 100)) : 0
          return h('div', {
            key: 'gb-rank-' + index + '-' + row.projectId,
            className: 'gb-rankRow',
            title: row.projectId,
          },
            h('span', { className: 'gb-rankName' }, row.name),
            h('div', { className: 'gb-rankTrack' },
              h('div', { className: 'gb-rankBar', style: { width: width + '%' } })),
            h('span', { className: 'gb-rankValue' }, t('rankValue', {
              commits: row.commits,
              ago: ago === undefined ? t('unknownValue') : ago,
            })))
        }))
    }

    /** Day-grouped timeline; the newest three days show unless expanded. */
    function Timeline(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const groups = props.groups
      const expanded = props.expanded === true
      const visible = expanded ? groups : groups.slice(0, 3)
      const children = visible.map((group) => h('div', {
        key: 'gb-tl-day-' + group.key,
        className: 'gb-tlDay',
      },
        h('div', { className: 'gb-tlDayHead' },
          h('span', { className: 'gb-tlDayLabel' }, group.key),
          h('span', { className: 'gb-tlDayCount' }, t('timelineDayCount', { count: group.rows.length }))),
        h('ol', { className: 'gb-tlList' }, group.rows.map((row, index) => {
          const text = t('timelineRow', { time: row.time, project: row.project, subject: row.subject })
          return h('li', {
            key: 'gb-tl-row-' + group.key + '-' + index,
            className: 'gb-tlItem',
            title: text,
          },
            h('span', { className: 'gb-tlTime' }, row.time),
            h('span', { className: 'gb-tlDot', 'aria-hidden': 'true' }),
            h('span', { className: 'gb-tlBody' },
              h('span', { className: 'gb-tlProject' }, row.project),
              h('span', { className: 'gb-tlSubject' }, row.subject)))
        }))))
      if (groups.length > 3) {
        children.push(h('button', {
          key: 'gb-tl-toggle',
          type: 'button',
          className: 'gb-tlToggle',
          'aria-expanded': expanded ? 'true' : 'false',
          onClick: () => {
            if (typeof props.onToggle === 'function') props.onToggle()
          },
        }, expanded ? t('timelineCollapse') : t('timelineExpandAll')))
      }
      return h('div', { className: 'gb-timeline', 'data-git-board-timeline': '' }, children)
    }

    /**
     * Right column: window chips, summary, hand-drawn daily bars, project
     * ranking and the day-grouped timeline. While `recent` is missing the
     * skeleton stays; a window with no commits renders one locale sentence
     * instead of empty charts (spec §3.2).
     */
    function RecentPanel(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const recent = props.recent !== null && typeof props.recent === 'object' ? props.recent : undefined
      const loading = props.loading === true
      const windowDays = WINDOWS.indexOf(props.windowDays) >= 0 ? props.windowDays : DEFAULT_WINDOW
      const [showAllDays, setShowAllDays] = useState(false)

      // A different window is a different dataset: collapse back to 3 days.
      useEffect(() => {
        setShowAllDays(false)
      }, [windowDays])

      const totalCommits = recent !== undefined && Number.isFinite(recent.totalCommits) ? recent.totalCommits : undefined
      const activeProjects = recent !== undefined && Number.isFinite(recent.activeProjects) ? recent.activeProjects : undefined
      const days = dailyTotalsOf(recent)
      const maxDay = days.reduce((max, day) => (day.total > max ? day.total : max), 0)
      const ranked = rankRowsOf(recent)
      const groups = timelineGroupsOf(recent)
      const hasData = maxDay > 0 || ranked.length > 0 || groups.length > 0
      const phase = recent === undefined ? (loading ? 'loading' : 'empty') : hasData ? 'ready' : 'empty'

      const chips = WINDOWS.map((days) => h('button', {
        key: 'gb-window-' + days,
        type: 'button',
        className: 'gb-segBtn',
        'aria-pressed': days === windowDays ? 'true' : 'false',
        disabled: loading,
        onClick: () => {
          if (typeof props.onWindow === 'function') props.onWindow(days)
        },
      }, t('windowDays', { days })))

      const summary = recent === undefined
        ? null
        : h('div', {
          className: 'gb-summary',
          'data-git-board-total-commits': String(totalCommits === undefined ? 0 : totalCommits),
          'data-git-board-active-projects': String(activeProjects === undefined ? 0 : activeProjects),
        }, t('recentSummary', {
          commits: totalCommits === undefined ? 0 : totalCommits,
          projects: activeProjects === undefined ? 0 : activeProjects,
        }))

      const blocks = []
      if (maxDay > 0) {
        blocks.push(h('div', { key: 'gb-block-chart', className: 'gb-block' },
          h('div', { className: 'gb-blockTitle' }, t('chartDaily')),
          h(DailyChart, { t, days, max: maxDay })))
      }
      if (ranked.length > 0) {
        blocks.push(h('div', { key: 'gb-block-rank', className: 'gb-block' },
          h('div', { className: 'gb-blockTitle' }, t('rankTitle')),
          h(ProjectRank, { t, rows: ranked, max: ranked[0].commits })))
      }
      if (groups.length > 0) {
        blocks.push(h('div', { key: 'gb-block-timeline', className: 'gb-block' },
          h('div', { className: 'gb-blockTitle' }, t('timelineTitle')),
          h(Timeline, {
            t,
            groups,
            expanded: showAllDays,
            onToggle: () => setShowAllDays((previous) => !previous),
          })))
      }

      let body
      if (recent === undefined) {
        body = h('div', {
          className: 'gb-chart',
          'data-git-board-window': String(windowDays),
          'data-git-board-days': '0',
        }, loading
          ? [
            h('span', { key: 'gb-spin', className: 'gb-spinner', 'aria-hidden': 'true' }),
            h('span', { key: 'gb-spin-text' }, t('loading')),
          ]
          : t('recentEmpty'))
      } else if (!hasData) {
        body = h('div', {
          className: 'gb-chart',
          'data-git-board-window': String(windowDays),
          'data-git-board-days': String(days.length),
        }, t('recentEmpty'))
      } else {
        body = h('div', {
          className: 'gb-recentBody',
          'data-git-board-window': String(windowDays),
          'data-git-board-days': String(days.length),
        }, blocks)
      }

      return h('section', {
        className: 'gb-col gb-colRight',
        'data-git-board-recent': phase,
        'aria-label': t('recentWork'),
      },
        h('div', { className: 'gb-sectionHead' },
          h('span', { className: 'gb-sectionTitle' }, t('recentWork')),
          h('span', { className: 'gb-seg', role: 'group', 'aria-label': t('windowLabel') }, chips)),
        summary,
        body)
    }

    /**
     * The modal. Opens on the header icon or on `/git-board`, loads the snapshot
     * through `remote.commands.execute(sessionId, '/git-board snapshot', [])`,
     * and keeps every mutation (check / sync / ignore / recent) on the same
     * command face.
     */
    function BoardDialog(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const sessionId = props.sessionId
      const sessionKey = sessionKeyOf(sessionId)
      const onClose = typeof props.onClose === 'function' ? props.onClose : () => {}
      const panelRef = useRef(null)
      const restoreRef = useRef(null)
      const mountedRef = useRef(true)
      const closeRef = useRef(onClose)
      closeRef.current = onClose

      const [snapshot, setSnapshot] = useState(null)
      const [status, setStatus] = useState('loading')
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState({})
      const [confirmId, setConfirmId] = useState(null)
      // A re-opened dialog starts on the window the user last picked for this
      // session; the payload's `recent.windowDays` is only the fallback.
      const [windowDays, setWindowDays] = useState(() => {
        const remembered = sessionKey === undefined ? undefined : windowDaysBySession.get(sessionKey)
        return WINDOWS.indexOf(remembered) >= 0 ? remembered : DEFAULT_WINDOW
      })
      const [windowBusy, setWindowBusy] = useState(false)
      const lastLineRef = useRef(SNAPSHOT_LINE)

      /** The window remembered for this session, if it is still a valid chip. */
      const rememberedWindowDays = () => {
        if (sessionKey === undefined) return undefined
        const value = windowDaysBySession.get(sessionKey)
        return WINDOWS.indexOf(value) >= 0 ? value : undefined
      }

      /** `sync.enabled` / `sync.autostash` from the payload; both default true. */
      const syncSettings = syncSettingsOf(snapshot)

      /** Merge one command payload into the table/recent state. */
      const applyOutcome = (data) => {
        if (data === null || typeof data !== 'object') return
        if (data.recent !== undefined && WINDOWS.indexOf(data.recent.windowDays) >= 0) {
          const incoming = data.recent.windowDays
          const remembered = rememberedWindowDays()
          if (remembered === undefined) {
            if (sessionKey !== undefined) windowDaysBySession.set(sessionKey, incoming)
            setWindowDays(incoming)
          } else if (remembered === incoming) {
            setWindowDays(incoming)
          }
          // A remembered choice wins over the payload's config default; `load`
          // then re-requests the remembered window (see below).
        }
        setSnapshot((previous) => {
          const base = previous === null || typeof previous !== 'object'
            ? { projects: [], recent: undefined, registryUpdatedAt: undefined, autoCheck: undefined, sync: undefined }
            : previous
          const next = {
            projects: base.projects,
            recent: base.recent,
            registryUpdatedAt: base.registryUpdatedAt,
            autoCheck: base.autoCheck,
            sync: base.sync,
          }
          if (Array.isArray(data.projects)) next.projects = data.projects
          if (data.recent !== undefined) next.recent = data.recent
          if (data.registryUpdatedAt !== undefined) next.registryUpdatedAt = data.registryUpdatedAt
          if (data.autoCheck !== undefined) next.autoCheck = data.autoCheck
          if (data.sync !== undefined) next.sync = data.sync
          return next
        })
      }

      /**
       * The one automatic `/git-board check` (no path = every project) that
       * `autoCheck: true` asks for. Rows show the pending state while it runs;
       * a failure rolls the markers back to the pre-check rows and adds one
       * notice line, so the local table stays readable.
       */
      const runAutoCheck = (rows) => {
        const baseline = rows
        setSnapshot((previous) => {
          if (previous === null || typeof previous !== 'object') return previous
          return {
            ...previous,
            projects: baseline.map((row) => (
              row !== null && typeof row === 'object' ? { ...row, remoteState: 'pending' } : row
            )),
          }
        })
        setBusy(() => {
          const next = {}
          baseline.forEach((row, index) => {
            if (row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id !== '') next[row.id] = 'check'
            else next['row-' + index] = 'check'
          })
          return next
        })
        const restore = () => {
          setBusy({})
          setSnapshot((previous) => {
            if (previous === null || typeof previous !== 'object') return previous
            return { ...previous, projects: baseline }
          })
        }
        store.run(checkLine(''), sessionId).then((outcome) => {
          if (!mountedRef.current) return
          if (outcome !== null && typeof outcome === 'object' && outcome.ok === true) {
            setBusy({})
            applyOutcome(outcome.data)
            setStatus('ready')
            setError(null)
            return
          }
          restore()
          setNotice(t('autoCheckFailed', { detail: reasonTextOf(outcome, t) }))
        }, (failure) => {
          if (!mountedRef.current) return
          restore()
          setNotice(t('autoCheckFailed', { detail: String(failure && failure.message ? failure.message : failure) }))
        })
      }

      /**
       * Consume the payload's `autoCheck` request. The one-shot flag lives in a
       * module-level Map keyed by session, so closing and re-opening the dialog
       * (or a retry) never starts a second automatic check for that session.
       */
      const maybeAutoCheck = (data) => {
        if (data === null || typeof data !== 'object' || data.autoCheck !== true) return
        // No SessionId -> no bucket: check on every open, never mark it done
        // for some page-wide pseudo-session that other seats would inherit.
        if (sessionKey !== undefined && autoCheckedSessions.get(sessionKey) === true) return
        const rows = Array.isArray(data.projects) ? data.projects : []
        if (rows.length === 0) return
        if (sessionKey !== undefined) autoCheckedSessions.set(sessionKey, true)
        runAutoCheck(rows)
      }

      /** Reload the whole snapshot; `line` defaults to the data-entry subcommand. */
      const load = (line) => {
        const command = typeof line === 'string' && line !== '' ? line : SNAPSHOT_LINE
        lastLineRef.current = command
        setStatus('loading')
        setError(null)
        store.run(command, sessionId).then((outcome) => {
          if (!mountedRef.current) return
          if (outcome === null || typeof outcome !== 'object' || outcome.ok !== true) {
            setStatus('error')
            setError(reasonTextOf(outcome, t))
            if (isUnsupportedOutcome(outcome)) store.markUnsupported()
            return
          }
          applyOutcome(outcome.data)
          setStatus('ready')
          maybeAutoCheck(outcome.data)
          // The snapshot came back on the Host's configured window; a remembered
          // per-session choice re-reads that window instead of silently lying.
          const remembered = rememberedWindowDays()
          if (remembered !== undefined
            && outcome.data.recent !== undefined
            && outcome.data.recent.windowDays !== remembered) {
            switchWindow(remembered)
          }
        }, (failure) => {
          if (!mountedRef.current) return
          const message = String(failure && failure.message ? failure.message : failure)
          setStatus('error')
          setError(message)
          if (isUnsupportedOutcome({ detail: message })) store.markUnsupported()
        })
      }

      // Escape must be swallowed in the capture phase: the host turns a double
      // Escape into "stop the running turn" (spec §3.1, spike S1).
      useEffect(() => {
        const scope = typeof window !== 'undefined' ? window : undefined
        if (scope === undefined || typeof scope.addEventListener !== 'function') return undefined
        const onKeyDown = (event) => {
          if (event === null || typeof event !== 'object' || event.key !== 'Escape') return
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          closeRef.current()
        }
        scope.addEventListener('keydown', onKeyDown, true)
        return () => {
          scope.removeEventListener('keydown', onKeyDown, true)
        }
      }, [])

      // Scroll lock + focus hand-off: remember the opener, focus the first
      // control once, and restore both on unmount (spec §3.1).
      useEffect(() => {
        mountedRef.current = true
        const body = typeof document !== 'undefined' ? document.body : undefined
        const previousOverflow = body === undefined || body === null ? undefined : body.style.overflow
        if (body !== undefined && body !== null) body.style.overflow = 'hidden'
        const opener = typeof document !== 'undefined' && document.activeElement !== null ? document.activeElement : null
        restoreRef.current = opener
        const node = panelRef.current
        if (node !== null && node !== undefined) {
          const focusables = typeof node.querySelectorAll === 'function' ? node.querySelectorAll(FOCUSABLE) : []
          const first = focusables.length > 0 ? focusables[0] : node
          try {
            first.focus()
          } catch (error) {
            // Focus is best-effort; a detached tree must not break the dialog.
          }
        }
        return () => {
          mountedRef.current = false
          if (body !== undefined && body !== null) body.style.overflow = previousOverflow === undefined ? '' : previousOverflow
          const previous = restoreRef.current
          restoreRef.current = null
          if (previous !== null && previous !== undefined && typeof previous.focus === 'function') {
            try {
              previous.focus()
            } catch (error) {
              // The opener may be gone; nothing to restore.
            }
          }
        }
      }, [])

      useEffect(() => {
        mountedRef.current = true
        load(SNAPSHOT_LINE)
        return () => {
          mountedRef.current = false
        }
      }, [])

      /** Tab loops inside the panel; Shift+Tab from the first wraps to the last. */
      const onPanelKeyDown = (event) => {
        if (event === null || typeof event !== 'object' || event.key !== 'Tab') return
        const node = panelRef.current
        if (node === null || node === undefined) return
        const focusables = typeof node.querySelectorAll === 'function' ? node.querySelectorAll(FOCUSABLE) : []
        if (focusables.length === 0) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          try {
            node.focus()
          } catch (error) {
            // best-effort
          }
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const inside = active !== null && active !== undefined && typeof node.contains === 'function' && node.contains(active)
        if (!inside) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          try {
            first.focus()
          } catch (error) {
            // best-effort
          }
          return
        }
        if (event.shiftKey === true && active === first) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          try {
            last.focus()
          } catch (error) {
            // best-effort
          }
        } else if (event.shiftKey !== true && active === last) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          try {
            first.focus()
          } catch (error) {
            // best-effort
          }
        }
      }

      const onMaskMouseDown = (event) => {
        if (event === null || typeof event !== 'object') return
        if (event.target !== event.currentTarget) return
        closeRef.current()
      }

      /** Optimistically mark one row as checking without touching its numbers. */
      const markPending = (id) => {
        setSnapshot((previous) => {
          if (previous === null || typeof previous !== 'object' || !Array.isArray(previous.projects)) return previous
          return {
            ...previous,
            projects: previous.projects.map((row) => (
              row !== null && typeof row === 'object' && row.id === id ? { ...row, remoteState: 'pending' } : row
            )),
          }
        })
      }

      /** Undo `markPending` after a failed check (keeps the last known state). */
      const restoreRemote = (project) => {
        if (project === null || typeof project !== 'object') return
        setSnapshot((previous) => {
          if (previous === null || typeof previous !== 'object' || !Array.isArray(previous.projects)) return previous
          return {
            ...previous,
            projects: previous.projects.map((row) => (
              row !== null && typeof row === 'object' && row.id === project.id
                ? { ...row, remoteState: project.remoteState, remoteDetail: project.remoteDetail }
                : row
            )),
          }
        })
      }

      /**
       * Sync answers a plain-text receipt, so the row is refreshed locally:
       * spec §3.4 says a completed sync leaves the row `fresh`.
       */
      const markFresh = (id) => {
        setSnapshot((previous) => {
          if (previous === null || typeof previous !== 'object' || !Array.isArray(previous.projects)) return previous
          return {
            ...previous,
            projects: previous.projects.map((row) => {
              if (row === null || typeof row !== 'object' || row.id !== id) return row
              const next = { ...row, remoteState: 'fresh', checkedAt: Date.now() }
              delete next.remoteDetail
              return next
            }),
          }
        })
      }

      const setRowBusy = (id, action) => {
        setBusy((previous) => {
          const next = { ...previous }
          if (action === undefined) delete next[id]
          else next[id] = action
          return next
        })
      }

      /**
       * Merge exactly one row from a check payload. `/git-board check <path>`
       * still returns the whole list (other rows re-read with `remoteState:
       * 'unknown'`), so only the refreshed row is taken and the remaining rows
       * keep the freshness they already show.
       */
      const mergeCheckedRow = (id, rows) => {
        const fresh = rows.find((row) => row !== null && typeof row === 'object'
          && (row.id === id || (typeof row.path === 'string' && row.path === id)))
        if (fresh === undefined) return false
        setSnapshot((previous) => {
          if (previous === null || typeof previous !== 'object' || !Array.isArray(previous.projects)) return previous
          return {
            ...previous,
            projects: previous.projects.map((row) => (
              row !== null && typeof row === 'object'
                && (row.id === id || (typeof row.path === 'string' && row.path === id))
                ? fresh
                : row
            )),
          }
        })
        return true
      }

      /**
       * `/git-board sync` answers a plain-text receipt, so the row is refreshed
       * with a targeted check right away. If that refresh fails the existing
       * local fallback applies (`markFresh`) and the user hears nothing new.
       */
      const refreshRowAfterSync = (project, id) => {
        markPending(id)
        setRowBusy(id, 'check')
        const fallback = () => {
          setRowBusy(id, undefined)
          markFresh(id)
        }
        store.run(checkLine(commandPathOf(project)), sessionId).then((outcome) => {
          if (!mountedRef.current) return
          setRowBusy(id, undefined)
          if (outcome !== null && typeof outcome === 'object' && outcome.ok === true
            && outcome.data !== null && typeof outcome.data === 'object') {
            const rows = Array.isArray(outcome.data.projects) ? outcome.data.projects : []
            if (mergeCheckedRow(id, rows)) {
              setStatus('ready')
              setError(null)
              return
            }
          }
          fallback()
        }, () => {
          if (!mountedRef.current) return
          fallback()
        })
      }

      const FAILED_KEYS = { check: 'checkFailed', sync: 'syncFailed', ignore: 'ignoreFailed' }

      /**
       * Run one per-row command and replace the returned lists. `projects` is
       * authoritative for check/ignore/sync; `recent` for the window switch.
       */
      const runRowCommand = (project, action, line) => {
        if (project === null || typeof project !== 'object') return
        // The button is disabled, and a confirm sheet opened before a payload
        // turned sync off must not slip through either.
        if (action === 'sync' && syncSettings.enabled === false) return
        const id = typeof project.id === 'string' ? project.id : pathOf(project)
        setRowBusy(id, action)
        setNotice(null)
        if (action === 'check') markPending(id)
        store.run(line, sessionId).then((outcome) => {
          if (!mountedRef.current) return
          setRowBusy(id, undefined)
          const receiptOnly = outcome !== null && typeof outcome === 'object'
            && outcome.ok !== true && outcome.commandSucceeded === true
          if (receiptOnly) {
            // `/git-board sync` answers a plain-text receipt (Host design §5.3);
            // check/ignore must answer a payload, so a receipt there is a fault.
            if (action === 'sync') {
              setStatus('ready')
              refreshRowAfterSync(project, id)
              return
            }
            if (action === 'check') restoreRemote(project)
            const receiptKey = FAILED_KEYS[action] === undefined ? 'errorUnknown' : FAILED_KEYS[action]
            setNotice(t(receiptKey, { detail: t('errorNoPayload') }))
            return
          }
          if (outcome === null || typeof outcome !== 'object' || outcome.ok !== true) {
            if (action === 'check') restoreRemote(project)
            const key = FAILED_KEYS[action] === undefined ? 'errorUnknown' : FAILED_KEYS[action]
            setNotice(t(key, { detail: reasonTextOf(outcome, t) }))
            return
          }
          applyOutcome(outcome.data)
          setStatus('ready')
          setError(null)
        }, (failure) => {
          if (!mountedRef.current) return
          setRowBusy(id, undefined)
          if (action === 'check') restoreRemote(project)
          const key = FAILED_KEYS[action] === undefined ? 'errorUnknown' : FAILED_KEYS[action]
          setNotice(t(key, { detail: String(failure && failure.message ? failure.message : failure) }))
        })
      }

      /**
       * Jump to this project's workspace session (spec §2). The button's
       * visible/disabled state was already decided by `nav.match` at render
       * time; this handler only runs `nav.jump`, closes the modal on success
       * and turns every failure into a readable row notice — the same channel
       * check/sync/ignore use — leaving the modal open with the row's buttons
       * restored.
       */
      const openProject = (project) => {
        if (project === null || typeof project !== 'object') return
        const nav = store.navigator()
        if (nav === undefined || nav === null || typeof nav.jump !== 'function') return
        const id = typeof project.id === 'string' ? project.id : pathOf(project)
        setRowBusy(id, 'open')
        setNotice(null)
        const fail = (outcome) => {
          if (!mountedRef.current) return
          setRowBusy(id, undefined)
          setNotice(t('openWorkspaceFailed', { detail: openFailureTextOf(outcome, t) }))
        }
        let pending
        try {
          pending = nav.jump(pathOf(project))
        } catch (error) {
          fail({ reason: 'exception', detail: String(error && error.message ? error.message : error) })
          return
        }
        Promise.resolve(pending).then((outcome) => {
          if (!mountedRef.current) return
          if (outcome !== null && typeof outcome === 'object' && outcome.ok === true) {
            // Success = the host switched the main view; the board closes over
            // the old session and must not stay on top of the new one.
            store.close()
            return
          }
          fail(outcome)
        }, (failure) => {
          fail({ reason: 'exception', detail: String(failure && failure.message ? failure.message : failure) })
        })
      }

      /** Window switch: reads local git only, so it never touches the network. */
      const switchWindow = (days) => {
        if (WINDOWS.indexOf(days) < 0 || windowBusy === true) return
        const previousWindow = windowDays
        const previousRemembered = rememberedWindowDays()
        // Remember the choice for this session as soon as it is made; a failed
        // request rolls both the chip and the memory back. A session-less seat
        // keeps no memory at all, so nothing leaks to another session.
        if (sessionKey !== undefined) windowDaysBySession.set(sessionKey, days)
        setWindowBusy(true)
        setNotice(null)
        setWindowDays(days)
        const rollbackWindow = () => {
          setWindowDays(previousWindow)
          if (sessionKey === undefined) return
          if (previousRemembered === undefined) windowDaysBySession.delete(sessionKey)
          else windowDaysBySession.set(sessionKey, previousRemembered)
        }
        store.run(recentLine(days), sessionId).then((outcome) => {
          if (!mountedRef.current) return
          setWindowBusy(false)
          if (outcome === null || typeof outcome !== 'object' || outcome.ok !== true) {
            rollbackWindow()
            setNotice(t('recentFailed', { detail: reasonTextOf(outcome, t) }))
            return
          }
          applyOutcome(outcome.data)
          setStatus('ready')
        }, (failure) => {
          if (!mountedRef.current) return
          setWindowBusy(false)
          rollbackWindow()
          setNotice(t('recentFailed', { detail: String(failure && failure.message ? failure.message : failure) }))
        })
      }

      const projects = snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.projects)
        ? snapshot.projects
        : []
      const recent = snapshot !== null && typeof snapshot === 'object' && snapshot.recent !== null && typeof snapshot.recent === 'object'
        ? snapshot.recent
        : undefined
      const confirmProject = confirmId === null
        ? undefined
        : projects.find((project) => project !== null && typeof project === 'object' && project.id === confirmId)

      const rowText = (project) => {
        const detached = project !== null && typeof project === 'object' && project.detached === true
        const upstream = project !== null && typeof project === 'object' && typeof project.upstream === 'string' && project.upstream !== ''
          ? project.upstream
          : undefined
        const branchText = detached
          ? t('detached')
          : project !== null && typeof project === 'object' && typeof project.branch === 'string' && project.branch !== ''
            ? project.branch
            : t('unknownValue')
        const dirtyValue = project !== null && typeof project === 'object' ? project.dirty : undefined
        // `null` means the Host could not read `git status` (sync spec §4): show
        // the unknown dash, never a fake `0`, and surface the reason in the
        // remote cell so the row explains itself.
        const dirtyKnown = typeof dirtyValue === 'number' && Number.isFinite(dirtyValue)
        const dirty = dirtyKnown ? String(dirtyValue) : t('unknownValue')
        const aheadBehind = aheadBehindOf(project)
        const remoteState = project !== null && typeof project === 'object' && typeof project.remoteState === 'string'
          ? project.remoteState
          : 'unknown'
        const remoteDetail = project !== null && typeof project === 'object' && typeof project.remoteDetail === 'string'
          ? project.remoteDetail
          : ''
        let remoteText = t('remoteUnknown')
        let remoteClass = 'gb-muted'
        // `remotes` 缺失（旧宿主载荷）按「有远端」处理，避免误禁用检查按钮。
        const remotes = project !== null && typeof project === 'object' && Array.isArray(project.remotes)
          ? project.remotes
          : null
        const hasRemote = remotes === null ? true : remotes.length > 0
        if (remoteState === 'pending') {
          remoteText = t('remotePending')
          remoteClass = 'gb-warn'
        } else if (remoteState === 'none' || hasRemote === false) {
          remoteText = t('remoteNone')
          remoteClass = 'gb-muted'
        } else if (remoteState === 'fresh') {
          remoteText = t('remoteFresh')
          remoteClass = 'gb-ok'
        } else if (remoteState === 'stale') {
          remoteText = t('remoteStale')
          remoteClass = 'gb-warn'
        } else if (remoteState === 'error') {
          remoteText = remoteDetail === '' ? t('remoteError') : t('remoteErrorDetail', { detail: remoteDetail })
          remoteClass = 'gb-error'
        }
        if (dirtyKnown !== true && remoteState === 'error' && remoteDetail !== '') {
          // The Host flags a failed local read as `remoteState: 'error'` and
          // parks the reason in `remoteDetail`; keep it visible next to the
          // unknown dirty count instead of leaving the row unexplained.
          remoteText = t('remoteErrorDetail', { detail: remoteDetail })
          remoteClass = 'gb-error'
        }
        return {
          detached,
          upstream,
          hasRemote,
          branchText,
          dirty,
          aheadBehindText: aheadBehind === undefined
            ? t('unknownValue')
            : t('aheadBehind', { behind: aheadBehind.behind, ahead: aheadBehind.ahead }),
          remoteText,
          remoteClass,
        }
      }

      const renderTable = () => {
        // Read once per render: the navigator is a plain bridge, not a store
        // subscription. `undefined` = no services -> no open buttons at all.
        const nav = store.navigator()
        const canOpen = nav !== undefined && nav !== null && typeof nav.match === 'function'
        const body = projects.map((project, index) => {
          const id = project !== null && typeof project === 'object' && typeof project.id === 'string' ? project.id : 'row-' + index
          const name = project !== null && typeof project === 'object' && typeof project.name === 'string' && project.name !== ''
            ? project.name
            : pathOf(project)
          const path = pathOf(project)
          const commandPath = commandPathOf(project)
          const text = rowText(project)
          const rowAction = busy[id]
          const disabled = rowAction !== undefined
          const checkDisabled = disabled || text.detached || text.hasRemote === false
          const syncDisabled = disabled || text.detached || text.upstream === undefined || text.hasRemote === false || syncSettings.enabled === false
          const syncTitle = syncSettings.enabled === false
            ? t('syncDisabledHint')
            : text.hasRemote === false
              ? t('noRemoteHint')
              : text.detached ? t('detachedHint') : text.upstream === undefined ? t('noUpstreamHint') : undefined
          const checkTitle = text.hasRemote === false
            ? t('noRemoteHint')
            : text.detached ? t('detachedHint') : undefined
          // workspaceId | null | undefined: undefined (services absent) keeps
          // the whole open column out; null (path not a workspace) disables it.
          const openTarget = canOpen ? nav.match(path) : undefined
          const openButton = openTarget === undefined ? null : h('button', {
            type: 'button',
            className: 'gb-btn',
            disabled: disabled || openTarget === null,
            title: openTarget === null ? t('openNotWorkspaceHint') : t('openWorkspaceHint'),
            'aria-busy': rowAction === 'open' ? 'true' : 'false',
            onClick: () => openProject(project),
          }, rowAction === 'open' ? t('openingWorkspace') : t('openWorkspace'))
          const rows = [
            h('tr', {
              key: 'gb-row-' + id,
              'data-git-board-row': '',
              'data-git-board-project': path,
            },
              h('td', null,
                h('span', { className: 'gb-name', title: path }, name),
                h('span', { className: 'gb-path', title: path }, path)),
              h('td', { className: 'gb-mono' }, text.branchText),
              h('td', { className: 'gb-num' }, text.dirty),
              h('td', { className: 'gb-num' }, text.aheadBehindText),
              h('td', { className: remoteClassOf(text.remoteClass) }, text.remoteText),
              h('td', null,
                h('div', { className: 'gb-actions' },
                  openButton,
                  h('button', {
                    type: 'button',
                    className: 'gb-btn',
                    disabled: checkDisabled,
                    title: checkTitle,
                    'aria-busy': rowAction === 'check' ? 'true' : 'false',
                    onClick: () => runRowCommand(project, 'check', checkLine(commandPath)),
                  }, rowAction === 'check' ? t('checking') : t('check')),
                  h('button', {
                    type: 'button',
                    className: 'gb-btn',
                    disabled: syncDisabled,
                    title: syncTitle,
                    'aria-busy': rowAction === 'sync' ? 'true' : 'false',
                    onClick: () => setConfirmId(id),
                  }, rowAction === 'sync' ? t('syncing') : t('sync')),
                  h('button', {
                    type: 'button',
                    className: 'gb-btn',
                    disabled,
                    'aria-busy': rowAction === 'ignore' ? 'true' : 'false',
                    onClick: () => runRowCommand(project, 'ignore', ignoreLine(commandPath)),
                  }, rowAction === 'ignore' ? t('ignoring') : t('ignore'))))),
          ]
          if (confirmProject !== undefined && project !== null && typeof project === 'object' && confirmProject.id === project.id) {
            const commands = syncCommandsOf(project, syncSettings.autostash)
            const confirmCell = h('td', { className: 'gb-confirmCell', colSpan: 6 },
              h('div', { className: 'gb-confirm', role: 'group', 'aria-label': t('confirmTitle', { name }) },
                h('div', { className: 'gb-confirmTitle' }, t('confirmTitle', { name })),
                h('div', { className: 'gb-confirmIntro' }, t('confirmIntro')),
                h('code', { className: 'gb-cmd' }, commands.fetch),
                h('code', { className: 'gb-cmd' }, commands.pull),
                h('div', { className: 'gb-confirmNote' }, t('confirmConflictNote')),
                h('div', { className: 'gb-confirmActions' },
                  h('button', {
                    type: 'button',
                    className: 'gb-btn',
                    onClick: () => setConfirmId(null),
                  }, t('confirmCancel')),
                  h('button', {
                    type: 'button',
                    className: 'gb-btn gb-btnPrimary',
                    onClick: () => {
                      setConfirmId(null)
                      runRowCommand(project, 'sync', syncLine(commandPath))
                    },
                  }, t('confirmRun')))))
            rows.push(h('tr', { key: 'gb-confirm-' + id }, confirmCell))
          }
          return rows
        })

        return h('div', { className: 'gb-tableWrap' },
          h('table', { className: 'gb-table', 'data-git-board-table': '' },
            h('thead', null,
              h('tr', null,
                h('th', { scope: 'col' }, t('colProject')),
                h('th', { scope: 'col' }, t('colBranch')),
                h('th', { scope: 'col' }, t('colDirty')),
                h('th', { scope: 'col' }, t('colAheadBehind')),
                h('th', { scope: 'col' }, t('colRemote')),
                h('th', { scope: 'col' }, t('colActions')))),
            h('tbody', null, body)))
      }

      const renderSkeleton = () => h('div', { className: 'gb-skelList', 'aria-hidden': 'true' },
        [0, 1, 2].map((index) => h('div', { key: 'gb-skel-' + index, className: 'gb-skelRow' },
          h('span', { className: 'gb-skelBar gb-skelWide' }),
          h('span', { className: 'gb-skelBar gb-skelNarrow' }),
          h('span', { className: 'gb-skelBar gb-skelNarrow' }),
          h('span', { className: 'gb-skelBar gb-skelNarrow' }))))

      const retry = () => load(lastLineRef.current)

      const leftChildren = [
        h('div', { key: 'gb-head', className: 'gb-sectionHead' },
          h('span', { className: 'gb-sectionTitle' }, t('projectStatus')),
          h('span', { className: 'gb-count' }, t('projectsCount', { count: projects.length }))),
      ]

      if (error !== null && snapshot !== null) {
        leftChildren.push(h('div', { key: 'gb-banner', className: 'gb-banner', role: 'alert' },
          h('span', { className: 'gb-bannerText', title: error }, t('errorBanner', { detail: error })),
          h('button', { type: 'button', className: 'gb-btn', onClick: retry }, t('retry'))))
      }
      if (notice !== null) {
        leftChildren.push(h('div', { key: 'gb-notice', className: 'gb-notice', role: 'status' }, notice))
      }

      if (snapshot === null && status === 'loading') {
        leftChildren.push(h('div', { key: 'gb-skeleton' }, renderSkeleton()))
      } else if (snapshot === null && status === 'error') {
        leftChildren.push(h('div', { key: 'gb-failed', className: 'gb-centerState' },
          h('span', { className: 'gb-error' }, error === null ? t('errorUnknown') : error),
          h('button', { type: 'button', className: 'gb-btn', onClick: retry }, t('retry'))))
      } else if (projects.length === 0) {
        leftChildren.push(h('div', { key: 'gb-empty', className: 'gb-centerState' }, t('emptyRegistry')))
      } else {
        leftChildren.push(h('div', { key: 'gb-table' }, renderTable()))
      }

      const body = h('div', { className: 'gb-body' },
        h('section', { className: 'gb-col', 'data-git-board-projects': '', 'aria-label': t('projectStatus') },
          leftChildren),
        h(RecentPanel, {
          t,
          recent,
          windowDays,
          loading: status === 'loading' || windowBusy,
          onWindow: switchWindow,
        }))

      const node = h('div', {
        className: 'gb-root',
        'data-git-board-modal': '',
        onMouseDown: onMaskMouseDown,
      },
        h('style', { key: 'gb-css' }, DIALOG_CSS),
        h('div', {
          key: 'gb-panel',
          className: 'gb-panel',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('title'),
          tabIndex: -1,
          ref: panelRef,
          onKeyDown: onPanelKeyDown,
          'data-git-board-panel': '',
        },
          h('header', { className: 'gb-head' },
            h('span', { className: 'gb-title' }, t('title')),
            status === 'loading' && snapshot !== null
              ? h('span', { className: 'gb-headNote' }, t('loading'))
              : null,
            h('button', {
              type: 'button',
              className: 'gb-close',
              'aria-label': t('close'),
              title: t('close'),
              onClick: () => closeRef.current(),
            }, '✕')),
          body))

      const target = typeof document !== 'undefined' && document.body !== null && document.body !== undefined
        ? document.body
        : undefined
      if (typeof createPortal !== 'function' || target === undefined) return node
      return createPortal(node, target)
    }

    /** CSS class used by the remote status cell. */
    function remoteClassOf(className) {
      return typeof className === 'string' && className !== '' ? className : 'gb-muted'
    }

    // --- plugin -------------------------------------------------------------

    /**
     * Required services: the slot registry and the dictionary. Everything else
     * is read through `ctx.get(...)`, which resolves a service without an
     * `inject` declaration and answers undefined when it is absent — so a host
     * without `remote.commands` still shows the header icon and an honest
     * "no client command surface" error instead of going inactive.
     */
    const inject = ['slots', 'locale']

    /**
     * Run one Host command through the same admission path the `/` menu uses.
     * Never throws; missing services and a missing SessionId each get their own
     * readable failure so the dialog can explain itself.
     */
    function runCommand(ctx, line, sessionId) {
      return (async () => {
        let commands
        try {
          commands = typeof ctx.get === 'function' ? ctx.get('remote.commands') : undefined
          if (commands === undefined || commands === null) {
            // Older cores have no `ctx.get` for the nested name: fall back to
            // the dotted face, which throws when it is not injected.
            const remote = ctx.remote
            commands = remote === undefined || remote === null ? undefined : remote.commands
          }
        } catch (error) {
          commands = undefined
        }
        if (commands === undefined || commands === null || typeof commands.execute !== 'function') {
          // A client with no command surface is not a missing command: report
          // `no-service`, which shows the error banner without latching the
          // header icon off.
          return { ok: false, reason: 'no-service' }
        }
        let result
        try {
          result = await commands.execute(sessionId, line, [])
        } catch (error) {
          if (sessionId === undefined) return { ok: false, reason: 'no-session' }
          return { ok: false, reason: 'exception', detail: String(error && error.message ? error.message : error) }
        }
        const parsed = parseCommandResult(result)
        if (parsed.ok !== true && sessionId === undefined && parsed.reason === 'rpc') {
          return { ok: false, reason: 'no-session', detail: parsed.detail }
        }
        return parsed
      })()
    }

    /**
     * Resolve an optional client service by name without an `inject`
     * declaration. Workspace services are optional (headless / SDK hosts): a
     * missing one must hide just the open button, never deactivate the whole
     * plugin, so the names stay out of `inject` and are read through
     * `ctx.get(...)` like `remote.commands` below. A core without `ctx.get`
     * simply gets the fail-open path.
     */
    function serviceOf(ctx, name) {
      if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') return undefined
      try {
        const service = ctx.get(name)
        return service === undefined || service === null ? undefined : service
      } catch (error) {
        return undefined
      }
    }

    /**
     * Build the store-facing workspace navigator (spec §4).
     *
     * `match` is synchronous and reads the live `workspaces.list` snapshot;
     * it answers `undefined` when either service (or its snapshot shape) is
     * unusable so the dialog hides the open column instead of rendering dead
     * buttons. `jump` re-resolves the workspace id and calls the typed
     * `openWorkspace(workspaceId)` (connectBlank reuse/create + replaceMain
     * reveal, i.e. the view actually switches), normalizing every throw into
     * `{ ok:false, reason:'exception', detail }`.
     */
    function createNavigator(ctx) {
      const workspaceItems = () => {
        const workspaces = serviceOf(ctx, 'workspaces')
        const list = workspaces === undefined ? undefined : workspaces.list
        if (list === undefined || list === null || typeof list.getSnapshot !== 'function') return undefined
        let snapshot
        try {
          snapshot = list.getSnapshot()
        } catch (error) {
          return undefined
        }
        if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.items)) return undefined
        return snapshot.items
      }
      const uiWorkspaceOf = () => {
        const uiWorkspace = serviceOf(ctx, 'uiWorkspace')
        if (uiWorkspace === undefined || typeof uiWorkspace.openWorkspace !== 'function') return undefined
        return uiWorkspace
      }
      return {
        match(path) {
          const items = workspaceItems()
          if (items === undefined || uiWorkspaceOf() === undefined) return undefined
          return findWorkspaceByPath(items, path)
        },
        jump(path) {
          return (async () => {
            const items = workspaceItems()
            const uiWorkspace = uiWorkspaceOf()
            if (items === undefined || uiWorkspace === undefined) return { ok: false, reason: 'no-service' }
            const workspaceId = findWorkspaceByPath(items, path)
            if (workspaceId === null) return { ok: false, reason: 'not-workspace' }
            try {
              await uiWorkspace.openWorkspace(workspaceId)
              return { ok: true }
            } catch (error) {
              return { ok: false, reason: 'exception', detail: String(error && error.message ? error.message : error) }
            }
          })()
        },
      }
    }

    function apply(ctx) {
      const slots = ctx.slots
      const locale = ctx.locale
      if (slots === undefined || slots === null || locale === undefined || locale === null) {
        console.warn('git-board: missing slots/locale services; the board stays inactive')
        return
      }

      ctx.effect(() => locale.register(NS, { zh, en }), 'git-board: dictionaries')

      // The dialog reaches the command face through the store; the runner is
      // dropped and the open state reset when this plugin is disposed. The
      // reset also clears the unsupported latch, so a re-applied plugin can
      // show its header icon again without a page refresh.
      store.setRunner((line, sessionId) => runCommand(ctx, line, sessionId))
      // The workspace navigator shares the runner's lifecycle: dropped on
      // dispose, so a disposed plugin cannot jump from a stale modal.
      store.setNavigator(createNavigator(ctx))
      ctx.effect(() => () => {
        store.setRunner(undefined)
        store.setNavigator(undefined)
        store.reset()
      }, 'git-board: modal bridge')

      // `/git-board …` typed in the composer opens the modal. This listener is
      // an observer only — it never cancels the command the Host already ran.
      ctx.effect(() => ctx.on('command/executed', (...args) => {
        const info = commandInfoOf(args)
        if (!isBoardCommand(info)) return
        store.open(info.sessionId)
      }), 'git-board: open on command')

      // Two conditional entry points; the host never mounts both at once:
      //   - `conversation.session.header.utilities` — a Session with content
      //     (top-right of the title row, next to the more menu);
      //   - `conversation.hero.options` — a brand-new blank Session, where the
      //     host hides the whole header chrome (`hideChrome`), so the utilities
      //     seat is not rendered at all. The hero row exists exactly then.
      // Both seats are session-scoped, so the icon always knows its SessionId.
      const seatDefinition = (name, id) => ({
        name,
        id,
        locale: NS,
        inject: (arg) => {
          // One trace per page: whether the seat's `inject` gets the SessionId
          // string or an object is still unconfirmed on a real host (spec §10).
          if (seatArgLogged !== true) {
            seatArgLogged = true
            if (typeof console !== 'undefined' && typeof console.debug === 'function') {
              console.debug('[git-board] seat arg', typeof arg)
            }
          }
          return {
            sessionId: sessionIdOf(arg),
            open: () => store.open(sessionIdOf(arg)),
          }
        },
      })

      ctx.effect(() => slots.inject('conversation.session.header.utilities', () => slots.register(
        seatDefinition('conversation.session.header.utilities', 'git-board.header'),
        HeaderButton,
      )), 'git-board: session header button')

      // Fail-open: a host without the hero seat only loses the blank-session icon.
      ctx.effect(() => {
        try {
          return slots.inject('conversation.hero.options', () => slots.register(
            seatDefinition('conversation.hero.options', 'git-board.hero'),
            HeaderButton,
          ))
        } catch (error) {
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('git-board: no blank-session hero seat; the header icon still works', error)
          }
          return undefined
        }
      }, 'git-board: blank-session hero button')
    }

    exports.NS = NS
    exports.apply = apply
    exports.inject = inject
    // Exposed for the offline regression: locale/*.json must mirror these.
    exports.dictionaries = { zh, en }
    exports.store = store
    exports.pure = {
      PAYLOAD_PREFIX,
      COMMAND_NAME,
      SNAPSHOT_LINE,
      WINDOWS,
      DEFAULT_WINDOW,
      DIALOG_CSS,
      firstText,
      nameWithoutSlash,
      sessionIdOf,
      sessionKeyOf,
      commandInfoOf,
      isBoardCommand,
      normalizeSnapshot,
      syncSettingsOf,
      parsePayloadText,
      extractCommandPayload,
      parseCommandResult,
      reasonTextOf,
      isUnsupportedOutcome,
      aheadBehindOf,
      commandLineOf,
      checkLine,
      syncLine,
      ignoreLine,
      recentLine,
      pathOf,
      commandPathOf,
      syncCommandsOf,
      normalizeWorkspacePath,
      findWorkspaceByPath,
      openFailureTextOf,
    }
    return module.exports
  },
})
