// Мост к другу: общий чат двух (и больше) Artel через сервер-посредник.
// Хозяин (кто пригласил) ведёт команду: староста, план, проверки. Гость видит тот же чат и действует наравне —
// его действия уходят хозяину. Агенты гостя запускаются на ПК гостя по команде старосты хозяина.
// Код — в приватном репозитории GitHub: каждый шаг агента гостя идёт в свою ветку, хозяин вливает её и проверяет.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Agent, Msg, Room, TLEvent } from '../shared/types'
import type { Bin } from './bin'
import { runAgy, runClaude, runCodex, type AgentEvent, type Run, type RunOpts, type RunResult } from './runners'

export interface BridgeDeps {
  nick: () => string
  engine: (id: string) => any // RoomEngine (или зеркало у гостя)
  setEngine: (id: string, e: any) => void
  push: (room: Room) => void // сохранить и показать в окне
  bins: { claude: Bin | null; codex: Bin | null; agy: Bin | null }
  mcpFile: (room: string, agent: string) => string
  setLimits: (h: string, windows: { name: string; used: number; resetsAt: number }[]) => void
  confirm: (text: string) => Promise<boolean> // спросить владельца этого ПК (системное окно)
  face: () => string // своя аватарка (data URL) или пусто
}

/* ---------- маленькие помощники ---------- */
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const rnd = (n: number) => Array.from({ length: n }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join('')
export const newCode = () => `${rnd(4)}-${rnd(4)}`
export const CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/
const nowT = () => new Date().toTimeString().slice(0, 5)

/** Запуск git/gh: код выхода и весь вывод. Окно консоли не появляется */
function sh(cmd: string, args: string[], cwd?: string, timeoutMs = 120_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const p = spawn(cmd, args, { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' } })
    const t = setTimeout(() => (p.kill(), finish(124)), timeoutMs)
    const finish = (code: number) => {
      if (done) return
      done = true
      clearTimeout(t)
      resolve({ code, out: out.trim() })
    }
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('error', (e) => ((out += e.message), finish(1)))
    p.on('close', (c) => finish(c ?? 1))
  })
}
const git = (cwd: string, ...args: string[]) => sh('git', args, cwd)

/** git-операции одного проекта — строго по очереди */
const queues = new Map<string, Promise<unknown>>()
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const p = (queues.get(key) || Promise.resolve()).then(fn, fn)
  queues.set(key, p.catch(() => {}))
  return p
}

/** Автор коммитов — владелец ПК (его git-настройки); если имя не задано, коммит подписывается ником из Artel */
async function commitAll(cwd: string, msg: string, nick: string): Promise<boolean> {
  await git(cwd, 'add', '-A')
  if ((await git(cwd, 'diff', '--cached', '--quiet')).code === 0) return false
  const named = (await git(cwd, 'config', 'user.name')).out && (await git(cwd, 'config', 'user.email')).out
  const who = named ? [] : ['-c', `user.name=${nick}`, '-c', `user.email=${nick.replace(/[^\w.-]/g, '') || 'artel'}@users.noreply.github.com`]
  return (await git(cwd, ...who, 'commit', '-q', '-m', msg)).code === 0
}

const GITIGNORE = 'node_modules/\ndist/\nout/\nbuild/\n.venv/\nvenv/\n__pycache__/\n*.log\n.env\n.env.*\n.DS_Store\nThumbs.db\n'

