const status = document.querySelector('#status')
const foldersView = document.querySelector('#folders')
const filter = document.querySelector('#filter')
const list = document.querySelector('#list')
const viewport = document.querySelector('#results-view')
const batch = document.querySelector('#import-all')
const choose = document.querySelector('#choose')
const refresh = document.querySelector('#refresh')
const desktop = utools.getPath('desktop')
const storageKey = 'shortcut-import-folders'
const pathKey = path => path.toLowerCase().replace(/[\\/]+$/, '')
let savedFolders = []
try {
  const stored = JSON.parse(localStorage.getItem(storageKey) || '[]')
  if (Array.isArray(stored)) savedFolders = stored.filter(item => typeof item === 'string')
} catch {}
const snapshotKey = 'shortcut-scan-snapshot-v1'
let shortcuts = []
try {
  const snapshot = JSON.parse(localStorage.getItem(snapshotKey) || 'null')
  if (snapshot?.folders === JSON.stringify([desktop, ...savedFolders]) && Array.isArray(snapshot.shortcuts)) {
    shortcuts = snapshot.shortcuts
  }
} catch {}
let busy = false
let exitPending = false
let unreadable = []
let notice = ''
let lastScanAt = 0
let elapsedMs = null

function updateFolders(folders) {
  savedFolders = folders
  localStorage.setItem(storageKey, JSON.stringify(folders))
  scan()
}

function row(label, detail) {
  const item = document.createElement('li')
  item.className = 'row'
  const title = document.createElement('div')
  title.textContent = label
  const description = document.createElement('small')
  description.textContent = detail
  title.append(description)
  item.append(title)
  return item
}

function button(label, action) {
  const element = document.createElement('button')
  element.textContent = label
  element.disabled = busy
  element.addEventListener('click', action)
  return element
}

function fileName(path) {
  return path.split(/[\\/]/).pop().toLowerCase()
}

function available(item) {
  return item.launchKey && !item.inStartMenu
}

const rowHeight = 60
const bufferRows = 4
let visibleMatches = []
let renderedStart = -1
let renderedEnd = -1
let pendingFrame = 0

function renderVisibleRows(force = false) {
  const height = viewport.clientHeight || 260
  const firstVisible = Math.floor(viewport.scrollTop / rowHeight)
  const start = Math.min(visibleMatches.length, Math.max(0, firstVisible - bufferRows))
  const end = Math.min(visibleMatches.length, firstVisible + Math.ceil(height / rowHeight) + bufferRows + 1)
  if (!force && renderedStart === start && renderedEnd === end) return
  renderedStart = start
  renderedEnd = end
  list.replaceChildren()
  list.style.paddingTop = start * rowHeight + 'px'
  list.style.paddingBottom = (visibleMatches.length - end) * rowHeight + 'px'
  for (const shortcut of visibleMatches.slice(start, end)) {
    const item = row(shortcut.name, shortcut.path)
    item.title = shortcut.path
    if (available(shortcut)) {
      item.append(button('导入', () => importItems([shortcut])))
    } else {
      const actions = document.createElement('div')
      actions.className = 'row-actions'
      const locations = document.createElement('div')
      locations.className = 'row-locations'
      for (const [label, paths] of [
        ['已在开始菜单', shortcut.userMenuPaths],
        ['已在共用开始菜单', shortcut.sharedMenuPaths]
      ]) {
        if (!paths?.length) continue
        const name = fileName(shortcut.path)
        const target = paths.find(path => fileName(path) === name) || paths[0]
        const locate = button(label, () => {
          try {
            utools.shellShowItemInFolder(target)
          } catch (error) {
            notice = '无法定位开始菜单快捷方式：' + error.message
            render()
          }
        })
        locate.className = 'location'
        locate.title = '在资源管理器中选中 ' + target
        locations.append(locate)
      }
      if (!locations.childElementCount) {
        const tag = document.createElement('span')
        tag.className = 'tag'
        tag.textContent = shortcut.inStartMenu ? '已在开始菜单' : '无法解析'
        locations.append(tag)
      }
      actions.append(locations)
      if (shortcut.userMenuPaths?.length) {
        const removePersonal = button('移除', () => showRemoval(shortcut, false))
        removePersonal.title = '移除个人开始菜单入口'
        removePersonal.setAttribute('aria-label', removePersonal.title)
        actions.append(removePersonal)
      }
      if (shortcut.sharedMenuPaths?.length) {
        const removeShared = button('移除', () => showRemoval(shortcut, true))
        removeShared.title = '移除共用开始菜单入口'
        removeShared.setAttribute('aria-label', removeShared.title)
        actions.append(removeShared)
      }
      item.append(actions)
    }
    list.append(item)
  }
}

function scheduleVisibleRows() {
  if (pendingFrame) return
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0
    renderVisibleRows()
  })
}
viewport.addEventListener('scroll', scheduleVisibleRows, { passive: true })
new ResizeObserver(scheduleVisibleRows).observe(viewport)

function render() {
  foldersView.replaceChildren()
  foldersView.append(row('桌面', desktop))
  for (const folder of savedFolders) {
    const item = row(folder.split(/[\\/]/).filter(Boolean).pop() || folder, folder)
    item.append(button('移除', () => updateFolders(savedFolders.filter(value => value !== folder))))
    foldersView.append(item)
  }
  const query = filter.value.trim().toLowerCase()
  const matches = shortcuts.filter(item => item.name.toLowerCase().includes(query))
  const count = shortcuts.filter(available).length
  visibleMatches = matches
  renderVisibleRows(true)
  batch.textContent = '导入全部' + (count ? '（' + count + '）' : '')
  batch.disabled = busy || !count
  choose.disabled = refresh.disabled = busy
  const summary = '显示 ' + matches.length + ' 条 · 全部目录中 ' + count + ' 条可导入'
  status.textContent = [notice || (summary + (elapsedMs === null ? '' : ' · 扫描 ' + elapsedMs + ' ms')), unreadable.length ? '无法读取：' + unreadable.join('、') : '']
    .filter(Boolean).join('\n')
}

