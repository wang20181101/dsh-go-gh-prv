// DSH Go update booster: on engine/app start, checks the latest DSH Go release
// and downloads the arm64 APK in the background with parallel ranged requests
// from the official mirror, verifies SHA-256, and leaves it in Downloads for
// the user to install manually. It never installs or restarts the app itself.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  compareVersions,
  downloadFile,
  fetchLatestManifest,
  isConnectionError,
  notesToChildren,
  sha256File,
} from './update-download.js'
import { autoRestartEnabled, autoUpdateEnabled, setAutoRestart, setAutoUpdate } from './prefs.js'
import { createPluginUpdates } from './plugin-updates.js'

const DEST_DIR = process.env.DSH_UPDATE_BOOSTER_DIR || '/sdcard/Download/DSH-Go'
const CONNECTIONS = 8
const CHUNK_SIZE = 4 * 1024 * 1024
const AUTO_DELAY_MS = 1500
const MANIFEST_TTL_MS = 60 * 1000
const NOTICE_MS = Math.max(500, Number(process.env.DSH_UPDATE_BOOSTER_NOTICE_MS) || 4000)
const RETRY_BASE_MS = Math.max(100, Number(process.env.DSH_UPDATE_BOOSTER_RETRY_MS) || 5000)
const RETRY_MAX_MS = Math.max(RETRY_BASE_MS, Number(process.env.DSH_UPDATE_BOOSTER_RETRY_MAX_MS) || 60000)
const UPDATE_REPO = 'ccch1mneyyy/dsh-Go'

const state = {
  phase: 'idle', // idle | waiting | checking | downloading | verifying | done | current | error
  latest: null,
  manifestAt: 0,
  received: 0,
  total: 0,
  speed: 0,
  errorKind: '',
  path: '',
  jobRunning: false,
  restartScheduler: null,
  pluginUpdates: null,
}

let checkPromise = null
let publishTimer = null
let hideTimer = null
let retryTimer = null
let retryAttempt = 0
let stripHidden = false
const panelSubscribers = new Set()
const stripSubscribers = new Set()

function isEnglish(locale) {
  return String(locale ?? '').startsWith('en')
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  if (value >= 1024) return `${Math.round(value / 1024)} KB`
  return `${value} B`
}

function formatSpeed(bytesPerSecond) {
  const value = Math.max(0, Number(bytesPerSecond) || 0)
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB/s`
  if (value >= 1024) return `${Math.round(value / 1024)} KB/s`
  return `${Math.round(value)} B/s`
}

function classifyError(error) {
  const message = String(error?.message ?? '')
  if (/sha|checksum|校验/i.test(message)) return 'checksum'
  if (/ENOSPC|EROFS|EACCES|EPERM|write|写入/i.test(message)) return 'storage'
  if (/清单|manifest|update\.json/i.test(message)) return 'manifest'
  return 'download'
}

function errorText(kind, locale) {
  const zh = !isEnglish(locale)
  if (kind === 'checksum') return zh ? '安装包校验没通过，请重试' : 'Package checksum failed. Please retry.'
  if (kind === 'storage') return zh ? '写入手机存储失败，请检查空间' : 'Could not write to phone storage.'
  if (kind === 'manifest') return zh ? '获取更新信息失败，请检查网络' : 'Could not check the latest release.'
  return zh ? '下载没完成，点「重新下载」再试' : 'Download did not finish. Tap retry.'
}

/** Read the running App version from the diagnostic snapshot DSH Go writes. */
function installedAppVersion() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  try {
    const text = fs.readFileSync(path.join(home, 'dsh-app', 'diagnostics.md'), 'utf8')
    const match = /^-\s*App[：:]\s*([^\s·]+)/m.exec(text)
    if (match) return match[1]
  } catch {}
  return null
}

function hasNewerRelease(latest) {
  const installed = installedAppVersion()
  if (!installed) return true
  return compareVersions(latest.fullVersion || latest.version, installed) > 0
}

function targetPath(latest) {
  return path.join(DEST_DIR, latest.name)
}

function candidateUrls(latest) {
  const github = `https://github.com/${UPDATE_REPO}/releases/download/${encodeURIComponent(latest.tag)}/${encodeURIComponent(latest.name)}`
  const urls = [latest.url, github, `https://gh-proxy.com/${github}`]
  return [...new Set(urls)]
}