/** Хозяин: проект в приватном репозитории GitHub (создаём, если его ещё нет) */
export async function ensureRepo(cwd: string, nick: string, say: (t: string) => void): Promise<{ repo: string; url: string; base: string } | { error: string }> {
  const testOrigin = process.env.ARTEL_TEST_ORIGIN // проверка без GitHub: голый локальный репозиторий
  if (!testOrigin && (await sh('gh', ['auth', 'status'])).code !== 0) return { error: 'GitHub CLI не вошёл в аккаунт. Выполни в терминале: gh auth login' }
  if (!existsSync(path.join(cwd, '.git'))) {
    say('Создаю git-репозиторий проекта')
    if (!existsSync(path.join(cwd, '.gitignore'))) writeFileSync(path.join(cwd, '.gitignore'), GITIGNORE)
    if ((await git(cwd, 'init', '-q', '-b', 'main')).code !== 0) return { error: 'Не получилось создать git-репозиторий' }
  }
  await commitAll(cwd, 'Artel: состояние проекта перед общей работой', nick)
  const base = (await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).out || 'main'
  const view = async () => {
    const r = await sh('gh', ['repo', 'view', '--json', 'nameWithOwner,url,isPrivate'], cwd)
    try {
      return r.code === 0 ? (JSON.parse(r.out) as { nameWithOwner: string; url: string; isPrivate: boolean }) : null
    } catch {
      return null
    }
  }
  if (testOrigin) {
    if ((await git(cwd, 'remote', 'get-url', 'origin')).code !== 0) await git(cwd, 'remote', 'add', 'origin', testOrigin)
    const p0 = await git(cwd, 'push', '-u', 'origin', base)
    return p0.code === 0 ? { repo: 'local/test', url: testOrigin, base } : { error: 'push: ' + p0.out }
  }
  let v = (await git(cwd, 'remote', 'get-url', 'origin')).code === 0 ? await view() : null
  if (v && !v.isPrivate) return { error: `У проекта уже есть публичный репозиторий ${v.nameWithOwner}. Artel не отправляет туда работу команды: сделай его приватным или убери origin` }
  if (!v) {
    say('Создаю приватный репозиторий на GitHub')
    const slug = path.basename(cwd).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project'
    for (const name of [`artel-${slug}`, `artel-${slug}-${rnd(4).toLowerCase()}`]) {
      const r = await sh('gh', ['repo', 'create', name, '--private', '--source', cwd, '--remote', 'origin'], cwd)
      if (r.code === 0) break
      if (!/already exists|Name already/i.test(r.out)) return { error: 'GitHub не создал репозиторий: ' + r.out.slice(-200) }
    }
    v = await view()
    if (!v) return { error: 'Репозиторий создан, но Artel не видит его. Проверь вход в gh' }
  }
  say('Отправляю проект на GitHub')
  const p = await git(cwd, 'push', '-u', 'origin', base)
  if (p.code !== 0) return { error: 'Не получилось отправить проект на GitHub: ' + p.out.slice(-200) }
  return { repo: v.nameWithOwner, url: v.url, base }
}

/** Связь с сервером-посредником: переподключается сама, держит соединение пингами */
class Link {
  private ws: WebSocket | null = null
  private closed = false
  private retry = 1000
  private ping: NodeJS.Timeout | null = null
  constructor(
    private url: string,
    private onMsg: (m: any) => void,
    private onState: (online: boolean, why?: string) => void
  ) {
    this.open()
  }
  private open() {
    if (this.closed) return
    let ws: WebSocket
    try {
      ws = new WebSocket(this.url)
    } catch (e: any) {
      this.onState(false, e?.message)
      return void setTimeout(() => this.open(), this.retry)
    }
    this.ws = ws
    ws.onopen = () => {
      this.retry = 1000
      this.onState(true)
      this.ping = setInterval(() => this.send({ type: 'ping' }), 25_000)
    }
    ws.onmessage = (e) => {
      try {
        this.onMsg(JSON.parse(String(e.data)))
      } catch {}
    }
    ws.onclose = () => {
      if (this.ping) clearInterval(this.ping)
      this.ws = null
      this.onState(false)
      if (!this.closed) setTimeout(() => this.open(), (this.retry = Math.min(this.retry * 2, 30_000)))
    }
    ws.onerror = () => {}
  }
  get online() {
    return this.ws?.readyState === 1
  }
  send(m: unknown) {
    if (this.ws?.readyState !== 1) return false
    this.ws.send(JSON.stringify(m))
    return true
  }
  close() {
    this.closed = true
    if (this.ping) clearInterval(this.ping)
    this.ws?.close()
  }
}

const wsUrl = (relay: string, q: Record<string, string>) => relay.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ws?' + new URLSearchParams(q).toString()

/** Файлы, через которые агенты и git запускают команды: из чужой ветки их не вливаем и не берём */
const RISKY_FILE = /(^|\/)(\.claude|\.codex|\.gemini|\.agents|\.vscode|\.githooks|\.husky)\/|(^|\/)(\.mcp\.json|\.gitattributes|\.gitmodules|CLAUDE\.local\.md)$/i

/** Действия, которые гость может сделать в общем чате (то же, что владелец) */
const ACTS = new Set(['userMessage', 'permission', 'permAll', 'answer', 'pause', 'resume', 'stopAgent', 'setAccess', 'setMcp', 'escalate', 'fresh', 'freshAll', 'runAudit', 'fixAudit', 'setAgent', 'setMax', 'addAgent'])

