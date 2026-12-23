import test from 'node:test'
import assert from 'node:assert/strict'
import { GitHubError } from '../lib/github.js'
import {
  createExperienceProject,
  loadExperienceTemplateFiles,
  normalizeExperienceRepoName,
} from '../lib/experience.js'
import { buildExperienceFallbackView, buildExperienceView } from '../lib/view.js'

function titleUnits(text) {
  const value = String(text ?? '')
  return Array.from(value).filter((c) => /[\u4e00-\u9fff]/.test(c)).length + (value.match(/[A-Za-z0-9]+/g) ?? []).length
}

test('normalizeExperienceRepoName defaults and validates GitHub repo names', () => {
  assert.equal(normalizeExperienceRepoName(''), 'ai-experience')
  assert.equal(normalizeExperienceRepoName('  my-exp.v1  '), 'my-exp.v1')
  for (const bad of ['a/b', '中文名', '.hidden', '-bad', 'bad.', 'a b']) {
    assert.throws(() => normalizeExperienceRepoName(bad), GitHubError)
  }
})

test('experience template includes migration playbook, spec, sync script and valid seed entries', () => {
  const files = loadExperienceTemplateFiles()
  const paths = new Set(files.map((file) => file.path))
  for (const required of ['说明.md', '格式规范.md', 'AGENTS.md', 'README.md', 'scripts/sync-experience.mjs', '经验索引.md', '分类索引.md', '更新记录.md', 'common/经验库迁移思路.md', 'common/经验内容统一中文.md']) {
    assert.equal(paths.has(required), true, `缺少模板文件 ${required}`)
  }
  const seed = files.filter((file) => /^common\/.*\.md$/.test(file.path) && !file.path.endsWith('/说明.md'))
  assert.ok(seed.length >= 2)
  for (const file of seed) {
    const fm = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(file.content)
    assert.ok(fm, `${file.path} 缺 frontmatter`)
    const title = (/^#\s+(.+)$/m.exec(fm[2]) ?? [])[1] ?? ''
    assert.ok(titleUnits(title) <= 20, `${file.path} 标题过长`)
    assert.equal(/^## 规则\s*$/m.test(fm[2]), true, `${file.path} 缺 ## 规则`)
    assert.equal(/^## 为什么\s*$/m.test(fm[2]), true, `${file.path} 缺 ## 为什么`)
    assert.equal(/^## 触发信号\s*$/m.test(fm[2]), false, `${file.path} 不应有触发信号段`)
    const type = (/^type:\s*(.+)$/m.exec(fm[1]) ?? [])[1]?.trim()
    assert.ok(['pattern', 'preference', 'feedback'].includes(type))
  }
})

function mockFetch(responses, calls) {
  const original = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET', body: options.body ? JSON.parse(options.body) : undefined })
    const step = responses.shift() ?? { status: 500, ok: false, json: async () => ({ message: 'unexpected' }) }
    return {
      ok: step.ok ?? (step.status ? step.status < 400 : true),
      status: step.status ?? 200,
      headers: { get: () => null },
      json: async () => step.json ?? {},
    }
  }
  return () => { globalThis.fetch = original }
}

test('createExperienceProject creates private repo by default and writes template in one commit', async () => {
  const calls = []
  const restore = mockFetch([
    { status: 201, json: { owner: { login: 'alice' }, full_name: 'alice/ai-experience', name: 'ai-experience', private: true, html_url: 'https://github.com/alice/ai-experience', default_branch: 'main' } },
    { status: 201, json: { sha: 'tree1' } },
    { status: 201, json: { sha: 'commit1' } },
    { status: 201, json: {} },
  ], calls)
  try {
    const result = await createExperienceProject('ghp_test_token_1234567890', { name: '', isPublic: false })
    assert.equal(result.fullName, 'alice/ai-experience')
    assert.equal(result.private, true)
    assert.equal(result.branch, 'main')
    assert.equal(result.fileCount, loadExperienceTemplateFiles().length)
    assert.equal(calls[0].method, 'POST')
    assert.match(calls[0].url, /\/user\/repos$/)
    assert.equal(calls[0].body.private, true)
    assert.equal(calls[0].body.name, 'ai-experience')
    assert.equal(calls[1].body.tree.some((file) => file.path === 'scripts/sync-experience.mjs'), true)
    assert.deepEqual(calls[2].body.tree, 'tree1')
    assert.equal(calls[3].body.ref, 'refs/heads/main')
    assert.equal(calls[3].body.sha, 'commit1')
  } finally {
    restore()
  }
})

test('createExperienceProject creates public repo when requested and reports failures', async () => {
  const calls = []
  let restore = mockFetch([
    { status: 201, json: { owner: { login: 'alice' }, full_name: 'alice/pub', name: 'pub', private: false, html_url: 'https://github.com/alice/pub', default_branch: 'master' } },
    { status: 201, json: { sha: 't' } },
    { status: 201, json: { sha: 'c' } },
    { status: 201, json: {} },
  ], calls)
  try {
    const result = await createExperienceProject('ghp_token_1234567890', { name: 'pub', isPublic: true })
    assert.equal(result.private, false)
    assert.equal(calls[0].body.private, false)
    assert.equal(calls[3].body.ref, 'refs/heads/master')
  } finally {
    restore()
  }
  restore = mockFetch([{ status: 422, json: { message: 'name already exists' } }], [])
  try {
    await assert.rejects(() => createExperienceProject('ghp_token_1234567890', { name: 'dup' }), (error) => error instanceof GitHubError && /创建仓库失败/.test(error.message))
  } finally {
    restore()
  }
  restore = mockFetch([
    { status: 201, json: { owner: { login: 'alice' }, full_name: 'alice/partial', name: 'partial', private: true, html_url: 'https://github.com/alice/partial', default_branch: 'main' } },
    { status: 500, ok: false, json: {} },
  ], [])
  try {
    await assert.rejects(() => createExperienceProject('ghp_token_1234567890', { name: 'partial' }), (error) => error instanceof GitHubError && /仓库已创建，但写入模板失败/.test(error.message))
  } finally {
    restore()
  }
})

test('experience views expose private/public choice and creation form', () => {
  const view = buildExperienceView('zh-CN')
  assert.equal(view.v, 2)
  const types = view.children.map((child) => child.type)
  assert.ok(types.includes('options'))
  assert.ok(types.includes('form'))
  const options = view.children.find((child) => child.type === 'options')
  assert.equal(options.id, 'experienceVisibility')
  assert.deepEqual(options.options.map((item) => item.value), ['private', 'public'])
  const form = view.children.find((child) => child.type === 'form')
  assert.equal(form.submit, 'createExperience')
  const fallback = buildExperienceFallbackView('en')
  assert.equal(fallback.title, 'Experience project')
})