function percentOf() {
  const total = state.total || state.latest?.size || 0
  if (total <= 0) return 0
  return Math.max(0, Math.min(100, Math.floor((state.received / total) * 100)))
}

function statusText(locale) {
  const zh = !isEnglish(locale)
  switch (state.phase) {
    case 'checking': return zh ? '正在检查最新版' : 'Checking for updates'
    case 'downloading': return zh ? `正在下载 ${percentOf()}%` : `Downloading ${percentOf()}%`
    case 'verifying': return zh ? '正在校验安装包' : 'Verifying package'
    case 'done': return zh ? '更新包已下好' : 'Update is ready'
    case 'current': return zh ? '已经是最新版' : 'Up to date'
    case 'waiting': return zh ? '等待网络连接' : 'Waiting for network'
    case 'error': return zh ? '下载遇到问题' : 'Download failed'
    default: return zh ? '等待检查更新' : 'Waiting to check'
  }
}

function panelData(locale) {
  const zh = !isEnglish(locale)
  const latest = state.latest
  const total = state.total || latest?.size || 0
  const received = Math.min(state.received || 0, total || state.received || 0)
  const percent = percentOf()
  let speedText = ''
  if (state.phase === 'downloading') {
    speedText = `${formatSpeed(state.speed)} · ${formatBytes(received)} / ${formatBytes(total)}`
  } else if (state.phase === 'verifying') {
    speedText = 'SHA-256'
  } else if (state.phase === 'done') {
    speedText = formatBytes(latest?.size ?? total)
  }
  let hint
  if (state.phase === 'done') {
    hint = zh
      ? `已保存到 Download/DSH-Go/${latest?.name ?? ''}，打开文件管理点安装包安装即可。`
      : `Saved to Download/DSH-Go/${latest?.name ?? ''}. Open Files and tap the APK to install.`
  } else if (state.phase === 'error') {
    hint = errorText(state.errorKind, locale)
  } else if (state.phase === 'current') {
    hint = zh ? '当前 App 已是最新版，不需要下载。' : 'The installed app is already up to date.'
  } else if (state.phase === 'waiting') {
    hint = zh
      ? '现在连不上 GitHub，连上后会自动检查并下载更新；也可以点「刷新」重试。'
      : 'GitHub is unreachable right now. It will check and download automatically once connected; you can also tap Refresh.'
  } else if (state.phase === 'downloading' || state.phase === 'verifying') {
    hint = zh ? '后台并发下载中，下好后留在 Download/DSH-Go，等你自己安装。' : 'Downloading in the background; it will stay in Download/DSH-Go for you to install.'
  } else if (autoUpdateEnabled()) {
    hint = zh ? '已开启自动更新：打开 DSH Go 时自动检查并下载更新包，下载完不会自动安装。' : 'Auto update is on: checks and downloads when DSH Go opens; it never installs automatically.'
  } else {
    hint = zh ? '自动更新已关闭：点「刷新」或「重新下载」手动检查；下载完不会自动安装。' : 'Auto update is off: tap Refresh or Download to check manually; it never installs automatically.'
  }
  const snap = state.restartScheduler?.snapshot()
  let displayStatus = statusText(locale)
  let displaySpeed = speedText
  let displayHint = hint
  let displayPercent = percent
  if (snap?.pending) {
    const updateLabel = restartUpdateLabel(snap, zh)
    if (snap.phase === 'waiting') {
      displayStatus = zh ? '当前对话结束后将自动重启引擎' : 'Engine will restart after this reply'
      displaySpeed = zh ? '可点「暂停自动重启」取消' : 'Tap Pause auto restart to cancel'
      displayHint = zh
        ? `${updateLabel ? updateLabel + '；' : ''}当前对话结束后将自动重启引擎；不想重启可点「暂停自动重启」。`
        : `${updateLabel ? updateLabel + '; ' : ''}the engine will restart after this reply; tap Pause auto restart to cancel.`
    } else if (snap.phase === 'preparing') {
      displayPercent = 0
      displayStatus = updateLabel ? `${updateLabel}，准备重启引擎` : (zh ? '准备重启引擎' : 'Preparing to restart the engine')
      displaySpeed = zh ? '可点「暂停自动重启」取消' : 'Tap Pause auto restart to cancel'
      displayHint = zh ? '准备重启引擎，2 秒后开始 10 秒倒计时。' : 'Preparing to restart; a 10-second countdown starts in 2s.'
    } else if (snap.phase === 'countdown') {
      const remaining = snap.countdown
      const totalSec = snap.countdownTotal || 10
      displayPercent = Math.max(0, Math.min(100, Math.round(((totalSec - remaining) / totalSec) * 100)))
      displayStatus = zh ? `${remaining} 秒后自动重启引擎` : `Engine restart in ${remaining}s`
      displaySpeed = zh ? '可点「暂停自动重启」取消' : 'Tap Pause auto restart to cancel'
      displayHint = zh
        ? `${updateLabel ? updateLabel + '；' : ''}${remaining} 秒后自动重启引擎；不想重启可点「暂停自动重启」。`
        : `${updateLabel ? updateLabel + '; ' : ''}the engine restarts in ${remaining}s. Tap Pause auto restart to cancel.`
    } else {
      displayStatus = zh ? '已安排自动重启引擎' : 'Engine restart scheduled'
      displaySpeed = zh ? '可点「暂停自动重启」取消' : 'Tap Pause auto restart to cancel'
      displayHint = zh ? '已安排重启引擎，可点「暂停自动重启」取消。' : 'Engine restart is scheduled; tap Pause auto restart to cancel.'
    }
  }
  return {
    autoUpdate: autoUpdateEnabled(),
    autoRestart: autoRestartEnabled(),
    restartText: restartTextOf(locale),
    version: latest?.version ?? '—',
    sizeText: total > 0 ? formatBytes(total) : '—',
    percent: displayPercent,
    statusText: displayStatus,
    speedText: displaySpeed,
    hint: displayHint,
    ...(state.pluginUpdates?.data(locale) ?? {}),
  }
}

