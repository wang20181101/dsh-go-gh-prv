// Windows 版 DSH Go 更新：从官方 update.json 镜像/回退链和 GitHub Releases 获取
// Windows x64 zip/exe，并发 Range 下载并校验 SHA-256；在 win32 上由 index.js 选择注册本模块。
import os from 'node:os'
import path from 'node:path'
import { rm, stat } from 'node:fs/promises'
import {
  compareVersions,
  downloadFile,
  extractReleaseNotes,
  fetchLatestWindowsManifest,
  isConnectionError,
  notesToChildren,
  sha256File,
} from './update-download.js'
import { readToken } from './store.js'
import { autoUpdateEnabled, setAutoUpdate } from './prefs.js'
import { createPluginUpdates } from './plugin-updates.js'

const REPO = 'ccch1mneyyy/dsh-Go'
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`
const WINDOWS_ASSET = /^dsh-go-windows-x64-.*setup\.exe$/i
const CHECK_TTL_MS = 5 * 60 * 1000
const AUTO_DELAY_MS = 2000
const RETRY_BASE_MS = Math.max(100, Number(process.env.DSH_UPDATE_BOOSTER_RETRY_MS) || 5000)
const RETRY_MAX_MS = Math.max(RETRY_BASE_MS, Number(process.env.DSH_UPDATE_BOOSTER_RETRY_MAX_MS) || 60000)
const NOTICE_MS = 7000

let pluginUpdates = null
const panelSubscribers = new Set()
const stripSubscribers = new Set()

const state = {
  phase: 'idle', // idle | waiting | checking | available | current | downloading | verifying | done | error
  latest: null,
  checkedAt: 0,
  received: 0,
  total: 0,
  speed: 0,
  error: '',
  errorKind: '',
  filePath: '',
  jobRunning: false,
  controller: null,
  currentVersion: '',
}

let checkPromise = null
let notifyTimer = null
let retryTimer = null
let retryAttempt = 0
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

function githubReleaseUrl(tag, name) {
  return `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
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
  if (!asset) throw new Error('最新 Release 中没有 Windows x64 安装版 exe 更新包')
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
  const browserUrl = typeof asset.browser_download_url === 'string' ? asset.browser_download_url : ''
  const apiUrl = typeof asset.url === 'string' ? asset.url : ''
  const urls = [browserUrl, apiUrl, browserUrl && `https://gh-proxy.com/${browserUrl}`]
    .filter((v, i, a) => typeof v === 'string' && v && a.indexOf(v) === i)
  return {
    version: String(release.tag_name || '').replace(/^v/, ''),
    tagName: release.tag_name || '',
    title: release.name || release.tag_name || '',
    name: asset.name,
    size: asset.size,
    sha256,
    urls,
    releaseUrl: release.html_url || `https://github.com/${REPO}/releases`,
    notes: extractReleaseNotes({ notes: release.body }),
  }
}

async function fetchLatestWindowsUpdate() {
  let manifestError = null
  try {
    const { latest } = await fetchLatestWindowsManifest({ timeoutMs: 12000 })
    const github = githubReleaseUrl(latest.tag, latest.name)
    return {
      version: latest.version,
      tagName: latest.tag,
      title: `DSH Go ${latest.version}`,
      name: latest.name,
      size: latest.size,
      sha256: latest.sha256,
      urls: [...new Set([latest.url, github, `https://gh-proxy.com/${github}`])],
      releaseUrl: `https://github.com/${REPO}/releases/tag/${latest.tag}`,
      notes: latest.notes,
    }
  } catch (error) {
    manifestError = error
  }
  try {
    return await fetchLatestWindowsRelease()
  } catch (apiError) {
    // 清单和 API 都失败时，优先保留连接类错误，让上层进入静默等待而不是显示失败。
    if (isConnectionError(apiError) || !manifestError) throw apiError
    throw manifestError
  }
}

function isEn(locale) {
  return String(locale ?? '').startsWith('en')
}

function targetPath(latest) {
  return path.join(os.homedir(), 'Downloads', 'DSH-Go', latest.name)
}

function isInstaller(latest) {
  return /\.exe$/i.test(String(latest?.name || ''))
}

