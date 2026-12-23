#!/usr/bin/env node
// AI 经验库通用同步脚本：任何 AI 端都可以用。
// 以本地经验库为准，只管理本端条目（state 记录），保留其他 AI 的条目；
// 自动合并 经验索引.md、重算 分类索引.md、写 CHANGELOG 并创建/更新 GitHub Release。
//
// 用法：
//   node scripts/sync-experience.mjs --ai <名字> --learned <本地经验目录> --repo <仓库目录> \
//        [--state <状态文件>] [--token-file <GitHub token 文件>] [--token <token>]
//   --learned 目录下没有 patterns/ 或 preferences/ 时，直接扫描该目录的 *.md。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[key.slice(2)] = next
      i += 1
    } else {
      out[key.slice(2)] = true
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const AI = String(args.ai || 'deepseek')
const REPO_DIR = path.resolve(String(args.repo || path.resolve(SCRIPT_DIR, '..')))
const LEARNED_DIR = path.resolve(String(args.learned || path.join(os.homedir(), '.claude', 'learned')))
const STATE_PATH = args.state
  ? path.resolve(String(args.state))
  : path.join(LEARNED_DIR, '..', `.experience-sync-state-${AI}.json`)
const TOKEN_FILE = args['token-file'] ? String(args['token-file']) : path.join(os.homedir(), '.dsh', 'dsh-go', 'local-github', 'token')
const TOKEN_ARG = typeof args.token === 'string' ? args.token : ''
const CHANGELOG_PATH = path.join(REPO_DIR, '更新记录.md')

// 已知归属 deepseek 目录的经验（其余默认 common；仓库里已有的归属优先保留）
const DEEPSEEK_IDS = new Set([
  'timeline-follow-current-session',
  'push-means-full-release-sync',
  'plugin-source-own-github-first',
  'plugin-release-sequencing',
])

const FALLBACK_VOCAB = [
  'workflow', 'learning', 'thds', 'plugin-release', 'github', 'ui', 'dsh',
  'excel', 'qbank', 'manual', 'pdf', 'feishu', 'windows', 'skill-distribution',
  'skill-creation', 'doubao',
]

/** 从仓库目录读取顶层目录（排除隐藏目录、脚本和依赖）。 */
function experienceDirs() {
  try {
    return fs.readdirSync(REPO_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => !name.startsWith('.') && name !== 'scripts' && name !== 'node_modules')
  } catch {
    return []
  }
}

/** 从 格式规范.md 的分类规范表读取主题词表（词 → 中文说明）。 */
function loadVocab() {
  try {
    const text = fs.readFileSync(path.join(REPO_DIR, '格式规范.md'), 'utf8')
    const start = text.indexOf('## 分类规范')
    if (start < 0) return new Map(FALLBACK_VOCAB.map((w) => [w, w]))
    const rest = text.slice(start)
    const end = rest.indexOf('\n## ', 4)
    const section = end >= 0 ? rest.slice(0, end) : rest
    const table = new Map()
    for (const line of section.split('\n')) {
      const m = /^\|\s*`([a-z0-9-]+)`\s*\|\s*([^|]+?)\s*\|/.exec(line)
      if (m) table.set(m[1], m[2].trim())
    }
    return table.size ? table : new Map(FALLBACK_VOCAB.map((w) => [w, w]))
  } catch {
    return new Map(FALLBACK_VOCAB.map((w) => [w, w]))
  }
}

function normalizeCategory(raw, vocab) {
  const value = String(raw ?? '').trim()
  if (!value) return 'workflow'
  if (vocab.has(value)) return value
  const head = value.split(/[\/-]/)[0]
  if (vocab.has(head)) return head
  return value
}

function parseMarkdown(text) {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
  if (!m) return { fm: {}, body: text }
  const fm = {}
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':')
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return { fm, body: m[2] }
}

