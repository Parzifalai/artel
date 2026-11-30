// Инструменты Artel, как в настоящих харнессах: встроенный браузер (им управляют и агенты, и владелец),
// раздача файлов проекта по localhost, дерево файлов, изменения git и терминал.
import { BrowserWindow, WebContentsView, ipcMain } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp4': 'video/mp4', '.webm': 'video/webm', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json' }
const SKIP = new Set(['node_modules', '.git', 'out', 'dist', '.next', '.cache', '__pycache__', '.venv', 'venv'])

/* ---------------- раздача папки проекта: http://127.0.0.1:порт/ ---------------- */
const servers = new Map<string, Promise<number>>()
/** Путь внутри папки проекта (а не в соседней «app-secrets» рядом с «app») */
export function inside(root: string, p: string) {
  const r = path.relative(path.resolve(root), path.resolve(p))
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r))
}
/** Отдаёт файлы только из папки проекта (пути наружу отклоняются), только на этот компьютер */
export function serveDir(root: string): Promise<number> {
  const key = path.resolve(root).toLowerCase()
  if (servers.has(key)) return servers.get(key)!
  const p = new Promise<number>((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      try {
        const u = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname)
        let f = path.resolve(root, '.' + u)
        if (!inside(root, f)) return void (res.writeHead(403), res.end())
        if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html')
        if (!existsSync(f)) return void (res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }), res.end('Нет такого файла: ' + u))
        res.writeHead(200, { 'content-type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' })
        res.end(readFileSync(f))
      } catch {
        res.writeHead(500)
        res.end()
      }
    })
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => resolve((srv.address() as AddressInfo).port))
  })
  servers.set(key, p)
  return p
}

/* ---------------- встроенный браузер ---------------- */
type Who = { agent?: string; room?: string }
/** Куда класть снимки агентов и кому о них сообщить (чат и агент) */
let shotHandler: ((room: string, agent: string, file: string) => void) | null = null
export const onShot = (fn: (room: string, agent: string, file: string) => void) => (shotHandler = fn)
export const shotsDir = () => path.join(dataDir, '..', 'shots')
let view: WebContentsView | null = null
let host: BrowserWindow | null = null
let shown = false
let bounds = { x: 0, y: 0, width: 800, height: 600 }
const consoleLog: string[] = []
let notify: (e: any) => void = () => {}

