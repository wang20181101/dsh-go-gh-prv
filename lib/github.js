import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  clearToken,
  defaultBaseDir,
  expandHome,
  helperFile,
  loadState,
  readToken,
  saveState,
  writeHelper,
  writeToken,
} from './store.js'

const API = 'https://api.github.com'
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  LC_ALL: 'C',
  LANGUAGE: 'C',
}
const HELPER_KEY = 'credential.https://github.com.helper'

export class GitHubError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'GitHubError'
    this.friendly = true
    this.kind = options.kind
  }
}

function sanitize(text) {
  return String(text ?? '')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1')
    .replace(/\r/g, '')
    .trim()
}

export function friendlyGitError(raw, fallback = 'Git 操作失败，请稍后再试') {
  const text = sanitize(raw)
  const tests = [
    [/authentication failed|could not read username|invalid username or password|permission denied|http basic: access denied/i, 'GitHub 认证失败，请重新登录 GitHub'],
    [/repository not found|does not appear to be a git repository/i, 'GitHub 上找不到这个仓库'],
    [/could not resolve host|network is unreachable|connection timed out|failed to connect|unable to access/i, '连不上 GitHub，请检查网络'],
    [/not possible to fast-forward|divergent branches|need to specify how to reconcile/i, '本地和远程已经分叉，无法直接拉取'],
    [/would be overwritten|please commit your changes or stash them|uncommitted changes/i, '本地有未提交的改动，请先处理再拉取'],
    [/destination path .* already exists/i, '同名目录已经存在'],
  ]
  for (const [pattern, message] of tests) {
    if (pattern.test(text)) return message
  }
  const line = text
    .split('\n')
    .map((item) => item.trim())
    .filter((item) => /fatal:|error:/i.test(item))
    .pop() ?? text.split('\n').map((item) => item.trim()).filter(Boolean).pop()
  if (!line) return fallback
  return line.replace(/^fatal:\s*/i, '').slice(0, 120) || fallback
}

function execGit(args, options = {}) {
  const { cwd, timeout = 15_000, signal } = options
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      cwd ? ['-C', cwd, ...args] : args,
      {
        env: GIT_ENV,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        signal,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr })
          return
        }
        if (error.code === 'ENOENT') {
          reject(new GitHubError('本机没有找到 git 命令'))
          return
        }
        if (error.killed || error.signal === 'SIGKILL') {
          reject(new GitHubError('Git 操作超时，请稍后再试'))
          return
        }
        reject(new GitHubError(friendlyGitError(stderr || error.message)))
      },
    )
  })
}

export async function apiRequest(pathname, token, options = {}) {
  const { method = 'GET', body } = options
  let response
  try {
    response = await fetch(`${API}${pathname}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'dsh-go-local-github',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(12_000),
    })
  } catch {
    throw new GitHubError('连不上 GitHub，请检查网络', { kind: 'network' })
  }
  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }
  if (!response.ok) {
    if (response.status === 401) {
      throw new GitHubError('令牌无效或已过期，请重新登录', { kind: 'auth' })
    }
    if (response.status === 403) {
      const remaining = response.headers.get('x-ratelimit-remaining')
      const message = String(data?.message ?? '')
      if (remaining === '0' || /rate limit/i.test(message)) {
        throw new GitHubError('GitHub 请求太频繁，请稍后再试', { kind: 'rate-limit' })
      }
      throw new GitHubError('没有权限访问，请确认令牌有 repo 权限', { kind: 'forbidden' })
    }
    if (response.status === 404) {
      throw new GitHubError('GitHub 上找不到这个仓库', { kind: 'not-found' })
    }
    throw new GitHubError(`GitHub 返回错误（${response.status}）`, { kind: 'api' })
  }
  return data
}

export function normalizeToken(raw) {
  return String(raw ?? '').trim()
}

export function validateTokenFormat(token) {
  if (!token) throw new GitHubError('先粘贴 GitHub 令牌')
  if (token.length < 20 || token.length > 500) {
    throw new GitHubError('令牌格式不对，请重新复制')
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new GitHubError('令牌里不能有空格或换行')
  }
}

export async function fetchUser(token) {
  const user = await apiRequest('/user', token)
  if (!user || typeof user.login !== 'string' || !user.login) {
    throw new GitHubError('读取 GitHub 账号失败')
  }
  return {
    login: user.login,
    name: typeof user.name === 'string' ? user.name : '',
    avatarUrl: typeof user.avatar_url === 'string' ? user.avatar_url : '',
  }
}

export function mapRepo(raw) {
  if (!raw || typeof raw !== 'object') return null
  const fullName = typeof raw.full_name === 'string' ? raw.full_name : ''
  const name = typeof raw.name === 'string' ? raw.name : ''
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName) || !/^[A-Za-z0-9_.-]+$/.test(name)) {
    return null
  }
  const owner = fullName.split('/')[0]
  if (owner.startsWith('.') || name.startsWith('.')) return null
  if (fullName.split('/')[1] !== name) {
    return null
  }
  return {
    fullName,
    name,
    private: raw.private === true,
    description: typeof raw.description === 'string' ? raw.description : '',
    updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : '',
    defaultBranch: typeof raw.default_branch === 'string' ? raw.default_branch : '',
    htmlUrl: typeof raw.html_url === 'string' ? raw.html_url : `https://github.com/${fullName}`,
  }
}

export async function fetchOwnRepos(token) {
  const data = await apiRequest(
    '/user/repos?affiliation=owner&sort=updated&direction=desc&per_page=100',
    token,
  )
  if (!Array.isArray(data)) {
    throw new GitHubError('读取仓库列表失败')
  }
  return data.map(mapRepo).filter(Boolean)
}

export function isValidFullName(fullName) {
  return typeof fullName === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)
    && !fullName.split('/').some((part) => part.startsWith('.'))
}