function yamlValue(value) {
  return /[:#\[\]{}",]/.test(value) ? JSON.stringify(value) : value
}

function git(argsList, opts = {}) {
  return execFileSync('git', ['-C', REPO_DIR, ...argsList], { stdio: 'pipe', ...opts }).toString()
}

function sleep(ms) {
  execFileSync('sleep', [String(Math.ceil(ms / 1000))])
}

function githubSlug() {
  try {
    const url = git(['remote', 'get-url', 'origin']).trim()
    const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
    if (m) return `${m[1]}/${m[2]}`
  } catch {
    // 忽略。
  }
  throw new Error('无法从 git remote 识别 GitHub 仓库，请确认 origin 指向 GitHub 仓库')
}

/** 同步前把本地仓库对齐到远程 main（网络失败重试；有本地提交则 rebase）。 */
function alignWithRemote() {
  let lastErr
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      git(['fetch', 'origin', 'main'])
      lastErr = null
      break
    } catch (error) {
      lastErr = error
      sleep(8000)
    }
  }
  if (lastErr) throw lastErr
  const behind = Number(git(['rev-list', '--count', 'HEAD..origin/main']).trim())
  if (behind > 0) {
    try {
      git(['rebase', 'origin/main'])
    } catch (error) {
      try { git(['rebase', '--abort']) } catch {}
      throw new Error(`rebase 到远程 main 失败（可能有冲突）：${String(error.stderr ?? error.message).slice(0, 300)}`)
    }
  }
}

function scanRepo() {
  const map = new Map()
  for (const dir of experienceDirs()) {
    const folder = path.join(REPO_DIR, dir)
    if (!fs.existsSync(folder)) continue
    for (const f of fs.readdirSync(folder)) {
      if (!f.endsWith('.md') || f === '说明.md' || f === 'README.md') continue
      const parsed = parseMarkdown(fs.readFileSync(path.join(folder, f), 'utf8'))
      const id = parsed.fm.id || f.replace(/\.md$/, '')
      map.set(id, { dir, fileName: f.replace(/\.md$/, ''), fm: parsed.fm, body: parsed.body.trim() + '\n' })
    }
  }
  return map
}

/**
 * 从经验标题生成中文文件名（不带 .md）：去掉路径/标点/空白，优先取首个分句，最长 30 字。
 * 仓库经验文件名统一用中文，`id` 字段（英文 kebab）仍是稳定主键。
 */
function chineseFileName(title, id) {
  const raw = String(title ?? '')
  const seg = raw.split(/[，；。]/)[0].trim()
  const pick = seg.length >= 6 ? seg : raw
  const cleaned = pick
    .replace(/[\\/:*?"<>|\n\r\t]/g, '')
    .replace(/[，。、；：！？,.;:!?“”"'‘’「」『』（）()【】\[\]《》<>→]/g, '')
    .replace(/\s+/g, '')
  const base = Array.from(cleaned).slice(0, 30).join('') || id
  return base.replace(/^\.+/, '') || id
}

/** 给 desired 里每个 id 分配仓库文件名（带 -2/-3 冲突后缀；旧名与新基础名一致时保留旧名）。 */
function assignFileNames(existing, desired) {
  const taken = new Map()
  for (const [id, info] of existing) taken.set(info.fileName, id)
  for (const [id, info] of desired) {
    const base = chineseFileName(info.title, id)
    const prev = existing.get(id)
    if (prev && (prev.fileName === base || prev.fileName.startsWith(`${base}-`))) {
      info.fileName = prev.fileName
      taken.set(prev.fileName, id)
      continue
    }
    let name = base
    let n = 2
    while (taken.has(name) && taken.get(name) !== id) {
      name = `${base}-${n}`
      n += 1
    }
    taken.set(name, id)
    info.fileName = name
  }
}

function summaryOf(body) {
  return body
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#') && !line.startsWith('---'))
    ?.replace(/^[-*]\s*/, '')
    .slice(0, 60) ?? ''
}

function readState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
    return Array.isArray(data.managed) ? data.managed : null
  } catch {
    return null
  }
}

function writeState(ids) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true })
  fs.writeFileSync(STATE_PATH, JSON.stringify({ ai: AI, managed: [...ids].sort() }, null, 2) + '\n')
}

