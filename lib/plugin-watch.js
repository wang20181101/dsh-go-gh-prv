// 监听 profile 里 link:/file: 本地插件的文件变化（例如手动 git pull），
// 变化稳定后通知重启调度。轮询范围很小（排除 .git/node_modules），不会造成卡顿。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

function collectFiles(root, out, rel = '') {
  let entries
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const childRel = rel ? path.join(rel, entry.name) : entry.name
    if (entry.isDirectory()) {
      collectFiles(root, out, childRel)
    } else if (entry.isFile()) {
      try {
        const full = path.join(root, childRel)
        const bytes = fs.readFileSync(full)
        const hash = createHash('sha1').update(bytes).digest('hex')
        out.push(`${childRel.replaceAll('\\', '/')}:${bytes.length}:${hash}`)
      } catch {}
    }
  }
}

export function fingerprintDir(dir) {
  const files = []
  collectFiles(dir, files)
  files.sort()
  return files.join('|')
}

export function localPluginDirs(profileDir) {
  const dirs = []
  let deps = {}
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    deps = manifest.dependencies ?? {}
  } catch {
    return dirs
  }
  for (const spec of Object.values(deps)) {
    if (typeof spec !== 'string') continue
    if (!spec.startsWith('link:') && !spec.startsWith('file:')) continue
    const dir = path.resolve(profileDir, spec.slice(5))
    if (!dirs.includes(dir)) dirs.push(dir)
  }
  return dirs
}

function snapshot(profileDir) {
  const dirs = localPluginDirs(profileDir)
  return dirs.map((dir) => `${dir}=${fingerprintDir(dir)}`).join('\n')
}

/**
 * Poll linked plugin directories. `onChange` runs once after a change has
 * been stable for two consecutive polls (so a git pull in progress isn't split
 * into several triggers).
 */
export function createPluginWatcher({ profileDir, intervalMs = 5000, onChange, timer = setInterval, clearTimer = clearInterval } = {}) {
  let baseline = snapshot(profileDir)
  let candidate = baseline
  let timerId = null

  function checkNow() {
    const next = snapshot(profileDir)
    if (next === baseline) {
      candidate = baseline
      return false
    }
    if (next !== candidate) {
      candidate = next
      return false
    }
    baseline = next
    candidate = next
    try { onChange?.() } catch {}
    return true
  }

  function start() {
    if (timerId !== null) return
    timerId = timer(() => checkNow(), intervalMs)
    timerId?.unref?.()
  }

  function stop() {
    if (timerId !== null) {
      clearTimer(timerId)
      timerId = null
    }
  }

  return { start, stop, checkNow, fingerprint: () => baseline }
}