function ensureView(): WebContentsView {
  if (view && !view.webContents.isDestroyed()) return view
  view = new WebContentsView({ webPreferences: { partition: 'persist:artel-browser', sandbox: true, contextIsolation: true, nodeIntegration: false } })
  view.setBackgroundColor('#ffffff')
  const wc = view.webContents
  wc.setWindowOpenHandler(({ url }) => (wc.loadURL(url), { action: 'deny' }))
  wc.on('console-message', (e: any) => {
    const m = e.message ?? e
    consoleLog.push(`[${e.level ?? ''}] ${String(m).slice(0, 500)}`)
    if (consoleLog.length > 200) consoleLog.splice(0, consoleLog.length - 200)
  })
  const nav = () => notify({ kind: 'nav', url: wc.getURL(), title: wc.getTitle(), back: wc.navigationHistory.canGoBack(), fwd: wc.navigationHistory.canGoForward() })
  wc.on('did-navigate', nav)
  wc.on('did-navigate-in-page', nav)
  wc.on('page-title-updated', nav)
  wc.on('did-start-loading', () => notify({ kind: 'loading', on: true }))
  wc.on('did-stop-loading', () => (notify({ kind: 'loading', on: false }), nav()))
  if (host) host.contentView.addChildView(view)
  view.setBounds(shown ? bounds : { x: 0, y: 0, width: 0, height: 0 })
  return view
}
function place() {
  if (!view) return
  // спрятанный браузер продолжает работать (агенты им пользуются), просто не виден
  view.setBounds(shown ? bounds : { x: -10000, y: 0, width: Math.max(bounds.width, 1280), height: Math.max(bounds.height, 800) })
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function loaded(wc: Electron.WebContents) {
  if (!wc.isLoading()) return
  await Promise.race([new Promise<void>((r) => wc.once('did-stop-loading', () => r())), wait(15000)])
}
/** Адрес: полный URL, localhost-порт или файл проекта (index.html) — он раздаётся по localhost */
async function resolveUrl(u: string, cwd?: string) {
  const s = String(u || '').trim()
  if (/^https?:\/\//i.test(s) || /^about:/i.test(s)) return s
  if (/^(localhost|127\.0\.0\.1)(:\d+)?/i.test(s)) return 'http://' + s
  if (/^:\d+/.test(s)) return 'http://localhost' + s
  if (cwd && existsSync(cwd)) {
    const port = await serveDir(cwd)
    return `http://127.0.0.1:${port}/${s.replace(/^\.?[\\/]/, '').replace(/\\/g, '/')}`
  }
  return /\./.test(s) ? 'https://' + s : s
}

/** Действия браузера: одни и те же для агентов (через MCP) и для владельца (из окна) */
export async function browserTool(name: string, a: any, who: Who = {}): Promise<{ text: string; image?: string }> {
  const v = ensureView()
  const wc = v.webContents
  const by = who.agent ? { agent: who.agent, room: who.room } : {}
  const say = (action: string) => notify({ kind: 'act', action, ...by })
  switch (name) {
    case 'browser_open': {
      const url = await resolveUrl(a.url, a.cwd)
      say(`открывает ${url}`)
      consoleLog.length = 0
      wc.loadURL(url).catch(() => {})
      await loaded(wc)
      await wait(300)
      return { text: `Открыто: ${wc.getURL()}\nЗаголовок: ${wc.getTitle()}` }
    }
    case 'browser_screenshot': {
      say('делает снимок страницы')
      if (a.width && a.height) await browserTool('browser_resize', a, who)
      const img = await wc.capturePage()
      const size = img.getSize()
      const small = size.width > 1400 ? img.resize({ width: 1400 }) : img
      const png = small.toPNG()
      // копия для владельца: снимок виден в шагах агента
      if (who.agent && who.room && /^[\w-]+$/.test(who.room) && /^[\w-]+$/.test(who.agent)) {
        try {
          const dir = path.join(shotsDir(), who.room)
          mkdirSync(dir, { recursive: true })
          const file = path.join(dir, `${who.agent}-${Date.now()}.jpg`)
          writeFileSync(file, small.toJPEG(78))
          shotHandler?.(who.room, who.agent, file)
        } catch {}
      }
      return { text: `Снимок ${size.width}×${size.height}, ${wc.getURL()}`, image: png.toString('base64') }
    }
    case 'browser_click': {
      say(`кликает ${a.selector || `${a.x},${a.y}`}`)
      let pt = a.selector ? await wc.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(a.selector)});if(!e)return null;e.scrollIntoView({block:'center'});const b=e.getBoundingClientRect();return {x:Math.round(b.left+b.width/2),y:Math.round(b.top+b.height/2)}})()`) : { x: a.x, y: a.y }
      if (!pt) return { text: `Не нашёл элемент ${a.selector}` }
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp'] as const) wc.sendInputEvent({ type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
      await wait(400)
      await loaded(wc)
      return { text: `Клик по ${a.selector || `${pt.x},${pt.y}`}. Сейчас: ${wc.getURL()}` }
    }
    case 'browser_type': {
      say(`вводит текст${a.selector ? ' в ' + a.selector : ''}`)
      if (a.selector) {
        const ok = await wc.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(a.selector)});if(!e)return false;e.focus();return true})()`)
        if (!ok) return { text: `Не нашёл поле ${a.selector}` }
      }
      await wc.insertText(String(a.text || ''))
      if (a.enter) for (const type of ['keyDown', 'char', 'keyUp'] as const) wc.sendInputEvent({ type, keyCode: 'Return' } as any)
      await wait(300)
      return { text: 'Текст введён' }
    }
    case 'browser_key': {
      say(`нажимает ${a.key}`)
      for (const type of ['keyDown', 'keyUp'] as const) wc.sendInputEvent({ type, keyCode: String(a.key) } as any)
      await wait(250)
      return { text: `Нажата клавиша ${a.key}` }
    }
    case 'browser_scroll': {
      await wc.executeJavaScript(`window.scrollBy(0, ${Number(a.dy) || 600})`)
      return { text: 'Прокручено' }
    }
    case 'browser_eval': {
      say('выполняет скрипт на странице')
      try {
        const r = await wc.executeJavaScript(String(a.js || ''), true)
        return { text: JSON.stringify(r, null, 1)?.slice(0, 20000) ?? 'undefined' }
      } catch (e: any) {
        return { text: 'Ошибка: ' + e.message }
      }
    }
    case 'browser_text': {
      const t = await wc.executeJavaScript(`document.body ? document.body.innerText : ''`)
      return { text: String(t).slice(0, 30000) }
    }
    case 'browser_console':
      return { text: consoleLog.slice(-80).join('\n') || 'Консоль пуста' }
    case 'browser_resize': {
      const w = Math.max(320, Math.min(2560, Number(a.width) || 1280))
      const h = Math.max(480, Math.min(1600, Number(a.height) || 800))
      say(`ставит размер ${w}×${h}`)
      // эмуляция экрана телефона/планшета: страница видит именно такую ширину
      wc.enableDeviceEmulation({ screenPosition: w < 768 ? 'mobile' : 'desktop', screenSize: { width: w, height: h }, viewSize: { width: w, height: h }, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0, scale: 1 })
      await wait(300)
      return { text: `Размер окна страницы ${w}×${h}` }
    }
    case 'browser_reset_size':
      wc.disableDeviceEmulation()
      return { text: 'Обычный размер' }
    case 'back':
      wc.navigationHistory.canGoBack() && wc.navigationHistory.goBack()
      return { text: '' }
    case 'forward':
      wc.navigationHistory.canGoForward() && wc.navigationHistory.goForward()
      return { text: '' }
    case 'reload':
      wc.reload()
      return { text: '' }
    case 'devtools':
      wc.openDevTools({ mode: 'detach' })
      return { text: '' }
  }
  return { text: 'Неизвестное действие ' + name }
}

