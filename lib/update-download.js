// Parallel ranged downloader for the DSH Go update package.
// Runs inside the DSH engine (Node): several Range connections share one file,
// each chunk is retried/mirrored, and the finished file is checked against the
// release sha256 before it is renamed into place.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_MANIFEST_URLS = [
  'https://dl.chimneys.ai/update.json',
  'https://github.com/ccch1mneyyy/dsh-Go/releases/latest/download/update.json',
  'https://gh-proxy.com/https://github.com/ccch1mneyyy/dsh-Go/releases/latest/download/update.json',
]

/** Upper bound per language for release notes kept in memory and shown in panels. */
const NOTES_MAX = 4000
/** Upper bound for the number of panel rows rendered from release notes. */
const NOTES_MAX_LINES = 24

/** Split the full bilingual notes Markdown into its Chinese and English sections. */
function splitNotesByLocale(text) {
  const zh = /###\s*中文\s*\n([\s\S]*?)(?=###\s*English\s*\n|$)/.exec(text)
  const en = /###\s*English\s*\n([\s\S]*)/.exec(text)
  const clip = (value) => (value ? Array.from(value.trim()).slice(0, NOTES_MAX).join('') : '')
  return { zh: clip(zh?.[1]), en: clip(en?.[1]) }
}

/**
 * Pick zh/en release notes from a manifest. Prefers `notesByLocale` and falls
 * back to splitting the bilingual `notes` Markdown. Returns null when nothing
 * usable is present.
 */
export function extractReleaseNotes(manifest) {
  if (!manifest || typeof manifest !== 'object') return null
  const notes = {}
  const byLocale = manifest.notesByLocale
  if (byLocale && typeof byLocale === 'object') {
    for (const [key, value] of Object.entries(byLocale)) {
      if (typeof value !== 'string' || !value.trim()) continue
      const lower = key.toLowerCase()
      const lang = lower.startsWith('zh') ? 'zh' : lower.startsWith('en') ? 'en' : ''
      if (lang && !notes[lang]) notes[lang] = Array.from(value.trim()).slice(0, NOTES_MAX).join('')
    }
  }
  if ((!notes.zh || !notes.en) && typeof manifest.notes === 'string') {
    const fromFull = splitNotesByLocale(manifest.notes)
    if (!notes.zh && fromFull.zh) notes.zh = fromFull.zh
    if (!notes.en && fromFull.en) notes.en = fromFull.en
  }
  return notes.zh || notes.en ? notes : null
}

