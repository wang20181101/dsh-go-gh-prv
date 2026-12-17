// Windows 版 DSH Go 更新：只从 GitHub 官方 DSH Go Releases 取 Windows x64 zip。
// 与手机端 update.js（Android APK）完全分开；在 win32 上由 index.js 选择注册本模块。
import os from 'node:os'
import path from 'node:path'
import { compareVersions, downloadFile } from './update-download.js'
import { readToken } from './store.js'

const REPO = 'ccch1mneyyy/dsh-Go'
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`
const WINDOWS_ASSET = /^dsh-go-windows-x64-.*\.zip$/i
const CHECK_TTL_MS = 5 * 60 * 1000
const panelSubscribers = new Set()
const stripSubscribers = new Set()

const state = {
  phase: 'idle', // idle | checking | available | current | downloading | verifying | done | error
  latest: null,
  checkedAt: 0,
  received: 0,
  total: 0,
  speed: 0,
  error: '',
  filePath: '',
  jobRunning: false,
  controller: null,
  currentVersion: '',
}

let checkPromise = null
let notifyTimer = null
let retryTimer = null
let hideTimer = null
let stripHidden = false

function errorText(err) {
  return String((err && err.message) || err || 'unknown error').slice(0, 300)
}

export function detectCurrentVersion() {
  if (process.env.DSH_GO_APP_VERSION) return String(process.env.DSH_GO_APP_VERSION).trim()
  try {
    const root = path.resolve(path.dirname(process.execPath), '..', '..')
    const match = /(?:dsh-go-windows-x64-|dsh-go-)(\d+(?:\.\d+)+)/i.exec(path.basename(root))
    if (match) return match[1]
  } catch {
    // 路径推断失败：显示未知版本，仍可检查/下载更新包。
  }
  return ''
}

export function pickWindowsAsset(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : []
  const asset = assets.find((item) => WINDOWS_ASSET.test(String(item?.name || '')))
  if (!asset || !Number.isInteger(asset.size) || asset.size <= 0) return null
  if (typeof asset.url !== 'string' && typeof asset.browser_download_url !== 'string') return null
  return asset
}

export function parseSha256Sums(text, filename) {
  const escaped = String(filename).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`^([0-9a-fA-F]{64})\\s+\\*?${escaped}\\s*$`, 'm').exec(String(text || ''))
  return match ? match[1].toLowerCase() : ''
}

async function fetchLatestWindowsRelease() {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'dsh-go-gh-prv-pc-update',
  }
  try {
    const token = readToken()
    if (token) headers.authorization = `Bearer ${token}`
  } catch {
    // 没登录时继续用匿名请求（额度较低）。
  }
  const response = await fetch(RELEASES_API, {
    headers, redirect: 'follow', signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error(`GitHub Releases API 请求失败：HTTP ${response.status}`)
  const release = await response.json()
  const asset = pickWindowsAsset(release)
  if (!asset) throw new Error('最新 Release 中没有 Windows x64 zip 更新包')
  let sha256 = ''
  if (typeof asset.digest === 'string') {
    const match = /^sha256:([0-9a-fA-F]{64})$/.exec(asset.digest)
    if (match) sha256 = match[1].toLowerCase()
  }
  if (!sha256) {
    const sums = (release.assets || []).find((item) => /^SHA256SUMS$/i.test(String(item?.name || '')))
    if (sums && typeof sums.url === 'string') {
      const r = await fetch(sums.url, {
        headers: { ...headers, accept: 'application/octet-stream' },
        redirect: 'follow', signal: AbortSignal.timeout(20000),
      })
      if (r.ok) sha256 = parseSha256Sums(await r.text(), asset.name)
    }
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('GitHub Release 中没有找到 Windows 更新包的 SHA-256 校验值')
  }
  return {
    version: String(release.tag_name || '').replace(/^v/, ''),
    tagName: release.tag_name || '',
    title: release.name || release.tag_name || '',
    name: asset.name,
    size: asset.size,
    sha256,
    urls: [asset.url, asset.browser_download_url].filter((v, i, a) => typeof v === 'string' && a.indexOf(v) === i),
    releaseUrl: release.html_url || `https://github.com/${REPO}/releases`,
  }
}

function isEn(locale) {
  return String(locale ?? '').startsWith('en')
}

