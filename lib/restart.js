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
export const MIN_ENGINE_UPTIME_SEC = 85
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
  const waitMs = Math.max(0, (MIN_ENGINE_UPTIME_SEC - uptime()) * 1000)
  const delayMs = Math.max(baseDelayMs, waitMs)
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
  return { ok: true, delayMs, waitMs }
}
