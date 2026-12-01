// Демо «Города»: правдоподобные данные + спокойный интерфейс вокруг сцены. В Artel данные придут из api.rooms/onRooms.
import { createTown, type TownRoom, type TownAgent } from './town'

const ag = (id: string, h: TownAgent['h'], name: string, model: string, status: TownAgent['status'], doing: string, extra: Partial<TownAgent> = {}): TownAgent => ({ id, h, name, model, status, doing, color: '#7eb8ff', ...extra })
const now = Date.now()
let rooms: TownRoom[] = [
  { id: 'scanhub', title: 'ScanHub', phase: 'working', color: '#3f6fb0', updated: now, plan: { done: 4, total: 6 }, agents: [
    ag('lead', 'claude', 'Староста', 'Opus', 'work', 'проверяет «Вкладки панели»', { lead: true }),
    ag('codex', 'codex', 'Codex', 'gpt-6-luna', 'work', 'правит ui/app.css'),
    ag('ag', 'ag', 'Antigravity', 'Gemini 4 Carbon', 'work', 'читает pages.js'),
    ag('watch', 'claude', 'Дозорный', 'Haiku', 'idle', 'следит за планом', { watch: true })
  ] },
  { id: 'coffee', title: 'Лендинг кофейни', phase: 'working', color: '#8a4f6e', updated: now - 6e4, plan: { done: 1, total: 3 }, agents: [
    ag('lead', 'claude', 'Староста', 'Opus', 'idle', 'свободен', { lead: true }),
    ag('ag', 'ag', 'Antigravity', 'Gemini 4 Neon', 'wait', 'ждёт разрешения: npm install'),
    ag('ds', 'ds', 'DeepSeek', 'deepseek-v4', 'work', 'правит index.html')
  ] },
  { id: 'artel', title: 'Artel', phase: 'working', color: '#3d7a62', updated: now - 12e4, plan: { done: 2, total: 5 }, agents: [
    ag('lead', 'claude', 'Староста', 'Opus', 'work', 'составляет план', { lead: true }),
    ag('claude', 'claude', 'Claude Code', 'Sonnet', 'work', 'правит src/main/room.ts'),
    ag('codex', 'codex', 'Codex', 'gpt-6-luna', 'work', 'читает src/renderer/graph.ts')
  ] },
  { id: 'pomodoro', title: 'Помодоро', phase: 'done', color: '#6b6a3a', updated: now - 864e5, plan: { done: 3, total: 3 }, agents: [
    ag('lead', 'claude', 'Староста', 'Opus', 'idle', 'свободен', { lead: true }),
    ag('codex', 'codex', 'Codex', 'gpt-6-luna', 'idle', 'свободен')
  ] },
  { id: 'quote', title: 'Цитата дня', phase: 'idle', color: '#5a5f8a', updated: now - 2e8, agents: [ag('lead', 'claude', 'Староста', 'Opus', 'idle', 'свободен', { lead: true }), ag('claude', 'claude', 'Claude Code', 'Sonnet', 'idle', 'свободен')] },
  { id: 'vasya-game', title: 'Игра Васи', phase: 'working', color: '#8a6a3a', updated: now - 3e4, host: 'Вася', plan: { done: 1, total: 4 }, agents: [
    ag('lead', 'claude', 'Староста', 'Opus', 'work', 'раздаёт задачи', { lead: true }),
    ag('claude2', 'claude', 'Claude Code · Вася', 'Sonnet', 'work', 'правит game.ts')
  ] }
]

