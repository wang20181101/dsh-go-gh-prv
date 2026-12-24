// 重启调度：等正在进行的回复结束后再重启本机引擎，可随时取消。
//
// - 自己监听引擎事件：api-session/status（会话开始/结束回复）；
//   plugin-manager/operation（插件操作结束，application === 'restart-required' 表示需要重启引擎）。
// - 不直接打断回复：有待重启时先记 pending，等所有会话的 running 都变为 false 再开始流程。
// - 开关自动重启时展示流程：先显示 2 秒“检测到 xx 更新到 y 版本，准备重启引擎”，随后 10 秒倒计时，
//   倒计时结束退出引擎。
import { prepareEngineRestart, restartCooldownRemainingMs } from './restart.js'
import { autoRestartEnabled } from './prefs.js'

export function createRestartScheduler(ctx, {
  prepare = (options) => prepareEngineRestart(options ?? {}),
  cooldownRemaining = restartCooldownRemainingMs,
  prepareMs = 2000,
  countdownMs = 10000,
  now = () => Date.now(),
  setTimer = setInterval,
  clearTimer = clearInterval,
} = {}) {
  const running = new Set()
  const listeners = new Set()
  let pending = null
  let lastError = ''
  let ticker = null
  let lastNotified = ''

  const stopTicker = () => {
    if (ticker !== null) {
      clearTimer(ticker)
      ticker = null
    }
  }

  const snapshot = () => {
    const phase = pending?.phase || 'idle'
    let countdown = 0
    if (pending && phase === 'countdown') {
      countdown = Math.max(0, Math.ceil((pending.countdownDeadline - now()) / 1000))
    }
    return {
      pending: pending !== null,
      phase,
      reason: pending?.reason || '',
      busy: running.size > 0,
      plugin: pending?.info?.plugin || '',
      version: pending?.info?.version || '',
      previousVersion: pending?.info?.previousVersion || '',
      countdown,
      countdownTotal: countdownMs > 0 ? Math.ceil(countdownMs / 1000) : 0,
      error: lastError,
    }
  }

  const notify = () => {
    const snap = snapshot()
    lastNotified = `${snap.phase}:${snap.countdown}`
    for (const fn of [...listeners]) {
      try { fn(snap) } catch {}
    }
  }

  function tick() {
    if (!pending) return
    const t = now()
    if (pending.phase === 'preparing') {
      if (t < pending.prepareDeadline) return
      pending.phase = countdownMs > 0 ? 'countdown' : 'scheduled'
      if (pending.phase === 'scheduled') stopTicker()
      notify()
      return
    }
    if (pending.phase === 'countdown') {
      if (t >= pending.countdownDeadline) {
        pending.phase = 'scheduled'
        stopTicker()
        notify()
        return
      }
      const key = `${snapshot().phase}:${snapshot().countdown}`
      if (key !== lastNotified) notify()
    }
  }

  function arm() {
    const reason = pending?.reason || 'manual'
    const info = pending?.info || null
    const totalMs = Math.max(0, prepareMs) + Math.max(0, countdownMs)
    const result = prepare({ baseDelayMs: totalMs })
    if (!result.ok) {
      lastError = result.code || 'unknown'
      pending = null
      notify()
      return { ...result, pending: false, reason }
    }
    lastError = ''
    stopTicker()
    const startedAt = now()
    const phase = prepareMs > 0 ? 'preparing' : countdownMs > 0 ? 'countdown' : 'scheduled'
    pending = {
      reason,
      phase,
      info,
      cancel: result.cancel,
      prepareDeadline: startedAt + Math.max(0, prepareMs),
      countdownDeadline: startedAt + totalMs,
    }
    if (phase !== 'scheduled') {
      ticker = setTimer(tick, 200)
      ticker?.unref?.()
    }
    lastNotified = ''
    notify()
    return {
      ...result,
      pending: true,
      reason,
      phase,
      plugin: info?.plugin || '',
      version: info?.version || '',
      countdown: phase === 'countdown' ? Math.ceil(countdownMs / 1000) : 0,
    }
  }

  function request(reason = 'manual', info = null) {
    if (pending) {
      const snap = snapshot()
      return { ok: true, already: true, pending: true, waiting: snap.phase === 'waiting', ...snap }
    }
    const retryMs = cooldownRemaining()
    if (retryMs > 0) {
      lastError = 'cooldown'
      notify()
      return { ok: false, code: 'cooldown', retryMs }
    }
    pending = { reason, phase: 'waiting', info }
    if (running.size > 0) {
      notify()
      return { ok: true, pending: true, waiting: true, phase: 'waiting', busy: true, plugin: info?.plugin || '', version: info?.version || '' }
    }
    return arm()
  }

  function notifyPluginChange(reason = 'plugin-update', info = null) {
    if (!autoRestartEnabled()) return { ok: false, code: 'disabled' }
    return request(reason, info)
  }

  function cancel() {
    if (!pending) return false
    stopTicker()
    try { pending.cancel?.() } catch {}
    pending = null
    notify()
    return true
  }

  function setRunning(sessionId, isRunning) {
    if (!sessionId) return
    if (isRunning) running.add(sessionId)
    else running.delete(sessionId)
    // 新的回复/会话开始时，如果已经在准备或倒计时，撤回退出定时器回到等待状态，
    // 避免把刚开始的新一轮对话打断；等回复结束再重新准备和倒计时。
    if (isRunning && pending && (pending.phase === 'preparing' || pending.phase === 'countdown')) {
      stopTicker()
      try { pending.cancel?.() } catch {}
      pending.cancel = null
      pending.phase = 'waiting'
      lastError = ''
      notify()
      return
    }
    if (running.size === 0 && pending && pending.phase === 'waiting') arm()
  }

  ctx.on('api-session/status', (sessionId, isRunning) => setRunning(sessionId, isRunning))
  ctx.on('api-session/added', (summary) => {
    if (summary && summary.sessionId) setRunning(summary.sessionId, summary.running === true)
  })
  ctx.on('plugin-manager/operation', (op) => {
    try {
      if (!op || op.phase !== 'settled') return
      if (op.application !== 'restart-required') return
      if (op.changed === false) return
      const info = {
        plugin: typeof op.target === 'string' ? op.target : '',
        version: typeof op.version === 'string' ? op.version : '',
        previousVersion: '',
      }
      notifyPluginChange('plugin-update', info.plugin ? info : null)
    } catch {}
  })
  ctx.effect(() => () => {
    stopTicker()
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
