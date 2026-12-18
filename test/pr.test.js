import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyPullFile,
  formatPullStatus,
  summarizePullRequest,
} from '../lib/pr.js'

test('classifyPullFile separates tests, docs, code and config', () => {
  assert.equal(classifyPullFile('test/pr.test.js').id, 'test')
  assert.equal(classifyPullFile('README.md').id, 'docs')
  assert.equal(classifyPullFile('.github/workflows/publish.yml').id, 'workflow')
  assert.equal(classifyPullFile('locale/zh.json').id, 'locale')
  assert.equal(classifyPullFile('lib/index.js').id, 'code')
  assert.equal(classifyPullFile('package.json').id, 'config')
  assert.equal(classifyPullFile('icon.svg').id, 'asset')
})

test('summarizePullRequest describes files, actions and line counts in Chinese', () => {
  const summary = summarizePullRequest({
    title: 'Add pull request section',
    files: [
      { filename: 'lib/index.js', status: 'modified', additions: 30, deletions: 8 },
      { filename: 'test/pr.test.js', status: 'added', additions: 20, deletions: 0 },
      { filename: 'README.md', status: 'modified', additions: 5, deletions: 1 },
    ],
  }, 'zh-CN')
  assert.match(summary, /共 3 个文件/)
  assert.match(summary, /代码 1/)
  assert.match(summary, /测试 1/)
  assert.match(summary, /文档 1/)
  assert.match(summary, /\+55\/-9 行/)
  assert.match(summary, /修改 lib\/index\.js（\+30\/-8）/)
  assert.match(summary, /新增 test\/pr\.test\.js（\+20）/)
  assert.match(summary, /修改 README\.md（\+5\/-1）/)
})

test('summarizePullRequest truncates long file lists and falls back to the PR body', () => {
  const summary = summarizePullRequest({
    title: 'Update',
    files: [
      { filename: 'a.js', status: 'modified', additions: 1, deletions: 1 },
      { filename: 'b.js', status: 'modified', additions: 1, deletions: 1 },
      { filename: 'c.js', status: 'modified', additions: 1, deletions: 1 },
      { filename: 'd.js', status: 'modified', additions: 1, deletions: 1 },
    ],
  }, 'zh-CN')
  assert.match(summary, /等 4 个文件/)
  const fallback = summarizePullRequest({ title: 'Fix', body: '修复登录问题\n更多说明', files: [] }, 'zh-CN')
  assert.match(fallback, /变更说明：修复登录问题/)
})

test('summarizePullRequest uses English and formats PR status', () => {
  const summary = summarizePullRequest({
    files: [{ filename: 'docs/guide.md', status: 'added', additions: 10, deletions: 0 }],
  }, 'en-US')
  assert.match(summary, /1 file/)
  assert.match(summary, /docs 1/)
  assert.match(summary, /added docs\/guide\.md/)
  assert.equal(formatPullStatus({ state: 'open' }, 'zh-CN'), '开放')
  assert.equal(formatPullStatus({ state: 'open', draft: true }, 'zh-CN'), '草稿')
  assert.equal(formatPullStatus({ state: 'closed', merged: true }, 'zh-CN'), '已合并')
  assert.equal(formatPullStatus({ state: 'closed' }, 'zh-CN'), '已关闭')
})
