import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import { createPluginUpdates, parseMarketIndex } from '../lib/plugin-updates.js'

const marketIndex = {
  format: 1,
  plugins: [{
    name: 'demo-plugin',
    title: { zh: '演示插件', en: 'Demo plugin' },
    description: { zh: '市场更新说明：修复若干问题', en: 'Market notes: fixed issues' },
    versions: [{ version: '1.1.0' }],
    homepage: 'https://github.com/example/demo-plugin',
  }],
}

function okJson(data) {
  return { ok: true, status: 200, async json() { return data } }
}

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prv-plugin-updates-'))
  fs.mkdirSync(path.join(dir, 'dsh-go', 'local-github'), { recursive: true })
  process.env.DSH_HOME = dir
  return dir
}

function makeHarness({ market = true, nextVersion = '1.1.0', result, home } = {}) {
  const handlers = new Map()
  const cleanups = []
  const calls = { updateBundle: [], listVersions: 0, restart: [] }
  const manager = {
    async listBundles() {
      return [
        { name: 'demo-plugin', installed: true, source: '1.0.0', update: 'registry', official: false, version: '1.0.0', meta: { title: { zh: '演示插件', en: 'Demo plugin' } } },
        { name: 'local-plugin', installed: true, source: 'link:/tmp/local', official: false, version: '1.0.0' },
        { name: '@deepseek-ai/base', installed: true, official: true, update: undefined, version: '0.3.0' },
      ]
    },
    async listVersions() {
      calls.listVersions += 1
      return {
        status: 'listed',
        installed: '1.0.0',
        registry: null,
        attempts: [],
        versions: nextVersion ? [{ version: nextVersion, bundle: true, tags: ['latest'], prerelease: false, publishedAt: '2026-12-24T00:00:00Z' }] : [],
      }
    },
    async updateBundle(name, version, options) {
      calls.updateBundle.push({ name, version, options })
      const emit = harness.emit
      emit?.('plugin-manager/update-state', { requestId: options.requestId, step: 'removing' })
      emit?.('plugin-manager/install-state', { requestId: options.requestId, phase: 'installing', attempt: { registry: null, index: 1, total: 2 } })
      emit?.('plugin-manager/install-state', { requestId: options.requestId, phase: 'applying' })
      emit?.('plugin-manager/install-log', { requestId: options.requestId, text: 'npm notice + demo-plugin@1.1.0' })
      if (nextVersion === '1.1.0') harness.setNextVersion(null)
      if (typeof result === 'function') return result(name, version, options)
      return {
        from: '1.0.0',
        to: version,
        step: 'install',
        result: { changed: true, application: 'restart-required', stage: 'install', target: name, enabled: true },
      }
    },
  }
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.startsWith('https://dl.chimneys.ai/market/index.json')) {
      if (!market) throw new Error('network down')
      return okJson(marketIndex)
    }
    if (u.startsWith('https://go.chimneys.ai/market/index.json')) throw new Error('network down')
    if (u.includes('api.github.com/repos/example/demo-plugin/releases')) {
      return okJson([{ tag_name: 'v1.1.0', body: '### 中文\n- GitHub 更新说明', draft: false, prerelease: false }])
    }
    throw new Error('unexpected url ' + u)
  }
  const ctx = {
    pluginManager: manager,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    inject(_deps, cb) { cb(ctx) },
  }
  const harness = {
    ctx,
    calls,
    emit(event, payload) { for (const fn of handlers.get(event) ?? []) fn(payload) },
    setNextVersion(v) { nextVersion = v },
  }
  const restartScheduler = { notifyPluginChange: (reason, info) => { calls.restart.push({ reason, info }); return { ok: true } } }
  const onChangeLog = []
  const controller = createPluginUpdates({
    ctx,
    restartScheduler,
    onChange: () => onChangeLog.push(controller?.data('zh-CN')),
    fetchImpl,
    homeDir: home,
    getToken: () => '',
    now: () => Date.now(),
  })
  return { harness, controller, restartScheduler, onChangeLog, calls: harness.calls }
}

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout waiting for condition'))
      setTimeout(tick, 20)
    }
    tick()
  })
}

test('parseMarketIndex maps name/title/description/versions and homepage', () => {
  const map = parseMarketIndex(marketIndex)
  const entry = map.get('demo-plugin')
  assert.equal(entry.title.zh, '演示插件')
  assert.equal(entry.latestVersion, '1.1.0')
  assert.equal(entry.homepage, 'https://github.com/example/demo-plugin')
})

