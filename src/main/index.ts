// Основной процесс Artel: окно, хранение чатов, связь окна с агентами
import { app, BrowserWindow, dialog, ipcMain, shell, Notification } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Env, Limits, Pending, Room, Skill, StartOptions } from '../shared/types'
import { codexConfig, codexLimits, dshConfig, extraMacPaths, findAgy, findClaude, findCodex, findDeepSeek, versionAsync } from './bin'
import { makeAgents, RoomEngine, type Ctx } from './room'
import { browserMcpFile, initTools, onShot, serveDir, shotsDir } from './tools'
import { seoAudit, staticSite } from './audit'
import { restore, snapshot } from './checkpoint'
import { CODE_RE, ensureRepo, hostChanged, isGuest, newCode, remoteRun, startGuest, startHost, stopShare, type BridgeDeps } from './bridge'
import { ensureGraph } from './graphify'
import { MobileServer } from './mobile'

// на macOS при запуске из Finder/Dock дополняем PATH путями Homebrew, nvm и ~/.local/bin
if (process.platform === 'darwin') {
  const add = extraMacPaths().filter((d) => !(process.env.PATH || '').split(':').includes(d))
  if (add.length) process.env.PATH = [...add, process.env.PATH || ''].filter(Boolean).join(':')
}

const claude = findClaude()
const codex = findCodex()
const agy = findAgy()
const ds = findDeepSeek()
const cx = codexConfig()
const dc = dshConfig()
let win: BrowserWindow | null = null
/** Безопасная отправка в окно: не падает, если окно уже закрыто или уничтожено */
function send(ch: string, ...args: any[]) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    try {
      win.webContents.send(ch, ...args)
    } catch {}
  }
}

/* ---------- настройки и хранение ---------- */
const dataDir = () => path.join(app.getPath('userData'), 'artel')
const roomsDir = () => path.join(dataDir(), 'rooms')
const settingsFile = () => path.join(dataDir(), 'settings.json')
let settings: { nick: string; recent: string[]; relay?: string; avatar?: string; skillPrefs?: Record<string, { mode?: Skill['mode']; agents?: string[] }> } = { nick: 'ты', recent: [] }
/** Адрес сервера-посредника для общих чатов с друзьями */
const DEFAULT_RELAY = 'https://artel-relay.parzifaal2.workers.dev' // твой сервер на Cloudflare: мост работает сразу, без настройки
const relayUrl = () => process.env.ARTEL_RELAY || settings.relay || DEFAULT_RELAY

function loadSettings() {
  mkdirSync(roomsDir(), { recursive: true })
  try {
    settings = { ...settings, ...JSON.parse(readFileSync(settingsFile(), 'utf8')) }
  } catch {}
}
function saveSettings() {
  writeFileSync(settingsFile(), JSON.stringify(settings, null, 2))
}

const engines = new Map<string, RoomEngine>()
const mobile = new MobileServer(
  {
    getRooms: () => [...engines.values()].map((e) => e.room),
    getPending: () => pending(),
    send: (roomId, text, interrupt) => engines.get(roomId)?.userMessage(text, interrupt),
    perm: (roomId, msgId, yes) => engines.get(roomId)?.permission(msgId, yes),
    answer: (roomId, msgId, text) => engines.get(roomId)?.answer(msgId, text),
    pause: (roomId) => engines.get(roomId)?.pause(),
    resume: (roomId) => engines.get(roomId)?.resume(),
    stopAgent: (roomId, agentId) => engines.get(roomId)?.stopAgent(agentId)
  },
  () => send('mobile', mobile.status())
)
const skillCache: { list: Skill[]; at: number } = { list: [], at: 0 }
const saveTimers = new Map<string, NodeJS.Timeout>()
const sendTimers = new Map<string, NodeJS.Timeout>()

const SAFE_ID = /^[\w-]+$/
const roomFile = (id: string) => path.join(roomsDir(), id + '.json')
function writeRoom(room: Room) {
  if (SAFE_ID.test(room.id) && engines.has(room.id)) writeFileSync(roomFile(room.id), JSON.stringify(room))
}
function saveRoom(room: Room) {
  clearTimeout(saveTimers.get(room.id))
  saveTimers.set(room.id, setTimeout(() => (saveTimers.delete(room.id), writeRoom(room)), 600))
}
/** Перед выходом дописать всё, что ждёт сохранения */
function flushSaves() {
  for (const [id, t] of saveTimers) {
    clearTimeout(t)
    const e = engines.get(id)
    if (e) writeRoom(e.room)
  }
  saveTimers.clear()
}

/** Отправить обновлённый чат в окно не чаще ~8 раз в секунду */
function pushRoom(room: Room) {
  saveRoom(room)
  if (room.shared?.role === 'host') hostChanged(room)
  if (sendTimers.has(room.id)) return
  sendTimers.set(
    room.id,
    setTimeout(() => {
      sendTimers.delete(room.id)
      send('room', { ...room, raw: {} })
      send('rooms', summaries())
      send('pending', pending())
      mobile.broadcast()
    }, 120)
  )
}

/* ---------- лимиты подписок: Claude сообщает их в потоке, Codex пишет в файлы сессий ---------- */
const limits: Record<string, Limits> = {
  claude: { windows: [], updated: 0, note: 'Появятся после первого шага Claude Code' },
  codex: { windows: [], updated: 0, note: 'Появятся после первого шага Codex' },
  ag: { windows: [], updated: 0, note: 'Antigravity не сообщает лимиты в фоновом режиме' },
  ds: { windows: [], updated: 0, note: 'DeepSeek Harness не сообщает лимиты подписки в фоне' }
}
function pushLimits() {
  send('limits', limits)
}
function refreshCodexLimits() {
  const l = codexLimits()
  if (!l) return
  const days = Math.round(l.windowMin / 1440)
  limits.codex = { windows: [{ name: days >= 2 ? `${days} дней` : `${Math.round(l.windowMin / 60)} часов`, used: Math.round(l.used), resetsAt: l.resetsAt }], plan: l.plan, updated: Date.now() }
  pushLimits()
}

const ctx: Ctx = {
  claude,
  codex,
  agy,
  ds,
  codexModel: cx.model,
  dsModel: dc.model,
  nick: () => settings.nick,
  changed: pushRoom,
  setLimits: (h, windows) => {
    limits[h] = { windows, updated: Date.now() }
    pushLimits()
  },
  limits: () => limits,
  refreshCodexLimits,
  skills: () => (skillCache.at > Date.now() - 60_000 ? skillCache.list : ((skillCache.list = readSkills()), (skillCache.at = Date.now()), skillCache.list)),
  mcpFile: (room, agent) => browserMcpFile(room, agent),
  audit: async (cwd, url) => {
    if (!url && !staticSite(cwd)) return null
    return seoAudit(url || `http://127.0.0.1:${await serveDir(cwd)}/`)
  },
  checkpoint: (room, label) => (SAFE_ID.test(room.id) ? snapshot(room.cwd, path.join(dataDir(), 'checkpoints', room.id), label) : null),
  remote: (room, a, opts, on) => remoteRun(room, a, opts, on),
  attention: (room, m) => {
    // окно Artel не в фокусе — мигаем значком на панели задач и показываем системное уведомление
    if (!win || win.isDestroyed() || win.isFocused() || process.env.ARTEL_UITEST) return
    win.flashFrame(true)
    if (Notification.isSupported()) {
      const who = room.agents[m.a || '']
      const name = who ? (who.lead ? 'Староста' : who.h === 'codex' ? 'Codex' : who.h === 'ag' ? 'Antigravity' : who.h === 'ds' ? 'DeepSeek' : 'Claude Code') : 'Агент'
      const n = new Notification({ title: m.t === 'perm' ? `${name} просит разрешение` : `${name} спрашивает`, body: (m.t === 'perm' ? m.cmd || m.h : m.h).slice(0, 180), icon: appIconPath(), silent: false })
      n.on('click', () => (win?.show(), win?.focus()))
      n.show()
    }
  }
}

/** Мосту к другу нужны: ник, движки чатов, сохранение и программы агентов на этом ПК */
const bridgeDeps: BridgeDeps = {
  nick: () => settings.nick,
  engine: (id) => engines.get(id),
  setEngine: (id, e) => engines.set(id, e),
  push: (room) => pushRoom(room),
  bins: { claude, codex, agy },
  mcpFile: (room, agent) => browserMcpFile(room, agent),
  setLimits: (h, windows) => ctx.setLimits(h, windows),
  // вход друга в общий чат — с согласия хозяина (в проверке моста — автоматически)
  face: () => settings.avatar || '',
  confirm: async (text) => {
    if (process.env.ARTEL_BRIDGETEST) return true
    if (!win || win.isDestroyed()) return false
    win.flashFrame(true)
    const r = await dialog.showMessageBox(win, { type: 'question', title: 'Общий чат', message: text, buttons: ['Пустить', 'Не пускать'], defaultId: 1, cancelId: 1, noLink: true })
    return r.response === 0
  }
}

/** Всё, что ждёт владельца во всех чатах: открытые вопросы агентов и запросы разрешений */
function pending(): Pending[] {
  const out: Pending[] = []
  for (const e of engines.values()) {
    if (e.room.phase === 'done') continue // работа принята — старые запросы уже никого не ждут
    for (const m of e.room.msgs) if ((m.t === 'ask' && m.askState === 'open') || (m.t === 'perm' && m.permState === 'ask')) out.push({ room: e.room.id, roomTitle: e.room.title, msg: m })
  }
  return out
}

function loadRooms() {
  for (const f of readdirSync(roomsDir())) {
    if (!f.endsWith('.json')) continue
    try {
      const room: Room = JSON.parse(readFileSync(path.join(roomsDir(), f), 'utf8'))
      // после перезапуска приложения агенты не работают: всё, что было в процессе, ставим на паузу
      for (const a of Object.values(room.agents)) if (a.status === 'work') (a.status = 'stopped'), (a.doing = 'остановлен при закрытии')
      if (room.shared?.role === 'guest') {
        // общий чат у гостя: состояние придёт от хозяина, здесь только зеркало
        room.shared.online = false
        startGuest(room, bridgeDeps)
        continue
      }
      if (['working', 'planning', 'final', 'discuss'].includes(room.phase)) room.paused = true
      engines.set(room.id, new RoomEngine(room, ctx))
      if (room.shared?.role === 'host') (room.shared.online = false), startHost(room, bridgeDeps)
    } catch {}
  }
}

