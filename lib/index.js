import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import {
  buildExperienceFallbackView,
  buildExperienceView,
  buildFallbackView,
  buildRepoFallbackView,
  buildRepoView,
  buildView,
} from './view.js'
import { createExperienceProject } from './experience.js'
import {
  fetchBranches,
  fetchContributors,
  fetchLatestRelease,
  fetchOwnRepos,
  fetchPullRequestFiles,
  fetchPullRequests,
  fetchTree,
  fetchUser,
  friendlyGitError,
  GitHubError,
  isValidFullName,
  isGitHubUrl,
  loginWithToken,
  logout,
  mapRepo,
  saveBaseDir,
} from './github.js'
import { defaultBaseDir, helperFile, loadState, readToken, saveState, writeHelper } from './store.js'
import { createRestartScheduler } from './restart-scheduler.js'
import { createPluginWatcher } from './plugin-watch.js'
import { registerUpdate } from './update.js'
import { registerWinUpdate } from './update-win.js'
import { extractReleaseNotes, notesToChildren } from './update-download.js'
import { formatPullStatus, summarizePullRequest } from './pr.js'

export const name = 'dsh-go-gh-prv'

const REPO_PAGE_SIZE = 10
const MAX_BRANCH_ROWS = 20
const MAX_FILE_ROWS = 40
const MAX_PR_ROWS = 8
const MAX_CONTRIBUTOR_ROWS = 20
const ARCHIVE_DIR = '历史归档'
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  LC_ALL: 'C',
  LANGUAGE: 'C',
}

let state = loadState()
let reposCache = null
let reposCacheAt = 0
let reposError = ''
let accountLogin = state.login
let accountName = state.name
let draft = { search: '', token: '', baseDir: state.baseDir, visibility: 'all', since: 'all', page: 1, experienceVisibility: 'private' }
const subscribers = new Set()
let logoutArmedAt = 0

let selectedRepo = ''
let detailLoadSeq = 0
let treeLoadSeq = 0
let detail = emptyDetail()
let activeJob = null
let emitTimer = null
let lastUpdateCheckAt = 0
let updateCheckPromise = null
let jobSeq = 0
let experienceState = { status: '', tone: 'info', result: null }

function emptyDetail() {
  return {
    loading: false,
    error: '',
    fullName: '',
    branches: [],
    branch: '',
    branchSha: '',
    tree: [],
    treeTruncated: false,
    path: '',
    prs: [],
    prLoading: false,
    prError: '',
    contributors: [],
    contributorsLoading: false,
    contributorsError: '',
    release: null,
    releaseLoading: false,
    releaseError: '',
  }
}

function toastText(value) {
  const chars = Array.from(String(value ?? ''))
  return chars.slice(0, 40).join('')
}

function short(value, max = 200) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

function isEnglish(locale) {
  return String(locale ?? '').startsWith('en')
}

function describeError(error, fallback) {
  if (error?.friendly && error.message) return error.message
  return fallback || '操作失败，请稍后再试'
}

function hasComponent(caps, component) {
  const list = caps?.components
  if (Array.isArray(list)) return list.includes(component)
  if (list instanceof Set) return list.has(component)
  if (list && typeof list.has === 'function') return list.has(component)
  return false
}

function withPlaceholder(items, placeholder) {
  return items.length > 0 ? items : [placeholder]
}