/* ======================= ХОЗЯИН ======================= */
class HostShare {
  link: Link
  private sentMsgs = new Map<string, string>()
  private sentTl = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private runs = new Map<string, { peer: string; on: (e: AgentEvent) => void; resolve: (r: RunResult) => void; agent: Agent }>()
  private ghLogins = new Map<string, string>()
  constructor(
    public room: Room,
    private d: BridgeDeps
  ) {
    const s = room.shared!
    this.link = new Link(wsUrl(s.relay, { code: s.code, role: 'host', nick: d.nick(), key: s.key || '' }), (m) => this.onMsg(m), (on) => {
      s.online = on
      if (on) this.sendState(true)
      d.push(room)
    })
  }
  private get eng() {
    return this.d.engine(this.room.id)
  }

  /** Состояние чата гостям: при подключении целиком, дальше — только изменившиеся сообщения и новые события */
  changed() {
    if (this.timer || !this.link.online) return
    this.timer = setTimeout(() => ((this.timer = null), this.sendState(false)), 300)
  }
  sendState(full: boolean) {
    if (full) this.sentMsgs.clear(), this.sentTl.clear()
    const r = this.room
    const msgs: Msg[] = []
    for (const m of r.msgs) {
      const j = JSON.stringify(m)
      if (this.sentMsgs.get(m.id) !== j) msgs.push(m), this.sentMsgs.set(m.id, j)
    }
    const tl: TLEvent[] = []
    for (const e of r.tl.slice(0, 150)) if (!this.sentTl.has(e.id)) tl.push(e), this.sentTl.add(e.id)
    const { msgs: _m, tl: _t, raw: _r, ...meta } = r
    const shared = { ...r.shared!, key: undefined }
    const agents = Object.fromEntries(Object.entries(r.agents).map(([k, a]) => [k, { ...a, memo: undefined }]))
    let pkt = { type: 'state', full, meta: { ...meta, shared, agents }, msgs, tl: tl.reverse() }
    let text = JSON.stringify(pkt)
    if (text.length > 900_000) {
      pkt = { ...pkt, full: true, msgs: r.msgs.slice(-150), tl: [] }
      text = JSON.stringify(pkt)
    }
    this.link.send(pkt)
  }