test('plugin updates list installed plugin latest version and market notes first', async () => {
  const home = tempHome()
  const { controller } = makeHarness({ home })
  const result = await controller.checkForUpdates({ force: true })
  assert.equal(result.ok, true)
  assert.equal(result.updates.length, 1)
  assert.equal(controller.state.installedCount, 2)
  const zh = controller.data('zh-CN')
  assert.equal(zh.autoPluginUpdate, false)
  assert.match(zh.pluginSummaryText, /可更新 1 个/)
  assert.match(zh.pluginList[0].title, /演示插件 v1\.0\.0 → v1\.1\.0/)
  assert.equal(zh.pluginListChildren[0].type, 'text')
  assert.match(zh.pluginListChildren[0].text, /可更新 1 个/)
  assert.equal(zh.pluginListChildren[1].type, 'list')
  assert.equal(zh.pluginListChildren[3].type, 'collapsible')
  assert.match(zh.pluginListChildren[3].label, /演示插件/)
  assert.equal(zh.pluginDetailTitle.includes('插件'), true)
  assert.match(zh.pluginDetailTitle, /来自市场/)
  assert.match(zh.pluginDetailText, /市场更新说明/)
  const en = controller.data('en-US')
  assert.match(en.pluginDetailText, /Market notes/)
  assert.ok(zh.pluginPercent >= 0)
  const view = controller.viewChildren({ locale: 'zh-CN' })
  assert.ok(view.some((node) => node.type === 'progress'))
})

test('plugin update notes fall back to the plugin GitHub release when market is unavailable', async () => {
  const home = tempHome()
  const dir = path.join(home, 'profiles', 'web', 'node_modules', 'demo-plugin')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'demo-plugin',
    version: '1.0.0',
    repository: { type: 'git', url: 'git+https://github.com/example/demo-plugin.git' },
  }))
  const { controller } = makeHarness({ home, market: false })
  const result = await controller.checkForUpdates({ force: true })
  assert.equal(result.ok, true)
  assert.equal(result.updates.length, 1)
  const zh = controller.data('zh-CN')
  assert.match(zh.pluginDetailTitle, /来自GitHub/)
  assert.match(zh.pluginDetailText, /GitHub 更新说明/)
})

test('updating a plugin shows progress, triggers restart scheduling and re-checks', async () => {
  const home = tempHome()
  const { controller, calls, onChangeLog } = makeHarness({ home })
  await controller.checkForUpdates({ force: true })
  const promise = controller.updatePlugins(['demo-plugin'])
  await waitFor(() => calls.updateBundle.length === 1)
  const result = await promise
  assert.equal(result.updated, 1)
  assert.equal(calls.updateBundle[0].name, 'demo-plugin')
  assert.equal(calls.updateBundle[0].version, '1.1.0')
  assert.ok(calls.updateBundle[0].options.requestId)
  assert.ok(onChangeLog.some((data) => data.pluginPercent > 0 && data.pluginPercent < 100), 'progress should advance before finishing')
  assert.ok(onChangeLog.some((data) => /正在更新 演示插件/.test(data.pluginStatusText)))
  assert.equal(calls.restart.length, 1)
  assert.equal(calls.restart[0].reason, 'plugin-update')
  assert.deepEqual(calls.restart[0].info, { plugin: '演示插件', version: '1.1.0', previousVersion: '1.0.0' })
  assert.equal(controller.state.updates.length, 0)
  const zh = controller.data('zh-CN')
  assert.match(zh.pluginStatusText, /插件更新完成（1\/1）/)
  assert.equal(zh.pluginPercent, 100)
  assert.equal(zh.pluginDetailTitle, '暂无数据')
  assert.equal(zh.pluginListChildren.length, 1)
  assert.equal(zh.pluginListChildren[0].type, 'collapsible')
  assert.equal(zh.pluginListChildren[0].label, '暂无数据')
  assert.equal(zh.pluginActionItems.length, 1)
  assert.equal(zh.pluginActionItems[0].action, 'checkPlugins')
})

test('auto plugin update toggle persists preference and updates automatically', async () => {
  const home = tempHome()
  const { controller, calls } = makeHarness({ home })
  const actions = controller.actions()
  const res = actions.toggleAutoPlugins({}, { value: { value: true }, locale: 'zh-CN' })
  assert.ok(res.toast)
  const prefs = JSON.parse(fs.readFileSync(path.join(home, 'dsh-go', 'local-github', 'update-prefs.json'), 'utf8'))
  assert.equal(prefs.autoPluginUpdate, true)
  await waitFor(() => calls.updateBundle.length === 1)
  await waitFor(() => /插件更新完成/.test(controller.data('zh-CN').pluginStatusText))
  assert.equal(controller.data('zh-CN').autoPluginUpdate, true)
})

