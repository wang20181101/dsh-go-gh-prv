import test from 'node:test'
import assert from 'node:assert/strict'
import { pickWindowsAsset, parseSha256Sums } from '../lib/update-win.js'

test('pickWindowsAsset prefers the setup.exe installer over the portable zip', () => {
  const release = {
    assets: [
      { name: 'dsh-go-windows-x64-2.1.1.zip', size: 102574741, browser_download_url: 'https://example.test/portable.zip' },
      { name: 'dsh-go-windows-x64-2.1.1-setup.exe', size: 69637036, browser_download_url: 'https://example.test/setup.exe' },
    ],
  }
  const asset = pickWindowsAsset(release)
  assert.equal(asset.name, 'dsh-go-windows-x64-2.1.1-setup.exe')
  assert.equal(pickWindowsAsset({ assets: [{ name: 'dsh-go-windows-x64-2.1.1.zip', size: 1, browser_download_url: 'x' }] }), null)
})

test('parseSha256Sums reads the line for the selected file', () => {
  const text = `${'a'.repeat(64)}  dsh-go-windows-x64-2.1.1-setup.exe\n${'b'.repeat(64)}  other.zip\n`
  assert.equal(parseSha256Sums(text, 'dsh-go-windows-x64-2.1.1-setup.exe'), 'a'.repeat(64))
  assert.equal(parseSha256Sums(text, 'missing.exe'), '')
})