  private async onMsg(m: any) {
    const s = this.room.shared!
    if (m.type === 'peers') {
      s.peers = m.peers
      const live = new Set((m.peers || []).map((p: any) => p.id))
      // друг отключился посреди шага его агента — шаг не выполнен
      for (const [id, r] of this.runs) if (!live.has(r.peer)) this.finishRun(id, { ok: false, text: '', tokens: 0, denials: [], error: `ПК ${r.agent.owner} отключился от общего чата` })
      return this.d.push(this.room)
    }
    if (m.fromRole !== 'guest') return
    const eng = this.eng
    if (m.type === 'hello') {
      const nick = String(m.fromNick || 'друг').slice(0, 40)
      const deny = (why: string) => this.link.send({ type: 'denied', to: m.from, why })
      if (nick === this.d.nick()) return deny(`Твой ник совпадает с ником хозяина (${nick}). Смени ник в настройках Artel и войди снова`)
      if ((s.refused || []).includes(nick)) return deny('Хозяин не пустил тебя в этот чат')
      if (!(s.admitted || []).includes(nick)) {
        const gh = /^[\w-]{1,39}$/.test(String(m.gh || '')) ? `, GitHub: ${m.gh}` : ''
        const yes = await this.d.confirm(`${nick}${gh} хочет войти в общий чат «${this.room.title}». Он увидит переписку, получит доступ к репозиторию на GitHub, а его агенты будут брать задачи. Пустить?`)
        if (!yes) {
          s.refused = [...(s.refused || []), nick]
          this.d.push(this.room)
          return deny('Хозяин не пустил тебя в этот чат')
        }
        s.admitted = [...(s.admitted || []), nick]
      }
      // аватарки участников: своя хозяина и присланная другом
      const face = typeof m.face === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(m.face) && m.face.length < 120_000 ? m.face : ''
      s.faces = { ...(s.faces || {}), [this.d.nick()]: this.d.face(), ...(face ? { [nick]: face } : {}) }
      if (eng?.addPeer) eng.addPeer(nick, Array.isArray(m.harnesses) ? m.harnesses : [])
      if (m.gh) this.ghLogins.set(nick, String(m.gh))
      // доступ к репозиторию: приглашаем GitHub-аккаунт друга (он примет приглашение автоматически)
      if (s.repo && s.url?.startsWith('https://github.com/') && m.gh && /^[\w-]{1,39}$/.test(m.gh)) await sh('gh', ['api', '-X', 'PUT', `repos/${s.repo}/collaborators/${m.gh}`, '-f', 'permission=push'])
      this.link.send({ type: 'repo', to: m.from, repo: s.repo, url: s.url, base: s.base, host: this.d.nick() })
      return this.sendState(true)
    }
    if (m.type === 'act' && ACTS.has(m.name) && eng) {
      const args = Array.isArray(m.args) ? m.args.slice(0, 4) : []
      const by = String(m.fromNick || '')
      // действовать могут только те, кого хозяин пустил (и не под ником хозяина)
      if (!by || by === this.d.nick() || !(s.admitted || []).includes(by)) return
      // аудит запускает браузер на ПК хозяина: только адреса этого ПК или обычные сайты
      if (m.name === 'runAudit' && args[0] !== undefined && !(typeof args[0] === 'string' && /^(https?:\/\/|localhost|127\.0\.0\.1)[^\s]*$/i.test(args[0]))) return
      // модель и усилие гость меняет только своим агентам; лимит ходов — решение хозяина
      if (m.name === 'setAgent' && this.room.agents[String(args[0])]?.owner !== by) return
      if (m.name === 'setMax') return
      // друг добавляет агента своей программы — он будет работать на его ПК
      if (m.name === 'addAgent') return eng.addAgent(String(args[0]), String(args[1] || ''), String(args[2] || 'medium'), by)
      // команды на ПК разрешает только хозяин этого ПК
      if (m.name === 'permission') {
        const msg = this.room.msgs.find((x) => x.id === args[0])
        if (!msg || this.room.agents[msg.a || '']?.owner !== by) return
      }
      if (m.name === 'permAll') return eng.permAll(by)
      if (m.name === 'userMessage') return eng.userMessage(String(args[0] || '').slice(0, 20000), !!args[1], by)
      // режим доступа и MCP-серверы касаются ПК хозяина: их меняет только он.
      // На своём ПК друг решает сам — галочкой «полный доступ» при входе
      if (m.name === 'setAccess' || m.name === 'setMcp') {
        this.room.msgs.push({ id: rnd(8).toLowerCase(), t: 'ev', time: nowT(), ico: 'rules', h: `${by} хотел поменять ${m.name === 'setAccess' ? 'режим доступа' : 'MCP-серверы'}, но это настройки ПК ${this.d.nick()}: менять их может только он` })
        return this.d.push(this.room)
      }
      try {
        await eng[m.name](...args)
      } catch {}
      return
    }
    // ход и итог шага принимаем только от того ПК, которому шаг отправлен
    if ((m.type === 'ev' || m.type === 'done') && this.runs.get(m.runId)?.peer !== m.from) return
    if (m.type === 'ev') {
      const e = m.e as AgentEvent
      if (e && e.k !== 'limits') this.runs.get(m.runId)!.on(e)
      return
    }
    if (m.type === 'done') {
      const r: RunResult = { ok: !!m.result?.ok, text: String(m.result?.text || ''), sessionId: m.result?.sessionId, tokens: Number(m.result?.tokens) || 0, denials: Array.isArray(m.result?.denials) ? m.result.denials : [], error: m.result?.error, killed: !!m.result?.killed, ctx: Number(m.result?.ctx) || undefined }
      const run = this.runs.get(m.runId)!
      if (m.branch && /^artel\/[\w.-]+$/.test(m.branch)) {
        const note = await this.merge(m.branch, run.agent)
        if (note) r.text = (r.text ? r.text + '\n\n' : '') + note
      }
      this.finishRun(m.runId, r)
    }
  }
  private finishRun(id: string, r: RunResult) {
    const run = this.runs.get(id)
    if (!run) return
    this.runs.delete(id)
    run.resolve(r)
  }

  /** Работа агента друга пришла веткой: вливаем её в основную, отправляем обратно, гости обновляют у себя */
  private merge(branch: string, a: Agent): Promise<string> {
    const cwd = this.room.cwd
    const s = this.room.shared!
    return serial(cwd, async () => {
      await commitAll(cwd, 'Artel: правки команды', this.d.nick())
      if ((await git(cwd, 'fetch', '-q', 'origin', branch)).code !== 0) return `(Artel: не получилось забрать ветку ${branch} с GitHub — правки ${a.owner} пока не влиты.)`
      const files = (await git(cwd, 'diff', '--name-only', 'HEAD...FETCH_HEAD')).out.split('\n').filter(Boolean)
      const risky = files.filter((f) => RISKY_FILE.test(f))
      if (risky.length) return `(Artel: ветка ${branch} меняет настройки агентов или git (${risky.slice(0, 4).join(', ')}). Такие файлы могут запускать команды на ПК, поэтому автоматически не влиты — посмотри их сам.)`
      const mg = await git(cwd, 'merge', '--no-edit', '-m', `Artel: работа ${a.owner} (${a.id}) из ${branch}`, 'FETCH_HEAD')
      if (mg.code !== 0) {
        await git(cwd, 'merge', '--abort')
        return `(Artel: правки из ветки ${branch} конфликтуют с текущими файлами и не влиты автоматически. Нужно согласовать, кто правит эти файлы.)`
      }
      const p = await git(cwd, 'push', '-q', 'origin', `HEAD:${s.base || 'main'}`)
      if (p.code !== 0) return `(Artel: правки ${a.owner} влиты у ${this.d.nick()}, но отправить их на GitHub не получилось: ${p.out.slice(-160)})`
      this.link.send({ type: 'merged', base: s.base })
      return ''
    })
  }

