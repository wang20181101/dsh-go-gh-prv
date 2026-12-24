// 插件更新提速：列出已安装第三方 DSH 插件的最新版本与更新内容，
// 支持逐个/全部/自动更新；进度来自 plugin-manager 事件，更新完成后沿用自动重启规则。
// 更新内容优先取 DSH Go 官方市场条目的说明，其次取插件自己 GitHub 仓库 Release 说明。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { compareVersions, extractReleaseNotes } from './update-download.js'
import { autoPluginUpdateEnabled, setAutoPluginUpdate } from './prefs.js'
import { readToken } from './store.js'

const MARKET_URLS = ['https://dl.chimneys.ai/market/index.json', 'https://go.chimneys.ai/market/index.json']
const MARKET_TTL_MS = 10 * 60 * 1000
const NOTES_TTL_MS = 10 * 60 * 1000
const CHECK_TTL_MS = 2 * 60 * 1000
const AUTO_DELAY_MS = 2500
// 更新自身时不能走 plugin-manager.updateBundle：HMR 会先卸载本插件，进度条与面板会中断。
// 自身使用不卸载的增量更新：下载新版本包 → 校验 → 解压 → 覆盖安装目录文件，最后再按自动重启规则重启引擎。
const SELF_NAME = 'dsh-go-gh-prv'
const execFileAsync = promisify(execFile)
const MAX_CONTENT_CHARS = 2000
const MAX_DETAIL_CHARS = 1800

function isEn(locale) {
  return String(locale ?? '').startsWith('en')
}

function clip(value, max) {
  return Array.from(String(value ?? '')).slice(0, max).join('')
}

function plain(value) {
  return String(value ?? '').replace(/\r/g, '').trim()
}

function localizedText(value, locale) {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  if (isEn(locale)) return String(value.en ?? value.zh ?? '')
  return String(value.zh ?? value.en ?? '')
}

async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer?.unref?.()
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  if (value >= 1024) return `${Math.round(value / 1024)} KB`
  return `${Math.round(value)} B`
}

async function downloadTarball(fetchImpl, url, destPath, onProgress) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 180000)
  timer?.unref?.()
  const sha512 = createHash('sha512')
  const sha1 = createHash('sha1')
  const out = fs.createWriteStream(destPath)
  out.on('error', () => {})
  let received = 0
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' })
    if (!response?.ok) throw new Error(`下载失败 HTTP ${response?.status}`)
    const total = Number(response.headers?.get?.('content-length')) || 0
    const reader = response.body?.getReader?.()
    if (!reader) {
      const buffer = Buffer.from(await response.arrayBuffer())
      sha512.update(buffer)
      sha1.update(buffer)
      out.write(buffer)
      received = buffer.length
      onProgress?.(received, total)
    } else {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        received += chunk.length
        sha512.update(chunk)
        sha1.update(chunk)
        if (!out.write(chunk)) await new Promise((resolve, reject) => { out.once('drain', resolve); out.once('error', reject) })
        onProgress?.(received, total)
      }
    }
    await new Promise((resolve, reject) => { out.end(() => resolve()); out.once('error', reject) })
    return { received, total, integrity: `sha512-${sha512.digest('base64')}`, shasum: sha1.digest('hex') }
  } catch (error) {
    out.destroy()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function defaultExtractTarball(tgz, destDir) {
  await execFileAsync('tar', ['-xzf', tgz, '-C', destDir], { timeout: 60000, maxBuffer: 1024 * 1024 })
}

function copyTreeOverwrite(srcDir, destDir, onFile) {
  let count = 0
  const walk = (rel) => {
    const src = path.join(srcDir, rel)
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const childRel = rel ? path.join(rel, entry.name) : entry.name
      const from = path.join(srcDir, childRel)
      const to = path.join(destDir, childRel)
      if (entry.isDirectory()) {
        fs.mkdirSync(to, { recursive: true })
        walk(childRel)
      } else if (entry.isFile()) {
        fs.mkdirSync(path.dirname(to), { recursive: true })
        fs.copyFileSync(from, to)
        count += 1
        onFile?.(count)
      }
    }
  }
  walk('')
  return count
}