function restartUpdateLabel(snap, zh) {
  const name = snap.plugin
  if (!name) return ''
  if (snap.previousVersion && snap.version && snap.previousVersion !== snap.version) {
    return zh ? `检测到 ${name} 更新到 ${snap.version}` : `Detected ${name} update to ${snap.version}`
  }
  if (snap.version) return zh ? `检测到 ${name} 更新（${snap.version}）` : `Detected ${name} update (${snap.version})`
  return zh ? `检测到 ${name} 更新` : `Detected ${name} update`
}

function countdownBar(remaining, total) {
  const width = 6
  const totalSafe = Math.max(1, total)
  const elapsed = Math.max(0, Math.min(totalSafe, totalSafe - remaining))
  const filled = Math.round((elapsed / totalSafe) * width)
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled))
}

function restartTextOf(locale) {
  const snap = state.restartScheduler?.snapshot()
  if (!snap || !snap.pending) return ''
  const zh = !isEnglish(locale)
  if (snap.phase === 'waiting') return zh ? '当前对话结束后将自动重启引擎，可点「暂停自动重启」取消' : 'The engine will restart after this reply; tap Pause auto restart to cancel'
  if (snap.phase === 'preparing') {
    const label = restartUpdateLabel(snap, zh)
    return label ? `${label}，${zh ? '准备重启引擎' : 'preparing to restart the engine'}` : (zh ? '准备重启引擎，可点「暂停自动重启」取消' : 'Preparing to restart the engine; tap Pause auto restart to cancel')
  }
  if (snap.phase === 'countdown') {
    return zh ? `${snap.countdown} 秒后自动重启引擎，可点「暂停自动重启」取消` : `Engine restart in ${snap.countdown}s; tap Pause auto restart to cancel`
  }
  return zh ? '已安排重启引擎，可点「暂停自动重启」取消' : 'Engine restart is scheduled; tap Pause auto restart to cancel'
}