  /** Запустить агента друга на его ПК. Перед этим свежая работа команды уходит на GitHub, чтобы друг начал с неё */
  remoteRun(a: Agent, opts: RunOpts, on: (e: AgentEvent) => void): Run {
    const runId = rnd(8).toLowerCase()
    const s = this.room.shared!
    const peer = (s.peers || []).find((p) => p.role === 'guest' && p.nick === a.owner)
    let killed = false
    const done = new Promise<RunResult>((resolve) => {
      if (!peer || !this.link.online) return resolve({ ok: false, text: '', tokens: 0, denials: [], error: `ПК ${a.owner} сейчас не в сети. Как только друг откроет Artel, шаг можно повторить` })
      this.runs.set(runId, { peer: peer.id, on, resolve, agent: a })
      void serial(this.room.cwd, async () => {
        await commitAll(this.room.cwd, 'Artel: правки команды', this.d.nick())
        await git(this.room.cwd, 'push', '-q', 'origin', `HEAD:${s.base || 'main'}`)
      }).then(() => {
        if (killed) return this.finishRun(runId, { ok: false, text: '', tokens: 0, denials: [], killed: true, error: 'остановлен' })
        const { cwd: _c, mcp: _m, dirs: _d, ...rest } = opts
        this.link.send({ type: 'run', to: peer.id, runId, agent: { id: a.id, h: a.h }, opts: rest, base: s.base || 'main', branch: `artel/${a.id}-${runId}` })
      })
    })
    return {
      done,
      kill: () => {
        killed = true
        this.link.send({ type: 'kill', runId, to: peer?.id })
      }
    }
  }
  close() {
    this.link.close()
    for (const id of [...this.runs.keys()]) this.finishRun(id, { ok: false, text: '', tokens: 0, denials: [], killed: true, error: 'общий чат закрыт' })
  }
}

/* ======================= ГОСТЬ ======================= */
/** Команды «только посмотреть и проверить» — им у гостя доверяем без его разрешения */
const SAFE_RULE = /^(Bash|PowerShell|command)\((git (status|diff|log|show)|ls|dir|cat|type|Get-ChildItem|Get-Content|Select-String|npm (test|run (test|build|lint))|npx (tsc|vitest))( \*|:\*|\*)?\)$/

class GuestShare {
  link: Link
  private runs = new Map<string, Run>()
  private gh = ''
  constructor(
    public room: Room,
    private d: BridgeDeps
  ) {
    const s = room.shared!
    this.link = new Link(wsUrl(s.relay, { code: s.code, role: 'guest', nick: d.nick() }), (m) => this.onMsg(m), (on, why) => {
      s.online = on
      if (on) void this.hello()
      else if (why) s.note = why
      d.push(room)
    })
  }
  private async hello() {
    if (!this.gh) this.gh = (await sh('gh', ['api', 'user', '-q', '.login'])).out.split('\n')[0] || ''
    const b = this.d.bins
    this.link.send({ type: 'hello', to: 'host', nick: this.d.nick(), face: this.d.face(), gh: /^[\w-]{1,39}$/.test(this.gh) ? this.gh : '', harnesses: [b.claude && 'claude', b.codex && 'codex', b.agy && 'ag'].filter(Boolean) })
  }
  /** Действие гостя (сообщение, ответ, разрешение…) выполняет хозяин */
  act(name: string, args: unknown[]) {
    if (!this.link.send({ type: 'act', to: 'host', name, args })) {
      this.room.msgs.push({ id: rnd(8), t: 'ev', time: nowT(), ico: 'clock', h: 'Нет связи с хозяином чата: действие не отправлено. Artel переподключится сам' })
      this.d.push(this.room)
    }
  }