export function parseMarketIndex(data) {
  const map = new Map()
  const plugins = Array.isArray(data?.plugins) ? data.plugins : []
  for (const plugin of plugins) {
    if (!plugin || typeof plugin.name !== 'string' || !plugin.name) continue
    const latestVersion = Array.isArray(plugin.versions) && plugin.versions[0]?.version
      ? String(plugin.versions[0].version)
      : ''
    map.set(plugin.name, {
      name: plugin.name,
      title: plugin.title && typeof plugin.title === 'object' ? plugin.title : {},
      description: plugin.description && typeof plugin.description === 'object' ? plugin.description : {},
      latestVersion,
      homepage: typeof plugin.homepage === 'string' ? plugin.homepage : '',
    })
  }
  return map
}

function repoFromUrl(value) {
  const raw = typeof value === 'string' ? value : ''
  const match = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(raw)
  if (!match) return ''
  return `${match[1]}/${match[2].replace(/\.git$/, '')}`
}

function pickVersion(versions) {
  const usable = (Array.isArray(versions) ? versions : []).filter((v) =>
    v && typeof v.version === 'string' && v.bundle !== false && !v.incompatible)
  if (!usable.length) return null
  return usable.find((v) => !v.prerelease && Array.isArray(v.tags) && v.tags.includes('latest'))
    ?? usable.find((v) => !v.prerelease)
    ?? usable[0]
}

function isUpdateSuccess(result) {
  if (!result || result.error) return false
  if (result.step !== 'install') return false
  const changed = result.result
  if (!changed || changed.changed === false || changed.error) return false
  return changed.application === 'applied'
    || changed.application === 'restart-required'
    || changed.application === 'overridden'
}

function failureOf(result) {
  if (result?.error) {
    return { code: result.error.name || 'error', detail: plain(result.error.message) }
  }
  const changed = result?.result
  if (changed?.error) {
    return { code: changed.error.code || 'error', detail: plain(changed.error.message) }
  }
  const pkg = changed?.packageResult
  if (pkg?.kind) {
    return { code: pkg.kind, detail: clip(plain(pkg.output).split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? '', 160) }
  }
  if (result?.restore?.error) {
    return { code: result.restore.error.code || 'restore', detail: plain(result.restore.error.message) }
  }
  return { code: 'unknown', detail: '' }
}

function failureText(failure, en) {
  const code = failure?.code || 'unknown'
  if (en) {
    if (code === 'network') return 'Network error; try again later'
    if (code === 'build-blocked') return 'Build scripts need approval; update manually'
    if (code === 'not-found' || code === 'no-matching-version') return 'Version not found on npm yet'
    if (code === 'timeout') return 'Install timed out'
    if (code === 'permission' || code === 'disk-full') return 'Permission or disk space problem'
    if (code === 'incompatible-version') return 'New version is incompatible with this DSH'
    if (code === 'linked') return 'Linked install cannot self-update incrementally'
    if (code === 'self-update') return failure?.detail ? clip(failure.detail, 80) : 'Incremental update failed'
    return failure?.detail ? clip(failure.detail, 80) : 'Update failed'
  }
  if (code === 'network') return '网络异常，稍后再试'
  if (code === 'build-blocked') return '新版需要允许构建脚本，请手动更新'
  if (code === 'not-found' || code === 'no-matching-version') return 'npm 上还没有这个版本'
  if (code === 'timeout') return '安装超时'
  if (code === 'permission' || code === 'disk-full') return '权限或磁盘空间不足'
  if (code === 'incompatible-version') return '新版与当前 DSH 不兼容'
  if (code === 'linked') return '本地链接安装，不能增量自更新'
  if (code === 'self-update') return failure?.detail ? clip(failure.detail, 80) : '增量更新失败'
  return failure?.detail ? clip(failure.detail, 80) : '更新失败'
}