export function buildPanelData(locale) {
  const en = isEn(locale)
  const t = (zh, english) => (en ? english : zh)
  const current = state.currentVersion || detectCurrentVersion()
  const latest = state.latest
  const hasUpdate = Boolean(latest) && (!current || compareVersions(latest.version, current) > 0)
  const percent = state.total > 0 ? Math.round((state.received / state.total) * 100) : 0
  let statusText
  if (state.phase === 'waiting') statusText = t('等待网络连接', 'Waiting for network')
  else if (state.phase === 'checking') statusText = t('正在检查 GitHub 更新…', 'Checking GitHub Releases…')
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
  const packageLabel = isInstaller(latest) ? t('Windows x64 安装包', 'Windows x64 installer') : t('Windows x64 zip', 'Windows x64 zip')
  const sizeText = latest
    ? t(`${packageLabel} · ${formatBytes(latest.size)} · 当前版本 ${current || '未知'}`,
      `${packageLabel} · ${formatBytes(latest.size)} · current ${current || 'unknown'}`)
    : t(`当前版本 ${current || '未知'}`, `current ${current || 'unknown'}`)
  const speedText = state.phase === 'downloading'
    ? `${formatBytes(state.received)} / ${formatBytes(state.total)}${state.speed ? ` · ${formatBytes(state.speed)}/s` : ''}`
    : state.phase === 'verifying' ? t('正在校验 SHA-256…', 'Verifying SHA-256…') : ''
  let hint
  if (state.phase === 'done' && state.filePath) {
    hint = isInstaller(latest)
      ? t(`已保存到 ${state.filePath}。关闭 DSH Go 后运行安装包即可。`, `Saved to ${state.filePath}. Close DSH Go, then run the installer.`)
      : t(`已保存到 ${state.filePath}。关闭 DSH Go 后解压替换即可。`, `Saved to ${state.filePath}. Close DSH Go, then unzip and replace it.`)
  } else if (state.phase === 'waiting') {
    hint = t(
      '现在连不上 GitHub，连上后会自动检查并下载更新；也可以点「刷新」重试。',
      'GitHub is unreachable right now. It will check and download automatically once connected; you can also tap Refresh.',
    )
  } else if (autoUpdateEnabled()) {
    hint = t(
      '已开启自动更新：打开 DSH Go 时自动检查并下载更新包，下载完不会自动安装。',
      'Auto update is on: checks and downloads when DSH Go opens; it never installs automatically.',
    )
  } else {
    hint = t(
      '自动更新已关闭：点「刷新」或「下载 Windows 更新」手动检查；下载完不会自动安装。',
      'Auto update is off: tap Refresh or Download to check manually; it never installs automatically.',
    )
  }
  return {
    autoUpdate: autoUpdateEnabled(),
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
    ...(pluginUpdates?.data(locale) ?? {}),
  }
}

function stripData(locale) {
  // An empty-text object hides the strip; null would fall back to the manifest text.
  if (stripHidden) return { text: '' }
  const en = isEn(locale)
  const t = (zh, english) => (en ? english : zh)
  const percent = state.total > 0 ? Math.round((state.received / state.total) * 100) : 0
  let text
  let tone
  if (state.phase === 'downloading') text = t(`电脑版更新 ${percent}%`, `PC update ${percent}%`)
  else if (state.phase === 'verifying') text = t('电脑版更新校验中', 'Verifying PC update')
  else if (state.phase === 'done') { text = t('电脑版更新已下好', 'PC update ready'); tone = 'good' }
  else if (state.phase === 'error') { text = t('电脑版更新失败·点我', 'PC update failed · tap'); tone = 'warn' }
  else if (state.phase === 'available' || (state.latest && state.latest.version && state.currentVersion && compareVersions(state.latest.version, state.currentVersion) > 0)) text = t('电脑版有新版', 'PC update available')
  else if (state.phase === 'current' || state.latest) text = t('电脑版已是最新', 'PC is up to date')
  else return { text: '' }
  const data = { text: Array.from(text).slice(0, 24).join(''), icon: 'download', panel: 'update' }
  if (tone) data.tone = tone
  return data
}

function clearHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

function showStrip() {
  clearHideTimer()
  stripHidden = false
}

function hideStripNow() {
  clearHideTimer()
  stripHidden = true
}

function hideStripLater() {
  if (stripHidden || hideTimer) return
  hideTimer = setTimeout(() => {
    hideTimer = null
    stripHidden = true
    notifyAll()
  }, NOTICE_MS)
  hideTimer.unref?.()
}

function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

function scheduleRetry() {
  if (retryTimer) return
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** Math.min(retryAttempt, 4)))
  retryAttempt += 1
  retryTimer = setTimeout(() => {
    retryTimer = null
    void autoRunWin()
  }, delay)
  retryTimer.unref?.()
}