function stripData(locale) {
  // An object with empty text hides the strip; `null` would fall back to the manifest text.
  if (stripHidden) return { text: '' }
  const zh = !isEnglish(locale)
  const snap = state.restartScheduler?.snapshot()
  if (snap && snap.pending) {
    if (snap.phase === 'preparing') {
      return { text: zh ? (snap.version ? `更新 ${snap.version} · 准备重启` : '准备重启引擎') : (snap.version ? `Update ${snap.version} · prepare restart` : 'Preparing restart'), tone: 'warn' }
    }
    if (snap.phase === 'countdown') {
      const bar = countdownBar(snap.countdown, snap.countdownTotal || 10)
      return { text: zh ? `${bar} ${snap.countdown}秒后重启` : `${bar} ${snap.countdown}s`, tone: 'warn' }
    }
    return { text: zh ? '对话结束后将重启' : 'Restart after reply', tone: 'warn' }
  }
  let text
  let tone
  switch (state.phase) {
    case 'downloading': text = zh ? `更新下载 ${percentOf()}%` : `Update ${percentOf()}%`; break
    case 'verifying': text = zh ? '校验更新包' : 'Verifying update'; break
    case 'done': text = zh ? '更新已下好·点我' : 'Update ready · tap'; tone = 'good'; break
    case 'current': text = zh ? '已是最新版' : 'Up to date'; break
    case 'error': text = zh ? '更新下载失败·点我' : 'Update failed · tap'; tone = 'warn'; break
    default: return { text: '' }
  }
  const data = { text }
  if (tone) data.tone = tone
  return data
}

function broadcast() {
  for (const sub of [...panelSubscribers]) {
    if (sub.closed) continue
    try { sub.emit(panelData(sub.locale)) } catch {}
  }
  for (const sub of [...stripSubscribers]) {
    if (sub.closed) continue
    try { sub.emit(stripData(sub.locale)) } catch {}
  }
}

function scheduleBroadcast() {
  if (panelSubscribers.size === 0 && stripSubscribers.size === 0) return
  if (publishTimer) return
  publishTimer = setTimeout(() => {
    publishTimer = null
    broadcast()
  }, 250)
}

function clearHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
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
    void autoRun()
  }, delay)
  retryTimer.unref?.()
}

function showStrip() {
  clearHideTimer()
  stripHidden = false
}

function hideStripLater() {
  if (stripHidden || hideTimer) return
  hideTimer = setTimeout(() => {
    hideTimer = null
    stripHidden = true
    broadcast()
  }, NOTICE_MS)
  hideTimer.unref?.()
}

async function refreshManifest(force = false) {
  if (!force && state.latest && Date.now() - state.manifestAt < MANIFEST_TTL_MS) return state.latest
  if (checkPromise) return checkPromise
  checkPromise = (async () => {
    if (state.phase === 'idle' || state.phase === 'error' || state.phase === 'current') {
      state.phase = 'checking'
      broadcast()
    }
    try {
      const { latest } = await fetchLatestManifest()
      retryAttempt = 0
      clearRetryTimer()
      state.latest = latest
      state.manifestAt = Date.now()
      state.total = latest.size
      if (state.phase === 'checking') state.phase = 'idle'
      broadcast()
      return latest
    } catch (error) {
      if (isConnectionError(error)) {
        state.phase = 'waiting'
        state.errorKind = 'network'
        scheduleRetry()
        broadcast()
      } else if (!state.latest) {
        state.phase = 'error'
        state.errorKind = 'manifest'
        broadcast()
      }
      throw error
    } finally {
      checkPromise = null
    }
  })()
  return checkPromise
}

async function verifyExisting(latest) {
  const dest = targetPath(latest)
  try {
    const info = await fsp.stat(dest)
    if (!info.isFile() || info.size !== latest.size) return false
  } catch {
    return false
  }
  state.phase = 'verifying'
  state.received = latest.size
  state.total = latest.size
  state.speed = 0
  broadcast()
  try {
    const digest = await sha256File(dest)
    if (digest === latest.sha256) return true
  } catch {}
  await fsp.rm(dest, { force: true }).catch(() => {})
  return false
}