function summaries() {
  return [...engines.values()]
    .map((e) => e.room)
    .sort((a, b) => b.updated - a.updated)
    .map((r) => ({ id: r.id, title: r.title, cwd: r.cwd, dm: r.dm, updated: r.updated, phase: r.phase, paused: r.paused, members: r.members, agents: r.agents, shared: r.shared ? { ...r.shared, key: undefined } : undefined, group: r.group, archived: r.archived, plan: r.plan?.length ? { done: r.plan.filter((t) => t.status === 'done').length, total: r.plan.length } : undefined }))
}

/* ---------- скиллы: читаем настоящие из ~/.claude/skills ---------- */
function readSkills(): Skill[] {
  const dir = path.join(os.homedir(), '.claude', 'skills')
  const out: Skill[] = []
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const f = path.join(dir, name, 'SKILL.md')
    if (!existsSync(f)) continue
    try {
      const t = readFileSync(f, 'utf8').slice(0, 4000)
      const fm = /^---\s*([\s\S]*?)\n---/.exec(t)?.[1] || ''
      const desc = /description:\s*(?:["']?)([\s\S]*?)(?:["']?)\s*(?:\n\w[\w-]*:|$)/.exec(fm)?.[1] || ''
      out.push({ name: /name:\s*(.+)/.exec(fm)?.[1]?.trim().replace(/^["']|["']$/g, '') || name, description: desc.replace(/\s+/g, ' ').trim().slice(0, 300), path: f })
    } catch {}
  }
  // настройки из окна «Скиллы»: режим и каким агентам доступен
  for (const s of out) Object.assign(s, settings.skillPrefs?.[s.name] || {})
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

function agyVersion() {
  try {
    return 'agy ' + JSON.parse(readFileSync(path.join(os.homedir(), '.gemini', 'bin', 'agy.version.json'), 'utf8')).version
  } catch {
    return agy ? 'agy' : ''
  }
}

/* ---------- окно ---------- */
const APP_ID = 'Artel.Desktop'
function appIconPath() {
  if (app.isPackaged) {
    const ext = path.join(process.resourcesPath, 'icon.ico')
    if (existsSync(ext)) return ext
  }
  const p = path.join(app.getAppPath(), 'resources', 'icon.ico')
  return existsSync(p) ? p : path.join(__dirname, '../../resources/icon.ico')
}

function createWindow() {
  const ico = appIconPath()
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    show: false, // показываем окно только после привязки AppId и значка — иначе панель задач Windows 11 запоминает атом Electron
    backgroundColor: '#04090e',
    title: 'Artel',
    icon: ico,
    autoHideMenuBar: true,
    // без системной полоски сверху: на Windows — прозрачный overlay, на macOS — родные кнопки слева
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'win32' ? { titleBarOverlay: { color: '#00000000', symbolColor: '#a3a9b8', height: 44 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  // свойства окна Windows необходимо задать ДО первого показа окна на панели задач
  if (process.platform === 'win32') {
    try {
      win.setIcon(ico)
      win.setAppDetails({
        appId: APP_ID,
        appIconPath: ico,
        appIconIndex: 0,
        relaunchDisplayName: 'Artel',
        // закреплённый на панели задач Artel из исходников тоже запускается через запускалку (с пересборкой)
        relaunchCommand: process.env.ARTEL_LAUNCHER && existsSync(process.env.ARTEL_LAUNCHER) ? `"${path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'wscript.exe')}" "${process.env.ARTEL_LAUNCHER}"` : `"${process.execPath}"${app.isPackaged ? '' : ` "${app.getAppPath()}"`}`
      })
    } catch {}
  }
  // масштаб: Ctrl + «+»/«=» (без Shift), Ctrl + «−», Ctrl + 0 и колесо с Ctrl. Стандартное меню Electron ловит только
  // Ctrl+Shift+«=», поэтому уменьшить можно было, а увеличить — нет
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return
    const wc = win!.webContents
    const k = input.code
    const step = (d: number) => wc.setZoomLevel(Math.max(-5, Math.min(5, Math.round((wc.getZoomLevel() + d) * 2) / 2)))
    if (k === 'Equal' || k === 'NumpadAdd' || input.key === '+') (e.preventDefault(), step(0.5))
    else if (k === 'Minus' || k === 'NumpadSubtract') (e.preventDefault(), step(-0.5))
    else if (k === 'Digit0' || k === 'Numpad0') (e.preventDefault(), wc.setZoomLevel(0))
  })
  let shown = false
  const reveal = () => {
    if (shown || !win || win.isDestroyed()) return
    shown = true
    win.show()
  }
  win.once('ready-to-show', reveal)
  setTimeout(reveal, 500)
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.on('closed', () => {
    win = null
  })
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else win.loadFile(path.join(__dirname, '../renderer/index.html'))
}

/** Открыть ту же сессию агента в его родной программе (новое окно терминала) */
function openNative(room: Room, agentId: string) {
  const a = room.agents[agentId]
  if (!a?.sessionId) return 'У агента ещё нет сессии: он не начинал работу'
  if (!/^[\w-]+$/.test(a.sessionId)) return 'Странный номер сессии, открывать не буду'
  if (!existsSync(room.cwd)) return 'Папка проекта не найдена'
  // номер сессии проверен, папка передаётся как рабочая папка процесса — в команду ничего не склеивается
  if (a.h === 'ds') {
    if (process.platform === 'darwin' && existsSync('/Applications/DeepSeek Harness.app')) {
      spawn('open', ['-a', 'DeepSeek Harness', room.cwd], { cwd: room.cwd, detached: true, stdio: 'ignore' }).unref()
      return ''
    }
    const appExe = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
    if (existsSync(appExe)) {
      spawn(appExe, [room.cwd], { cwd: room.cwd, detached: true, stdio: 'ignore' }).unref()
      return ''
    }
  }
  const argv = a.h === 'codex' ? ['codex', 'resume', a.sessionId] : a.h === 'ag' ? [agy?.cmd || 'agy', '--conversation', a.sessionId] : a.h === 'ds' ? ['dsh', '--profile', 'headless', '--session-id', a.sessionId] : ['claude', '--resume', a.sessionId]
  const opts = { cwd: room.cwd, detached: true, stdio: 'ignore' as const }
  if (process.platform === 'win32') {
    const wt = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'wt.exe')
    if (existsSync(wt)) spawn(wt, ['-d', '.', 'cmd', '/k', ...argv], opts).unref()
    else {
      // у «start» первый аргумент в кавычках — заголовок окна. Без кавычек Windows искал программу «Artel» и падал.
      // Номер сессии проверен выше (только буквы, цифры, дефис), путь к программе берём в кавычки
      const line = argv.map((x, i) => (i === 0 ? `"${x}"` : x)).join(' ')
      spawn('cmd.exe', ['/d', '/c', `start "Artel" cmd /k ${line}`], { ...opts, windowsVerbatimArguments: true, windowsHide: true }).unref()
    }
  } else if (process.platform === 'darwin') {
    const sh = `cd ${JSON.stringify(room.cwd)} && ${argv.map((x) => JSON.stringify(x)).join(' ')}`
    spawn('osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(sh)}`, '-e', 'tell application "Terminal" to activate'], opts).unref()
  } else spawn('x-terminal-emulator', ['-e', ...argv], opts).unref()
  return ''
}

/* ---------- связь с окном ---------- */
function wire() {
  const versions = Promise.all([versionAsync(claude), versionAsync(codex), versionAsync(ds)])
  ipcMain.handle('env', async (): Promise<Env> => {
    const [cv, xv, dv] = await versions
    return {
      claude: claude?.cmd || null,
      claudeVersion: cv,
      codex: codex?.cmd || null,
      codexVersion: xv,
      codexModel: cx.model,
      codexEffort: cx.effort,
      agy: agy?.cmd || null,
      agyVersion: agyVersion(),
      ds: ds?.cmd || null,
      dsVersion: dv ? `dsh ${dv.replace(/^dsh\s+/i, '')}` : ds ? 'dsh' : '',
      dsModel: dc.model,
      nick: settings.nick,
      platform: process.platform
    }
  })
  ipcMain.handle('limits', () => limits)
  ipcMain.handle('fresh', (_e, id: string, a: string) => engines.get(id)?.fresh(a))
  ipcMain.handle('freshAll', (_e, id: string) => engines.get(id)?.freshAll())
  ipcMain.handle('settings', () => settings)
  ipcMain.handle('rooms', () => summaries())
  ipcMain.handle('room', (_e, id: string) => { const r = engines.get(id)?.room; return r ? { ...r, raw: {} } : null })
  ipcMain.handle('skills', () => readSkills())
  ipcMain.handle('hq', () => {
    try {
      return JSON.parse(readFileSync(path.join(dataDir(), 'hq.json'), 'utf8'))
    } catch {
      return { tasks: [], notes: [] }
    }
  })
  ipcMain.handle('hqSave', (_e, data: unknown) => {
    try {
      writeFileSync(path.join(dataDir(), 'hq.json'), JSON.stringify(data, null, 2))
      return true
    } catch {
      return false
    }
  })
  ipcMain.handle('setSkill', (_e, name: string, p: { mode?: string; agents?: string[] }) => {
    if (typeof name !== 'string' || !name || name.length > 120) return readSkills()
    const prefs = (settings.skillPrefs ||= {})
    const cur = { ...(prefs[name] || {}) }
    if (p?.mode && ['auto', 'always', 'off'].includes(p.mode)) cur.mode = p.mode as Skill['mode']
    if (Array.isArray(p?.agents)) cur.agents = p.agents.filter((h) => ['claude', 'codex', 'ag', 'ds'].includes(h))
    if (cur.mode === 'auto') delete cur.mode
    if (cur.agents && cur.agents.length === 4) delete cur.agents
    if (cur.mode || cur.agents) prefs[name] = cur
    else delete prefs[name]
    saveSettings()
    skillCache.at = 0 // командам — свежие настройки сразу
    return readSkills()
  })
  ipcMain.handle('pickFolder', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'], title: 'Папка проекта для артели' })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle('setNick', (_e, nick: string) => {
    settings.nick = String(nick || 'ты').slice(0, 20)
    saveSettings()
    return settings.nick
  })
  ipcMain.handle('start', (_e, o: StartOptions) => startRoom(o))
  ipcMain.handle('send', (_e, id: string, text: string, interrupt: boolean, extra?: { images?: string[]; reply?: { id: string; who: string; text: string } }) => engines.get(id)?.userMessage(String(text), !!interrupt, undefined, extra))
  wireRest()
}

/** Создать командный чат и дать старосте задачу */
function startRoom(o: StartOptions): string {
    if (!existsSync(o.cwd)) throw new Error('Папка не найдена')
    const id = 'r' + Date.now().toString(36)
    const agents = makeAgents(o, ctx)
    const room: Room = {
      id,
      title: o.text.length > 48 ? o.text.slice(0, 46) + '…' : o.text,
      cwd: o.cwd,
      mode: o.mode,
      members: Object.keys(agents),
      agents,
      msgs: [],
      tl: [],
      raw: {},
      plan: [],
      turn: 0,
      max: o.budget === 'max' ? 80 : 50,
      paused: false,
      phase: 'idle',
      access: o.access || 'edits',
      talk: o.talk && ['quick', 'debate', 'redteam', 'delphi'].includes(o.talk) ? o.talk : 'debate',
      mcp: !!o.mcp,
      noLead: !agents.lead || undefined,
      created: Date.now(),
      updated: Date.now()
    }
    settings.recent = [o.cwd, ...settings.recent.filter((x) => x !== o.cwd)].slice(0, 6)
    saveSettings()
    const eng = new RoomEngine(room, ctx)
    engines.set(id, eng)
    eng.start(o.text, o.images)
    return id
}

function wireRest() {
  // в общем чате команду на ПК разрешает только хозяин этого ПК
  ipcMain.handle('perm', (_e, id: string, msgId: string, yes: boolean) => {
    const eng = engines.get(id)
    const m = eng?.room.msgs.find((x) => x.id === msgId)
    const owner = eng?.room.agents[m?.a || '']?.owner
    if (eng?.room.shared && owner && owner !== settings.nick) return `Это команда на ПК ${owner}: разрешить её может только он`
    return eng?.permission(msgId, yes)
  })
  ipcMain.handle('permAll', (_e, id?: string) => (id ? [engines.get(id)] : [...engines.values()]).forEach((e) => e?.permAll(e.room.shared ? settings.nick : undefined)))
  ipcMain.handle('setAccess', (_e, id: string, access: string) => ['ask', 'edits', 'full'].includes(access) && engines.get(id)?.setAccess(access as any))
  ipcMain.handle('setMcp', (_e, id: string, on: boolean) => engines.get(id)?.setMcp(!!on))
  ipcMain.handle('setQuiet', (_e, id: string, on: boolean) => engines.get(id)?.setQuiet(!!on))
  ipcMain.handle('escalate', (_e, id: string) => engines.get(id)?.escalate())
  ipcMain.handle('audit', (_e, id: string, url?: string) => {
    const u = typeof url === 'string' && /^(https?:\/\/|localhost|127\.0\.0\.1)/i.test(url) ? (/^https?:/i.test(url) ? url : 'http://' + url) : undefined
    return engines.get(id)?.runAudit(u).then(() => true)
  })
  ipcMain.handle('fixAudit', (_e, id: string, msgId: string) => engines.get(id)?.fixAudit(msgId))
  // откат к контрольной точке: сначала снимок «перед откатом», чтобы и откат можно было отменить
  ipcMain.handle('restore', (_e, id: string, cp: string) => {
    const eng = engines.get(id)
    if (!eng || !SAFE_ID.test(id)) return 'Чат не найден'
    if (isGuest(id)) return 'В общем чате откат делает хозяин чата'
    if ([...Object.values(eng.room.agents)].some((a) => a.status === 'work') && !eng.room.paused) return 'Сначала останови команду: агенты сейчас правят файлы'
    const target = eng.room.checkpoints?.find((c) => c.id === cp)
    if (!target) return 'Точка не найдена'
    eng.checkpoint(`перед откатом к «${target.label}»`)
    const r = restore(eng.room.cwd, path.join(dataDir(), 'checkpoints', id), cp)
    if (!r) return 'Не удалось откатить'
    eng.note(`Проект возвращён к точке «${target.label}»: восстановлено файлов ${r.restored}, удалено появившихся позже ${r.removed}. Состояние до отката тоже сохранено точкой`)
    return ''
  })
  ipcMain.handle('answer', (_e, id: string, msgId: string, text: string) => engines.get(id)?.answer(String(msgId), String(text || '').slice(0, 4000)))
  ipcMain.handle('pending', () => pending())
  /** Шаги агента для его окна: сырые события берутся по запросу, а не с каждым обновлением чата */
  ipcMain.handle('raw', (_e, id: string, agent: string) => engines.get(id)?.room.raw[agent] || [])
  /** Снимок агента как картинка (только из папки снимков Artel) */
  ipcMain.handle('shot', (_e, file: string) => {
    try {
      const f = path.resolve(String(file))
      const rel = path.relative(path.resolve(shotsDir()), f)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !/\.jpg$/i.test(f)) return ''
      return 'data:image/jpeg;base64,' + readFileSync(f).toString('base64')
    } catch {
      return ''
    }
  })
  /** Своя аватарка: маленькая картинка (до ~80 КБ), видна в чате и у друга в общем чате */
  ipcMain.handle('setAvatar', (_e, data: string | null) => {
    if (data === null) delete settings.avatar
    else if (typeof data === 'string' && /^data:image\/(png|jpeg|webp);base64,[\w+/=]+$/.test(data) && data.length < 120_000) settings.avatar = data
    saveSettings()
    return settings.avatar || ''
  })
  ipcMain.handle('addAgent', (_e, id: string, h: string, model: string, effort: string) => engines.get(id)?.addAgent(String(h), String(model || ''), String(effort || 'medium')))
  /** Название, группа и архив чата — только у себя, на работу команды не влияют */
  ipcMain.handle('roomMeta', (_e, id: string, p: { title?: string; group?: string | null; archived?: boolean }) => {
    const room = engines.get(id)?.room
    if (!room || !p) return
    if (typeof p.title === 'string' && p.title.trim()) (room.title = p.title.trim().slice(0, 80)), (room.renamed = true)
    if (p.group === null || p.group === '') delete room.group
    else if (typeof p.group === 'string') room.group = p.group.trim().slice(0, 40)
    if (typeof p.archived === 'boolean') room.archived = p.archived || undefined
    saveRoom(room)
    send('rooms', summaries())
    send('room', room)
  })
  /** Пригласить друга в этот чат: репозиторий на GitHub + код приглашения */
  ipcMain.handle('invite', (_e, id: string) => doInvite(id))
  ipcMain.handle('join', (_e, code: string, parent: string, allowFull: boolean) => doJoin(code, parent, allowFull))
  ipcMain.handle('relay', (_e, url?: string) => {
    if (typeof url === 'string') {
      const u = url.trim().replace(/\/+$/, '')
      if (u && !/^https?:\/\/[\w.-]+(:\d+)?$/.test(u)) return { error: 'Адрес выглядит как https://artel-relay.имя.workers.dev' }
      settings.relay = u
      saveSettings()
    }
    return { relay: relayUrl() }
  })
}

/** Пригласить друга в чат: проект — в приватный репозиторий GitHub, чату — код приглашения */
async function doInvite(id: string): Promise<{ code?: string; error?: string }> {
    const eng = engines.get(id)
    const room = eng?.room
    if (!room || room.dm || isGuest(id)) return { error: 'Пригласить можно в командный чат, который ведёшь ты' }
    if (room.shared) return { code: room.shared.code }
    const relay = relayUrl()
    if (!relay) return { error: 'relay' }
    const say = (t: string) => send('inviteNote', t)
    const repo = await ensureRepo(room.cwd, settings.nick, say)
    if ('error' in repo) return { error: repo.error }
    const key = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')
    room.shared = { role: 'host', code: newCode(), key, relay, repo: repo.repo, url: repo.url, base: repo.base, host: settings.nick, peers: [] }
    eng.note(`Общий чат: проект в приватном репозитории ${repo.repo} на GitHub. Код приглашения для друга: ${room.shared.code}`)
    startHost(room, bridgeDeps)
    pushRoom(room)
    return { code: room.shared.code }
}

/** Войти в общий чат друга по коду: проект скачается в выбранную папку */
function doJoin(code: string, parent: string, allowFull: boolean): { id?: string; error?: string } {
    code = String(code || '').trim().toUpperCase().replace(/^([A-Z2-9]{4})([A-Z2-9]{4})$/, '$1-$2')
    if (!CODE_RE.test(code)) return { error: 'Код выглядит как ABCD-EFGH' }
    const relay = relayUrl()
    if (!relay) return { error: 'relay' }
    if (!parent || !existsSync(parent)) return { error: 'Выбери папку, куда скачать проект' }
    const dup = [...engines.values()].find((e) => e.room.shared?.role === 'guest' && e.room.shared.code === code)
    if (dup) return { id: dup.room.id }
    const id = 'g' + Date.now().toString(36)
    const t = new Date().toTimeString().slice(0, 5)
    const room: Room = { id, title: 'Общий чат ' + code, cwd: '', mode: 'shared', members: [], agents: {}, msgs: [{ id: 'j1', t: 'ev', time: t, ico: 'users', h: 'Подключаюсь к общему чату. Как только хозяин будет в сети, здесь появится вся переписка, а проект скачается к тебе' }], tl: [], raw: {}, plan: [], turn: 0, max: 0, paused: false, phase: 'idle', shared: { role: 'guest', code, relay, parent, allowFull: !!allowFull }, created: Date.now(), updated: Date.now() }
    startGuest(room, bridgeDeps)
    pushRoom(room)
    return { id }
}

/** Проверка моста без лимитов и без GitHub: ARTEL_BRIDGETEST="host|папка" или "guest|папка".
 *  Нужны ARTEL_RELAY (локальный сервер: npx wrangler dev в relay), ARTEL_TEST_ORIGIN (голый git-репозиторий), у гостя ARTEL_FAKE_AGENT=1 */
function bridgetest() {
  const spec = process.env.ARTEL_BRIDGETEST
  if (!spec || !win) return
  const [role, dir] = spec.split('|')
  const log: string[] = []
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const ok = (name: string, v: any) => log.push(`${v ? 'ОК ' : 'ОШИБКА '} ${name}`)
  const done = (extra = '') => (writeFileSync(path.join(dir, role + '-report.txt'), log.join('\n') + extra), setTimeout(() => app.quit(), 500))
  // окно под другим окном не перерисовывается: перед снимком выводим его вперёд
  const shot = async (n: string) => (win!.show(), win!.focus(), await wait(800), writeFileSync(path.join(dir, role + '-' + n + '.png'), (await win!.capturePage()).toPNG()))
  const until = async (fn: () => any, ms: number) => {
    for (let t = 0; t < ms; t += 500) {
      if (fn()) return true
      await wait(500)
    }
    return false
  }
  win.webContents.on('console-message', (e: any) => { if (e.level === 'error' || e.level === 3) log.push('КОНСОЛЬ ' + (e.message || '').slice(0, 300)) })
  win.webContents.once('did-finish-load', async () => {
    try {
      await wait(2500)
      if (role === 'host') {
        const proj = path.join(dir, 'host-project')
        mkdirSync(proj, { recursive: true })
        writeFileSync(path.join(proj, 'index.html'), '<h1>Проект хозяина</h1>\n')
        const id = 'rbt' + Date.now().toString(36)
        const agents = makeAgents({ text: '', cwd: proj, mode: 'auto', workers: ['claude'], watch: false, budget: 'eco' }, ctx)
        const room: Room = { id, title: 'Проверка моста', cwd: proj, mode: 'auto', members: Object.keys(agents), agents, msgs: [], tl: [], raw: {}, plan: [], turn: 0, max: 20, paused: false, phase: 'idle', access: 'edits', created: Date.now(), updated: Date.now() }
        const eng = new RoomEngine(room, ctx)
        engines.set(id, eng)
        pushRoom(room)
        const inv = await doInvite(id)
        ok('приглашение создано: ' + (inv.code || inv.error), inv.code)
        if (!inv.code) return done()
        writeFileSync(path.join(dir, 'code.txt'), inv.code)
        await win!.webContents.executeJavaScript(`ui.open('${id}')`)
        ok('хозяин на связи с сервером', await until(() => room.shared?.online, 15000))
        ok('друг подключился, его агенты в команде', await until(() => Object.values(room.agents).some((a) => a.owner !== settings.nick), 60000))
        const friend = Object.values(room.agents).find((a) => a.owner !== settings.nick)!
        log.push('агенты друга: ' + Object.values(room.agents).filter((a) => a.owner !== settings.nick).map((a) => a.id).join(', '))
        eng.userMessage(`@${friend.id} создай файл guest.txt с приветом`, false)
        ok('ответ агента друга пришёл в чат', await until(() => room.msgs.some((m) => m.t === 'm' && m.a === friend.id), 90000))
        ok('ветка друга влита в проект хозяина', await until(() => existsSync(path.join(proj, 'guest.txt')), 30000))
        ok('ход работы агента друга виден у хозяина', room.tl.some((e) => e.a === friend.id))
        ok('сообщение друга видно с его ником', await until(() => room.msgs.some((m) => m.t === 'me' && m.by === 'vasya'), 60000))
        await wait(1500)
        await win!.webContents.executeJavaScript(`ui.invite()`)
        await wait(800)
        await shot('invite')
        writeFileSync(path.join(dir, 'host-finished.txt'), '1')
        return done('\nсообщения: ' + room.msgs.map((m) => `[${m.t}${m.a ? ' ' + m.a : ''}] ${m.h.slice(0, 120)}`).join('\n'))
      }
      // гость
      ok('код от хозяина получен', await until(() => existsSync(path.join(dir, 'code.txt')), 120000))
      const code = readFileSync(path.join(dir, 'code.txt'), 'utf8').trim()
      const parent = path.join(dir, 'guest-projects')
      mkdirSync(parent, { recursive: true })
      const j = doJoin(code, parent, false)
      ok('вход по коду: ' + (j.id || j.error), j.id)
      if (!j.id) return done()
      await win!.webContents.executeJavaScript(`ui.open('${j.id}')`)
      const room = engines.get(j.id)!.room
      ok('переписка хозяина пришла', await until(() => room.msgs.length > 2, 30000))
      ok('проект скачан к гостю', await until(() => room.cwd && existsSync(path.join(room.cwd, 'index.html')), 60000))
      ok('гость видит агентов команды', Object.keys(room.agents).length > 1)
      engines.get(j.id)!.userMessage('@claude2 и ещё раз привет от гостя', false)
      ok('своё сообщение вернулось от хозяина', await until(() => room.msgs.some((m) => m.t === 'me' && m.by === 'vasya'), 30000))
      await until(() => existsSync(path.join(dir, 'host-finished.txt')), 150000)
      await wait(2500)
      ok('у гостя обновилась основная копия (git pull)', existsSync(path.join(room.cwd, 'guest.txt')))
      await shot('chat')
      return done()
    } catch (e: any) {
      log.push('СБОЙ ' + (e?.stack || e))
      done()
    }
  })
}

/** Служебные снимки интерфейса без запуска агентов: ARTEL_SNAP="папка для снимков" */
function snaps() {
  const dir = process.env.ARTEL_SNAP
  if (!dir || !win) return
  const shot = async (name: string, js = '', wait = 1500) => {
    if (js) await win!.webContents.executeJavaScript(js)
    win!.show()
    win!.focus()
    win!.webContents.invalidate() // свежий кадр, а не закэшированный
    await new Promise((r) => setTimeout(r, wait))
    writeFileSync(path.join(dir, name + '.png'), (await win!.webContents.capturePage()).toPNG())
  }
  /** Настоящий клик мышью по элементу (как пользователь), а не вызов функции в обход защиты окна */
  const click = async (sel: string, wait = 700) => {
    const r = await win!.webContents.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect();return {x:Math.round(b.left+b.width/2),y:Math.round(b.top+b.height/2)}})()`)
    if (!r) return log.push(`нет элемента ${sel}`)
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp'] as const) win!.webContents.sendInputEvent({ type, x: r.x, y: r.y, button: 'left', clickCount: 1 })
    await new Promise((res) => setTimeout(res, wait))
  }
  const state = (js: string) => win!.webContents.executeJavaScript(js)
  const log: string[] = []
  win.webContents.once('did-finish-load', async () => {
    await shot('1-home', '', 2500)
    // волна «команда закончила»: три кадра по ходу
    await shot('1w-wave-a', 'ui.finishWave()', 150)
    await shot('1w-wave-b', '', 100)
    await shot('1w-wave-c', '', 100)
    // 3D-граф «Космос»: только если в данных есть тестовый чат rmgraph01 (копия проекта во временной папке)
    if (await state(`!!document.querySelector('[data-room="rmgraph01"]')`).catch(() => false)) {
      await state(`ui.open('rmgraph01')`)
      await state(`ui.openGraph()`)
      await shot('g1-graph', '', 9000)
      await state(`ui.graphTest('src/main/index.ts','edit','Claude'); ui.graphTest('src/renderer/graph.ts','read','Codex'); ui.graphTest('src/shared/types.ts','read','Codex')`)
      await shot('g2-hot', '', 1800)
      await state(`ui.graphZoom(1.8)`)
      await shot('g3-zoom', '', 1500)
      await state(`ui.closeGraph()`)
    }
    // вкладка «Город»: только если в данных есть хотя бы один командный чат
    const townRooms = [...engines.values()].map((e) => e.room).filter((r) => !r.dm && !r.archived)
    if (townRooms.length) {
      // для тестовых комнат town_* в режиме снимков возвращаем живые статусы (loadRooms ставит их на паузу при старте)
      let touched = false
      for (const r of townRooms) {
        if (!r.id.startsWith('town_')) continue
        touched = true
        if (r.phase !== 'done' && r.phase !== 'idle') r.paused = false
        for (const a of Object.values(r.agents)) {
          if (a.status === 'stopped') (a.status = 'work'), (a.doing = a.role || 'работает над задачей')
        }
      }
      if (touched) send('rooms', summaries())
      await click('#townRow', 800)
      await shot('t1-town', '', 5000)
      const pickRoom = townRooms.find((r) => r.id === 'town_work') || townRooms.find((r) => r.phase === 'working' && !r.shared?.role) || townRooms[0]
      await state(`ui.townFocus(${JSON.stringify(pickRoom.id)}, true)`)
      await shot('t2-house', '', 1400)
      await click('#townCard .town-c-ag', 900)
      log.push('город — карточка агента открыта: ' + (await state(`document.getElementById('townAgentCard').classList.contains('on')`)))
      await shot('t3-agent', '', 1000)
      await click('#townAgentCard .town-a-drawer', 700)
      log.push('город — окно агента открыто: ' + (await state(`document.getElementById('drawer').classList.contains('on')`)))
      await state(`ui.closeDrawer()`)
      await new Promise((r) => setTimeout(r, 400))
      await state(`ui.townHQ('board')`)
      await shot('t5-hq-board', '', 900)
      await click('[data-htab="chat"]', 700)
      await shot('t6-hq-chat', '', 900)
      await click('[data-hact="close"]', 400)
      await click('[data-tf="friend"]', 1200)
      log.push('город — фильтр Друга активен: ' + (await state(`document.querySelector('[data-tf="friend"]')?.classList.contains('on')`)))
      await shot('t4-friend', '', 1500)
      // проверка утечек: открыть-закрыть вкладку 10 раз
      for (let i = 0; i < 10; i++) {
        await state(`ui.home()`)
        await state(`ui.town()`)
      }
      await state(`ui.home()`)
      log.push('город — 10 циклов открытия/закрытия без сбоев: ok')
    }
    await click('[data-room="rmx1iprj6"] .row')
    log.push('чат открыт: ' + (await state(`!document.getElementById('chat').classList.contains('hidden')`)))
    await shot('2-chat')
    await click('.planbar-h')
    log.push('план раскрыт, этапы: ' + (await state(`[...document.querySelectorAll('.stages li')].map((e)=>e.className+':'+e.textContent).join(', ')`)))
    await shot('2b-plan')
    await click('.planbar-h')
    await click('[data-click="ui.toggleTL()"]')
    log.push('ход работы открыт: ' + (await state(`document.getElementById('tl').classList.contains('on')`)))
    await click('#tl .ev')
    log.push('подробности события: ' + (await state(`!!document.querySelector('#tl .ev .det')`)))
    await shot('3-timeline')
    await click('#tl .icbtn')
    log.push('ход работы закрыт: ' + !(await state(`document.getElementById('tl').classList.contains('on')`)))
    await click('#members [data-ag="codex"]')
    log.push('окно агента открыто: ' + (await state(`document.getElementById('drawer').classList.contains('on')`)))
    await shot('4a-steps', '', 1800)
    log.push('окно агента: ' + (await state(`(()=>{const d=document.getElementById('drawer');const cs=getComputedStyle(d);const b=d.getBoundingClientRect();return [d.className,cs.transform,cs.opacity,cs.visibility,Math.round(b.left),Math.round(b.width),(document.getElementById('dBody')||{}).innerHTML?.length,document.querySelectorAll('.steps .st').length].join(' | ')})()`)))
    await click('#drawer .tab:nth-child(4)')
    log.push('вкладка модели: ' + (await state(`!!document.querySelector('#drawer .lims')`)))
    await shot('4-drawer')
    await click('#drawer .d-x')
    log.push('окно агента закрыто крестиком: ' + !(await state(`document.getElementById('drawer').classList.contains('on')`)))
    await click('[data-click="ui.rules()"]')
    log.push('правила открыты: ' + (await state(`document.getElementById('mw').classList.contains('on')`)))
    await click('#mw .m-foot .btn')
    log.push('правила закрыты: ' + !(await state(`document.getElementById('mw').classList.contains('on')`)))
    await state(`ui.closeModal()`)
    await click('.new-btn')
    log.push('чипов на старте: ' + (await state(`document.querySelectorAll('.pick').length`)))
    await shot('5-home-empty', '', 600)
    await state(`document.getElementById('pop').classList.remove('on')`)
    await click('.pick-add')
    log.push('после клика «+»: ' + (await state(`document.getElementById('pop').className + ' ' + document.querySelectorAll('#pop .add-prog').length + ' ' + JSON.stringify(document.querySelector('.pick-add').getBoundingClientRect())`)))
    await click('#pop .add-prog:nth-child(2)', 500)
    await shot('5a-add-pop', '', 600)
    await click('#pop .add-go')
    await click('.pick-add')
    await click('#pop .add-prog:nth-child(1)', 500)
    await click('#pop .add-go')
    log.push('чипы: ' + (await state(`[...document.querySelectorAll('.pick-t')].map((e)=>e.textContent).join(' | ')`)))
    await shot('5b-add-done', '', 600)
    // кнопка «Настройки»: сворачивает и раскрывает папку, старосту, дозорного и режим
    const setH = `Math.round(document.getElementById('composerSet').getBoundingClientRect().height)`
    await state(`ui.toggleSet(true)`)
    await click('#setBtn', 500)
    log.push('настройки свёрнуты, высота: ' + (await state(setH)))
    await shot('5c-set-closed', '', 400)
    await click('#setBtn', 500)
    log.push('настройки раскрыты, высота: ' + (await state(setH)))
    await shot('5d-set-open', '', 400)
    // много агентов: нижняя строка не переносится, ряд уезжает вбок с затуханием края
    for (const n of [3, 1]) {
      await click('.pick-add')
      await click(`#pop .add-prog:nth-child(${n})`, 400)
      await click('#pop .add-go')
    }
    log.push('ряд агентов: ' + (await state(`(()=>{const p=document.getElementById('picks');return [p.className,p.scrollWidth,p.clientWidth,Math.round(document.querySelector('.composer-bot').getBoundingClientRect().height)].join(' ')})()`)))
    await shot('5e-many', '', 500)
    for (let i = 0; i < 2; i++) await click('.pick-x', 300)
    await click('.pick-x')
    log.push('после удаления: ' + (await state(`[...document.querySelectorAll('.pick-t')].map((e)=>e.textContent).join(' | ')`)))
    await click('#friendsRow', 1200)
    await shot('8-friends', '', 600)
    await state(`ui.setTheme('cosmos'); ui.home()`)
    await shot('9-cosmos', '', 2500)
    await click('.new-btn')
    await click('[data-pop]')
    await click('#pop .opt2:nth-of-type(2)', 1500)
    log.push('тема сменилась: ' + (await state(`localStorage.getItem('artel.theme')`)))
    await shot('6-themes')
    await state(`localStorage.setItem('artel.theme','nebula')`)
    // окно «Скиллы»: режим «Всегда», доступ Codex, «Выкл»
    await click('[data-click="ui.closeThemes()"]', 600)
    await click('[data-room="rmx1iprj6"] .row', 1200)
    await click('.mem-add', 600)
    await shot('10-mem-add', '', 400)
    await state(`document.getElementById('pop').classList.remove('on')`)
    await state(`ui.chatMenu(document.querySelector('.row-more'), document.querySelector('.row-w').dataset.room)`)
    await shot('11-chat-menu', '', 400)
    await state(`document.getElementById('pop').classList.remove('on')`)
    await click('#skillsRow', 1200)
    await click('.sk:nth-child(1) .sk-seg button:nth-child(2)', 900)
    await click('.sk:nth-child(2) .sk-ag.codex', 900)
    await click('.sk:nth-child(3) .sk-seg button:nth-child(3)', 900)
    log.push('скиллы: ' + JSON.stringify(settings.skillPrefs || {}))
    await shot('7-skills', '', 600)
    writeFileSync(path.join(dir, 'clicks.txt'), log.join('\n'))
    app.quit()
  })
}

