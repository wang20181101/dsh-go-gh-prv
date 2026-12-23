import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiRequest, GitHubError } from './github.js'

const TEMPLATE_DIR = fileURLToPath(new URL('./experience-template/', import.meta.url))

/** 规范化经验项目名称；空值默认 ai-experience。 */
export function normalizeExperienceRepoName(raw) {
  const name = String(raw ?? '').trim()
  if (!name) return 'ai-experience'
  if (name.length > 100 || /^[.-]|[.]$/.test(name) || !/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new GitHubError('项目名称只能用字母、数字、-、_、.，不能以 . 或 - 开头/结尾')
  }
  return name
}

/** 读取内置经验库模板文件（相对路径 -> 内容）。 */
export function loadExperienceTemplateFiles() {
  const files = []
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = prefix ? prefix + '/' + entry.name : entry.name
      if (entry.isDirectory()) walk(full, rel)
      else if (entry.isFile()) files.push({ path: rel, content: fs.readFileSync(full, 'utf8') })
    }
  }
  walk(TEMPLATE_DIR, '')
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

/** 在用户 GitHub 账号下创建经验项目仓库并写入模板（私人/公开可选）。 */
export async function createExperienceProject(token, options = {}) {
  if (!token) throw new GitHubError('请先登录 GitHub', { kind: 'auth' })
  const name = normalizeExperienceRepoName(options.name)
  const isPublic = options.isPublic === true
  let repo
  try {
    repo = await apiRequest('/user/repos', token, {
      method: 'POST',
      body: {
        name,
        description: 'AI 经验库（经验迁移思路模板）',
        private: !isPublic,
        auto_init: false,
        has_issues: true,
        has_discussions: true,
      },
    })
  } catch (error) {
    if (error instanceof GitHubError && error.kind === 'auth') throw error
    if (error instanceof GitHubError && error.kind === 'network') throw error
    throw new GitHubError('创建仓库失败：请确认令牌有 repo 权限，且没有同名仓库', { kind: 'experience-create' })
  }
  const owner = repo?.owner?.login
  const fullName = repo?.full_name
  if (!owner || !fullName) throw new GitHubError('创建仓库失败：GitHub 返回的信息不完整')
  const branch = repo.default_branch || 'main'
  const files = loadExperienceTemplateFiles()
  try {
    const tree = await apiRequest('/repos/' + fullName + '/git/trees', token, {
      method: 'POST',
      body: { tree: files.map((file) => ({ path: file.path, mode: '100644', type: 'blob', content: file.content })) },
    })
    const commit = await apiRequest('/repos/' + fullName + '/git/commits', token, {
      method: 'POST',
      body: { message: '初始化 AI 经验库（经验迁移模板）', tree: tree.sha },
    })
    await apiRequest('/repos/' + fullName + '/git/refs', token, {
      method: 'POST',
      body: { ref: 'refs/heads/' + branch, sha: commit.sha },
    })
  } catch (error) {
    const reason = error instanceof GitHubError ? error.message : '未知错误'
    throw new GitHubError('仓库已创建，但写入模板失败：' + reason + '（可在 GitHub 删除后重试）', { kind: 'experience-create' })
  }
  return {
    owner,
    name: repo.name || name,
    fullName,
    private: repo.private === true,
    htmlUrl: repo.html_url || 'https://github.com/' + fullName,
    branch,
    fileCount: files.length,
  }
}
