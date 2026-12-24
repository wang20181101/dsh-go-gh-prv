import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRestartScheduler } from '../lib/restart-scheduler.js'

function fakeCtx() {
  const handlers = {}
  return {
    handlers,
    ctx: {
      on(name, fn) { (handlers[name] ??= []).push(fn); return () => {} },
      effect(fn) { return fn() },
    },
    fire(name, ...args) { for (const fn of handlers[name] ?? []) fn(...args) },
  }
}

test('manual restart waits for the running reply to finish, then arms, and can be paused', async () => {
  const { ctx, fire } = fakeCtx()
  let prepared = 0
  let cancelled = 0
  const sched = createRestartScheduler(ctx, {
    cooldownRemaining: () => 0,
    prepare: () => { prepared += 1; return { ok: true, delayMs: 700, waitMs: 0, cancel: () => { cancelled += 1 } } },
  })
  fire('api-session/status', 's1', true)
  const r1 = sched.request('manual')
  assert.equal(r1.pending, true)
  assert.equal(r1.waiting, true)
  assert.equal(prepared, 0)
  assert.equal(sched.snapshot().phase, 'waiting')
  fire('api-session/status', 's1', false)
  assert.equal(prepared, 1)
  assert.equal(sched.snapshot().phase, 'preparing')
  assert.equal(sched.cancel(), true)
  assert.equal(cancelled, 1)
  assert.equal(sched.snapshot().pending, false)
  assert.equal(sched.cancel(), false)
})

test('auto restart triggers only for restart-required plugin operations and only when enabled', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sched-home-'))
  process.env.DSH_HOME = home
  try {
    const { ctx, fire } = fakeCtx()
    let prepared = 0
    const sched = createRestartScheduler(ctx, {
      cooldownRemaining: () => 0,
      prepare: () => { prepared += 1; return { ok: true, delayMs: 700, waitMs: 0, cancel: () => {} } },
    })
    fire('plugin-manager/operation', { phase: 'settled', application: 'restart-required', changed: true })
    assert.equal(prepared, 0)
    await mkdir(path.join(home, 'dsh-go', 'local-github'), { recursive: true })
    await writeFile(path.join(home, 'dsh-go', 'local-github', 'update-prefs.json'), JSON.stringify({ autoRestart: true }))
    fire('plugin-manager/operation', { phase: 'settled', application: 'applied', changed: true })
    assert.equal(prepared, 0)
    fire('plugin-manager/operation', { phase: 'settled', application: 'restart-required', changed: true })
    assert.equal(prepared, 1)
    assert.equal(sched.snapshot().pending, true)
    sched.cancel()
  } finally {
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true })
  }
})

test('auto restart waits for replies already running when a plugin update needs a restart', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sched-home2-'))
  process.env.DSH_HOME = home
  try {
    await mkdir(path.join(home, 'dsh-go', 'local-github'), { recursive: true })
    await writeFile(path.join(home, 'dsh-go', 'local-github', 'update-prefs.json'), JSON.stringify({ autoRestart: true }))
    const { ctx, fire } = fakeCtx()
    let prepared = 0
    const sched = createRestartScheduler(ctx, {
      cooldownRemaining: () => 0,
      prepare: () => { prepared += 1; return { ok: true, delayMs: 700, waitMs: 0, cancel: () => {} } },
    })
    fire('api-session/status', 's1', true)
    fire('plugin-manager/operation', { phase: 'settled', application: 'restart-required', changed: true })
    assert.equal(prepared, 0)
    assert.equal(sched.snapshot().phase, 'waiting')
    fire('api-session/status', 's1', false)
    assert.equal(prepared, 1)
    assert.equal(sched.snapshot().phase, 'preparing')
  } finally {
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true })
  }
})


test('restart requests during the cooldown are refused, never deferred until the cooldown ends', async () => {
  const { ctx, fire } = fakeCtx()
  let prepared = 0
  let cooldown = 40_000
  const sched = createRestartScheduler(ctx, {
    cooldownRemaining: () => cooldown,
    prepare: () => { prepared += 1; return { ok: true, delayMs: 700, waitMs: 0, cancel: () => {} } },
  })
  fire('api-session/status', 's1', true)
  const refused = sched.request('manual')
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'cooldown')
  assert.equal(sched.snapshot().pending, false)
  // Even after the reply finishes and cooldown expires, nothing is queued to restart.
  fire('api-session/status', 's1', false)
  cooldown = 0
  assert.equal(prepared, 0)
  assert.equal(sched.snapshot().pending, false)
  const accepted = sched.request('manual')
  assert.equal(accepted.ok, true)
  assert.equal(prepared, 1)
})