function buildView(caps) {
  const en = isEn(caps?.locale)
  const t = (zh, english) => (en ? english : zh)
  const notes = state.latest?.notes
  const notesText = notes ? (en ? (notes.en || notes.zh) : (notes.zh || notes.en)) : ''
  const notesLabel = notes
    ? t(`${state.latest.version} 更新内容`, `${state.latest.version} release notes`)
    : t('更新内容', 'Release notes')
  const notesChildren = notesText
    ? notesToChildren(notesText)
    : [{ type: 'text', text: t('检查到新版本后这里会显示更新说明', 'Release notes appear here once a new version is found'), tone: 'muted' }]
  return {
    v: 2,
    type: 'stack',
    title: t('更新提速', 'Update booster'),
    children: [
      {
        type: 'toggle',
        label: t('自动检查并下载更新', 'Check and download updates automatically'),
        bind: 'data.autoUpdate',
        onChange: 'toggleAuto',
      },
      {
        type: 'toggle',
        label: t('自动更新插件', 'Update plugins automatically'),
        bind: 'data.autoPluginUpdate',
        onChange: 'toggleAutoPlugins',
      },
      {
        type: 'metric',
        label: t('DSH Go 最新 Windows 版', 'DSH Go latest Windows version'),
        value: { $: 'data.version' },
        caption: { $: 'data.sizeText' },
      },
      {
        type: 'collapsible',
        label: notesLabel,
        children: notesChildren,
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
      ...(pluginUpdates?.viewChildren(caps) ?? []),
    ],
  }
}

function notifyAll() {
  if (notifyTimer) {
    clearTimeout(notifyTimer)
    notifyTimer = null
  }
  if (['idle', 'checking', 'waiting'].includes(state.phase)) hideStripNow()
  else if (state.phase === 'error' || state.phase === 'current') hideStripLater()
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
  state.errorKind = ''
  state.filePath = ''
  state.jobRunning = false
  state.controller = null
  state.currentVersion = ''
  retryAttempt = 0
  clearRetryTimer()
  clearHideTimer()
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  if (value >= 1024) return `${Math.round(value / 1024)} KB`
  return `${Math.round(value)} B`
}

async function refreshWinLatest(force = false) {
  if (checkPromise) return checkPromise
  if (!force && state.latest && Date.now() - state.checkedAt < CHECK_TTL_MS) return state.latest
  if (state.jobRunning) return state.latest
  checkPromise = (async () => {
    if (['idle', 'error', 'current', 'available'].includes(state.phase)) {
      state.phase = 'checking'
      notifyAll()
    }
    try {
      const latest = await fetchLatestWindowsUpdate()
      retryAttempt = 0
      clearRetryTimer()
      state.latest = latest
      state.checkedAt = Date.now()
      state.error = ''
      state.errorKind = ''
      if (!state.jobRunning) {
        state.currentVersion = detectCurrentVersion()
        state.phase = state.currentVersion && compareVersions(latest.version, state.currentVersion) <= 0 ? 'current' : 'available'
        if (state.phase === 'current') {
          state.total = latest.size
          state.received = latest.size
        }
      }
      notifyAll()
      return latest
    } catch (err) {
      if (isConnectionError(err)) {
        state.phase = 'waiting'
        state.error = ''
        state.errorKind = 'network'
        scheduleRetry()
        notifyAll()
      } else {
        state.phase = 'error'
        state.error = errorText(err)
        state.errorKind = 'manifest'
        notifyAll()
      }
      throw err
    } finally {
      checkPromise = null
    }
  })()
  return checkPromise
}

export function checkWinUpdate({ force = false } = {}) {
  return refreshWinLatest(force)
}

async function verifyExistingWin(latest) {
  const dest = targetPath(latest)
  try {
    const info = await stat(dest)
    if (!info.isFile() || info.size !== latest.size) return false
  } catch {
    return false
  }
  state.phase = 'verifying'
  state.received = latest.size
  state.total = latest.size
  state.speed = 0
  notifyAll()
  try {
    const digest = await sha256File(dest)
    if (digest === latest.sha256) return true
  } catch {}
  await rm(dest, { force: true }).catch(() => {})
  return false
}

async function autoRunWin() {
  if (state.jobRunning || checkPromise) return
  if (state.phase === 'done' && state.latest && Date.now() - state.checkedAt < CHECK_TTL_MS) return
  try {
    const latest = await refreshWinLatest(false)
    const current = state.currentVersion || detectCurrentVersion()
    if (!latest || (current && compareVersions(latest.version, current) <= 0)) {
      state.phase = 'current'
      state.total = latest?.size || 0
      state.received = latest?.size || 0
      state.speed = 0
      notifyAll()
      hideStripLater()
      return
    }
    if (await verifyExistingWin(latest)) {
      state.phase = 'done'
      state.filePath = targetPath(latest)
      state.received = latest.size
      state.total = latest.size
      state.speed = 0
      notifyAll()
      return
    }
    state.phase = 'available'
    notifyAll()
    startWinDownload()
  } catch (err) {
    if (isConnectionError(err)) {
      state.phase = 'waiting'
      state.errorKind = 'network'
      scheduleRetry()
      notifyAll()
    }
  }
}

export function startWinDownload() {
  if (state.jobRunning) return false
  if (!state.latest) throw new Error('请先检查更新')
  const latest = state.latest
  const current = state.currentVersion || detectCurrentVersion()
  if (current && compareVersions(latest.version, current) <= 0) return false
  const destPath = targetPath(latest)
  state.jobRunning = true
  state.phase = 'downloading'
  state.error = ''
  state.errorKind = ''
  state.received = 0
  state.total = latest.size
  state.speed = 0
  state.filePath = destPath
  const controller = new AbortController()
  state.controller = controller
  notifyAll()
  downloadFile({
    urls: latest.urls,
    size: latest.size,
    sha256: latest.sha256,
    destPath,
    connections: 8,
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
      } else if (isConnectionError(err)) {
        state.phase = 'waiting'
        state.error = ''
        state.errorKind = 'network'
        scheduleRetry()
      } else {
        state.phase = 'error'
        state.error = errorText(err)
        state.errorKind = 'download'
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

export function registerWinUpdate(ctx, restartScheduler = null) {
  const t = (event, zh, en) => (isEn(event?.locale) ? en : zh)
  pluginUpdates = createPluginUpdates({ ctx, restartScheduler, onChange: () => notifyAll() })

  ctx.effect(() => {
    const timer = setTimeout(() => {
      if (autoUpdateEnabled() && !state.jobRunning) void autoRunWin()
    }, AUTO_DELAY_MS)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, 'gh-prv: windows update auto check')

  ctx.effect(() => () => {
    if (notifyTimer) {
      clearTimeout(notifyTimer)
      notifyTimer = null
    }
    clearRetryTimer()
    clearHideTimer()
  }, 'gh-prv: windows update timers')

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
      if (autoUpdateEnabled() && !state.jobRunning && !checkPromise) void autoRunWin()
      pluginUpdates?.onPanelOpen()
      return () => panelSubscribers.delete(sub)
    },
    actions: {
      toggleAuto: (_scope, event) => {
        const raw = event?.value?.value ?? event?.value
        const on = raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on'
        setAutoUpdate(on)
        notifyAll()
        if (on) void autoRunWin()
        return { toast: t(event, on ? '已开启自动更新' : '已关闭自动更新', on ? 'Auto update on' : 'Auto update off') }
      },
      download: (_scope, event) => {
        if (state.jobRunning) return { toast: t(event, '正在下载 Windows 更新包', 'Windows update is already downloading') }
        if (!state.latest) {
          void refreshWinLatest(true)
            .then((latest) => {
              if (latest) startWinDownload()
            })
            .catch(() => {})
          return { toast: t(event, '正在检查并开始下载', 'Checking and starting the download'), refresh: true }
        }
        const current = state.currentVersion || detectCurrentVersion()
        if (current && compareVersions(state.latest.version, current) <= 0) {
          return { toast: t(event, '已经是最新的 Windows 版', 'Windows version is already up to date') }
        }
        state.currentVersion = current
        startWinDownload()
        return { toast: t(event, '开始加速下载 Windows 更新包', 'Starting accelerated Windows download'), refresh: true }
      },
      refresh: (_scope, event) => {
        void autoRunWin()
        return { toast: t(event, '正在检查更新', 'Checking for updates'), refresh: true }
      },
      cancel: (_scope, event) => {
        if (cancelWinDownload()) return { toast: t(event, '正在取消下载', 'Cancelling the download') }
        return { toast: t(event, '当前没有下载任务', 'No download is running') }
      },
      ...(pluginUpdates?.actions() ?? {}),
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
    if (autoUpdateEnabled() && !state.jobRunning && !checkPromise) void autoRunWin()
    return () => stripSubscribers.delete(sub)
  })
}