export function buildPanelData(locale) {
  const en = isEn(locale)
  const t = (zh, english) => (en ? english : zh)
  const current = state.currentVersion || detectCurrentVersion()
  const latest = state.latest
  const hasUpdate = Boolean(latest) && (!current || compareVersions(latest.version, current) > 0)
  const percent = state.total > 0 ? Math.round((state.received / state.total) * 100) : 0
  let statusText
  if (state.phase === 'checking') statusText = t('正在检查 GitHub 更新…', 'Checking GitHub Releases…')
  else if (state.phase === 'downloading') statusText = t(`正在下载 Windows 更新包 ${percent}%`, `Downloading Windows update ${percent}%`)
  else if (state.phase === 'verifying') statusText = t('正在校验 SHA-256…', 'Verifying SHA-256…')
  else if (state.phase === 'done') statusText = t('已下载并通过 SHA-256 校验', 'Downloaded and SHA-256 verified')
  else if (state.phase === 'current') statusText = t('已是最新的 Windows 版', 'Windows version is up to date')
  else if (state.phase === 'available' || (state.phase === 'done' && hasUpdate)) statusText = t(`有新版可用：${latest?.version || ''}`, `New version available: ${latest?.version || ''}`)
  else if (state.phase === 'error') statusText = t('更新失败', 'Update failed')
  else if (latest && !hasUpdate) statusText = t('已是最新的 Windows 版', 'Windows version is up to date')
  else if (!latest) statusText = t('点刷新检查更新', 'Refresh to check for updates')
  else statusText = t('可以下载 Windows 更新包', 'A Windows update is available')
  if (state.phase === 'error' && state.error) statusText += `：${errorText(state.error)}`
  const sizeText = latest
    ? t(`Windows x64 zip · ${formatBytes(latest.size)} · 当前版本 ${current || '未知'}`,
      `Windows x64 zip · ${formatBytes(latest.size)} · current ${current || 'unknown'}`)
    : t(`当前版本 ${current || '未知'}`, `current ${current || 'unknown'}`)
  const speedText = state.phase === 'downloading'
    ? `${formatBytes(state.received)} / ${formatBytes(state.total)}${state.speed ? ` · ${formatBytes(state.speed)}/s` : ''}`
    : state.phase === 'verifying' ? t('正在校验 SHA-256…', 'Verifying SHA-256…') : ''
  const hint = state.phase === 'done' && state.filePath
    ? t(`已保存到 ${state.filePath}。关闭 DSH Go 后解压替换即可。`, `Saved to ${state.filePath}. Close DSH Go, then unzip and replace it.`)
    : t(
        '更新只在 DSH Go 的 GitHub 官方仓库获取：电脑版下载 Windows x64 zip，手机版下载 Android APK，两边分开。保存到 Downloads/DSH-Go；不会自动替换正在运行的程序。',
        'Updates come only from the official DSH Go GitHub repository: Windows x64 zip for the desktop app, Android APK for the phone. Saved under Downloads/DSH-Go; the running app is never replaced automatically.',
      )
  return {
    version: latest?.version || '—',
    sizeText,
    percent,
    statusText,
    speedText,
    hint,
    hasUpdate,
    currentVersion: current,
    latestVersion: latest?.version || '',
    releaseUrl: latest?.releaseUrl || `https://github.com/${REPO}/releases`,
  }
}

function stripData(locale) {
  // An empty-text object hides the strip; null would fall back to the manifest text.
  if (stripHidden) return { text: '' }
  const en = isEn(locale)
  const t = (zh, english) => (en ? english : zh)
  const percent = state.total > 0 ? Math.round((state.received / state.total) * 100) : 0
  let text
  if (state.phase === 'downloading') text = t(`电脑版更新 ${percent}%`, `PC update ${percent}%`)
  else if (state.phase === 'verifying') text = t('电脑版更新校验中', 'Verifying PC update')
  else if (state.phase === 'done') text = t('电脑版更新已下好', 'PC update ready')
  else if (state.error) text = t('电脑版更新检查失败', 'PC update check failed')
  else if (state.latest && state.latest.version && state.currentVersion && compareVersions(state.latest.version, state.currentVersion) > 0) text = t('电脑版有新版', 'PC update available')
  else if (state.latest) text = t('电脑版已是最新', 'PC is up to date')
  else text = t('检查电脑版更新', 'Check PC update')
  return { text: Array.from(text).slice(0, 24).join(''), icon: 'download', panel: 'update' }
}

