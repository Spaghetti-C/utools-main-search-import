const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const run = promisify(execFile)
const menuSuffix = path.join('Microsoft', 'Windows', 'Start Menu', 'Programs')
const programs = path.join(process.env.APPDATA, menuSuffix)
const commonPrograms = path.join(process.env.ProgramData, menuSuffix)

async function shortcutPaths(folder, recursive) {
  const entries = await fs.readdir(folder, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const fullPath = path.join(folder, entry.name)
    if (entry.isFile() && /\.lnk$/i.test(entry.name)) files.push(fullPath)
    if (recursive && entry.isDirectory()) {
      try {
        files.push(...await shortcutPaths(fullPath, true))
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error
      }
    }
  }
  return files
}

const resolveScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$files = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$shell = New-Object -ComObject WScript.Shell
$keys = foreach ($file in $files) {
  try {
    $link = $shell.CreateShortcut($file)
    if ($link.TargetPath) {
      $link.TargetPath.ToUpperInvariant() + [char]0 + $link.Arguments.Trim()
    } else { $null }
  } catch { $null }
}
ConvertTo-Json -InputObject @($keys) -Compress
`

async function resolveKeys(files) {
  if (!files.length) return []
  const command = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', resolveScript], {
    windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024
  })
  command.child.stdin.on('error', () => {})
  command.child.stdin.end(JSON.stringify(files), 'utf8')
  const { stdout } = await command
  const keys = JSON.parse(stdout)
  if (!Array.isArray(keys) || keys.length !== files.length) throw new Error('快捷方式解析结果数量不匹配')
  return keys
}

const cacheSlot = 'shortcut-link-metadata-powershell-v1'
let metadata = new Map()
try {
  metadata = new Map(JSON.parse(localStorage.getItem(cacheSlot) || '[]'))
} catch {}
let scanQueue = Promise.resolve()

async function scanShortcuts(folders) {
  const started = performance.now()
  const roots = [programs, commonPrograms, ...folders]
  const listings = await Promise.allSettled(roots.map((folder, index) => shortcutPaths(folder, index < 2)))
  const nextMetadata = new Map()
  const files = [...new Set(listings.flatMap(list => list.status === 'fulfilled' ? list.value : []))]
  const keys = new Map()
  const changed = []
  await Promise.all(files.map(async file => {
    try {
      const stat = await fs.stat(file)
      const signature = [stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
      const cached = metadata.get(file)
      if (cached?.signature === signature) {
        keys.set(file, cached.key)
        nextMetadata.set(file, cached)
      } else {
        changed.push({ file, signature })
      }
    } catch {}
  }))
  const resolved = await resolveKeys(changed.map(item => item.file))
  for (const [index, { file, signature }] of changed.entries()) {
    const key = resolved[index]
    keys.set(file, key)
    nextMetadata.set(file, { signature, key })
  }
  for (const [file, entry] of nextMetadata) metadata.set(file, entry)
  if (metadata.size > 5000) metadata = nextMetadata
  try { localStorage.setItem(cacheSlot, JSON.stringify([...metadata])) } catch {}
  const [userEntries, sharedEntries] = listings.slice(0, 2).map(listing => {
    const entries = new Map()
    if (listing.status === 'fulfilled') {
      for (const file of listing.value) {
        const key = keys.get(file)
        if (!key) continue
        if (!entries.has(key)) entries.set(key, [])
        entries.get(key).push(file)
      }
    }
    return entries
  })
  const results = listings.slice(2).map(list => {
    if (list.status === 'rejected') return { error: list.reason.message }
    return { items: list.value.map(file => {
      const key = keys.get(file) || null
      const userMenuPaths = userEntries.get(key) || []
      const sharedMenuPaths = sharedEntries.get(key) || []
      const sharedMenu = sharedMenuPaths.length > 0
      return { name: path.parse(file).name, path: file, launchKey: key, userMenuPaths, sharedMenuPaths, sharedMenu,
        inStartMenu: userMenuPaths.length > 0 || sharedMenu }
    }) }
  })
  return { folders: results, elapsedMs: Math.round(performance.now() - started) }
}

window.scanShortcuts = folders => {
  const result = scanQueue.then(() => scanShortcuts(folders))
  scanQueue = result.catch(() => {})
  return result
}
let importing = false

window.importShortcuts = async sources => {
  if (importing) throw new Error('已有导入任务正在运行')
  importing = true
  try {
    const folders = [...new Set(sources.map(source => path.dirname(source)))]
    const { folders: scanned } = await window.scanShortcuts(folders)
    const results = []
    const addedKeys = new Set()
    for (const source of sources) {
      try {
        const scan = scanned[folders.indexOf(path.dirname(source))]
        if (scan.error) throw new Error(scan.error)
        const { items } = scan
        const shortcut = items.find(item => item.path.toLowerCase() === source.toLowerCase())
        if (!shortcut?.launchKey) throw new Error('快捷方式不存在或无法解析')
        if (shortcut.inStartMenu || addedKeys.has(shortcut.launchKey)) {
          results.push({ path: source, state: 'skipped' })
          continue
        }
        if (!programs) throw new Error('找不到当前用户的开始菜单')
        const parsed = path.parse(shortcut.path)
        for (let number = 1; ; number += 1) {
          const name = number === 1 ? parsed.base : parsed.name + ' (' + number + ')' + parsed.ext
          try {
            await fs.copyFile(shortcut.path, path.join(programs, name), constants.COPYFILE_EXCL)
            break
          } catch (error) {
            if (error.code !== 'EEXIST') throw error
          }
        }
        addedKeys.add(shortcut.launchKey)
        results.push({ path: source, state: 'added' })
      } catch (error) {
        results.push({ path: source, state: 'failed', error: error.message })
      }
    }
    return results
  } finally {
    importing = false
  }
}