/** Служебная самопроверка: ARTEL_SELFTEST="папка|задача", снимки окна в ARTEL_SHOTS */
function selftest() {
  const spec = process.env.ARTEL_SELFTEST
  if (!spec || !win) return
  const [cwd, text] = spec.split('|')
  const shots = process.env.ARTEL_SHOTS || cwd
  win.webContents.once('did-finish-load', async () => {
    await new Promise((r) => setTimeout(r, 1500))
    // ARTEL_NOLEAD=1 — чат без старосты; модели исполнителей можно задать ARTEL_MODELS='{"claude":{"model":"haiku"}}'
    const noLead = !!process.env.ARTEL_NOLEAD
    let models: StartOptions['models'] = {}
    try { models = JSON.parse(process.env.ARTEL_MODELS || '{}') } catch {}
    if (noLead) models = { ...models, lead: { model: 'none' } }
    const id = startRoom({ text, cwd, mode: 'auto', workers: (process.env.ARTEL_WORKERS || 'claude,codex').split(','), watch: !noLead, budget: 'eco', models })
    await win!.webContents.executeJavaScript(`ui.open('${id}').then(()=>ui.toggleTL())`)
    let n = 0
    const started = Date.now()
    const timer = setInterval(async () => {
      const room = engines.get(id)!.room
      try {
        const img = await win!.webContents.capturePage()
        writeFileSync(path.join(shots, `shot-${String(++n).padStart(2, '0')}.png`), img.toPNG())
      } catch {}
      const limit = Number(process.env.ARTEL_TIMEOUT || 900) * 1000
      // без старосты этапа «готово» нет: заканчиваем, когда все агенты ответили и никто больше не работает
      const quiet = room.noLead && Date.now() - started > 40_000 && !Object.values(room.agents).some((a) => a.status === 'work')
      if (room.phase === 'done' || quiet || Date.now() - started > limit) {
        clearInterval(timer)
        writeFileSync(path.join(shots, 'room.json'), JSON.stringify(room, null, 2))
        setTimeout(() => app.quit(), 1500)
      }
    }, 15000)
  })
}