function formatUpdated(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  if (date.getFullYear() === now.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  if (value >= 1024) return `${Math.round(value / 1024)} KB`
  return `${value} B`
}

function isLocalRepoPath(target) {
  try {
    return fs.existsSync(target) && fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** Rows for the repository detail "latest release notes" list. */
function releaseRows(locale) {
  const en = isEnglish(locale)
  const t = (zh, english) => (en ? english : zh)
  if (detail.releaseLoading) {
    return [{ title: t('正在读取最新版本…', 'Loading latest release…'), icon: 'pending' }]
  }
  if (detail.releaseError) {
    return [{ title: detail.releaseError, icon: 'warning', tone: 'bad' }]
  }
  const release = detail.release
  if (!release) {
    return [{ title: t('这个仓库还没有发布 Release', 'This repository has no releases yet'), icon: 'info', tone: 'muted' }]
  }
  const notes = extractReleaseNotes({ notes: release.body })
  const text = notes ? (notes.zh || notes.en) : release.body
  const rows = text ? notesToChildren(text).map((row) => ({ title: row.text })) : []
  const header = {
    title: `v${release.tag}${release.name && release.name !== release.tag ? ` · ${release.name}` : ''}`,
    subtitle: release.publishedAt ? t(`${formatUpdated(release.publishedAt)} 发布`, `published ${formatUpdated(release.publishedAt)}`) : '',
    icon: 'tag',
    tone: 'info',
  }
  if (release.htmlUrl) header.action = { id: 'openGitHub', args: { url: release.htmlUrl } }
  if (rows.length === 0) {
    rows.push({ title: t('这个版本没有附更新说明', 'No release notes for this version'), icon: 'info', tone: 'muted' })
  }
  return [header, ...rows]
}

function emptyData(locale) {
  const en = isEnglish(locale)
  const t = (zh, english) => (en ? english : zh)
  return {
    statusText: t('还没有登录 GitHub。', 'Not signed in to GitHub yet.'),
    statusTone: 'info',
    accountText: t('未登录', 'Signed out'),
    privateCount: 0,
    publicCount: 0,
    statsLine: t('账号：未登录 · 私有：0 · 公开：0', 'Account: Signed out · Private: 0 · Public: 0'),
    loginHint: t(
      '在 GitHub 创建带 repo 权限的令牌，粘贴到下面保存。令牌只保存在本机，不会显示在面板里。',
      'Create a token with repo scope on GitHub, then paste and save it below. The token stays on this host and is never shown in the panel.',
    ),
    repoHint: t('点一个仓库进入详情页，查看分支和文件，不会直接下载。', 'Tap a repository to open its page for branches and files — nothing downloads automatically.'),
    experienceHint: t(
      '把 AI 经验迁移到任何智能体：在你的 GitHub 账号一键新建私人或公开的经验库，自动写入格式规范、同步脚本和迁移思路；DeepSeek、豆包、Claude、GPT、Gemini 等 AI 都能读取并按同一套规则同步。',
      'Move your AI experience to any agent: create a private or public experience library in your GitHub account, seeded with the format spec, sync script and migration playbook so DeepSeek, Doubao, Claude, GPT and Gemini can all read and sync it.',
    ),
    experiencePlaybook: t(
      '1. 本地经验库（如 .claude/learned/）每条一个 md，中文文件名，frontmatter 用英文 id 作稳定主键。\n2. 标题 ≤20 字触发式短句；正文必须有 ## 规则 和 ## 为什么（可选 ## 适用场景），不写 ## 触发信号。\n3. 按 AI 归属放 common/ 或 <ai>/ 目录；category 用格式规范里的统一主题词。\n4. 新建项目后，把本地经验拷入对应目录并运行 scripts/sync-experience.mjs（--ai、--learned、--state、--token-file）。\n5. 脚本自动合并索引、生成分类索引、写更新记录并创建 Release；多 AI 只改本端条目，一批改动只生成一个版本。',
      '1. One md per local experience (e.g. .claude/learned/), Chinese filename, English id as stable key.\n2. Trigger-style title (<=20 chars); body must have ## 规则 and ## 为什么 (optional ## 适用场景), no ## 触发信号.\n3. Put generic entries in common/ and AI-specific ones in <ai>/; use the category vocabulary.\n4. After creating, copy local entries in and run scripts/sync-experience.mjs (--ai, --learned, --state, --token-file).\n5. The script merges indexes, rebuilds categories, writes update notes and creates a Release; multi-AI edits stay per-AI, one version per batch.',
    ),
    experienceStatus: t('选择可见性并填写经验库名称，点「创建 AI 经验库」。', 'Choose visibility and a library name, then tap Create.'),
    experienceTone: 'info',
    experienceVisibility: draft.experienceVisibility === 'public' ? 'public' : 'private',
    experienceResultList: [],
    repoList: [],
    visibilityFilter: draft.visibility,
    sinceFilter: draft.since,
    pageText: '',
    repoTitle: t('仓库', 'Repository'),
    detailTitle: t('还没有选择仓库', 'No repository selected'),
    detailInfo: '',
    branchList: [],
    pathText: '',
    fileList: [],
    prTitle: t('PR 变更', 'Pull requests'),
    prList: [],
    contributorTitle: t('贡献者', 'Contributors'),
    contributorList: [],
    releaseRows: [],
    jobPercent: 0,
    jobLabel: t('下载进度', 'Download progress'),
    jobText: t('暂无下载任务', 'No download task'),
    baseDirHint: '',
    form: {
      token: '',
      search: draft.search,
      baseDir: draft.baseDir,
      experienceName: '',
    },
  }
}

async function refreshRepoCache(token) {
  if (!token) {
    reposCache = null
    reposCacheAt = 0
    reposError = ''
    accountLogin = ''
    accountName = ''
    return
  }
  try {
    const [user, repos] = await Promise.all([fetchUser(token), fetchOwnRepos(token)])
    accountLogin = user.login
    accountName = user.name
    if (state.login !== user.login || state.name !== user.name) {
      state.login = user.login
      state.name = user.name
      saveState(state)
    }
    reposCache = repos
    reposCacheAt = Date.now()
    reposError = ''
  } catch (error) {
    reposError = describeError(error, '读取仓库失败，请稍后再试')
    if (error?.kind === 'auth') {
      accountLogin = ''
      accountName = ''
    }
  }
}

async function loadRepoDetail(fullName, options = {}) {
  if (!isValidFullName(fullName)) return
  const seq = ++detailLoadSeq
  selectedRepo = fullName
  detail = emptyDetail()
  detail.fullName = fullName
  detail.loading = true
  await emitAll()
  const token = readToken()
  if (!token) {
    detail.loading = false
    detail.error = isEnglish(options.locale) ? 'Sign in to GitHub first' : '请先登录 GitHub'
    await emitAll()
    return
  }
  try {
    const branches = await fetchBranches(token, fullName)
    if (seq !== detailLoadSeq) return
    detail.branches = branches
    const cached = (reposCache || []).find((item) => item.fullName === fullName)
    const preferred = options.branch || (cached ? cached.defaultBranch : '')
    let branchName = branches.find((item) => item.name === preferred)?.name
      || branches.find((item) => item.name === 'master' || item.name === 'main')?.name
      || branches[0]?.name
      || ''
    detail.branch = branchName
    detail.branchSha = branches.find((item) => item.name === branchName)?.sha || ''

    // Detect a newer remote commit for a previously downloaded local copy and update it automatically.
    const tracked = (state.downloads || {})[fullName]
    if (tracked && tracked.branch && !(activeJob && activeJob.status === 'running')) {
      const trackedBranch = branches.find((item) => item.name === tracked.branch)
      if (trackedBranch && trackedBranch.sha !== tracked.sha) {
        startJob({
          kind: 'update',
          auto: true,
          fullName,
          branch: tracked.branch,
          sha: trackedBranch.sha,
          folder: tracked.folder || '',
          rootDir: tracked.rootDir || '',
        })
      }
    }

    if (!detail.branchSha) {
      detail.loading = false
      detail.error = isEnglish(options.locale) ? 'This repository has no branches' : '这个仓库还没有分支'
      await emitAll()
      return
    }
    const tree = await fetchTree(token, fullName, detail.branchSha)
    if (seq !== detailLoadSeq) return
    detail.tree = tree.entries
    detail.treeTruncated = tree.truncated
    detail.loading = false
    await emitAll()
    await loadRepoExtras(token, fullName, seq)
    return
  } catch (error) {
    if (seq !== detailLoadSeq) return
    detail.loading = false
    detail.error = describeError(error, isEnglish(options.locale) ? 'Could not read this repository' : '读取仓库失败')
  }
  await emitAll()
}

async function loadRepoExtras(token, fullName, seq) {
  detail.prLoading = true
  detail.prError = ''
  detail.contributorsLoading = true
  detail.contributorsError = ''
  detail.releaseLoading = true
  detail.releaseError = ''
  const [pullsResult, contributorsResult, releaseResult] = await Promise.allSettled([
    (async () => {
      const pulls = await fetchPullRequests(token, fullName, MAX_PR_ROWS)
      return Promise.all(pulls.slice(0, MAX_PR_ROWS).map(async (pull) => {
        try {
          return { ...pull, files: await fetchPullRequestFiles(token, fullName, pull.number) }
        } catch {
          return { ...pull, files: [] }
        }
      }))
    })(),
    fetchContributors(token, fullName, MAX_CONTRIBUTOR_ROWS),
    fetchLatestRelease(token, fullName),
  ])
  if (seq !== detailLoadSeq) return
  if (pullsResult.status === 'fulfilled') {
    detail.prs = pullsResult.value
    detail.prError = ''
  } else {
    detail.prs = []
    detail.prError = describeError(pullsResult.reason, '读取 PR 失败，请稍后再试')
  }
  if (contributorsResult.status === 'fulfilled') {
    detail.contributors = contributorsResult.value
    detail.contributorsError = ''
  } else {
    detail.contributors = []
    detail.contributorsError = describeError(contributorsResult.reason, '读取贡献者失败，请稍后再试')
  }
  if (releaseResult.status === 'fulfilled') {
    detail.release = releaseResult.value
    detail.releaseError = ''
  } else {
    detail.release = null
    detail.releaseError = describeError(releaseResult.reason, '读取最新版本失败，请稍后再试')
  }
  detail.prLoading = false
  detail.contributorsLoading = false
  detail.releaseLoading = false
  await emitAll()
}

async function changeBranch(branchName) {
  if (!selectedRepo || !branchName) return
  const target = detail.branches.find((item) => item.name === branchName)
  if (!target) {
    detail.error = '这个分支已经不存在'
    await emitAll()
    return
  }
  const token = readToken()
  if (!token) return
  const seq = ++treeLoadSeq
  detail.branch = target.name
  detail.branchSha = target.sha
  detail.path = ''
  detail.tree = []
  detail.treeTruncated = false
  detail.error = ''
  detail.loading = true
  await emitAll()
  try {
    const tree = await fetchTree(token, selectedRepo, target.sha)
    if (seq !== treeLoadSeq) return
    detail.tree = tree.entries
    detail.treeTruncated = tree.truncated
    detail.loading = false
  } catch (error) {
    if (seq !== treeLoadSeq) return
    detail.loading = false
    detail.error = describeError(error, '读取文件列表失败')
  }
  await emitAll()
}

function updateProgress(job) {
  if (job.totalBytes > 0) {
    job.percent = Math.min(99, Math.floor((job.doneBytes / job.totalBytes) * 100))
  } else if (job.totalFiles > 0) {
    job.percent = Math.min(99, Math.floor((job.doneFiles / job.totalFiles) * 100))
  } else {
    job.percent = 0
  }
}

function scheduleEmit() {
  if (subscribers.size === 0) return
  if (emitTimer) return
  emitTimer = setTimeout(async () => {
    emitTimer = null
    await emitAll()
    if (activeJob && activeJob.status === 'running') scheduleEmit()
  }, 250)
}

function startJob(options) {
  if (activeJob && activeJob.status === 'running') return false
  const { kind = 'download', auto = false, fullName, branch, sha, folder = '', rootDir = '' } = options
  if (!isValidFullName(fullName) || !branch || !/^[0-9a-f]{40}$/i.test(String(sha ?? ''))) return false
  const name = fullName.split('/')[1]
  const base = state.baseDir || defaultBaseDir()
  const job = {
    id: ++jobSeq,
    kind,
    auto,
    fullName,
    name,
    branch,
    sha,
    folder: String(folder || '').replace(/^\/+|\/+$/g, ''),
    rootDir: rootDir || path.join(base, name),
    controller: new AbortController(),
    doneFiles: 0,
    totalFiles: 0,
    doneBytes: 0,
    totalBytes: 0,
    percent: 0,
    status: 'running',
    text: '',
  }
  activeJob = job
  void runJob(job)
  scheduleEmit()
  return true
}

function runGitStreaming(args, options = {}) {
  const { signal, onProgress } = options
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('git', args, { env: GIT_ENV, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch {
      reject(new GitHubError('Git 操作失败，请稍后再试'))
      return
    }
    let stderrText = ''
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      callback(value)
    }
    const onAbort = () => {
      try {
        child.kill('SIGKILL')
      } catch {
        // process may already be gone
      }
      finish(reject, new Error('cancelled'))
    }
    if (signal?.aborted) {
      finish(reject, new Error('cancelled'))
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      finish(reject, new GitHubError(error?.code === 'ENOENT' ? '本机没有找到 git 命令' : 'Git 操作失败，请稍后再试'))
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderrText = (stderrText + chunk).slice(-8000)
      if (typeof onProgress === 'function') {
        const pattern = /(?:Receiving objects|Resolving deltas|Updating files|Counting objects|Compressing objects):\s+(\d+)%/g
        let match
        let percent = null
        while ((match = pattern.exec(chunk)) !== null) percent = Number(match[1])
        if (percent !== null) onProgress(percent)
      }
    })
    child.on('close', (code) => {
      if (settled) return
      if (code === 0) finish(resolve, { stderr: stderrText })
      else finish(reject, new GitHubError(friendlyGitError(stderrText, 'Git 操作失败，请稍后再试')))
    })
  })
}

function execGitSimple(args, options = {}) {
  const { signal } = options
  return new Promise((resolve, reject) => {
    execFile('git', args, { env: GIT_ENV, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, signal }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ stdout, stderr })
        return
      }
      if (signal?.aborted) {
        reject(new Error('cancelled'))
        return
      }
      reject(new GitHubError(friendlyGitError(stderr || error.message, 'Git 校验失败')))
    })
  })
}