/** Для проверки: где сейчас окно браузера и видно ли оно */
export const browserState = () => ({ shown, bounds, attached: !!view && !!host?.contentView.children.includes(view), viewBounds: view?.getBounds() })

/* ---------------- мост для агентов: MCP-сервер «artel_browser» ---------------- */
// Агент запускает маленький MCP-сервер (файл ниже), тот пересылает вызовы сюда по localhost с секретным ключом
const MCP_TOOLS = [
  ['browser_open', 'Открыть страницу во встроенном браузере Artel (владелец видит её вживую). url: полный адрес, localhost:порт или файл проекта, например index.html — он раздаётся по localhost.', { url: { type: 'string' } }, ['url']],
  ['browser_screenshot', 'Снимок текущей страницы. Можно сразу задать размер экрана width/height (например 390×844 для телефона).', { width: { type: 'number' }, height: { type: 'number' } }, []],
  ['browser_click', 'Клик по CSS-селектору или по координатам x,y.', { selector: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, []],
  ['browser_type', 'Ввести текст (в поле по селектору). enter: true — нажать Enter.', { selector: { type: 'string' }, text: { type: 'string' }, enter: { type: 'boolean' } }, ['text']],
  ['browser_key', 'Нажать клавишу: Tab, Enter, Escape, ArrowDown…', { key: { type: 'string' } }, ['key']],
  ['browser_scroll', 'Прокрутить страницу на dy пикселей.', { dy: { type: 'number' } }, []],
  ['browser_eval', 'Выполнить JavaScript на странице и вернуть результат.', { js: { type: 'string' } }, ['js']],
  ['browser_text', 'Видимый текст страницы.', {}, []],
  ['browser_console', 'Последние сообщения консоли страницы (ошибки JS).', {}, []],
  ['browser_resize', 'Размер экрана страницы, например 390×844 (телефон) или 1440×900.', { width: { type: 'number' }, height: { type: 'number' } }, ['width', 'height']],
  ['browser_reset_size', 'Вернуть обычный размер.', {}, []]
] as const

const MCP_SCRIPT = `// MCP-сервер встроенного браузера Artel (создаётся приложением автоматически)
const http = require('http'); const rl = require('readline').createInterface({ input: process.stdin })
const TOOLS = ${JSON.stringify(MCP_TOOLS.map(([name, description, props, req]) => ({ name, description, inputSchema: { type: 'object', properties: props, required: req } })))}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
function call(name, args) { return new Promise((res) => {
  const body = JSON.stringify({ name, args: { ...args, cwd: process.cwd() }, agent: process.env.ARTEL_AGENT, room: process.env.ARTEL_ROOM })
  const r = http.request(process.env.ARTEL_BRIDGE, { method: 'POST', headers: { 'content-type': 'application/json', 'x-artel': process.env.ARTEL_TOKEN } }, (s) => { let d=''; s.on('data', c => d += c); s.on('end', () => { try { res(JSON.parse(d)) } catch { res({ text: 'Artel не ответил' }) } }) })
  r.on('error', () => res({ text: 'Artel закрыт: браузер недоступен' })); r.end(body) }) }
rl.on('line', async (l) => { let m; try { m = JSON.parse(l) } catch { return }
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params && m.params.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'artel_browser', version: '1.0.0' } } })
  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: TOOLS } })
  if (m.method === 'tools/call') { const r = await call(m.params.name, m.params.arguments || {}); const content = [{ type: 'text', text: r.text || '' }]; if (r.image) content.push({ type: 'image', data: r.image, mimeType: 'image/png' }); return send({ jsonrpc: '2.0', id: m.id, result: { content } }) }
  if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} }) })
`

let bridgeUrl = ''
const token = randomBytes(16).toString('hex')
let dataDir = ''

/** Файл настройки MCP для конкретного агента: Claude читает его через --mcp-config, Codex — через -c */
export function browserMcpFile(room?: string, agent?: string): string {
  if (!bridgeUrl || !dataDir) return ''
  const name = `mcp-${(room || 'x').replace(/[^\w-]/g, '')}-${(agent || 'x').replace(/[^\w-]/g, '')}.json`
  const f = path.join(dataDir, name)
  if (!existsSync(f)) writeFileSync(f, JSON.stringify({ mcpServers: { artel_browser: { command: process.execPath, args: [path.join(dataDir, 'browser-mcp.cjs')], env: { ELECTRON_RUN_AS_NODE: '1', ARTEL_BRIDGE: bridgeUrl, ARTEL_TOKEN: token, ARTEL_AGENT: agent || '', ARTEL_ROOM: room || '' } } } }))
  return f
}

/* ---------------- терминал владельца ---------------- */
const terms = new Map<string, ChildProcess>()

export function initTools(win: BrowserWindow, dir: string, roomCwd: (id: string) => string | undefined) {
  host = win
  dataDir = dir
  mkdirSync(dir, { recursive: true })
  // старые файлы с прошлым ключом больше не годятся
  for (const f of readdirSync(dir)) if (/^mcp-.*\.json$/.test(f)) rmSync(path.join(dir, f), { force: true })
  writeFileSync(path.join(dir, 'browser-mcp.cjs'), MCP_SCRIPT)
  notify = (e) => !win.isDestroyed() && win.webContents.send('browser', e)
  const srv = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.headers['x-artel'] !== token) return void (res.writeHead(403), res.end())
    let body = ''
    req.on('data', (c) => (body += c).length > 2e6 && req.destroy())
    req.on('end', async () => {
      try {
        const j = JSON.parse(body)
        // агенту нельзя подсунуть чужую папку для раздачи: берём папку его чата
        const cwd = (j.room && roomCwd(j.room)) || j.args?.cwd
        const r = await browserTool(String(j.name), { ...j.args, cwd }, { agent: j.agent, room: j.room })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(r))
      } catch (e: any) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ text: 'Ошибка браузера: ' + e.message }))
      }
    })
  })
  srv.listen(0, '127.0.0.1', () => (bridgeUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`))

  ipcMain.handle('browser', async (_e, cmd: string, arg: any) => {
    if (cmd === 'bounds') {
      bounds = { x: Math.round(arg.x), y: Math.round(arg.y), width: Math.max(0, Math.round(arg.width)), height: Math.max(0, Math.round(arg.height)) }
      shown = !!arg.visible
      if (shown) ensureView()
      return place()
    }
    if (cmd === 'open') return browserTool('browser_open', { url: arg.url, cwd: arg.room ? roomCwd(arg.room) : undefined })
    if (cmd === 'state') {
      const wc = view?.webContents
      return wc ? { url: wc.getURL(), title: wc.getTitle() } : { url: '', title: '' }
    }
    return browserTool(cmd, arg || {})
  })
  ipcMain.handle('serve', async (_e, id: string) => {
    const cwd = roomCwd(id)
    return cwd ? `http://127.0.0.1:${await serveDir(cwd)}/` : ''
  })
  ipcMain.handle('files', (_e, id: string, rel = '') => {
    const root = roomCwd(id)
    if (!root) return []
    const d = path.resolve(root, rel)
    if (!inside(root, d)) return []
    try {
      return readdirSync(d, { withFileTypes: true })
        .filter((e) => !SKIP.has(e.name) && !e.name.startsWith('.'))
        .map((e) => ({ name: e.name, dir: e.isDirectory(), rel: path.relative(root, path.join(d, e.name)).replace(/\\/g, '/') }))
        .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
        .slice(0, 500)
    } catch {
      return []
    }
  })
  ipcMain.handle('readFile', (_e, id: string, rel: string) => {
    const root = roomCwd(id)
    if (!root) return null
    const f = path.resolve(root, rel)
    if (!inside(root, f)) return null
    try {
      const st = statSync(f)
      if (st.size > 400_000) return { text: '', note: `Файл большой (${Math.round(st.size / 1024)} КБ), откройте его в редакторе` }
      const buf = readFileSync(f)
      if (buf.subarray(0, 4000).includes(0)) return { text: '', note: 'Двоичный файл' }
      return { text: buf.toString('utf8') }
    } catch {
      return null
    }
  })
  ipcMain.handle('gitDiff', (_e, id: string) => {
    const root = roomCwd(id)
    if (!root) return null
    return new Promise((res) =>
      execFile('git', ['-C', root, 'diff', '--no-color', 'HEAD'], { maxBuffer: 8e6, windowsHide: true }, (err, out) => {
        if (err && !out) return res({ repo: false, text: '' })
        execFile('git', ['-C', root, 'status', '--porcelain'], { windowsHide: true }, (_e2, st) => res({ repo: true, text: String(out).slice(0, 400_000), status: String(st || '') }))
      })
    )
  })
  // терминал: команда владельца в папке проекта, вывод идёт в окно по мере появления
  ipcMain.handle('term', (_e, id: string, cmd: string) => {
    const root = roomCwd(id)
    if (!root || terms.has(id)) return false
    const shell = process.platform === 'win32' ? 'powershell.exe' : 'bash'
    const args = process.platform === 'win32' ? ['-NoLogo', '-NoProfile', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${cmd}`] : ['-lc', cmd]
    const p = spawn(shell, args, { cwd: root, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0' } })
    terms.set(id, p)
    const out = (kind: string) => (d: Buffer) => !win.isDestroyed() && win.webContents.send('term', { room: id, kind, text: d.toString('utf8') })
    p.stdout?.on('data', out('out'))
    p.stderr?.on('data', out('err'))
    p.on('close', (code) => (terms.delete(id), !win.isDestroyed() && win.webContents.send('term', { room: id, kind: 'exit', text: String(code) })))
    p.on('error', (e) => (terms.delete(id), !win.isDestroyed() && win.webContents.send('term', { room: id, kind: 'err', text: e.message })))
    return true
  })
  ipcMain.handle('termKill', (_e, id: string) => {
    const p = terms.get(id)
    if (p?.pid) process.platform === 'win32' ? execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {}) : p.kill()
  })
}