/** Проверка новых окон без агентов: ARTEL_UITEST="папка снимков" (вместе с ARTEL_DATA — отдельная копия данных).
 *  Подбрасывает вопросы и запрос разрешения в чат на паузе и проходит интерфейс настоящими кликами и клавишами. */
function uitest() {
  const dir = process.env.ARTEL_UITEST
  if (!dir || !win) return
  const wc = win.webContents
  const log: string[] = []
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const state = (js: string) => wc.executeJavaScript(js)
  // снимок всего окна вместе со встроенным браузером (он отдельный слой поверх интерфейса)
  const shot = async (name: string) => (await wait(700), writeFileSync(path.join(dir, name + '.png'), (await win!.capturePage()).toPNG()))
  const at = (sel: string) => state(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect();return {x:Math.round(b.left+b.width/2),y:Math.round(b.top+b.height/2),l:Math.round(b.left),r:Math.round(b.right)}})()`)
  const click = async (sel: string) => {
    await state(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({block:'nearest'})`)
    await wait(150)
    const r = await at(sel)
    if (!r) return log.push(`НЕТ элемента ${sel}`)
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp'] as const) wc.sendInputEvent({ type, x: r.x, y: r.y, button: 'left', clickCount: 1 })
    await wait(500)
  }
  const dragX = async (sel: string, dx: number) => {
    const r = await at(sel)
    if (!r) return log.push(`НЕТ элемента ${sel}`)
    log.push(`  под мышью у ${sel}: ${await state(`(()=>{const e=document.elementFromPoint(${r.x},${r.y});return e?e.tagName+'.'+e.className:'ничего'})()`)}`)
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y })
    wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= 8; i++) (wc.sendInputEvent({ type: 'mouseMove', x: r.x + Math.round((dx * i) / 8), y: r.y, button: 'left' }), await wait(30))
    wc.sendInputEvent({ type: 'mouseUp', x: r.x + dx, y: r.y, button: 'left', clickCount: 1 })
    await wait(400)
  }
  const type = async (s: string) => {
    for (const ch of s) (wc.sendInputEvent({ type: 'char', keyCode: ch }), await wait(25))
    await wait(300)
  }
  const key = async (k: string) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode: k })
    wc.sendInputEvent({ type: 'keyUp', keyCode: k })
    await wait(400)
  }
  const check = async (name: string, js: string) => log.push(`${(await state(js)) ? 'ОК ' : 'ОШИБКА '} ${name}`)
  wc.once('did-finish-load', async () => {
    try {
      await wait(2500)
      const eng = [...engines.values()].find((e) => !e.room.dm && e.room.agents.codex && e.room.phase !== 'done')
      if (!eng) return log.push('нет командного чата с Codex')
      const r = eng.room
      r.paused = true // агенты не запускаются: ответы только встают в очередь
      const t = new Date().toTimeString().slice(0, 5)
      r.msgs.push({ id: 'qa1', t: 'ask', a: 'codex', time: t, h: 'Цитаты брать только русские или можно переводы зарубежных авторов?', askState: 'open', options: ['Только русские', 'Можно переводы'] })
      r.msgs.push({ id: 'qa2', t: 'ask', a: 'lead', time: t, h: 'Сайт будет только на ПК или нужна мобильная версия? От этого зависит, сколько задач раздам', askState: 'open' })
      if (r.agents.ag) r.msgs.push({ id: 'qp1', t: 'perm', a: 'ag', time: t, h: 'Хочу выполнить команду на твоём ПК. Без подтверждения не запускаю', cmd: 'npx serve . -l 5173', permState: 'ask' })
      pushRoom(r)
      await wait(1200)
      await check('окно «Нужно от тебя» открылось само', `document.getElementById('needs').classList.contains('on')`)
      const n = pending().length
      await check(`в окне ${n} пунктов`, `document.querySelectorAll('#needs .need').length===${n}`)
      await check('в боковой панели строка с числом', `!document.getElementById('needsRow').classList.contains('hidden')&&document.getElementById('needsN').textContent==='${n}'`)
      await shot('u1-home-needs')
      await click(`#chats [data-click="ui.open('${r.id}')"]`)
      await wait(800)
      state(`document.getElementById('msgs').scrollTop=1e9`)
      await check('карточка вопроса в чате', `!!document.querySelector('#feed .card.ask.open')`)
      await shot('u2-chat-ask')
      // ответ вариантом прямо из окна
      await click(`#needs [data-nid="qa1"] .ask-opts .btn`)
      await wait(600)
      log.push(`ответ Codex записан: ${r.msgs.find((m) => m.id === 'qa1')?.answer || 'НЕТ'}`)
      await check('вопрос Codex ушёл из окна', `!document.querySelector('#needs [data-nid="qa1"]')`)
      // ответ текстом: печатаем в поле и жмём Enter
      await click(`#needs [data-nid="qa2"] textarea`)
      await type('Нужна и мобильная')
      await key('Enter')
      await wait(600)
      log.push(`ответ старосте записан: ${r.msgs.find((m) => m.id === 'qa2')?.answer || 'НЕТ'}`)
      log.push(`отметка под ответом старосте (чат на паузе): ${r.msgs.filter((m) => m.t === 'me').pop()?.read}`)
      if (r.agents.ag) {
        await wait(800) // список в окне перестраивается после ответа
        await click(`#needs [data-nid="qp1"] .btn.pri`)
        await wait(500)
        log.push(`правило Antigravity: ${r.agents.ag.allowed.filter((x) => x.startsWith('command(')).join(', ') || 'НЕТ'}`)
      }
      await check(`в окне осталось ${pending().length}`, `document.querySelectorAll('#needs .need').length===${pending().length}`)
      await check('карточка в чате стала «отвечено»', `!document.querySelector('#feed .card.ask.open')&&!!document.querySelector('#feed .card.ask')`)
      await shot('u2b-answered')
      // «@»: подсказка, выбор стрелкой и Enter
      await click('#input')
      await type('@co')
      await check('подсказка «@» показана', `document.getElementById('mentionPop').classList.contains('on')`)
      await shot('u3-mention')
      await key('Enter')
      await type('глянь цитаты ')
      await type('@')
      await key('Down')
      await key('Enter')
      log.push(`текст в поле: «${await state(`document.getElementById('input').value`)}»`)
      log.push(`подпись: «${await state(`document.getElementById('toHint').textContent`)}»`)
      await shot('u4-to-hint')
      await state(`(()=>{const i=document.getElementById('input');i.value='';i.dispatchEvent(new Event('input'))})()`)
      // ширина панелей
      const w0 = await state(`document.querySelector('.side').getBoundingClientRect().width`)
      await dragX('.rs[data-resize="side"]', 90)
      const w1 = await state(`document.querySelector('.side').getBoundingClientRect().width`)
      log.push(`боковая панель: ${Math.round(w0)} → ${Math.round(w1)} px`)
      await click('#wsBtns [data-ws="tl"]')
      await wait(500)
      const t0 =await state(`document.getElementById('tl').getBoundingClientRect().width`)
      await dragX('.rs[data-resize="tl"]', -120)
      const t1 = await state(`document.getElementById('tl').getBoundingClientRect().width`)
      log.push(`«Ход работы»: ${Math.round(t0)} → ${Math.round(t1)} px`)
      await shot('u5-resized')
      await click('#tl .icbtn[aria-label="Закрыть"]')
      await click('#members [data-ag="codex"]')
      await wait(600)
      const d0 = await state(`document.getElementById('drawer').getBoundingClientRect().width`)
      await dragX('.rs[data-resize="drawer"]', -150)
      const d1 = await state(`document.getElementById('drawer').getBoundingClientRect().width`)
      log.push(`рабочее окно агента: ${Math.round(d0)} → ${Math.round(d1)} px`)
      await shot('u6-drawer-wide')
      log.push(`запомнено: ${await state(`['side','tl','drawer'].map(k=>k+'='+localStorage.getItem('artel.w.'+k)).join(' ')`)}`)
      await click('#drawer .d-x')
      const rs = await at('.rs[data-resize="side"]')
      wc.sendInputEvent({ type: 'mouseDown', x: rs.x, y: rs.y, button: 'left', clickCount: 2 })
      wc.sendInputEvent({ type: 'mouseUp', x: rs.x, y: rs.y, button: 'left', clickCount: 2 })
      await wait(400)
      log.push(`двойной клик вернул ширину: ${Math.round(await state(`document.querySelector('.side').getBoundingClientRect().width`))} px`)
      log.push(`очередь сообщений агентам (не запускались): ${r.paused ? 'чат на паузе' : 'ВНИМАНИЕ: не на паузе'}`)
      // --- рабочая панель: файлы, изменения, терминал, браузер ---
      await click('#wsBtns [data-ws="files"]')
      await wait(600)
      await check('файлы проекта показаны', `document.querySelectorAll('#tl .fnode').length>0`)
      await click('#tl .fnode:not(.dir)')
      await wait(500)
      await check('файл открылся с номерами строк', `!!document.querySelector('#tl .fview .ln')`)
      await shot('u7-files')
      await click('#wsSeg button:nth-child(5)')
      await wait(400)
      await click('#termIn')
      await type('node -v')
      await key('Enter')
      await wait(2500)
      log.push(`терминал: ${(await state(`document.getElementById('termOut').textContent`)).replace(/\s+/g, ' ').slice(0, 120)}`)
      await shot('u8-terminal')
      await click('#wsSeg button:nth-child(4)')
      await wait(500)
      await click('.bv-empty .btn')
      await wait(2500)
      const { browserTool, browserState } = await import('./tools')
      log.push(`положение браузера: ${JSON.stringify(browserState())}`)
      const pageText = await browserTool('browser_text', {})
      log.push(`браузер открыл проект, текст страницы: ${pageText.text.replace(/\s+/g, ' ').slice(0, 80)}`)
      const s1 = await browserTool('browser_screenshot', {})
      log.push(`снимок для агента: ${s1.image ? Math.round(s1.image.length / 1024) + ' КБ' : 'НЕТ'}`)
      await shot('u9-browser')
      // настоящий снимок экрана (как видит человек), чтобы убедиться, что страница реально видна в панели
      {
        const b = win!.getBounds()
        const ps = `Add-Type -AssemblyName System.Drawing; $bmp=New-Object Drawing.Bitmap ${b.width},${b.height}; $g=[Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen(${b.x},${b.y},0,0,$bmp.Size); $bmp.Save('${path.join(dir, 'u9-screen.png').replace(/'/g, "''")}')`
        win!.focus()
        await wait(600)
        await new Promise((res) => require('node:child_process').execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, res))
      }
      // мост для агентов: тот же вызов, что делает MCP-сервер агента
      const mf = browserMcpFile(r.id, 'codex')
      const cfg = JSON.parse(readFileSync(mf, 'utf8')).mcpServers.artel_browser
      const res = await fetch(cfg.env.ARTEL_BRIDGE, { method: 'POST', headers: { 'content-type': 'application/json', 'x-artel': cfg.env.ARTEL_TOKEN }, body: JSON.stringify({ name: 'browser_eval', args: { js: 'document.title' }, agent: 'codex', room: r.id }) }).then((x) => x.json())
      log.push(`мост агентов (browser_eval title): ${res.text}`)
      const bad = await fetch(cfg.env.ARTEL_BRIDGE, { method: 'POST', body: '{}' }).then((x) => x.status)
      log.push(`мост без ключа отклонён: ${bad === 403 ? 'да' : 'НЕТ, код ' + bad}`)
      await click('#wsSeg button:nth-child(2)')
      await wait(800)
      await shot('u10-changes')
      await click('#tl .icbtn[aria-label="Закрыть"]')
      // --- команды «/» и доступ ---
      await click('#input')
      await type('/')
      await check('список команд «/» показан', `document.querySelectorAll('#mentionPop .slash').length>10`)
      await shot('u11-slash')
      await key('Escape')
      await state(`(()=>{const i=document.getElementById('input');i.value='';i.dispatchEvent(new Event('input'))})()`)
      await click('#accessBtn')
      await shot('u12-access')
      await click('#pop .opt2:nth-of-type(3)')
      await wait(500)
      log.push(`доступ чата: ${r.access}`)
      // --- галерея тем ---
      await click('.side [data-pop]')
      await wait(900)
      await check('галерея тем с превью', `document.querySelectorAll('#themes canvas').length>=8`)
      await shot('u13-themes')
      await click('#themes .th-card:nth-child(2)')
      await wait(1500)
      await click('#themes .icbtn')
      await shot('u14-lanterns')
      await click('.side-tg')
      await wait(500)
      await check('боковая панель свернулась', `document.body.classList.contains('side-off')`)
      await shot('u15-side-off')
      await click('.side-tg')
    } catch (e: any) {
      log.push('СБОЙ: ' + e.message)
    } finally {
      writeFileSync(path.join(dir, 'uitest.txt'), log.join('\n'))
      app.quit()
    }
  })
}