function localEntries() {
  const list = []
  const kinds = ['patterns', 'preferences', 'feedback']
  const hasKinds = kinds.some((dir) => fs.existsSync(path.join(LEARNED_DIR, dir)))
  const skip = new Set(['说明.md', 'LEARNED.md', '经验索引.md', '更新记录.md', '格式规范.md'])
  const scan = (folder, kind) => {
    if (!fs.existsSync(folder)) return
    for (const f of fs.readdirSync(folder).sort()) {
      if (!f.endsWith('.md') || skip.has(f)) continue
      const raw = fs.readFileSync(path.join(folder, f), 'utf8')
      const { fm, body } = parseMarkdown(raw)
      // 本地文件名可以是中文；稳定主键优先用 frontmatter 的 id
      const id = (fm.id || '').replace(/^"|"$/g, '').trim() || f.replace(/\.md$/, '')
      const title = (/^#\s+(.+)$/m.exec(body) ?? [])[1]?.trim() ?? id
      list.push({
        id,
        kind,
        fm,
        body,
        title,
        date: fm.date || fs.statSync(path.join(folder, f)).mtime.toISOString().slice(0, 10),
      })
    }
  }
  if (hasKinds) {
    for (const kind of kinds) scan(path.join(LEARNED_DIR, kind), kind)
  } else {
    scan(LEARNED_DIR, 'preferences')
  }
  return list
}

function buildContent(entry, prev, dir, vocab) {
  const { id, kind, fm, body, title } = entry
  const bodyNorm = body.trim() + '\n'
  const bodyChanged = prev ? prev.body !== bodyNorm : false
  const today = new Date().toISOString().slice(0, 10)
  const date = fm.date || prev?.fm.date || entry.date
  const updated = fm.updated || (bodyChanged ? today : (prev?.fm.updated || date))
  const type = fm.type || prev?.fm.type || (kind === 'patterns' ? 'pattern' : 'preference')
  const category = normalizeCategory(fm.category || prev?.fm.category || (dir === 'deepseek' ? 'dsh-workflow' : 'workflow'), vocab)
  const aiDir = dir
  const appliesTo = dir === 'common' ? '[all]' : `[${dir}]`
  const name = fm.name || prev?.fm.name || title
  const description = fm.description || prev?.fm.description || summaryOf(bodyNorm)
  const lines = [
    '---',
    `id: ${id}`,
    `name: ${yamlValue(name)}`,
    `title: ${yamlValue(title)}`,
    `description: ${yamlValue(description)}`,
    `type: ${type}`,
    `category: ${yamlValue(category)}`,
    `ai: ${aiDir}`,
    `applies_to: ${appliesTo}`,
    `date: ${date}`,
    `updated: ${updated}`,
  ]
  const verified = fm.verified || prev?.fm.verified
  if (verified) lines.push(`verified: ${verified}`)
  lines.push('---', '')
  return { dir, title, content: lines.join('\n') + '\n' + bodyNorm, summary: summaryOf(bodyNorm) }
}

/**
 * 合并式更新 经验索引.md：
 * 本端 id 的旧行（按旧文件名识别，nameToId 映射）就地替换为新行；本端删掉的 id 的行移除；
 * 缺失的新行追加到对应分区。
 */
function mergeIndex(indexPath, desired, removedIds, myDirs, nameToId) {
  const linkLine = (id) => {
    const info = desired.get(id)
    return `- [${info.title}](${info.dir}/${info.fileName}.md) — ${info.summary}`
  }
  const old = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : ''
  if (!old.trim()) {
    const lines = ['# 经验索引', '', '按目录分组。', '']
    for (const dir of myDirs) {
      lines.push(`## ${dir}`, '')
      for (const [id, info] of desired) {
        if (info.dir === dir) lines.push(linkLine(id))
      }
      lines.push('')
    }
    fs.writeFileSync(indexPath, lines.join('\n'))
    return
  }
  const lines = old.split('\n')
  const seen = new Set()
  const out = []
  const dirPattern = /\]\(([^)]+)\/([^)]+)\.md\)/
  for (const line of lines) {
    const m = dirPattern.exec(line)
    if (m && myDirs.includes(m[1])) {
      const id = nameToId.get(`${m[1]}/${m[2]}`) ?? m[2]
      if (removedIds.has(id)) continue
      if (desired.has(id)) {
        if (seen.has(id)) continue
        seen.add(id)
        out.push(linkLine(id))
        continue
      }
    }
    out.push(line)
  }
  for (const dir of myDirs) {
    const missing = [...desired.entries()].filter(([id, info]) => info.dir === dir && !seen.has(id))
    if (missing.length === 0) continue
    const heading = `## ${dir}`
    let h = out.findIndex((line) => line.startsWith(heading))
    if (h < 0) {
      out.push('', heading, '')
      h = out.length - 1
    }
    let insertAt = out.length
    for (let i = h + 1; i < out.length; i++) {
      if (out[i].startsWith('## ')) { insertAt = i; break }
    }
    let pos = insertAt
    while (pos > h + 1 && out[pos - 1].trim() === '') pos -= 1
    out.splice(pos, 0, ...missing.map(([id]) => linkLine(id)))
    if (insertAt < out.length && out[pos + missing.length]?.trim() !== '') out.splice(pos + missing.length, 0, '')
  }
  fs.writeFileSync(indexPath, out.join('\n'))
}

