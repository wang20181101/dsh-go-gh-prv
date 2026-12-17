import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function dataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dsh-go', 'local-github')
}

function stateFile() {
  return path.join(dataDir(), 'state.json')
}

function tokenFile() {
  return path.join(dataDir(), 'token')
}

export function helperFile() {
  return path.join(dataDir(), 'git-credential-helper.sh')
}

export function defaultBaseDir() {
  return path.join(os.homedir(), 'workspace')
}

export function loadState() {
  const empty = { login: '', name: '', baseDir: defaultBaseDir(), downloads: {} }
  try {
    const data = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    if (!data || typeof data !== 'object') return empty
    const downloads = {}
    if (data.downloads && typeof data.downloads === 'object' && !Array.isArray(data.downloads)) {
      for (const [fullName, record] of Object.entries(data.downloads)) {
        if (!record || typeof record !== 'object') continue
        if (typeof record.branch !== 'string' || !record.branch) continue
        if (typeof record.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(record.sha)) continue
        const files = {}
        if (record.files && typeof record.files === 'object' && !Array.isArray(record.files)) {
          for (const [filePath, sha] of Object.entries(record.files)) {
            if (typeof filePath === 'string' && typeof sha === 'string') files[filePath] = sha
          }
        }
        downloads[fullName] = {
          branch: record.branch,
          sha: record.sha,
          folder: typeof record.folder === 'string' ? record.folder : '',
          rootDir: typeof record.rootDir === 'string' ? record.rootDir : '',
          files,
        }
      }
    }
    return {
      login: typeof data.login === 'string' ? data.login : '',
      name: typeof data.name === 'string' ? data.name : '',
      baseDir: typeof data.baseDir === 'string' && data.baseDir.trim()
        ? data.baseDir
        : empty.baseDir,
      downloads,
    }
  } catch {
    return empty
  }
}

export function saveState(state) {
  const dir = dataDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = stateFile()
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({
    login: state.login || '',
    name: state.name || '',
    baseDir: state.baseDir || defaultBaseDir(),
    downloads: state.downloads || {},
  }, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function readToken() {
  try {
    return fs.readFileSync(tokenFile(), 'utf8').trim()
  } catch {
    return ''
  }
}

export function writeToken(token, user) {
  const dir = dataDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = tokenFile()
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, String(token).trim(), { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
  const state = loadState()
  state.login = user?.login || ''
  state.name = user?.name || ''
  saveState(state)
  writeHelper()
  return state
}

export function clearToken() {
  try {
    fs.unlinkSync(tokenFile())
  } catch {
    // already signed out
  }
  const state = loadState()
  state.login = ''
  state.name = ''
  saveState(state)
  return state
}

function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`
}

export function writeHelper() {
  const dir = dataDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = helperFile()
  const tokenPath = shellQuote(tokenFile())
  const content = `#!/bin/sh
# dsh-go local-github git credential helper
case "$1" in
  get)
    token=""
    if [ -r ${tokenPath} ]; then
      token=$(tr -d '\\r\\n' < ${tokenPath})
    fi
    if [ -n "$token" ]; then
      printf '%s\\n' 'username=x-access-token'
      printf 'password=%s\\n' "$token"
    fi
    ;;
esac
exit 0
`
  fs.writeFileSync(file, content, { mode: 0o700 })
  fs.chmodSync(file, 0o700)
  return file
}

export function expandHome(input) {
  const text = String(input ?? '').trim()
  if (text === '~') return os.homedir()
  if (text.startsWith('~/')) return path.join(os.homedir(), text.slice(2))
  return text
}
