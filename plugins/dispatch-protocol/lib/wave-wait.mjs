// 0.29.0 阶段 A：整波收集 `dispatch_collect` 的纯等待 runner 与谓词。
//
// 本模块不依赖宿主或 Cordis：输入是当前根 Agent 的 inbox/事件 ctx、调用方
// AbortSignal、宿主 `waitForTreeWork(root)` 与可选假时钟。它不 claim/remove
// inbox 输入，也不取消子代理；所有路径都在 settled 前清理自己的监听与计时器。

export const COLLECT_TOOL_NAME = 'dispatch_collect'
export const WAIT_AGENT_TOOL_NAME = 'wait_agent'
export const DEFAULT_COLLECT_TIMEOUT_MS = 900_000
export const MIN_COLLECT_TIMEOUT_MS = 10_000
export const MAX_COLLECT_TIMEOUT_MS = 3_600_000

/** Source kinds that wake a collect early; subagent-settled deliberately does not. */
export const WAVE_WAIT_MESSAGE_KINDS = Object.freeze(['user', 'agent-message'])

/**
 * Whether one inbox message should end the wait as `message`.
 * @param message - host `UserMessage` payload, or anything else.
 * @returns true only for a `user` or `agent-message` source.
 */
export function isWaveMessage(message) {
  const kind = message?.source?.kind
  return WAVE_WAIT_MESSAGE_KINDS.includes(kind)
}

/**
 * Read-only check of both pending inbox queues.
 * @param inbox - the Agent's inbox (nextStep / nextTurn arrays).
 * @returns true when a relevant message is already pending.
 */
export function hasPendingWaveMessage(inbox) {
  try {
    const nextStep = Array.isArray(inbox?.nextStep) ? inbox.nextStep : []
    const nextTurn = Array.isArray(inbox?.nextTurn) ? inbox.nextTurn : []
    return nextStep.some(isWaveMessage) || nextTurn.some(isWaveMessage)
  } catch {
    return false
  }
}

/**
 * Wait once for the current subagent tree's work, or for relevant inbox input.
 *
 * Order is frozen: install inbox listener → install abort listener/check abort →
 * read pending queues → start timer and public wait. The first terminal outcome
 * wins; settled/idle recheck pending input so an already-pending message returns
 * `message`. A host wait rejection is always consumed, including after an abort
 * or timeout, so it can never surface as an unhandled rejection.
 * @param options - `{ agent, signal, timeoutMs, waitForTreeWork, setTimeoutFn, clearTimeoutFn }`.
 * @returns `Promise<'settled' | 'message' | 'timeout' | 'idle'>`, rejecting with the abort reason or wait error.
 */
export function runWaveWait({
  agent,
  signal,
  timeoutMs = DEFAULT_COLLECT_TIMEOUT_MS,
  waitForTreeWork,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const inbox = agent?.inbox
  return new Promise((resolve, reject) => {
    let active = true
    let timer
    let offInbox

    const cleanup = () => {
      if (timer !== undefined) {
        try {
          clearTimeoutFn(timer)
        } catch {
          // best-effort cleanup must not change the settled outcome
        }
        timer = undefined
      }
      if (typeof offInbox === 'function') {
        try {
          offInbox()
        } catch {
          // best-effort cleanup
        }
        offInbox = undefined
      }
      try {
        signal?.removeEventListener?.('abort', onAbort)
      } catch {
        // best-effort cleanup
      }
    }

    const finish = (status) => {
      if (!active) return
      active = false
      cleanup()
      resolve(status)
    }

    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- cancellation preserves the caller's exact AbortSignal reason.
    const fail = (error) => {
      if (!active) return
      active = false
      cleanup()
      reject(error)
    }

    function onAbort() {
      fail(signal?.reason)
    }

    function onInbox(payload) {
      if (!active) return
      if (isWaveMessage(payload?.message)) finish('message')
    }

    // 1) inbox listener first, so an arrival during setup is not lost.
    try {
      if (typeof agent?.ctx?.on === 'function') {
        const off = agent.ctx.on('agent/inbox/inserted', onInbox)
        if (!active) {
          if (typeof off === 'function') {
            try { off() } catch { /* already settled */ }
          }
        } else if (typeof off === 'function') {
          offInbox = off
        }
      }
    } catch (error) {
      fail(error)
      return
    }
    // A synchronous callback during registration may already have settled.
    if (!active) return

    // 2) abort listener and immediate abort check.
    try {
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    } catch (error) {
      fail(error)
      return
    }
    if (signal?.aborted) {
      onAbort()
      return
    }

    // 3) read-only pending check.
    if (hasPendingWaveMessage(inbox)) {
      finish('message')
      return
    }

    // 4) timer, then the public host wait. The wait promise always gets both
    // handlers attached synchronously; later rejections are consumed silently.
    try {
      timer = setTimeoutFn(() => {
        if (active) finish('timeout')
      }, timeoutMs)
      // A fake/patched timer may fire synchronously before returning its id.
      if (!active) {
        try {
          clearTimeoutFn(timer)
        } catch {
          // already settled; cleanup is best-effort
        }
        timer = undefined
        return
      }
    } catch (error) {
      fail(error)
      return
    }

    let work
    try {
      work = waitForTreeWork()
    } catch (error) {
      fail(error)
      return
    }
    Promise.resolve(work).then(
      (joined) => {
        if (!active) return
        if (hasPendingWaveMessage(inbox)) finish('message')
        else finish(joined === true ? 'settled' : 'idle')
      },
      (error) => {
        if (active) fail(error)
      },
    )
  })
}