async function startDownloadInternal() {
  if (state.jobRunning) return
  let latest = state.latest
  if (!latest) latest = await refreshManifest(true)
  if (!hasNewerRelease(latest)) {
    state.phase = 'current'
    state.total = latest.size
    state.received = latest.size
    state.speed = 0
    broadcast()
    return
  }
  const dest = targetPath(latest)
  showStrip()
  state.jobRunning = true
  state.path = dest
  state.errorKind = ''
  state.received = 0
  state.total = latest.size
  state.speed = 0
  state.phase = 'downloading'
  broadcast()
  try {
    const result = await downloadFile({
      urls: candidateUrls(latest),
      size: latest.size,
      sha256: latest.sha256,
      destPath: dest,
      connections: CONNECTIONS,
      chunkSize: CHUNK_SIZE,
      onProgress: (progress) => {
        state.received = progress.received
        state.speed = progress.speed
        scheduleBroadcast()
      },
      onVerifying: () => {
        state.phase = 'verifying'
        state.speed = 0
        broadcast()
      },
    })
    state.phase = 'done'
    state.path = result.path
    state.received = latest.size
    state.total = latest.size
    state.speed = 0
    broadcast()
  } catch (error) {
    if (error?.name === 'AbortError') {
      state.phase = 'idle'
      broadcast()
      return
    }
    if (isConnectionError(error)) {
      state.phase = 'waiting'
      state.errorKind = 'network'
      scheduleRetry()
      broadcast()
      return
    }
    showStrip()
    state.phase = 'error'
    state.errorKind = classifyError(error)
    broadcast()
  } finally {
    state.jobRunning = false
  }
}

async function autoRun() {
  if (state.jobRunning || checkPromise) return
  if (state.phase === 'done' && state.latest && Date.now() - state.manifestAt < MANIFEST_TTL_MS) return
  try {
    const latest = await refreshManifest(false)
    if (!hasNewerRelease(latest)) {
      state.phase = 'current'
      state.total = latest.size
      state.received = latest.size
      state.speed = 0
      broadcast()
      hideStripLater()
      return
    }
    showStrip()
    if (await verifyExisting(latest)) {
      state.phase = 'done'
      state.path = targetPath(latest)
      state.received = latest.size
      state.total = latest.size
      state.speed = 0
      broadcast()
      return
    }
    state.phase = 'idle'
    await startDownloadInternal()
  } catch (error) {
    if (isConnectionError(error)) {
      state.phase = 'waiting'
      state.errorKind = 'network'
      scheduleRetry()
      broadcast()
      return
    }
    showStrip()
    if (state.phase !== 'error') {
      state.phase = 'error'
      state.errorKind = 'manifest'
      broadcast()
    }
  }
}

function buildView(caps) {
  const zh = !isEnglish(caps?.locale)
  const notes = state.latest?.notes
  const notesText = notes ? (zh ? (notes.zh || notes.en) : (notes.en || notes.zh)) : ''
  const notesLabel = notes
    ? (zh ? `${state.latest.version} 更新内容` : `${state.latest.version} release notes`)
    : (zh ? '更新内容' : 'Release notes')
  const notesChildren = notesText
    ? notesToChildren(notesText)
    : [{ type: 'text', text: zh ? '检查到新版本后这里会显示更新说明' : 'Release notes appear here once a new version is found', tone: 'muted' }]
  return {
    v: 2,
    type: 'stack',
    title: zh ? '更新提速' : 'Update booster',
    children: [
      {
        type: 'toggle',
        label: zh ? '自动检查并下载更新' : 'Check and download updates automatically',
        bind: 'data.autoUpdate',
        onChange: 'toggleAuto',
      },
      {
        type: 'toggle',
        label: zh ? '自动更新插件' : 'Update plugins automatically',
        bind: 'data.autoPluginUpdate',
        onChange: 'toggleAutoPlugins',
      },
      {
        type: 'toggle',
        label: zh ? '插件更新后自动重启引擎' : 'Restart the engine after plugin updates',
        bind: 'data.autoRestart',
        onChange: 'toggleAutoRestart',
      },
      {
        type: 'text',
        text: { $: 'data.restartText' },
        tone: 'muted',
      },
      {
        type: 'metric',
        label: zh ? 'DSH Go最新版本' : 'DSH Go latest version',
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
          { label: zh ? '重新下载' : 'Download', action: 'start', icon: 'download', style: 'primary' },
          { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
          { label: zh ? '暂停自动重启' : 'Pause auto restart', action: 'cancelRestart', icon: 'stop' },
        ],
      },
      {
        type: 'callout',
        text: { $: 'data.hint' },
        tone: 'info',
      },
      ...(state.pluginUpdates?.viewChildren(caps) ?? []),
    ],
  }
}

