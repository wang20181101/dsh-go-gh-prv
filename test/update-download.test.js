import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { parseLatestArm64, downloadFile } from '../lib/update-download.js'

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