  private async onMsg(m: any) {
    const s = this.room.shared!
    if (m.type === 'peers') {
      s.peers = m.peers
      if (!(m.peers || []).some((p: any) => p.role === 'host')) s.note = 'Хозяин чата сейчас не в сети'
      else s.note = ''
      return this.d.push(this.room)
    }
    if (m.fromRole !== 'host') return
    if (m.type === 'state') return this.applyState(m)
    if (m.type === 'repo') return this.gotRepo(m)
    if (m.type === 'merged') {
      if (this.room.cwd && existsSync(path.join(this.room.cwd, '.git'))) await serial(this.room.cwd, () => git(this.room.cwd, 'pull', '-q', '--ff-only'))
      return
    }
    if (m.type === 'run') return this.run(m)
    if (m.type === 'kill') this.runs.get(m.runId)?.kill()
    if (m.type === 'denied') {
      s.note = String(m.why || 'Хозяин не пустил в чат').slice(0, 200)
      this.room.msgs.push({ id: rnd(8), t: 'ev', time: nowT(), ico: 'x', h: s.note })
      return this.d.push(this.room)
    }
  }

  private applyState(m: any) {
    const r = this.room
    const meta = m.meta || {}
    // своё у гостя: папка проекта, группа, архив и название, если он его менял
    const keep = { id: r.id, cwd: r.cwd, shared: r.shared, raw: r.raw, created: r.created, group: r.group, archived: r.archived, renamed: r.renamed, ...(r.renamed ? { title: r.title } : {}) }
    Object.assign(r, meta, keep)
    r.shared = { ...keep.shared!, host: meta.shared?.host || keep.shared!.host, repo: meta.shared?.repo || keep.shared!.repo, url: meta.shared?.url || keep.shared!.url, base: meta.shared?.base || keep.shared!.base, faces: meta.shared?.faces || keep.shared!.faces }
    if (m.full) {
      r.msgs = Array.isArray(m.msgs) ? m.msgs : []
      r.tl = Array.isArray(m.tl) ? m.tl.reverse() : []
    } else {
      for (const x of m.msgs || []) {
        const i = r.msgs.findIndex((y) => y.id === x.id)
        if (i >= 0) r.msgs[i] = x
        else r.msgs.push(x)
      }
      for (const e of m.tl || []) if (!r.tl.some((y) => y.id === e.id)) r.tl.unshift(e)
      if (r.tl.length > 400) r.tl.length = 400
    }
    r.updated = Date.now()
    this.d.push(r)
  }

  /** Хозяин прислал репозиторий: принимаем приглашение на GitHub и забираем проект к себе */
  private async gotRepo(m: any) {
    const s = this.room.shared!
    const okSeg = (x: string) => /^[\w.-]{1,100}$/.test(x) && !/^\.+$/.test(x)
    const [owner, name] = String(m.repo || '').split('/')
    if (!owner || !name || !okSeg(owner) || !okSeg(name) || String(m.repo).split('/').length !== 2) return
    // без тестового режима — только репозиторий на GitHub
    if (!process.env.ARTEL_TEST_ORIGIN && String(m.url || '') !== `https://github.com/${m.repo}`) return
    Object.assign(s, { repo: m.repo, url: m.url, base: m.base || 'main', host: m.host })
    if (this.room.cwd && existsSync(path.join(this.room.cwd, '.git'))) return this.d.push(this.room)
    const parent = s.parent || path.join(os.homedir(), 'Artel')
    const dir = path.join(parent, m.repo.split('/')[1])
    s.note = 'Принимаю приглашение в репозиторий на GitHub'
    this.d.push(this.room)
    const onGithub = /^https:\/\/github\.com\//.test(m.url || '')
    const inv = onGithub ? await sh('gh', ['api', 'user/repository_invitations']) : { code: 1, out: '[]' }
    try {
      for (const i of JSON.parse(inv.out || '[]')) if (i?.repository?.full_name === m.repo) await sh('gh', ['api', '-X', 'PATCH', `user/repository_invitations/${i.id}`])
    } catch {}
    if (!existsSync(path.join(dir, '.git'))) {
      s.note = `Скачиваю проект в ${dir}`
      this.d.push(this.room)
      mkdirSync(parent, { recursive: true })
      const c = onGithub ? await sh('gh', ['repo', 'clone', m.repo, dir], undefined, 600_000) : await sh('git', ['clone', '-q', '--', String(m.url), dir], undefined, 600_000)
      if (c.code !== 0) {
        s.note = 'Не получилось скачать проект: ' + c.out.slice(-200)
        return this.d.push(this.room)
      }
    }
    this.room.cwd = dir
    s.note = ''
    this.d.push(this.room)
  }

