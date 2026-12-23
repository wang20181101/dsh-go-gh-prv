function data(path) {
  return { $: `data.${path}` }
}

export function buildView(locale) {
  const en = String(locale ?? '').startsWith('en')
  const t = (zh, english) => (en ? english : zh)
  return {
    v: 2,
    type: 'stack',
    title: 'GitHub-prv',
    children: [
      {
        type: 'actions',
        items: [
          { label: t('DSH Go更新提速', 'DSH Go update'), action: 'openUpdate', icon: 'download' },
          { label: t('引擎重启', 'Restart engine'), action: 'restartEngine', icon: 'restart' },
          { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
          { label: t('令牌页面', 'Token page'), action: 'openTokenPage', icon: 'external' },
        ],
      },
      { type: 'callout', text: data('statusText'), tone: data('statusTone') },
      {
        type: 'text',
        text: data('statsLine'),
        style: { align: 'start' },
      },
      {
        type: 'actions',
        items: [
          { label: t('AI 经验迁移', 'AI experience'), action: 'openExperience', icon: 'book' },
        ],
      },
      {
        type: 'collapsible',
        label: t('登录 / 切换账号', 'Sign in / switch account'),
        children: [
          { type: 'text', text: data('loginHint'), tone: 'muted' },
          {
            type: 'form',
            submit: 'saveToken',
            submitLabel: t('保存令牌登录', 'Save token'),
            children: [
              {
                type: 'textField',
                label: t('GitHub 令牌', 'GitHub token'),
                bind: 'data.form.token',
                required: true,
                maxLength: 500,
                placeholder: 'ghp_... 或 github_pat_...',
              },
            ],
          },
          {
            type: 'actions',
            items: [
              { label: t('退出登录', 'Sign out'), action: 'logout', icon: 'delete' },
            ],
          },
        ],
      },
      { type: 'text', text: data('repoHint'), tone: 'muted' },
      {
        type: 'textField',
        label: t('搜索仓库', 'Search repositories'),
        bind: 'data.form.search',
        onChange: 'search',
        maxLength: 200,
        placeholder: t('输入仓库名或说明筛选', 'Filter by name or description'),
      },
      {
        type: 'row',
        children: [
          {
            type: 'stack',
            children: [
              { type: 'text', text: t('可见性', 'Visibility'), tone: 'muted' },
              {
                type: 'options',
                id: 'visibilityFilter',
                selected: data('visibilityFilter'),
                options: [
                  { label: t('全部', 'All'), value: 'all' },
                  { label: t('公开', 'Public'), value: 'public' },
                  { label: t('私有', 'Private'), value: 'private' },
                ],
              },
            ],
          },
          {
            type: 'stack',
            children: [
              { type: 'text', text: t('最近更新', 'Recently updated'), tone: 'muted' },
              {
                type: 'options',
                id: 'sinceFilter',
                selected: data('sinceFilter'),
                options: [
                  { label: t('不限时间', 'Anytime'), value: 'all' },
                  { label: t('最近 7 天', 'Last 7 days'), value: '7' },
                  { label: t('最近 30 天', 'Last 30 days'), value: '30' },
                  { label: t('最近 90 天', 'Last 90 days'), value: '90' },
                ],
              },
            ],
          },
        ],
      },
      { type: 'list', items: data('repoList') },
      { type: 'text', text: data('pageText'), tone: 'muted' },
      {
        type: 'actions',
        items: [
          { label: t('上一页', 'Previous'), action: 'prevPage' },
          { label: t('下一页', 'Next'), action: 'nextPage' },
        ],
      },
    ],
  }
}

export function buildRepoView(locale) {
  const en = String(locale ?? '').startsWith('en')
  const t = (zh, english) => (en ? english : zh)
  return {
    v: 2,
    type: 'stack',
    title: data('repoTitle'),
    children: [
      {
        type: 'actions',
        items: [
          { label: t('返回列表', 'Back to list'), action: 'backToList', icon: 'list' },
          { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
        ],
      },
      { type: 'callout', text: data('detailInfo'), tone: 'info' },
      {
        type: 'collapsible',
        label: t('最新版本更新内容', 'Latest release notes'),
        children: [
          { type: 'list', items: data('releaseRows') },
        ],
      },
      { type: 'text', text: data('detailTitle'), tone: 'muted' },
      { type: 'text', text: data('prTitle'), tone: 'muted' },
      { type: 'list', items: data('prList') },
      { type: 'text', text: data('contributorTitle'), tone: 'muted' },
      { type: 'list', items: data('contributorList') },
      { type: 'list', items: data('branchList') },
      { type: 'text', text: data('pathText'), tone: 'muted' },
      { type: 'list', items: data('fileList') },
      {
        type: 'actions',
        items: [
          { label: t('下当前文件夹', 'Folder'), action: 'downloadFolder', icon: 'downloads' },
          { label: t('下完整包', 'Package'), action: 'downloadFull', icon: 'download' },
          { label: t('取消下载', 'Cancel'), action: 'cancelJob', icon: 'stop' },
        ],
      },
      {
        type: 'progress',
        value: data('jobPercent'),
        max: 100,
        label: data('jobLabel'),
        caption: data('jobText'),
      },
      {
        type: 'collapsible',
        label: t('保存位置', 'Save location'),
        children: [
          {
            type: 'form',
            submit: 'saveDir',
            submitLabel: t('保存目录', 'Save folder'),
            children: [
              {
                type: 'textField',
                label: t('获取到目录', 'Download folder'),
                bind: 'data.form.baseDir',
                required: true,
                maxLength: 300,
                placeholder: '/root/workspace',
              },
            ],
          },
          { type: 'text', text: data('baseDirHint'), tone: 'muted' },
        ],
      },
    ],
  }
}

export function buildFallbackView(locale) {
  const en = String(locale ?? '').startsWith('en')
  const t = (zh, english) => (en ? english : zh)
  return {
    type: 'stack',
    title: 'GitHub-prv',
    children: [
      { type: 'callout', text: data('statusText'), tone: data('statusTone') },
      {
        type: 'text',
        text: t('当前 App 版本较旧，无法在这里登录；请更新 App 后再配置 GitHub。', 'This App version is too old to sign in here. Update the App to configure GitHub.'),
      },
      { type: 'text', text: data('repoHint'), tone: 'muted' },
      { type: 'list', items: data('repoList') },
    ],
  }
}

export function buildRepoFallbackView(locale) {
  const en = String(locale ?? '').startsWith('en')
  const t = (zh, english) => (en ? english : zh)
  return {
    type: 'stack',
    title: t('仓库', 'Repository'),
    children: [
      { type: 'actions', items: [{ label: t('返回列表', 'Back to list'), action: 'backToList', icon: 'list' }] },
      { type: 'text', text: data('detailTitle'), tone: 'muted' },
      { type: 'text', text: data('detailInfo'), tone: 'muted' },
      { type: 'text', text: t('最新版本更新内容', 'Latest release notes'), tone: 'muted' },
      { type: 'list', items: data('releaseRows') },
      { type: 'text', text: data('prTitle'), tone: 'muted' },
      { type: 'list', items: data('prList') },
      { type: 'text', text: data('contributorTitle'), tone: 'muted' },
      { type: 'list', items: data('contributorList') },
      { type: 'list', items: data('branchList') },
      { type: 'text', text: data('pathText'), tone: 'muted' },
      { type: 'list', items: data('fileList') },
    ],
  }
}

export function buildExperienceView(locale) {
  const en = String(locale ?? '').startsWith('en')
  const t = (zh, english) => (en ? english : zh)
  return {
    v: 2,
    type: 'stack',
    title: t('AI 经验迁移', 'AI experience'),
    children: [
      {
        type: 'actions',
        items: [
          { label: t('返回 GitHub-prv', 'Back to GitHub-prv'), action: 'backToList', icon: 'list' },
        ],
      },
      { type: 'callout', text: data('experienceStatus'), tone: data('experienceTone') },
      { type: 'text', text: data('experienceHint'), tone: 'muted' },
      {
        type: 'collapsible',
        label: t('迁移思路（可复用）', 'Migration playbook (reusable)'),
        children: [
          { type: 'text', text: data('experiencePlaybook') },
        ],
      },
      { type: 'text', text: t('可见性（新建时选择）', 'Visibility (choose before creating)'), tone: 'muted' },
      {
        type: 'options',
        id: 'experienceVisibility',
        selected: data('experienceVisibility'),
        options: [
          { label: t('私人（仅自己可见）', 'Private (only you)'), value: 'private' },
          { label: t('公开（所有人可见）', 'Public (anyone)'), value: 'public' },
        ],
      },
      {
        type: 'form',
        submit: 'createExperience',
        submitLabel: t('创建 AI 经验库', 'Create experience library'),
        children: [
          {
            type: 'textField',
            label: t('经验库名称（GitHub 仓库名）', 'Experience library name (GitHub repo)'),
            bind: 'data.form.experienceName',
            maxLength: 100,
            placeholder: 'ai-experience',
          },
        ],
      },
      { type: 'list', items: data('experienceResultList') },
    ],
  }
}

export function buildExperienceFallbackView(locale) {
  const en = String(locale ?? '').startsWith('en')
  const t = (zh, english) => (en ? english : zh)
  return {
    type: 'stack',
    title: t('AI 经验迁移', 'AI experience'),
    children: [
      { type: 'actions', items: [{ label: t('返回 GitHub-prv', 'Back to GitHub-prv'), action: 'backToList', icon: 'list' }] },
      { type: 'callout', text: data('experienceStatus'), tone: data('experienceTone') },
      { type: 'text', text: data('experienceHint'), tone: 'muted' },
      { type: 'list', items: data('experienceResultList') },
    ],
  }
}