function toastText(value) {
  return Array.from(String(value ?? '')).slice(0, 40).join('')
}

export function registerUpdate(ctx, restartScheduler = null) {
  const t = (event, zh, en) => (isEnglish(event?.locale) ? en : zh)
  state.restartScheduler = restartScheduler
  state.pluginUpdates = createPluginUpdates({
    ctx,
    restartScheduler,
    onChange: () => scheduleBroadcast(),
  })
  if (restartScheduler?.onChange) {
    ctx.effect(() => restartScheduler.onChange(() => broadcast()), 'gh-prv: restart panel refresh')
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { if (autoUpdateEnabled()) void autoRun() }, AUTO_DELAY_MS)
    return () => clearTimeout(timer)
  }, 'gh-prv: update auto check')

  ctx.dshGo.panel('update', {
    view: (_scope, caps) => buildView(caps),
    data: (_scope, emit, caps) => {
      const sub = { type: 'panel', emit, locale: caps?.locale ?? 'zh-CN', closed: false }
      panelSubscribers.add(sub)
      try { emit(panelData(sub.locale)) } catch {}
      if (!state.jobRunning && autoUpdateEnabled()) void autoRun()
      state.pluginUpdates?.onPanelOpen()
      return () => {
        sub.closed = true
        panelSubscribers.delete(sub)
      }
    },
    actions: {
      start: (_scope, event) => {
        if (state.jobRunning) return { toast: toastText(t(event, '正在下载更新包', 'Already downloading')) }
        if (state.phase === 'done') return { toast: toastText(t(event, '已下好，到文件管理安装', 'Ready in Files — tap to install')) }
        if (state.phase === 'current') return { toast: toastText(t(event, '已经是最新版', 'Already up to date')) }
        void startDownloadInternal().catch(() => {})
        return { toast: toastText(t(event, '开始加速下载', 'Starting accelerated download')), refresh: true }
      },
      refresh: (_scope, event) => {
        void autoRun()
        return { toast: toastText(t(event, '正在检查更新', 'Checking for updates')), refresh: true }
      },
      toggleAuto: (_scope, event) => {
        const raw = event?.value?.value ?? event?.value
        const on = raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on'
        setAutoUpdate(on)
        broadcast()
        if (on) void autoRun()
        return { toast: toastText(t(event, on ? '已开启自动更新' : '已关闭自动更新', on ? 'Auto update on' : 'Auto update off')) }
      },
      toggleAutoRestart: (_scope, event) => {
        const raw = event?.value?.value ?? event?.value
        const on = raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on'
        setAutoRestart(on)
        if (!on && restartScheduler?.snapshot()?.pending && restartScheduler.snapshot().reason === 'plugin-update') restartScheduler.cancel()
        broadcast()
        return { toast: toastText(t(event, on ? '已开启插件更新后自动重启' : '已关闭插件更新后自动重启', on ? 'Auto restart on' : 'Auto restart off')) }
      },
      cancelRestart: (_scope, event) => {
        const cancelled = restartScheduler?.cancel()
        broadcast()
        return { toast: toastText(cancelled
          ? t(event, '已暂停自动重启', 'Auto restart paused')
          : t(event, '当前没有等待中的重启', 'No restart is pending')) }
      },
      ...(state.pluginUpdates?.actions() ?? {}),
    },
  })

  ctx.dshGo.strip('update-strip', (_scope, emit, caps) => {
    const sub = { type: 'strip', emit, locale: caps?.locale ?? 'zh-CN', closed: false }
    stripSubscribers.add(sub)
    try { emit(stripData(sub.locale)) } catch {}
    if (!state.jobRunning && autoUpdateEnabled()) void autoRun()
    state.pluginUpdates?.onPanelOpen()
    return () => {
      sub.closed = true
      stripSubscribers.delete(sub)
    }
  })

  ctx.effect(() => () => {
    if (publishTimer) {
      clearTimeout(publishTimer)
      publishTimer = null
    }
    clearHideTimer()
    clearRetryTimer()
  }, 'gh-prv: update progress timer')
}
