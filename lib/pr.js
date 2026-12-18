// Pull request change summaries for the repository detail page.
// Turns GitHub's per-file change data into a short Chinese (or English)
// description of what a pull request actually changes.

const MAX_SUMMARY_CHARS = 200

const CATEGORIES = [
  {
    id: 'test',
    zh: '测试',
    en: 'tests',
    match: (file) => /(^|\/)(test|tests|__tests__)(\/|$)/i.test(file) || /\.(test|spec)\.[^/]+$/i.test(file),
  },
  {
    id: 'workflow',
    zh: '工作流',
    en: 'workflows',
    match: (file) => /^\.github\/workflows\//i.test(file),
  },
  {
    id: 'docs',
    zh: '文档',
    en: 'docs',
    match: (file) => /(^|\/)(readme|changelog|license|notice)[^/]*$/i.test(file) || /\.mdx?$/i.test(file) || /^docs\//i.test(file),
  },
  {
    id: 'locale',
    zh: '多语言',
    en: 'locales',
    match: (file) => /(^|\/)locale\//i.test(file),
  },
  {
    id: 'asset',
    zh: '资源',
    en: 'assets',
    match: (file) => /\.(svg|png|jpe?g|webp|gif|ico|woff2?|ttf)$/i.test(file),
  },
  {
    id: 'config',
    zh: '配置',
    en: 'config',
    match: (file) => /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|cordis\.patch\.yml)$/i.test(file) || /\.(json|ya?ml|toml|ini)$/i.test(file),
  },
  {
    id: 'code',
    zh: '代码',
    en: 'code',
    match: () => true,
  },
]

function isEnglish(locale) {
  return String(locale ?? '').toLowerCase().startsWith('en')
}

function cut(text, max) {
  const chars = Array.from(String(text ?? ''))
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('')
}

/** The category shown in a change summary for one file path. */
export function classifyPullFile(filename) {
  const file = String(filename ?? '')
  return CATEGORIES.find((category) => category.match(file)) ?? CATEGORIES[CATEGORIES.length - 1]
}

function statusWord(status, zh) {
  switch (String(status ?? '').toLowerCase()) {
    case 'added': return zh ? '新增' : 'added'
    case 'removed': return zh ? '删除' : 'removed'
    case 'renamed': return zh ? '重命名为' : 'renamed to'
    case 'copied': return zh ? '复制' : 'copied'
    case 'changed': return zh ? '更新' : 'changed'
    default: return zh ? '修改' : 'modified'
  }
}

/** Chinese/English line delta like "+42/-8". */
export function formatFileDelta(file) {
  const add = Number.isFinite(Number(file?.additions)) ? Math.max(0, Number(file.additions)) : 0
  const del = Number.isFinite(Number(file?.deletions)) ? Math.max(0, Number(file.deletions)) : 0
  if (add === 0 && del === 0) return ''
  const parts = []
  if (add > 0) parts.push(`+${add}`)
  if (del > 0) parts.push(`-${del}`)
  return parts.join('/')
}

/** Status label for a pull request (open / draft / merged / closed). */
export function formatPullStatus(pull, locale = 'zh-CN') {
  const zh = !isEnglish(locale)
  if (pull?.merged) return zh ? '已合并' : 'merged'
  if (String(pull?.state) === 'open') return pull?.draft ? (zh ? '草稿' : 'draft') : (zh ? '开放' : 'open')
  return zh ? '已关闭' : 'closed'
}

/**
 * Describe what one pull request changes, based on its changed files.
 * @param {{ title?: string, body?: string, files?: Array<{ filename: string, status?: string, additions?: number, deletions?: number, previousFilename?: string }> }} pull
 * @param {string} locale
 */
export function summarizePullRequest(pull, locale = 'zh-CN') {
  const zh = !isEnglish(locale)
  const files = Array.isArray(pull?.files) ? pull.files.filter((file) => file && typeof file.filename === 'string') : []
  if (files.length === 0) {
    const body = String(pull?.body ?? '').split('\n').map((line) => line.trim()).find(Boolean) || ''
    const fallback = body || String(pull?.title ?? '').trim()
    if (!fallback) return zh ? '暂未读取到文件变更' : 'No file changes available yet'
    return cut(zh ? `变更说明：${fallback}` : `Change note: ${fallback}`, MAX_SUMMARY_CHARS)
  }

  const categoryCounts = new Map()
  let totalAdd = 0
  let totalDel = 0
  for (const file of files) {
    const category = classifyPullFile(file.filename)
    categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1)
    totalAdd += Math.max(0, Number(file.additions) || 0)
    totalDel += Math.max(0, Number(file.deletions) || 0)
  }
  const categoryText = CATEGORIES
    .filter((category) => categoryCounts.has(category))
    .map((category) => `${zh ? category.zh : category.en} ${categoryCounts.get(category)}`)
    .join(zh ? '、' : ', ')
  const deltaParts = []
  if (totalAdd > 0) deltaParts.push(`+${totalAdd}`)
  if (totalDel > 0) deltaParts.push(`-${totalDel}`)
  const delta = deltaParts.length ? `，${deltaParts.join('/')} 行` : ''
  const header = zh
    ? `共 ${files.length} 个文件（${categoryText}）${delta}`
    : `${files.length} file${files.length > 1 ? 's' : ''} (${categoryText})${deltaParts.length ? `, +${totalAdd}/-${totalDel} lines` : ''}`

  const details = files.slice(0, 3).map((file) => {
    const verb = statusWord(file.status, zh)
    const name = file.status === 'renamed' && file.previousFilename
      ? `${file.previousFilename} → ${file.filename}`
      : file.filename
    const fileDelta = formatFileDelta(file)
    return zh
      ? `${verb} ${cut(name, 40)}${fileDelta ? `（${fileDelta}）` : ''}`
      : `${verb} ${cut(name, 40)}${fileDelta ? ` (${fileDelta})` : ''}`
  })
  const more = files.length > 3 ? (zh ? ` 等 ${files.length} 个文件` : ` and ${files.length - 3} more`) : ''
  return cut(`${header}：${details.join(zh ? '、' : ', ')}${more}`, MAX_SUMMARY_CHARS)
}
