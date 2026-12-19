import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  extractReleaseNotes,
  isConnectionError,
  notesToChildren,
  parseLatestArm64,
  parseLatestWindows,
  fetchLatestWindowsManifest,
  downloadFile,
} from '../lib/update-download.js'

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** Minimal Range-capable server for tests. */
async function startServer(buffer, { failFirst = false } = {}) {
  let failed = false
  const ranges = []
  const server = http.createServer((req, res) => {
    const range = req.headers.range
    if (!range) {
      res.writeHead(200, { 'content-length': buffer.length })
      res.end(buffer)
      return
    }
    const m = /bytes=(\d+)-(\d*)/.exec(range)
    const start = Number(m[1])
    const end = m[2] === '' ? buffer.length - 1 : Math.min(Number(m[2]), buffer.length - 1)
    ranges.push(`${start}-${end}`)
    if (failFirst && !failed) {
      failed = true
      res.writeHead(500)
      res.end('boom')
      return
    }
    res.writeHead(206, {
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${buffer.length}`,
    })
    res.end(buffer.subarray(start, end + 1))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/file.bin`,
    ranges,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('parseLatestArm64 reads the arm64 asset from update.json', () => {
  const manifest = {
    version: '2.1.0+12171406',
    tag: 'v2.1.0',
    assets: {
      arm64: {
        name: 'dsh-go-2.1.0-arm64.apk',
        size: 288475392,
        sha256: 'a816d46644b0e74d277bdbce231cefa1689823457e235e1db50b34e2c54bb188',
        url: 'https://dl.chimneys.ai/download/2.1.0/dsh-go-2.1.0-arm64.apk',
      },
    },
  }
  const latest = parseLatestArm64(manifest)
  assert.equal(latest.version, '2.1.0')
  assert.equal(latest.name, 'dsh-go-2.1.0-arm64.apk')
  assert.equal(latest.size, 288475392)
  assert.equal(latest.url, 'https://dl.chimneys.ai/download/2.1.0/dsh-go-2.1.0-arm64.apk')
  assert.equal(latest.notes, null)
})

test('parseLatestArm64 keeps zh/en release notes from notesByLocale', () => {
  const manifest = {
    version: '2.1.2+12190815',
    tag: 'v2.1.2',
    notesByLocale: { zh: '#### 新功能\n\n- 一键安装器', en: '#### New Features\n\n- One-click installer' },
    assets: {
      arm64: {
        name: 'dsh-go-2.1.2-arm64.apk',
        size: 10,
        sha256: 'a'.repeat(64),
      },
    },
  }
  const latest = parseLatestArm64(manifest)
  assert.deepEqual(latest.notes, {
    zh: '#### 新功能\n\n- 一键安装器',
    en: '#### New Features\n\n- One-click installer',
  })
})

test('extractReleaseNotes falls back to splitting the bilingual notes Markdown', () => {
  const notes = extractReleaseNotes({
    notes: '### 中文\n\n中文简介。\n\n### English\n\nEnglish summary.',
  })
  assert.equal(notes.zh, '中文简介。')
  assert.equal(notes.en, 'English summary.')
})

test('extractReleaseNotes prefers notesByLocale over the full text', () => {
  const notes = extractReleaseNotes({
    notesByLocale: { zh: '来自本地化字段' },
    notes: '### 中文\n\n来自全文。\n\n### English\n\nFrom full text.',
  })
  assert.equal(notes.zh, '来自本地化字段')
  assert.equal(notes.en, 'From full text.')
})

test('extractReleaseNotes clips each language to 4000 characters', () => {
  const notes = extractReleaseNotes({ notesByLocale: { zh: '好'.repeat(4500) } })
  assert.equal(notes.zh.length, 4000)
  assert.equal(notes.en, undefined)
})

test('extractReleaseNotes returns null when no notes are present', () => {
  assert.equal(extractReleaseNotes({}), null)
  assert.equal(extractReleaseNotes({ notes: '' }), null)
  assert.equal(extractReleaseNotes(null), null)
})

test('notesToChildren turns headings, bullets and paragraphs into text rows', () => {
  const children = notesToChildren(
    '这是 `2.1.1` 之后的更新。\n\n#### 新功能\n\n- **一键安装器**（[详情](https://example.test)）\n  - 支持静默升级\n\n#### 修复\n\n- 退出时不再残留进程',
  )
  assert.deepEqual(children, [
    { type: 'text', text: '这是 2.1.1 之后的更新。', tone: 'muted' },
    { type: 'text', text: '新功能', style: { weight: 'semibold' } },
    { type: 'text', text: '• 一键安装器（详情）' },
    { type: 'text', text: '· 支持静默升级' },
    { type: 'text', text: '修复', style: { weight: 'semibold' } },
    { type: 'text', text: '• 退出时不再残留进程' },
  ])
})

test('notesToChildren caps rows at 24', () => {
  const markdown = Array.from({ length: 40 }, (_, i) => `- 第 ${i + 1} 项`).join('\n')
  const children = notesToChildren(markdown)
  assert.equal(children.length, 24)
  assert.equal(children[23].text, '• 第 24 项')
})

test('downloadFile fetches ranges in parallel and verifies sha256', async () => {
  const data = Buffer.alloc(600 * 1024)
  for (let i = 0; i < data.length; i++) data[i] = i % 251
  const server = await startServer(data)
  const dir = await mkdtemp(path.join(tmpdir(), 'update-booster-'))
  try {
    const dest = path.join(dir, 'out.bin')
    const progress = []
    const result = await downloadFile({
      urls: [server.url],
      size: data.length,
      sha256: sha256(data),
      destPath: dest,
      connections: 4,
      chunkSize: 64 * 1024,
      onProgress: (p) => progress.push({ ...p }),
    })
    assert.equal(result.path, dest)
    assert.equal(result.sha256, sha256(data))
    assert.equal((await stat(dest)).size, data.length)
    assert.deepEqual(await readFile(dest), data)
    assert.ok(server.ranges.length > 1, 'expected ranged requests')
    assert.ok(progress.length > 0)
    assert.equal(progress.at(-1).received, data.length)
    await assert.rejects(stat(`${dest}.part`))
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('downloadFile retries a failed chunk and still verifies', async () => {
  const data = Buffer.alloc(256 * 1024)
  for (let i = 0; i < data.length; i++) data[i] = (i * 7) % 253
  const server = await startServer(data, { failFirst: true })
  const dir = await mkdtemp(path.join(tmpdir(), 'update-booster-'))
  try {
    const dest = path.join(dir, 'out.bin')
    const result = await downloadFile({
      urls: [server.url],
      size: data.length,
      sha256: sha256(data),
      destPath: dest,
      connections: 2,
      chunkSize: 64 * 1024,
      retries: 2,
    })
    assert.equal(result.sha256, sha256(data))
    assert.deepEqual(await readFile(dest), data)
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('downloadFile rejects on checksum mismatch and removes the final file', async () => {
  const data = Buffer.alloc(128 * 1024, 3)
  const server = await startServer(data)
  const dir = await mkdtemp(path.join(tmpdir(), 'update-booster-'))
  try {
    const dest = path.join(dir, 'out.bin')
    await assert.rejects(
      downloadFile({
        urls: [server.url],
        size: data.length,
        sha256: '0'.repeat(64),
        destPath: dest,
        connections: 2,
        chunkSize: 32 * 1024,
        retries: 1,
      }),
      /checksum|sha/i,
    )
    await assert.rejects(stat(dest))
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseLatestWindows reads the installer exe and rejects the portable zip', () => {
  const exe = parseLatestWindows({
    version: '2.1.1',
    tag: 'v2.1.1',
    assets: {
      'windows-x64': {
        name: 'dsh-go-windows-x64-2.1.1-setup.exe',
        size: 69637036,
        sha256: 'b'.repeat(64),
      },
    },
  })
  assert.equal(exe.version, '2.1.1')
  assert.equal(exe.tag, 'v2.1.1')
  assert.equal(exe.url, 'https://github.com/ccch1mneyyy/dsh-Go/releases/download/v2.1.1/dsh-go-windows-x64-2.1.1-setup.exe')
  const custom = parseLatestWindows({
    version: '2.1.1',
    assets: {
      'windows-x64': {
        name: 'dsh-go-windows-x64-2.1.1-setup.exe',
        size: 69637036,
        sha256: 'b'.repeat(64),
        url: 'https://dl.chimneys.ai/dsh-go-windows-x64-2.1.1-setup.exe',
      },
    },
  })
  assert.equal(custom.url, 'https://dl.chimneys.ai/dsh-go-windows-x64-2.1.1-setup.exe')
  assert.throws(() => parseLatestWindows({ version: '2.1.1', assets: { 'windows-x64': { name: 'dsh-go-windows-x64-2.1.1.zip', size: 102574741, sha256: 'a'.repeat(64) } } }), /文件名/)
  assert.throws(() => parseLatestWindows({ version: '2.1.1', assets: { 'windows-x64': { name: 'bad.apk', size: 1, sha256: 'c'.repeat(64) } } }), /文件名/)
})

test('fetchLatestWindowsManifest falls back to the next manifest mirror', async () => {
  const originalFetch = globalThis.fetch
  const manifest = {
    version: '9.9.9+1',
    tag: 'v9.9.9',
    assets: {
      'windows-x64': {
        name: 'dsh-go-windows-x64-9.9.9-setup.exe',
        size: 100,
        sha256: 'd'.repeat(64),
      },
    },
  }
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (calls.length === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    return new Response(JSON.stringify(manifest), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const { latest, source } = await fetchLatestWindowsManifest({ urls: ['https://a.test/update.json', 'https://b.test/update.json'] })
    assert.equal(calls.length, 2)
    assert.equal(source, 'https://b.test/update.json')
    assert.equal(latest.version, '9.9.9')
    assert.equal(latest.name, 'dsh-go-windows-x64-9.9.9-setup.exe')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('isConnectionError distinguishes network failures from manifest errors', () => {
  assert.equal(isConnectionError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })), true)
  assert.equal(isConnectionError(new Error('HTTP 503')), true)
  assert.equal(isConnectionError(new Error('更新清单格式不对')), false)
})