/** 按类型和主题生成分类索引 分类索引.md（全库，含其他 AI 的条目）。 */
function buildCategoriesMarkdown(existing, vocab) {
  const items = []
  for (const [id, info] of existing) {
    const title = (/^#\s+(.+)$/m.exec(info.body) ?? [])[1]?.trim() ?? info.fm.title ?? id
    items.push({
      id,
      dir: info.dir,
      fileName: info.fileName || id,
      title,
      type: info.fm.type || 'preference',
      category: normalizeCategory(info.fm.category, vocab),
    })
  }
  const byType = new Map()
  const byCat = new Map()
  for (const item of items) {
    if (!byType.has(item.type)) byType.set(item.type, [])
    byType.get(item.type).push(item)
    if (!byCat.has(item.category)) byCat.set(item.category, [])
    byCat.get(item.category).push(item)
  }
  const sortItems = (a, b) => a.title.localeCompare(b.title, 'zh')
  const lines = [
    '# 经验分类索引',
    '',
    '按类型和主题两个维度列出全部经验（括号里是对应 frontmatter 的英文标识）；自动生成，勿手改。分类规范见 格式规范.md。',
    '',
    '## 按类型',
    '',
  ]
  const typeLabels = {
    pattern: '有效做法 pattern',
    preference: '偏好与规则 preference',
    feedback: '纠正反馈 feedback',
  }
  const typeOrder = ['pattern', 'preference', 'feedback']
  const otherTypes = [...byType.keys()].filter((type) => !typeOrder.includes(type)).sort()
  for (const type of [...typeOrder, ...otherTypes]) {
    const list = byType.get(type)
    if (!list || list.length === 0) continue
    lines.push(`### ${typeLabels[type] ?? type}（${list.length} 条）`, '')
    for (const item of list.sort(sortItems)) {
      lines.push(`- [${item.title}](${item.dir}/${item.fileName}.md) — \`${item.category}\``)
    }
    lines.push('')
  }
  lines.push('## 按主题', '')
  const categories = [...byCat.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
  for (const [category, list] of categories) {
    const label = vocab.get(category)
    const heading = label && label !== category ? `${label}（${category}，${list.length} 条）` : `${category}（${list.length} 条）`
    lines.push(`### ${heading}`, '')
    for (const item of list.sort(sortItems)) {
      lines.push(`- [${item.title}](${item.dir}/${item.fileName}.md)`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

function changelogTopVersion() {
  if (!fs.existsSync(CHANGELOG_PATH)) return null
  const m = /^## v(\d+\.\d+\.\d+)/m.exec(fs.readFileSync(CHANGELOG_PATH, 'utf8'))
  return m ? m[1] : null
}

function bumpPatch(version) {
  const parts = version.split('.').map(Number)
  parts[2] += 1
  return parts.join('.')
}

/** 在 更新记录.md 顶部插入本次同步的更新说明。 */
function addChangelogEntry(version, aiLabel, lines) {
  const today = new Date().toISOString().slice(0, 10)
  const section = [`## v${version}（${today}）`, '', `${aiLabel} 端经验同步：`, ...lines.map((line) => `- ${line}`), ''].join('\n')
  let text = fs.existsSync(CHANGELOG_PATH) ? fs.readFileSync(CHANGELOG_PATH, 'utf8') : '# 更新记录\n\n'
  const head = /^# 更新记录\s*\n/.exec(text)
  if (head) {
    const at = head[0].length
    text = text.slice(0, at) + '\n' + section + '\n' + text.slice(at)
  } else {
    text = '# 更新记录\n\n' + section + '\n' + text
  }
  fs.writeFileSync(CHANGELOG_PATH, text)
}

/** 取 CHANGELOG 某个版本的区块（转成 GH-prv 面板能渲染的标题层级）。 */
function releaseBodyFor(version) {
  const text = fs.readFileSync(CHANGELOG_PATH, 'utf8')
  const start = text.indexOf(`## v${version}`)
  if (start < 0) return `ai-experience v${version}`
  let end = text.indexOf('\n## v', start + 4)
  if (end < 0) end = text.length
  return text.slice(start, end).trim().split('\n').slice(1).join('\n').trim().replace(/^### /gm, '#### ')
}

function readGithubToken() {
  if (TOKEN_ARG) return TOKEN_ARG
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim()
  } catch {
    return ''
  }
}

function publishRelease(version) {
  const token = readGithubToken()
  if (!token) {
    console.warn(`没有 GitHub token（--token 或 ${TOKEN_FILE}），跳过 Release v${version}`)
    return Promise.resolve()
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-experience-sync',
  }
  const base = `https://api.github.com/repos/${githubSlug()}/releases`
  const body = releaseBodyFor(version)
  const name = `ai-experience v${version}`
  return (async () => {
    try {
      const existing = await fetch(`${base}/tags/v${version}`, { headers, signal: AbortSignal.timeout(30000) })
      if (existing.ok) {
        const data = await existing.json()
        if (data.body !== body || data.name !== name) {
          await fetch(`${base}/${data.id}`, { method: 'PATCH', headers, body: JSON.stringify({ name, body }), signal: AbortSignal.timeout(30000) })
          console.log(`已更新 Release v${version} 说明`)
        } else {
          console.log(`Release v${version} 说明已是最新`)
        }
        return
      }
      const created = await fetch(base, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tag_name: `v${version}`, target_commitish: 'main', name, body }),
        signal: AbortSignal.timeout(30000),
      })
      if (!created.ok) console.warn(`创建 Release v${version} 失败：HTTP ${created.status}`)
      else console.log(`已创建 Release v${version}`)
    } catch (error) {
      console.warn(`Release v${version} 处理失败：${String(error?.message ?? error).slice(0, 160)}`)
    }
  })()
}

function titleUnits(text) {
  const value = String(text ?? '')
  return Array.from(value).filter((c) => /[\u4e00-\u9fff]/.test(c)).length + (value.match(/[A-Za-z0-9]+/g) ?? []).length
}

/** 按 格式规范.md 的新标准检查本端条目；只提示不阻断。 */
function warnStandard(desired) {
  for (const [id, info] of desired) {
    const problems = []
    if (titleUnits(info.title) > 20) problems.push(`标题超20字(${titleUnits(info.title)})`)
    if (/^## 触发信号\s*$/m.test(info.content)) problems.push('含 ## 触发信号 段')
    if (!/^## 规则\s*$/m.test(info.content)) problems.push('缺 ## 规则')
    if (!/^## 为什么\s*$/m.test(info.content)) problems.push('缺 ## 为什么')
    if (problems.length) console.warn(`[标准警告] ${id}：${problems.join('、')}`)
  }
}

async function main() {
  if (!fs.existsSync(LEARNED_DIR)) throw new Error(`找不到本地经验目录：${LEARNED_DIR}`)
  if (!fs.existsSync(path.join(REPO_DIR, '.git'))) throw new Error(`不是 git 仓库：${REPO_DIR}`)
  const vocab = loadVocab()
  alignWithRemote()
  const existing = scanRepo()
  const local = localEntries()
  const desired = new Map()
  const myDirs = new Set(['common'])

  for (const entry of local) {
    const prev = existing.get(entry.id)
    let dir = prev && prev.dir ? prev.dir : (AI === 'deepseek' && DEEPSEEK_IDS.has(entry.id) ? 'deepseek' : 'common')
    if (dir !== 'common' && dir !== AI) {
      // 归在本 AI 目录或 common；其他归属只对已知 deepseek 映射保留
      if (dir !== 'deepseek') dir = 'common'
    }
    desired.set(entry.id, buildContent(entry, prev, dir, vocab))
    myDirs.add(dir)
  }
  // 已在仓库、属于本 AI 目录的旧条目也算本端目录
  if (existing && [...existing.values()].some((info) => info.dir === AI)) myDirs.add(AI)
  // 仓库文件名统一为中文（id 仍是英文主键）；旧名与新名都映射回 id，用于更新索引链接。
  assignFileNames(existing, desired)
  warnStandard(desired)
  const nameToId = new Map()
  for (const [id, info] of existing) nameToId.set(`${info.dir}/${info.fileName}`, id)
  for (const [id, info] of desired) nameToId.set(`${info.dir}/${info.fileName}`, id)

  const state = readState()
  const managed = new Set(state ?? local.map((entry) => entry.id))
  const removedIds = new Set([...managed].filter((id) => !desired.has(id)))

  const touched = []
  let added = 0
  let updated = 0
  const removed = []

  for (const id of removedIds) {
    const prev = existing.get(id)
    if (prev && (prev.dir === 'common' || prev.dir === AI)) {
      fs.rmSync(path.join(REPO_DIR, prev.dir, `${prev.fileName}.md`), { force: true })
      removed.push(id)
      touched.push(`-${prev.dir}/${id}`)
    }
  }

  for (const [id, target] of desired) {
    const prev = existing.get(id)
    const moved = prev && (prev.dir !== target.dir || prev.fileName !== target.fileName)
    if (moved && (prev.dir === 'common' || prev.dir === AI)) {
      fs.rmSync(path.join(REPO_DIR, prev.dir, `${prev.fileName}.md`), { force: true })
    }
    const filePath = path.join(REPO_DIR, target.dir, `${target.fileName}.md`)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const oldContent = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null
    if (oldContent !== target.content) {
      fs.writeFileSync(filePath, target.content)
      if (prev) { updated++ } else { added++ }
      touched.push(`${prev ? '~' : '+'}${target.dir}/${id}`)
    } else if (moved) {
      touched.push(`~${target.dir}/${id}`)
    }
  }

  const indexPath = path.join(REPO_DIR, '经验索引.md')
  const indexBefore = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : ''
  mergeIndex(indexPath, desired, removedIds, [...myDirs], nameToId)
  if (fs.readFileSync(indexPath, 'utf8') !== indexBefore) touched.push('~经验索引.md')

  const categoriesPath = path.join(REPO_DIR, '分类索引.md')
  const categoriesBefore = fs.existsSync(categoriesPath) ? fs.readFileSync(categoriesPath, 'utf8') : ''
  const categoriesMarkdown = buildCategoriesMarkdown(scanRepo(), vocab)
  if (categoriesMarkdown !== categoriesBefore) {
    fs.writeFileSync(categoriesPath, categoriesMarkdown)
    touched.push('~分类索引.md')
  }

  const isMetaFile = (item) => item.endsWith('经验索引.md') || item.endsWith('更新记录.md') || item.endsWith('分类索引.md')

  if (!touched.some((item) => item.endsWith('更新记录.md')) && (added + updated + removed.length > 0)) {
    const next = bumpPatch(changelogTopVersion() || '1.0.0')
    const lines = touched
      .filter((item) => !isMetaFile(item))
      .map((item) => {
        const label = item[0] === '+' ? '新增' : item[0] === '~' ? '修订' : '删除'
        return `${label} \`${item.slice(1)}\``
      })
    addChangelogEntry(next, AI, lines.length ? lines : ['同步经验'])
    touched.push('~更新记录.md')
  }

  const hasChanges = added + updated + removed.length > 0 || touched.length > 0
  if (!hasChanges) {
    writeState(desired.keys())
    console.log('经验无变化，不需要同步')
    return
  }

  git(['add', '-A'])
  const changedIds = touched
    .filter((item) => !isMetaFile(item))
    .slice(0, 10)
    .map((item) => item.slice(1))
    .join(', ')
  git(['commit', '-m', `Sync experience (${AI}): +${added} ~${updated} -${removed.length}${changedIds ? ` (${changedIds.slice(0, 140)})` : ''}`])

  let pushed = false
  let lastError = null
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      git(['push', 'origin', 'main'])
      pushed = true
      break
    } catch (error) {
      lastError = error
      try {
        git(['fetch', 'origin', 'main'])
        git(['rebase', 'origin/main'])
      } catch (rebaseError) {
        try { git(['rebase', '--abort']) } catch {}
        lastError = rebaseError
        break
      }
      sleep(8000)
    }
  }
  if (!pushed) {
    console.error('push 失败（重试后）：', String(lastError?.stderr ?? lastError?.message).slice(0, 300))
    process.exit(1)
  }

  writeState(desired.keys())
  console.log(`同步完成：+${added} ~${updated} -${removed.length} 已推送`)
  if (touched.length) console.log(touched.join('\n'))
  if (removed.length) console.log('删除：' + removed.join(', '))

  const version = changelogTopVersion()
  if (version) await publishRelease(version)
}

main().catch((error) => {
  console.error(String(error?.stderr ?? error?.message ?? error).slice(0, 400))
  process.exit(1)
})
