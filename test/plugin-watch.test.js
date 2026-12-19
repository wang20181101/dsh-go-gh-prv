import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPluginWatcher, fingerprintDir, localPluginDirs } from '../lib/plugin-watch.js'

function tempProfile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-prv-watch-'))
  const profile = path.join(root, 'profile')
  const a = path.join(profile, 'plugins', 'a')
  const b = path.join(root, 'b')
  fs.mkdirSync(path.join(profile, 'plugins'), { recursive: true })
  fs.mkdirSync(path.join(a, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(a, '.git'), { recursive: true })
  fs.mkdirSync(path.join(b, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({
    dependencies: { a: 'link:./plugins/a', b: 'file:' + b, c: '^1.0.0' },
  }))
  fs.writeFileSync(path.join(a, 'package.json'), JSON.stringify({ name: 'plugin-a', version: '0.1.0' }))
  fs.writeFileSync(path.join(a, 'lib', 'index.js'), 'export const v = 1\n')
  fs.writeFileSync(path.join(a, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(b, 'lib', 'index.js'), 'export const v = 1\n')
  return { root, profile, a, b }
}

test('watcher only reports stable changes in linked plugin files', () => {
  const { root, profile, a } = tempProfile()
  try {
    assert.deepEqual(localPluginDirs(profile).length, 2)
    // .git is ignored
    const before = fingerprintDir(a)
    fs.writeFileSync(path.join(a, '.git', 'HEAD'), 'ref: refs/heads/other\n')
    assert.equal(fingerprintDir(a), before)

    let calls = 0
    let changes = null
    const watcher = createPluginWatcher({ profileDir: profile, onChange: (list) => { calls += 1; changes = list } })
    assert.equal(watcher.checkNow(), false)
    assert.equal(calls, 0)

    fs.writeFileSync(path.join(a, 'lib', 'index.js'), 'export const v = 2\n')
    assert.equal(watcher.checkNow(), false) // first sighting: wait for stable
    assert.equal(calls, 0)
    assert.equal(watcher.checkNow(), true) // stable next poll: report once
    assert.equal(calls, 1)
    assert.equal(watcher.checkNow(), false)
    assert.equal(calls, 1)

    fs.writeFileSync(path.join(a, 'package.json'), JSON.stringify({ name: 'plugin-a', version: '0.2.0' }))
    assert.equal(watcher.checkNow(), false)
    assert.equal(watcher.checkNow(), true)
    assert.deepEqual({ name: changes[0].name, version: changes[0].version, previousVersion: changes[0].previousVersion }, { name: 'plugin-a', version: '0.2.0', previousVersion: '0.1.0' })

    const w2 = createPluginWatcher({ profileDir: profile })
    w2.checkNow()
    fs.writeFileSync(path.join(a, 'lib', 'extra.js'), 'export {}\n')
    w2.checkNow()
    assert.equal(w2.checkNow(), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
