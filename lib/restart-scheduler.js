// 重启调度：等正在进行的回复结束后再重启本机引擎，可随时取消。
//
// - 自己监听引擎事件：api-session/status（会话开始/结束回复）；
//   plugin-manager/operation（插件操作结束，application === 'restart-required' 表示需要重启引擎）。
// - 不直接打断回复：有待重启时先记 pending，等所有会话的 running 都变为 false 再调用
//   prepareEngineRestart() 安排退出。
import { prepareEngineRestart, restartCooldownRemainingMs } from './restart.js'
import { autoRestartEnabled } from './prefs.js'

export function createRestartScheduler(ctx, { prepare = prepareEngineRestart, cooldownRemaining = restartCooldownRemainingMs } = {}) {
  const running = new Set()
  const listeners = new Set()
  let pending = null // { reason, phase: 'waiting' | 'scheduled', cancel? }
  let lastError = ''

  const snapshot = () => ({
    pending: pending !== null,
    phase: pending?.phase || 'idle',
    reason: pending?.reason || '',
    busy: running.size > 0,
    error: lastError,
  })
  const notify = () => {
    for (const fn of [...listeners]) {
      try { fn(snapshot()) } catch {}
    }
  }

  function arm() {
    const reason = pending?.reason || 'manual'
    const result = prepare()
    if (!result.ok) {
      lastError = result.code || 'unknown'
      pending = null
      notify()
      return { ...result, pending: false, reason }
    }
    lastError = ''
    pending = { reason, phase: 'scheduled', cancel: result.cancel }
    notify()
    return { ...result, pending: true, reason }
  }

  function request(reason = 'manual') {
    if (pending) {
      return { ok: true, already: true, pending: true, phase: pending.phase, busy: running.size > 0 }
    }
    const retryMs = cooldownRemaining()
    if (retryMs > 0) {
      lastError = 'cooldown'
      notify()
      return { ok: false, code: 'cooldown', retryMs }
    }
    pending = { reason, phase: 'waiting' }
    if (running.size > 0) {
      notify()
      return { ok: true, pending: true, waiting: true, busy: true }
    }
    return arm()
  }

  function cancel() {
    if (!pending) return false
    try { pending.cancel?.() } catch {}
    pending = null
    notify()
    return true
  }

  function setRunning(sessionId, isRunning) {
    if (!sessionId) return
    if (isRunning) running.add(sessionId)
    else running.delete(sessionId)
    if (running.size === 0 && pending && pending.phase === 'waiting') arm()
  }

  ctx.on('api-session/status', (sessionId, isRunning) => setRunning(sessionId, isRunning))
  ctx.on('api-session/added', (summary) => {
    if (summary && summary.sessionId) setRunning(summary.sessionId, summary.running === true)
  })
  function notifyPluginChange(reason = 'plugin-update') {
    if (!autoRestartEnabled()) return { ok: false, code: 'disabled' }
    return request(reason)
  }

  ctx.on('plugin-manager/operation', (op) => {
    try {
      if (!op || op.phase !== 'settled') return
      if (op.application !== 'restart-required') return
      if (op.changed === false) return
      notifyPluginChange('plugin-update')
    } catch {}
  })
  ctx.effect(() => () => {
    if (pending && pending.phase === 'waiting') pending = null
  }, 'gh-prv: restart scheduler')

  return {
    request,
    notifyPluginChange,
    cancel,
    snapshot,
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    isBusy: () => running.size > 0,
  }
}