/** Живая проверка цепочки (тратит немного лимитов): ARTEL_CHAINLIVE="папка-проекта|папка-итогов" */
function chainlive() {
  const spec = process.env.ARTEL_CHAINLIVE
  if (!spec || !win) return
  const [cwd, out] = spec.split('|')
  win.webContents.once('did-finish-load', async () => {
    const agents = makeAgents({ text: '', cwd, mode: 'auto', workers: ['claude', 'codex'], watch: false, budget: 'eco' }, ctx)
    const id = 'r' + Date.now().toString(36)
    const room: Room = { id, title: 'Проверка цепочки', cwd, mode: 'auto', members: Object.keys(agents), agents, msgs: [], tl: [], raw: {}, plan: [], turn: 0, max: 20, paused: false, phase: 'idle', access: 'edits', created: Date.now(), updated: Date.now() }
    const eng = new RoomEngine(room, ctx)
    engines.set(id, eng)
    await win!.webContents.executeJavaScript(`ui.open('${id}')`)
    eng.userMessage('@codex создай файл chain-check.txt с одной строкой «привет от Codex», потом @claude:ревьюер прочитай chain-check.txt и одной фразой скажи, всё ли верно', false)
    const t0 = Date.now()
    const timer = setInterval(() => {
      const ch = room.msgs.find((m) => m.t === 'chain')
      const done = ch?.steps?.every((s) => s.state === 'done' || s.state === 'fail') || room.msgs.some((m) => m.t === 'ev' && m.h.includes('Цепочка остановлена'))
      if (done || Date.now() - t0 > 300_000) {
        clearInterval(timer)
        writeFileSync(path.join(out, 'chain.json'), JSON.stringify({ steps: ch?.steps, msgs: room.msgs.map((m) => `[${m.t}] ${m.a || ''}: ${m.h}`), tok: Object.fromEntries(Object.values(agents).map((a) => [a.id, a.tok])), file: existsSync(path.join(cwd, 'chain-check.txt')) ? readFileSync(path.join(cwd, 'chain-check.txt'), 'utf8') : null }, null, 1))
        win!.capturePage().then((img) => writeFileSync(path.join(out, 'chain.png'), img.toPNG())).finally(() => setTimeout(() => app.quit(), 500))
      }
    }, 3000)
  })
}