test('failed plugin update reports failure without scheduling restart', async () => {
  const home = tempHome()
  const { controller, calls } = makeHarness({
    home,
    result: () => ({
      from: '1.0.0',
      to: '1.1.0',
      step: 'install',
      result: {
        changed: false,
        application: 'failed',
        stage: 'install',
        target: 'demo-plugin',
        error: { code: 'operation-error', message: '安装失败原因' },
      },
    }),
  })
  await controller.checkForUpdates({ force: true })
  const result = await controller.updatePlugins(['demo-plugin'])
  assert.equal(result.ok, false)
  assert.equal(calls.restart.length, 0)
  const zh = controller.data('zh-CN')
  assert.match(zh.pluginStatusText, /插件更新失败/)
  assert.ok(zh.pluginCaption.includes('安装失败原因') || zh.pluginCaption.length > 0)
})

test('GitHub-prv self update updates files in place without uninstall and shows progress', async () => {
  const home = tempHome()
  const target = path.join(home, 'profiles', 'web', 'node_modules', 'dsh-go-gh-prv')
  fs.mkdirSync(path.join(target, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: 'dsh-go-gh-prv', version: '0.3.23' }))
  fs.writeFileSync(path.join(target, 'lib', 'index.js'), 'old')

  const tarball = Buffer.from('fake-tarball-bytes')
  const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64')
  const handlers = new Map()
  const calls = { updateBundle: 0, restart: [] }
  const manager = {
    async listBundles() {
      return [{ name: 'dsh-go-gh-prv', installed: true, source: '0.3.23', update: 'registry', official: false, version: '0.3.23', meta: { title: { zh: 'GitHub-prv', en: 'GitHub-prv' } } }]
    },
    async listVersions() {
      return {
        status: 'listed',
        installed: '0.3.23',
        registry: null,
        attempts: [],
        versions: [{ version: '0.3.24', bundle: true, tags: ['latest'], prerelease: false }],
      }
    },
    async updateBundle() { calls.updateBundle += 1; throw new Error('self update must not uninstall') },
  }
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.startsWith('https://dl.chimneys.ai/market/index.json')) return okJson({ format: 1, plugins: [] })
    if (u.startsWith('https://go.chimneys.ai/market/index.json')) return okJson({ format: 1, plugins: [] })
    if (/dsh-go-gh-prv$/.test(u) || u.endsWith('dsh-go-gh-prv')) {
      return okJson({
        name: 'dsh-go-gh-prv',
        versions: { '0.3.24': { dist: { tarball: 'https://registry.example/dsh-go-gh-prv-0.3.24.tgz', integrity } } },
      })
    }
    if (u === 'https://registry.example/dsh-go-gh-prv-0.3.24.tgz') {
      return new Response(tarball, { status: 200, headers: { 'content-length': String(tarball.length) } })
    }
    throw new Error('unexpected url ' + u)
  }
  const extractTarball = async (_tgz, destDir) => {
    const pkgDir = path.join(destDir, 'package')
    fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-go-gh-prv', version: '0.3.24' }))
    fs.writeFileSync(path.join(pkgDir, 'lib', 'index.js'), 'new')
    fs.writeFileSync(path.join(pkgDir, 'lib', 'added.js'), 'added-file')
  }
  const ctx = {
    pluginManager: manager,
    on(e, f) { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(f) },
    effect(fn) { return fn() },
    inject(_d, cb) { cb(ctx) },
  }
  const restartScheduler = { notifyPluginChange: (reason, info) => { calls.restart.push({ reason, info }); return { ok: true } } }
  const onChangeLog = []
  const controller = createPluginUpdates({
    ctx,
    restartScheduler,
    onChange: () => onChangeLog.push(controller.data('zh-CN')),
    fetchImpl,
    extractTarball,
    homeDir: home,
    getToken: () => '',
  })
  const check = await controller.checkForUpdates({ force: true })
  assert.equal(check.updates.length, 1)
  assert.equal(check.updates[0].name, 'dsh-go-gh-prv')
  const result = await controller.updatePlugins(['dsh-go-gh-prv'])
  assert.equal(result.updated, 1)
  assert.equal(calls.updateBundle, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')).version, '0.3.24')
  assert.equal(fs.readFileSync(path.join(target, 'lib', 'index.js'), 'utf8'), 'new')
  assert.equal(fs.readFileSync(path.join(target, 'lib', 'added.js'), 'utf8'), 'added-file')
  assert.ok(onChangeLog.some((data) => data.pluginPercent > 5 && data.pluginPercent < 100))
  assert.equal(calls.restart.length, 1)
  assert.equal(calls.restart[0].reason, 'plugin-update')
  assert.deepEqual(calls.restart[0].info, { plugin: 'GitHub-prv', version: '0.3.24', previousVersion: '0.3.23' })
  const finalData = controller.data('zh-CN')
  assert.match(finalData.pluginStatusText, /插件更新完成（1\/1）/)
  assert.equal(finalData.pluginListChildren[0].type, 'collapsible')
  assert.equal(finalData.pluginListChildren[0].label, '暂无数据')
  assert.equal(finalData.pluginActionItems.length, 1)
  assert.equal(finalData.pluginActionItems[0].action, 'checkPlugins')
})