/** Strip inline Markdown (bold, italic, code, links, images) down to plain text. */
function stripInline(text) {
  return String(text ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Turn release-note Markdown into panel text rows: headings become semibold
 * rows, bullets keep their level, paragraphs become muted rows.
 */
export function notesToChildren(markdown) {
  const children = []
  for (const raw of String(markdown ?? '').split(/\r?\n/)) {
    if (children.length >= NOTES_MAX_LINES) break
    const indent = (/^\s*/.exec(raw) ?? [''])[0].length
    const line = raw.trim()
    if (!line) continue
    if (indent === 0 && (line.startsWith('### ') || line.startsWith('#### '))) {
      const text = stripInline(line.replace(/^#+\s*/, ''))
      if (!text) continue
      children.push({ type: 'text', text, style: { weight: 'semibold' } })
      continue
    }
    if (/^[-*]\s+/.test(line)) {
      const text = stripInline(line.replace(/^[-*]\s+/, ''))
      if (!text) continue
      children.push({ type: 'text', text: indent > 0 ? `· ${text}` : `• ${text}` })
      continue
    }
    const text = stripInline(line)
    if (!text) continue
    children.push({ type: 'text', text, tone: 'muted' })
  }
  return children
}

/** Whether an update error is connectivity-related and worth silently retrying. */
export function isConnectionError(error) {
  const name = String(error?.name ?? '')
  if (name === 'TimeoutError' || name === 'AbortError') return true
  const code = String(error?.cause?.code || error?.code || '')
  if (/^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT)$/i.test(code)) return true
  const message = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`
  if (/fetch failed|network|network is unreachable|connect timeout|connection timed out|timed out|timeout|socket hang up|TLS|ECONN|ENOTFOUND|EAI_AGAIN|连不上|网络/i.test(message)) return true
  if (/\bHTTP (?:408|425|429|5\d\d)\b/i.test(message)) return true
  return false
}

/** Extract the arm64 APK entry from update.json. */
export function parseLatestArm64(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('更新清单格式不对')
  const asset = manifest.assets?.arm64
  if (!asset || typeof asset !== 'object') throw new Error('更新清单里没有 arm64 安装包')
  const { name, size, sha256, url } = asset
  if (typeof name !== 'string' || !name.endsWith('.apk')) throw new Error('安装包文件名不对')
  if (!Number.isInteger(size) || size <= 0) throw new Error('安装包大小不对')
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) throw new Error('安装包校验值不对')
  const fullVersion = String(manifest.version ?? '').trim()
  const version = fullVersion.split('+')[0]
  if (!/^\d+(\.\d+)+$/.test(version)) throw new Error('更新清单版本号不对')
  const tag = String(manifest.tag ?? `v${version}`)
  // The GitHub-hosted update.json omits `url`; the mirror copy includes it.
  const resolvedUrl = url === undefined
    ? `https://github.com/ccch1mneyyy/dsh-Go/releases/download/${tag}/${name}`
    : url
  if (typeof resolvedUrl !== 'string' || !/^https?:\/\//.test(resolvedUrl)) throw new Error('安装包地址不对')
  return {
    version,
    fullVersion,
    tag,
    name,
    size,
    sha256: sha256.toLowerCase(),
    url: resolvedUrl,
    notes: extractReleaseNotes(manifest),
  }
}

/** Extract the Windows x64 installer (setup.exe) entry from update.json. */
export function parseLatestWindows(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('更新清单格式不对')
  const asset = manifest.assets?.['windows-x64']
  if (!asset || typeof asset !== 'object') throw new Error('更新清单里没有 Windows 安装包')
  const { name, size, sha256, url } = asset
  if (typeof name !== 'string' || !/^dsh-go-windows-x64-.*\.exe$/i.test(name)) throw new Error('Windows 安装包文件名不对')
  if (!Number.isInteger(size) || size <= 0) throw new Error('安装包大小不对')
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) throw new Error('安装包校验值不对')
  const fullVersion = String(manifest.version ?? '').trim()
  const version = fullVersion.split('+')[0]
  if (!/^\d+(\.\d+)+$/.test(version)) throw new Error('更新清单版本号不对')
  const tag = String(manifest.tag ?? `v${version}`)
  const resolvedUrl = url === undefined
    ? `https://github.com/ccch1mneyyy/dsh-Go/releases/download/${tag}/${name}`
    : url
  if (typeof resolvedUrl !== 'string' || !/^https?:\/\//.test(resolvedUrl)) throw new Error('安装包地址不对')
  return {
    version,
    fullVersion,
    tag,
    name,
    size,
    sha256: sha256.toLowerCase(),
    url: resolvedUrl,
    notes: extractReleaseNotes(manifest),
  }
}

async function fetchManifestJson({ urls = DEFAULT_MANIFEST_URLS, timeoutMs = 15000 } = {}) {
  let lastError
  for (const url of urls) {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'dsh-go-update-booster' },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const manifest = await response.json()
      return { manifest, source: url }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('无法获取更新清单')
}

/** Fetch and parse the latest release manifest, trying the fast copy first. */
export async function fetchLatestManifest(options = {}) {
  const { manifest, source } = await fetchManifestJson(options)
  return { manifest, latest: parseLatestArm64(manifest), source }
}

/** Same manifest/fallback chain for the Windows desktop update package. */
export async function fetchLatestWindowsManifest(options = {}) {
  const { manifest, source } = await fetchManifestJson(options)
  return { manifest, latest: parseLatestWindows(manifest), source }
}

/** Lowercase hex sha256 of a file, streamed off disk. */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** Compare dotted versions; returns 1 when a > b, -1 when a < b, else 0. */
export function compareVersions(a, b) {
  const parse = (value) => {
    const [base, build] = String(value).split('+')
    return {
      parts: base.split('.').map((n) => Number.parseInt(n, 10) || 0),
      build: build === undefined ? -1 : Number.parseInt(build, 10),
    }
  }
  const left = parse(a)
  const right = parse(b)
  const len = Math.max(left.parts.length, right.parts.length)
  for (let i = 0; i < len; i++) {
    const x = left.parts[i] ?? 0
    const y = right.parts[i] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  if (Number.isFinite(left.build) && Number.isFinite(right.build) && left.build !== right.build) {
    return left.build > right.build ? 1 : -1
  }
  return 0
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function abortError() {
  const error = new Error('下载已取消')
  error.name = 'AbortError'
  return error
}

/**
 * Download `urls[0]` (falling back through `urls`) to `destPath` with
 * parallel Range requests, then verify size and sha256.
 *
 * @param {object} options
 * @param {string[]} options.urls candidate URLs for the same file
 * @param {number} options.size expected byte length
 * @param {string} options.sha256 expected lowercase hex sha256
 * @param {string} options.destPath final path
 * @param {number} [options.connections] parallel connections
 * @param {number} [options.chunkSize] bytes per ranged request
 * @param {number} [options.retries] extra attempts per candidate URL
 * @param {number} [options.attemptTimeoutMs] abort a stalled chunk request
 * @param {(p: {received:number,total:number,speed:number}) => void} [options.onProgress]
 * @param {() => void} [options.onVerifying]
 * @param {AbortSignal} [options.signal]
 */
export async function downloadFile({
  urls,
  size,
  sha256,
  destPath,
  connections = 8,
  chunkSize = 4 * 1024 * 1024,
  retries = 2,
  attemptTimeoutMs = 90000,
  onProgress,
  onVerifying,
  signal,
  extraHeaders = {},
}) {
  if (!Array.isArray(urls) || urls.length === 0) throw new Error('没有可用的下载地址')
  const expected = String(sha256).toLowerCase()
  if (!Number.isInteger(size) || size <= 0) throw new Error('文件大小不对')
  if (signal?.aborted) throw abortError()

  const dir = path.dirname(destPath)
  await mkdir(dir, { recursive: true })

  // A previous run may already have left the verified APK in place.
  let existing = null
  try { existing = await stat(destPath) } catch (error) { if (error?.code !== 'ENOENT') throw error }
  if (existing?.isFile()) {
    if (existing.size === size) {
      onVerifying?.()
      const digest = await sha256File(destPath)
      if (digest === expected) {
        onProgress?.({ received: size, total: size, speed: 0 })
        return { path: destPath, sha256: digest, bytes: size, from: 'cached' }
      }
      await rm(destPath, { force: true })
    } else {
      await rm(destPath, { force: true })
    }
  }

  const partPath = `${destPath}.part`
  let handle
  try {
    handle = await open(partPath, 'w+')
    await handle.truncate(size)
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    throw error
  }

  const totalChunks = Math.ceil(size / chunkSize)
  const maxConnections = Math.max(1, Math.min(Number(connections) || 8, totalChunks))
  const startedAt = Date.now()
  let nextChunk = 0
  let received = 0
  let finished = false
  let lastProgressAt = 0
  let failure = null
  const abort = new AbortController()
  const stop = () => { if (!abort.signal.aborted) abort.abort() }
  const onOuterAbort = () => stop()
  signal?.addEventListener('abort', onOuterAbort, { once: true })

  const report = (force = false) => {
    if (!onProgress) return
    const now = Date.now()
    if (!force && now - lastProgressAt < 180) return
    lastProgressAt = now
    const elapsed = Math.max(0.05, (now - startedAt) / 1000)
    onProgress({ received, total: size, speed: received / elapsed })
  }
  report(true)

  async function fetchChunk(index) {
    const start = index * chunkSize
    const end = Math.min(size, start + chunkSize) - 1
    const expectedLength = end - start + 1
    const maxAttempts = Math.max(1, urls.length * (Math.max(0, retries) + 1))
    let lastError
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (abort.signal.aborted) throw abortError()
      const url = urls[attempt % urls.length]
      const local = new AbortController()
      const relay = () => local.abort()
      abort.signal.addEventListener('abort', relay, { once: true })
      const timer = setTimeout(() => local.abort(), attemptTimeoutMs)
      try {
        const response = await fetch(url, {
          headers: { range: `bytes=${start}-${end}`, 'accept-encoding': 'identity', 'user-agent': 'dsh-go-update-booster', ...extraHeaders },
          signal: local.signal,
          redirect: 'follow',
        })
        if (response.status !== 206) {
          await response.body?.cancel().catch(() => {})
          throw new Error(`HTTP ${response.status}`)
        }
        const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers.get('content-range') ?? '')
        if (range && Number(range[1]) !== start) {
          await response.body?.cancel().catch(() => {})
          throw new Error('响应的 Range 起点不对')
        }
        const reader = response.body.getReader()
        let offset = start
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (abort.signal.aborted) {
            await reader.cancel().catch(() => {})
            throw abortError()
          }
          if (offset + value.length > end + 1) {
            await reader.cancel().catch(() => {})
            throw new Error('响应超出请求范围')
          }
          let written = 0
          while (written < value.length) {
            const result = await handle.write(value, written, value.length - written, offset + written)
            if (!result || result.bytesWritten <= 0) throw new Error('写入安装包失败')
            written += result.bytesWritten
          }
          offset += value.length
          received += value.length
          report()
        }
        if (offset !== end + 1) throw new Error('连接提前结束')
        return
      } catch (error) {
        lastError = abort.signal.aborted ? abortError() : error
        if (abort.signal.aborted) throw lastError
        await sleep(Math.min(1500, 250 * (Math.floor(attempt / urls.length) + 1)))
      } finally {
        clearTimeout(timer)
        abort.signal.removeEventListener('abort', relay)
        local.abort()
      }
    }
    throw lastError ?? new Error(`第 ${index + 1} 段下载失败`)
  }

  const worker = async () => {
    while (!abort.signal.aborted) {
      const index = nextChunk++
      if (index >= totalChunks) return
      try {
        await fetchChunk(index)
      } catch (error) {
        if (!failure) failure = abort.signal.aborted && error?.name !== 'AbortError' ? error : error
        stop()
        return
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: maxConnections }, () => worker()))
  } finally {
    await handle.close().catch(() => {})
    signal?.removeEventListener('abort', onOuterAbort)
  }

  if (failure) {
    await rm(partPath, { force: true })
    throw failure
  }
  if (signal?.aborted) {
    await rm(partPath, { force: true })
    throw abortError()
  }
  if (received !== size) {
    await rm(partPath, { force: true })
    throw new Error(`下载大小不对：${received}/${size}`)
  }

  onVerifying?.()
  const digest = await sha256File(partPath)
  if (digest !== expected) {
    await rm(partPath, { force: true })
    throw new Error('安装包 SHA-256 校验失败')
  }
  await rename(partPath, destPath)
  finished = true
  report(true)
  return { path: destPath, sha256: digest, bytes: size, from: urls[0] }
}