/** Проверка аудита, контрольных точек, ролей и цепочек без агентов: ARTEL_FEATTEST="папка" (+ ARTEL_DATA с копией чатов) */
function feattest() {
  const dir = process.env.ARTEL_FEATTEST
  if (!dir || !win) return
  const wc = win.webContents
  const log: string[] = []
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const state = (js: string) => wc.executeJavaScript(js)
  const click = async (sel: string) => {
    await state(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({block:'nearest'})`)
    const r = await state(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect();return {x:Math.round(b.left+b.width/2),y:Math.round(b.top+b.height/2)}})()`)
    if (!r) return log.push('НЕТ элемента ' + sel)
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp'] as const) wc.sendInputEvent({ type, x: r.x, y: r.y, button: 'left', clickCount: 1 })
    await wait(500)
  }
  const type = async (s: string) => {
    for (const ch of s) (wc.sendInputEvent({ type: 'char', keyCode: ch }), await wait(20))
    await wait(300)
  }
  const key = async (k: string) => (wc.sendInputEvent({ type: 'keyDown', keyCode: k }), wc.sendInputEvent({ type: 'keyUp', keyCode: k }), await wait(400))
  const shot = async (n: string) => writeFileSync(path.join(dir, n + '.png'), (await win!.capturePage()).toPNG())
  const ok = (name: string, v: any) => log.push(`${v ? 'ОК ' : 'ОШИБКА '} ${name}`)
  wc.once('did-finish-load', async () => {
    try {
      await wait(2500)
      const eng = [...engines.values()].find((e) => !e.room.dm && e.room.agents.codex && staticSite(e.room.cwd))
      if (!eng) return log.push('нет чата с сайтом')
      const r = eng.room
      r.paused = true
      await click(`#chats [data-click="ui.open('${r.id}')"]`)
      await wait(800)
      // --- SEO-аудит командой /audit ---
      await click('#input')
      await type('/audit')
      await key('Escape')
      await key('Return')
      const t0 = Date.now()
      while (!r.msgs.some((m) => m.t === 'audit') && Date.now() - t0 < 90000) await wait(1000)
      const au = r.msgs.find((m) => m.t === 'audit')
      ok(`аудит прошёл за ${Math.round((Date.now() - t0) / 1000)} с: оценка ${au?.score}, слабых категорий ${au?.cats?.length}, проблем ${au?.issues?.length}`, au)
      await wait(800)
      await state(`document.getElementById('msgs').scrollTop=1e9`)
      await shot('f1-audit')
      await click('#feed .card.audit .btn.pri')
      await wait(500)
      ok('«Исправить» отправил задачу (чат на паузе — ждёт)', r.msgs.some((m) => m.t === 'me' && m.h.includes('SEO')))
      // --- контрольная точка и откат ---
      eng.checkpoint('тестовая точка')
      ok(`контрольная точка: ${r.checkpoints?.[0]?.files} файлов`, r.checkpoints?.length)
      const probe = path.join(r.cwd, 'artel-probe.txt')
      writeFileSync(probe, 'временный файл проверки')
      const err = await state(`window.artel.restore(${JSON.stringify(r.id)}, ${JSON.stringify(r.checkpoints![0].id)})`)
      ok(`откат: ${err || 'без ошибок'}, временный файл удалён`, !err && !existsSync(probe))
      ok('перед откатом сохранена новая точка', r.checkpoints!.length >= 2 && r.checkpoints![0].label.startsWith('перед откатом'))
      await click('#wsBtns [data-ws="changes"]')
      await wait(900)
      ok('точки видны во вкладке «Изменения»', await state(`document.querySelectorAll('#tl .cp').length>=2`))
      await shot('f2-checkpoints')
      await click('#tl .icbtn[aria-label="Закрыть"]')
      // --- роли ---
      await click('#input')
      await type('@codex:')
      ok('подсказка ролей', await state(`document.getElementById('mentionPop').textContent.includes('критик')`))
      await shot('f3-roles')
      await key('Return')
      log.push(`после выбора роли: «${await state(`document.getElementById('input').value`)}»`)
      await state(`(()=>{const i=document.getElementById('input');i.value='';i.dispatchEvent(new Event('input'))})()`)
      // --- цепочка ---
      await type('@claude напиши функцию, потом @codex:ревьюер проверь её')
      log.push(`подпись цепочки: «${await state(`document.getElementById('toHint').textContent`)}»`)
      await key('Return')
      await wait(800)
      const ch = r.msgs.find((m) => m.t === 'chain')
      ok(`цепочка создана: ${ch?.steps?.map((s) => `${s.agent}${s.role ? ':' + s.role : ''}`).join(' → ')}`, ch?.steps?.length === 2 && ch.steps[1].role === 'ревьюер')
      await state(`document.getElementById('msgs').scrollTop=1e9`)
      await shot('f4-chain')
      // --- стратегии совещания на стартовом экране ---
      await click('.new-btn')
      await click('#home .composer-top .selbtn:last-of-type')
      ok('стратегии совещания в списке', await state(`document.getElementById('pop').textContent.includes('Красная команда')`))
      await shot('f5-talk')
    } catch (e: any) {
      log.push('СБОЙ: ' + e.message)
    } finally {
      writeFileSync(path.join(dir, 'feattest.txt'), log.join('\n'))
      app.quit()
    }
  })
}