function showStrip() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
  stripHidden = false
}

function hideStripLater() {
  if (stripHidden || hideTimer) return
  hideTimer = setTimeout(() => {
    hideTimer = null
    stripHidden = true
    notifyAll()
  }, 7000)
  hideTimer.unref?.()
}

function scheduleRetry() {
  if (retryTimer) return
  if (panelSubscribers.size === 0 && stripSubscribers.size === 0) return
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (state.phase === 'error' && !state.jobRunning) {
      void checkWinUpdate({ force: true }).catch(() => {})
    }
  }, 60_000)
  retryTimer.unref?.()
}

function buildView(caps) {
  const en = isEn(caps?.locale)
  const t = (zh, english) => (en ? english : zh)
  return {
    v: 2,
    type: 'stack',
    title: t('更新提速', 'Update booster'),
    children: [
      {
        type: 'metric',
        label: t('DSH Go 最新 Windows 版', 'DSH Go latest Windows version'),
        value: { $: 'data.version' },
        caption: { $: 'data.sizeText' },
      },
      {
        type: 'progress',
        value: { $: 'data.percent' },
        max: 100,
        label: { $: 'data.statusText' },
        caption: { $: 'data.speedText' },
      },
      {
        type: 'actions',
        items: [
          { label: t('下载 Windows 更新', 'Download Windows update'), action: 'download', icon: 'download', style: 'primary' },
          { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
          { label: t('取消下载', 'Cancel'), action: 'cancel', icon: 'stop' },
        ],
      },
      { type: 'callout', text: { $: 'data.hint' }, tone: 'info' },
    ],
  }
}

function notifyAll() {
  if (notifyTimer) {
    clearTimeout(notifyTimer)
    notifyTimer = null
  }
  if (state.phase === 'error' || state.phase === 'current') hideStripLater()
  else if (['available', 'downloading', 'verifying', 'done'].includes(state.phase)) showStrip()
  for (const sub of [...panelSubscribers]) {
    try {
      sub.emit(buildPanelData(sub.locale))
    } catch {
      // ignore closed panel
    }
  }
  for (const sub of [...stripSubscribers]) {
    try {
      sub.emit(stripData(sub.locale))
    } catch {
      // ignore closed strip
    }
  }
}

function scheduleNotify() {
  if (notifyTimer) return
  notifyTimer = setTimeout(() => {
    notifyTimer = null
    notifyAll()
  }, 250)
}

export function resetWinUpdateForTest() {
  state.phase = 'idle'
  state.latest = null
  state.checkedAt = 0
  state.received = 0
  state.total = 0
  state.speed = 0
  state.error = ''
  state.filePath = ''
  state.jobRunning = false
  state.controller = null
  state.currentVersion = ''
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  if (value >= 1024) return `${Math.round(value / 1024)} KB`
  return `${Math.round(value)} B`
}

export async function checkWinUpdate({ force = false } = {}) {
  if (checkPromise) return checkPromise
  if (!force && state.latest && Date.now() - state.checkedAt < CHECK_TTL_MS) return state.latest
  if (state.jobRunning) return state.latest
  state.currentVersion = detectCurrentVersion()
  state.phase = 'checking'
  state.error = ''
  notifyAll()
  checkPromise = (async () => {
    try {
      const latest = await fetchLatestWindowsRelease()
      state.latest = latest
      state.checkedAt = Date.now()
      if (!state.jobRunning) {
        state.phase = state.currentVersion && compareVersions(latest.version, state.currentVersion) <= 0 ? 'current' : 'available'
        if (state.phase === 'current') {
          state.total = latest.size
          state.received = latest.size
        }
      }
      notifyAll()
      return latest
    } catch (err) {
      state.phase = 'error'
      state.error = errorText(err)
      notifyAll()
      scheduleRetry()
      throw err
    } finally {
      checkPromise = null
    }
  })()
  return checkPromise
}

export function startWinDownload() {
  if (state.jobRunning) return false
  if (!state.latest) throw new Error('请先检查更新')
  const latest = state.latest
  const current = state.currentVersion || detectCurrentVersion()
  if (current && compareVersions(latest.version, current) <= 0) return false
  const destPath = path.join(os.homedir(), 'Downloads', 'DSH-Go', latest.name)
  state.jobRunning = true
  state.phase = 'downloading'
  state.error = ''
  state.received = 0
  state.total = latest.size
  state.speed = 0
  state.filePath = destPath
  const controller = new AbortController()
  state.controller = controller
  const extraHeaders = { accept: 'application/octet-stream' }
  try {
    const token = readToken()
    if (token) extraHeaders.authorization = `Bearer ${token}`
  } catch {
    // ignore
  }
  notifyAll()
  downloadFile({
    urls: latest.urls,
    size: latest.size,
    sha256: latest.sha256,
    destPath,
    connections: 8,
    extraHeaders,
    onProgress: (p) => {
      state.received = p.received
      state.total = p.total
      state.speed = p.speed
      scheduleNotify()
    },
    onVerifying: () => {
      state.phase = 'verifying'
      state.speed = 0
      notifyAll()
    },
    signal: controller.signal,
  })
    .then(() => {
      state.phase = 'done'
      state.received = state.total
      state.speed = 0
    })
    .catch((err) => {
      if (err && err.name === 'AbortError') {
        state.phase = 'idle'
        state.error = ''
        state.received = 0
        state.speed = 0
      } else {
        state.phase = 'error'
        state.error = errorText(err)
      }
    })
    .finally(() => {
      state.jobRunning = false
      state.controller = null
      notifyAll()
    })
  return true
}

export function cancelWinDownload() {
  if (!state.jobRunning || !state.controller) return false
  state.controller.abort()
  return true
}

export function registerWinUpdate(ctx) {
  const t = (event, zh, en) => (isEn(event?.locale) ? en : zh)

  ctx.effect(() => {
    const timer = setTimeout(() => {
      if (!state.jobRunning) void checkWinUpdate().catch(() => {})
    }, 2000)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, 'gh-prv: windows update auto check')

  ctx.dshGo.panel('update', {
    view: (_scope, caps) => buildView(caps),
    data: (_scope, emit, caps) => {
      const sub = { emit, locale: caps?.locale ?? 'zh-CN' }
      panelSubscribers.add(sub)
      try {
        emit(buildPanelData(sub.locale))
      } catch {
        // ignore
      }
      if (!state.jobRunning && !checkPromise && (!state.latest || state.phase === 'error')) {
        void checkWinUpdate({ force: state.phase === 'error' }).catch(() => {})
      }
      return () => panelSubscribers.delete(sub)
    },
    actions: {
      download: (_scope, event) => {
        if (state.jobRunning) return { toast: t(event, '正在下载 Windows 更新包', 'Windows update is already downloading') }
        if (!state.latest) {
          void checkWinUpdate({ force: true })
            .then((latest) => {
              if (latest) startWinDownload()
            })
            .catch(() => {})
          return { toast: t(event, '正在检查并开始下载', 'Checking and starting the download') }
        }
        const current = state.currentVersion || detectCurrentVersion()
        if (current && compareVersions(state.latest.version, current) <= 0) {
          return { toast: t(event, '已经是最新的 Windows 版', 'Windows version is already up to date') }
        }
        state.currentVersion = current
        startWinDownload()
        return { toast: t(event, '开始从 GitHub 下载 Windows 更新包', 'Downloading the Windows update from GitHub') }
      },
      refresh: (_scope, event) => {
        void checkWinUpdate({ force: true }).catch(() => {})
        return { toast: t(event, '正在从 GitHub 检查更新', 'Checking GitHub Releases') }
      },
      cancel: (_scope, event) => {
        if (cancelWinDownload()) return { toast: t(event, '正在取消下载', 'Cancelling the download') }
        return { toast: t(event, '当前没有下载任务', 'No download is running') }
      },
    },
  })

  ctx.dshGo.strip('update-strip', (_scope, emit, caps) => {
    const sub = { emit, locale: caps?.locale ?? 'zh-CN' }
    stripSubscribers.add(sub)
    try {
      emit(stripData(sub.locale))
    } catch {
      // ignore
    }
    if (!state.jobRunning && !checkPromise && (!state.latest || state.phase === 'error')) {
      void checkWinUpdate({ force: state.phase === 'error' }).catch(() => {})
    }
    return () => stripSubscribers.delete(sub)
  })
}