test('update panel exposes plugin update section and data bindings', async () => {
  const home = tempHome()
  const dir = path.join(home, 'profiles', 'web', 'node_modules', 'demo-plugin')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'demo-plugin',
    version: '1.0.0',
    repository: { type: 'git', url: 'git+https://github.com/example/demo-plugin.git' },
  }))
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const u = String(input)
    if (u.startsWith('https://dl.chimneys.ai/market/index.json')) return okJson(marketIndex)
    if (u.startsWith('https://go.chimneys.ai/market/index.json')) throw new Error('no network')
    if (u.includes('/releases')) return okJson([])
    throw new Error('unexpected ' + u)
  }
  try {
    const { registerUpdate } = await import(`../lib/update.js?plugin-updates=${Date.now()}`)
    let panelDef
    const cleanup = []
    const handlers = new Map()
    const emitted = []
    const manager = {
      async listBundles() {
        return [{ name: 'demo-plugin', installed: true, source: '1.0.0', update: 'registry', official: false, version: '1.0.0' }]
      },
      async listVersions() {
        return { status: 'listed', installed: '1.0.0', registry: null, attempts: [], versions: [{ version: '1.1.0', bundle: true, tags: ['latest'], prerelease: false }] }
      },
      async updateBundle() { throw new Error('not used') },
    }
    const ctx = {
      pluginManager: manager,
      effect(fn) { const d = fn(); if (typeof d === 'function') cleanup.push(d); return d },
      inject(_deps, cb) { cb(ctx) },
      on(event, fn) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(fn) },
      dshGo: {
        panel(_id, def) { panelDef = def },
        strip() {},
      },
    }
    registerUpdate(ctx)
    const dispose = panelDef.data({}, (payload) => emitted.push(payload), { locale: 'zh-CN' })
    await waitFor(() => emitted.some((p) => p.pluginList?.length === 1), 3000)
    const last = emitted.at(-1)
    assert.match(last.pluginList[0].title, /演示插件 v1\.0\.0 → v1\.1\.0/)
    assert.match(last.pluginDetailText, /市场更新说明/)
    assert.match(last.pluginSelectHint, /点插件条目选中/)
    panelDef.actions.selectPlugin({}, { value: { name: 'demo-plugin' }, locale: 'zh-CN' })
    await waitFor(() => emitted.at(-1).pluginList[0].trailing === '已选中', 2000)
    assert.equal(emitted.at(-1).pluginList[0].tone, 'info')
    assert.equal(typeof panelDef.actions.checkPlugins, 'function')
    assert.equal(typeof panelDef.actions.updateSelectedPlugin, 'function')
    assert.equal(typeof panelDef.actions.updateAllPlugins, 'function')
    assert.equal(typeof panelDef.actions.toggleAutoPlugins, 'function')
    const view = panelDef.view({}, { locale: 'zh-CN' })
    const toggles = view.children.filter((node) => node.type === 'toggle').map((node) => node.bind)
    assert.deepEqual(toggles.slice(0, 3), ['data.autoUpdate', 'data.autoPluginUpdate', 'data.autoRestart'])
    assert.ok(view.children.some((node) => node.type === 'stack' && node.children?.$ === 'data.pluginListChildren'))
    assert.ok(view.children.some((node) => node.type === 'progress' && node.value?.$ === 'data.pluginPercent'))
    dispose?.()
    for (const fn of cleanup) fn()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('createPluginUpdates tolerates Cordis direct service access throwing before inject', async () => {
  const home = tempHome()
  const manager = {
    async listBundles() { return [] },
    async listVersions() { return { status: 'listed', installed: '1.0.0', versions: [] } },
  }
  const injectedCtx = { pluginManager: manager, on() {}, effect() {}, inject() {} }
  const ctx = {
    get() { return undefined },
    get pluginManager() { throw new Error('cannot get property "pluginManager" without inject') },
    on() {},
    effect(fn) { const d = fn(); return d },
    inject(deps, cb) { cb(injectedCtx) },
  }
  const controller = createPluginUpdates({ ctx, fetchImpl: async () => { throw new Error('no net') }, homeDir: home, getToken: () => '' })
  assert.equal(controller.state.supported, true)
  assert.equal(controller.state.manager, manager)
})