  /** Шаг своего агента по команде старосты хозяина: в своей рабочей копии и ветке, результат — на GitHub */
  private async run(m: any) {
    const s = this.room.shared!
    const send = (x: any) => this.link.send({ ...x, to: m.from })
    const fail = (error: string) => send({ type: 'done', runId: m.runId, result: { ok: false, text: '', tokens: 0, denials: [], error } })
    const h = m.agent?.h as Agent['h']
    const bin = h === 'codex' ? this.d.bins.codex : h === 'ag' ? this.d.bins.agy : h === 'claude' ? this.d.bins.claude : null
    if (!bin) return fail(`на ПК ${this.d.nick()} нет этой программы`)
    if (!this.room.cwd || !existsSync(path.join(this.room.cwd, '.git'))) return fail(`у ${this.d.nick()} проект ещё не скачан`)
    const branch = String(m.branch || '')
    if (!/^artel\/[\w.-]+$/.test(branch) || !/^[\w-]+$/.test(String(m.agent?.id))) return fail('неверная задача')
    // у каждого агента своя рабочая копия: два агента одного ПК не мешают друг другу
    const wt = path.join(this.room.cwd + '-artel', m.agent.id)
    const base = String(m.base || s.base || 'main')
    const prep = await serial(this.room.cwd, async () => {
      if ((await git(this.room.cwd, 'fetch', '-q', 'origin')).code !== 0) return 'не получилось обновить проект с GitHub'
      if (!existsSync(path.join(wt, '.git'))) {
        const w = await git(this.room.cwd, 'worktree', 'add', '-f', '-B', branch, wt, `origin/${base}`)
        return w.code === 0 ? '' : 'не получилось подготовить рабочую копию: ' + w.out.slice(-160)
      }
      await git(wt, 'stash', '-u', '-q')
      const c = await git(wt, 'checkout', '-q', '-f', '-B', branch, `origin/${base}`)
      return c.code === 0 ? '' : 'не получилось переключить ветку: ' + c.out.slice(-160)
    })
    if (prep) return fail(prep)
    const o0 = (m.opts || {}) as RunOpts
    const o: RunOpts = { cwd: wt, prompt: String(o0.prompt || ''), model: o0.model, effort: o0.effort, resume: o0.resume, system: o0.system, allowed: Array.isArray(o0.allowed) ? o0.allowed.map(String) : undefined, disallowed: Array.isArray(o0.disallowed) ? o0.disallowed.map(String) : undefined, readOnly: !!o0.readOnly, noTools: !!o0.noTools, timeoutMs: o0.timeoutMs, agents: o0.agents, askRules: o0.askRules, full: !!o0.full, network: !!o0.network, light: true, untrusted: true }
    const full = !!o.full && !!s.allowFull // полный доступ на моём ПК — только если я сам его разрешил
    const opts: RunOpts = {
      ...o,
      cwd: wt,
      full,
      network: full ? o.network : false,
      // без полного доступа команды — только безопасные или те, что я сам разрешил на своём ПК (а не что прислал хозяин)
      allowed: full ? o.allowed : o.allowed?.filter((x) => !/^(Bash|PowerShell|command)/.test(x) || SAFE_RULE.test(x) || (s.approved || []).includes(x)),
      askRules: full ? o.askRules : undefined,
      mcp: h === 'ag' ? undefined : this.d.mcpFile(this.room.id, m.agent.id) || undefined,
      dirs: [path.join(os.homedir(), '.claude', 'skills'), ...(full ? [os.tmpdir()] : [])]
    }
    const runner = h === 'codex' ? runCodex : h === 'ag' ? runAgy : runClaude
    const on = (e: AgentEvent) => (e.k === 'limits' ? this.d.setLimits(h, e.windows) : send({ type: 'ev', runId: m.runId, e }))
    const run = process.env.ARTEL_FAKE_AGENT ? fakeRun(opts, on) : runner(bin, opts, on)
    this.runs.set(m.runId, run)
    const r = await run.done
    this.runs.delete(m.runId)
    let pushed = ''
    let pushErr = ''
    if (!r.killed) {
      const name = `${m.agent.id} (${this.d.nick()})`
      pushed = await serial(this.room.cwd, async () => {
        if (!(await commitAll(wt, `Artel: шаг ${name}`, this.d.nick()))) return ''
        const risky = (await git(wt, 'diff', '--name-only', 'HEAD~1', 'HEAD')).out.split('\n').filter((f) => RISKY_FILE.test(f))
        if (risky.length) return (pushErr = `агент изменил настройки агентов или git (${risky.slice(0, 3).join(', ')}) — такое через мост не отправляется`), ''
        for (let i = 0; i < 3; i++) {
          const p = await git(wt, 'push', '-q', '-f', 'origin', branch)
          if (p.code === 0) return branch
          pushErr = p.out.slice(-200)
          await new Promise((res) => setTimeout(res, 2000 * (i + 1)))
        }
        return ''
      })
    }
    // коммит остался в локальной ветке гостя: при сбое отправки работа не пропадает, но и принятой не считается
    if (pushErr) return send({ type: 'done', runId: m.runId, result: { ok: false, text: r.text, sessionId: r.sessionId, tokens: r.tokens, denials: [], error: `правки сохранены у ${this.d.nick()} в ветке ${branch}, но не отправлены: ${pushErr}`, ctx: r.ctx } })
    send({ type: 'done', runId: m.runId, branch: pushed || undefined, result: { ok: r.ok, text: r.text, sessionId: r.sessionId, tokens: r.tokens, denials: r.denials, error: r.error, killed: r.killed, ctx: r.ctx } })
  }
  close() {
    this.link.close()
    for (const r of this.runs.values()) r.kill()
  }
}