async function moveFile(source, target) {
  await fsp.mkdir(path.dirname(target), { recursive: true })
  try {
    await fsp.rename(source, target)
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    await fsp.copyFile(source, target)
    await fsp.unlink(source)
  }
}

async function runJob(job) {
  let tempBase = ''
  try {
    const token = readToken()
    if (!token) throw new GitHubError('请先登录 GitHub')
    job.text = '正在读取文件列表'
    const tree = await fetchTree(token, job.fullName, job.sha)
    const prefix = job.folder ? `${job.folder}/` : ''
    const blobs = tree.entries.filter((entry) => {
      if (entry.type !== 'blob') return false
      if (!entry.path.startsWith(prefix)) return false
      if (job.folder === '' && (entry.path === ARCHIVE_DIR || entry.path.startsWith(`${ARCHIVE_DIR}/`))) return false
      return true
    })
    if (blobs.length === 0) throw new GitHubError('这个文件夹里没有可下载的文件')
    job.totalFiles = blobs.length
    job.totalBytes = blobs.reduce((sum, entry) => sum + (entry.size || 0), 0)
    job.percent = 0
    job.text = `正在浅克隆分支 ${job.branch}`

    const parentDir = path.dirname(job.rootDir)
    await fsp.mkdir(parentDir, { recursive: true })
    tempBase = path.join(parentDir, `.${path.basename(job.rootDir)}.dsh-tmp-${job.id}`)
    await fsp.rm(tempBase, { recursive: true, force: true })
    await fsp.mkdir(tempBase, { recursive: true })
    const tempRepo = path.join(tempBase, 'repo')
    writeHelper()

    const gitBase = [
      '-c', 'credential.helper=',
      '-c', `credential.helper=!${helperFile()}`,
      '-c', 'http.lowSpeedLimit=1000',
      '-c', 'http.lowSpeedTime=60',
      '-c', 'pack.threads=0',
      '-c', 'core.preloadindex=true',
    ]
    await runGitStreaming([
      ...gitBase,
      'clone',
      '--depth', '1',
      '--single-branch',
      '--no-tags',
      '--filter=blob:none',
      '--sparse',
      '--branch', job.branch,
      '--progress',
      `https://github.com/${job.fullName}.git`,
      tempRepo,
    ], {
      signal: job.controller.signal,
      onProgress: (percent) => {
        const value = Math.round(percent * 0.4)
        if (value > job.percent) job.percent = value
        job.text = `正在浅克隆分支 ${job.branch} · ${value}%`
        scheduleEmit()
      },
    })

    let patterns = []
    if (job.folder) {
      patterns = [job.folder]
    } else {
      patterns = [...new Set(
        tree.entries
          .filter((entry) => entry.type === 'tree' && !entry.path.includes('/') && entry.path !== ARCHIVE_DIR)
          .map((entry) => entry.path),
      )]
    }
    if (patterns.length > 0) {
      job.text = '正在稀疏检出需要的文件'
      await runGitStreaming([
        ...gitBase,
        '-C', tempRepo,
        'sparse-checkout', 'set', '--cone', ...patterns,
      ], {
        signal: job.controller.signal,
        onProgress: (percent) => {
          const value = 40 + Math.round(percent * 0.5)
          if (value > job.percent) job.percent = value
          job.text = `正在检出文件 · ${value}%`
          scheduleEmit()
        },
      })
    }

    // Verify the snapshot: exact commit, clean tree, and every expected file present.
    const head = (await execGitSimple(['-C', tempRepo, 'rev-parse', 'HEAD'], { signal: job.controller.signal })).stdout.trim().toLowerCase()
    if (head !== job.sha.toLowerCase()) throw new GitHubError('拉取到的提交与最新版本不一致，请刷新重试')
    const status = (await execGitSimple(['-C', tempRepo, 'status', '--porcelain'], { signal: job.controller.signal })).stdout.trim()
    if (status) throw new GitHubError('拉取结果不完整，请刷新重试')
    for (const entry of blobs) {
      const local = path.join(tempRepo, ...entry.path.split('/'))
      try {
        await fsp.access(local)
      } catch {
        throw new GitHubError(`缺少文件：${entry.path.slice(0, 60)}`)
      }
    }

    job.percent = 95
    job.text = '正在写入本地文件'
    scheduleEmit()
    for (const entry of blobs) {
      if (job.controller.signal.aborted) throw new Error('cancelled')
      const source = path.join(tempRepo, ...entry.path.split('/'))
      const target = path.join(job.rootDir, ...entry.path.split('/'))
      await moveFile(source, target)
    }

    const previous = (state.downloads || {})[job.fullName]
    const newFiles = {}
    const currentPaths = new Set(blobs.map((entry) => entry.path))
    if (previous && (previous.folder || '') === job.folder && previous.rootDir === job.rootDir) {
      for (const oldPath of Object.keys(previous.files || {})) {
        if (!currentPaths.has(oldPath) && oldPath.startsWith(prefix)) {
          try {
            await fsp.unlink(path.join(job.rootDir, ...oldPath.split('/')))
          } catch {
            // removed remote files may already be missing locally
          }
        }
      }
    }
    for (const entry of blobs) newFiles[entry.path] = entry.sha
    const downloads = { ...(state.downloads || {}) }
    downloads[job.fullName] = {
      branch: job.branch,
      sha: job.sha,
      folder: job.folder,
      rootDir: job.rootDir,
      files: newFiles,
    }
    state.downloads = downloads
    saveState(state)
    job.doneFiles = job.totalFiles
    job.doneBytes = job.totalBytes
    job.percent = 100
    job.status = 'done'
    job.text = `${job.auto ? '已自动更新' : '已下载'} ${blobs.length} 个文件（${formatBytes(job.totalBytes)}）`
  } catch (error) {
    if (job.controller.signal.aborted || error?.name === 'AbortError' || error?.message === 'cancelled') {
      job.status = 'cancelled'
      job.text = '已取消，本地文件没有改动'
    } else {
      job.status = 'error'
      job.text = describeError(error, '下载失败，请稍后再试')
    }
  } finally {
    if (tempBase) {
      try {
        await fsp.rm(tempBase, { recursive: true, force: true })
      } catch {
        // ignore temp cleanup failure
      }
    }
    scheduleEmit()
  }
}

