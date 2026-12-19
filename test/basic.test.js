import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  clearToken,
  loadState,
  readToken,
  saveState,
  writeHelper,
  writeToken,
} from '../lib/store.js'
import {
  fetchLatestRelease,
  friendlyGitError,
  GitHubError,
  isGitHubUrl,
  mapRepo,
  normalizeToken,
  saveBaseDir,
  validateTokenFormat,
} from '../lib/github.js'
import { buildFallbackView, buildRepoFallbackView, buildRepoView, buildView } from '../lib/view.js'

function withTempHome(fn) {
  const previous = process.env.DSH_HOME
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-github-test-'))
  process.env.DSH_HOME = dir
  try {
    return fn(dir)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('store keeps token out of state and clears it on sign out', () => {
  withTempHome(() => {
    writeToken('ghp_test_token_1234567890', { login: 'alice', name: 'Alice' })
    assert.equal(readToken(), 'ghp_test_token_1234567890')
    const state = loadState()
    assert.equal(state.login, 'alice')
    assert.equal(state.name, 'Alice')
    const stateRaw = fs.readFileSync(
      path.join(process.env.DSH_HOME, 'dsh-go', 'local-github', 'state.json'),
      'utf8',
    )
    assert.equal(stateRaw.includes('ghp_test_token'), false)
    const tokenPath = path.join(process.env.DSH_HOME, 'dsh-go', 'local-github', 'token')
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600)
    clearToken()
    assert.equal(readToken(), '')
    assert.equal(loadState().login, '')
  })
})

test('state and helper keep custom base directory', () => {
  withTempHome(() => {
    const state = loadState()
    state.baseDir = '/tmp/custom-work'
    saveState(state)
    assert.equal(loadState().baseDir, '/tmp/custom-work')
    const helper = writeHelper()
    const text = fs.readFileSync(helper, 'utf8')
    assert.match(text, /username=x-access-token/)
    assert.match(text, /git credential helper/)
    assert.equal(fs.statSync(helper).mode & 0o777, 0o700)
    writeToken('ghp_helper_token_1234567890', { login: 'alice', name: '' })
    const output = execFileSync(helper, ['get'], { encoding: 'utf8' })
    assert.match(output, /username=x-access-token/)
    assert.match(output, /password=ghp_helper_token_1234567890/)
  })
})

test('saveBaseDir expands home and rejects empty input', () => {
  withTempHome(() => {
    assert.throws(() => saveBaseDir('  '), GitHubError)
    const saved = saveBaseDir('~/workspace')
    assert.equal(saved, path.join(os.homedir(), 'workspace'))
    assert.equal(loadState().baseDir, saved)
  })
})

test('token validation rejects empty and malformed tokens', () => {
  assert.equal(normalizeToken('  ghp_abc  '), 'ghp_abc')
  assert.throws(() => validateTokenFormat(''), /先粘贴/)
  assert.throws(() => validateTokenFormat('short'), /格式不对/)
  assert.throws(() => validateTokenFormat('ghp_aaaaaaaaaaaaaaaaaaaa bbbbb'), /空格或换行/)
  assert.doesNotThrow(() => validateTokenFormat('ghp_aaaaaaaaaaaaaaaaaaaaaaaa'))
})

test('mapRepo validates repo names and maps private flag', () => {
  const repo = mapRepo({
    full_name: 'alice/thds_server',
    name: 'thds_server',
    private: true,
    description: 'demo',
    updated_at: '2026-12-17T10:00:00Z',
    default_branch: 'main',
  })
  assert.equal(repo.private, true)
  assert.equal(repo.fullName, 'alice/thds_server')
  assert.equal(mapRepo({ full_name: 'alice/a/b', name: 'a/b', private: true }), null)
  assert.equal(mapRepo({ full_name: 'alice/one', name: 'two', private: true }), null)
  assert.equal(mapRepo({ full_name: '../evil', name: 'evil', private: true }), null)
})

test('fetchLatestRelease maps the latest release fields', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    assert.equal(String(url), 'https://api.github.com/repos/alice/thds_server/releases/latest')
    return new Response(JSON.stringify({
      tag_name: 'v1.4.33',
      name: 'THDS 1.4.33',
      body: '### 中文\n\n更新说明。\n\n### English\n\nRelease notes.',
      published_at: '2026-12-18T08:00:00Z',
      html_url: 'https://github.com/alice/thds_server/releases/tag/v1.4.33',
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const release = await fetchLatestRelease('ghp_test', 'alice/thds_server')
    assert.equal(release.tag, 'v1.4.33')
    assert.equal(release.name, 'THDS 1.4.33')
    assert.ok(release.body.includes('### 中文'))
    assert.equal(release.publishedAt, '2026-12-18T08:00:00Z')
    assert.equal(release.htmlUrl, 'https://github.com/alice/thds_server/releases/tag/v1.4.33')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchLatestRelease returns null when the repository has no releases', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
  try {
    assert.equal(await fetchLatestRelease('ghp_test', 'alice/empty-repo'), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchLatestRelease surfaces other errors as GitHubError', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })
  try {
    await assert.rejects(fetchLatestRelease('bad', 'alice/private-repo'), GitHubError)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('git errors are translated to friendly messages', () => {
  assert.equal(
    friendlyGitError('remote: Invalid username or password.\nfatal: Authentication failed'),
    'GitHub 认证失败，请重新登录 GitHub',
  )
  assert.equal(
    friendlyGitError('fatal: could not resolve host: github.com'),
    '连不上 GitHub，请检查网络',
  )
})

test('GitHub links allow profiles, repositories and pull requests', () => {
  assert.equal(isGitHubUrl('https://github.com/wang20181101'), true)
  assert.equal(isGitHubUrl('https://github.com/wang20181101/dshgo-phone-host'), true)
  assert.equal(isGitHubUrl('https://github.com/wang20181101/dshgo-phone-host/pull/12'), true)
  assert.equal(isGitHubUrl('https://github.com/wang20181101/dshgo-phone-host/pull/12?diff=split'), true)
  assert.equal(isGitHubUrl('https://evil.example/wang20181101'), false)
  assert.equal(isGitHubUrl('https://github.com/'), false)
  assert.equal(isGitHubUrl('http://github.com/wang20181101'), false)
})

test('views expose GitHub panel and fallback', () => {
  const zh = buildView('zh-CN')
  assert.equal(zh.v, 2)
  assert.equal(zh.title, 'GitHub-prv')
  const text = JSON.stringify(zh)
  assert.ok(text.includes('saveToken'))
  assert.ok(text.includes('logout'))
  assert.ok(text.includes('repoList'))
  assert.ok(text.includes('visibilityFilter'))
  assert.ok(text.includes('sinceFilter'))
  assert.ok(text.includes('nextPage'))
  const repo = buildRepoView('zh-CN')
  assert.equal(repo.v, 2)
  const repoText = JSON.stringify(repo)
  assert.ok(repoText.includes('backToList'))
  assert.ok(repoText.includes('prList'))
  assert.ok(repoText.includes('contributorList'))
  assert.ok(buildRepoView('en-US').type === 'stack')
  assert.equal(buildFallbackView('zh-CN').type, 'stack')
  assert.equal(buildRepoFallbackView('zh-CN').type, 'stack')
})