test('local plugin change notification respects the auto-restart switch', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sched-home3-'))
  process.env.DSH_HOME = home
  try {
    const { ctx } = fakeCtx()
    let prepared = 0
    const sched = createRestartScheduler(ctx, {
      cooldownRemaining: () => 0,
      prepare: () => { prepared += 1; return { ok: true, delayMs: 700, waitMs: 0, cancel: () => {} } },
    })
    assert.equal(sched.notifyPluginChange().code, 'disabled')
    assert.equal(prepared, 0)
    await mkdir(path.join(home, 'dsh-go', 'local-github'), { recursive: true })
    await writeFile(path.join(home, 'dsh-go', 'local-github', 'update-prefs.json'), JSON.stringify({ autoRestart: true }))
    assert.equal(sched.notifyPluginChange().ok, true)
    assert.equal(prepared, 1)
    sched.cancel()
  } finally {
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true })
  }
})


test('plugin-update restart shows the plugin notice for 2s, then a 10-second countdown, and can be paused', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sched-home4-'))
  process.env.DSH_HOME = home
  try {
    await mkdir(path.join(home, 'dsh-go', 'local-github'), { recursive: true })
    await writeFile(path.join(home, 'dsh-go', 'local-github', 'update-prefs.json'), JSON.stringify({ autoRestart: true }))
    const { ctx, fire } = fakeCtx()
    let nowMs = 1_000_000
    let tick = null
    let prepareOptions = null
    let cancelled = 0
    const sched = createRestartScheduler(ctx, {
      cooldownRemaining: () => 0,
      now: () => nowMs,
      prepareMs: 2000,
      countdownMs: 10000,
      setTimer: (fn) => { tick = fn; return { unref() {} } },
      clearTimer: () => { tick = null },
      prepare: (opts) => {
        prepareOptions = opts
        return { ok: true, delayMs: opts?.baseDelayMs ?? 700, waitMs: 0, cancel: () => { cancelled += 1 } }
      },
    })
    fire('plugin-manager/operation', { phase: 'settled', application: 'restart-required', changed: true, target: 'dsh-go-view', version: '0.3.5' })
    assert.equal(prepareOptions.baseDelayMs, 12000)
    assert.equal(sched.snapshot().phase, 'preparing')
    assert.equal(sched.snapshot().plugin, 'dsh-go-view')
    assert.equal(sched.snapshot().version, '0.3.5')
    nowMs += 1000
    tick()
    assert.equal(sched.snapshot().phase, 'preparing')
    nowMs += 1000
    tick()
    assert.equal(sched.snapshot().phase, 'countdown')
    assert.equal(sched.snapshot().countdown, 10)
    assert.equal(sched.snapshot().countdownTotal, 10)
    nowMs += 3000
    tick()
    assert.equal(sched.snapshot().countdown, 7)
    // pause cancels both the pending timer and the countdown ticker
    assert.equal(sched.cancel(), true)
    assert.equal(cancelled, 1)
    assert.equal(sched.snapshot().pending, false)
    assert.equal(tick, null)
  } finally {
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true })
  }
})

test('a new running reply during preparing or countdown defers the restart until it finishes', async () => {
  const { ctx, fire } = fakeCtx()
  let prepared = 0
  let cancelled = 0
  const sched = createRestartScheduler(ctx, {
    cooldownRemaining: () => 0,
    prepare: () => { prepared += 1; return { ok: true, delayMs: 700, waitMs: 0, cancel: () => { cancelled += 1 } } },
  })
  fire('api-session/status', 's1', true)
  assert.equal(sched.request('manual').waiting, true)
  fire('api-session/status', 's1', false)
  assert.equal(prepared, 1)
  assert.equal(sched.snapshot().phase, 'preparing')
  // 用户在倒计时/准备期间发来新消息：撤回本次退出并回到等待
  fire('api-session/status', 's1', true)
  assert.equal(cancelled, 1)
  assert.equal(sched.snapshot().phase, 'waiting')
  assert.equal(sched.snapshot().pending, true)
  fire('api-session/status', 's1', false)
  assert.equal(prepared, 2)
  assert.equal(sched.snapshot().phase, 'preparing')
  sched.cancel()
})
