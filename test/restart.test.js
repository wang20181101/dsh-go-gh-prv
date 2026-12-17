import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MIN_ENGINE_UPTIME_SEC, prepareEngineRestart, RESTART_WINDOW_MS } from '../lib/restart.js'

function withTempHome(fn) {
  const previous = process.env.DSH_HOME
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-prv-restart-'))
  process.env.DSH_HOME = dir
  try {
    return fn(dir)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('engine restart is refused outside the on-device DSH Go engine', () => {
  const result = prepareEngineRestart({ exists: () => false })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unsupported')
})

test('engine restart schedules a non-zero exit after recording the attempt', async () => {
  await withTempHome(() => new Promise((resolve, reject) => {
    const now = 10_000_000
    let exitCode = null
    const result = prepareEngineRestart({
      exists: () => true,
      now,
      uptime: () => MIN_ENGINE_UPTIME_SEC + 5,
      baseDelayMs: 5,
      exit: (code) => { exitCode = code },
    })
    assert.equal(result.ok, true)
    assert.equal(result.waitMs, 0)
    const file = path.join(process.env.DSH_HOME, 'dsh-go', 'local-github', 'engine-restarts.json')
    const recorded = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(recorded, [now])
    setTimeout(() => {
      try {
        assert.equal(exitCode, 1)
        resolve()
      } catch (error) {
        reject(error)
      }
    }, 30)
  }))
})

test('engine restart waits until the engine is past the safe uptime threshold', () => {
  withTempHome(() => {
    const result = prepareEngineRestart({
      exists: () => true,
      now: 10_000_000,
      uptime: () => 10,
      baseDelayMs: 5,
      exit: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.waitMs, (MIN_ENGINE_UPTIME_SEC - 10) * 1000)
    assert.equal(result.delayMs, (MIN_ENGINE_UPTIME_SEC - 10) * 1000)
  })
})

test('engine restart refuses a fourth attempt inside the app auto-restart window', () => {
  withTempHome(() => {
    const now = 10_000_000
    for (let i = 0; i < 3; i++) {
      const result = prepareEngineRestart({
        exists: () => true,
        now: now + i * 1000,
        uptime: () => 200,
        baseDelayMs: 60_000,
        exit: () => {},
      })
      assert.equal(result.ok, true)
    }
    const blocked = prepareEngineRestart({
      exists: () => true,
      now: now + 4_000,
      uptime: () => 200,
      baseDelayMs: 60_000,
      exit: () => {},
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'too-frequent')
    const file = path.join(process.env.DSH_HOME, 'dsh-go', 'local-github', 'engine-restarts.json')
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 3)
    // A timestamp older than the app's 10-minute window no longer counts.
    const oldNow = now + RESTART_WINDOW_MS + 10_000
    const next = prepareEngineRestart({
      exists: () => true,
      now: oldNow,
      uptime: () => 200,
      baseDelayMs: 60_000,
      exit: () => {},
    })
    assert.equal(next.ok, true)
  })
})