async function scan(message = '') {
  if (busy) return
  busy = true
  notice = shortcuts.length ? '正在检查变化，已显示上次列表…' : '正在扫描…'
  unreadable = []
  render()
  try {
    const folders = [desktop, ...savedFolders]
    const { folders: results, elapsedMs: duration } = await window.scanShortcuts(folders)
    elapsedMs = duration
    const distinct = new Map()
    for (const [index, result] of results.entries()) {
      if (result.error) {
        unreadable.push(folders[index])
        continue
      }
      for (const item of result.items) {
        const key = item.launchKey || pathKey(item.path)
        if (!distinct.has(key)) distinct.set(key, item)
      }
    }
    shortcuts = [...distinct.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    try {
      localStorage.setItem(snapshotKey, JSON.stringify({ folders: JSON.stringify(folders), shortcuts }))
    } catch {}
    lastScanAt = Date.now()
    notice = message
  } catch (error) {
    notice = '扫描失败：' + error.message
  } finally {
    busy = false
    render()
    if (exitPending) utools.outPlugin(true)
  }
}

async function importItems(items) {
  if (busy || !items.length) return
  busy = true
  notice = '正在复制 ' + items.length + ' 条快捷方式…'
  render()
  let message
  try {
    const results = await window.importShortcuts(items.map(item => item.path))
    const added = results.filter(item => item.state === 'added').length
    const skipped = results.filter(item => item.state === 'skipped').length
    const failed = results.filter(item => item.state === 'failed')
    message = '已导入 ' + added + ' 条，已存在 ' + skipped + ' 条，失败 ' + failed.length + ' 条。'
    if (failed.length) message += '\n' + failed.map(item => item.path + '：' + item.error).join('\n')
  } catch (error) {
    message = '无法导入：' + error.message
  } finally {
    busy = false
  }
  await scan(message)
}

const removal = document.querySelector('#remove-dialog')
const removalText = document.querySelector('#remove-paths')
const removalDescription = document.querySelector('#remove-description')
let selectedForRemoval

function showRemoval(shortcut, shared) {
  if (busy) return
  const field = shared ? 'sharedMenuPaths' : 'userMenuPaths'
  const paths = shortcut[field].filter(path => pathKey(path) !== pathKey(shortcut.path))
  if (!paths.length) return
  selectedForRemoval = { shortcut, field, paths, shared }
  removalDescription.textContent = shared
    ? '移除后，这些开始菜单入口对本机所有用户都会消失。Windows 可能要求管理员权限。'
    : '以下快捷方式将移到回收站。'
  removalText.textContent = paths.join('\n')
  removal.showModal()
}

document.querySelector('#confirm-remove').addEventListener('click', async () => {
  if (busy || !selectedForRemoval) return
  const { shortcut, field, paths: requested, shared } = selectedForRemoval
  removal.close()
  busy = true
  notice = '正在移除开始菜单快捷方式…'
  render()
  let message
  try {
    const folder = shortcut.path.replace(/[\\/][^\\/]+$/, '')
    const { folders } = await window.scanShortcuts([folder])
    if (folders[0].error) throw new Error(folders[0].error)
    const current = folders[0].items.find(item => item.path === shortcut.path)
    const confirmed = new Set(requested)
    const paths = current?.launchKey === shortcut.launchKey
      ? current[field].filter(path => confirmed.has(path) && path.toLowerCase() !== shortcut.path.toLowerCase())
      : []
    let removed = 0
    const failures = []
    for (const path of paths) {
      try {
        const result = await utools.shellTrashItem(path)
        if (result === false || typeof result === 'string' && result) throw new Error(String(result))
        removed += 1
      } catch (error) {
        failures.push(path + '：' + error.message)
      }
    }
    message = paths.length ? '已移除 ' + removed + ' 条开始菜单快捷方式。' : '未找到仍与确认清单匹配的快捷方式。'
    if (failures.length) {
      if (shared) message += '\n共用入口受 Windows 权限控制。请检查是否有管理员权限。'
      message += '\n' + failures.join('\n')
    }
  } catch (error) {
    message = '无法移除：' + error.message
  } finally {
    busy = false
  }
  await scan(message)
})

choose.addEventListener('click', async () => {
  try {
    const selected = await utools.showOpenDialog({ properties: ['openDirectory', 'multiSelections'] })
    if (!selected?.length || busy) return
    const distinct = new Map([...savedFolders, ...selected].map(folder => [pathKey(folder), folder]))
    distinct.delete(pathKey(desktop))
    updateFolders([...distinct.values()])
  } catch (error) {
    notice = '无法添加文件夹：' + error.message
    render()
  }
})
refresh.addEventListener('click', () => scan())
filter.addEventListener('input', () => {
  viewport.scrollTop = 0
  render()
})
batch.addEventListener('click', () => importItems(shortcuts.filter(available)))
utools.onPluginEnter(() => {
  exitPending = false
  if (Date.now() - lastScanAt >= 30000) scan()
})

utools.onPluginOut(isKill => {
  if (isKill) return
  if (busy) {
    exitPending = true
  } else {
    utools.outPlugin(true)
  }
})
