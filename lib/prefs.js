// 更新相关的用户开关：自动下载更新、插件更新后自动重启引擎。
// 单独存一个文件，避免和 GitHub 登录状态互相覆盖；没有文件时都默认关闭。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function prefsFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dsh-go', 'local-github', 'update-prefs.json')
}

export function readPrefs() {
  try {
    const data = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'))
    return {
      autoUpdate: data?.autoUpdate === true,
      autoRestart: data?.autoRestart === true,
      autoPluginUpdate: data?.autoPluginUpdate === true,
    }
  } catch {
    return { autoUpdate: false, autoRestart: false, autoPluginUpdate: false }
  }
}

function writePrefs(next) {
  try {
    const file = prefsFile()
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 })
  } catch {}
}

export function autoUpdateEnabled() {
  return readPrefs().autoUpdate
}

export function setAutoUpdate(on) {
  writePrefs({ ...readPrefs(), autoUpdate: !!on })
}

export function autoRestartEnabled() {
  return readPrefs().autoRestart
}

export function setAutoRestart(on) {
  writePrefs({ ...readPrefs(), autoRestart: !!on })
}

export function autoPluginUpdateEnabled() {
  return readPrefs().autoPluginUpdate
}

export function setAutoPluginUpdate(on) {
  writePrefs({ ...readPrefs(), autoPluginUpdate: !!on })
}