function maybeCheckTrackedUpdates(force = false) {
  if (activeJob && activeJob.status === 'running') return
  if (!force && Date.now() - lastUpdateCheckAt < 20_000) return
  if (updateCheckPromise) return
  lastUpdateCheckAt = Date.now()
  updateCheckPromise = (async () => {
    try {
      const token = readToken()
      if (!token) return
      for (const [fullName, tracked] of Object.entries(state.downloads || {})) {
        if (activeJob && activeJob.status === 'running') break
        if (!tracked?.branch) continue
        try {
          const branches = await fetchBranches(token, fullName)
          const branch = branches.find((item) => item.name === tracked.branch)
          if (branch && branch.sha !== tracked.sha) {
            startJob({
              kind: 'update',
              auto: true,
              fullName,
              branch: tracked.branch,
              sha: branch.sha,
              folder: tracked.folder || '',
              rootDir: tracked.rootDir || '',
            })
          }
        } catch {
          // try the next tracked repository
        }
      }
      await emitAll()
    } finally {
      updateCheckPromise = null
    }
  })()
}

async function buildData(scope, caps) {
  const locale = caps?.locale
  const en = isEnglish(locale)
  const t = (zh, english) => (en ? english : zh)
  const data = emptyData(locale)
  const token = readToken()
  data.experienceStatus = experienceState.status || (token
    ? t('选择可见性并填写经验库名称，点「创建 AI 经验库」直接建到你的 GitHub 账号。', 'Choose visibility and a library name, then tap Create to make it in your GitHub account.')
    : t('先在 GitHub-prv 面板登录 GitHub，再回来创建 AI 经验库。', 'Sign in on the GitHub-prv panel first, then come back to create it.'))
  data.experienceTone = experienceState.tone || (token ? 'info' : 'warn')
  data.experienceVisibility = draft.experienceVisibility === 'public' ? 'public' : 'private'
  data.experienceResultList = experienceState.result
    ? [{
        title: experienceState.result.fullName,
        subtitle: `${experienceState.result.private ? t('私人项目', 'Private') : t('公开项目', 'Public')} · ${t('点击打开 GitHub', 'Open on GitHub')}`,
        icon: 'book',
        action: { id: 'openGitHub', args: { url: experienceState.result.htmlUrl } },
      }]
    : []
  data.baseDirHint = t(
    `文件会放到：${draft.baseDir || state.baseDir}/<仓库名>（完整包跳过 ${ARCHIVE_DIR}）`,
    `Files are saved under: ${draft.baseDir || state.baseDir}/<repo> (full package skips ${ARCHIVE_DIR})`,
  )
  if (!token) {
    data.repoList = withPlaceholder([], {
      title: t('登录后显示你的仓库', 'Sign in to see your repositories'),
      subtitle: t('点开「登录 / 切换账号」填写令牌', 'Open Sign in to paste a token'),
      icon: 'info',
    })
    data.branchList = withPlaceholder([], { title: t('先登录 GitHub', 'Sign in to GitHub first'), icon: 'info' })
    data.fileList = withPlaceholder([], { title: t('先登录 GitHub', 'Sign in to GitHub first'), icon: 'info' })
    data.prList = withPlaceholder([], { title: t('先登录 GitHub', 'Sign in to GitHub first'), icon: 'info' })
    data.contributorList = withPlaceholder([], { title: t('先登录 GitHub', 'Sign in to GitHub first'), icon: 'info' })
    return data
  }

  const stale = !reposCache || Date.now() - reposCacheAt > 20_000
  if (stale) await refreshRepoCache(token)
  const loggedIn = Boolean(accountLogin)
  data.accountText = loggedIn ? `@${accountLogin}` : t('未登录', 'Signed out')
  data.statsLine = `${t('账号', 'Account')}：${data.accountText} · ${t('私有', 'Private')}：${data.privateCount} · ${t('公开', 'Public')}：${data.publicCount}`
  data.statusText = reposError
    ? t(`刷新失败：${reposError}`, `Refresh failed: ${reposError}`)
    : loggedIn
      ? t('点仓库查看分支和文件。', 'Choose a repository to view branches and files.')
      : t('还没有登录 GitHub。', 'Not signed in to GitHub yet.')
  data.statusTone = reposError ? 'bad' : loggedIn ? 'good' : 'info'

  if (reposError && !reposCache) {
    data.repoList = withPlaceholder([], {
      title: reposError,
      subtitle: t('检查网络或重新登录后再试', 'Check the network or sign in again'),
      icon: 'warning',
      tone: 'bad',
    })
  } else {
    const repos = reposCache || []
    data.privateCount = repos.filter((item) => item.private).length
    data.publicCount = repos.filter((item) => !item.private).length
    data.statsLine = `${t('账号', 'Account')}：${data.accountText} · ${t('私有', 'Private')}：${data.privateCount} · ${t('公开', 'Public')}：${data.publicCount}`
    const query = draft.search.trim().toLowerCase()
    const visibility = draft.visibility === 'public' || draft.visibility === 'private' ? draft.visibility : 'all'
    const since = ['7', '30', '90'].includes(draft.since) ? draft.since : 'all'
    const sinceDays = since === 'all' ? 0 : Number(since)
    const cutoff = sinceDays > 0 ? Date.now() - sinceDays * 24 * 60 * 60 * 1000 : 0
    const filtered = repos
      .filter((item) => {
        if (visibility !== 'all' && (visibility === 'private') !== item.private) return false
        if (cutoff > 0) {
          const updated = Date.parse(item.updatedAt || '')
          if (!Number.isFinite(updated) || updated < cutoff) return false
        }
        if (!query) return true
        return item.fullName.toLowerCase().includes(query)
          || item.name.toLowerCase().includes(query)
          || item.description.toLowerCase().includes(query)
      })
      .sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0))
    const pageCount = Math.max(1, Math.ceil(filtered.length / REPO_PAGE_SIZE))
    const page = Math.min(Math.max(1, Number(draft.page) || 1), pageCount)
    draft.page = page
    data.visibilityFilter = visibility
    data.sinceFilter = since
    data.pageText = t(
      `第 ${page} / ${pageCount} 页 · 共 ${filtered.length} 个仓库`,
      `Page ${page} / ${pageCount} · ${filtered.length} repositories`,
    )
    const baseDir = state.baseDir
    const start = (page - 1) * REPO_PAGE_SIZE
    const rows = filtered.slice(start, start + REPO_PAGE_SIZE).map((item) => {
      const tracked = (state.downloads || {})[item.fullName]
      const local = Boolean(tracked) || isLocalRepoPath(path.join(baseDir, item.name))
      const visibilityText = item.private ? t('私有', 'private') : t('公开', 'public')
      const bits = [visibilityText]
      if (local) bits.push(t('已在本地', 'local'))
      if (item.updatedAt) bits.push(t(`更新 ${formatUpdated(item.updatedAt)}`, `updated ${formatUpdated(item.updatedAt)}`))
      if (item.description) bits.push(short(item.description, 60))
      return {
        title: short(item.name, 100),
        subtitle: bits.join(' · '),
        icon: local ? 'check' : 'folder',
        ...(item.fullName === selectedRepo ? { tone: 'info' } : item.private ? { tone: 'info' } : {}),
        action: { id: 'openRepo', args: { fullName: item.fullName } },
      }
    })
    const hasFilter = Boolean(query) || visibility !== 'all' || since !== 'all'
    data.repoList = withPlaceholder(rows, {
      title: hasFilter ? t('没有符合条件的仓库', 'No matching repositories') : t('还没有自己的仓库', 'No repositories yet'),
      subtitle: hasFilter ? t('换个搜索词或筛选条件试试', 'Try another search or filter') : t('在 GitHub 创建仓库后刷新', 'Create one on GitHub, then refresh'),
      icon: 'info',
    })
  }

  data.repoTitle = selectedRepo || t('仓库', 'Repository')
  if (!selectedRepo) {
    data.branchList = withPlaceholder([], {
      title: t('先返回列表点开一个仓库', 'Go back to the list and open a repository first'),
      icon: 'info',
    })
    data.fileList = withPlaceholder([], { title: t('打开仓库后显示文件', 'Files appear after opening a repository'), icon: 'info' })
    data.prList = withPlaceholder([], { title: t('打开仓库后显示 PR', 'Pull requests appear after opening a repository'), icon: 'info' })
    data.contributorList = withPlaceholder([], { title: t('打开仓库后显示贡献者', 'Contributors appear after opening a repository'), icon: 'info' })
    data.releaseRows = withPlaceholder([], { title: t('打开仓库后显示最新版本更新内容', 'Release notes appear after opening a repository'), icon: 'info' })
  } else {
    data.detailTitle = `${t('当前仓库', 'Repository')}：${selectedRepo}`
    const tracked = (state.downloads || {})[selectedRepo]
    const parts = []
    if (detail.loading) parts.push(t('正在读取分支和文件…', 'Loading branches and files…'))
    if (detail.error) parts.push(detail.error)
    if (detail.treeTruncated) parts.push(t('文件很多，只显示了部分文件', 'File list is large and may be partial'))
    if (tracked) {
      const shortSha = tracked.sha.slice(0, 7)
      const scope = tracked.folder ? `${t('文件夹', 'folder')} ${tracked.folder}` : t('完整项目', 'whole project')
      const remoteBranch = detail.branches.find((item) => item.name === tracked.branch)
      const upToDate = remoteBranch && remoteBranch.sha === tracked.sha
      parts.push(
        t(
          `本地：${scope} · ${tracked.branch}（${shortSha}）${upToDate ? ' · 已是最新' : ' · 有更新'}`
          ,
          `Local: ${scope} · ${tracked.branch} (${shortSha})${upToDate ? ' · up to date' : ' · update available'}`,
        ),
      )
    }
    if (selectedRepo === detail.fullName && detail.branch) {
      parts.push(t(`查看分支：${detail.branch}`, `Viewing branch: ${detail.branch}`))
    }
    if (detail.path) parts.push(`/${detail.path}`)
    data.detailInfo = parts.join(' · ')
    data.pathText = detail.path ? `${t('位置', 'Path')}：/${detail.path}` : `${t('位置', 'Path')}：/`
    data.releaseRows = releaseRows(locale)

    const contributions = new Map(
      (detail.contributors || []).map((item) => [item.login.toLowerCase(), item.contributions]),
    )
    data.prTitle = t('PR 变更', 'Pull requests')
    if (detail.prLoading) {
      data.prList = withPlaceholder([], { title: t('正在读取 PR…', 'Loading pull requests…'), icon: 'pending' })
    } else if (detail.prError) {
      data.prList = withPlaceholder([], { title: detail.prError, icon: 'warning', tone: 'bad' })
    } else if (!detail.prs.length) {
      data.prList = withPlaceholder([], { title: t('这个仓库还没有 PR', 'No pull requests yet'), icon: 'info' })
    } else {
      data.prList = detail.prs.map((pull) => {
        const status = formatPullStatus(pull, locale)
        const count = pull.author ? contributions.get(pull.author.toLowerCase()) : undefined
        const author = pull.author
          ? `@${pull.author}${count !== undefined ? `（${count} ${t('次提交', 'commits')}）` : ''}`
          : t('未知作者', 'unknown author')
        const branch = pull.headRef && pull.baseRef ? ` · ${pull.headRef} → ${pull.baseRef}` : ''
        return {
          title: `#${pull.number} ${short(pull.title || t('无标题 PR', 'Untitled PR'), 80)}`,
          subtitle: `${author} · ${status}${branch} · ${summarizePullRequest(pull, locale)}`,
          icon: pull.merged ? 'check' : pull.state === 'open' ? 'fork' : 'info',
          ...(pull.state === 'open' ? { tone: 'info' } : { tone: 'muted' }),
          action: { id: 'openGitHub', args: { url: pull.htmlUrl } },
        }
      })
    }

    data.contributorTitle = t('贡献者', 'Contributors')
    if (detail.contributorsLoading) {
      data.contributorList = withPlaceholder([], { title: t('正在读取贡献者…', 'Loading contributors…'), icon: 'pending' })
    } else if (detail.contributorsError) {
      data.contributorList = withPlaceholder([], { title: detail.contributorsError, icon: 'warning', tone: 'bad' })
    } else if (!detail.contributors.length) {
      data.contributorList = withPlaceholder([], { title: t('暂无贡献者', 'No contributors yet'), icon: 'info' })
    } else {
      const rows = detail.contributors.slice(0, MAX_CONTRIBUTOR_ROWS).map((item) => ({
        title: `@${item.login}`,
        subtitle: t(`${item.contributions} 次提交`, `${item.contributions} commits`),
        icon: 'team',
        action: { id: 'openGitHub', args: { url: item.htmlUrl } },
      }))
      if (detail.contributors.length > MAX_CONTRIBUTOR_ROWS) {
        rows.push({
          title: t(`还有 ${detail.contributors.length - MAX_CONTRIBUTOR_ROWS} 位贡献者`, `${detail.contributors.length - MAX_CONTRIBUTOR_ROWS} more contributors`),
          icon: 'info',
          tone: 'muted',
        })
      }
      data.contributorList = rows
    }

    if (detail.loading && detail.branches.length === 0) {
      data.branchList = withPlaceholder([], { title: t('正在读取分支…', 'Loading branches…'), icon: 'pending' })
    } else if (detail.error && detail.branches.length === 0) {
      data.branchList = withPlaceholder([], { title: detail.error, icon: 'warning', tone: 'bad' })
    } else if (detail.branches.length === 0) {
      data.branchList = withPlaceholder([], { title: t('没有分支', 'No branches'), icon: 'info' })
    } else {
      const rows = detail.branches.slice(0, MAX_BRANCH_ROWS).map((item) => {
        const current = item.name === detail.branch
        const trackedHere = tracked && tracked.branch === item.name
        const bits = [item.sha.slice(0, 7)]
        if (current) bits.push(t('正在查看', 'viewing'))
        if (trackedHere) bits.push(t('本地', 'local'))
        return {
          title: short(item.name, 100),
          subtitle: bits.join(' · '),
          icon: current ? 'check' : 'fork',
          ...(current ? { tone: 'info' } : {}),
          action: { id: 'selectBranch', args: { branch: item.name } },
        }
      })
      if (detail.branches.length > rows.length) {
        rows.push({ title: t(`还有 ${detail.branches.length - rows.length} 个分支未显示`, `${detail.branches.length - rows.length} more branches`), icon: 'info', tone: 'muted' })
      }
      data.branchList = rows
    }

    if (detail.loading) {
      data.fileList = withPlaceholder([], { title: t('正在读取文件…', 'Loading files…'), icon: 'pending' })
    } else if (detail.error) {
      data.fileList = withPlaceholder([], { title: detail.error, icon: 'warning', tone: 'bad' })
    } else if (selectedRepo !== detail.fullName || !detail.branch) {
      data.fileList = withPlaceholder([], { title: t('先选择分支', 'Choose a branch first'), icon: 'info' })
    } else {
      const current = detail.path
      const prefix = current ? `${current}/` : ''
      const dirs = new Map()
      const files = []
      for (const entry of detail.tree) {
        if (!entry.path.startsWith(prefix)) continue
        const rest = entry.path.slice(prefix.length)
        if (!rest) continue
        const slash = rest.indexOf('/')
        if (slash >= 0) {
          dirs.set(rest.slice(0, slash), prefix + rest.slice(0, slash))
        } else if (entry.type === 'blob') {
          files.push(entry)
        }
      }
      const rows = []
      if (current) {
        rows.push({
          title: t('.. 返回上一级', '.. up one level'),
          subtitle: t('返回上级文件夹', 'Back to parent folder'),
          icon: 'folder-open',
          action: { id: 'upFolder' },
        })
      }
      for (const [name, dirPath] of [...dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        rows.push({
          title: `${short(name, 80)}/`,
          subtitle: t('文件夹', 'folder'),
          icon: 'folder',
          action: { id: 'openFolder', args: { path: dirPath } },
        })
      }
      for (const entry of files.sort((a, b) => a.path.localeCompare(b.path))) {
        rows.push({
          title: short(entry.path.slice(prefix.length), 100),
          subtitle: `${t('文件', 'file')} · ${formatBytes(entry.size)}`,
          icon: 'document',
          tone: 'muted',
        })
      }
      if (rows.length > MAX_FILE_ROWS) {
        const hidden = rows.length - MAX_FILE_ROWS
        data.fileList = [...rows.slice(0, MAX_FILE_ROWS), {
          title: t(`还有 ${hidden} 项未显示`, `${hidden} more items`),
          icon: 'info',
          tone: 'muted',
        }]
      } else {
        data.fileList = withPlaceholder(rows, {
          title: t('这个文件夹是空的', 'This folder is empty'),
          icon: 'info',
        })
      }
    }
  }

  const job = activeJob
  if (!job) {
    data.jobPercent = 0
    data.jobLabel = t('下载进度', 'Download progress')
    data.jobText = t('暂无下载任务', 'No download task')
  } else if (job.status === 'running') {
    data.jobPercent = job.percent
    data.jobLabel = `${job.auto ? t('自动更新中', 'Auto updating') : t('下载中', 'Downloading')} ${job.percent}%`
    data.jobText = `${job.name} · ${job.text || t('正在准备', 'Preparing')}`
  } else if (job.status === 'done') {
    data.jobPercent = 100
    data.jobLabel = t('已完成', 'Done')
    data.jobText = `${job.name} · ${job.text}`
  } else if (job.status === 'cancelled') {
    data.jobPercent = job.percent
    data.jobLabel = t('已取消', 'Cancelled')
    data.jobText = `${job.name} · ${job.text}`
  } else {
    data.jobPercent = job.percent
    data.jobLabel = t('下载失败', 'Failed')
    data.jobText = `${job.name} · ${job.text}`
  }

  data.form = {
    token: '',
    search: draft.search,
    baseDir: draft.baseDir,
    experienceName: '',
  }
  return data
}