/** Ненастоящий агент для проверки моста: создаёт файл и отчитывается, лимиты не тратит */
function fakeRun(o: RunOpts, on: (e: AgentEvent) => void): Run {
  const done = (async () => {
    on({ k: 'tool', id: '1', name: 'Write', input: { file_path: path.join(o.cwd, 'guest.txt'), content: 'привет от гостя' } })
    writeFileSync(path.join(o.cwd, 'guest.txt'), 'привет от гостя\n')
    await new Promise((r) => setTimeout(r, 800))
    on({ k: 'text', text: 'Создал guest.txt' })
    return { ok: true, text: 'Создал guest.txt с приветом от гостя.', tokens: 0, denials: [], sessionId: 'fake-session' } as RunResult
  })()
  return { done, kill: () => {} }
}

/* ======================= ВНЕШНИЙ ВХОД ======================= */
const hosts = new Map<string, HostShare>()
const guests = new Map<string, GuestShare>()

export function startHost(room: Room, d: BridgeDeps) {
  if (!room.shared || room.shared.role !== 'host' || hosts.has(room.id)) return
  hosts.set(room.id, new HostShare(room, d))
}

/** Зеркало общего чата у гостя: выглядит как обычный движок, но все действия уходят хозяину */
export function startGuest(room: Room, d: BridgeDeps) {
  if (!room.shared || room.shared.role !== 'guest' || guests.has(room.id)) return
  const g = new GuestShare(room, d)
  guests.set(room.id, g)
  const local: Record<string, unknown> = {
    room,
    dispose: () => (g.close(), guests.delete(room.id)),
    checkpoint: () => null,
    // разрешение на своём ПК запоминаем у себя: потом пускаем только то, что одобрил сам
    permission: (msgId: string, yes: boolean) => {
      const m = room.msgs.find((x) => x.id === msgId)
      if (yes && m?.cmd && room.agents[m.a || '']?.owner === d.nick()) {
        const c = m.cmd
        room.shared!.approved = [...new Set([...(room.shared!.approved || []), `Bash(${c})`, `PowerShell(${c})`, `command(${c})`, c])].slice(-200)
      }
      g.act('permission', [msgId, yes])
      return Promise.resolve()
    },
    permAll: () => {
      for (const m of room.msgs) if (m.t === 'perm' && m.permState === 'ask' && room.agents[m.a || '']?.owner === d.nick()) (local.permission as (id: string, y: boolean) => Promise<void>)(m.id, true)
      return Promise.resolve()
    },
    note: () => {}
  }
  d.setEngine(
    room.id,
    new Proxy(local, { get: (t, k: string) => (k in t ? t[k] : k === 'then' ? undefined : (...args: unknown[]) => (g.act(k, args), Promise.resolve())) })
  )
}

export const hostChanged = (room: Room) => hosts.get(room.id)?.changed()
export const remoteRun = (room: Room, a: Agent, opts: RunOpts, on: (e: AgentEvent) => void): Run => {
  const h = hosts.get(room.id)
  if (h) return h.remoteRun(a, opts, on)
  return { done: Promise.resolve({ ok: false, text: '', tokens: 0, denials: [], error: 'общий чат не подключён' }), kill: () => {} }
}
export function stopShare(id: string) {
  hosts.get(id)?.close()
  hosts.delete(id)
  guests.get(id)?.close()
  guests.delete(id)
}
export const isGuest = (id: string) => guests.has(id)