export function createPluginUpdates({
  ctx = null,
  restartScheduler = null,
  onChange = () => {},
  fetchImpl = (...args) => globalThis.fetch(...args),
  getToken = () => readToken(),
  homeDir = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  now = () => Date.now(),
  autoDelayMs = AUTO_DELAY_MS,
  checkTtlMs = CHECK_TTL_MS,
  extractTarball = defaultExtractTarball,
} = {}) {
  const state = {
    supported: false,
    manager: null,
    checking: false,
    checkedAt: 0,
    installedCount: 0,
    updates: [],
    selected: '',
    phase: 'idle', // idle | checking | updating | error
    active: null,
    percent: 0,
    lastResult: null,
    error: '',
    requestId: '',
    logTail: '',
    selfUpdatedTo: '',
  }
  let marketCache = null
  let marketLoading = null
  const notesCache = new Map()
  const autoAttempts = new Set()
  let autoTimer = null
  let seq = 0

  const notify = () => {
    try { onChange() } catch {}
  }

  function dispose() {
    if (autoTimer) {
      clearTimeout(autoTimer)
      autoTimer = null
    }
  }

  function scheduleAutoCheck() {
    if (autoTimer || !state.manager) return
    autoTimer = setTimeout(() => {
      autoTimer = null
      if (!state.manager || state.checking || state.phase === 'updating') return
      void checkForUpdates({ force: false, auto: true })
    }, autoDelayMs)
    autoTimer?.unref?.()
  }

  function setStep(stepText, percent) {
    if (state.active) state.active.stepText = stepText
    state.percent = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)))
    notify()
  }

  function attachManager(manager, eventCtx) {
    if (!manager || state.manager) return
    state.manager = manager
    state.supported = true
    const eventOn = typeof eventCtx?.on === 'function'
      ? eventCtx.on.bind(eventCtx)
      : (typeof ctx?.on === 'function' ? ctx.on.bind(ctx) : null)
    if (eventOn) {
      eventOn('plugin-manager/update-state', (progress) => {
        if (!state.requestId || progress?.requestId !== state.requestId) return
        const step = String(progress.step || '')
        if (step === 'checking') setStep('检查安装源', 10)
        else if (step === 'removing') setStep('移除旧版本', 30)
        else if (step === 'installing') setStep('安装新版本', 55)
        else if (step === 'restoring') setStep('恢复旧版本', 30)
      })
      eventOn('plugin-manager/install-state', (progress) => {
        if (!state.requestId || progress?.requestId !== state.requestId) return
        const phase = String(progress.phase || '')
        if (phase === 'installing') {
          const attempt = progress.attempt
          const pct = attempt && attempt.total > 0
            ? 55 + Math.round(((Math.max(1, attempt.index) - 1) / attempt.total) * 20)
            : 60
          setStep('安装新版本', pct)
        } else if (phase === 'applying') {
          setStep('应用更新', 90)
        } else if (phase === 'cancelling') {
          setStep('正在取消', 50)
        }
      })
      eventOn('plugin-manager/install-log', (chunk) => {
        if (!state.requestId || chunk?.requestId !== state.requestId) return
        const text = plain(chunk.text)
        if (!text) return
        const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        if (lines.length) {
          state.logTail = clip(lines[lines.length - 1], 120)
          notify()
        }
      })
    }
    if (autoPluginUpdateEnabled()) scheduleAutoCheck()
  }

  // 注意：Cordis 里未 declare inject 时直接读 ctx.pluginManager 会抛错，
  // 必须用 ctx.get() 或把读取放进 ctx.inject 回调里，否则整个插件 apply 失败。
  const attachFrom = (scope) => {
    let manager
    if (typeof scope?.get === 'function') {
      try { manager = scope.get('pluginManager') } catch {}
    }
    if (!manager) {
      try { manager = scope?.pluginManager } catch {}
    }
    if (manager) attachManager(manager, scope)
    return Boolean(manager)
  }
  let attached = false
  try { attached = attachFrom(ctx) } catch {}
  if (!attached && typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['pluginManager'], (pmCtx) => {
        try { attachFrom(pmCtx) } catch {}
      })
    } catch {}
  }
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => () => dispose(), 'gh-prv: plugin update timers')
    } catch {}
  }

  async function loadMarket() {
    if (marketCache && now() - marketCache.at < MARKET_TTL_MS) return marketCache.map
    if (marketLoading) return marketLoading
    marketLoading = (async () => {
      for (const url of MARKET_URLS) {
        try {
          const res = await fetchWithTimeout(fetchImpl, url, { headers: { Accept: 'application/json' } }, 8000)
          if (!res?.ok) continue
          const data = await res.json()
          const map = parseMarketIndex(data)
          if (map.size) {
            marketCache = { at: now(), map }
            return map
          }
        } catch {}
      }
      return marketCache?.map ?? new Map()
    })().finally(() => { marketLoading = null })
    return marketLoading
  }

  function installedManifest(name) {
    try {
      const file = path.join(homeDir, 'profiles', 'web', 'node_modules', ...String(name).split('/'), 'package.json')
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }

  async function githubNotes(repo, version) {
    if (!repo) return null
    const key = `${repo}@${version}`
    const cached = notesCache.get(key)
    if (cached && now() - cached.at < NOTES_TTL_MS) return cached.notes
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-go-gh-prv' }
    try {
      const token = typeof getToken === 'function' ? getToken() : ''
      if (token) headers.Authorization = `Bearer ${token}`
      const res = await fetchWithTimeout(fetchImpl, `https://api.github.com/repos/${repo}/releases?per_page=30`, { headers }, 10000)
      if (!res?.ok) throw new Error(`HTTP ${res?.status}`)
      const list = await res.json()
      const releases = Array.isArray(list) ? list.filter((item) => item && !item.draft) : []
      const wanted = String(version ?? '').replace(/^v/i, '')
      const match = releases.find((item) => String(item.tag_name ?? '').replace(/^v/i, '') === wanted)
        ?? releases.find((item) => item.prerelease !== true)
        ?? releases[0]
      let notes = null
      if (match) {
        const body = plain(match.body)
        if (body) notes = extractReleaseNotes({ notes: body }) ?? { zh: body, en: body }
      }
      notesCache.set(key, { at: now(), notes })
      return notes
    } catch {
      return null
    }
  }

  function selfTargetDir(name) {
    const target = path.join(homeDir, 'profiles', 'web', 'node_modules', ...String(name).split('/'))
    let info
    try { info = fs.lstatSync(target) } catch { throw new Error('没有找到可增量更新的安装目录') }
    if (info.isSymbolicLink()) {
      const error = new Error('本地链接安装，不能增量自更新')
      error.code = 'linked'
      throw error
    }
    if (!info.isDirectory()) throw new Error('安装目录不是文件夹')
    return target
  }

  async function fetchPackument(name, preferred) {
    const bases = []
    for (const candidate of [preferred, 'https://registry.npmmirror.com/', 'https://registry.npmjs.org/']) {
      if (typeof candidate !== 'string' || !candidate) continue
      const base = candidate.replace(/\/+$/, '')
      if (!bases.includes(base)) bases.push(base)
    }
    const encoded = name.startsWith('@') ? encodeURIComponent(name) : name
    let lastError = null
    for (const base of bases) {
      try {
        const res = await fetchWithTimeout(fetchImpl, `${base}/${encoded}`, { headers: { Accept: 'application/json' } }, 10000)
        if (!res?.ok) throw new Error(`HTTP ${res?.status}`)
        return await res.json()
      } catch (error) {
        lastError = error
      }
    }
    throw lastError ?? new Error('获取 npm 版本信息失败')
  }

  async function selfUpdate(item) {
    const targetDir = selfTargetDir(item.name)
    state.active.stepText = '下载新版本'
    notify()
    const packument = await fetchPackument(item.name, item.registry)
    const dist = packument?.versions?.[item.latest]?.dist
    if (!dist?.tarball) throw new Error('npm 上还没有这个版本')
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-prv-self-update-'))
    const tgz = path.join(tmpRoot, 'package.tgz')
    const staging = path.join(tmpRoot, 'staging')
    fs.mkdirSync(staging, { recursive: true })
    try {
      const download = await downloadTarball(fetchImpl, dist.tarball, tgz, (received, total) => {
        const ratio = total > 0 ? received / total : 0
        const pct = total > 0 ? 5 + Math.round(ratio * 75) : 40
        state.active.stepText = total > 0
          ? `下载新版本 ${Math.round(ratio * 100)}%（${formatBytes(received)} / ${formatBytes(total)}）`
          : `下载新版本 ${formatBytes(received)}`
        if (state.percent !== pct) {
          state.percent = Math.max(5, Math.min(80, pct))
          notify()
        }
      })
      const integrityOk = typeof dist.integrity === 'string' && dist.integrity
        ? dist.integrity === download.integrity
        : (!dist.shasum || dist.shasum === download.shasum)
      if (!integrityOk) throw new Error('安装包校验没通过')
      state.active.stepText = '解压新版本'
      state.percent = 82
      notify()
      await extractTarball(tgz, staging)
      const pkgDir = path.join(staging, 'package')
      let pkg = null
      try { pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) } catch {}
      if (!pkg || pkg.name !== item.name || pkg.version !== item.latest) throw new Error('解压后的包版本不对')
      if (!fs.existsSync(path.join(pkgDir, 'lib', 'index.js'))) throw new Error('新版本包内容不完整')
      state.active.stepText = '增量覆盖文件'
      state.percent = 88
      notify()
      const copied = copyTreeOverwrite(pkgDir, targetDir, (count) => {
        if (count % 5 === 0) {
          state.percent = Math.min(98, 88 + Math.floor(count / 4))
          notify()
        }
      })
      state.percent = 100
      state.active.stepText = `已覆盖 ${copied} 个文件`
      notify()
    } finally {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
    }
  }

  async function checkForUpdates({ force = false, auto = false } = {}) {
    if (!state.manager) return { ok: false, error: 'unsupported' }
    if (state.checking || state.phase === 'updating') return { ok: false, busy: true }
    if (force) autoAttempts.clear()
    if (!force && state.checkedAt && now() - state.checkedAt < checkTtlMs) {
      if (auto && autoPluginUpdateEnabled()) maybeAutoUpdate()
      return { ok: true, cached: true, updates: state.updates }
    }
    state.checking = true
    state.phase = 'checking'
    state.error = ''
    notify()
    let installCount = 0
    try {
      const bundles = await state.manager.listBundles({})
      const list = Array.isArray(bundles) ? bundles : []
      installCount = list.filter((b) => b && b.installed && b.source && !b.official).length
      const candidates = list.filter((b) => b && b.installed && b.update === 'registry')
      const marketMap = await loadMarket()
      const updates = []
      for (const bundle of candidates) {
        let versionList = null
        try {
          versionList = await state.manager.listVersions(bundle.name, {})
        } catch {}
        if (!versionList || versionList.status !== 'listed') continue
        const latest = pickVersion(versionList.versions)
        if (!latest) continue
        if (bundle.name === SELF_NAME && state.selfUpdatedTo === latest.version) continue
        const current = String(versionList.installed || bundle.version || '')
        if (current && compareVersions(latest.version, current) <= 0) continue
        const entry = marketMap?.get(bundle.name)
        const manifest = installedManifest(bundle.name)
        const repo = repoFromUrl(entry?.homepage)
          || repoFromUrl(manifest?.repository?.url ?? manifest?.repository ?? manifest?.homepage ?? '')
        const github = await githubNotes(repo, latest.version)
        const fallbackTitle = manifest?.dshGo?.title ?? bundle.meta?.title ?? {}
        updates.push({
          name: bundle.name,
          title: {
            zh: entry?.title?.zh ?? fallbackTitle?.zh ?? entry?.title?.en ?? bundle.name,
            en: entry?.title?.en ?? fallbackTitle?.en ?? entry?.title?.zh ?? bundle.name,
          },
          current,
          latest: latest.version,
          registry: versionList.registry,
          publishedAt: latest.publishedAt || '',
          market: entry
            ? { zh: plain(localizedText(entry.description, 'zh')), en: plain(localizedText(entry.description, 'en')) }
            : null,
          github,
          homepage: entry?.homepage || '',
        })
      }
      updates.sort((a, b) => a.name.localeCompare(b.name))
      state.updates = updates
      state.installedCount = installCount
      state.checkedAt = now()
      state.phase = 'idle'
      state.error = ''
      if (!updates.length) state.selected = ''
      else if (!updates.some((item) => item.name === state.selected)) state.selected = updates[0].name
    } catch (error) {
      state.phase = 'error'
      state.error = plain(error?.message) || 'plugin update check failed'
      state.updates = []
    } finally {
      state.checking = false
      notify()
    }
    if (auto && autoPluginUpdateEnabled() && state.updates.length) maybeAutoUpdate()
    return { ok: state.phase !== 'error', updates: state.updates }
  }

  function maybeAutoUpdate() {
    if (!autoPluginUpdateEnabled() || state.phase === 'updating' || !state.updates.length) return
    const targets = state.updates.filter((item) => !autoAttempts.has(`${item.name}@${item.latest}`))
    if (!targets.length) return
    for (const item of targets) autoAttempts.add(`${item.name}@${item.latest}`)
    void updatePlugins(targets.map((item) => item.name), { auto: true })
  }

  async function updatePlugins(names, { auto = false } = {}) {
    if (!state.manager) return { ok: false, error: 'unsupported' }
    if (state.phase === 'updating') return { ok: false, busy: true }
    const wanted = Array.isArray(names) ? names : [names]
    const targets = wanted
      .map((name) => state.updates.find((item) => item.name === name))
      .filter(Boolean)
    if (!targets.length) return { ok: false, empty: true }
    state.phase = 'updating'
    state.lastResult = null
    state.error = ''
    state.logTail = ''
    let okCount = 0
    const failures = []
    const notifyRestart = (item) => {
      try {
        restartScheduler?.notifyPluginChange?.('plugin-update', {
          plugin: localizedText(item.title, 'zh') || item.name,
          version: item.latest,
          previousVersion: item.current,
        })
      } catch {}
    }
    for (const item of targets) {
      state.active = { name: item.name, title: item.title, from: item.current, to: item.latest, stepText: '', auto }
      state.percent = 5
      state.logTail = ''
      state.requestId = ''
      notify()
      if (item.name === SELF_NAME) {
        try {
          await selfUpdate(item)
          okCount += 1
          state.selfUpdatedTo = item.latest
          notifyRestart(item)
        } catch (error) {
          failures.push({
            name: item.name,
            code: error?.code === 'linked' ? 'linked' : 'self-update',
            detail: plain(error?.message),
          })
        }
        continue
      }
      state.requestId = `gh-prv-${now()}-${++seq}`
      let result = null
      try {
        result = await state.manager.updateBundle(item.name, item.latest, {
          ...(item.registry !== undefined ? { registry: item.registry } : {}),
          requestId: state.requestId,
        })
      } catch (error) {
        result = { error }
      }
      state.requestId = ''
      if (isUpdateSuccess(result)) {
        okCount += 1
        notifyRestart(item)
      } else {
        failures.push({ name: item.name, ...failureOf(result) })
      }
    }
    state.active = null
    state.percent = 100
    state.lastResult = {
      okCount,
      total: targets.length,
      failures,
      at: now(),
      auto,
      self: targets.some((item) => item.name === SELF_NAME),
    }
    state.checkedAt = 0
    state.phase = 'idle'
    notify()
    await checkForUpdates({ force: true, auto: false })
    return { ok: okCount > 0, updated: okCount, failures }
  }

  function contentFor(item, locale) {
    const en = isEn(locale)
    const zhKey = en ? 'en' : 'zh'
    const altKey = en ? 'zh' : 'en'
    const market = item.market?.[zhKey] || item.market?.[altKey]
    if (market) return { text: clip(market, MAX_CONTENT_CHARS), source: 'market' }
    const github = item.github?.[zhKey] || item.github?.[altKey]
    if (github) return { text: clip(github, MAX_CONTENT_CHARS), source: 'github' }
    return { text: '', source: '' }
  }

  function data(locale) {
    const en = isEn(locale)
    const t = (zh, english) => (en ? english : zh)
    const updates = state.updates
    const titleOf = (item) => localizedText(item.title, locale) || item.name
    const selected = updates.find((item) => item.name === state.selected) ?? updates[0] ?? null
    const auto = autoPluginUpdateEnabled()
    const list = updates.map((item) => {
      const content = contentFor(item, locale)
      const sourceLabel = content.source === 'market' ? t('市场', 'Market') : content.source === 'github' ? 'GitHub' : ''
      const snippet = content.text
        ? clip(content.text.split(/\n+/).map((line) => line.trim()).filter(Boolean).join(' '), 60)
        : t('有可用更新', 'Update available')
      const subtitle = sourceLabel
        ? t(`更新内容来自${sourceLabel}：${snippet}`, `Notes from ${sourceLabel}: ${snippet}`)
        : snippet
      const isSelected = selected?.name === item.name
      return {
        title: `${titleOf(item)} v${item.current} → v${item.latest}`,
        subtitle,
        trailing: isSelected ? t('已选中', 'Selected') : t('点按选中', 'Tap to select'),
        icon: isSelected ? 'check' : 'download',
        ...(isSelected ? { tone: 'info' } : {}),
        action: { id: 'selectPlugin', args: { name: item.name } },
      }
    })
    let detailTitle = updates.length ? t('插件更新内容', 'Plugin update notes') : t('暂无数据', 'No data')
    let detailText = ''
    let statusText = ''
    let caption = ''
    let percent = 0
    if (!state.supported) {
      detailTitle = t('插件更新', 'Plugin updates')
      detailText = t('当前引擎没有插件管理服务，无法检查插件更新。', 'This engine has no plugin manager, so plugin updates are unavailable.')
      statusText = t('插件更新不可用', 'Plugin updates unavailable')
    } else {
      if (selected) {
        const content = contentFor(selected, locale)
        const sourceLabel = content.source === 'market'
          ? t('市场', 'market')
          : content.source === 'github' ? 'GitHub' : t('无', 'none')
        detailTitle = t(
          `${titleOf(selected)} v${selected.current} → v${selected.latest} · 更新内容（来自${sourceLabel}）`,
          `${titleOf(selected)} v${selected.current} → v${selected.latest} · notes (${sourceLabel})`,
        )
        detailText = content.text
          ? clip(content.text, MAX_DETAIL_CHARS)
          : t('没有找到这条更新的说明。', 'No update notes found for this release.')
      } else {
        detailTitle = t('暂无数据', 'No data')
        detailText = state.checkedAt
          ? t('已安装的插件都是最新版。', 'All installed plugins are up to date.')
          : t('点「检查插件更新」查看已安装插件的最新版本和更新内容。', 'Tap Check plugins to see latest versions and notes.')
      }
      if (state.phase === 'checking') {
        percent = 10
        statusText = t('正在检查插件更新…', 'Checking plugin updates…')
        caption = t('读取已安装插件与市场信息', 'Reading installed plugins and market info')
      } else if (state.phase === 'updating' && state.active) {
        percent = state.percent
        statusText = t(`正在更新 ${localizedText(state.active.title, locale)}…`, `Updating ${localizedText(state.active.title, locale)}…`)
        const parts = [`${state.active.from} → ${state.active.to}`]
        if (state.active.stepText) parts.push(state.active.stepText)
        if (state.logTail) parts.push(clip(state.logTail, 48))
        caption = parts.join(' · ')
      } else if (state.phase === 'error') {
        statusText = t('检查插件更新失败', 'Plugin update check failed')
        caption = clip(state.error, 100)
      } else if (state.lastResult) {
        percent = 100
        const result = state.lastResult
        if (result.okCount === result.total) {
          statusText = t(`插件更新完成（${result.okCount}/${result.total}）`, `Plugins updated (${result.okCount}/${result.total})`)
        } else if (result.okCount > 0) {
          statusText = t(`部分插件已更新（${result.okCount}/${result.total}）`, `Updated ${result.okCount}/${result.total}`)
        } else {
          statusText = t('插件更新失败', 'Plugin update failed')
        }
        caption = result.failures?.length
          ? failureText(result.failures[0], en)
          : result.self && !restartScheduler?.snapshot?.()?.pending
            ? t('已增量更新，重启引擎后生效', 'Incrementally updated; restart the engine to apply')
            : result.auto ? t('已自动更新并重新检查', 'Auto-updated and re-checked') : t('已重新检查插件更新', 'Re-checked plugin updates')
      } else if (updates.length) {
        percent = 0
        statusText = t(`发现 ${updates.length} 个可更新插件`, `${updates.length} plugin update(s) available`)
        caption = t('点「更新选中」或「更新全部」开始更新', 'Tap Update selected / Update all')
      } else if (state.checkedAt) {
        percent = 100
        statusText = t('插件都已是最新版本', 'All plugins are up to date')
        caption = t(`已安装第三方插件 ${state.installedCount} 个`, `${state.installedCount} installed third-party plugins`)
      } else {
        statusText = t('等待检查插件更新', 'Waiting to check plugin updates')
      }
    }
    const selectHint = updates.length
      ? t('点插件条目选中，再点「更新选中」；也可以直接点「更新全部」。', 'Tap a plugin row to select it, then Update selected; or tap Update all.')
      : ''
    // 有更新：列表 + 提示 + 更新内容折叠块；无更新：只放一个与「插件更新内容」同样式的「暂无数据」折叠块。
    const listChildren = updates.length
      ? [
          { type: 'list', items: list },
          { type: 'text', text: selectHint, tone: 'muted' },
          {
            type: 'collapsible',
            label: detailTitle,
            children: [{ type: 'text', text: detailText }],
          },
        ]
      : [
          {
            type: 'collapsible',
            label: detailTitle,
            children: [{ type: 'text', text: detailText }],
          },
        ]
    const actionItems = [
      { label: t('检查插件更新', 'Check plugins'), action: 'checkPlugins', icon: 'refresh' },
      ...(updates.length
        ? [
            { label: t('更新选中', 'Update selected'), action: 'updateSelectedPlugin', icon: 'download' },
            { label: t('更新全部', 'Update all'), action: 'updateAllPlugins', icon: 'download' },
          ]
        : []),
    ]
    const summaryText = !state.supported
      ? t('当前引擎不支持插件更新', 'Plugin updates are not supported by this engine')
      : t(
        `已安装第三方插件 ${state.installedCount} 个，可更新 ${updates.length} 个`,
        `${state.installedCount} installed third-party plugins, ${updates.length} updatable`,
      )
    const hint = state.supported
      ? (auto
        ? t(
          '已开启自动更新插件：引擎启动或打开面板时自动检查并更新，更新后按自动重启规则处理。',
          'Auto plugin update is on: checks and updates on engine start or panel open; restart follows the auto restart rule.',
        )
        : t(
          '自动更新插件已关闭：点「检查插件更新」手动检查，可逐个更新或全部更新。',
          'Auto plugin update is off: tap Check plugins; update selected or all manually.',
        ))
      : ''
    return {
      autoPluginUpdate: auto,
      pluginSummaryText: summaryText,
      pluginSelectHint: selectHint,
      pluginListChildren: listChildren,
      pluginActionItems: actionItems,
      pluginList: list,
      pluginDetailTitle: detailTitle,
      pluginDetailText: detailText,
      pluginPercent: percent,
      pluginStatusText: statusText,
      pluginCaption: caption,
      pluginHint: hint,
    }
  }

  function viewChildren(caps) {
    const en = isEn(caps?.locale)
    const t = (zh, english) => (en ? english : zh)
    return [
      { type: 'text', text: t('插件更新提速', 'Plugin update booster'), style: { weight: 'semibold' } },
      { type: 'text', text: { $: 'data.pluginSummaryText' }, tone: 'muted' },
      { type: 'stack', children: { $: 'data.pluginListChildren' } },
      {
        type: 'progress',
        value: { $: 'data.pluginPercent' },
        max: 100,
        label: { $: 'data.pluginStatusText' },
        caption: { $: 'data.pluginCaption' },
      },
      {
        type: 'actions',
        items: { $: 'data.pluginActionItems' },
      },
      { type: 'text', text: { $: 'data.pluginHint' }, tone: 'muted' },
    ]
  }

  function actions() {
    const toast = (event, zh, english) => {
      const text = isEn(event?.locale) ? english : zh
      return clip(text, 40)
    }
    return {
      toggleAutoPlugins: (_scope, event) => {
        const raw = event?.value?.value ?? event?.value
        const on = raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on'
        setAutoPluginUpdate(on)
        notify()
        if (on) void checkForUpdates({ force: true, auto: true })
        return { toast: toast(event, on ? '已开启自动更新插件' : '已关闭自动更新插件', on ? 'Auto plugin update on' : 'Auto plugin update off') }
      },
      checkPlugins: (_scope, event) => {
        if (!state.supported) return { toast: toast(event, '当前引擎不支持插件更新', 'Plugin updates not supported') }
        void checkForUpdates({ force: true, auto: true })
        return { toast: toast(event, '正在检查插件更新', 'Checking plugin updates'), refresh: true }
      },
      selectPlugin: (_scope, event) => {
        const name = String(event?.value?.name ?? '')
        if (name && state.updates.some((item) => item.name === name)) {
          state.selected = name
          notify()
        }
        return undefined
      },
      updateSelectedPlugin: (_scope, event) => {
        if (!state.supported) return { toast: toast(event, '当前引擎不支持插件更新', 'Plugin updates not supported') }
        const name = state.selected || state.updates[0]?.name
        if (!name) return { toast: toast(event, '没有可更新的插件', 'No plugin updates available') }
        void updatePlugins([name])
        return { toast: toast(event, '开始更新插件', 'Updating plugin'), refresh: true }
      },
      updateAllPlugins: (_scope, event) => {
        if (!state.supported) return { toast: toast(event, '当前引擎不支持插件更新', 'Plugin updates not supported') }
        if (!state.updates.length) return { toast: toast(event, '没有可更新的插件', 'No plugin updates available') }
        void updatePlugins(state.updates.map((item) => item.name))
        return { toast: toast(event, '开始更新全部插件', 'Updating all plugins'), refresh: true }
      },
    }
  }

  function onPanelOpen() {
    if (!state.manager || state.checking || state.phase === 'updating') return
    if (!state.checkedAt || now() - state.checkedAt >= checkTtlMs) {
      void checkForUpdates({ force: false, auto: true })
    }
  }

  return {
    data,
    viewChildren,
    actions,
    onPanelOpen,
    checkForUpdates,
    updatePlugins,
    dispose,
    state,
  }
}
