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
          { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
          { label: t('令牌页面', 'Token page'), action: 'openTokenPage', icon: 'external' },
        ],
      },
      { type: 'callout', text: data('statusText'), tone: data('statusTone') },
      {
        type: 'row',
        children: [
          { type: 'metric', label: t('账号', 'Account'), value: data('accountText') },
          { type: 'metric', label: t('私有仓库', 'Private'), value: data('privateCount'), tone: 'info' },
          { type: 'metric', label: t('公开仓库', 'Public'), value: data('publicCount') },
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
      { type: 'list', items: data('repoList') },
      { type: 'text', text: data('detailTitle'), tone: 'muted' },
      { type: 'text', text: data('detailInfo'), tone: 'muted' },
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
