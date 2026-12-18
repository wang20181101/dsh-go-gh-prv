import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const data = Buffer.alloc(300 * 1024)
for (let i = 0; i < data.length; i++) data[i] = (i * 11) % 251
const sha256 = createHash('sha256').update(data).digest('hex')

async function startServer(manifestUrlPort) {
  const server = http.createServer((req, res) => {
    if (req.url === '/update.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        version: '9.9.9+1',
        tag: 'v9.9.9',
        assets: { arm64: { name: 'dsh-go-9.9.9-arm64.apk', size: data.length, sha256, url: `http://127.0.0.1:${server.address().port}/file.apk` } },
      }))
      return
    }
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
    if (!range) { res.writeHead(200); res.end(data); return }
    const start = Number(range[1])
    const end = range[2] === '' ? data.length - 1 : Math.min(Number(range[2]), data.length - 1)
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${data.length}` })
    res.end(data.subarray(start, end + 1))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) }
}

async function enableAuto(home) {
  await mkdir(path.join(home, 'dsh-go', 'local-github'), { recursive: true })
  await writeFile(path.join(home, 'dsh-go', 'local-github', 'update-prefs.json'), JSON.stringify({ autoUpdate: true }))
}

function waitFor(predicate, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout waiting for condition'))
      setTimeout(tick, 100)
    }
    tick()
  })
}

test('plugin auto-downloads a newer release and reports done without installing', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'booster-home-'))
  const destDir = await mkdtemp(path.join(tmpdir(), 'booster-dest-'))
  await mkdir(path.join(home, 'dsh-app'), { recursive: true })
  await writeFile(path.join(home, 'dsh-app', 'diagnostics.md'), '- App：1.0.0+1 · 1.0.0 · 1\n')
  await enableAuto(home)
  const server = await startServer(0)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = String(input)
    if (url.startsWith('https://dl.chimneys.ai/update.json')) return originalFetch(`http://127.0.0.1:${server.port}/update.json`, { ...init, signal: undefined })
    return originalFetch(input, init)
  }
  process.env.DSH_HOME = home
  process.env.DSH_UPDATE_BOOSTER_DIR = destDir
  try {
    const { registerUpdate } = await import(`../lib/update.js?case=${Date.now()}`)
    let panelDef
    let stripFn
    const cleanup = []
    const events = { panels: [], strips: [] }
    const ctx = {
      effect(fn) { const d = fn(); if (typeof d === 'function') cleanup.push(d); return d },
      inject(_deps, cb) { cb(ctx) },
      dshGo: {
        panel(_id, def) { panelDef = def },
        strip(_id, fn) { stripFn = fn },
      },
    }
    registerUpdate(ctx)
    assert.ok(panelDef)
    assert.ok(stripFn)
    /** Persistent subscribers: panel data registers an emit callback. */
    const panelDispose = panelDef.data({}, (payload) => events.panels.push(payload), { locale: 'zh-CN' })
    const stripDispose = stripFn({}, (payload) => events.strips.push(payload), { locale: 'zh-CN' })
    await waitFor(() => events.panels.some((p) => p.statusText === '更新包已下好'), 20000)
    assert.equal(events.panels.at(-1).percent, 100)
    assert.match(events.panels.at(-1).hint, /Download\/DSH-Go/)
    assert.ok(events.strips.some((s) => s.text === '更新已下好·点我'))
    const file = path.join(destDir, 'dsh-go-9.9.9-arm64.apk')
    assert.equal((await stat(file)).size, data.length)
    assert.equal(createHash('sha256').update(await readFile(file)).digest('hex'), sha256)
    // The plugin never invokes an installer: the file simply stays in the destination.
    panelDispose?.()
    stripDispose?.()
    for (const fn of cleanup) fn()
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.DSH_HOME
    delete process.env.DSH_UPDATE_BOOSTER_DIR
    delete process.env.DSH_UPDATE_BOOSTER_NOTICE_MS
    await server.close()
    await rm(home, { recursive: true, force: true })
    await rm(destDir, { recursive: true, force: true })
  }
})