const $ = (id: string) => document.getElementById(id)!
const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)
const town = createTown($('stage'), {
  onRoom: (id) => card(id),
  onAgent: (id, a) => feed(`${rooms.find((r) => r.id === id)!.agents.find((x) => x.id === a)!.name}: открыто окно агента`),
  onOpenRoom: (id) => feed(`Открыть чат «${rooms.find((r) => r.id === id)!.title}»`)
})
let filter: 'all' | 'mine' | 'friend' = 'all'
const visible = () => rooms.filter((r) => (filter === 'all' ? true : filter === 'mine' ? !r.host : !!r.host))
function counts() {
  const all = rooms.flatMap((r) => r.agents)
  const w = all.filter((a) => a.status === 'work').length
  const q = all.filter((a) => a.status === 'wait').length
  const f = all.filter((a) => a.status === 'idle').length
  $('counts').innerHTML = `<span><i class="dot work"></i>${w} работают</span>${q ? `<span><i class="dot wait"></i>${q} ждёт тебя</span>` : ''}<span><i class="dot"></i>${f} свободны</span>`
}
function card(id: string | null) {
  const el = $('card')
  const r = id ? rooms.find((x) => x.id === id) : null
  if (!r) return el.classList.remove('on')
  const st = (a: TownAgent) => (a.status === 'wait' ? 'wait' : a.status === 'work' ? 'work' : '')
  el.innerHTML = `<div class="c-h"><h2>${esc(r.title)}</h2>${r.host ? `<span class="c-host">мастерская ${esc(r.host)}</span>` : ''}</div>
    ${r.plan ? `<div class="c-plan"><div class="c-bar"><i style="width:${(r.plan.done / r.plan.total) * 100}%"></i></div><span>план ${r.plan.done} из ${r.plan.total}</span></div>` : ''}
    <ul class="c-list">${r.agents.map((a) => `<li><i class="dot ${st(a)}"></i><b>${esc(a.name)}</b><span>${esc(a.doing)}</span></li>`).join('')}</ul>
    <div class="c-act"><button class="btn pri">Открыть чат</button><button class="btn">${r.phase === 'working' ? 'Пауза' : 'Продолжить'}</button></div>`
  el.classList.add('on')
}
const items: { t: string; at: number }[] = []
function feed(t: string) {
  items.unshift({ t, at: Date.now() })
  items.length = Math.min(items.length, 4)
  $('feed').innerHTML = items.map((i) => `<div>${esc(i.t)}</div>`).join('')
}
document.querySelectorAll<HTMLButtonElement>('[data-f]').forEach((b) =>
  b.addEventListener('click', () => {
    filter = b.dataset.f as typeof filter
    document.querySelectorAll('[data-f]').forEach((x) => x.classList.toggle('on', x === b))
    town.set(visible())
  })
)
$('fit').addEventListener('click', () => town.fitAll())
town.set(visible())
counts()
feed('Codex правит ui/app.css в ScanHub')
feed('Antigravity ждёт тебя в «Лендинг кофейни»')

// жизнь: раз в несколько секунд кто-то меняет дело — так видно, как город отвечает на события
const life: [string, string, TownAgent['status'], string][] = [
  ['artel', 'codex', 'work', 'правит src/renderer/graph.ts'],
  ['pomodoro', 'codex', 'work', 'читает timer.js'],
  ['scanhub', 'watch', 'work', 'сверяет действия с планом'],
  ['pomodoro', 'codex', 'idle', 'свободен'],
  ['artel', 'codex', 'idle', 'свободен'],
  ['scanhub', 'watch', 'idle', 'следит за планом']
]
let k = 0
if (!new URLSearchParams(location.search).has('still')) setInterval(() => {
  const [rid, aid, status, doing] = life[k++ % life.length]
  rooms = rooms.map((r) => (r.id !== rid ? r : { ...r, agents: r.agents.map((a) => (a.id === aid ? { ...a, status, doing } : a)) }))
  town.set(visible())
  counts()
  const r = rooms.find((x) => x.id === rid)!
  feed(`${r.agents.find((a) => a.id === aid)!.name} ${status === 'idle' ? 'освободился' : doing} · ${r.title}`)
}, 5000)
// для снимков: ?focus=id — сразу выбрать мастерскую
const f = new URLSearchParams(location.search).get('focus')
if (f) setTimeout(() => town.focus(f, new URLSearchParams(location.search).has('still')), 300)
;(window as unknown as { town: typeof town }).town = town