async function emitTo(subscriber) {
  if (subscriber.closed) return
  const seq = ++subscriber.seq
  let data
  try {
    data = await buildData(subscriber.scope, subscriber.caps)
  } catch {
    data = emptyData(subscriber.caps?.locale)
  }
  if (subscriber.closed || seq !== subscriber.seq) return
  subscriber.emit(data)
}

async function emitAll() {
  await Promise.all([...subscribers].map((subscriber) => emitTo(subscriber)))
}

function deferred(label, work, timeoutMs = 60_000) {
  return {
    pending: { label, timeoutMs },
    result: async (signal) => {
      try {
        return await work(signal)
      } catch (error) {
        return { toast: toastText(describeError(error)) }
      }
    },
  }
}

function formValues(event) {
  return event?.value?.values ?? {}
}

function fromEvent(event, key) {
  const value = event?.value
  if (!value || typeof value !== 'object') return undefined
  if (typeof value[key] === 'string') return value[key]
  return undefined
}

async function refreshEverything() {
  reposCacheAt = 0
  const token = readToken()
  if (token) await refreshRepoCache(token)
  if (selectedRepo) await loadRepoDetail(selectedRepo, { branch: detail.branch })
  void maybeCheckTrackedUpdates(true)
  await emitAll()
}

function isTrackedUpToDate(fullName, branch, sha, folder = '') {
  const tracked = (state.downloads || {})[fullName]
  if (!tracked) return false
  const name = fullName.split('/')[1]
  const expectedRoot = path.join(state.baseDir || defaultBaseDir(), name)
  return tracked.branch === branch
    && tracked.sha === sha
    && (tracked.folder || '') === (folder || '')
    && tracked.rootDir === expectedRoot
    && isLocalRepoPath(tracked.rootDir)
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const restartScheduler = createRestartScheduler(ctx)
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const pluginWatcher = createPluginWatcher({
      profileDir: path.join(dshHome, 'profiles', 'web'),
      onChange: (changes) => {
        const first = changes?.[0]
        const info = first ? {
          plugin: changes.map((item) => item.name).join('、'),
          version: first.version || '',
          previousVersion: first.previousVersion || '',
        } : null
        restartScheduler.notifyPluginChange('plugin-update', info)
      },
    })
    ctx.effect(() => {
      pluginWatcher.start()
      return () => pluginWatcher.stop()
    }, 'gh-prv: local plugin file watch')
    // 手机端下载 Android APK；Windows 端只下载 Windows x64 zip，两套更新互不混用。
    if (process.platform === 'win32') registerWinUpdate(ctx, restartScheduler)
    else registerUpdate(ctx, restartScheduler)
    const currentLocale = (event) => event?.locale || 'zh-CN'
    const t = (event, zh, en) => (isEnglish(currentLocale(event)) ? en : zh)

    const restartEngine = (event) => {
      const result = restartScheduler.request('manual')
      if (result.ok === false) {
        if (result.code === 'unsupported') {
          return { toast: toastText(t(event, '仅支持 DSH Go 本机引擎', 'Only the on-device DSH Go engine is supported')) }
        }
        if (result.code === 'too-frequent') {
          return { toast: toastText(t(event, '重启过于频繁，请到本机引擎页手动重启', 'Too many restarts; use the Engine page')) }
        }
        if (result.code === 'cooldown') {
          return { toast: toastText(t(event, '引擎刚重启，1 分钟后再试', 'Engine just restarted; try again in 1 minute')) }
        }
        return { toast: toastText(t(event, '无法安排引擎重启', 'Could not schedule an engine restart')) }
      }
      const snap = restartScheduler.snapshot()
      if (result.phase === 'countdown' || (result.already && snap.phase === 'countdown')) {
        const left = result.countdown || snap.countdown || 10
        return { toast: toastText(t(event, `${left} 秒后自动重启引擎，可在更新面板暂停`, `Restarting in ${left}s; pause in the update panel`)) }
      }
      if (result.phase === 'preparing' || (result.already && snap.phase === 'preparing')) {
        return { toast: toastText(t(event, '准备重启引擎，2 秒后开始倒计时', 'Preparing to restart; countdown in 2s')) }
      }
      if (result.waiting || (result.already && snap.phase === 'waiting')) {
        return { toast: toastText(t(event, '当前对话结束后将自动重启，可在更新面板暂停', 'Restart after this reply; pause it in the update panel')) }
      }
      return {
        toast: toastText(result.waitMs > 0
          ? t(event, '引擎启动未满 1 分钟，稍后自动重启', 'Engine just started; restarting in ~1 min')
          : t(event, '正在重启本机引擎…', 'Restarting engine…')),
      }
    }

    const actions = {
      openUpdate: () => ({ open: 'panel:update' }),
      openExperience: () => ({ open: 'panel:experience' }),
      experienceVisibility: (scope, event) => {
        const value = String(event?.value?.value ?? '')
        if (value !== 'private' && value !== 'public') return undefined
        draft.experienceVisibility = value
        void emitAll()
        return undefined
      },
      createExperience: (scope, event) => deferred(t(event, '正在创建 AI 经验库', 'Creating experience library'), async () => {
        const token = readToken()
        if (!token) return { toast: toastText(t(event, '请先登录 GitHub', 'Sign in to GitHub first')) }
        const values = formValues(event)
        const rawName = String(values['data.form.experienceName'] ?? '').trim()
        try {
          const result = await createExperienceProject(token, {
            name: rawName,
            isPublic: draft.experienceVisibility === 'public',
          })
          experienceState = {
            status: t(
              event,
              `已创建 AI 经验库 ${result.fullName}（${result.private ? '私人' : '公开'}），任何智能体都能按同一套规则读取和同步。`,
              `Created experience library ${result.fullName} (${result.private ? 'private' : 'public'}) — any agent can read and sync it.`,
            ),
            tone: 'good',
            result,
          }
          reposCacheAt = 0
          await emitAll()
          return { toast: toastText(t(event, `已创建 ${result.fullName}`, `Created ${result.fullName}`)) }
        } catch (error) {
          experienceState = {
            status: describeError(error, t(event, '创建 AI 经验库失败，请稍后再试', 'Could not create the experience library')),
            tone: 'bad',
            result: null,
          }
          await emitAll()
          throw error
        }
      }, 60_000),
      refresh: (scope, event) => {
        void refreshEverything()
        return { toast: toastText(t(event, '正在刷新', 'Refreshing')) }
      },
      openTokenPage: () => ({
        link: 'https://github.com/settings/tokens/new?scopes=repo&description=DSH%20Go%20GitHub',
      }),
      openGitHub: (scope, event) => {
        const url = fromEvent(event, 'url') || ''
        if (!isGitHubUrl(url)) {
          return { toast: toastText(t(event, '链接无效', 'Invalid link')) }
        }
        return { link: url }
      },
      restartEngine: (_scope, event) => restartEngine(event),
      saveToken: (scope, event) => deferred(t(event, '正在登录', 'Signing in'), async () => {
        const values = formValues(event)
        const token = String(values['data.form.token'] ?? '')
        const result = await loginWithToken(token)
        accountLogin = result.user.login
        accountName = result.user.name
        reposCache = result.repos
        reposCacheAt = Date.now()
        reposError = ''
        draft.token = ''
        draft.page = 1
        state = loadState()
        draft.baseDir = state.baseDir
        await emitAll()
        return { toast: toastText(t(event, `已登录 @${result.user.login}`, `Signed in as @${result.user.login}`)) }
      }, 30_000),
      logout: (scope, event) => {
        const now = Date.now()
        if (now - logoutArmedAt > 10_000) {
          logoutArmedAt = now
          return { toast: toastText(t(event, '再点一次确认退出登录', 'Tap sign out again to confirm')) }
        }
        logoutArmedAt = 0
        return deferred(t(event, '正在退出登录', 'Signing out'), async () => {
          if (activeJob && activeJob.status === 'running') activeJob.controller.abort()
          detailLoadSeq += 1
          treeLoadSeq += 1
          selectedRepo = ''
          detail = emptyDetail()
          await logout()
          state = loadState()
          accountLogin = ''
          accountName = ''
          reposCache = null
          reposCacheAt = 0
          reposError = ''
          draft.page = 1
          draft.baseDir = state.baseDir
          draft.experienceVisibility = 'private'
          experienceState = { status: '', tone: 'info', result: null }
          await emitAll()
          return { toast: toastText(t(event, '已退出登录', 'Signed out')) }
        })
      },
      search: (scope, event) => {
        const value = String(event?.value?.value ?? '')
        draft.search = value
        draft.page = 1
        void emitAll()
        return undefined
      },
      saveDir: (scope, event) => deferred(t(event, '正在保存目录', 'Saving folder'), async () => {
        const values = formValues(event)
        const input = String(values['data.form.baseDir'] ?? '')
        const saved = saveBaseDir(input)
        state = loadState()
        draft.baseDir = saved
        await emitAll()
        return { toast: toastText(t(event, '保存目录已更新', 'Folder saved')) }
      }),
      visibilityFilter: (scope, event) => {
        const value = String(event?.value?.value ?? '')
        if (value !== 'all' && value !== 'public' && value !== 'private') return undefined
        draft.visibility = value
        draft.page = 1
        void emitAll()
        return undefined
      },
      sinceFilter: (scope, event) => {
        const value = String(event?.value?.value ?? '')
        if (!['all', '7', '30', '90'].includes(value)) return undefined
        draft.since = value
        draft.page = 1
        void emitAll()
        return undefined
      },
      prevPage: () => {
        if ((Number(draft.page) || 1) > 1) {
          draft.page = Math.max(1, (Number(draft.page) || 1) - 1)
          void emitAll()
        }
        return undefined
      },
      nextPage: () => {
        draft.page = (Number(draft.page) || 1) + 1
        void emitAll()
        return undefined
      },
      openRepo: (scope, event) => {
        const fullName = fromEvent(event, 'fullName') || ''
        if (!isValidFullName(fullName)) {
          return { toast: toastText(t(event, '仓库信息不完整，请刷新后重试', 'Repository info is incomplete — refresh and try again')) }
        }
        void loadRepoDetail(fullName)
        return { open: 'panel:repo' }
      },
      backToList: () => ({ open: 'panel:github' }),
      selectBranch: (scope, event) => {
        const branch = fromEvent(event, 'branch') || ''
        if (!branch) return undefined
        void changeBranch(branch)
        return undefined
      },
      openFolder: (scope, event) => {
        const folder = fromEvent(event, 'path') || ''
        if (!folder || folder.split('/').some((part) => !part || part === '..' || part === '.')) return undefined
        detail.path = folder
        void emitAll()
        return undefined
      },
      upFolder: () => {
        if (!detail.path) return undefined
        const parts = detail.path.split('/').filter(Boolean)
        parts.pop()
        detail.path = parts.join('/')
        void emitAll()
        return undefined
      },
      downloadFolder: (scope, event) => {
        if (!readToken()) return { toast: toastText(t(event, '请先登录 GitHub', 'Sign in to GitHub first')) }
        if (!selectedRepo || !detail.branchSha) return { toast: toastText(t(event, '先点开一个仓库和分支', 'Open a repository and branch first')) }
        if (activeJob && activeJob.status === 'running') return { toast: toastText(t(event, '已有下载任务，请稍候', 'A download is already running')) }
        const folder = detail.path || ''
        if (isTrackedUpToDate(selectedRepo, detail.branch, detail.branchSha, folder)) {
          return { toast: toastText(t(event, '已是最新，无需下载', 'Already up to date')) }
        }
        const started = startJob({
          kind: 'download',
          fullName: selectedRepo,
          branch: detail.branch,
          sha: detail.branchSha,
          folder,
        })
        if (!started) return { toast: toastText(t(event, '无法开始下载，请刷新重试', 'Could not start download — refresh and try again')) }
        return { toast: toastText(folder ? t(event, `开始下载 ${folder}`, `Downloading ${folder}`) : t(event, '开始下载项目', 'Downloading project')) }
      },
      downloadFull: (scope, event) => {
        if (!readToken()) return { toast: toastText(t(event, '请先登录 GitHub', 'Sign in to GitHub first')) }
        if (!selectedRepo || !detail.branchSha) return { toast: toastText(t(event, '先点开一个仓库和分支', 'Open a repository and branch first')) }
        if (activeJob && activeJob.status === 'running') return { toast: toastText(t(event, '已有下载任务，请稍候', 'A download is already running')) }
        if (isTrackedUpToDate(selectedRepo, detail.branch, detail.branchSha, '')) {
          return { toast: toastText(t(event, '已是最新，无需下载', 'Already up to date')) }
        }
        const started = startJob({
          kind: 'download',
          fullName: selectedRepo,
          branch: detail.branch,
          sha: detail.branchSha,
          folder: '',
        })
        if (!started) return { toast: toastText(t(event, '无法开始下载，请刷新重试', 'Could not start download — refresh and try again')) }
        return { toast: toastText(t(event, '开始下载完整包', 'Downloading full package')) }
      },
      cancelJob: (scope, event) => {
        if (!activeJob || activeJob.status !== 'running') {
          return { toast: toastText(t(event, '当前没有下载任务', 'No download is running')) }
        }
        activeJob.controller.abort()
        return { toast: toastText(t(event, '正在取消下载', 'Cancelling download')) }
      },
    }

    const makePanel = (view, fallbackView) => ({
      view: (_scope, caps) => {
        const supported = hasComponent(caps, 'form')
          && hasComponent(caps, 'textField')
          && hasComponent(caps, 'collapsible')
          && hasComponent(caps, 'progress')
        return supported ? view(caps?.locale) : fallbackView(caps?.locale)
      },
      data: (scope, emit, caps) => {
        const subscriber = { scope, caps, emit, seq: 0, closed: false }
        subscribers.add(subscriber)
        void emitTo(subscriber)
        void maybeCheckTrackedUpdates(false)
        if (activeJob && activeJob.status === 'running') scheduleEmit()
        return () => {
          subscriber.closed = true
          subscribers.delete(subscriber)
        }
      },
      actions,
    })

    ctx.dshGo.on('restart-engine', (_scope, event) => restartEngine(event))

    ctx.dshGo.panel('github', makePanel(buildView, buildFallbackView))
    ctx.dshGo.panel('repo', makePanel(buildRepoView, buildRepoFallbackView))
    ctx.dshGo.panel('experience', makePanel(buildExperienceView, buildExperienceFallbackView))
  })
}