test('plugin stays idle when the installed app is already the manifest version', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'booster-home-'))
  const destDir = await mkdtemp(path.join(tmpdir(), 'booster-dest-'))
  await mkdir(path.join(home, 'dsh-app'), { recursive: true })
  await writeFile(path.join(home, 'dsh-app', 'diagnostics.md'), '- App：9.9.9+1 · 9.9.9 · 1\n')
  await enableAuto(home)
  const server = await startServer(0)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = String(input)
    if (url.startsWith('https://dl.chimneys.ai/update.json')) return originalFetch(`http://127.0.0.1:${server.port}/update.json`, { ...init, signal: undefined })
    return originalFetch(input, init)
  }
  process.env.DSH_HOME = home
  process.env.DSH_UPDATE_BOOSTER_DIR = destDir
  process.env.DSH_UPDATE_BOOSTER_NOTICE_MS = '600'
  try {
    const { registerUpdate } = await import(`../lib/update.js?case=${Date.now()}-current`)
    let stripFn
    const cleanup = []
    const events = []
    const ctx = {
      effect(fn) { const d = fn(); if (typeof d === 'function') cleanup.push(d); return d },
      inject(_deps, cb) { cb(ctx) },
      dshGo: { panel() {}, strip(_id, fn) { stripFn = fn } },
    }
    registerUpdate(ctx)
    stripFn({}, (payload) => events.push(payload), { locale: 'zh-CN' })
    await waitFor(() => events.some((e) => e?.text === '已是最新版'), 10000)
    const currentIndex = events.map((e) => e?.text).lastIndexOf('已是最新版')
    await waitFor(() => events.some((e, index) => index > currentIndex && e?.text === ''), 5000)
    assert.equal(events.at(-1).text, '')
    const files = await import('node:fs/promises').then((m) => m.readdir(destDir))
    assert.deepEqual(files, [])
    for (const fn of cleanup) fn()
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.DSH_HOME
    delete process.env.DSH_UPDATE_BOOSTER_DIR
    await server.close()
    await rm(home, { recursive: true, force: true })
    await rm(destDir, { recursive: true, force: true })
  }
})

test('plugin waits silently without network and retries after GitHub becomes reachable', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'booster-home-'))
  const destDir = await mkdtemp(path.join(tmpdir(), 'booster-dest-'))
  await mkdir(path.join(home, 'dsh-app'), { recursive: true })
  await writeFile(path.join(home, 'dsh-app', 'diagnostics.md'), '- App：1.0.0+1 · 1.0.0 · 1\n')
  await enableAuto(home)
  const server = await startServer(0)
  const originalFetch = globalThis.fetch
  let online = false
  globalThis.fetch = (input, init) => {
    const url = String(input)
    if (url.includes('/update.json') || url.includes('/releases/latest/download/update.json')) {
      if (!online) {
        return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))
      }
      return originalFetch(`http://127.0.0.1:${server.port}/update.json`, { ...init, signal: undefined })
    }
    return originalFetch(input, init)
  }
  process.env.DSH_HOME = home
  process.env.DSH_UPDATE_BOOSTER_DIR = destDir
  process.env.DSH_UPDATE_BOOSTER_RETRY_MS = '150'
  process.env.DSH_UPDATE_BOOSTER_RETRY_MAX_MS = '300'
  try {
    const { registerUpdate } = await import(`../lib/update.js?case=${Date.now()}-offline`)
    let panelDef
    let stripFn
    const cleanup = []
    const events = { panels: [], strips: [] }
    const ctx = {
      effect(fn) { const d = fn(); if (typeof d === 'function') cleanup.push(d); return d },
      inject(_deps, cb) { cb(ctx) },
      dshGo: {
        panel(_id, def) { panelDef = def },
        strip(_id, fn) { stripFn = fn },
      },
    }
    registerUpdate(ctx)
    const panelDispose = panelDef.data({}, (payload) => events.panels.push(payload), { locale: 'zh-CN' })
    const stripDispose = stripFn({}, (payload) => events.strips.push(payload), { locale: 'zh-CN' })

    await waitFor(() => events.panels.some((p) => p.statusText === '等待网络连接'), 10000)
    assert.equal(events.strips.some((s) => /失败/.test(s.text || '')), false)
    assert.equal(events.strips.every((s) => s.text === ''), true)
    assert.match(events.panels.at(-1).hint, /连不上 GitHub/)

    online = true
    await waitFor(() => events.panels.some((p) => p.statusText === '更新包已下好'), 15000)
    assert.ok(events.strips.some((s) => s.text === '更新已下好·点我'))
    assert.equal(events.strips.some((s) => /失败/.test(s.text || '')), false)
    const file = path.join(destDir, 'dsh-go-9.9.9-arm64.apk')
    assert.equal((await stat(file)).size, data.length)

    panelDispose?.()
    stripDispose?.()
    for (const fn of cleanup) fn()
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.DSH_HOME
    delete process.env.DSH_UPDATE_BOOSTER_DIR
    delete process.env.DSH_UPDATE_BOOSTER_RETRY_MS
    delete process.env.DSH_UPDATE_BOOSTER_RETRY_MAX_MS
    await server.close()
    await rm(home, { recursive: true, force: true })
    await rm(destDir, { recursive: true, force: true })
  }
})