/** Проверка выбора моделей на стартовом экране, без агентов: ARTEL_MODELTEST="папка" */
function modeltest() {
  const dir = process.env.ARTEL_MODELTEST
  if (!dir || !win) return
  const wc = win.webContents
  const log: string[] = []
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const state = (js: string) => wc.executeJavaScript(js)
  const click = async (sel: string) => {
    const r = await state(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect();return {x:Math.round(b.left+b.width/2),y:Math.round(b.top+b.height/2)}})()`)
    if (!r) return log.push('НЕТ элемента ' + sel)
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp'] as const) wc.sendInputEvent({ type, x: r.x, y: r.y, button: 'left', clickCount: 1 })
    await wait(500)
  }
  const shot = async (n: string) => writeFileSync(path.join(dir, n + '.png'), (await win!.capturePage()).toPNG())
  wc.once('did-finish-load', async () => {
    try {
      await wait(2000)
      await state(`localStorage.removeItem('artel.models');location.reload()`)
      await wait(2500)
      log.push('чип Claude до выбора: ' + (await state(`document.querySelector('.pick-m[data-click*="claude"]').textContent`)))
      await click('.pick-m[data-click*="claude"]')
      log.push('список моделей открыт: ' + (await state(`document.getElementById('pop').classList.contains('on')`)))
      await shot('m1-claude-pop')
      await click('#pop .pop-seg button:nth-child(3)') // усилие «высокое»
      log.push('после выбора усилия список остался открыт: ' + (await state(`document.getElementById('pop').classList.contains('on')`)))
      await click('#pop .opt2:nth-of-type(2)') // Opus
      log.push('чип Claude после выбора: ' + (await state(`document.querySelector('.pick-m[data-click*="claude"]').textContent`)))
      await click('#leadBtn')
      await click('#pop .opt2:nth-of-type(3)') // староста: Sonnet
      log.push('кнопка старосты: ' + (await state(`document.getElementById('leadBtn').textContent`)))
      await click('.pick-m[data-click*="codex"]')
      await shot('m2-codex-pop')
      await click('#pop .opt2:nth-of-type(3)')
      const saved = await state(`localStorage.getItem('artel.models')`)
      log.push('запомнено: ' + saved)
      await shot('m3-home')
      // так модели попадут в новый чат (без запуска агентов)
      const ag = makeAgents({ text: 't', cwd: '.', mode: 'auto', workers: ['claude', 'codex', 'ag'], watch: true, budget: 'eco', models: JSON.parse(saved) }, ctx)
      log.push(`новый чат получит: староста ${ag.lead.model}/${ag.lead.effort}, claude ${ag.claude?.model}/${ag.claude?.effort}, codex ${ag.codex?.model || 'по умолчанию'}/${ag.codex?.effort}, ag ${ag.ag?.model}`)
      await state(`localStorage.removeItem('artel.models')`)
    } catch (e: any) {
      log.push('СБОЙ: ' + e.message)
    } finally {
      writeFileSync(path.join(dir, 'modeltest.txt'), log.join('\n'))
      app.quit()
    }
  })
}

/** Снимки главного экрана во всех темах: ARTEL_THEMESHOT="папка" */
function themeshots() {
  const dir = process.env.ARTEL_THEMESHOT
  if (!dir || !win) return
  win.webContents.once('did-finish-load', async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
    await wait(2000)
    const ids: string[] = await win!.webContents.executeJavaScript(`[...document.querySelectorAll('x')].length, (${'() => { ui.popThemes(); const a=[...document.querySelectorAll("#themes canvas[data-th]")].map(c=>c.dataset.th); return a }'})()`)
    await wait(1500)
    writeFileSync(path.join(dir, 'gallery.png'), (await win!.capturePage()).toPNG())
    await win!.webContents.executeJavaScript(`ui.closeThemes()`)
    for (const id of ids) {
      await win!.webContents.executeJavaScript(`ui.setTheme('${id}')`)
      await wait(id === 'ocean' ? 3500 : 1800)
      writeFileSync(path.join(dir, `theme-${id}.png`), (await win!.capturePage()).toPNG())
    }
    await win!.webContents.executeJavaScript(`ui.setTheme('nebula')`)
    app.quit()
  })
}

/** Ярлык Artel в меню «Пуск» с его значком и тем же AppUserModelId, что у окна:
 *  тогда Windows 11 показывает значок Artel, а не атом Electron (и на панели задач тоже) */
/** Обработчики окна (пауза, остановка, модель агента, граф, телефон, удаление чата…). Раньше по ошибке сидели внутри bridgetest и в обычном запуске не регистрировались */
function wireCore() {
  // полоска с кнопками окна красится в цвет неба текущей темы
  ipcMain.handle('overlay', (_e, color: string) => {
    if (win && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(color)) try { win.setTitleBarOverlay({ color, symbolColor: '#a3a9b8', height: 44 }) } catch {}
  })
  ipcMain.handle('pause', (_e, id: string) => engines.get(id)?.pause())
  ipcMain.handle('resume', (_e, id: string) => engines.get(id)?.resume())
  ipcMain.handle('stopAgent', (_e, id: string, a: string) => engines.get(id)?.stopAgent(a))
  ipcMain.handle('setWorktrees', (_e, id: string, on: boolean) => engines.get(id)?.setWorktrees(!!on))
  ipcMain.handle('graph', async (_e, id: string, rebuild?: boolean) => {
    const r = engines.get(id)?.room
    if (!r) return { ok: false, source: 'builtin', nodes: [], links: [], stats: { nodes: 0, links: 0, files: 0, communities: 0 }, generatedAt: Date.now(), error: 'Чат не найден' }
    r.graphStatus = 'building'
    pushRoom(r)
    const g = await ensureGraph(r.cwd, !!rebuild)
    r.graphStatus = g.ok ? 'ready' : 'error'
    pushRoom(r)
    return g
  })
  ipcMain.handle('mobile', (_e, cmd: 'status' | 'start' | 'stop') => {
    if (cmd === 'start') return mobile.start()
    if (cmd === 'stop') return mobile.stop()
    return mobile.status()
  })
  ipcMain.handle('setAgent', (_e, id: string, a: string, patch: { model?: string; effort?: string }) => {
    const eng = engines.get(id)
    const ag = eng?.room.agents[a]
    if (!eng || !ag) return
    eng.setAgent(a, { model: patch?.model, effort: patch?.effort })
  })
  ipcMain.handle('setMax', (_e, id: string, max: number) => {
    engines.get(id)?.setMax(max)
  })
  ipcMain.handle('openNative', (_e, id: string, a: string) => {
    const r = engines.get(id)?.room
    return r ? openNative(r, a) : 'Чат не найден'
  })
  ipcMain.handle('openFolder', (_e, p: string) => {
    // только настоящие папки: исполняемый файл через эту кнопку не запустится
    try {
      if (typeof p === 'string' && statSync(p).isDirectory()) return shell.openPath(p)
    } catch {}
    return 'Это не папка'
  })
  ipcMain.handle('openDM', (_e, id: string, agentId: string) => {
    const src = engines.get(id)?.room
    const a = src?.agents[agentId]
    if (!src || !a) return null
    if (src.shared && a.owner !== settings.nick) return null // личный чат — только со своими агентами: чужие работают на ПК друга
    const dmId = `dm-${id}-${agentId}`
    const doneN = src.plan.filter((t) => t.status === 'done').length
    const planSummary = src.plan.length ? `План: ${doneN}/${src.plan.length} готово (${src.plan.filter((t) => t.status !== 'done').slice(0, 4).map((t) => `${t.title} [${t.status}]`).join('; ')}). ` : ''
    const teamSummary = src.members.map((mid) => src.agents[mid]).filter(Boolean).map((m) => `${m.lead ? 'Староста' : m.watch ? 'Дозорный' : m.h}: ${m.status} (${m.doing || 'свободен'})`).join('; ')
    const liveNote = `Проект «${src.title}» (${src.cwd}), фаза: ${src.phase}${src.paused ? ' (на паузе)' : ''}. ${planSummary}Команда сейчас: ${teamSummary}. Отвечай по этому проекту коротко и по делу, не меняя файлы без прямой просьбы.`
    if (!engines.has(dmId)) {
      // для Старосты и Дозорного не форкаем сессию (в основном чате они отвечают строгим JSON {"ok":true} / {"say":...})
      const copy = { ...a, allowed: [...a.allowed], ctx: 0, needsClean: false, sessionId: undefined, fork: a.h === 'claude' && !a.watch && !a.lead ? a.sessionId : undefined, note: liveNote, status: 'idle' as const, tok: 0 }
      const room: Room = { id: dmId, title: src.title, cwd: src.cwd, mode: 'dm', members: [agentId], agents: { [agentId]: copy }, msgs: [], tl: [], raw: {}, plan: [], turn: 0, max: 999, paused: false, phase: 'idle', dm: agentId, created: Date.now(), updated: Date.now() }
      room.msgs.push({ id: 'w', t: 'ev', time: new Date().toTimeString().slice(0, 5), ico: 'chat', h: 'Личный чат по проекту. Основной чат не засоряется.' })
      engines.set(dmId, new RoomEngine(room, ctx))
      pushRoom(room)
    } else {
      const dmRoom = engines.get(dmId)?.room
      if (dmRoom?.agents[agentId]) dmRoom.agents[agentId].note = liveNote
    }
    return dmId
  })
  ipcMain.handle('deleteRoom', (_e, id: string) => {
    if (!SAFE_ID.test(id)) return
    stopShare(id)
    engines.get(id)?.dispose()
    engines.delete(id)
    clearTimeout(saveTimers.get(id))
    saveTimers.delete(id)
    clearTimeout(sendTimers.get(id))
    sendTimers.delete(id)
    rmSync(roomFile(id), { force: true })
    rmSync(path.join(dataDir(), 'checkpoints', id), { recursive: true, force: true })
    send('rooms', summaries())
    send('pending', pending())
  })
}

function startMenuShortcut() {
  if (process.platform !== 'win32' || process.env.ARTEL_DATA) return
  // запуск из исходников (scripts/launch.vbs): ярлыки «Пуска» и рабочего стола ведут на запускалку,
  // которая пересобирает Artel, если код новее сборки, — правки видны после перезапуска
  const launcher = process.env.ARTEL_LAUNCHER
  if (!app.isPackaged && !(launcher && existsSync(launcher))) return
  try {
    const icon = appIconPath()
    const base = { icon, iconIndex: 0, appUserModelId: APP_ID, description: 'Artel — команда ИИ-агентов' }
    const opts = launcher
      ? { ...base, target: path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'wscript.exe'), args: `"${launcher}"`, cwd: path.dirname(path.dirname(launcher)) }
      : { ...base, target: process.execPath, args: '', cwd: path.dirname(process.execPath) }
    const links = [path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Artel.lnk')]
    if (launcher) links.push(path.join(app.getPath('desktop'), 'Artel.lnk'))
    for (const lnk of links) shell.writeShortcutLink(lnk, existsSync(lnk) ? 'replace' : 'create', opts)
  } catch {}
}

// одна копия Artel на одни данные: вторая просто показывает уже открытое окно (иначе две копии пишут одни и те же чаты)
const testRun = Object.keys(process.env).some((k) => k.startsWith('ARTEL_') && !['ARTEL_LAUNCHER', 'ARTEL_RELAY'].includes(k)) // проверки идут отдельными копиями
if (!testRun && !app.requestSingleInstanceLock()) app.quit()
app.on('second-instance', () => {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
})

if (process.platform === 'win32') app.setAppUserModelId(APP_ID)
if (process.env.ARTEL_DATA) app.setPath('userData', process.env.ARTEL_DATA)
app.whenReady().then(() => {
  startMenuShortcut()
  loadSettings()
  loadRooms()
  refreshCodexLimits()
  wire()
  wireCore()
  createWindow()
  initTools(win!, path.join(dataDir(), 'tools'), (id) => engines.get(id)?.room.cwd)
  onShot((room, agent, file) => engines.get(room)?.shot?.(agent, file))
  selftest()
  snaps()
  uitest()
  themeshots()
  modeltest()
  feattest()
  chainlive()
  bridgetest()
})
app.on('window-all-closed', () => {
  for (const t of sendTimers.values()) clearTimeout(t)
  sendTimers.clear()
  flushSaves()
  mobile.stop()
  for (const e of engines.values()) e.dispose()
  app.quit()
})