/** GitHub addresses we allow the plugin to open: profiles, repos and PRs. */
export function isGitHubUrl(raw) {
  return /^https:\/\/github\.com\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/?(?:[?#][^\s]*)?$/.test(String(raw ?? ''))
}

export async function fetchBranches(token, fullName) {
  if (!isValidFullName(fullName)) throw new GitHubError('仓库信息不完整，请刷新后重试')
  const data = await apiRequest(`/repos/${fullName}/branches?per_page=100`, token)
  if (!Array.isArray(data)) throw new GitHubError('读取分支列表失败')
  return data
    .map((item) => ({
      name: typeof item?.name === 'string' ? item.name : '',
      sha: typeof item?.commit?.sha === 'string' ? item.commit.sha : '',
    }))
    .filter((item) => item.name && /^[0-9a-f]{40}$/i.test(item.sha))
}

export async function fetchTree(token, fullName, sha) {
  if (!isValidFullName(fullName)) throw new GitHubError('仓库信息不完整，请刷新后重试')
  if (!/^[0-9a-f]{40}$/i.test(String(sha ?? ''))) throw new GitHubError('分支信息已变化，请刷新后重试')
  const data = await apiRequest(`/repos/${fullName}/git/trees/${sha}?recursive=1`, token)
  if (!data || !Array.isArray(data.tree)) throw new GitHubError('读取文件列表失败')
  const entries = []
  for (const item of data.tree) {
    if (!item || typeof item.path !== 'string') continue
    if (item.type !== 'blob' && item.type !== 'tree') continue
    if (item.path.split('/').some((part) => part === '..' || part === '.')) continue
    entries.push({
      path: item.path,
      type: item.type,
      sha: typeof item.sha === 'string' ? item.sha : '',
      size: typeof item.size === 'number' ? item.size : 0,
    })
  }
  return { entries, truncated: data.truncated === true }
}

export async function fetchPullRequests(token, fullName, perPage = 8) {
  if (!isValidFullName(fullName)) throw new GitHubError('仓库信息不完整，请刷新后重试')
  const limit = Math.min(20, Math.max(1, Number(perPage) || 8))
  const data = await apiRequest(
    `/repos/${fullName}/pulls?state=all&sort=updated&direction=desc&per_page=${limit}`,
    token,
  )
  if (!Array.isArray(data)) throw new GitHubError('读取 PR 列表失败')
  return data
    .filter((item) => item && Number.isInteger(item.number) && item.number > 0)
    .map((item) => ({
      number: item.number,
      title: typeof item.title === 'string' ? item.title : '',
      body: typeof item.body === 'string' ? item.body : '',
      author: typeof item.user?.login === 'string' ? item.user.login : '',
      state: item.state === 'closed' ? 'closed' : 'open',
      merged: Boolean(item.merged_at),
      draft: Boolean(item.draft),
      headRef: typeof item.head?.ref === 'string' ? item.head.ref : '',
      baseRef: typeof item.base?.ref === 'string' ? item.base.ref : '',
      updatedAt: typeof item.updated_at === 'string' ? item.updated_at : '',
      htmlUrl: typeof item.html_url === 'string' && /^https:\/\/github\.com\//i.test(item.html_url)
        ? item.html_url
        : `https://github.com/${fullName}/pull/${item.number}`,
    }))
}

export async function fetchPullRequestFiles(token, fullName, number) {
  if (!isValidFullName(fullName)) throw new GitHubError('仓库信息不完整，请刷新后重试')
  if (!Number.isInteger(number) || number <= 0) throw new GitHubError('PR 编号无效')
  const data = await apiRequest(`/repos/${fullName}/pulls/${number}/files?per_page=100`, token)
  if (!Array.isArray(data)) return []
  return data
    .filter((item) => item && typeof item.filename === 'string')
    .map((item) => ({
      filename: item.filename,
      status: typeof item.status === 'string' ? item.status : 'modified',
      additions: Number.isFinite(Number(item.additions)) ? Number(item.additions) : 0,
      deletions: Number.isFinite(Number(item.deletions)) ? Number(item.deletions) : 0,
      previousFilename: typeof item.previous_filename === 'string' ? item.previous_filename : '',
    }))
}

export async function fetchContributors(token, fullName, perPage = 20) {
  if (!isValidFullName(fullName)) throw new GitHubError('仓库信息不完整，请刷新后重试')
  const limit = Math.min(50, Math.max(1, Number(perPage) || 20))
  const data = await apiRequest(`/repos/${fullName}/contributors?per_page=${limit}`, token)
  if (!Array.isArray(data)) return []
  return data
    .filter((item) => item && typeof item.login === 'string' && item.login)
    .map((item) => ({
      login: item.login,
      contributions: Number.isFinite(Number(item.contributions)) ? Math.max(0, Number(item.contributions)) : 0,
      htmlUrl: typeof item.html_url === 'string' && /^https:\/\/github\.com\//i.test(item.html_url)
        ? item.html_url
        : `https://github.com/${item.login}`,
    }))
}

/**
 * Fetch the latest (non-prerelease, non-draft) GitHub Release of a repository.
 * Returns null when the repository has no releases; other errors are thrown.
 */
export async function fetchLatestRelease(token, fullName) {
  if (!isValidFullName(fullName)) throw new GitHubError('仓库信息不完整，请刷新后重试')
  let release
  try {
    release = await apiRequest(`/repos/${fullName}/releases/latest`, token)
  } catch (error) {
    if (error?.kind === 'not-found') return null
    throw error
  }
  if (!release || typeof release.tag_name !== 'string' || !release.tag_name) return null
  return {
    tag: release.tag_name,
    name: typeof release.name === 'string' ? release.name : '',
    body: typeof release.body === 'string' ? release.body : '',
    publishedAt: typeof release.published_at === 'string' ? release.published_at : '',
    htmlUrl: typeof release.html_url === 'string' && /^https:\/\/github\.com\//i.test(release.html_url)
      ? release.html_url
      : '',
  }
}

function rawHttpError(status, message) {
  if (status === 401) return new GitHubError('令牌无效或已过期，请重新登录', { kind: 'auth' })
  if (status === 403) {
    if (/rate limit/i.test(message)) return new GitHubError('GitHub 请求太频繁，请稍后再试', { kind: 'rate-limit' })
    return new GitHubError('没有权限访问，请确认令牌有 repo 权限', { kind: 'forbidden' })
  }
  if (status === 404) return new GitHubError('GitHub 上找不到这个文件', { kind: 'not-found' })
  return new GitHubError(`GitHub 返回错误（${status}）`, { kind: 'api' })
}

export async function downloadRemoteFile(options) {
  const { token, fullName, sha, filePath, destPath, signal, onBytes } = options
  if (!isValidFullName(fullName)) throw new GitHubError('仓库信息不完整')
  if (typeof filePath !== 'string' || !filePath) throw new GitHubError('文件路径不完整')
  const segments = filePath.split('/')
  if (segments.some((part) => !part || part === '.' || part === '..')) {
    throw new GitHubError('文件路径不合法')
  }
  const encoded = segments.map(encodeURIComponent).join('/')
  let response
  try {
    response = await fetch(`https://api.github.com/repos/${fullName}/contents/${encoded}?ref=${sha}`, {
      headers: {
        Accept: 'application/vnd.github.raw+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'dsh-go-local-github',
      },
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new GitHubError('连不上 GitHub，请检查网络', { kind: 'network' })
  }
  if (!response.ok) {
    let message = ''
    try {
      message = await response.text()
    } catch {
      message = ''
    }
    throw rawHttpError(response.status, message)
  }
  await fsp.mkdir(path.dirname(destPath), { recursive: true })
  const handle = await fsp.open(destPath, 'w')
  try {
    if (!response.body) {
      const bytes = Buffer.from(await response.arrayBuffer())
      await handle.write(bytes)
      if (onBytes) onBytes(bytes.length)
      return
    }
    const reader = response.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.length) {
        await handle.write(value)
        if (onBytes) onBytes(value.length)
      }
    }
  } finally {
    await handle.close()
  }
}

async function readHelperEntries() {
  try {
    const { stdout } = await execGit(['config', '--global', '--get-all', HELPER_KEY], { timeout: 6_000 })
    return stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  } catch {
    return []
  }
}

export async function configureGitAuth() {
  const file = writeHelper()
  const value = `!${file}`
  const entries = await readHelperEntries()
  if (!entries.includes(value)) {
    await execGit(['config', '--global', '--add', HELPER_KEY, value], { timeout: 6_000 })
  }
}

export async function removeGitAuth() {
  const value = `!${helperFile()}`
  const entries = await readHelperEntries()
  if (!entries.includes(value)) return
  const rest = entries.filter((item) => item !== value)
  try {
    await execGit(['config', '--global', '--unset-all', HELPER_KEY], { timeout: 6_000 })
  } catch {
    // key may already be gone
  }
  for (const item of rest) {
    await execGit(['config', '--global', '--add', HELPER_KEY, item], { timeout: 6_000 })
  }
}

export async function loginWithToken(rawToken) {
  const token = normalizeToken(rawToken)
  validateTokenFormat(token)
  const user = await fetchUser(token)
  const repos = await fetchOwnRepos(token)
  writeToken(token, user)
  await configureGitAuth()
  return { user, repos }
}

export async function logout() {
  clearToken()
  await removeGitAuth()
}

export function saveBaseDir(rawDir) {
  const expanded = expandHome(rawDir)
  if (!expanded) throw new GitHubError('先填写保存目录')
  if (expanded.length > 300 || /[\r\n]/.test(expanded)) {
    throw new GitHubError('保存目录格式不对')
  }
  const absolute = path.resolve(expanded)
  try {
    fs.mkdirSync(absolute, { recursive: true })
  } catch {
    throw new GitHubError('无法创建这个目录')
  }
  const state = loadState()
  state.baseDir = absolute
  saveState(state)
  return absolute
}

function helperArgs() {
  const file = helperFile()
  return ['-c', 'credential.helper=', '-c', `credential.helper=!${file}`]
}

function normalizeRemote(url) {
  return String(url ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase()
}

async function pathExists(target) {
  try {
    await fsp.stat(target)
    return true
  } catch {
    return false
  }
}

export async function fetchRepoToLocal(repo, options = {}) {
  const { signal } = options
  if (!readToken()) throw new GitHubError('请先登录 GitHub')
  const mapped = mapRepo({
    full_name: repo?.fullName,
    name: repo?.name,
    private: repo?.private,
    description: repo?.description,
    updated_at: repo?.updatedAt,
    default_branch: repo?.defaultBranch,
  })
  if (!mapped) throw new GitHubError('仓库信息不完整，请刷新后重试')
  writeHelper()
  const state = loadState()
  const baseDir = state.baseDir || defaultBaseDir()
  const target = path.join(baseDir, mapped.name)
  const cloneUrl = `https://github.com/${mapped.fullName}.git`
  const exists = await pathExists(target)

  if (exists) {
    let isRepo = false
    try {
      isRepo = fs.existsSync(path.join(target, '.git'))
    } catch {
      isRepo = false
    }
    if (!isRepo) {
      throw new GitHubError('同名目录已存在，且不是 Git 仓库')
    }
    let origin = ''
    try {
      origin = (await execGit([...helperArgs(), 'remote', 'get-url', 'origin'], {
        cwd: target,
        timeout: 6_000,
      })).stdout.trim()
    } catch {
      origin = ''
    }
    if (!origin || normalizeRemote(origin) !== normalizeRemote(cloneUrl)) {
      throw new GitHubError('同名目录已是其他仓库')
    }
    await execGit([...helperArgs(), 'pull', '--ff-only'], {
      cwd: target,
      timeout: 50_000,
      signal,
    })
    return { action: 'pulled', path: target, repo: mapped }
  }

  await fsp.mkdir(baseDir, { recursive: true })
  try {
    await execGit([...helperArgs(), 'clone', cloneUrl, target], {
      timeout: 50_000,
      signal,
    })
  } catch (error) {
    try {
      await fsp.rm(target, { recursive: true, force: true })
    } catch {
      // ignore cleanup failure
    }
    throw error
  }
  return { action: 'cloned', path: target, repo: mapped }
}
