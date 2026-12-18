// Local DSH Go engine restart support.
//
// DSH Go's native plugin protocol has no restart effect, and the app only
// restarts a local engine that exits unexpectedly (non-zero) after it has been
// up for more than a minute. This helper performs that controlled exit after
// the app is safely past its auto-restart threshold, and refuses when it would
// exceed the app's auto-restart budget (3 tries per 10 minutes).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const RESTART_WINDOW_MS = 10 * 60 * 1000
export const RESTART_LIMIT = 3
export const RESTART_COOLDOWN_SEC = 60
const RUNTIME_MARKER = '/etc/dsh-app/runtime.json'

function restartsFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dsh-go', 'local-github', 'engine-restarts.json')
}

function readRecentRestarts(now) {
  try {
    const raw = fs.readFileSync(restartsFile(), 'utf8')
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return list.filter((value) => typeof value === 'number' && Number.isFinite(value) && now - value >= 0 && now - value < RESTART_WINDOW_MS)
  } catch {
    return []
  }
}

function writeRestarts(list) {
  const file = restartsFile()
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/**
 * How long until a restart request is accepted again. Requests that arrive
 * inside this cooldown are refused, never deferred: otherwise a replayed call
 * from the App after an engine restart would restart the new engine as soon
 * as the cooldown ends.
 */
export function restartCooldownRemainingMs({ uptime = () => process.uptime() } = {}) {
  const remaining = RESTART_COOLDOWN_SEC - uptime()
  return remaining > 0 ? Math.ceil(remaining * 1000) : 0
}

/**
 * Schedule a controlled local engine restart through the app's auto-restart.
 * Options are injectable for tests.
 */
export function prepareEngineRestart({
  exit = (code) => process.exit(code),
  exists = fs.existsSync,
  now = Date.now(),
  uptime = () => process.uptime(),
  baseDelayMs = 700,
} = {}) {
  if (!exists(RUNTIME_MARKER)) {
    return { ok: false, code: 'unsupported' }
  }
  const recent = readRecentRestarts(now)
  if (recent.length >= RESTART_LIMIT) {
    return { ok: false, code: 'too-frequent' }
  }
  const cooldownMs = restartCooldownRemainingMs({ uptime })
  if (cooldownMs > 0) {
    return { ok: false, code: 'cooldown', retryMs: cooldownMs }
  }
  const delayMs = baseDelayMs
  try {
    writeRestarts([...recent, now])
  } catch {
    return { ok: false, code: 'storage' }
  }
  const timer = setTimeout(() => {
    try {
      exit(1)
    } catch {}
  }, delayMs)
  timer.unref?.()
  const stamp = now
  const cancel = () => {
    clearTimeout(timer)
    // 取消后把这次登记也撤掉，不占用 10 分钟 3 次的重启额度
    try {
      const list = readRecentRestarts(Date.now())
      const idx = list.lastIndexOf(stamp)
      if (idx >= 0) list.splice(idx, 1)
      writeRestarts(list)
    } catch {}
  }
  return { ok: true, delayMs, waitMs: 0, cancel }
}