test('auto update defaults to off; turning the switch on starts checking and downloading', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'booster-home-'))
  const destDir = await mkdtemp(path.join(tmpdir(), 'booster-dest-'))
  await mkdir(path.join(home, 'dsh-app'), { recursive: true })
  await writeFile(path.join(home, 'dsh-app', 'diagnostics.md'), '- App：1.0.0+1 · 1.0.0 · 1\n')
  const server = await startServer(0)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = String(input)
    if (url.startsWith('https://dl.chimneys.ai/update.json')) return originalFetch(`http://127.0.0.1:${server.port}/update.json`, { ...init, signal: undefined })
    return originalFetch(input, init)
  }
  process.env.DSH_HOME = home
  process.env.DSH_UPDATE_BOOSTER_DIR = destDir
  try {
    const { registerUpdate } = await import(`../lib/update.js?case=${Date.now()}-default-off`)
    let panelDef
    let stripFn
    const cleanup = []
    const events = { panels: [], strips: [] }
    const ctx = {
      effect(fn) { const d = fn(); if (typeof d === 'function') cleanup.push(d); return d },
      inject(_deps, cb) { cb(ctx) },
      dshGo: {
        panel(_id, def) { panelDef = def },
        strip(_id, fn) { stripFn = fn },
      },
    }
    registerUpdate(ctx)
    const panelDispose = panelDef.data({}, (payload) => events.panels.push(payload), { locale: 'zh-CN' })
    const stripDispose = stripFn({}, (payload) => events.strips.push(payload), { locale: 'zh-CN' })
    assert.equal(events.panels.at(-1).autoUpdate, false)
    assert.match(events.panels.at(-1).hint, /自动更新已关闭/)
    await new Promise((r) => setTimeout(r, 2500))
    assert.equal(events.panels.some((p) => p.statusText === '更新包已下好' || p.statusText === '正在下载'), false)
    assert.deepEqual(await import('node:fs/promises').then((m) => m.readdir(destDir)), [])

    const result = panelDef.actions.toggleAuto({}, { value: { value: true }, locale: 'zh-CN' })
    assert.ok(result)
    assert.equal(JSON.parse(await readFile(path.join(home, 'dsh-go', 'local-github', 'update-prefs.json'), 'utf8')).autoUpdate, true)
    await waitFor(() => events.panels.some((p) => p.statusText === '更新包已下好'), 20000)
    assert.equal((await stat(path.join(destDir, 'dsh-go-9.9.9-arm64.apk'))).size, data.length)

    const view = panelDef.view({}, { locale: 'zh-CN' })
    assert.equal(view.v, 2)
    assert.ok(JSON.stringify(view).includes('"type":"toggle"'))
    panelDispose?.()
    stripDispose?.()
    for (const fn of cleanup) fn()
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.DSH_HOME
    delete process.env.DSH_UPDATE_BOOSTER_DIR
    await server.close()
    await rm(home, { recursive: true, force: true })
    await rm(destDir, { recursive: true, force: true })
  }
})
