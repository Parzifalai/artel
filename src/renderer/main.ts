// Интерфейс Artel: стартовый экран, общий чат, план старосты, ход работы, окна агентов, темы
import './styles.css'
import type { Agent, Env, GraphData, GraphNode, Limits, MobileStatus, Msg, Pending, RawLine, Room, Skill } from '../shared/types'
import { Backdrop, FinishWave, drawThumb, migrateTheme, THEMES } from './bg'
import type { GraphViewer } from './graph'
import type { TownController } from './town/view'
import { OceanEngine } from './ocean/engine'

declare global {
  interface Window {
    artel: any
  }
}
const api = window.artel
type Summary = Pick<Room, 'id' | 'title' | 'cwd' | 'dm' | 'updated' | 'phase' | 'paused' | 'members' | 'agents' | 'shared' | 'group' | 'archived'> & {
  plan?: { done: number; total: number }
}

/* ======================= СОСТОЯНИЕ ======================= */
let env: Env
let settings: { nick: string; recent: string[]; avatar?: string } = { nick: 'ты', recent: [] }
let rooms: Summary[] = []
let limits: Record<string, Limits> = {}
let cur: Room | null = null
let bd: Backdrop
let fw: FinishWave | null = null
let pending: Pending[] = []
const drafts = new Map<string, string>() // недописанные ответы на вопросы агентов: не теряются при обновлении экрана
const S = {
  view: 'home' as 'home' | 'chat' | 'skills' | 'friends' | 'town',
  drawer: null as string | null,
  tab: 'feed',
  tlOpen: false,
  tlTab: 'feed',
  tlWho: null as string | null,
  tlOpenId: null as string | null,
  planOpen: false,
  deliver: 'queue' as 'queue' | 'now' | 'chat',
  joinDir: '', // куда скачать проект общего чата
  addRoom: '', // «+» в шапке чата: в какой чат добавить агента
  folded: JSON.parse(localStorage.getItem('artel.folded') || '[]') as string[], // свёрнутые группы чатов
  townHidden: JSON.parse(localStorage.getItem('artel.townHidden') || '[]') as string[], // чаты, скрытые в «Городе»
  relay: '', // адрес сервера-посредника (для вкладки «Друзья»)
  cwd: '',
  mode: 'auto',
  workers: new Set<string>(),
  // команда на стартовом экране: агенты, добавленные «+» (claude, codex2…), по порядку
  extra: [] as string[],
  // черновик «+»: программа, модель и мощность, пока агент не добавлен
  draft: null as null | { h: string; model: string; effort: string },
  watch: true,
  budget: 'eco' as 'eco' | 'bal' | 'max',
  skills: [] as Skill[],
  skQuery: '',
  // по умолчанию — «Океан»; «Туманность», «Планета» и «Открытый стол» стали сценами «Космоса»
  theme: migrateTheme(localStorage.getItem('artel.theme') || 'ocean'),
  needsOpen: false,
  needsSeen: new Set<string>(),
  mSel: 0, // выбранная строка в подсказке «@» и «/»
  ws: 'overview', // вкладка боковой панели: overview, tl, changes, files, browser, term
  brPing: false, // агент открыл страницу в браузере, пока вкладка закрыта
  access: (localStorage.getItem('artel.access') || 'edits') as 'ask' | 'edits' | 'full',
  sideOff: localStorage.getItem('artel.sideOff') === '1',
  bgPaused: localStorage.getItem('artel.bgPaused') === '1',
  thQuery: '',
  talk: localStorage.getItem('artel.talk') || 'quick', // по умолчанию — быстрое совещание: один раунд, дешевле
  // модели на стартовом экране: пусто — по режиму расхода
  models: JSON.parse(localStorage.getItem('artel.models') || '{}') as Record<string, { model?: string; effort?: string }>,
  imgs: [] as string[], // прикреплённые фото в чате (data:image/...)
  homeImgs: [] as string[], // прикреплённые фото на главном экране
  reply: null as null | { id: string; who: string; text: string }, // цитируемое сообщение для ответа
  mobile: null as MobileStatus | null, // статус мобильного веб-пульта
  graphOpen: false
}
let graphViewer: GraphViewer | null = null
/** Какие модели можно выбрать у каждого агента */
const GEM_MODELS = ['gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-neon-high', 'gemini-3.8-flash-high']
const DS_MODELS = ['deepseek-v4-pro', 'deepseek-flash']
const MODEL_LIST = (id: string): string[] =>
  id === 'lead'
    ? ['opus', 'sonnet', ...(env?.agy ? GEM_MODELS.slice(0, 2) : []), ...(env?.ds ? DS_MODELS : [])]
    : (id = hOf(id)) === 'codex'
      ? [...new Set([env?.codexModel, 'gpt-5.5', 'gpt-5.5-mini'].filter(Boolean) as string[])]
      : id === 'ag'
        ? GEM_MODELS
        : id === 'ds'
          ? DS_MODELS
          : ['opus', 'sonnet', 'haiku']
/** Модель по режиму расхода — то, что будет, если ничего не выбирать */
function defaultModel(id: string) {
  if (id !== 'lead') id = hOf(id)
  if (id === 'lead') return { model: 'opus', effort: S.budget === 'eco' ? 'high' : 'max' }
  const effort = S.budget === 'eco' ? 'medium' : S.budget === 'bal' ? 'high' : 'max'
  if (id === 'codex') return { model: env?.codexModel || '', effort }
  if (id === 'ag') return { model: S.budget === 'eco' ? 'gemini-4-carbon-medium' : 'gemini-4-carbon-high', effort }
  if (id === 'ds') return { model: S.budget === 'eco' ? 'deepseek-flash' : 'deepseek-v4-pro', effort }
  return { model: S.budget === 'max' ? 'opus' : 'sonnet', effort }
}
const chosen = (id: string) => ({ ...defaultModel(id), ...Object.fromEntries(Object.entries(S.models[id] || {}).filter(([, v]) => v)) })
const mLabel = (id: string, m: string) =>
  hOf(id) === 'ag' || /^gemini/.test(m) ? gem(m).replace(/^Gemini /, '') : hOf(id) === 'ds' ? (MODEL_LABEL[m] || m).replace(/^DeepSeek /, '') : MODEL_LABEL[m] || m
/** Файлы проекта в рабочей панели */
const FS = { room: '', open: new Set<string>(), dirs: new Map<string, { name: string; dir: boolean; rel: string }[]>(), file: '' as string, text: '', note: '' }
/** Изменения: git diff или правки из хода работы */
let diffState: { room: string; repo: boolean; text: string; status?: string } | null = null
/** Терминал: вывод по чатам, история команд */
const TERM = new Map<string, { out: string; running: boolean }>()
const termHist: string[] = []
let termHi = -1
/** Браузер: адрес и последнее действие агента */
const BR = { url: '', title: '', act: '', loading: false, phone: false, actAt: 0 }

/* ======================= ПОМОЩНИКИ ======================= */
const $ = (id: string) => document.getElementById(id)!
const esc = (s: string) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const ico = (n: string) => `<svg class="ico"><use href="#i-${n}"/></svg>`
const plural = (n: number, a: string, b: string, c: string) => (n % 10 === 1 && n % 100 !== 11 ? a : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? b : c)
const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() || p
const HN: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', ag: 'Antigravity', ds: 'DeepSeek' }
/** Программа агента по id: claude2 → claude */
const hOf = (id: string) => id.replace(/[2-9]$/, '')
const numOf = (id: string) => /[2-9]$/.exec(id)?.[0] || ''
/** Логотипы программ агентов (символы в index.html): Claude, OpenAI Codex, Antigravity, DeepSeek */
const GL: Record<string, string> = Object.fromEntries(['claude', 'codex', 'ag', 'ds'].map((h) => [h, `<svg class="lg" aria-hidden="true"><use href="#lg-${h}"/></svg>`]))
const MODEL_LABEL: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', 'deepseek-v4-pro': 'DeepSeek V4 Pro', 'deepseek-flash': 'DeepSeek V4.1 Flash' }
const EFF: [string, string][] = [['low', 'низкое'], ['medium', 'среднее'], ['high', 'высокое'], ['max', 'максимум']]
const effLabel = (e: string) => EFF.find((x) => x[0] === e)?.[1] || esc(e)
/** Мощность в чипе агента — четыре столбика вместо слова, слово в подсказке */
const effBars = (e: string) => {
  const n = EFF.findIndex((x) => x[0] === e) + 1
  return n ? `<span class="eff-bars" data-l="${n}" title="Мощность: ${effLabel(e)}" aria-label="мощность ${effLabel(e)}"><i></i><i></i><i></i><i></i></span>` : ` <small>${esc(e)}</small>`
}
const gem = (id: string) => id.replace(/^gemini-/, 'Gemini ').replace(/-(low|medium|high|xhigh)$/, (_m, l) => ` ${l[0].toUpperCase()}${l.slice(1)}`).replace(/-/g, ' ').replace(/\b(carbon|neon|argon|flash|hydrogen)\b/g, (w) => w[0].toUpperCase() + w.slice(1))
const modelLabel = (a: Agent) => esc(a.h === 'codex' ? a.model || env?.codexModel || 'Codex' : a.h === 'ag' ? gem(a.model) : a.h === 'ds' ? (MODEL_LABEL[a.model] || a.model || env?.dsModel || 'DeepSeek').replace(/^DeepSeek /, '') : MODEL_LABEL[a.model] || a.model)
const agentName = (a: Agent) => (a.lead ? 'Староста' : a.watch ? 'Дозорный' : HN[a.h] + (numOf(a.id) ? ' ' + numOf(a.id) : ''))
/** Как позвать агента через @ — то же, что понимает основной процесс */
const ALIAS_BASE: Record<string, string> = { староста: 'lead', старосте: 'lead', lead: 'lead', claude: 'claude', клод: 'claude', codex: 'codex', кодекс: 'codex', ag: 'ag', antigravity: 'ag', gemini: 'ag', джемини: 'ag', ds: 'ds', dsh: 'ds', deepseek: 'ds', дипсик: 'ds' }
// второй, третий… агент той же программы: @claude2, @кодекс2, @gemini3, @ds2
const ALIAS: Record<string, string> = new Proxy(ALIAS_BASE, { get: (t, k) => (typeof k !== 'string' ? undefined : t[k] ?? ((m) => (m && t[m[1]] && t[m[1]] !== 'lead' ? t[m[1]] + m[2] : undefined))(/^(.+?)([2-9])$/.exec(k))) })
const HANDLE: Record<string, string> = new Proxy({ lead: 'староста' } as Record<string, string>, { get: (t, k) => (typeof k === 'string' ? t[k] ?? (/^(claude|codex|ag|ds)[2-9]?$/.test(k) ? k : undefined) : undefined) })
/** Роли на одно сообщение: @codex:критик */
const ROLES: [string, string][] = [['критик', 'Ищет слабые места и ошибки'], ['ревьюер', 'Проверяет код: корректность, крайние случаи'], ['архитектор', 'Думает об устройстве, не пишет лишнего'], ['тестировщик', 'Ищет, как сломать, и проверяет'], ['дизайнер', 'Оценивает вид по скиллам дизайна'], ['безопасник', 'Ищет уязвимости и утечки'], ['оптимизатор', 'Ищет, где медленно и дорого'], ['объясни', 'Объясняет простыми словами']]
const AUDIT_CAT: Record<string, string> = { core: 'основы SEO', technical: 'техническое', perf: 'скорость', links: 'ссылки', images: 'картинки', security: 'безопасность', crawl: 'обход роботом', schema: 'структурированные данные', a11y: 'доступность', content: 'текст', social: 'соцсети', eeat: 'доверие', url: 'адреса', mobile: 'мобильная версия', i18n: 'языки', legal: 'юридическое', js: 'JavaScript', redirect: 'переадресации', htmlval: 'валидность HTML', geo: 'ИИ-поиск' }
const TALKS: [string, string, string][] = [
  ['debate', 'Спор', 'Каждый предлагает подход, потом отвечают друг другу. Два раунда'],
  ['quick', 'Быстро', 'Один раунд предложений, решает староста. Дешевле всего'],
  ['redteam', 'Красная команда', 'Один предлагает план, остальные ищут, где он сломается'],
  ['delphi', 'Delphi', 'Независимые оценки сложности и рисков, потом каждый пересматривает свою']
]
const sig = (a: Agent) => `(${modelLabel(a)}, ${a.owner})`
const fullName = (a: Agent) => `${HN[a.h]} ${sig(a)}`
const statusCls = (a: Agent, paused: boolean) => (paused && a.status !== 'idle' ? 'paused' : a.status === 'work' ? 'work' : a.status === 'error' || a.status === 'stopped' ? 'paused' : 'wait')
/** Цвет агента: у каждой программы свой, у второго и третьего той же программы — другой оттенок, у старосты — светлый нейтральный */
const AG_COLORS: Record<string, string[]> = {
  claude: ['#e9a462', '#f0cf6b', '#e8837a', '#d9b08c'],
  codex: ['#86b4f0', '#6fd3c8', '#8f9cf5', '#9fd0f5'],
  ag: ['#bda4f3', '#e79ad6', '#a3b8ff', '#d3a8ff'],
  ds: ['#5b8def', '#6bc5f8', '#7d9df7', '#58d5c9']
}
function agentColor(a: Agent) {
  if (a.lead) return '#e6e8ef'
  if (a.watch) return '#9aa0ae'
  const n = Number(numOf(a.id) || 1) - 1
  const list = AG_COLORS[a.h] || ['#cfd3dc']
  return list[n % list.length]
}
function mark(a: Agent, cls = '', st = true, hover = true) {
  return `<span class="mark ${a.h} ${a.lead ? 'lead' : ''} ${cls}" style="--c:${agentColor(a)}" ${hover ? `data-ag="${a.id}"` : ''} role="button" tabindex="0" aria-label="${esc(fullName(a))}">${a.watch ? '◎' : GL[a.h]}${st ? `<span class="st ${statusCls(a, !!cur?.paused)}"></span>` : ''}</span>`
}
function toast(t: string) {
  const e = $('toast')
  e.textContent = t
  e.classList.add('on')
  clearTimeout((e as any)._t)
  ;(e as any)._t = setTimeout(() => e.classList.remove('on'), 2600)
}
/** Ники друзей в комнате (без собственного ника и без имён агентов) */
function roomFriendMap(r: Room | null): Map<string, string> {
  const out = new Map<string, string>()
  if (!r) return out
  const selfA = (env?.nick || '').trim().toLowerCase()
  const selfB = (settings.nick || '').trim().toLowerCase()
  const add = (n?: string) => {
    const clean = (n || '').trim()
    if (!clean) return
    const low = clean.toLowerCase()
    if (low === selfA || low === selfB || (ALIAS[low] && r.agents[ALIAS[low]])) return
    if (!out.has(low)) out.set(low, clean)
  }
  add(r.shared?.host)
  for (const n of r.shared?.admitted || []) add(n)
  for (const p of r.shared?.peers || []) add(p.nick)
  for (const a of Object.values(r.agents)) add(a.owner)
  for (const m of r.msgs) add(m.by)
  return out
}
function rich(s: string) {
  // блоки кода откладываем в сторону, чтобы внутри них не срабатывала разметка и переносы
  const blocks: string[] = []
  let h = esc(s.trim()).replace(/```[\w-]*\n?([\s\S]*?)```/g, (_m, c) => `\u0000${blocks.push(`<pre class="code">${c}</pre>`) - 1}\u0000`)
  h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>')
  h = h.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  const friends = roomFriendMap(cur)
  h = h.replace(/@([\p{L}\p{N}_.-]+)/gu, (all, w) => {
    const clean = w.replace(/[.-]+$/, '')
    const suffix = w.slice(clean.length)
    const low = clean.toLowerCase()
    const id = ALIAS[low]
    if (id) return `<span class="at ${hOf(id)}">@${clean}</span>${suffix}`
    if (friends.has(low) || low === 'друг' || low === 'другу' || low === 'friend') return `<span class="at friend">@${clean}</span>${suffix}`
    return all
  })
  return h.replace(/\n/g, '<br>').replace(/\u0000(\d+)\u0000/g, (_m, i) => blocks[+i])
}
const diffCard = (c: { file: string; add: number; del: number; lines: [string, string][] }) =>
  `<div class="card"><div class="card-h"><span class="mono">${esc(c.file)}</span><span class="r"><span class="add">+${c.add}</span><span class="del">−${c.del}</span></span></div><div class="diff">${c.lines.map(([k, l]) => `<div class="${k}">${esc(l)}</div>`).join('')}</div></div>`
const ST: Record<string, [string, string]> = { done: ['ok', 'готово'], review: ['wait', 'на проверке'], blocked: ['wait', 'ждёт'], work: ['n', 'в работе'], todo: ['n', 'в очереди'] }
/** Статус задачи для глаз: «ждёт разрешения», а агент уже продолжает после ответа — значит «в работе» */
const tStatus = (r: Room, p: Room['plan'][number]) => (p.status === 'blocked' && r.agents[p.agent]?.status === 'work' ? 'work' : p.status)
/** Над чем сейчас агент: его задача из плана (в работе, на доделке или ждёт ответа) */
const taskOf = (r: Room, id: string) => r.plan.find((p) => p.agent === id && tStatus(r, p) === 'work') || r.plan.find((p) => p.agent === id && (p.status === 'blocked' || p.status === 'review'))
/** ids — показать только эти задачи (карточка плана в истории чата не должна «знать» про задачи, добавленные позже) */
function planOf(r: Room, ids?: string[]) {
  return ids ? r.plan.filter((p) => ids.includes(p.id)) : r.plan
}
function taskList(r: Room, ids?: string[]) {
  return `<ol class="tasks">${planOf(r, ids).map((p, i) => {
    const a = r.agents[p.agent]
    const s = ST[tStatus(r, p)] || ST.todo
    const wait = p.after?.length && p.status === 'todo' ? ` <span class="sig">после ${p.after.map((x) => r.plan.findIndex((q) => q.id === x) + 1).filter((n) => n > 0).join(', ')}</span>` : ''
    return `<li title="${esc(p.details)}"><span class="n">${i + 1}</span><span>${esc(p.title)}${wait}</span><span class="who2">${a ? mark(a, 'sm', false, false) + HN[a.h] + ` <span class="sig">(${esc(modelLabel(a))})</span>` : ''}</span><span class="tag ${s[0]}">${s[1]}</span></li>`
  }).join('')}</ol>`
}
/** Этапы работы команды: где мы сейчас */
const STAGES: [string, string][] = [['discuss', 'Совещание'], ['planning', 'План'], ['working', 'Работа и проверки'], ['final', 'Финальная проверка'], ['done', 'Готово']]
function stageBar(r: Room) {
  const cur = r.quick ? 2 : Math.max(0, STAGES.findIndex(([k]) => k === r.phase))
  const steps = (r.quick ? STAGES.filter(([k]) => k === 'working' || k === 'done') : STAGES).map(([k, n]) => {
    const i = STAGES.findIndex(([x]) => x === k)
    return `<li class="${i < cur || r.phase === 'done' ? 'past' : i === cur ? 'now' : ''}">${esc(n)}</li>`
  })
  return `<ol class="stages">${steps.join('')}</ol>`
}
function elapsed(r: Room) {
  const end = r.phase === 'done' || r.phase === 'idle' || r.paused ? r.updated : Date.now()
  const min = Math.max(0, Math.round((end - r.created) / 60000))
  return min < 60 ? `${min} мин` : `${Math.floor(min / 60)} ч ${min % 60} мин`
}
const totalTok = (r: { agents: Record<string, Agent> }) => Math.round(Object.values(r.agents).reduce((s, a) => s + a.tok, 0))

/** Обновить содержимое узла, только если HTML изменился (клики по неизменённым кнопкам не теряются) */
function patch(el: HTMLElement, html: string) {
  if ((el as any)._h === html) return false
  ;(el as any)._h = html
  el.innerHTML = html
  return true
}

/* ======================= ЛИМИТЫ И КОНТЕКСТ ======================= */
function untilText(ts: number) {
  if (!ts) return ''
  const m = Math.max(0, Math.round((ts * 1000 - Date.now()) / 60000))
  return m < 60 ? `через ${m} мин` : m < 2880 ? `через ${Math.round(m / 60)} ч` : `через ${Math.round(m / 1440)} дн`
}
function limitsHtml(h: string) {
  const l = limits[h]
  if (!l || !l.windows.length) return `<div class="lim-note">${esc(l?.note || 'Нет данных')}</div>`
  return l.windows.map((w) => `<div class="lim"><span>${esc(w.name)}</span><span class="bar"><i style="width:${Math.min(100, w.used)}%;${w.used > 85 ? 'background:var(--neg)' : w.used > 60 ? 'background:var(--wait)' : ''}"></i></span><b>${w.used}%</b><small>${untilText(w.resetsAt)}</small></div>`).join('') + (l.plan ? `<div class="lim-note">тариф: ${esc(l.plan)}</div>` : '')
}
function ctxHtml(a: Agent) {
  const max = a.ctxMax || 200
  const used = a.ctx || 0
  const pct = Math.min(100, Math.round((used / max) * 100))
  return `<div class="lim"><span>контекст</span><span class="bar"><i style="width:${pct}%;${pct > 70 ? 'background:var(--wait)' : ''}"></i></span><b>${pct}%</b><small>${used} из ${max} тыс.</small></div>`
}

/* ======================= САЙДБАР ======================= */
function renderSide() {
  const team = rooms.filter((r) => !r.dm)
  const dms = rooms.filter((r) => r.dm)
  const waits = (id: string) => pending.filter((p) => p.room === id).length
  // чаты по группам: сначала без группы, потом каждая группа (сворачивается), в конце архив
  const chatRow = (r: Summary) => `<div class="row-w" data-room="${r.id}"><button class="row ${S.view === 'chat' && cur?.id === r.id ? 'on' : ''}" data-click="ui.open('${r.id}')"><span class="grow">${esc(r.title)}</span>${waits(r.id) ? `<span class="needs-n sm" title="Ждёт твоего ответа">${waits(r.id)}</span>` : ['working', 'planning', 'final', 'discuss'].includes(r.phase) ? `<span class="dot ${r.paused ? 'off' : ''}" title="${r.paused ? 'на паузе' : 'команда работает'}"></span>` : ''}<span class="meta">${new Date(r.updated).toTimeString().slice(0, 5)}</span></button><button class="row-more" data-pop data-click="ui.chatMenu(this,'${r.id}')" title="Переименовать, группа, архив, удалить" aria-label="Действия с чатом">${ico('more')}</button></div>`
  const live = team.filter((r) => !r.archived)
  const groups = [...new Set(live.map((r) => r.group).filter(Boolean))] as string[]
  const sec = (key: string, title: string, list: Summary[], fold: boolean) => list.length ? `<button class="sec sec-btn" data-click="ui.foldGroup(${esc(JSON.stringify(key))})" aria-expanded="${!fold}">${ico(fold ? 'right' : 'down')}<span>${esc(title)}</span><span class="meta">${list.length}</span></button>${fold ? '' : list.map(chatRow).join('')}` : ''
  const html = sec('__team__', 'Командные чаты', live.filter((r) => !r.group), S.folded.includes('__team__')) + groups.map((g) => sec(g, g, live.filter((r) => r.group === g), S.folded.includes(g))).join('') + sec('\u0000archive', 'Архив', team.filter((r) => r.archived), !S.folded.includes('\u0000archive-open'))
  patch($('chats'), team.length ? html : `<p class="side-note">Здесь появятся чаты команды. Начни с задачи на главном экране</p>`)
  const dmsFold = S.folded.includes('__dms__')
  patch($('dmsSec'), `${ico(dmsFold ? 'right' : 'down')}<span>Личные чаты</span><span class="meta">${dms.length}</span>`)
  $('dmsSec').setAttribute('aria-expanded', String(!dmsFold))
  patch($('dms'), dms.length && !dmsFold ? dms.map((r) => { const a = r.agents[r.dm!]; return `<button class="row ${S.view === 'chat' && cur?.id === r.id ? 'on' : ''}" data-click="ui.open('${r.id}')">${mark(a, 'sm', false, false)}<span class="grow">${HN[a.h]} <span class="sig">${esc(sig(a))}</span></span></button>` }).join('') : '')
  $('nickMeta').textContent = settings.nick
  $('skCount').textContent = String(S.skills.length || '')
  $('townRow').classList.toggle('on', S.view === 'town')
  const workingN = live.flatMap((r) => Object.values(r.agents || {})).filter((a) => a.status === 'work').length
  $('townCount').textContent = workingN ? String(workingN) : ''
  $('skillsRow').classList.toggle('on', S.view === 'skills')
  $('friendsRow').classList.toggle('on', S.view === 'friends')
  const sharedN = rooms.filter((r) => r.shared).length
  $('frCount').textContent = sharedN ? String(sharedN) : ''
  $('dmsSec').classList.toggle('hidden', !dms.length)
  $('dms').classList.toggle('hidden', !dms.length || dmsFold)
  const harnesses: [string, boolean, string][] = [
    ['claude', !!env.claude, env.claudeVersion],
    ['codex', !!env.codex, env.codexVersion],
    ['ag', !!env.agy, env.agyVersion],
    ['ds', !!env.ds, env.dsVersion || '']
  ]
  const shortUntil = (ts: number) => {
    if (!ts) return ''
    const m = Math.max(0, Math.round((ts * 1000 - Date.now()) / 60000))
    if (m < 60) return `${m}м`
    if (m < 2880) return `${Math.floor(m / 60)}ч${m % 60 ? ` ${m % 60}м` : ''}`
    return `${Math.round(m / 1440)}д`
  }
  // всегда видимая компактная полоска лимитов и таймеров сброса (как в Orca)
  const limItems = harnesses
    .filter((h) => h[1])
    .map(([h, , v]) => {
      const w = limits[h]?.windows?.[0]
      const pct = w ? Math.round(w.used) : null
      const cls = pct !== null ? (pct >= 85 ? 'neg' : pct >= 60 ? 'wait' : 'pos') : ''
      const rst = w?.resetsAt ? shortUntil(w.resetsAt) : ''
      return `<div class="lim-chip ${cls}" data-lim="${h}" title="${esc(HN[h])}${v ? ` · ${esc(v)}` : ''}"><span class="mark ${h} xs">${GL[h]}</span><b>${pct !== null ? `${pct}%` : '—'}</b>${rst ? `<small>${rst}</small>` : ''}</div>`
    })
    .join('')
  patch($('pcs'), `<div class="lim-strip">${limItems}</div>`)
}

/* ======================= СТАРТОВЫЙ ЭКРАН ======================= */
const MODES: [string, string, string][] = [
  ['auto', 'Сами решайте', 'Команда обсуждает подход, староста выбирает схему и раздаёт роли'],
  ['one', 'Пишет один, проверяют все', 'Один агент пишет, остальные ищут ошибки'],
  ['split', 'Каждый делает свою часть', 'Задачу делят на куски, староста собирает'],
  ['debate', 'Спорят, решаю я', 'Агенты предлагают варианты и спорят, выбираешь ты']
]
const BUDGETS: [string, string, string][] = [
  ['eco', 'Экономно', 'Opus только у старосты, остальные на средних моделях и среднем усилии'],
  ['bal', 'Сбалансированно', 'Исполнители на сильных моделях с высоким усилием'],
  ['max', 'Максимум', 'Все на самых сильных моделях. Быстро тратит лимиты']
]
let homeSetInit = false
/** Ряд агентов не переносится: лишнее уезжает вбок, край мягко гаснет с той стороны, где есть ещё */
function picksFade() {
  const p = $('picks')
  p.classList.toggle('fade-l', p.scrollLeft > 2)
  p.classList.toggle('fade-r', p.scrollLeft + p.clientWidth < p.scrollWidth - 2)
}
let picksWired = false
function wirePicks() {
  if (picksWired) return
  picksWired = true
  const p = $('picks')
  p.addEventListener('scroll', picksFade, { passive: true })
  // колесо мыши крутит ряд вбок
  p.addEventListener('wheel', (e) => {
    if (p.scrollWidth <= p.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return
    e.preventDefault()
    p.scrollLeft += e.deltaY
  }, { passive: false })
  new ResizeObserver(picksFade).observe(p)
}
function renderHome() {
  wirePicks()
  $('projName').textContent = S.cwd ? base(S.cwd) : 'Выбрать папку проекта'
  $('modeName').textContent = MODES.find((m) => m[0] === S.mode)![1] + (S.talk !== 'debate' && (S.mode === 'auto' || S.mode === 'debate') ? `, ${TALKS.find((t) => t[0] === S.talk)![1].toLowerCase()}` : '')
  $('watchName').textContent = S.watch ? 'Дозорный: Haiku' : 'Без дозорного'
  renderAccess()
  ;($('watchBtn') as HTMLElement).style.color = S.watch ? '' : 'var(--t3)'
  const has = (h: string) => (h === 'claude' ? !!env.claude : h === 'codex' ? !!env.codex : h === 'ds' ? !!env.ds : !!env.agy)
  const picks: [string, string, boolean][] = S.extra.map((id) => [id, HN[hOf(id)] + (numOf(id) ? ' ' + numOf(id) : ''), has(hOf(id))])
  // чип агента: имя, модель и мощность (клик — сменить), крестик — убрать из команды
  patch($('picks'), picks.map(([id, name, ok]) => {
    const c = chosen(id)
    // компактно: логотип программы (+ номер второго такого же агента), полное имя — в подсказке
    return `<span class="pick on ${ok ? '' : 'off'}"><span class="pick-t" title="${esc(name)}"><span class="mark ${hOf(id)} sm">${GL[hOf(id)]}</span>${numOf(id) ? `<b class="pick-n">${numOf(id)}</b>` : ''}</span><button class="pick-m" data-pop data-click="ui.popModel(this,'${id}')" title="Сменить модель и мощность" aria-label="Модель ${name}">${esc(mLabel(id, c.model) || 'по умолчанию')}${hOf(id) !== 'ag' ? effBars(c.effort) : ''}<svg class="ico"><use href="#i-down"/></svg></button><button class="pick-x" data-click="ui.removePick('${id}')" title="Убрать из команды" aria-label="Убрать ${name}">${ico('x')}</button></span>`
  }).join(''))
  // «+» вне прокручиваемого ряда — всегда на виду, сколько бы агентов ни было
  patch(
    $('pickAdd'),
    `<button class="pick-add ${S.extra.length ? '' : 'first'}" data-pop data-click="ui.popAdd(this)" title="Можно начать сразу со старостой или добавить исполнителей сейчас" aria-label="Добавить агента">${ico('plus')}${S.extra.length ? '' : '<span>Добавить агента</span>'}</button>`
  )
  ;($('homeInput') as HTMLTextAreaElement).placeholder = chosen('lead').model === 'none'
    ? S.extra.length ? 'Напиши задачу — агенты обсудят её между собой и разберут работу сами' : 'Без старосты нужен хотя бы один агент: добавь его кнопкой «+»'
    : S.extra.length
    ? 'Например: сделайте лендинг для кофейни с формой брони'
    : 'Напиши задачу или вопрос — ответит староста. Исполнителей можно добавить кнопкой «+» сейчас или уже в чате'
  $('picks').classList.toggle('hidden', !S.extra.length)
  picksFade()
  renderHomeAttach()
  const l = chosen('lead')
  const noLead = l.model === 'none'
  const lh = /^gemini/.test(l.model) ? 'ag' : /^deepseek/.test(l.model) ? 'ds' : 'claude'
  patch($('leadBtn'), noLead ? `${ico('users')}Без старосты<svg class="ico"><use href="#i-down"/></svg>` : `<span class="mark ${lh} sm lead">${GL[lh]}</span>Староста: ${esc(mLabel('lead', l.model))}<svg class="ico"><use href="#i-down"/></svg>`)
  $('leadBtn').title = noLead ? 'Без старосты: каждый — свой агент, они договариваются между собой прямо в чате. Нажми, чтобы вернуть старосту' : `Староста на ${mLabel('lead', l.model)}: планирует, раздаёт задачи и принимает работу. Нажми, чтобы сменить модель`
  // кнопка «Настройки»: коротко — папка проекта, в подсказке — всё сразу
  $('setSum').textContent = S.cwd ? base(S.cwd) : 'Настройки'
  $('setBtn').title = [S.cwd ? `Папка: ${base(S.cwd)}` : 'Папка не выбрана', noLead ? 'Без старосты' : `Староста: ${mLabel('lead', l.model)}`, $('watchName').textContent, $('modeName').textContent].join(' · ')
  if (!homeSetInit) {
    homeSetInit = true
    ui.toggleSet(!S.cwd || !!localStorage.getItem('artel.setOpen'))
  }
  const st = (ok: boolean, t: string) => `<span><span class="dot ${ok ? '' : 'off'}"></span>${esc(t)}</span>`
  patch(
    $('homeStatus'),
    st(!!env.claude, `Claude Code ${env.claudeVersion.split(' ')[0] || 'не найден'}`) +
      st(!!env.codex, `Codex ${env.codexVersion.split(' ')[1] || env.codexVersion || 'не найден'}`) +
      st(!!env.agy, env.agy ? env.agyVersion.replace('agy', 'Antigravity') : 'Antigravity не найден') +
      st(!!env.ds, env.ds ? `DeepSeek ${(env.dsVersion || '').replace(/^dsh\s*/i, '') || 'готов'}` : 'DeepSeek не найден') +
      `<span><span class="dot"></span>На твоих подписках</span>`
  )
}
function popOpen(btn: HTMLElement, html: string, w = 320) {
  const p = $('pop')
  p.innerHTML = html
  p.style.width = w + 'px'
  const r = btn.getBoundingClientRect()
  p.classList.add('on')
  p.style.maxHeight = ''
  const below = innerHeight - r.bottom - 14
  const above = r.top - 14
  // помещается снизу — снизу; иначе туда, где больше места, и не выше края окна (лишнее — прокруткой)
  const down = p.offsetHeight <= below || below >= above
  const room = Math.max(160, down ? below : above)
  if (p.offsetHeight > room) p.style.maxHeight = room + 'px'
  const top = down ? r.bottom + 6 : Math.max(8, r.top - Math.min(p.offsetHeight, room) - 6)
  p.style.top = top + 'px'
  p.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px'
}
const closePop = () => $('pop').classList.remove('on')
document.addEventListener('click', (e) => {
  const t = e.target as HTMLElement
  if (!t.closest('#pop') && !t.closest('.selbtn') && !t.closest('[data-pop]')) closePop()
  if (S.planOpen && !t.closest('#planbar') && !t.closest('#planPill')) {
    S.planOpen = false
    if (cur) renderPlanbar(cur)
  }
})
const optRow = (on: boolean, title: string, desc: string, fn: string) => `<button class="opt2" data-click="${fn}"><span>${esc(title)}${on ? '<svg class="ico chk"><use href="#i-check"/></svg>' : ''}</span>${desc ? `<em>${esc(desc)}</em>` : ''}</button>`

/** Аватарка человека: картинка или первая буква ника */
const face = (src: string | undefined, nick: string) => (src ? `<img class="face" src="${esc(src)}" alt="${esc(nick)}">` : `<span class="mark sm pal">${esc((nick || '?').slice(0, 1).toUpperCase())}</span>`)

/* ======================= ОБЩИЙ ЧАТ ======================= */
function shareStatus(r: Room) {
  const sh = r.shared!
  const peers = (sh.peers || []).filter((p) => p.nick !== env?.nick)
  return `<div class="share-st"><div><span class="dot ${sh.online ? '' : 'off'}"></span>${sh.online ? 'Связь с сервером есть' : 'Нет связи с сервером, Artel переподключается'}</div>${peers.length ? peers.map((p) => `<div><span class="dot"></span>${esc(p.nick)} в сети${p.role === 'host' ? ', хозяин чата' : ''}</div>`).join('') : '<div><span class="dot off"></span>Друг пока не подключился</div>'}${sh.repo ? `<div>${ico('git')}<button class="lnk" data-click="ui.openUrl(${esc(JSON.stringify(sh.url || ''))})">${esc(sh.repo)}</button>, ветка ${esc(sh.base || 'main')}</div>` : ''}${sh.note ? `<div class="sig">${esc(sh.note)}</div>` : ''}</div>`
}
function inviteCard(r: Room) {
  const code = r.shared!.code
  return `<h2>Общий чат</h2><p class="lead">Отправь другу этот код. Ему нужен Artel, вход в GitHub (gh auth login) и тот же сервер-посредник. Его агенты войдут в команду сами, как только он подключится.</p><div class="invite-code"><b>${esc(code)}</b><button class="btn sec sm" data-click="ui.copyCode('${code}')">${ico('copy')}Скопировать</button></div>${shareStatus(r)}<div class="m-foot"><button class="btn pri" data-click="ui.closeModal()">Готово</button></div>`
}

/** Вкладка «Друзья»: общие чаты, вход по коду, сервер-посредник */
function renderFriends() {
  const shared = rooms.filter((r) => r.shared)
  const row = (r: Summary) => {
    const sh = r.shared!
    const who = sh.role === 'host' ? 'ты ведёшь' : `ведёт ${esc(sh.host || 'друг')}`
    const peers = (sh.peers || []).filter((p) => p.nick !== env?.nick).map((p) => esc(p.nick)).join(', ')
    return `<button class="sk fr-row" data-click="ui.open('${r.id}')"><div><div class="sk-name">${esc(r.title)}</div><div class="sk-desc">${who} · код ${esc(sh.code)}${peers ? ` · в сети: ${peers}` : ''}</div></div><span class="tag ${sh.online ? 'ok' : 'n'}">${sh.online ? 'на связи' : 'нет связи'}</span></button>`
  }
  $('friends').innerHTML = `<div class="sk-wrap">
  <div class="sk-top drag"><div><h2>Друзья</h2><p>Общий чат на двоих: вы пишете команде наравне, агенты друга работают на его ПК и его подписках, а код идёт через приватный репозиторий GitHub</p></div></div>
  <div class="fr-acts"><button class="btn pri" data-click="ui.joinForm()">${ico('bridge')}Войти по коду</button><span class="sig">Пригласить друга — через боковую панель ${ico('panel')} в правом верхнем углу чата</span></div>
  <div class="sk-h">Общие чаты</div>
  <div class="sk-list">${shared.map(row).join('') || '<div class="sk"><div class="sk-desc">Пока нет. Открой командный чат и пригласи друга или войди по его коду</div></div>'}</div>
  <div class="sk-h">Сервер-посредник</div>
  <div class="sk-list"><div class="sk"><div><div class="sk-name">${S.relay ? esc(S.relay.replace(/^https?:\/\//, '')) : 'не указан'}</div><div class="sk-desc">Через него два Artel передают сообщения общего чата. У друга должен быть тот же адрес</div></div><button class="btn" data-click="ui.relaySetup()">Изменить</button></div></div>
  </div>`
}

/* ======================= ЧАТ ======================= */
const msgReplyHtml = (m: Msg) =>
  m.reply ? `<button class="reply-q" data-click="ui.jumpMsg(${esc(JSON.stringify(m.reply.id))})">${ico('reply')}<div><b>${esc(m.reply.who)}</b><span>${esc(m.reply.text)}</span></div></button>` : ''
const msgImgsHtml = (m: Msg) =>
  m.images?.length
    ? `<div class="msg-imgs ${m.images.length === 1 ? 'one' : ''} ">${m.images.map((src, i) => `<button class="msg-img" data-click="ui.viewImg('${m.id}',${i})" title="Открыть фото"><img src="${esc(src)}" alt="Фото ${i + 1}" loading="lazy"></button>`).join('')}</div>`
    : ''
const replyBtnHtml = (m: Msg) => `<button class="reply-btn" data-click="ui.reply('${m.id}')" title="Ответить на сообщение">${ico('reply')}<span>Ответить</span></button>`

function renderCompExtra() {
  const box = document.getElementById('compExtra')
  if (!box) return
  if (!S.reply && !S.imgs.length) {
    box.classList.add('hidden')
    patch(box, '')
    return
  }
  box.classList.remove('hidden')
  const rep = S.reply
    ? `<div class="comp-reply">${ico('reply')}<div class="cr-body"><b>Ответ для ${esc(S.reply.who)}</b><span>${esc(S.reply.text)}</span></div><button class="icbtn sm" data-click="ui.clearReply()" title="Убрать цитату" aria-label="Убрать цитату">${ico('x')}</button></div>`
    : ''
  const imgs = S.imgs.length
    ? `<div class="comp-imgs">${S.imgs.map((src, i) => `<div class="comp-thumb"><img src="${esc(src)}" alt="Фото ${i + 1}" data-click="ui.previewDraftImg(${i},false)"><button class="thumb-x" data-click="ui.rmImg(${i},false)" title="Убрать фото" aria-label="Убрать фото">${ico('x')}</button></div>`).join('')}</div>`
    : ''
  patch(box, rep + imgs)
}

function renderHomeAttach() {
  const box = document.getElementById('homeAttach')
  if (!box) return
  if (!S.homeImgs.length) {
    box.classList.add('hidden')
    patch(box, '')
    return
  }
  box.classList.remove('hidden')
  patch(
    box,
    `<div class="comp-imgs">${S.homeImgs.map((src, i) => `<div class="comp-thumb"><img src="${esc(src)}" alt="Фото ${i + 1}" data-click="ui.previewDraftImg(${i},true)"><button class="thumb-x" data-click="ui.rmImg(${i},true)" title="Убрать фото" aria-label="Убрать фото">${ico('x')}</button></div>`).join('')}</div>`
  )
}

function renderMsg(r: Room, m: Msg) {
  if (m.t === 'ev') return `<div class="event">${ico(m.ico || 'dot')}<span>${rich(m.h)}</span>${m.act === 'team' && r.quick ? `<button class="btn sec sm" data-click="ui.escalate()">${ico('users')}Сделать всей командой</button>` : ''}</div>`
  if (m.t === 'me' && m.by && m.by !== env?.nick) {
    return `<div class="msg friend"><span class="markwrap">${face(r.shared?.faces?.[m.by], m.by)}</span><div class="msg-b"><div class="msg-h"><span class="who">${esc(m.by)}</span><span class="meta">друг, на равных</span>${replyBtnHtml(m)}<time>${m.time}</time></div>${msgReplyHtml(m)}${msgImgsHtml(m)}${m.h ? `<div class="txt">${rich(m.h)}</div>` : ''}</div></div>`
  }
  if (m.t === 'me') {
    const to = (m.to || []).map((id) => r.agents[id]).filter(Boolean)
    const toHtml = to.length ? `<span class="to">только для ${to.map((a) => `<span class="to-a">${mark(a, 'xs', false, false)}${esc(agentName(a))}</span>`).join('')}</span>` : ''
    return `<div class="msg mine"><div class="msg-b"><div class="msg-h">${replyBtnHtml(m)}${toHtml}<time>${m.time}</time></div><div class="bubble">${msgReplyHtml(m)}${msgImgsHtml(m)}${m.h ? `<div class="b-txt">${rich(m.h)}</div>` : ''}</div>${m.read ? `<div class="read ${m.queued ? 'queued' : ''}">${ico(m.queued ? 'clock' : 'checks')}${esc(m.read)}</div>` : ''}</div>${settings.avatar ? `<span class="markwrap me-face">${face(settings.avatar, settings.nick)}</span>` : ''}</div>`
  }
  if (m.t === 'chain') return chainCard(r, m)
  const a = r.agents[m.a || '']
  if (!a) return ''
  if (m.t === 'error') return `<div class="event" style="color:var(--neg)">${ico('x')}<span>${esc(m.h)}</span></div>`
  if (m.t === 'watch') return `<div class="watch-row">${mark(a, 'sm', false)}<div><b>Дозорный</b> <span class="sig">${esc(sig(a))}</span>: ${rich(m.h)}</div>${m.tag ? `<span class="tag ${m.tag[0]}">${esc(m.tag[1])}</span>` : ''}</div>`
  const head = `<span class="markwrap">${mark(a)}</span><div class="msg-b"><div class="msg-h"><span class="who" style="color:var(--${a.h})" data-ag="${a.id}">${a.lead ? HN[a.h] : esc(agentName(a))} <span class="sig">${esc(sig(a))}</span></span>${a.lead ? '<span class="lead-tag">староста</span>' : `<span class="meta">${esc(a.role)}</span>`}${m.tag ? `<span class="tag ${m.tag[0]}">${esc(m.tag[1])}</span>` : ''}${replyBtnHtml(m)}<time>${m.time}</time></div>`
  // у сообщения агента — его цвет, таймер шага («Работал 1м 12с») и сворачиваемый список шагов прямо в чате
  const fmtDur = (ms?: number) => {
    if (!ms || ms < 1000) return ''
    const s = Math.round(ms / 1000)
    return s < 60 ? `${s}с` : `${Math.floor(s / 60)}м ${s % 60}с`
  }
  const dur = fmtDur(m.durMs)
  const log = m.stepLog || []
  const steps = a.watch
    ? ''
    : dur || log.length
      ? `<details class="inline-steps"><summary>${ico('activity')}<span>${dur ? `Работал ${dur}` : 'Выполнено'}${log.length ? ` · ${log.length} ${plural(log.length, 'шаг', 'шага', 'шагов')}` : ''}</span>${ico('down')}</summary>${log.length ? `<ul class="ist-list">${log.slice(0, 20).map((s) => `<li><span class="ist-k">${esc(TLV[s.k] || s.k)}</span><code>${esc(s.text)}</code></li>`).join('')}</ul>` : ''}<button class="st-open" data-click="ui.steps('${a.id}')">${ico('ext')}Открыть все шаги</button></details>`
      : `<button class="st-open" data-click="ui.steps('${a.id}')" title="Что агент делал: шаги, команды, снимки">${ico('activity')}Шаги</button>`
  const wrap = (x: string) => `<div class="msg ag-msg ${a.lead ? 'lead-msg' : ''}" style="--c:${agentColor(a)}">${head}${msgReplyHtml(m)}${msgImgsHtml(m)}${x}${m.t === 'm' || m.t === 'plan' || m.t === 'review' || m.t === 'final' ? steps : ''}</div></div>`
  if (m.t === 'plan') return wrap(`<div class="txt">${rich(m.h)}</div><div class="card"><div class="card-h">${ico('flow')}План<span class="r">${planOf(r, m.tasks).filter((p) => p.status === 'done').length} из ${planOf(r, m.tasks).length} готово</span></div>${taskList(r, m.tasks)}<div class="card-f">${ico('bulb')}Каждый исполнитель меняет только свои файлы, поэтому все работают параллельно</div></div>`)
  if (m.t === 'review') {
    const t = r.plan.find((p) => p.id === m.task)
    const ok = m.verdict === 'ok'
    return wrap(`<div class="txt">${rich(m.h)}</div><div class="card review"><div class="card-h">${ico('git')}${esc(t?.title || 'Проверка')}<span class="r">${ok ? '<span class="tag ok">принято</span>' : '<span class="tag wait">нужны правки</span>'}</span></div>${m.fixes?.length ? `<ul>${m.fixes.map((f, i) => `<li><span class="n">${i + 1}</span><span>${esc(f)}</span></li>`).join('')}</ul>` : ''}</div>`)
  }
  if (m.t === 'perm') {
    const st = m.permState
    const theirs = !!r.shared && a.owner !== env?.nick
    const foot = st === 'ask' && theirs ? `<span class="tag wait">решает ${esc(a.owner)}</span><small>Команда на его ПК: разрешить может только он</small>` : st === 'ask' ? `<button class="btn pri" data-click="ui.perm('${m.id}',true)">Разрешить</button><button class="btn sec" data-click="ui.perm('${m.id}',false)">Отклонить</button><small>Команда выполнится в папке проекта</small>` : `<span class="tag ${st === 'yes' ? 'ok' : 'no'}">${st === 'yes' ? 'разрешено' : 'отклонено'}</span><small>${st === 'yes' ? 'Агент продолжает с этой командой' : 'Агент ищет другой способ'}</small>`
    return wrap(`<div class="txt">${rich(m.h)}</div><div class="card perm ${st === 'ask' ? 'ask' : ''}"><pre><span>$</span> ${esc(m.cmd || '')}</pre><div class="acts">${foot}</div></div>`)
  }
  if (m.t === 'ask') return wrap(askCard(r.id, m, false))
  if (m.t === 'audit') {
    const s = m.score ?? 0
    const tone = s >= 85 ? 'ok' : s >= 60 ? 'wait' : 'no'
    return wrap(`<div class="card audit"><div class="card-h">${ico('search')}SEO-аудит сайта<span class="r mono">${esc((m.url || '').replace(/^https?:\/\//, ''))}</span></div><div class="au-body"><div class="au-score ${tone}"><b>${s}</b><small>из 100</small></div><div class="au-cats">${(m.cats || []).map(([c, v]) => `<div class="au-cat"><span>${esc(AUDIT_CAT[c] || c)}</span><span class="bar"><i style="width:${v}%"></i></span><b>${v}</b></div>`).join('') || '<p>Все категории в порядке</p>'}</div></div>${m.h ? `<div class="au-note">${esc(m.h)}</div>` : ''}${m.issues?.length ? `<ul class="au-issues">${m.issues.map((i) => `<li class="${i.startsWith('●') ? 'f' : 'w'}">${esc(i.slice(2))}</li>`).join('')}</ul>` : ''}<div class="acts"><button class="btn pri" data-click="ui.fixAudit('${m.id}')">${ico('edit')}Исправить</button>${m.url ? `<button class="btn sec" data-click="ui.openUrl(${esc(JSON.stringify(m.url))})">${ico('globe')}Открыть сайт</button>` : ''}<small>seomator, 398 правил. HTTPS и заголовки сервера не в счёт</small></div></div>`)
  }
  if (m.t === 'final') return wrap(`<div class="txt">${rich(m.h)}</div><div class="card final"><div class="card-h">${ico('checks')}Работа принята старостой<span class="r"><span class="tag ok">готово</span></span></div>${taskList(r, m.tasks)}<div class="stats">${(m.stats || []).map(([b, s]) => `<div><b>${esc(b)}</b><small>${esc(s)}</small></div>`).join('')}</div></div>`)
  return wrap(`<div class="txt">${rich(m.h)}</div>`)
}
/** Цепочка «потом»: шаги по очереди и их состояние */
function chainCard(r: Room, m: Msg) {
  const ST2: Record<string, [string, string]> = { wait: ['n', r.paused ? 'ждёт «Продолжить»' : 'ждёт'], work: ['wait', 'работает'], done: ['ok', 'готово'], fail: ['no', 'не вышло'] }
  return `<div class="msg"><span class="markwrap"></span><div class="msg-b"><div class="card chain"><div class="card-h">${ico('flow')}Цепочка: шаги по очереди, каждый получает результат предыдущего</div><ol class="ch-steps">${(m.steps || []).map((s, i) => {
    const a = r.agents[s.agent]
    return `<li class="${s.state}"><span class="n">${i + 1}</span>${a ? mark(a, 'sm', false, false) : '<span></span>'}<div><b>${a ? esc(agentName(a)) : esc(s.agent)}${s.role ? ` <span class="role">${esc(s.role)}</span>` : ''}</b><span class="st-t">${esc(s.text.replace(/@[\p{L}\p{N}_]+(:[\p{L}]+)?\s*/gu, '').slice(0, 140))}</span></div><span class="tag ${ST2[s.state][0]}">${ST2[s.state][1]}</span></li>`
  }).join('')}</ol></div></div></div>`
}
/** Вопрос агента владельцу: в чате и в окне «Нужно от тебя» одна и та же карточка с вариантами и полем ответа */
function askCard(roomId: string, m: Msg, compact: boolean) {
  const open = m.askState === 'open'
  const head = compact ? '' : `<div class="card-h">${ico('ask')}Вопрос тебе<span class="r">${open ? '<span class="tag wait">ждёт ответа</span>' : m.askState === 'skip' ? '<span class="tag">без ответа</span>' : '<span class="tag ok">отвечено</span>'}</span></div>`
  const q = `<div class="ask-q">${rich(m.h)}</div>`
  if (!open) return `<div class="card ask">${head}${q}${m.answer ? `<div class="ask-a"><small>Твой ответ</small>${rich(m.answer)}</div>` : ''}</div>`
  const opts = m.options?.length ? `<div class="ask-opts">${m.options.map((o) => `<button class="btn sec" data-click="ui.answer('${roomId}','${m.id}',${esc(JSON.stringify(o))})">${esc(o)}</button>`).join('')}</div>` : ''
  return `<div class="card ask open">${head}${q}${opts}<div class="ask-form"><textarea rows="1" data-draft="${m.id}" data-room="${roomId}" placeholder="${m.options?.length ? 'Или напиши свой ответ' : 'Твой ответ'}" aria-label="Ответ на вопрос"></textarea><button class="send" aria-label="Ответить" data-click="ui.answerTyped('${roomId}','${m.id}')">${ico('send')}</button></div></div>`
}
/** После перерисовки вернуть в поля ответа то, что владелец уже начал писать */
function fillDrafts(root: ParentNode) {
  for (const t of root.querySelectorAll<HTMLTextAreaElement>('textarea[data-draft]')) {
    const v = drafts.get(t.dataset.draft!) || ''
    if (t.value !== v && document.activeElement !== t) t.value = v
  }
}
function renderUsagePill(r: Room) {
  const pill = document.getElementById('usagePill')
  if (!pill) return
  const ags = r.members.map((id) => r.agents[id]).filter(Boolean)
  if (!ags.length) return pill.classList.add('hidden')
  const maxPct = ags.reduce((m, a) => {
    const pct = Math.min(100, Math.round(((a.ctx || 0) / (a.ctxMax || 200)) * 100))
    return Math.max(m, pct)
  }, 0)
  const totalTok = Math.round(ags.reduce((s, a) => s + (a.tok || 0), 0))
  const limTotal = Math.round(Object.values(r.limSpent || {}).reduce((s, v) => s + v, 0) * 10) / 10
  const cls = maxPct >= 80 ? 'err' : maxPct >= 55 ? 'warn' : 'ok'
  pill.classList.remove('hidden')
  const limPart = limTotal > 0 ? ` · +${limTotal}% лим.` : totalTok > 0 ? ` · ${totalTok}k` : ''
  patch(pill, `<span class="usg-dot ${cls}"></span><span>Контекст ${maxPct}%${limPart}</span>`)
}
function renderPlanbar(r: Room) {
  renderUsagePill(r)
  const pb = $('planbar')
  const pill = $('planPill')
  if (r.dm || !r.plan.length) {
    pb.classList.add('hidden')
    pb.classList.remove('open')
    pill.classList.add('hidden')
    return
  }
  const done = r.plan.filter((p) => p.status === 'done').length
  const work = r.plan.filter((p) => tStatus(r, p) === 'work').length
  pill.classList.remove('hidden')
  pill.classList.toggle('on', S.planOpen)
  pill.setAttribute('aria-expanded', String(S.planOpen))
  const dotCls = r.paused ? 'paused' : work > 0 ? 'work' : done === r.plan.length ? 'done' : 'idle'
  patch(pill, `<span class="pp-dot ${dotCls}"></span><span>${done}/${r.plan.length} ${plural(r.plan.length, 'задача', 'задачи', 'задач')}</span><svg class="ico chev ${S.planOpen ? 'open' : ''}"><use href="#i-down"/></svg>`)
  if (!S.planOpen) {
    pb.classList.add('hidden')
    pb.classList.remove('open')
    return
  }
  pb.classList.remove('hidden')
  pb.classList.add('open')
  const stage = STAGES.find(([k]) => k === r.phase)?.[1] || 'Работа'
  const now = Object.values(r.agents)
    .filter((a) => a.status === 'work' && !a.watch)
    .map((a) => {
      const t = taskOf(r, a.id)
      return `<li>${mark(a, 'sm', false, false)}<b>${esc(agentName(a))}</b><span>${t ? `«${esc(t.title)}»` : a.lead ? 'координирует команду' : 'отвечает в чат'}</span><span class="sig">${esc(a.doing)}</span></li>`
    })
  patch(
    pb,
    `<div class="planbar-h">${r.agents.lead ? mark(r.agents.lead, 'sm', false, false) : ''}<b class="stg">${esc(r.paused ? 'Пауза' : stage)}</b><span>${done} из ${r.plan.length} готово${work ? `, в работе ${work}` : ''}</span><span class="speed"><span title="Сколько команда уже работает над задачей">${ico('clock')}${elapsed(r)}</span></span><button class="icbtn sm" data-click="ui.togglePlan()" aria-label="Закрыть план">${ico('x')}</button></div><div class="planbar-b">${stageBar(r)}${now.length ? `<div class="now-h">Сейчас</div><ul class="now">${now.join('')}</ul>` : ''}<div class="now-h">Задачи</div>${taskList(r)}</div>`
  )
}
/** Сообщения обновляются по одному: новые добавляются, изменённые заменяются, остальные не трогаются */
function renderFeed(r: Room) {
  const box = $('feed')
  if ((box as any)._room !== r.id) {
    box.innerHTML = '<div id="feedMsgs"></div><div id="feedLive"></div>'
    ;(box as any)._room = r.id
  }
  const list = $('feedMsgs')
  const seen = new Set<string>()
  let prev: Element | null = null
  for (const m of r.msgs) {
    seen.add(m.id)
    const html = renderMsg(r, m)
    let el = list.querySelector(`[data-mid="${m.id}"]`) as HTMLElement | null
    if (!el) {
      el = document.createElement('div')
      el.dataset.mid = m.id
      el.className = 'mwrap'
      if (prev) prev.after(el)
      else list.prepend(el)
    }
    patch(el, html)
    prev = el
  }
  for (const el of [...list.children]) if (!seen.has((el as HTMLElement).dataset.mid || '')) el.remove()
  fillDrafts(list)
  const working = Object.values(r.agents).filter((a) => a.status === 'work' && !r.paused)
  patch($('feedLive'), working.map((a) => {
    const t = taskOf(r, a.id)
    // живой текст: что агент пишет прямо сейчас (появляется, если программа его присылает)
    const live = a.live ? `<div class="live-text">${esc(a.live.slice(-600))}</div>` : ''
    return `<div class="typing ${live ? 'has-live' : ''}">${mark(a)}<span class="dots"><i></i><i></i><i></i></span><span class="typing-txt">${agentName(a)} ${esc(a.doing)}${t && !a.lead ? `<span class="sig"> · задача «${esc(t.title.length > 60 ? t.title.slice(0, 59) + '…' : t.title)}»</span>` : ''}</span><button class="stop-chip" data-click="ui.stopAgent('${a.id}')" title="Остановить ${esc(agentName(a))}">${ico('pause')}Стоп</button>${live}</div>`
  }).join('') + (r.phase === 'planning' && !r.paused && !working.length ? `<div class="typing"><span class="dots"><i></i><i></i><i></i></span><span class="typing-txt">Староста готовится</span><button class="stop-chip" data-click="ui.stopAgent('lead')" title="Остановить старосту">${ico('pause')}Стоп</button></div>` : ''))
}
function renderChat() {
  const r = cur
  if (!r) return
  const workersN = Object.values(r.agents).filter((a) => !a.lead && !a.watch).length
  const wrap = $('chatTitleWrap')
  if (r.dm) {
    const a = r.agents[r.dm]
    patch($('cTitle'), `Личный чат: ${HN[a.h]} <span class="sig">${esc(sig(a))}</span>`)
    wrap.title = `Личный чат с ${HN[a.h]}. Командная работа в «${r.title}» продолжается`
  } else {
    const proj = r.cwd ? `<span class="crumb-p">${esc(base(r.cwd))}</span><span class="crumb-s">/</span>` : ''
    patch($('cTitle'), `${proj}<span>${esc(r.title)}</span>`)
    const sh = r.shared
    const teamNote = r.noLead ? `без старосты, ${r.members.length} ${plural(r.members.length, 'агент', 'агента', 'агентов')}` : !workersN ? 'только староста' : `${r.members.length} ${plural(r.members.length, 'агент', 'агента', 'агентов')}`
    wrap.title = [r.cwd, r.title, sh ? `общий чат (${sh.code})` : '', teamNote, totalTok(r) ? `${totalTok(r)} тыс. токенов` : ''].filter(Boolean).join(' · ')
  }
  $('headActs').classList.toggle('hidden', !!r.dm)
  $('resumePill').classList.toggle('hidden', !r.paused || !!r.dm)
  const hb = $('hubBtn')
  hb.classList.toggle('on', S.tlOpen)
  hb.setAttribute('aria-expanded', String(S.tlOpen))
  const liveWork = !r.paused && Object.values(r.agents).some((a) => a.status === 'work')
  const hd = $('hubDot')
  hd.className = 'hub-dot ' + (liveWork || S.brPing ? 'work' : r.paused ? 'paused' : 'hidden')
  const db = $('deliverBtn')
  const isQuiet = !r.dm && (!!r.quiet || S.deliver === 'chat')
  db.classList.toggle('quiet', isQuiet)
  const dLabel = isQuiet ? 'Без агентов' : S.deliver === 'now' ? 'Прервать' : 'Не прерывать'
  const dIco = isQuiet ? 'users' : S.deliver === 'now' ? 'bolt' : 'clock'
  patch(db, `${ico(dIco)}<span>${dLabel}</span>${ico('down')}`)
  ;($('input') as HTMLTextAreaElement).placeholder = r.dm
    ? `Напиши ${HN[r.agents[r.dm].h]} лично`
    : isQuiet
      ? 'Пишешь без агентов (другу или в чат). Позови @староста или @имя, когда нужен ответ ИИ'
      : !workersN
        ? 'Напиши старосте. Исполнителей можно добавить в панели справа'
        : 'Напиши команде. @ — позвать агента или друга, / — команды'
  $('accessBtn').classList.toggle('hidden', !!r.dm || r.shared?.role === 'guest') // доступ на ПК хозяина меняет только хозяин
  renderCompExtra()
  renderToHint()
  renderAccess()
  renderPlanbar(r)
  const box = $('msgs')
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160
  renderFeed(r)
  if (nearBottom) box.scrollTop = box.scrollHeight
  renderTL()
  if (S.drawer) renderDrawer(false)
  renderNeeds()
}
let townCtrl: TownController | null = null
let townGen = 0
function closeTown() {
  townGen++
  if (townCtrl) {
    townCtrl.destroy()
    townCtrl = null
  }
}
function show(v: 'home' | 'chat' | 'skills' | 'friends' | 'town') {
  if (S.view === 'town' && v !== 'town') closeTown()
  S.view = v
  $('home').classList.toggle('hidden', v !== 'home')
  $('chat').classList.toggle('hidden', v !== 'chat')
  $('skills').classList.toggle('hidden', v !== 'skills')
  $('friends').classList.toggle('hidden', v !== 'friends')
  $('townView').classList.toggle('hidden', v !== 'town')
  if (v !== 'chat' && S.tlOpen) toggleTL()
  renderSide()
  applyTheme()
}
let ocean: OceanEngine | null = null
/** Акцент интерфейса и фон окна — от текущей темы; «Океан» рисует отдельный движок акул */
function themeTokens() {
  const th = THEMES.find((t) => t.id === S.theme) || THEMES[0]
  const rs = document.documentElement.style
  const hex = th.accent.replace('#', '')
  rs.setProperty('--accent', th.accent)
  rs.setProperty('--acc-rgb', [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(','))
  rs.setProperty('--bg', th.bg || th.sky?.[1] || '#0b0d14')
  api.overlay?.('#00000000')
  const oc = $('oceanCanvas') as HTMLCanvasElement
  const on = S.theme === 'ocean'
  document.body.classList.toggle('ocean', on)
  if (on && !ocean) ocean = new OceanEngine(oc, undefined, { theme: 'dark', pointer: true, still: S.bgPaused })
  if (!on && ocean) (ocean.destroy(), (ocean = null))
  oc.style.opacity = S.view === 'town' ? '0' : S.view === 'chat' ? '0.62' : '1'
}
function applyTheme() {
  if (!bd) return
  themeTokens()
  // на вкладке «Город» фон окна приостанавливаем, чтобы не тратить GPU
  bd.paused = S.bgPaused || S.view === 'town'
  // пейзажи на весь экран в чате чуть ярче: текст и так лежит на стекле
  const full = !!THEMES.find((t) => t.id === S.theme)?.full
  if (S.view === 'home') bd.set(S.theme, { cx: 0.875, cy: 0.4, size: 0.25 }, 1, 0.8)
  else if (S.view === 'chat') bd.set(S.theme, { cx: 0.9, cy: 0.52, size: 0.27 }, full ? 0.72 : 0.5, 0.84)
  else bd.set(S.theme, { cx: 0.9, cy: 0.55, size: 0.27 }, 0.35, 0.84)
}

/* ======================= БОКОВАЯ ПАНЕЛЬ ЧАТА (ОБЗОР И ИНСТРУМЕНТЫ) ======================= */
const TLV: Record<string, string> = { read: 'прочитал', edit: 'изменил', run: 'запустил', perm: 'просит разрешения на', check: 'проверил', msg: 'написал', plan: 'поручил', think: 'думает', help: 'подключил', search: 'искал' }
function toggleTL(resetToOverview = true) {
  S.tlOpen = !S.tlOpen
  if (S.tlOpen && resetToOverview) S.ws = 'overview'
  $('tl').classList.toggle('on', S.tlOpen)
  $('chat').classList.toggle('tl-open', S.tlOpen)
  const hb = document.getElementById('hubBtn')
  if (hb) {
    hb.classList.toggle('on', S.tlOpen)
    hb.setAttribute('aria-expanded', String(S.tlOpen))
  }
  renderTL()
  applyTheme()
  syncBrowser()
  setTimeout(syncBrowser, 420) // панель выезжает 0,35 с — после этого браузер встаёт точно на место
}
/** Переключить раздел боковой панели */
function openWs(k: string) {
  S.ws = k
  if (k === 'browser') S.brPing = false
  if (k === 'files' && cur && FS.room !== cur.id) void loadDir('', true)
  if (k === 'changes') void loadDiff()
  if (!S.tlOpen) toggleTL(false)
  else (renderTL(), syncBrowser())
  if (k === 'term') setTimeout(() => (document.getElementById('termIn') as HTMLInputElement | null)?.focus(), 60)
}
/** Встроенный браузер — настоящее окно поверх интерфейса: ставим его точно на место заглушки или прячем */
function syncBrowser() {
  const host = document.getElementById('bvHost')
  const blocked = !!S.drawer || $('mw').classList.contains('on') || $('themes').classList.contains('on')
  const vis = !!host && S.view === 'chat' && S.tlOpen && S.ws === 'browser' && !blocked
  const r = host?.getBoundingClientRect()
  api.browser('bounds', { x: r?.left || 0, y: r?.top || 0, width: r?.width || 0, height: r?.height || 0, visible: vis })
}
async function loadDir(rel: string, reset = false) {
  if (!cur) return
  if (reset) (FS.room = cur.id), FS.dirs.clear(), FS.open.clear(), (FS.file = '')
  FS.dirs.set(rel, await api.files(cur.id, rel))
  renderTL()
}
async function loadDiff() {
  if (!cur) return
  const id = cur.id
  const d = await api.gitDiff(id)
  diffState = { room: id, repo: !!d?.repo, text: d?.text || '', status: d?.status }
  renderTL()
}
function diffHtml(text: string) {
  const files = text.split(/^diff --git /m).filter(Boolean)
  return files.map((f) => {
    const name = /^a\/(\S+)/.exec(f)?.[1] || 'файл'
    const lines = f.split('\n').slice(1).filter((l) => !/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(l))
    const add = lines.filter((l) => l.startsWith('+')).length
    const del = lines.filter((l) => l.startsWith('-')).length
    return `<details class="dfile" open><summary><span class="mono">${esc(name)}</span><span class="r"><span class="add">+${add}</span><span class="del">−${del}</span></span></summary><div class="diff">${lines.slice(0, 400).map((l) => `<div class="${l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('@@') ? 'n' : ''}">${esc(l) || ' '}</div>`).join('')}</div></details>`
  }).join('')
}
function treeHtml(rel: string, depth: number): string {
  return (FS.dirs.get(rel) || []).map((e) => {
    const open = FS.open.has(e.rel)
    const row = `<button class="fnode ${e.dir ? 'dir' : ''} ${FS.file === e.rel ? 'on' : ''}" style="padding-left:${12 + depth * 14}px" data-click="ui.fsClick(${esc(JSON.stringify(e.rel))},${e.dir})">${e.dir ? `<svg class="ico chev ${open ? 'open' : ''}"><use href="#i-fwd"/></svg>` : `<svg class="ico"><use href="#i-file"/></svg>`}<span>${esc(e.name)}</span></button>`
    return row + (e.dir && open ? treeHtml(e.rel, depth + 1) : '')
  }).join('')
}
const WS_TABS: [string, string][] = [['tl', 'Ход'], ['changes', 'Правки'], ['files', 'Файлы'], ['browser', 'Браузер'], ['term', 'Терминал']]
function dirPath(r: Room, d: string) {
  const b = base(r.cwd)
  if (d === b) return r.cwd
  const sep = r.cwd.includes('\\') ? '\\' : '/'
  if (d.startsWith(b + '/')) return r.cwd + sep + d.slice(b.length + 1).replace(/\//g, sep)
  return /^[A-Za-z]:|^\//.test(d) ? d : ''
}
function renderOverview(r: Room) {
  const ctxSum = Object.values(r.agents).reduce((s, a) => s + (a.ctx || 0), 0)
  const sh = r.shared
  const termRunning = !!TERM.get(r.id)?.running
  const workingN = Object.values(r.agents).filter((a) => !r.paused && a.status === 'work').length
  const cpN = r.checkpoints?.length || 0
  const nav = `
    <div class="hub-nav" id="wsBtns" role="navigation" aria-label="Разделы чата">
      <button class="hub-item" data-ws="changes" data-click="ui.ws('changes')">${ico('git')}<span>Изменения</span>${cpN ? `<span class="hub-meta">${cpN} ${plural(cpN, 'точка', 'точки', 'точек')}</span>` : ''}${ico('right')}</button>
      <button class="hub-item" data-ws="files" data-click="ui.ws('files')">${ico('file')}<span>Файлы</span><span class="hub-meta">${esc(base(r.cwd))}</span>${ico('right')}</button>
      <button class="hub-item" data-click="ui.openGraph()">${ico('map')}<span>Граф кода (Graphify)</span>${r.graphStatus === 'building' ? '<span class="hub-meta">строится…</span>' : r.graphStatus === 'ready' ? '<span class="hub-pill pos">готов</span>' : ''}${ico('right')}</button>
      <button class="hub-item" data-ws="term" data-click="ui.ws('term')">${ico('term')}<span>Терминал</span>${termRunning ? '<span class="hub-pill pos">работает</span>' : ''}${ico('right')}</button>
      <button class="hub-item ${S.brPing ? 'ping' : ''}" data-ws="browser" data-click="ui.ws('browser')">${ico('globe')}<span>Браузер</span>${S.brPing ? '<span class="hub-pill pos">активен</span>' : BR.url ? '<span class="hub-meta">открыт</span>' : ''}${ico('right')}</button>
      <button class="hub-item hub-tasks" data-ws="tl" data-click="ui.ws('tl')">${ico('activity')}<span>Ход работы</span><span class="hub-cnt ${workingN ? 'live' : ''}">${workingN ? `${workingN} в работе` : r.tl.length}</span>${ico('right')}</button>
    </div>`
  const agRows = r.members
    .map((id) => r.agents[id])
    .filter(Boolean)
    .map(
      (a) =>
        `<div class="hub-ag" data-ag="${a.id}" role="button" tabindex="0">${mark(a, '', true, false)}<div class="hub-ag-b"><b>${esc(agentName(a))} <span class="sig">${esc(modelLabel(a))}</span></b><small>${esc(r.paused && a.status !== 'idle' ? 'на паузе' : a.doing)}</small></div>${a.status === 'work' && !r.paused ? `<button class="stop-chip" data-click="ui.stopAgent('${a.id}')" title="Остановить ${esc(agentName(a))}">${ico('pause')}Стоп</button>` : ''}</div>`
    )
    .join('')
  const team = `
    <div class="hub-sec">
      <div class="hub-sec-h"><span>Команда</span><button class="hub-add mem-add" data-pop data-click="ui.popAdd(this,true)" title="Добавить исполнителя в этот чат">${ico('plus')}Добавить</button></div>
      <div class="hub-members" id="members">${agRows}</div>
      <div class="hub-turns" id="turnsBox" title="Лимит ходов не даёт агентам переписываться бесконечно">
        <div class="hub-turns-h"><span>Ходы</span><span class="mono" id="turnTxt">${r.turn} / ${r.max}</span></div>
        <div class="hub-bar"><i id="turnBar" style="width:${Math.min(100, (r.turn / Math.max(1, r.max)) * 100)}%"></i></div>
        <div class="hub-tok">${totalTok(r)} тыс. токенов · контекст ${ctxSum} тыс.</div>
      </div>
    </div>`
  const controls = `
    <div class="hub-sec">
      <div class="hub-sec-h"><span>Режимы и управление</span></div>
      <div class="hub-ctl">
        <button class="hub-row ${r.paused ? 'warn' : ''}" id="pauseBtn" data-click="ui.pause()">${ico(r.paused ? 'play' : 'pause')}<span>${r.paused ? 'Продолжить работу' : 'Поставить на паузу'}</span></button>
        <button class="hub-row" data-click="ui.toggleQuiet()" aria-pressed="${!!r.quiet}">${ico('chat')}<span>Только с другом (агенты по @)</span><span class="sw ${r.quiet ? 'on' : ''}"></span></button>
        <button class="hub-row" data-click="ui.toggleWorktrees()" aria-pressed="${r.worktrees !== false}">${ico('git')}<span>Изоляция git worktree</span><span class="sw ${r.worktrees !== false ? 'on' : ''}"></span></button>
        <button class="hub-row ${S.mobile?.on ? 'on' : ''}" data-click="ui.mobileModal()">${ico('phone')}<span>Управление с телефона</span><span class="hub-meta">${S.mobile?.on ? (S.mobile.clients ? `${S.mobile.clients} в сети` : 'вкл') : 'QR'}</span></button>
        ${r.shared?.role === 'guest' ? '' : `<button class="hub-row" data-pop data-click="ui.popAccess(this)">${ico('shield')}<span>Доступ</span><span class="hub-meta">${esc(accessName(r.access || 'edits'))}</span></button>`}
        <button class="hub-row ${sh?.online ? 'on' : ''}" id="shareBtn" data-click="ui.invite()">${ico('users')}<span>${sh ? `Общий чат · ${esc(sh.code)}` : 'Пригласить друга'}</span><span class="hub-meta">${sh ? (sh.online ? 'на связи' : 'нет связи') : ''}</span></button>
        <button class="hub-row" data-click="ui.rules()">${ico('rules')}<span>Правила, MCP и лимит ходов</span></button>
        <button class="hub-row danger" data-click="ui.deleteRoom()">${ico('x')}<span>Удалить чат</span></button>
      </div>
    </div>`
  return `<div class="hub-scroll">${nav}${team}${controls}</div>`
}
function renderTL() {
  if (!S.tlOpen || !cur) return
  const r = cur
  if (!$('tl').querySelector('.tl-body')) {
    $('tl').innerHTML = `<div class="rs rs-left" data-resize="tl" role="separator" aria-orientation="vertical" aria-label="Ширина боковой панели" tabindex="0"></div><div class="tl-h"><div class="tl-head-l" id="tlHeadL"></div><button class="icbtn nodrag" aria-label="Закрыть" title="Скрыть панель (Ctrl+J)" data-click="ui.toggleTL()">${ico('x')}</button></div><div class="tl-bar" id="tlBar"></div><div class="tl-body" id="tlBody"></div>`
  }
  const live = !r.paused && Object.values(r.agents).some((a) => a.status === 'work')
  if (S.ws === 'overview') {
    patch($('tlHeadL'), `<span class="hub-hd-title">Обзор</span><span class="hub-st ${live ? 'work' : r.paused ? 'paused' : ''}">${live ? 'работает' : r.paused ? 'на паузе' : 'тихо'}</span>`)
    $('tlBar').classList.add('hidden')
    patch($('tlBody'), renderOverview(r))
    syncBrowser()
    return
  }
  $('tlBar').classList.remove('hidden')
  patch(
    $('tlHeadL'),
    `<button class="hub-back nodrag" data-click="ui.ws('overview')" title="К обзору чата">${ico('back')}</button><div class="ws-seg nodrag" id="wsSeg" role="tablist">${WS_TABS.map(([k, l]) => `<button role="tab" aria-selected="${S.ws === k}" class="${S.ws === k ? 'on' : ''}" data-click="ui.ws('${k}')">${l}</button>`).join('')}</div><span class="live ${live ? '' : 'off'}" id="tlLive" title="${live ? 'команда работает' : r.paused ? 'на паузе' : 'тихо'}"><i></i></span>`
  )
  if (S.ws !== 'tl') return renderWsTab(r)
  const who = [...new Set(r.tl.map((e) => e.a))].filter((id) => r.agents[id])
  patch($('tlBar'), `<div class="seg"><button class="${S.tlTab === 'feed' ? 'on' : ''}" data-click="ui.tlTab('feed')">Лента</button><button class="${S.tlTab === 'dirs' ? 'on' : ''}" data-click="ui.tlTab('dirs')">Папки</button></div><div class="tl-who">${who.map((id) => `<button class="${S.tlWho && S.tlWho !== id ? 'off' : ''}" data-click="ui.tlWho('${id}')" title="${esc(fullName(r.agents[id]))}">${mark(r.agents[id], 'sm', false, false)}</button>`).join('')}</div>`)
  let body = ''
  if (S.tlTab === 'feed') {
    const list = r.tl.filter((e) => !S.tlWho || e.a === S.tlWho)
    body = list.length
      ? `<ol class="tl-list">${list.slice(0, 200).map((e) => {
          const a = r.agents[e.a]
          if (!a) return ''
          const open = S.tlOpenId === e.id
          const p = dirPath(r, e.d)
          return `<li class="ev" data-click="ui.tlToggle('${e.id}')"><time>${e.time}</time>${mark(a, 'sm', false, false)}<div><div class="what"><b style="color:var(--${a.h})">${agentName(a)}</b> ${TLV[e.k] || e.k} <code>${esc(e.f)}</code></div><div class="path">${ico('folder')}<span>${esc(e.d)}</span></div>${open ? `<div class="det" data-click="stop">${e.diff ? diffCard(e.diff) : e.det ? `<pre>${esc(e.det)}</pre>` : ''}${p ? `<button class="btn sec" data-click="ui.openFolder(${esc(JSON.stringify(p))})">${ico('folder')}Открыть папку</button>` : ''}</div>` : ''}</div></li>`
        }).join('')}</ol>`
      : `<div class="tl-empty">Здесь по времени появятся все действия агентов: что открыли, что изменили, что запустили и в какой папке</div>`
  } else {
    const dirs: Record<string, { n: number; a: Set<string>; f: Set<string> }> = {}
    for (const e of r.tl) {
      if (!dirPath(r, e.d)) continue
      const d = (dirs[e.d] ||= { n: 0, a: new Set(), f: new Set() })
      d.n++
      d.a.add(e.a)
      d.f.add(e.f)
    }
    const arr = Object.entries(dirs).sort((x, y) => y[1].n - x[1].n)
    const max = arr[0]?.[1].n || 1
    body = `<div class="dirs">${arr.map(([d, v]) => `<div class="dir" data-click="ui.openFolder(${esc(JSON.stringify(dirPath(r, d)))})" title="Открыть папку"><div class="dir-h">${ico('folder')}${esc(d)}<span class="n">${v.n} ${plural(v.n, 'действие', 'действия', 'действий')}</span></div><div class="bar"><i style="width:${Math.round((v.n / max) * 100)}%"></i></div><div class="dir-f">${[...v.f].slice(0, 5).map((f) => `<span>${esc(f)}</span>`).join('')}<span class="who3">${[...v.a].filter((id) => r.agents[id]).map((id) => mark(r.agents[id], 'sm', false, false)).join('')}</span></div></div>`).join('') || '<div class="tl-empty">Агенты ещё не работали с папками</div>'}</div>`
  }
  patch($('tlBody'), body)
}
/** Вкладки рабочей панели, кроме «Хода работы» */
function renderWsTab(r: Room) {
  const bar = $('tlBar')
  const body = $('tlBody')
  if (S.ws === 'browser') {
    const act = BR.act && Date.now() - BR.actAt < 20000 ? `<div class="br-act">${ico('dot')}${esc(BR.act)}</div>` : ''
    patch(bar, `<div class="br-bar"><button class="icbtn" title="Назад" data-click="ui.br('back')">${ico('back')}</button><button class="icbtn" title="Вперёд" data-click="ui.br('forward')">${ico('fwd')}</button><button class="icbtn" title="Обновить" data-click="ui.br('reload')">${ico('refresh')}</button><input id="brUrl" class="br-url" spellcheck="false" placeholder="Адрес или файл проекта, например index.html" aria-label="Адрес страницы"><button class="icbtn ${BR.phone ? 'on' : ''}" title="Экран телефона 390×844" data-click="ui.br('phone')">${ico('phone')}</button><button class="icbtn" title="Инструменты разработчика" data-click="ui.br('devtools')">${ico('gear')}</button></div>${act}`)
    const u = document.getElementById('brUrl') as HTMLInputElement
    if (document.activeElement !== u) u.value = BR.url
    if (!body.querySelector('#bvHost')) (body as any)._h = '', body.innerHTML =`<div class="bv-wrap"><div class="bv-host" id="bvHost"><div class="bv-empty"><p>Здесь открываются страницы проекта. Агенты пользуются этим же браузером: ты видишь, что они кликают и проверяют</p><button class="btn sec" data-click="ui.br('project')">${ico('globe')}Открыть проект</button></div></div></div>`
    return syncBrowser()
  }
  if (S.ws === 'files') {
    patch(bar, `<span class="ws-path mono">${esc(FS.file || base(r.cwd))}</span>${FS.file ? `<button class="btn" data-click="ui.fsBack()">${ico('back')}Все файлы</button>` : `<button class="icbtn" title="Обновить" data-click="ui.fsReload()">${ico('refresh')}</button>`}<button class="icbtn" title="Открыть папку" data-click="ui.openFolder(${esc(JSON.stringify(r.cwd))})">${ico('ext')}</button>`)
    if (FS.file) {
      const lines = FS.text.split('\n')
      return void patch(body, FS.note ? `<div class="tl-empty">${esc(FS.note)}</div>` : `<pre class="fview">${lines.map((l, i) => `<span class="ln">${i + 1}</span>${esc(l)}`).join('\n')}</pre>`)
    }
    return void patch(body, `<div class="ftree">${treeHtml('', 0) || '<div class="tl-empty">Папка пуста</div>'}</div>`)
  }
  if (S.ws === 'changes') {
    patch(bar, `<span class="ws-path">${diffState?.repo ? 'git: изменения с последнего коммита' : 'Правки агентов в этом чате'}</span><button class="icbtn" title="Обновить" data-click="ui.ws2('changes')">${ico('refresh')}</button>`)
    // контрольные точки: снимок проекта перед каждой задачей, откат одной кнопкой
    const cps = r.checkpoints || []
    const cpHtml = cps.length ? `<details class="cps" ${cps.length ? 'open' : ''}><summary>${ico('clock')}Контрольные точки<span class="r mono">${cps.length}</span></summary>${cps.map((c) => `<div class="cp"><time>${esc(c.time)}</time><span>${esc(c.label)}</span><small class="mono">${c.files} ${plural(c.files, 'файл', 'файла', 'файлов')}</small><button class="btn sm" data-click="ui.restore('${c.id}',${esc(JSON.stringify(c.label))})">Вернуть</button></div>`).join('')}</details>` : ''
    if (diffState?.room === r.id && diffState.repo) return void patch(body, `<div class="dlist">${cpHtml}${diffState.text ? diffHtml(diffState.text) : '<div class="tl-empty">Изменений нет: всё закоммичено</div>'}</div>`)
    const ed = r.tl.filter((e) => e.k === 'edit')
    return void patch(body, `<div class="dlist">${cpHtml}${ed.map((e) => (e.diff ? diffCard(e.diff) : `<div class="card"><div class="card-h"><span class="mono">${esc(e.f)}</span><span class="r">${esc(e.d)}</span></div></div>`)).join('') || '<div class="tl-empty">Агенты ещё ничего не меняли. Перед каждой задачей здесь появится контрольная точка, к которой можно вернуться</div>'}</div>`)
  }
  if (S.ws === 'term') {
    const t = TERM.get(r.id) || { out: '', running: false }
    patch(bar, `<span class="ws-path mono">${esc(r.cwd)}</span>${t.running ? `<button class="btn neg" data-click="ui.termStop()">${ico('pause')}Стоп</button>` : `<button class="icbtn" title="Очистить" data-click="ui.termClear()">${ico('x')}</button>`}`)
    if (!body.querySelector('#termOut')) (body as any)._h = '', body.innerHTML =`<div class="term2"><pre id="termOut"></pre><label class="term-in">${ico('fwd')}<input id="termIn" spellcheck="false" autocomplete="off" placeholder="Команда PowerShell в папке проекта, Enter — выполнить" aria-label="Команда терминала"></label></div>`
    const out = $('termOut')
    const near = out.scrollHeight - out.scrollTop - out.clientHeight < 40
    if (out.textContent !== t.out) out.textContent = t.out || 'Терминал запускает команды в папке проекта. Вывод появляется по мере работы\n'
    if (near) out.scrollTop = out.scrollHeight
  }
}

/* ======================= КАРТОЧКА ПРИ НАВЕДЕНИИ ======================= */
let hcT: any, hcHide: any
function showHC(el: HTMLElement) {
  const hc = $('hc')
  const limH = el.dataset.lim
  if (limH) {
    hc.innerHTML = `<div class="hc-h"><span class="mark ${limH} lg">${GL[limH]}</span><div><b>${HN[limH]}</b><small>лимиты твоей подписки</small></div></div><div class="lims">${limitsHtml(limH)}</div>`
  } else {
    const r = cur
    const a = r?.agents[el.dataset.ag!]
    if (!r || !a) return
    hc.innerHTML = `<div class="hc-h">${mark(a, 'lg', false, false)}<div><b>${agentName(a)}</b><small>${HN[a.h]}, ${esc(modelLabel(a))}, ${esc(a.owner)}</small></div></div>
    <dl><dt>Сейчас</dt><dd>${esc(r.paused && a.status !== 'idle' ? 'на паузе' : a.doing)}</dd><dt>Роль</dt><dd>${esc(a.role)}</dd><dt>Усилие</dt><dd>${a.h === 'ag' ? 'в названии модели' : effLabel(a.effort)}</dd><dt>Токены</dt><dd class="mono">${a.tok} тыс. за чат</dd></dl>
    <div class="lims">${ctxHtml(a)}${limitsHtml(a.h)}</div>
    <div class="acts">${a.status === 'work' && !r.paused ? `<button class="btn neg" data-click="ui.stopAgent('${a.id}')">${ico('pause')}Стоп</button>` : ''}<button class="btn pri" data-click="ui.drawer('${a.id}')">${ico('ext')}Окно</button>${r.dm ? '' : `<button class="btn sec" data-click="ui.dm('${a.id}')">${ico('chat')}Личный чат</button>`}</div>`
  }
  const b = el.getBoundingClientRect()
  hc.classList.add('on')
  let top = b.bottom + 8
  if (top + hc.offsetHeight > innerHeight - 8) top = b.top - hc.offsetHeight - 8
  hc.style.left = Math.max(8, Math.min(b.left, innerWidth - 340)) + 'px'
  hc.style.top = top + 'px'
}
function hideHC(nowH?: boolean) {
  clearTimeout(hcT)
  if (nowH) $('hc').classList.remove('on')
  else hcHide = setTimeout(() => $('hc').classList.remove('on'), 200)
}
document.addEventListener('mouseover', (e) => {
  const t = e.target as HTMLElement
  if (t.closest('#hc')) return clearTimeout(hcHide)
  const el = t.closest('[data-ag],[data-lim]') as HTMLElement | null
  if (el && !el.closest('#drawer')) {
    clearTimeout(hcHide)
    clearTimeout(hcT)
    hcT = setTimeout(() => showHC(el), 260)
  } else {
    clearTimeout(hcT)
    if ($('hc').classList.contains('on')) hideHC()
  }
})
document.addEventListener('click', (e) => {
  const t = e.target as HTMLElement
  if (t.closest('[data-click]')) return
  const el = t.closest('[data-ag]') as HTMLElement | null
  if (el && !el.closest('#hc') && cur?.agents[el.dataset.ag!]) {
    hideHC(true)
    openDrawer(el.dataset.ag!)
  }
})

/* ======================= РАБОЧЕЕ ОКНО АГЕНТА ======================= */
function openDrawer(id: string, tab = 'feed') {
  S.drawer = id
  S.tab = tab
  renderDrawer(true)
  void loadRaw(true)
  $('drawer').classList.add('on')
  $('scrim').classList.add('on')
  syncBrowser()
}
function closeDrawer() {
  S.drawer = null
  $('drawer').classList.remove('on')
  $('scrim').classList.remove('on')
  syncBrowser()
}
const RAWK: Record<string, string> = { text: 'k1', tool: 'kw', result: 'kd', think: 'kd', sys: 'kd', err: 'kn', me: 'k2' }
/** Сырые события агентов (для окна агента) и снимки страниц: грузятся по запросу, не с каждым обновлением чата */
const RAW = new Map<string, RawLine[]>()
const SHOTS = new Map<string, string>()
let rawAt = 0
async function loadRaw(force = false) {
  if (!cur || !S.drawer) return
  if (!force && Date.now() - rawAt < 900) return
  rawAt = Date.now()
  const key = cur.id + '/' + S.drawer
  RAW.set(key, await api.raw(cur.id, S.drawer))
  if (S.drawer && cur) renderDrawer(false)
}
const rawOf = (roomId: string, agent: string) => RAW.get(roomId + '/' + agent) || []
async function loadShot(file: string) {
  if (SHOTS.has(file)) return
  SHOTS.set(file, '')
  SHOTS.set(file, await api.shot(file))
  if (S.drawer) renderDrawer(false)
}
/** Шаг агента по-человечески: что за инструмент и над чем */
const STEP: [RegExp, string, string][] = [
  [/^(Read|view_file)/i, 'read', 'Читает'],
  [/^(Edit|Write|MultiEdit|NotebookEdit|file_change)/i, 'edit', 'Правит'],
  [/^(Bash|PowerShell|shell)/i, 'run', 'Команда'],
  [/^(Grep|Glob)/i, 'search', 'Ищет'],
  [/^(WebSearch|WebFetch|web_search)/i, 'globe', 'Ищет в интернете'],
  [/^browser/i, 'globe', 'Браузер'],
  [/^(Task|Agent)/i, 'users', 'Поручил разведчику'],
  [/^Skill/i, 'book', 'Подключает скилл'],
  [/^TodoWrite/i, 'flow', 'Планирует шаги']
]
/** Команда терминала по-человечески (как в строке «кто что делает») */
const CMD_SAY: [RegExp, string][] = [
  [/playwright|chromium|msedge|headless/i, 'Проверяет в браузере'],
  [/\b(npm|pnpm|yarn)\s+(run\s+)?test|pytest|vitest|jest|selftest/i, 'Запускает тесты'],
  [/\b(npm|pnpm|yarn)\s+(run\s+)?build|tsc\b|pyinstaller/i, 'Собирает'],
  [/Get-Counter|Get-Process|Measure-Command/i, 'Замеряет нагрузку'],
  [/\bgit\s+(log|show|blame|diff|status)/i, 'Смотрит git'],
  [/\bgit\s+(commit|add|tag|push)/i, 'Сохраняет в git'],
  [/graphify/i, 'Спрашивает граф проекта'],
  [/Select-String|\bgrep\b|\brg\b|findstr/i, 'Ищет в коде'],
  [/Get-ChildItem|\bls\b|\bdir\b|\btree\b|git ls-files/i, 'Смотрит файлы'],
  [/Get-Content|\bcat\b|\bhead\b|\btail\b|sed -n/i, 'Читает файл'],
  [/Remove-Item|\brm\b|rmdir/i, 'Удаляет'],
  [/\bpython\b|\bnode\b/i, 'Запускает скрипт'],
  [/curl|Invoke-WebRequest|Invoke-RestMethod/i, 'Обращается к серверу']
]
/** Шаги агента, как в Claude Code: его комментарии, действия с результатами, размышления и снимки страниц */
function stepsHtml(r: Room, a: Agent) {
  const raw = rawOf(r.id, a.id)
  if (!raw.length && !r.tl.some((e) => e.a === a.id)) return '<div class="pad"><p>Агент ещё ничего не делал в этом чате</p></div>'
  type It = { time: string; html: string }
  const items: It[] = []
  let lastTool: { html: string; out: string[]; err: boolean } | null = null
  const flush = () => {
    if (!lastTool) return
    const out = lastTool.out.join('\n').trim()
    items[items.length - 1].html = lastTool.html.replace('%OUT%', out ? `<details class="st-out ${lastTool.err ? 'err' : ''}"><summary>${lastTool.err ? 'ошибка' : 'результат'}: ${esc(out.split('\n')[0].slice(0, 110))}</summary><pre>${esc(out.slice(0, 4000))}</pre></details>` : '')
    lastTool = null
  }
  for (const l of raw.slice(-220)) {
    if (l.k === 'result' || l.k === 'err') {
      if (lastTool) (lastTool.out.push(l.s), (lastTool.err ||= l.k === 'err'))
      continue
    }
    flush()
    if (l.k === 'me') items.push({ time: l.time, html: `<details class="st st-task"><summary>${ico('chat')}<span>Задача или сообщение агенту</span><time>${l.time}</time></summary><div class="st-body">${rich(l.s.slice(0, 3000))}</div></details>` })
    else if (l.k === 'think') items.push({ time: l.time, html: `<details class="st st-think"><summary>${ico('bulb')}<span>Размышляет</span><time>${l.time}</time></summary><div class="st-body">${esc(l.s.slice(0, 3000))}</div></details>` })
    else if (l.k === 'text') items.push({ time: l.time, html: `<div class="st st-say"><div class="st-body">${rich(l.s.slice(0, 3000))}</div><time>${l.time}</time></div>` })
    else if (l.k === 'tool') {
      const m = STEP.find(([re]) => re.test(l.s))
      // служебное начало команд Codex в PowerShell (кодировка, обёртка) не показываем
      const arg = (/^[\w:.-]+[(:]\s*([\s\S]*?)\)?$/.exec(l.s)?.[1] || l.s).replace(/^'?\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.UTF8Encoding\]::new\(\);\s*/i, '').replace(/^"[^"]*powershell(\.exe)?"\s+-Command\s+/i, '').slice(0, 160)
      const cmdLabel = m?.[1] === 'run' ? CMD_SAY.find(([re]) => re.test(arg))?.[1] : ''
      lastTool = { html: `<div class="st st-tool">${ico(m?.[1] || 'run')}<div><div class="st-h"><b>${cmdLabel || m?.[2] || 'Действие'}</b> <code>${esc(arg)}</code><time>${l.time}</time></div>%OUT%</div></div>`, out: [], err: false }
      items.push({ time: l.time, html: lastTool.html.replace('%OUT%', '') })
    }
  }
  flush()
  // снимки страниц агента — в общий поток по времени
  for (const e of r.tl.filter((x) => x.a === a.id && x.shot)) {
    const src = SHOTS.get(e.shot!)
    if (src === undefined) void loadShot(e.shot!)
    items.push({ time: e.time, html: `<div class="st st-shot">${ico('eye')}<div><div class="st-h"><b>Снимок страницы</b><time>${e.time}</time></div>${src ? `<img src="${src}" alt="Снимок страницы, сделанный агентом" data-click="ui.bigShot(${esc(JSON.stringify(e.shot))})">` : '<div class="st-ph">загружаю…</div>'}</div></div>` })
  }
  items.sort((x, y) => (x.time < y.time ? -1 : x.time > y.time ? 1 : 0))
  return `<div class="steps">${items.map((i) => i.html).join('')}${a.status === 'work' ? `<div class="st st-live"><span class="dots"><i></i><i></i><i></i></span>${esc(a.doing)}</div>` : ''}</div>`
}
/** full — перестроить окно целиком (открытие, смена вкладки); иначе обновляются только данные, кнопки остаются на месте */
function renderDrawer(full = false) {
  const r = cur
  const a = r?.agents[S.drawer || '']
  if (!r || !a) return closeDrawer()
  const d = $('drawer')
  d.style.setProperty('--hc', `var(--${a.h})`)
  if (full || !d.querySelector('#dBody') || (d as any)._agent !== a.id) {
    ;(d as any)._agent = a.id
    const tabs: [string, string][] = [['feed', 'Шаги'], ['native', 'Терминал'], ['changes', 'Изменения'], ['model', 'Модель и контекст']]
    d.innerHTML = `<div class="rs rs-left" data-resize="drawer" role="separator" aria-orientation="vertical" aria-label="Ширина рабочего окна агента" tabindex="0"></div><div class="d-h drag">${mark(a, 'lg', false, false)}<div><b>${agentName(a)} <span class="sig">${esc(sig(a))}</span></b><small>${HN[a.h]} на моём ПК, папка ${esc(base(r.cwd))}</small></div><button class="icbtn nodrag d-x" aria-label="Закрыть" data-click="ui.closeDrawer()">${ico('x')}</button></div>
    <div class="d-meta" id="dMeta"></div>
    <div class="d-acts"><button class="btn pri" data-click="ui.native('${a.id}')">${ico('ext')}Открыть в ${HN[a.h]}</button>${r.dm ? '' : `<button class="btn sec" data-click="ui.dm('${a.id}')">${ico('chat')}Личный чат</button>`}<button class="btn" data-click="ui.stopAgent('${a.id}')">${ico('pause')}Остановить шаг</button></div>
    <div class="tabs" role="tablist">${tabs.map(([k, l]) => `<button class="tab ${S.tab === k ? 'on' : ''}" role="tab" data-click="ui.tab('${k}')">${l}</button>`).join('')}</div>
    <div class="d-body" id="dBody"></div>`
  }
  const stc = r.paused && a.status !== 'idle' ? 'var(--t3)' : a.status === 'work' ? 'var(--pos)' : a.status === 'error' ? 'var(--neg)' : 'var(--wait)'
  patch($('dMeta'), `<span><span class="dot" style="background:${stc}"></span>${esc(r.paused && a.status !== 'idle' ? 'на паузе' : a.doing)}</span><span>${esc(a.role)}</span><span class="mono">${a.h === 'ag' ? '' : effLabel(a.effort) + ' усилие'}</span><span class="mono">${a.tok} тыс. токенов</span><span class="mono">контекст ${a.ctx || 0}/${a.ctxMax || 200} тыс.</span>`)
  const raw = rawOf(r.id, a.id)
  void loadRaw()
  let body = ''
  if (S.tab === 'feed') {
    body = stepsHtml(r, a)
  } else if (S.tab === 'tl-old') {
    const evs = r.tl.filter((e) => e.a === a.id).slice(0, 80)
    body = evs.length ? `<ul class="feed">${evs.map((e, i) => `<li><span class="f-i ${i === 0 && a.status === 'work' ? 'live' : ''}">${ico(e.k === 'edit' ? 'edit' : e.k === 'read' ? 'read' : e.k === 'check' ? 'eye' : e.k === 'plan' ? 'flow' : e.k === 'msg' ? 'chat' : 'run')}</span><div><div class="f-t">${TLV[e.k] || e.k} <code class="mono" style="font-size:12px">${esc(e.f)}</code><time>${e.time}</time></div><div class="f-s">${esc(e.d)}</div>${e.det ? `<div class="f-think">${esc(e.det)}</div>` : ''}${e.diff ? diffCard(e.diff) : ''}</div></li>`).join('')}</ul>` : `<div class="pad"><p>Агент ещё ничего не делал в этом чате</p></div>`
  } else if (S.tab === 'native') {
    body = `<div class="native"><div class="term"><div class="term-h"><i></i><i></i><i></i><span>${a.h === 'codex' ? 'codex' : a.h === 'ag' ? 'agy' : a.h === 'ds' ? 'dsh' : 'claude'}${a.sessionId ? ', сессия ' + esc(a.sessionId.slice(0, 8)) : ''}</span></div><pre id="termPre">${raw.map((l) => `<span class="kd">${l.time}</span> <span class="${RAWK[l.k] || ''}">${l.k === 'me' ? '&gt; ' : l.k === 'tool' ? '● ' : l.k === 'result' || l.k === 'err' ? '  ⎿ ' : ''}${esc(l.k === 'result' || l.k === 'err' ? l.s.slice(0, 600) : l.s)}</span>`).join('\n')}${a.status === 'work' ? '\n<span class="caret"></span>' : ''}</pre></div><div class="t-note">Прямая трансляция сессии ${HN[a.h]}. «Открыть в ${HN[a.h]}» откроет ту же сессию в его родном окне со всеми командами</div></div>`
  } else if (S.tab === 'changes') {
    const ed = r.tl.filter((e) => e.a === a.id && e.k === 'edit')
    body = `<div class="pad"><p>Файлы, которые менял агент в этом чате</p>${ed.map((e) => (e.diff ? diffCard(e.diff) : `<div class="card"><div class="card-h"><span class="mono">${esc(e.f)}</span><span class="r">${esc(e.d)}</span></div>${e.det ? `<div class="diff"><div class="n">${esc(e.det)}</div></div>` : ''}</div>`)).join('') || '<p>Пока ничего</p>'}</div>`
  } else {
    const models = a.h === 'codex' ? [env.codexModel, 'gpt-5.5', 'gpt-5.5-mini'] : a.h === 'ag' ? GEM_MODELS : a.h === 'ds' ? DS_MODELS : ['opus', 'sonnet', 'haiku']
    const adv = a.lead ? 'Старосте нужна самая сильная модель: он планирует и принимает работу, но думает редко, поэтому расход небольшой' : a.watch ? 'Дозорному хватает Haiku: он работает налегке, около 1 тыс. токенов на проверку' : a.h === 'ag' ? 'Gemini 4 Carbon High — для сложных интерфейсов и вёрстки. Для мелочей хватит Medium' : a.h === 'ds' ? 'DeepSeek V4 Pro — для сложной логики и алгоритмов, V4.1 Flash — быстрый и очень экономный' : a.h === 'codex' ? 'Для обычных задач хватает среднего усилия. Поднимай на сложной логике' : 'Для вёрстки и типовых правок хватает Sonnet на среднем усилии. Opus дороже примерно в 1,7 раза'
    body = `<div class="pad">
      <div class="field"><label>Модель</label><div class="seg">${[...new Set(models)].map((m) => `<button class="${(a.model || (a.h === 'codex' ? env.codexModel : a.h === 'ds' ? env.dsModel : '')) === m ? 'on' : ''}" data-click="ui.setAgent('${a.id}',{model:${esc(JSON.stringify(m))}})">${esc(a.h === 'ag' ? gem(m) : MODEL_LABEL[m] || m)}</button>`).join('')}</div></div>
      ${a.h === 'ag' ? '' : `<div class="field"><label>Усилие: насколько долго думать</label><div class="seg">${EFF.map(([k, l]) => `<button class="${a.effort === k ? 'on' : ''}" data-click="ui.setAgent('${a.id}',{effort:'${k}'})">${l}</button>`).join('')}</div></div>`}
      <div class="advice">${ico('bulb')}<div><b>Совет.</b> ${adv}</div></div>
      <div class="field"><label>Контекст и лимиты</label><div class="lims">${ctxHtml(a)}${limitsHtml(a.h)}</div></div>
      <div class="advice">${ico('refresh')}<div><b>Чистый контекст.</b> Агент запишет себе памятку о сделанном и договорённостях, потом начнёт новую сессию с ней и памятью команды. Работает быстрее и дешевле, ничего не забывает. При заполнении на 70% это происходит само.<br><button class="btn sec" data-click="ui.fresh('${a.id}')" ${a.status === 'work' ? 'disabled' : ''}>${ico('refresh')}Перейти в чистый контекст</button></div></div>
      ${a.memo ? `<div class="advice">${ico('book')}<div><b>Памятка агента</b><br><span style="white-space:pre-wrap">${esc(a.memo)}</span></div></div>` : ''}
      ${a.h === 'claude' ? `<div class="advice">${ico('rules')}<div><b>Без спроса можно:</b><br><span class="mono" style="font-size:12px">${esc(a.allowed.join(', '))}</span></div></div>` : ''}</div>`
  }
  const bodyEl = $('dBody')
  const st = bodyEl.scrollTop
  if (patch(bodyEl, body)) {
    const pre = document.getElementById('termPre')
    if (pre) pre.scrollTop = pre.scrollHeight
    // шаги: если смотришь в конец — следуем за новыми шагами, иначе остаёмся на месте
    else if (S.tab === 'feed' && (full || bodyEl.scrollHeight - st - bodyEl.clientHeight < 240)) bodyEl.scrollTop = bodyEl.scrollHeight
    else bodyEl.scrollTop = st
  }
}

/* ======================= СКИЛЛЫ ======================= */
/** Скилл: режим (по задаче / всегда / выкл) и каким агентам доступен */
function skillRow(k: Skill) {
  const mode = k.mode || 'auto'
  const n = esc(JSON.stringify(k.name))
  const on = (h: string) => !k.agents?.length || k.agents.includes(h)
  const seg = ([['auto', 'По задаче'], ['always', 'Всегда'], ['off', 'Выкл']] as const).map(([m, l]) => `<button class="${mode === m ? 'on' : ''}" aria-pressed="${mode === m}" data-click="ui.skillMode(${n},'${m}')">${l}</button>`).join('')
  const who = ['claude', 'codex', 'ag', 'ds'].map((h) => `<button class="mark ${h} sm sk-ag ${on(h) ? 'on' : ''}" aria-pressed="${on(h)}" title="${HN[h]}: ${on(h) ? 'доступен' : 'выключен'}" data-click="ui.skillAgent(${n},'${h}')">${GL[h]}</button>`).join('')
  return `<div class="sk ${mode === 'off' ? 'sk-off' : ''}"><div><div class="sk-name">${esc(k.name)}</div><div class="sk-desc">${esc(k.description)}</div></div><div class="sk-ctl"><div class="sk-seg" role="group" aria-label="Когда давать скилл">${seg}</div><div class="sk-ags">${who}</div><button class="icbtn" title="Открыть папку скилла" aria-label="Папка скилла" data-click="ui.openFolder(${esc(JSON.stringify(k.path.replace(/[\\/]SKILL\.md$/, '')))})">${ico('folder')}</button></div></div>`
}
function renderSkills() {
  const q = S.skQuery.toLowerCase()
  const list = S.skills.filter((k) => !q || k.name.toLowerCase().includes(q) || k.description.toLowerCase().includes(q))
  $('skills').innerHTML = `<div class="sk-wrap">
  <div class="sk-top drag"><div><h2>Скиллы</h2><p>Твои скиллы из папки ~/.claude/skills. «По задаче» — Artel сам добавляет скилл, когда задача подходит. «Всегда» — скилл идёт в каждую задачу. «Выкл» — Artel его не предлагает. Справа — каким агентам он доступен</p></div>
  <label class="sk-search nodrag">${ico('search')}<input id="skQ" placeholder="Найти скилл" value="${esc(S.skQuery)}"></label></div>
  <div class="sk-h">Установлено: ${S.skills.length}</div>
  <div class="sk-list">${list.map((k) => skillRow(k)).join('') || '<div class="sk"><div class="sk-desc">Ничего не нашлось</div></div>'}</div>
  <div class="sk-h">Где найти новые</div>
  <div class="sk-list"><div class="sk"><div><div class="sk-name">elayadesign/ai-design-skills</div><div class="sk-desc">Бесплатные скиллы для дизайна лендингов и Figma. Установка: npx skills add elayadesign/ai-design-skills -a claude-code</div></div></div><div class="sk"><div><div class="sk-name">usedeft.dev</div><div class="sk-desc">Каталог скиллов для анимаций, 3D и интерфейсов</div></div></div></div></div>`
  const inp = document.getElementById('skQ') as HTMLInputElement
  inp.oninput = () => {
    S.skQuery = inp.value
    renderSkills()
    const i = document.getElementById('skQ') as HTMLInputElement
    i.focus()
    i.setSelectionRange(i.value.length, i.value.length)
  }
}

/* ======================= «@»: КОМУ НАПИСАТЬ ======================= */
const inputEl = () => $('input') as HTMLTextAreaElement
/** Набирается ли сейчас «@имя» прямо перед курсором */
function mentionCtx(el: HTMLTextAreaElement) {
  const pos = el.selectionStart ?? el.value.length
  const m = /(^|\s)@([\p{L}\p{N}_.-]*)$/u.exec(el.value.slice(0, pos))
  return m ? { q: m[2].toLowerCase(), start: pos - m[2].length - 1, end: pos } : null
}
type MentionTarget = { kind: 'agent'; a: Agent } | { kind: 'friend'; nick: string }
function mentionItems(q: string): MentionTarget[] {
  if (!cur || cur.dm) return []
  const agents: MentionTarget[] = cur.members
    .map((id) => cur!.agents[id])
    .filter((a) => a && !a.watch && HANDLE[a.id])
    .filter((a) => !q || a.id.startsWith(q) || Object.entries(ALIAS_BASE).some(([k, id]) => id === hOf(a.id) && (k + numOf(a.id)).startsWith(q)) || agentName(a).toLowerCase().startsWith(q))
    .map((a) => ({ kind: 'agent', a }))
  const friends: MentionTarget[] = [...roomFriendMap(cur).values()]
    .filter((nick) => !q || nick.toLowerCase().startsWith(q) || 'друг'.startsWith(q))
    .map((nick) => ({ kind: 'friend', nick }))
  return [...friends, ...agents]
}
/** Набирается ли «@агент:роль» перед курсором */
function roleCtx(el: HTMLTextAreaElement) {
  const pos = el.selectionStart ?? el.value.length
  const m = /(^|\s)@([\p{L}\p{N}_]+):([\p{L}]*)$/u.exec(el.value.slice(0, pos))
  return m && ALIAS[m[2].toLowerCase()] ? { q: m[3].toLowerCase(), start: pos - m[3].length, end: pos, agent: ALIAS[m[2].toLowerCase()] } : null
}
const roleList = (q: string) => ROLES.filter(([r]) => r.startsWith(q))
function renderMention() {
  if (renderSlash()) return
  const box = $('mentionPop')
  const rc = roleCtx(inputEl())
  if (rc && cur?.agents[rc.agent]) {
    const list = roleList(rc.q)
    if (!list.length) return box.classList.remove('on')
    S.mSel = Math.max(0, Math.min(S.mSel, list.length - 1))
    box.innerHTML = `<div class="lbl">Роль для ${esc(agentName(cur.agents[rc.agent]))} в этом сообщении</div>${list.map(([r, d], i) => `<button role="option" aria-selected="${i === S.mSel}" class="${i === S.mSel ? 'on' : ''}" data-click="ui.pickRole('${r}')"><b>${r}</b><span class="sig">${esc(d)}</span></button>`).join('')}`
    return box.classList.add('on')
  }
  const c = mentionCtx(inputEl())
  const list = c ? mentionItems(c.q) : []
  if (!c || !list.length) return box.classList.remove('on')
  S.mSel = Math.max(0, Math.min(S.mSel, list.length - 1))
  box.innerHTML = `<div class="lbl">Кому написать. Ответит только выбранный адресат</div>${list
    .map((it, i) =>
      it.kind === 'friend'
        ? `<button role="option" aria-selected="${i === S.mSel}" class="${i === S.mSel ? 'on' : ''}" data-click="ui.pickFriend(${esc(JSON.stringify(it.nick))})">${face(cur?.shared?.faces?.[it.nick], it.nick)}<b style="color:var(--friend)">${esc(it.nick)}</b><span class="sig">друг · агенты молчат</span><small>@${esc(it.nick)}</small></button>`
        : `<button role="option" aria-selected="${i === S.mSel}" class="${i === S.mSel ? 'on' : ''}" data-click="ui.pickMention('${it.a.id}')">${mark(it.a, 'sm', false, false)}<b>${esc(agentName(it.a))}</b><span class="sig">${it.a.lead ? 'раздаёт задачи и принимает работу' : esc(modelLabel(it.a))}</span><small>@${HANDLE[it.a.id]}</small></button>`
    )
    .join('')}`
  box.classList.add('on')
}
const closeMention = () => $('mentionPop').classList.remove('on')
/** Подпись под полем ввода: кто получит сообщение */
function renderToHint() {
  const h = $('toHint')
  if (!cur) return
  if (cur.dm) return patch(h, `Личный чат: пишешь только ${esc(HN[cur.agents[cur.dm].h])}`)
  const text = inputEl().value
  // цепочка «…, потом @…»: показываем порядок шагов
  const parts = text.split(/\s*[,;.]?\s*(?<![\p{L}\p{N}_])(?:потом|затем|после этого|then)(?![\p{L}\p{N}_])\s*/iu).filter((p) => p.trim())
  const chain = parts.map((p) => [...p.matchAll(/@([\p{L}\p{N}_]+)(?::([\p{L}]+))?/gu)].map((x) => ({ id: ALIAS[x[1].toLowerCase()], role: x[2] })).find((x) => x.id && cur!.agents[x.id]))
  if (parts.length >= 2 && chain.every(Boolean)) return patch(h, `<span class="to-line">Цепочка: ${chain.map((c) => `<b style="color:var(--${c!.id === 'lead' ? 't1' : cur!.agents[c!.id].h})">${esc(agentName(cur!.agents[c!.id]))}</b>${c!.role ? ` (${esc(c!.role)})` : ''}`).join(' → ')}. Каждый получит результат предыдущего</span>`)
  const ids = [...new Set([...text.matchAll(/@([\p{L}\p{N}_]+)/gu)].map((x) => ALIAS[x[1].toLowerCase()]).filter((id) => id && cur!.agents[id]))]
  if (ids.length) {
    return patch(h, `<span class="to-line">Получит только ${ids.map((id) => `<b style="color:var(--${id === 'lead' ? 't1' : cur!.agents[id].h})">${esc(agentName(cur!.agents[id]))}</b>`).join(', ')}. Остальные продолжают работу</span>`)
  }
  const friends = roomFriendMap(cur)
  const fMentions = [
    ...new Set(
      [...text.matchAll(/@([\p{L}\p{N}_.-]+)/gu)]
        .map((x) => {
          const low = x[1].replace(/[.-]+$/, '').toLowerCase()
          if (low === 'друг' || low === 'другу' || low === 'friend') return [...friends.values()][0] || 'друг'
          return friends.get(low)
        })
        .filter((n): n is string => !!n)
    )
  ]
  if (fMentions.length) {
    return patch(h, `<span class="to-line">Лично для <b style="color:var(--friend)">${fMentions.map((n) => '@' + esc(n)).join(', ')}</b> — ИИ-агенты не вызываются</span>`)
  }
  if (cur.quiet || S.deliver === 'chat') {
    return patch(h, `<span class="to-line">Режим <b style="color:var(--friend)">Без агентов</b>: никто из ИИ не отвечает. Позови ${cur.noLead ? '' : '<b>@староста</b> или '}<b>@имя</b>, если нужен агент</span>`)
  }
  const hasWorkers = Object.values(cur.agents).some((a) => !a.lead && !a.watch)
  patch(
    h,
    cur.noLead
      ? hasWorkers
        ? 'Без @ — ответят все агенты по очереди и договорятся сами. @claude — одному агенту, @ник — только другу'
        : 'Без старосты нужен агент: добавь своего через панель чата справа, друг — своего'
      : hasWorkers
      ? 'Получит староста. @codex или @ds — конкретному агенту, @ник — только другу, «@claude …, потом @codex …» — цепочка'
      : 'В чате пока только староста — ответит он. Добавить исполнителей можно через панель чата справа'
  )
}

/* ======================= ОКНО «НУЖНО ОТ ТЕБЯ» ======================= */
// Вопросы агентов и запросы разрешений из всех чатов в одном плавающем окне. Само открывается, когда появляется новое
function agentOf(p: Pending): Agent | undefined {
  if (cur && cur.id === p.room) return cur.agents[p.msg.a || '']
  return rooms.find((r) => r.id === p.room)?.agents[p.msg.a || '']
}
function needItem(p: Pending) {
  const a = agentOf(p)
  const m = p.msg
  const who = a ? `${mark(a, 'sm', false, false)}<b style="color:var(--${a.lead ? 't1' : a.h})">${esc(agentName(a))}</b>` : '<b>Агент</b>'
  const where = cur?.id === p.room ? '' : `<button class="lnk" data-click="ui.open('${p.room}')">в «${esc(p.roomTitle)}»</button>`
  const body = m.t === 'perm' && a && a.owner !== env?.nick && (cur?.id === p.room ? cur.shared : rooms.find((r) => r.id === p.room)?.shared)
    ? `<div class="ask-q">${esc(m.h)}</div><small>Решает ${esc(a.owner)}: команда на его ПК</small>`
    : m.t === 'perm'
    ? `<div class="ask-q">${esc(m.h)}</div>${m.cmd ? `<pre class="cmd"><span>$</span> ${esc(m.cmd)}</pre>` : ''}<div class="ask-opts"><button class="btn pri" data-click="ui.permIn('${p.room}','${m.id}',true)">Разрешить</button><button class="btn sec" data-click="ui.permIn('${p.room}','${m.id}',false)">Отклонить</button></div>`
    : askCard(p.room, m, true)
  return `<div class="need-h">${who}<span class="kind">${m.t === 'perm' ? 'просит разрешение' : 'спрашивает'}</span>${where}<time>${m.time}</time></div>${body}`
}
function renderNeeds() {
  const n = pending.length
  $('needsRow').classList.toggle('hidden', !n)
  $('needsN').textContent = String(n || '')
  const w = $('needs')
  // новое — окно открывается само; если его закрыли, снова откроется только при следующем новом
  const fresh = pending.filter((p) => !S.needsSeen.has(p.msg.id))
  for (const p of fresh) S.needsSeen.add(p.msg.id)
  if (fresh.length) S.needsOpen = true
  if (!n) S.needsOpen = false
  w.classList.toggle('on', S.needsOpen)
  if (!S.needsOpen) return void (w.innerHTML = '') // черновики ответов хранятся отдельно и вернутся при открытии
  if (!w.querySelector('.needs-b')) {
    w.innerHTML = `<header class="needs-hd" data-drag="needs"><span class="needs-t">${ico('hand')}Нужно от тебя<span class="needs-n" id="needsCount"></span></span><button class="btn sm" id="needsAll" title="Разрешить все запросы команд, которые сейчас ждут" data-click="ui.permAllHere()">Разрешить все</button><button class="icbtn" aria-label="Свернуть" title="Свернуть. Окно вернётся из боковой панели или при новом вопросе" data-click="ui.toggleNeeds()">${ico('min')}</button></header><div class="needs-b" id="needsBody"></div>`
    placeNeeds()
  }
  $('needsCount').textContent = String(n)
  $('needsAll').classList.toggle('hidden', pending.filter((p) => p.msg.t === 'perm').length < 2)
  const body = $('needsBody')
  const keep = new Set(pending.map((p) => p.msg.id))
  for (const el of [...body.children]) if (!keep.has((el as HTMLElement).dataset.nid || '')) el.remove()
  let prev: Element | null = null
  for (const p of pending) {
    let el = body.querySelector(`[data-nid="${p.msg.id}"]`) as HTMLElement | null
    if (!el) {
      el = document.createElement('article')
      el.className = 'need' + (fresh.some((f) => f.msg.id === p.msg.id) ? ' fresh' : '')
      el.dataset.nid = p.msg.id
      if (prev) prev.after(el)
      else body.prepend(el)
    }
    patch(el, needItem(p))
    prev = el
  }
  fillDrafts(body)
}
/** Окно можно таскать за заголовок; место запоминается */
function placeNeeds() {
  const w = $('needs')
  const saved = JSON.parse(localStorage.getItem('artel.needsPos') || 'null') as { x: number; y: number } | null
  const ww = w.offsetWidth || 380
  const x = saved ? saved.x : innerWidth - ww - 24
  const y = saved ? saved.y : 72
  w.style.left = Math.max(8, Math.min(x, innerWidth - ww - 8)) + 'px'
  w.style.top = Math.max(8, Math.min(y, innerHeight - 120)) + 'px'
}

/* ======================= ШИРИНА ПАНЕЛЕЙ ======================= */
// Боковую панель, «Ход работы» и рабочее окно агента можно тянуть за край. Двойной клик — ширина по умолчанию
const PANES: Record<string, { v: string; def: number; min: number; max: () => number; grow: 1 | -1 }> = {
  side: { v: '--side-w', def: 264, min: 200, max: () => Math.min(460, innerWidth - 640), grow: 1 },
  tl: { v: '--tl-w', def: 340, min: 290, max: () => Math.max(300, Math.min(760, innerWidth - paneW('side') - 420)), grow: -1 },
  drawer: { v: '--dr-w', def: 640, min: 440, max: () => Math.max(440, innerWidth - 160), grow: -1 }
}
function paneW(k: string) {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue(PANES[k].v)) || PANES[k].def
}
function setPane(k: string, w: number, save = true) {
  const p = PANES[k]
  const v = Math.round(Math.max(p.min, Math.min(p.max(), w)))
  document.documentElement.style.setProperty(p.v, v + 'px')
  if (save) localStorage.setItem('artel.w.' + k, String(v))
  for (const el of document.querySelectorAll(`[data-resize="${k}"]`)) el.setAttribute('aria-valuenow', String(v))
}
function restorePanes() {
  for (const k of Object.keys(PANES)) {
    const v = Number(localStorage.getItem('artel.w.' + k))
    if (v) setPane(k, v, false)
  }
}
let drag: { kind: 'pane' | 'needs'; k: string; x: number; y: number; w: number; ox: number; oy: number } | null = null
document.addEventListener('pointerdown', (e) => {
  const t = e.target as HTMLElement
  const rs = t.closest('[data-resize]') as HTMLElement | null
  const hd = !rs && !t.closest('button') ? (t.closest('[data-drag="needs"]') as HTMLElement | null) : null
  if (!rs && !hd) return
  e.preventDefault()
  const el = rs || hd!
  el.setPointerCapture(e.pointerId)
  const w = $('needs')
  drag = rs ? { kind: 'pane', k: rs.dataset.resize!, x: e.clientX, y: e.clientY, w: paneW(rs.dataset.resize!), ox: 0, oy: 0 } : { kind: 'needs', k: '', x: e.clientX, y: e.clientY, w: 0, ox: w.offsetLeft, oy: w.offsetTop }
  document.body.classList.add(rs ? 'resizing' : 'moving')
})
document.addEventListener('pointermove', (e) => {
  if (!drag) return
  if (drag.kind === 'pane') return setPane(drag.k, drag.w + (e.clientX - drag.x) * PANES[drag.k].grow, false)
  const w = $('needs')
  w.style.left = Math.max(8, Math.min(drag.ox + e.clientX - drag.x, innerWidth - w.offsetWidth - 8)) + 'px'
  w.style.top = Math.max(8, Math.min(drag.oy + e.clientY - drag.y, innerHeight - 60)) + 'px'
})
document.addEventListener('pointerup', () => {
  if (!drag) return
  if (drag.kind === 'pane') setPane(drag.k, paneW(drag.k))
  else localStorage.setItem('artel.needsPos', JSON.stringify({ x: $('needs').offsetLeft, y: $('needs').offsetTop }))
  drag = null
  document.body.classList.remove('resizing', 'moving')
})
document.addEventListener('dblclick', (e) => {
  const rs = (e.target as HTMLElement).closest('[data-resize]') as HTMLElement | null
  if (rs) setPane(rs.dataset.resize!, PANES[rs.dataset.resize!].def)
})
document.addEventListener('keydown', (e) => {
  const rs = (e.target as HTMLElement).closest?.('[data-resize]') as HTMLElement | null
  if (!rs || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
  e.preventDefault()
  const k = rs.dataset.resize!
  setPane(k, paneW(k) + (e.key === 'ArrowRight' ? 16 : -16) * PANES[k].grow)
})
addEventListener('resize', () => {
  for (const k of Object.keys(PANES)) if (localStorage.getItem('artel.w.' + k)) setPane(k, paneW(k), false)
  if ($('needs').classList.contains('on')) placeNeeds()
})

/* ======================= КОМАНДЫ ЧЕРЕЗ «/» ======================= */
const SLASH: [string, string, string][] = [
  ['/quiet', '[вкл | выкл]', 'Переписка с другом без агентов: агенты отвечают только по @'],
  ['/compact', '[@агент]', 'Чистый контекст с памяткой: быстрее и дешевле. Без имени — всем свободным'],
  ['/model', '@агент модель', 'Сменить модель агента: opus, sonnet, haiku, gpt-5.5…'],
  ['/team', '', 'Мелкую задачу делать всей командой: совещание и план'],
  ['/access', 'спрашивать | правки | полный', 'Насколько агентам можно действовать без спроса'],
  ['/allow', '', 'Разрешить всё, что сейчас ждёт разрешения'],
  ['/mcp', 'вкл | выкл', 'Подключить агентам твои MCP-серверы и плагины'],
  ['/browser', '[адрес]', 'Открыть встроенный браузер, например /browser index.html'],
  ['/audit', '[адрес]', 'SEO-аудит сайта: 398 правил. Без адреса — файлы проекта'],
  ['/files', '', 'Файлы проекта'],
  ['/diff', '', 'Изменения в проекте'],
  ['/terminal', '[команда]', 'Терминал в папке проекта, можно сразу с командой'],
  ['/activity', '', 'Ход работы: все действия агентов'],
  ['/pause', '', 'Остановить команду'],
  ['/resume', '', 'Продолжить с того же места'],
  ['/stop', '@агент', 'Прервать текущий шаг агента'],
  ['/skills', '', 'Твои скиллы'],
  ['/rules', '', 'Правила работы и лимит ходов'],
  ['/new', '', 'Новый чат']
]
function slashCtx(el: HTMLTextAreaElement) {
  const m = /^\/([\p{L}]*)$/u.exec(el.value.slice(0, el.selectionStart ?? el.value.length))
  return m ? m[1].toLowerCase() : null
}
function slashList(q: string) {
  return SLASH.filter(([c]) => c.slice(1).startsWith(q))
}
function renderSlash(): boolean {
  const q = slashCtx(inputEl())
  const list = q === null ? [] : slashList(q)
  if (!list.length) return false
  S.mSel = Math.max(0, Math.min(S.mSel, list.length - 1))
  const box = $('mentionPop')
  box.innerHTML = `<div class="lbl">Команды Artel</div>${list.map(([c, a, d], i) => `<button role="option" aria-selected="${i === S.mSel}" class="slash ${i === S.mSel ? 'on' : ''}" data-click="ui.pickSlash('${c}')"><b class="mono">${c}</b><span class="sig mono">${esc(a)}</span><small>${esc(d)}</small></button>`).join('')}`
  box.classList.add('on')
  return true
}
/** Выполнить команду «/…» прямо в Artel (агентам ничего не уходит) */
async function runSlash(v: string) {
  const [cmd, ...rest] = v.trim().split(/\s+/)
  const arg = rest.join(' ')
  const at = (s: string) => ALIAS[(/@([\p{L}\p{N}_]+)/u.exec(s)?.[1] || '').toLowerCase()]
  const r = cur
  switch (cmd.toLowerCase()) {
    case '/quiet': {
      if (!r || r.dm) return
      const next = /^(выкл|off|нет)/i.test(arg) ? false : /^(вкл|on|да)/i.test(arg) ? true : !r.quiet
      if (r.shared?.role === 'guest') return api.send(r.id, `/quiet ${next ? 'on' : 'off'}`, false)
      return api.setQuiet(r.id, next)
    }
    case '/compact':
      if (!r) return
      if (at(arg)) return ui.fresh(at(arg))
      return ui.freshAll()
    case '/model': {
      const id = at(arg)
      const m = rest.filter((x) => !x.startsWith('@')).join(' ')
      if (!r || !id || !m) return toast('Например: /model @codex gpt-5.5')
      return ui.setAgent(id, { model: m })
    }
    case '/team':
      return r && api.escalate(r.id)
    case '/access': {
      const k = /^спр|^ask/i.test(arg) ? 'ask' : /^пол|^full/i.test(arg) ? 'full' : /^прав|^edit/i.test(arg) ? 'edits' : ''
      return k ? ui.setAccess(k) : toast('Например: /access полный')
    }
    case '/allow':
      return ui.permAllHere()
    case '/mcp':
      return r && api.setMcp(r.id, !/^(выкл|off|нет)/i.test(arg))
    case '/browser':
      openWs2('browser')
      if (arg && r) api.browser('open', { url: arg, room: r.id })
      return
    case '/audit':
      if (!r) return
      toast('Аудит сайта идёт, это около 10–30 секунд')
      return api.audit(r.id, arg || undefined)
    case '/files':
      return openWs2('files')
    case '/diff':
      return openWs2('changes')
    case '/terminal':
      openWs2('term')
      if (arg) termRun(arg)
      return
    case '/activity':
      return openWs2('tl')
    case '/pause':
      return r && !r.paused && api.pause(r.id)
    case '/resume':
      return r && r.paused && api.resume(r.id)
    case '/stop':
      return r && at(arg) && api.stopAgent(r.id, at(arg))
    case '/skills':
      return ui.skills()
    case '/rules':
      return ui.rules()
    case '/new':
      return ui.home()
  }
  toast(`Нет такой команды: ${cmd}. Набери / — появится список`)
}
/** Открыть вкладку рабочей панели (не закрывая, если уже открыта) */
function openWs2(k: string) {
  if (S.tlOpen && S.ws === k) return k === 'changes' ? loadDiff() : undefined
  openWs(k)
}
function termRun(cmd: string) {
  if (!cur) return
  const id = cur.id
  const t = TERM.get(id) || { out: '', running: false }
  if (t.running) return toast('Предыдущая команда ещё выполняется. «Стоп» — прервать')
  t.out += `${t.out ? '\n' : ''}> ${cmd}\n`
  t.running = true
  TERM.set(id, t)
  termHist.unshift(cmd)
  termHi = -1
  api.term(id, cmd).then((ok: boolean) => {
    if (!ok) (t.running = false), (t.out += 'Не удалось запустить\n')
    renderTL()
  })
  renderTL()
}

/* ======================= ДОСТУП ======================= */
const ACCESS: [string, string, string][] = [
  ['ask', 'Спрашивать', 'Правки файлов и команды агенты сначала показывают тебе. Codex в фоне спросить не может — правит в папке проекта сам'],
  ['edits', 'Правки сами', 'Файлы правят без спроса, безопасные команды тоже (тесты, сборка, node). Остальное — карточка «Разрешить»'],
  ['full', 'Полный доступ', 'Всё без спроса, включая интернет. Удаление папок, git push, форматирование и подобное всё равно спросят']
]
const accessName = (k: string) => ACCESS.find((a) => a[0] === k)?.[1] || 'Правки сами'
function renderAccess() {
  const k = cur && !cur.dm ? cur.access || 'edits' : S.access
  const html = `${ico('shield')}<span>${accessName(k)}</span>${ico('down')}`
  for (const id of ['accessBtn', 'homeAccess']) {
    const b = document.getElementById(id)
    if (b) (patch(b, html), b.classList.toggle('full', (id === 'homeAccess' ? S.access : k) === 'full'))
  }
  const hb = document.getElementById('homeAccess')
  if (hb) patch(hb, `${ico('shield')}<span>${accessName(S.access)}</span>${ico('down')}`)
}

/* ======================= ГАЛЕРЕЯ ТЕМ ======================= */
function renderThemes() {
  const w = $('themes')
  const q = S.thQuery.toLowerCase()
  const list = THEMES.filter((t) => !q || t.name.toLowerCase().includes(q) || t.note.toLowerCase().includes(q))
  if (!w.querySelector('.th-grid')) {
    w.innerHTML = `<header class="th-h"><b>Темы</b><span class="th-n">${THEMES.length}</span><span class="sp"></span><button class="lnk2" id="thPause" data-click="ui.bgPause()"></button><button class="lnk2" data-click="ui.setTheme('calm')">Выкл</button><button class="icbtn" aria-label="Закрыть" data-click="ui.closeThemes()">${ico('x')}</button></header><div class="th-now" id="thNow"></div><label class="th-search">${ico('search')}<input id="thQ" placeholder="Найти тему" aria-label="Найти тему"></label><div class="th-grid" id="thGrid"></div>`
    const inp = document.getElementById('thQ') as HTMLInputElement
    inp.value = S.thQuery
    inp.oninput = () => ((S.thQuery = inp.value), renderThemes())
  }
  $('thPause').textContent = S.bgPaused ? 'Пуск' : 'Пауза'
  const curT = THEMES.find((t) => t.id === S.theme)
  $('thNow').innerHTML = `<b>${esc(curT?.name || '')}</b> <span>${esc(curT?.note || '')}</span>`
  const grid = $('thGrid')
  grid.innerHTML = list.map((t) => `<button class="th-card ${S.theme === t.id ? 'on' : ''}" data-click="ui.setTheme('${t.id}')" aria-pressed="${S.theme === t.id}"><canvas data-th="${t.id}" aria-hidden="true"></canvas><span>${esc(t.name)}</span></button>`).join('') || '<p class="th-empty">Ничего не нашлось</p>'
  // превью — неподвижный кадр каждой темы
  requestAnimationFrame(() =>
    grid.querySelectorAll<HTMLCanvasElement>('canvas[data-th]').forEach((c) => {
      if (c.dataset.th !== 'ocean') return drawThumb(c, c.dataset.th!)
      // превью «Океана» — один неподвижный кадр настоящей сцены с акулами
      const e = new OceanEngine(c, [{ kind: 'hammerhead', size: 1 }], { theme: 'dark', pointer: false, still: true, fish: 24, clearCentre: false })
      setTimeout(() => e.destroy(), 1500)
    })
  )
}

/* ======================= МОДАЛКИ ======================= */
function modal(h: string) {
  $('modal').innerHTML = h
  $('mw').classList.add('on')
  syncBrowser()
}
const closeModal = () => ($('mw').classList.remove('on'), syncBrowser())

/* ======================= ФОТО И ОТВЕТЫ В ЧАТЕ ======================= */
async function fileToDataUrl(f: File, maxSide = 1280, quality = 0.84): Promise<string | null> {
  if (!f.type.startsWith('image/')) return null
  if (f.type === 'image/gif' && f.size < 2_000_000) {
    return new Promise((res) => {
      const r = new FileReader()
      r.onload = () => res(typeof r.result === 'string' ? r.result : null)
      r.onerror = () => res(null)
      r.readAsDataURL(f)
    })
  }
  try {
    const bmp = await createImageBitmap(f)
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height, 1))
    const w = Math.max(1, Math.round(bmp.width * scale))
    const h = Math.max(1, Math.round(bmp.height * scale))
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    c.getContext('2d')!.drawImage(bmp, 0, 0, w, h)
    return c.toDataURL('image/webp', quality)
  } catch {
    return null
  }
}

async function addImageFiles(files: Iterable<File>, forHome: boolean) {
  const arr = forHome ? S.homeImgs : S.imgs
  let added = 0
  for (const f of files) {
    if (arr.length >= 6) {
      toast('Не больше 6 фото в одном сообщении')
      break
    }
    const url = await fileToDataUrl(f)
    if (url) {
      arr.push(url)
      added++
    }
  }
  if (!added) return
  if (forHome) renderHomeAttach()
  else renderCompExtra()
}

/* ======================= ДЕЙСТВИЯ ======================= */
async function openRoom(id: string) {
  const r = await api.room(id)
  if (!r) return
  const changedRoom = cur?.id !== r.id
  cur = r
  if (changedRoom) {
    S.planOpen = false
    S.reply = null
    S.imgs = []
    S.deliver = r.quiet ? 'chat' : S.deliver === 'chat' ? 'queue' : S.deliver
  }
  hideHC(true)
  closeDrawer()
  $('side').classList.remove('on')
  show('chat')
  renderChat()
  $('msgs').scrollTop = 1e9
}
const ui: Record<string, any> = {
  open: openRoom,
  home() {
    $('side').classList.remove('on')
    show('home')
    renderHome()
    ;($('homeInput') as HTMLTextAreaElement).focus()
  },
  async town() {
    $('side').classList.remove('on')
    show('town')
    if (townCtrl) return townCtrl.update(rooms)
    const g = ++townGen
    const { mountTownView } = await import('./town/view')
    if (g !== townGen || S.view !== 'town') return
    const plainModel = (a: Agent) =>
      a.h === 'codex'
        ? a.model || env?.codexModel || 'Codex'
        : a.h === 'ag'
          ? gem(a.model)
          : a.h === 'ds'
            ? (MODEL_LABEL[a.model] || a.model || env?.dsModel || 'DeepSeek').replace(/^DeepSeek /, '')
            : MODEL_LABEL[a.model] || a.model
    townCtrl = mountTownView($('townView'), rooms, {
      nick: () => settings.nick,
      agentName,
      modelLabel: plainModel,
      agentColor,
      onOpenDrawer: async (roomId, agentId) => {
        if (!cur || cur.id !== roomId) {
          const r = await api.room(roomId)
          if (!r) return
          cur = r
        }
        openDrawer(agentId)
      },
      onOpenRoom: (roomId) => openRoom(roomId),
      onEnsureDM: (roomId, agentId) => api.openDM(roomId, agentId),
      onListFiles: async (roomId) => {
        const res = await api.files(roomId).catch(() => [])
        return Array.isArray(res) ? res.map((x: any) => (typeof x === 'string' ? x : x?.path || x?.name || '')).filter(Boolean) : []
      },
      onOpenFriends: () => ui.friends(),
      onTogglePause: (roomId, running) => (running ? api.pause(roomId) : api.resume(roomId)),
      onStopAgent: (roomId, agentId) => api.stopAgent(roomId, agentId),
      onRenameRoom: (roomId, title) => api.roomMeta(roomId, { title }),
      onSendToRoom: (roomId, text, interrupt = false) => api.send(roomId, text, interrupt),
      onLoadRaw: (roomId, agentId) => api.raw(roomId, agentId),
      onLoadRoom: (roomId) => api.room(roomId),
      onPerm: (roomId, msgId, yes) => api.perm(roomId, msgId, yes),
      onAnswer: (roomId, msgId, text) => api.answer(roomId, msgId, text),
      onLoadHq: () => api.hq(),
      onSaveHq: (data) => api.hqSave(data),
      hiddenIds: () => S.townHidden,
      onToggleHide: (id) => ui.toggleHideTown(id),
      onToast: (msg) => toast(msg),
      onNewTask: () => ui.home(),
      onToggleSide: () => ui.toggleSide2()
    })
  },
  townFocus(id: string, instant = false) {
    townCtrl?.focus(id, instant)
  },
  townHQ(tab: 'board' | 'chat' = 'board') {
    townCtrl?.openHQ(tab)
  },
  townFilter(f: 'all' | 'mine' | 'friend') {
    townCtrl?.setFilter(f)
  },
  toggleHideTown(id: string) {
    closePop()
    const i = S.townHidden.indexOf(id)
    if (i >= 0) S.townHidden.splice(i, 1)
    else S.townHidden.push(id)
    localStorage.setItem('artel.townHidden', JSON.stringify(S.townHidden))
    if (S.view === 'town' && townCtrl) townCtrl.update(rooms)
  },
  togglePick(id: string) {
    S.workers.has(id) ? S.workers.delete(id) : S.workers.add(id)
    renderHome()
  },
  /** «+»: ещё один агент той же программы — свой контекст, своя задача, позвать можно через @claude2 */
  popAdd(b: HTMLElement, inRoom = false) {
    S.addRoom = inRoom && cur && !cur.dm ? cur.id : ''
    const has = (h: string) => (h === 'claude' ? !!env.claude : h === 'codex' ? !!env.codex : h === 'ds' ? !!env.ds : !!env.agy)
    if (!S.draft || !has(S.draft.h)) {
      const h = ['claude', 'codex', 'ag', 'ds'].find(has)
      if (!h) return toast('На этом ПК не найдено ни одной программы ИИ-агента')
      S.draft = { h, model: MODEL_LIST(h)[0] || '', effort: 'medium' }
    }
    const d = S.draft
    const NOTE: Record<string, string> = {
      claude: 'архитектура, интерфейсы, крупные изменения',
      codex: 'логика, тесты, точные правки',
      ag: 'вёрстка и проверка в браузере',
      ds: 'быстрый код, алгоритмы, разбор ошибок и фото'
    }
    const progs = ['claude', 'codex', 'ag', 'ds'].filter(has).map((h) => `<button class="add-prog ${d.h === h ? 'on' : ''}" aria-pressed="${d.h === h}" data-click="ui.draftSet('h','${h}')"><span class="mark ${h} sm">${GL[h]}</span><span><b>${HN[h]}</b><small>${NOTE[h]}</small></span></button>`).join('')
    const models = MODEL_LIST(d.h).map((m) => `<button class="${d.model === m ? 'on' : ''}" aria-pressed="${d.model === m}" data-click="ui.draftSet('model',${esc(JSON.stringify(m))})">${esc(mLabel(d.h, m))}</button>`).join('')
    const eff = d.h === 'ag' ? '<div class="lbl">У Gemini мощность задана в названии модели: High или Medium</div>' : `<div class="lbl">Мощность: насколько долго думать</div><div class="seg pop-seg">${EFF.map(([k, l]) => `<button class="${d.effort === k ? 'on' : ''}" data-click="ui.draftSet('effort','${k}')">${l}</button>`).join('')}</div>`
    popOpen(b, `<div class="lbl">Программа</div><div class="add-progs">${progs}</div><div class="lbl">Модель</div><div class="seg pop-seg">${models}</div>${eff}<hr><button class="btn pri add-go" data-click="ui.addPick()">${ico('plus')}${S.addRoom ? 'Добавить в эту команду' : 'Добавить в команду'}</button>`, 360)
  },
  draftSet(k: 'h' | 'model' | 'effort', v: string) {
    if (!S.draft) return
    S.draft = { ...S.draft, [k]: v }
    if (k === 'h') S.draft.model = MODEL_LIST(v)[0] || ''
    const b = document.querySelector<HTMLElement>(S.addRoom ? '.mem-add' : '.pick-add')
    if (b) ui.popAdd(b, !!S.addRoom)
  },
  async addPick() {
    const d = S.draft
    if (!d) return
    // в работающий чат: агент сразу входит в команду
    if (S.addRoom) {
      await api.addAgent(S.addRoom, d.h, d.model, d.h === 'ag' ? 'medium' : d.effort)
      closePop()
      return
    }
    const used = new Set(S.extra)
    const id = ['', '2', '3', '4', '5', '6', '7', '8', '9'].map((n) => d.h + n).find((x) => !used.has(x))
    if (!id) return toast('Хватит: не больше 9 агентов одной программы')
    S.extra.push(id)
    S.workers.add(id)
    S.models[id] = { model: d.model, ...(d.h === 'ag' ? {} : { effort: d.effort }) }
    localStorage.setItem('artel.models', JSON.stringify(S.models))
    closePop()
    renderHome()
  },
  removePick(id: string) {
    S.extra = S.extra.filter((x) => x !== id)
    S.workers.delete(id)
    renderHome()
  },
  /** Список моделей агента на стартовом экране: модель и усилие запоминаются для новых чатов */
  popModel(b: HTMLElement, id: string) {
    const own = S.models[id] || {}
    const c = chosen(id)
    const d = defaultModel(id)
    const name = id === 'lead' ? 'Староста' : HN[hOf(id)] + (numOf(id) ? ' ' + numOf(id) : '')
    const NOTE: Record<string, string> = {
      opus: 'Самая сильная. Расходует лимиты быстрее всех',
      sonnet: 'Сильная и быстрая, хватает для большинства задач',
      haiku: 'Самая дешёвая и быстрая, для мелочей',
      'gpt-5.5-mini': 'Дешевле и быстрее, для простых правок',
      'gemini-4-carbon-high': 'Лучшая для сложной вёрстки и проверки в браузере',
      'gemini-4-carbon-medium': 'Быстрее и дешевле, для типовых правок',
      'gemini-3.8-flash-high': 'Самая быстрая',
      'deepseek-v4-pro': 'Сильная модель DeepSeek для кода и сложной логики',
      'deepseek-flash': 'Быстрая и экономная модель с поддержкой фото'
    }
    if (env?.codexModel) NOTE[env.codexModel] = 'Модель из твоих настроек Codex'
    popOpen(
      b,
      `${id === 'lead' ? `<div class="lbl">Кто ведёт работу</div>${optRow(own.model === 'none', 'Без старосты', 'Каждый добавляет своего агента (ты и друг), агенты сами договариваются в чате', `ui.setModel('lead','model','none')`)}<hr>` : ''}<div class="lbl">${esc(name)}: модель</div>${optRow(!own.model, 'По режиму расхода', `Сейчас это ${mLabel(id, d.model) || 'модель по умолчанию'}`, `ui.setModel('${id}','model','')`)}${MODEL_LIST(id).map((m) => optRow(own.model === m, mLabel(id, m), NOTE[m] || '', `ui.setModel('${id}','model',${esc(JSON.stringify(m))})`)).join('')}${hOf(id) === 'ag' ? '<hr><div class="lbl">У Gemini усилие задано в названии модели: High или Medium</div>' : `<hr><div class="lbl">Усилие: насколько долго думать</div><div class="seg pop-seg">${EFF.map(([k, l]) => `<button class="${c.effort === k ? 'on' : ''}" data-click="ui.setModel('${id}','effort','${k}')">${l}</button>`).join('')}</div>`}`,
      340
    )
  },
  setModel(id: string, key: 'model' | 'effort', v: string) {
    const m = { ...(S.models[id] || {}) }
    if (v) m[key] = v
    else delete m[key]
    if (m.model || m.effort) S.models[id] = m
    else delete S.models[id]
    localStorage.setItem('artel.models', JSON.stringify(S.models))
    renderHome()
    // модель выбрана — закрываем; усилие — оставляем список открытым, чтобы видеть выбор
    const btn = document.querySelector<HTMLElement>(id === 'lead' ? '#leadBtn' : `.pick-m[data-click*="'${id}'"]`)
    if (key === 'effort' && btn) ui.popModel(btn, id)
    else closePop()
  },
  toggleWatch() {
    S.watch = !S.watch
    renderHome()
  },
  finishWave: () => finishWave(),
  // одна кнопка «Настройки» раскрывает папку, старосту, дозорного и режим
  toggleSet(force?: boolean) {
    const open = force ?? !$('composerSet').classList.contains('open')
    closePop()
    $('composerSet').classList.toggle('open', open)
    $('setBtn').classList.toggle('open', open)
    $('setBtn').setAttribute('aria-expanded', String(open))
    localStorage.setItem('artel.setOpen', open ? '1' : '')
  },
  async pickFolder() {
    closePop()
    const p = await api.pickFolder()
    if (p) (S.cwd = p), renderHome()
  },
  popProject(b: HTMLElement) {
    popOpen(b, `<div class="lbl">Папка проекта</div>${settings.recent.map((p) => optRow(S.cwd === p, base(p), p, `ui.setCwd(${esc(JSON.stringify(p))})`)).join('')}${settings.recent.length ? '<hr>' : ''}<button data-click="ui.pickFolder()">${ico('folder')}Выбрать другую папку</button>`, 340)
  },
  setCwd(p: string) {
    S.cwd = p
    closePop()
    renderHome()
  },
  popMode(b: HTMLElement) {
    popOpen(b, `<div class="lbl">Как работать</div>${MODES.map(([k, t, d]) => optRow(S.mode === k, t, d, `ui.set('mode','${k}')`)).join('')}<hr><div class="lbl">Как совещаться перед планом (только крупные задачи)</div>${TALKS.map(([k, t, d]) => optRow(S.talk === k, t, d, `ui.setTalk('${k}')`)).join('')}`, 360)
  },
  popBudget(b: HTMLElement) {
    popOpen(b, `<div class="lbl">Расход лимитов</div>${BUDGETS.map(([k, t, d]) => optRow(S.budget === k, t, d, `ui.set('budget','${k}')`)).join('')}<hr><div class="lbl">Модель и усилие каждого агента можно поменять в его окне</div>`)
  },
  popThemes() {
    const w = $('themes')
    if (w.classList.contains('on')) return ui.closeThemes()
    w.classList.add('on')
    renderThemes()
    syncBrowser()
  },
  closeThemes() {
    $('themes').classList.remove('on')
    syncBrowser()
  },
  setTheme(id: string) {
    // повторный выбор «Космоса» — новая случайная сцена
    if (id === 'cosmos' && S.theme === 'cosmos') bd.reroll()
    S.theme = id
    localStorage.setItem('artel.theme', id)
    closePop()
    applyTheme()
    if ($('themes').classList.contains('on')) renderThemes()
  },
  bgPause() {
    S.bgPaused = !S.bgPaused
    localStorage.setItem('artel.bgPaused', S.bgPaused ? '1' : '0')
    bd.paused = S.bgPaused
    applyTheme()
    renderThemes()
  },
  ws: openWs,
  ws2: (k: string) => (k === 'changes' ? loadDiff() : openWs2(k)),
  async br(cmd: string) {
    if (!cur) return
    if (cmd === 'project') return api.browser('open', { url: 'index.html', room: cur.id })
    if (cmd === 'phone') {
      BR.phone = !BR.phone
      await api.browser(BR.phone ? 'browser_resize' : 'browser_reset_size', { width: 390, height: 844 })
      return renderTL()
    }
    api.browser(cmd)
  },
  fsClick(rel: string, dir: boolean) {
    if (!cur) return
    if (dir) {
      FS.open.has(rel) ? FS.open.delete(rel) : FS.open.add(rel)
      return FS.dirs.has(rel) ? renderTL() : loadDir(rel)
    }
    api.readFile(cur.id, rel).then((f: any) => {
      FS.file = rel
      FS.text = f?.text || ''
      FS.note = f ? f.note || '' : 'Не удалось прочитать файл'
      renderTL()
    })
  },
  fsBack() {
    FS.file = ''
    renderTL()
  },
  fsReload: () => loadDir('', true),
  termStop: () => cur && api.termKill(cur.id),
  termClear() {
    if (cur) TERM.set(cur.id, { out: '', running: false })
    renderTL()
  },
  insertSlash() {
    const el = inputEl()
    el.value = '/'
    el.focus()
    S.mSel = 0
    renderSlash()
  },
  pickSlash(c: string) {
    const el = inputEl()
    const needsArg = SLASH.find((x) => x[0] === c)?.[1]
    el.value = c + (needsArg ? ' ' : '')
    el.focus()
    closeMention()
    if (!needsArg) ui.send()
  },
  popAccess(b: HTMLElement) {
    const k = b.id === 'homeAccess' || !cur || cur.dm ? S.access : cur.access || 'edits'
    popOpen(b, `<div class="lbl">Что агентам можно без спроса</div>${ACCESS.map(([id, t, d]) => optRow(k === id, t, d, `ui.setAccess('${id}',${b.id === 'homeAccess'})`)).join('')}`, 360)
  },
  setAccess(k: string, homeOnly = false) {
    closePop()
    if (homeOnly || !cur || cur.dm || S.view !== 'chat') {
      S.access = k as any
      localStorage.setItem('artel.access', k)
    } else api.setAccess(cur.id, k)
    renderAccess()
    if (S.tlOpen) renderTL()
  },
  permAllHere() {
    const ids = [...new Set(pending.filter((p) => p.msg.t === 'perm').map((p) => p.room))]
    if (!ids.length) return toast('Сейчас никто не ждёт разрешения')
    ids.forEach((id) => api.permAll(id))
    toast('Разрешил всё, что ждало')
  },
  escalate: () => cur && api.escalate(cur.id),
  mcp() {
    if (cur) api.setMcp(cur.id, !cur.mcp)
    closeModal()
  },
  toggleSide2() {
    S.sideOff = !S.sideOff
    localStorage.setItem('artel.sideOff', S.sideOff ? '1' : '0')
    document.body.classList.toggle('side-off', S.sideOff)
    setTimeout(syncBrowser, 320)
  },
  set(k: string, v: string) {
    ;(S as any)[k] = v
    closePop()
    renderHome()
  },
  async start() {
    const ta = $('homeInput') as HTMLTextAreaElement
    const text = ta.value.trim()
    const images = [...S.homeImgs]
    if (!text && !images.length) return toast('Опиши задачу или прикрепи фото')
    if (!S.cwd) return toast('Выбери папку проекта, в которой будут работать агенты')
    const workers = [...S.workers].filter((w) => (hOf(w) === 'claude' && env.claude) || (hOf(w) === 'codex' && env.codex) || (hOf(w) === 'ag' && env.agy) || (hOf(w) === 'ds' && env.ds))
    const l = chosen('lead')
    const leadOk = /^gemini/.test(l.model) ? !!env.agy || !!env.claude : /^deepseek/.test(l.model) ? !!env.ds || !!env.claude : !!env.claude
    if (l.model === 'none' && !workers.length) return toast('Без старосты нужен хотя бы один агент: добавь его кнопкой «+»')
    if (l.model !== 'none' && !leadOk && !workers.length) return toast('Для старосты нужен установленный Claude Code, Antigravity или DeepSeek')
    try {
      const models = Object.fromEntries(Object.entries(S.models).filter(([k]) => k === 'lead' || workers.includes(k)))
      const id = await api.start({ text, cwd: S.cwd, mode: S.mode, workers, watch: S.watch, budget: S.budget, access: S.access, models, talk: S.talk, images: images.length ? images : undefined })
      ta.value = ''
      S.homeImgs = []
      renderHomeAttach()
      rooms = await api.rooms()
      settings = await api.settings()
      openRoom(id)
    } catch (e: any) {
      toast(e.message || 'Не получилось начать')
    }
  },
  async send() {
    const el = $('input') as HTMLTextAreaElement
    const v = el.value.trim()
    const imgs = [...S.imgs]
    const reply = S.reply ? { ...S.reply } : undefined
    if ((!v && !imgs.length) || !cur) return
    el.value = ''
    el.style.height = ''
    S.imgs = []
    S.reply = null
    renderCompExtra()
    closeMention()
    renderToHint()
    if (/^\/[\p{L}]+/u.test(v) && !imgs.length) return runSlash(v)
    const isChatOnly = !cur.dm && (S.deliver === 'chat' || !!cur.quiet)
    const prefix = isChatOnly ? '\u2063' : ''
    const extra = imgs.length || reply ? { images: imgs.length ? imgs : undefined, reply } : undefined
    if (cur.shared?.role === 'guest' && extra) {
      const packed = '\u2064' + JSON.stringify(extra)
      if ((prefix + v + packed).length <= 19_500) return await api.send(cur.id, prefix + v + packed, S.deliver === 'now')
    }
    await api.send(cur.id, prefix + v, S.deliver === 'now', extra)
  },
  async toggleQuiet() {
    if (!cur || cur.dm) return
    const next = !cur.quiet
    S.deliver = next ? 'chat' : S.deliver === 'chat' ? 'queue' : S.deliver
    if (cur.shared?.role === 'guest') await api.send(cur.id, `/quiet ${next ? 'on' : 'off'}`, false)
    else await api.setQuiet(cur.id, next)
    renderChat()
  },
  pickImg(forHome = false) {
    const inp = document.createElement('input')
    inp.type = 'file'
    inp.multiple = true
    inp.accept = 'image/png,image/jpeg,image/webp,image/gif'
    inp.onchange = () => {
      if (inp.files?.length) void addImageFiles(inp.files, forHome)
    }
    inp.click()
  },
  rmImg(idx: number, forHome = false) {
    const arr = forHome ? S.homeImgs : S.imgs
    arr.splice(idx, 1)
    if (forHome) renderHomeAttach()
    else renderCompExtra()
  },
  previewDraftImg(idx: number, forHome = false) {
    const src = (forHome ? S.homeImgs : S.imgs)[idx]
    if (src) modal(`<div class="shot-big"><img src="${esc(src)}" alt="Прикреплённое фото"></div><div class="m-foot"><button class="btn pri" data-click="ui.closeModal()">Закрыть</button></div>`)
  },
  viewImg(msgId: string, idx: number) {
    const m = cur?.msgs.find((x) => x.id === msgId)
    const src = m?.images?.[idx]
    if (src) modal(`<div class="shot-big"><img src="${esc(src)}" alt="Фото из чата"></div><div class="m-foot"><button class="btn pri" data-click="ui.closeModal()">Закрыть</button></div>`)
  },
  reply(msgId: string) {
    if (!cur) return
    const m = cur.msgs.find((x) => x.id === msgId)
    if (!m) return
    const who = m.t === 'me' ? (m.by && m.by !== env?.nick ? m.by : settings.nick || 'Ты') : m.a && cur.agents[m.a] ? agentName(cur.agents[m.a]) : 'Сообщение'
    const raw = (m.h || '').replace(/\s+/g, ' ').trim() || (m.images?.length ? '[Фото]' : '')
    S.reply = { id: m.id, who, text: raw.length > 160 ? raw.slice(0, 159) + '…' : raw }
    renderCompExtra()
    inputEl().focus()
  },
  clearReply() {
    S.reply = null
    renderCompExtra()
  },
  jumpMsg(msgId: string) {
    const el = document.querySelector<HTMLElement>(`[data-mid="${CSS.escape(msgId)}"]`)
    if (!el) return
    const target = (el.querySelector('.msg') as HTMLElement) || el
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    target.classList.remove('flash-msg')
    void target.offsetWidth
    target.classList.add('flash-msg')
    setTimeout(() => target.classList.remove('flash-msg'), 1500)
  },
  pickFriend(nick: string) {
    const el = inputEl()
    const c = mentionCtx(el)
    const tag = '@' + nick + ' '
    if (c) {
      el.value = el.value.slice(0, c.start) + tag + el.value.slice(c.end)
      el.setSelectionRange(c.start + tag.length, c.start + tag.length)
    } else el.value += tag
    el.focus()
    closeMention()
    renderToHint()
  },
  insertAt() {
    const el = inputEl()
    const pos = el.selectionStart ?? el.value.length
    const pre = el.value.slice(0, pos)
    const add = (pre && !/\s$/.test(pre) ? ' ' : '') + '@'
    el.value = pre + add + el.value.slice(pos)
    el.focus()
    el.setSelectionRange(pos + add.length, pos + add.length)
    S.mSel = 0
    renderMention()
  },
  pickMention(id: string) {
    const el = inputEl()
    const c = mentionCtx(el)
    const tag = '@' + HANDLE[id] + ' '
    if (c) {
      el.value = el.value.slice(0, c.start) + tag + el.value.slice(c.end)
      el.setSelectionRange(c.start + tag.length, c.start + tag.length)
    } else el.value += tag
    el.focus()
    closeMention()
    renderToHint()
  },
  pickRole(role: string) {
    const el = inputEl()
    const c = roleCtx(el)
    if (!c) return closeMention()
    el.value = el.value.slice(0, c.start) + role + ' ' + el.value.slice(c.end)
    el.setSelectionRange(c.start + role.length + 1, c.start + role.length + 1)
    el.focus()
    closeMention()
    renderToHint()
  },
  fixAudit(msgId: string) {
    if (!cur) return
    api.fixAudit(cur.id, msgId)
    toast('Исправления по аудиту переданы команде')
  },
  openUrl(url: string) {
    if (!cur) return
    openWs2('browser')
    api.browser('open', { url, room: cur.id })
  },
  async restore(cp: string, label: string) {
    if (!cur) return
    if (!confirm(`Вернуть проект к точке «${label}»?\n\nФайлы вернутся к тому состоянию, а файлы, появившиеся позже, будут удалены. Текущее состояние сохранится отдельной точкой, так что откат можно отменить.`)) return
    const err = await api.restore(cur.id, cp)
    toast(err || 'Проект возвращён к контрольной точке')
    loadDiff()
  },
  popTalk(b: HTMLElement) {
    popOpen(b, `<div class="lbl">Как команда совещается перед планом</div>${TALKS.map(([k, t, d]) => optRow(S.talk === k, t, d, `ui.setTalk('${k}')`)).join('')}<hr><div class="lbl">Совещание бывает только у крупных задач. Мелкие сразу делает один агент</div>`, 360)
  },
  setTalk(k: string) {
    S.talk = k
    localStorage.setItem('artel.talk', k)
    closePop()
    renderHome()
  },
  answer(roomId: string, msgId: string, text: string) {
    const v = String(text || '').trim()
    if (!v) return toast('Напиши ответ или выбери вариант')
    drafts.delete(msgId)
    api.answer(roomId, msgId, v)
    toast('Ответ отправлен. Агент продолжит работу с ним')
  },
  answerTyped(roomId: string, msgId: string) {
    // одно и то же поле может быть и в чате, и в окне — берём то, где есть текст
    const fields = [...document.querySelectorAll<HTMLTextAreaElement>(`textarea[data-draft="${msgId}"]`)]
    ui.answer(roomId, msgId, fields.map((f) => f.value).find((v) => v.trim()) || drafts.get(msgId) || '')
  },
  permIn: (roomId: string, msgId: string, yes: boolean) => api.perm(roomId, msgId, yes),
  toggleNeeds() {
    S.needsOpen = !S.needsOpen && pending.length > 0
    renderNeeds()
  },
  popDeliver(b: HTMLElement) {
    const isQuiet = !cur?.dm && (!!cur?.quiet || S.deliver === 'chat')
    popOpen(
      b,
      `<div class="lbl">Режим отправки сообщения</div>${optRow(!isQuiet && S.deliver === 'queue', 'Не прерывать', 'Агент дочитает после текущего шага, работа не обрывается', `ui.deliver('queue')`)}${optRow(!isQuiet && S.deliver === 'now', 'Прервать и ответить', 'Текущий шаг адресата остановится, он ответит сразу', `ui.deliver('now')`)}${cur?.dm ? '' : optRow(isQuiet, 'Без агентов', 'Переписка только в чате (с другом или заметки), ИИ-агенты ответят только по @', `ui.deliver('chat')`)}`,
      340
    )
  },
  async deliver(v: 'queue' | 'now' | 'chat') {
    S.deliver = v
    closePop()
    if (cur && !cur.dm) {
      const wantQuiet = v === 'chat'
      if (!!cur.quiet !== wantQuiet) {
        if (cur.shared?.role === 'guest') await api.send(cur.id, `/quiet ${wantQuiet ? 'on' : 'off'}`, false)
        else await api.setQuiet(cur.id, wantQuiet)
      }
    }
    renderChat()
  },
  perm: (msgId: string, yes: boolean) => cur && api.perm(cur.id, msgId, yes),
  closeNeeds() {
    S.needsOpen = false
    renderNeeds()
  },
  pause: () => cur && (cur.paused ? api.resume(cur.id) : api.pause(cur.id)),
  togglePlan() {
    S.planOpen = !S.planOpen
    cur && renderPlanbar(cur)
  },
  popUsage(b: HTMLElement) {
    if (!cur) return
    const ags = cur.members.map((id) => cur!.agents[id]).filter(Boolean)
    const totalTok = Math.round(ags.reduce((s, a) => s + (a.tok || 0), 0) * 10) / 10
    const agRows = ags
      .map((a) => {
        const max = a.ctxMax || 200
        const used = a.ctx || 0
        const pct = Math.min(100, Math.round((used / max) * 100))
        const barCol = pct >= 80 ? 'background:var(--neg)' : pct >= 55 ? 'background:var(--wait)' : ''
        return `<div class="usg-row">
          <div class="usg-rh"><span>${mark(a, 'xs', false, false)}<b>${esc(agentName(a))}</b> <small>${esc(modelLabel(a))}</small></span><span class="usg-tok">${a.tok || 0}k за чат</span></div>
          <div class="lim"><span>контекст</span><span class="bar"><i style="width:${pct}%;${barCol}"></i></span><b>${pct}%</b><small>${used}/${max}k</small>${used > 0 ? `<button class="usg-clr" data-click="ui.fresh('${a.id}')" title="Начать чистую сессию">сброс</button>` : ''}</div>
        </div>`
      })
      .join('')
    const providers = [...new Set(ags.map((a) => a.h))]
    const limRows = providers
      .map((h) => {
        const spent = cur!.limSpent?.[h] || 0
        const pTok = Math.round(ags.filter((a) => a.h === h).reduce((s, a) => s + (a.tok || 0), 0) * 10) / 10
        const l = limits[h]
        const w = l?.windows?.[0]
        const curStr = w ? `сейчас ${w.used}%${w.resetsAt ? ` · ${untilText(w.resetsAt)}` : ''}` : l?.note || 'нет данных'
        const spentStr = spent > 0 ? `+${spent}% на чат` : w ? '0% на чат' : 'лимит не сообщается'
        return `<div class="usg-lim">
          <div class="usg-rh"><span><span class="mark ${h} xs">${GL[h]}</span><b>${HN[h]}</b></span><span class="usg-sp ${spent > 0 ? 'hot' : ''}">${spentStr}${pTok > 0 ? ` · ${pTok}k` : ''}</span></div>
          <div class="usg-sub">${esc(curStr)}</div>
        </div>`
      })
      .join('')
    popOpen(
      b,
      `<div class="usg-pop">
        <div class="lbl">Контекст по агентам</div>
        ${agRows}
        <hr>
        <div class="lbl">Лимиты подписок на этот чат</div>
        ${limRows}
        <div class="usg-foot">Всего за чат: <b>${totalTok} тыс.</b> токенов · ${cur.turn} ${plural(cur.turn, 'ход', 'хода', 'ходов')}</div>
      </div>`,
      360
    )
  },
  toggleTL,
  tlTab(t: string) {
    S.tlTab = t
    renderTL()
  },
  tlWho(id: string) {
    S.tlWho = S.tlWho === id ? null : id
    renderTL()
  },
  tlToggle(id: string) {
    S.tlOpenId = S.tlOpenId === id ? null : id
    renderTL()
  },
  openFolder: (p: string) => api.openFolder(p),
  drawer(id: string) {
    hideHC(true)
    openDrawer(id)
  },
  closeDrawer,
  tab(t: string) {
    S.tab = t
    renderDrawer(true)
  },
  async native(id: string) {
    const err = cur && (await api.openNative(cur.id, id))
    toast(err || 'Открыл ту же сессию в отдельном окне терминала')
  },
  stopAgent: (id: string) => cur && api.stopAgent(cur.id, id),
  setAgent(id: string, p: object) {
    cur && api.setAgent(cur.id, id, p)
    toast('Применится со следующего шага агента')
  },
  fresh(id: string) {
    if (!cur) return
    api.fresh(cur.id, id)
    toast('Агент пишет себе памятку и переходит в чистый контекст')
  },
  freshAll() {
    if (!cur) return
    api.freshAll(cur.id)
    closeModal()
    toast('Свободные агенты переходят в чистый контекст с памятками')
  },
  async dm(id: string) {
    hideHC(true)
    if (!cur) return
    const dmId = await api.openDM(cur.id, id)
    rooms = await api.rooms()
    if (dmId) openRoom(dmId)
  },
  async friends() {
    $('side').classList.remove('on')
    S.relay = (await api.relay()).relay || ''
    show('friends')
    renderFriends()
  },
  async skills() {
    $('side').classList.remove('on')
    S.skills = await api.skills()
    show('skills')
    renderSkills()
  },
  rules() {
    const r = cur && !cur.dm ? cur : null
    modal(`<h2>Правила работы</h2><p class="lead">${r ? `Как работает команда в «${esc(r.title)}».` : 'Так команда работает в каждом чате.'}</p>
    <div class="tgls">
      <div class="tgl"><div>Совещание перед работой<small>В режиме «Сами решайте» исполнители предлагают подход и отвечают друг другу, потом староста выбирает</small></div></div>
      <div class="tgl"><div>Главный — староста<small>Claude Code на Opus планирует, раздаёт задачи, проверяет и принимает. Сам код не пишет</small></div></div>
      <div class="tgl"><div>Свои файлы у каждого<small>Задачи делятся по файлам, поэтому исполнители работают параллельно без конфликтов</small></div></div>
      <div class="tgl"><div>Дозорный<small>Мгновенно замечает правки чужих задач, раз в 3 минуты Haiku налегке сверяет действия с планом</small></div></div>
      <div class="tgl"><div>Команды подтверждаешь ты<small>Чтение, тесты, сборку и node можно без спроса. Остальное — карточка «Разрешить» в чате</small></div></div>
      <div class="tgl"><div>Чистый контекст<small>При заполнении на 70% агент пишет памятку и продолжает в новой сессии. Быстрее, дешевле, ничего не забывает</small></div>${r ? `<button class="btn sec" data-click="ui.freshAll()">${ico('refresh')}Всем сейчас</button>` : ''}</div>
      ${r ? `<div class="tgl"><div>Доступ: ${accessName(r.access || 'edits')}<small>${esc(ACCESS.find((a) => a[0] === (r.access || 'edits'))![2])}. Меняется кнопкой со щитом у поля ввода</small></div></div>` : ''}
      ${r ? `<div class="tgl"><div>Твои MCP-серверы и плагины<small>${r.mcp ? 'Подключены: агентам доступно всё, что у тебя настроено в Claude Code и Codex' : 'Выключены ради скорости и экономии. Браузер Artel и скиллы работают и так'}</small></div><button class="btn sec" data-click="ui.mcp()">${r.mcp ? 'Выключить' : 'Включить'}</button></div>` : ''}
      ${r ? `<div class="tgl"><div>Лимит ходов<small>Потом команда останавливается и ждёт тебя</small></div><div class="range"><input type="range" id="maxIn" min="20" max="200" step="10" value="${r.max}" aria-label="Лимит ходов" data-input="range"><b>${r.max}</b></div></div>` : ''}
    </div><div class="m-foot"><button class="btn" data-click="ui.closeModal()">Закрыть</button>${r ? `<button class="btn pri" data-click="ui.saveMax()">Сохранить</button>` : ''}</div>`)
  },
  saveMax() {
    const v = +(document.getElementById('maxIn') as HTMLInputElement).value
    cur && api.setMax(cur.id, v)
    closeModal()
    toast('Лимит сохранён')
  },
  settings() {
    const tk = rooms.reduce((s, r) => s + totalTok(r), 0)
    const prog = (h: string, path: string | null, v: string) => `<div class="tgl"><div>${HN[h]}<small class="mono">${esc(path || 'не найден')}</small><div class="lims" style="margin-top:8px">${limitsHtml(h)}</div></div><span class="tag ${path ? 'ok' : 'no'}">${esc(v || 'нет')}</span></div>`
    modal(`<h2>Настройки</h2><p class="lead">Ник стоит в скобках у всех твоих агентов, чтобы в общем чате было видно, чей это агент.</p>
    <div class="tgls"><div class="tgl"><div>Твоя аватарка<small>Видна у твоих сообщений и у друга в общем чате</small></div><div class="ava-ctl">${face(settings.avatar, settings.nick)}<button class="btn sm" data-click="ui.pickAvatar()">Выбрать</button>${settings.avatar ? '<button class="btn sm" data-click="ui.dropAvatar()">Убрать</button>' : ''}</div></div><div class="tgl"><div>Твой ник<small>Например: Claude Code (Opus, ${esc(settings.nick)})</small></div><input type="text" id="nickIn" value="${esc(settings.nick)}" maxlength="20" aria-label="Твой ник"></div>
    <div class="tgl"><div>Потрачено во всех чатах<small>Без дешёвых повторных чтений из кэша</small></div><span class="mono">${tk} тыс. токенов</span></div></div>
    <div class="lbl" style="margin:16px 0 8px">Программы на этом ПК</div><div class="tgls">${prog('claude', env.claude, env.claudeVersion)}${prog('codex', env.codex, env.codexVersion)}${prog('ag', env.agy, env.agyVersion)}${prog('ds', env.ds || null, env.dsVersion || '')}</div>
    <div class="m-foot"><button class="btn" data-click="ui.closeModal()">Отмена</button><button class="btn pri" data-click="ui.saveNick()">Сохранить</button></div>`)
  },
  /** Аватарка: картинка с диска, обрезается в квадрат 128×128 */
  pickAvatar() {
    const inp = document.createElement('input')
    inp.type = 'file'
    inp.accept = 'image/png,image/jpeg,image/webp,image/gif'
    inp.onchange = async () => {
      const f = inp.files?.[0]
      if (!f) return
      try {
        const bmp = await createImageBitmap(f)
        const s = Math.min(bmp.width, bmp.height)
        const c = document.createElement('canvas')
        c.width = c.height = 128
        c.getContext('2d')!.drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, 128, 128)
        settings.avatar = await api.setAvatar(c.toDataURL('image/webp', 0.86))
        ui.settings()
        if (cur) renderChat()
      } catch {
        toast('Не получилось открыть картинку')
      }
    }
    inp.click()
  },
  async dropAvatar() {
    settings.avatar = await api.setAvatar(null)
    ui.settings()
    if (cur) renderChat()
  },
  /** Шаги агента: открыть его окно на вкладке «Шаги» */
  steps(id: string) {
    openDrawer(id, 'feed')
  },
  async bigShot(file: string) {
    const src = SHOTS.get(file) || (await api.shot(file))
    if (src) modal(`<div class="shot-big"><img src="${src}" alt="Снимок страницы"></div><div class="m-foot"><button class="btn pri" data-click="ui.closeModal()">Закрыть</button></div>`)
  },
  async saveNick() {
    settings.nick = await api.setNick((document.getElementById('nickIn') as HTMLInputElement).value.trim() || 'ты')
    closeModal()
    renderSide()
    toast('Ник сохранён. Новые агенты будут подписаны им')
  },
  computers() {
    const row = (h: string, path: string | null, v: string, extra = '') => `<div class="tgl"><div>${HN[h]}<small class="mono">${esc(path || 'не найден')}${extra}</small><div class="lims" style="margin-top:8px">${limitsHtml(h)}</div></div><span class="tag ${path ? 'ok' : 'no'}">${esc(v || 'нет')}</span></div>`
    modal(`<h2>Компьютеры</h2><p class="lead">Агенты запускаются на этом ПК и работают на твоих подписках.</p>
    <div class="tgls">${row('claude', env.claude, env.claudeVersion)}${row('codex', env.codex, env.codexVersion, `, модель ${env.codexModel}`)}${row('ag', env.agy, env.agyVersion)}${row('ds', env.ds || null, env.dsVersion || '', env.dsModel ? `, модель ${env.dsModel}` : '')}</div>
    <div class="m-foot"><button class="btn sec" data-click="ui.bridge()">${ico('bridge')}Друзья и мост</button><button class="btn pri" data-click="ui.closeModal()">Готово</button></div>`)
  },
  bridge() {
    modal(`<h2>Друзья и общий чат</h2><p class="lead">Общий чат — это один чат на двоих: ты и друг пишете команде наравне, его агенты работают на его ПК и его подписках. Код проекта лежит в приватном репозитории GitHub: каждый шаг агента друга приходит своей веткой, староста вливает её и проверяет.</p>
    <div class="share-how"><div><b>Пригласить</b><span>Открой командный чат и нажми ${ico('users')} в шапке. Artel создаст репозиторий и код приглашения.</span></div><div><b>Войти по коду</b><span>Друг прислал код вида ABCD-EFGH — введи его здесь.</span></div></div>
    <div class="m-foot"><button class="btn sec" data-click="ui.relaySetup()">Сервер-посредник</button><button class="btn pri" data-click="ui.joinForm()">${ico('bridge')}Войти по коду</button></div>`)
  },
  /** Адрес сервера-посредника (Cloudflare Worker из папки relay) */
  async relaySetup(err = '') {
    const cur0 = (await api.relay()).relay || ''
    modal(`<h2>Сервер-посредник</h2><p class="lead">Через него два Artel передают друг другу сообщения общего чата. Код проекта через него не идёт, только через GitHub. Его разворачивают один раз, бесплатно, на Cloudflare: в папке Artel выполнить <code>cd relay</code>, <code>npx wrangler login</code>, <code>npx wrangler deploy</code>. Адрес из вывода вставь сюда, другу нужен тот же адрес.</p>
    <label class="fld"><span>Адрес</span><input id="relayIn" placeholder="https://artel-relay.имя.workers.dev" value="${esc(cur0)}"></label>${err ? `<p class="err">${esc(err)}</p>` : ''}
    <div class="m-foot"><button class="btn sec" data-click="ui.closeModal()">Отмена</button><button class="btn pri" data-click="ui.relaySave()">Сохранить</button></div>`)
  },
  async relaySave() {
    const r = await api.relay(($('relayIn') as HTMLInputElement).value)
    if (r.error) return ui.relaySetup(r.error)
    closeModal()
    S.relay = (await api.relay()).relay || ''
    if (S.view === 'friends') renderFriends()
    toast('Адрес сервера сохранён')
  },
  joinForm(err = '') {
    modal(`<h2>Войти в общий чат</h2><p class="lead">Введи код от друга и выбери папку: туда скачается проект из его репозитория. Твои агенты будут брать задачи от старосты общего чата и работать на твоём ПК и твоих подписках.</p>
    <label class="fld"><span>Код приглашения</span><input id="joinCode" placeholder="ABCD-EFGH" maxlength="9" autocomplete="off" spellcheck="false" style="font-family:var(--mono);letter-spacing:.08em;text-transform:uppercase"></label>
    <label class="fld"><span>Куда скачать проект</span><button class="btn sec" id="joinDirBtn" data-click="ui.joinDir()">${ico('folder')}<span id="joinDir">${esc(S.joinDir || 'Выбрать папку')}</span></button></label>
    <label class="chk"><input type="checkbox" id="joinFull"> Разрешить агентам на моём ПК полный доступ, если он включён в чате. Без галочки они правят файлы проекта, а команды спрашивают у меня</label>${err ? `<p class="err">${esc(err)}</p>` : ''}
    <div class="m-foot"><button class="btn sec" data-click="ui.closeModal()">Отмена</button><button class="btn pri" data-click="ui.join()">Войти</button></div>`)
    setTimeout(() => ($('joinCode') as HTMLInputElement)?.focus(), 50)
  },
  async joinDir() {
    const d = await api.pickFolder()
    if (d) (S.joinDir = d), ($('joinDir').textContent = d)
  },
  async join() {
    const code = ($('joinCode') as HTMLInputElement).value
    const r = await api.join(code, S.joinDir || '', ($('joinFull') as HTMLInputElement).checked)
    if (r.error === 'relay') return ui.relaySetup('Сначала укажи адрес сервера-посредника: тот же, что у друга')
    if (r.error) return ui.joinForm(r.error)
    closeModal()
    rooms = await api.rooms()
    ui.open(r.id)
  },
  /** Пригласить друга в открытый чат */
  async invite() {
    if (!cur) return
    const sh = cur.shared
    if (sh?.role === 'guest') return modal(`<h2>Общий чат</h2><p class="lead">Это чат ${esc(sh.host || 'друга')}. Ты пишешь команде наравне с ним, твои агенты работают на твоём ПК.</p>${shareStatus(cur)}<div class="m-foot"><button class="btn pri" data-click="ui.closeModal()">Готово</button></div>`)
    if (sh) return modal(inviteCard(cur))
    modal(`<h2>Пригласить друга</h2><p class="lead">Artel положит проект в приватный репозиторий на GitHub и выдаст код приглашения. Друг вводит код в своём Artel: проект скачается к нему, а его агенты войдут в команду.</p><p class="note" id="invNote">Готовлю…</p>`)
    const r = await api.invite(cur.id)
    if (r.error === 'relay') return ui.relaySetup('Чтобы пригласить друга, нужен сервер-посредник')
    if (r.error) return modal(`<h2>Не получилось</h2><p class="lead">${esc(r.error)}</p><div class="m-foot"><button class="btn pri" data-click="ui.closeModal()">Понятно</button></div>`)
    cur = await api.room(cur.id)
    modal(inviteCard(cur!))
  },
  copyCode(code: string) {
    navigator.clipboard.writeText(code)
    toast('Код скопирован')
  },
  async deleteRoom(id?: string) {
    const rid = id || cur?.id
    if (!rid) return
    if (!confirm('Удалить этот чат из Artel? Файлы проекта останутся на месте.')) return
    closePop()
    await api.deleteRoom(rid)
    rooms = await api.rooms()
    if (cur?.id === rid) (cur = null), ui.home()
    else renderSide()
  },
  /** Меню чата: переименовать, группа, архив, удалить */
  chatMenu(b: HTMLElement, id: string) {
    const r = rooms.find((x) => x.id === id)
    if (!r) return
    const groups = [...new Set(rooms.map((x) => x.group).filter(Boolean))] as string[]
    const n = esc(JSON.stringify(id))
    const hiddenInTown = S.townHidden.includes(id)
    popOpen(
      b,
      `${optRow(false, 'Переименовать', '', `ui.renameChat(${n})`)}${!r.dm ? optRow(false, hiddenInTown ? 'Показать в городе' : 'Скрыть в городе', '', `ui.toggleHideTown(${n})`) : ''}<hr><div class="lbl">Группа</div>${groups.filter((g) => g !== r.group).map((g) => optRow(false, g, '', `ui.setGroup(${n},${esc(JSON.stringify(g))})`)).join('')}${optRow(false, 'Новая группа…', '', `ui.newGroup(${n})`)}${r.group ? optRow(false, 'Убрать из группы', `сейчас: ${r.group}`, `ui.setGroup(${n},'')`) : ''}<hr>${optRow(false, r.archived ? 'Вернуть из архива' : 'В архив', r.archived ? '' : 'Чат спрячется вниз, в «Архив»', `ui.archiveChat(${n},${!r.archived})`)}${optRow(false, 'Удалить', 'Файлы проекта останутся на месте', `ui.deleteRoom(${n})`)}`,
      260
    )
  },
  renameChat(id: string) {
    const r = rooms.find((x) => x.id === id)
    closePop()
    modal(`<h2>Название чата</h2><label class="fld"><span>Название</span><input id="chatTitleIn" maxlength="80" value="${esc(r?.title || '')}"></label><div class="m-foot"><button class="btn sec" data-click="ui.closeModal()">Отмена</button><button class="btn pri" data-click="ui.saveChatMeta(${esc(JSON.stringify(id))},'title')">Сохранить</button></div>`)
    setTimeout(() => ($('chatTitleIn') as HTMLInputElement)?.select(), 50)
  },
  newGroup(id: string) {
    closePop()
    modal(`<h2>Новая группа</h2><p class="lead">Группа — это папка в боковом меню. Её можно свернуть, чтобы не мешала.</p><label class="fld"><span>Название группы</span><input id="chatTitleIn" maxlength="40" placeholder="Например: ScanHub"></label><div class="m-foot"><button class="btn sec" data-click="ui.closeModal()">Отмена</button><button class="btn pri" data-click="ui.saveChatMeta(${esc(JSON.stringify(id))},'group')">Создать</button></div>`)
    setTimeout(() => ($('chatTitleIn') as HTMLInputElement)?.focus(), 50)
  },
  async saveChatMeta(id: string, key: 'title' | 'group') {
    const v = ($('chatTitleIn') as HTMLInputElement).value.trim()
    if (!v) return
    await api.roomMeta(id, { [key]: v })
    closeModal()
  },
  async setGroup(id: string, g: string) {
    closePop()
    await api.roomMeta(id, { group: g || null })
  },
  async archiveChat(id: string, on: boolean) {
    closePop()
    await api.roomMeta(id, { archived: on })
    toast(on ? 'Чат в архиве — внизу бокового меню' : 'Чат вернулся из архива')
  },
  foldGroup(key: string) {
    // архив по умолчанию свёрнут: для него храним «открыт», для групп — «свёрнута»
    const k = key === '\u0000archive' ? '\u0000archive-open' : key
    S.folded = S.folded.includes(k) ? S.folded.filter((x) => x !== k) : [...S.folded, k]
    localStorage.setItem('artel.folded', JSON.stringify(S.folded))
    renderSide()
  },
  closeModal,
  async skillMode(name: string, mode: string) {
    S.skills = await api.setSkill(name, { mode })
    renderSkills()
  },
  async skillAgent(name: string, h: string) {
    const k = S.skills.find((x) => x.name === name)
    const all = ['claude', 'codex', 'ag', 'ds']
    const cur0 = k?.agents?.length ? k.agents : all
    const next = cur0.includes(h) ? cur0.filter((x) => x !== h) : [...cur0, h]
    if (!next.length) return toast('Хотя бы одному агенту скилл должен быть доступен. Чтобы выключить совсем, нажми «Выкл»')
    S.skills = await api.setSkill(name, { agents: next })
    renderSkills()
  },
  toggleSide: () => $('side').classList.toggle('on'),
  toggleWorktrees() {
    if (!cur || cur.dm) return
    api.setWorktrees(cur.id, cur.worktrees === false)
  },
  async openGraph(rebuild = false) {
    if (!cur) return
    S.graphOpen = true
    const ov = $('graphOv')
    ov.classList.add('on')
    syncBrowser()
    if (graphViewer) (graphViewer.destroy(), (graphViewer = null))
    ov.innerHTML = `<header class="gr-head"><div class="gr-t">${ico('map')}<b>Граф кода · ${esc(base(cur.cwd))}</b><span class="gr-st" id="grStats">${rebuild ? 'Обновляю граф…' : 'Загружаю граф…'}</span></div><div class="gr-tools"><label class="gr-search">${ico('search')}<input id="grQ" placeholder="Найти файл или символ…"></label><button class="icbtn" title="Уменьшить" data-click="ui.graphZoom(0.8)">${ico('min')}</button><button class="icbtn" title="Увеличить" data-click="ui.graphZoom(1.25)">${ico('plus')}</button><button class="btn sec sm" data-click="ui.graphFit()">По размеру</button><button class="btn sec sm" data-click="ui.openGraph(true)">${ico('refresh')}Обновить</button><button class="icbtn" aria-label="Закрыть граф" data-click="ui.closeGraph()">${ico('x')}</button></div></header><div class="gr-body"><canvas id="grCanvas"></canvas><aside class="gr-info hidden" id="grInfo"></aside><div class="gr-load" id="grLoad"><span class="dots"><i></i><i></i><i></i></span><span>Строю дерево Graphify (локальный AST, 0 токенов)…</span></div></div>`
    const data: GraphData = await api.graph(cur.id, rebuild)
    if (!S.graphOpen) return
    $('grLoad')?.remove()
    if (!data.ok || !data.nodes.length) {
      $('grStats').textContent = data.error || 'Узлы не найдены'
      return
    }
    $('grStats').textContent = `${data.stats.nodes} узлов · ${data.stats.links} связей · ${data.stats.communities} модулей · ${data.source === 'graphify' ? 'Graphify' : 'AST'}`
    const canvas = document.getElementById('grCanvas') as HTMLCanvasElement
    const renderInfo = (n: GraphNode | null, neighbors: GraphNode[]) => {
      const box = document.getElementById('grInfo')
      if (!box) return
      if (!n) return box.classList.add('hidden')
      box.classList.remove('hidden')
      box.innerHTML = `<div class="gr-in-h"><b>${esc(n.label)}</b><span class="tag n">${esc(n.kind)}</span></div>${n.file ? `<div class="gr-in-f mono">${esc(n.file)}</div>` : ''}<div class="gr-in-m">Связей: ${n.degree} · модуль #${n.community + 1}</div>${n.file ? `<button class="btn sec sm" style="width:100%;justify-content:center;margin:8px 0" data-click="ui.graphOpenFile(${esc(JSON.stringify(n.file))})">${ico('file')}Открыть файл</button>` : ''}${neighbors.length ? `<div class="gr-in-lbl">Связанные узлы (${neighbors.length})</div><div class="gr-in-list">${neighbors.slice(0, 30).map((nb) => `<button data-click="ui.graphSelect(${esc(JSON.stringify(nb.id))})">${esc(nb.label)}<small>${esc(nb.kind)}</small></button>`).join('')}</div>` : ''}`
    }
    // 3D-движок (three.js) грузится только при открытии графа — запуск Artel не тяжелеет
    const { GraphViewer: Viewer } = await import('./graph')
    if (!S.graphOpen) return
    graphViewer = new Viewer(canvas, data, renderInfo)
    // старые события не повторяем, но последние 6 подсветим — чтобы граф не был «мёртвым», если команда уже работает
    graphSeen.clear()
    const acts = cur.tl.filter((e) => e.k === 'read' || e.k === 'edit')
    for (const e of acts.slice(0, -6)) graphSeen.add(e.id)
    setTimeout(() => cur && graphTouch(cur), 1200)
    const q = document.getElementById('grQ') as HTMLInputElement | null
    if (q) q.oninput = () => graphViewer?.setQuery(q.value)
  },
  closeGraph() {
    S.graphOpen = false
    if (graphViewer) (graphViewer.destroy(), (graphViewer = null))
    $('graphOv').classList.remove('on')
    $('graphOv').innerHTML = ''
    syncBrowser()
  },
  graphZoom: (f: number) => graphViewer?.zoomBy(f),
  // для проверок (ARTEL_SNAP): подсветить файл, как будто его тронул агент
  graphTest: (p: string, k: 'read' | 'edit', who = '') => graphViewer?.touch(p, k, who),
  graphFit: () => graphViewer?.fit(),
  graphSelect: (id: string) => graphViewer?.selectById(id),
  graphOpenFile(rel: string) {
    ui.closeGraph()
    openWs('files')
    setTimeout(() => ui.fsClick(rel.replace(/^\.\//, ''), false), 80)
  },
  async mobileModal() {
    let st: MobileStatus = S.mobile || (await api.mobile('status'))
    if (!st.on) st = await api.mobile('start')
    S.mobile = st
    renderTL()
    modal(`<h2>Управление с телефона</h2>
    <p class="lead">Отсканируй QR-код камерой iPhone или Android (телефон должен быть в той же Wi-Fi сети). Работает прямо в браузере без App Store — можно нажать «Поделиться → На экран Домой».</p>
    <div class="mob-box">
      <div class="mob-qr">${st.qrSvg}</div>
      <div class="mob-meta">
        <div class="mob-st"><span class="dot ${st.on ? '' : 'off'}"></span>${st.on ? (st.clients ? `Подключено устройств: ${st.clients}` : 'Пульт запущен, ждёт подключения') : 'Пульт выключен'}</div>
        <div class="mob-url mono">${esc(st.url)}</div>
        <div class="mob-acts">
          <button class="btn sec sm" data-click="ui.copyMobileUrl()">${ico('copy')}Скопировать ссылку</button>
          <button class="btn neg sm" data-click="ui.stopMobile()">Выключить пульт</button>
        </div>
      </div>
    </div>
    <div class="m-foot"><button class="btn pri" data-click="ui.closeModal()">Готово</button></div>`)
  },
  copyMobileUrl() {
    if (!S.mobile?.url) return
    navigator.clipboard.writeText(S.mobile.url)
    toast('Ссылка пульта скопирована')
  },
  async stopMobile() {
    S.mobile = await api.mobile('stop')
    closeModal()
    if (S.tlOpen) renderTL()
    toast('Мобильный пульт выключен')
  }
}
;(window as any).ui = ui


/* ======================= БЕЗОПАСНЫЕ КЛИКИ ======================= */
// Защита окна (CSP) запрещает встроенные обработчики onclick. Поэтому кнопки хранят вызов как данные
// (data-click="ui.open('r1')"), а здесь он разбирается и выполняется без eval: только функции из ui.
function parseArgs(src: string, el: HTMLElement): unknown[] {
  let i = 0
  const ws = () => {
    while (i < src.length && /\s/.test(src[i])) i++
  }
  const value = (): unknown => {
    ws()
    const c = src[i]
    if (c === "'") {
      const j = src.indexOf("'", i + 1)
      const v = src.slice(i + 1, j)
      i = j + 1
      return v
    }
    if (c === '"') {
      let j = i + 1
      // обратная косая черта экранирует следующий символ: строка "D:\\" заканчивается на кавычке после неё
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
      const v = JSON.parse(src.slice(i, j + 1))
      i = j + 1
      return v
    }
    if (c === '{') {
      i++
      const o: Record<string, unknown> = {}
      ws()
      while (i < src.length && src[i] !== '}') {
        const m = /^[\w$]+/.exec(src.slice(i))!
        i += m[0].length
        ws()
        i++ // ':'
        o[m[0]] = value()
        ws()
        if (src[i] === ',') i++
        ws()
      }
      i++
      return o
    }
    const m = /^(this|true|false|null|-?\d+(?:\.\d+)?)/.exec(src.slice(i))!
    i += m[0].length
    return m[0] === 'this' ? el : m[0] === 'true' ? true : m[0] === 'false' ? false : m[0] === 'null' ? null : Number(m[0])
  }
  const out: unknown[] = []
  ws()
  while (i < src.length) {
    out.push(value())
    ws()
    if (src[i] === ',') i++
    ws()
  }
  return out
}
function runAction(code: string, el: HTMLElement, ev: Event) {
  if (code === 'stop') return
  if (code.startsWith('self:')) {
    if (ev.target !== el) return
    code = code.slice(5)
  }
  const m = /^ui\.([\w$]+)\(([\s\S]*)\)\s*;?\s*$/.exec(code.trim())
  if (!m || typeof ui[m[1]] !== 'function') return console.warn('Неизвестное действие', code)
  ui[m[1]](...parseArgs(m[2], el))
}
document.addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest('[data-click]') as HTMLElement | null
  if (!el || (el as HTMLButtonElement).disabled) return
  runAction(el.dataset.click!, el, e)
})
// правый клик по чату в боковом меню — то же меню, что у «⋯»
document.addEventListener('contextmenu', (e) => {
  const w = (e.target as HTMLElement).closest('.row-w') as HTMLElement | null
  if (!w) return
  e.preventDefault()
  ui.chatMenu(w.querySelector('.row-more') as HTMLElement, w.dataset.room!)
})
document.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement
  if (el.dataset.input === 'range' && el.nextElementSibling) el.nextElementSibling.textContent = el.value
})

/* ======================= СТАРТ ======================= */
/** События «читает/правит» из хода работы → подсветка узлов графа (каждое событие — один раз) */
const graphSeen = new Set<string>()
function graphTouch(r: Room) {
  if (!graphViewer) return
  const fresh = r.tl.filter((e) => (e.k === 'read' || e.k === 'edit') && !graphSeen.has(e.id))
  for (const e of fresh) graphSeen.add(e.id)
  const root = base(r.cwd)
  // в событии: f — имя файла, d — папка вида «проект/src/main» (или абсолютная, если файл вне проекта)
  const relOf = (f: string, d: string) => (d === root ? f : d.startsWith(root + '/') ? `${d.slice(root.length + 1)}/${f}` : `${d}/${f}`)
  for (const e of fresh) {
    const ag = r.agents[e.a]
    const who = ag ? agentName(ag) : ''
    const kind = e.k as 'read' | 'edit'
    // несколько файлов в одной правке Codex: «изменён: src/a.ts» по строкам в подробностях
    const many = e.det && / и ещё \d+$/.test(e.f) ? e.det.split('\n').map((s) => s.replace(/^[^:]*:\s*/, '').trim()).filter(Boolean) : []
    if (many.length) for (const p of many) graphViewer.touch(p, kind, who)
    else graphViewer.touch(relOf(e.f, e.d), kind, who)
  }
}

/** Волна из символов от поля ввода открытого чата (или от низа окна, если поля не видно) */
function finishWave() {
  const c = document.querySelector<HTMLElement>('#chat:not(.hidden) .composer')?.getBoundingClientRect()
  const x = c && c.width ? c.left + c.width / 2 : innerWidth / 2
  const y = c && c.height ? c.top + c.height / 2 : innerHeight - 80
  fw?.pulse(x, y)
}

async function boot() {
  env = await api.env()
  document.body.classList.toggle('mac', env.platform === 'darwin')
  settings = await api.settings()
  rooms = await api.rooms()
  limits = await api.limits()
  S.cwd = settings.recent[0] || ''
  S.skills = await api.skills()
  bd = new Backdrop($('bgCanvas') as HTMLCanvasElement)
  fw = new FinishWave($('waveCanvas') as HTMLCanvasElement, () => (S.theme === 'cosmos' ? 'cosmos' : S.theme))
  api.onRoom((r: Room) => {
    if (S.view === 'town' && townCtrl) townCtrl.onRoomUpdate(r)
    if (cur && r.id === cur.id) {
      // граф открыт — файлы, которые агенты читают или правят, загораются жёлтым
      if (graphViewer) graphTouch(r)
      // команда закончила все задачи — по фону от поля ввода расходится волна
      if (r.phase === 'done' && cur.phase !== 'done' && S.view === 'chat') finishWave()
      cur = r
      if (!r.dm) {
        if (r.quiet && S.deliver !== 'chat') S.deliver = 'chat'
        else if (!r.quiet && S.deliver === 'chat') S.deliver = 'queue'
      }
      if (S.view === 'chat') renderChat()
    }
  })
  // шаги приглашения друга (репозиторий, отправка на GitHub) — в окне приглашения
  api.onInviteNote((t: string) => { const n = document.getElementById('invNote'); if (n) n.textContent = t + '…' })
  api.onRooms((list: Summary[]) => {
    rooms = list
    renderSide()
    if (S.view === 'friends') renderFriends()
    if (S.view === 'town' && townCtrl) townCtrl.update(rooms)
  })
  api.onLimits((l: Record<string, Limits>) => {
    limits = l
    renderSide()
    if (S.view === 'chat' && cur) renderUsagePill(cur)
    if (S.drawer && S.tab === 'model') renderDrawer(false)
  })
  api.onMobile?.((m: MobileStatus) => {
    S.mobile = m
    if (S.tlOpen && S.ws === 'overview') renderTL()
  })
  setInterval(() => renderSide(), 30_000)
  restorePanes()
  document.body.classList.toggle('side-off', S.sideOff)
  bd.paused = S.bgPaused
  // браузер: адрес, загрузка и действия агентов
  api.onBrowser((e: any) => {
    if (e.kind === 'nav') (BR.url = e.url), (BR.title = e.title)
    if (e.kind === 'loading') BR.loading = e.on
    if (e.kind === 'act' && e.agent) {
      const a = cur?.id === e.room ? cur?.agents[e.agent] : undefined
      BR.act = `${a ? agentName(a) : 'Агент'} ${e.action}`
      BR.actAt = Date.now()
      // агент работает в браузере, а вкладка не открыта — подсвечиваем индикатор на панели чата
      if (!(S.tlOpen && S.ws === 'browser')) S.brPing = true
      if (S.view === 'chat') renderChat()
    }
    if (S.tlOpen && S.ws === 'browser') renderTL()
  })
  api.onTerm((e: any) => {
    const t = TERM.get(e.room) || { out: '', running: true }
    if (e.kind === 'exit') (t.running = false), (t.out += `\n[готово, код ${e.text}]\n`)
    else t.out += e.text
    if (t.out.length > 300_000) t.out = t.out.slice(-250_000)
    TERM.set(e.room, t)
    if (cur?.id === e.room && S.tlOpen && (S.ws === 'term' || S.ws === 'overview')) renderTL()
  })
  document.addEventListener('keydown', (e) => {
    const t = e.target as HTMLInputElement
    if (t.id === 'brUrl' && e.key === 'Enter' && cur) {
      api.browser('open', { url: t.value, room: cur.id })
      t.blur()
    }
    if (t.id === 'termIn') {
      if (e.key === 'Enter' && t.value.trim()) (termRun(t.value.trim()), (t.value = ''))
      if (e.key === 'ArrowUp' && termHist.length) (e.preventDefault(), (termHi = Math.min(termHist.length - 1, termHi + 1)), (t.value = termHist[termHi]))
      if (e.key === 'ArrowDown') (e.preventDefault(), (termHi = Math.max(-1, termHi - 1)), (t.value = termHi >= 0 ? termHist[termHi] : ''))
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'b' || e.key === 'и')) (e.preventDefault(), ui.toggleSide2())
    if ((e.ctrlKey || e.metaKey) && (e.key === 'j' || e.key === 'о') && S.view === 'chat' && cur && !cur.dm) (e.preventDefault(), toggleTL())
  })
  new ResizeObserver(() => syncBrowser()).observe($('tl'))
  addEventListener('resize', () => syncBrowser())
  pending = await api.pending()
  for (const p of pending) S.needsSeen.add(p.msg.id) // старые вопросы не выпрыгивают при запуске: они в боковой панели
  api.onPending((p: Pending[]) => {
    pending = p
    renderNeeds()
    renderSide()
  })
  const input = $('input') as HTMLTextAreaElement
  input.addEventListener('input', () => {
    input.style.height = 'auto'
    input.style.height = input.scrollHeight + 'px'
    S.mSel = 0
    renderMention()
    renderToHint()
  })
  input.addEventListener('click', renderMention)
  input.addEventListener('blur', () => setTimeout(closeMention, 120))
  input.addEventListener('keydown', (e) => {
    const pop = $('mentionPop').classList.contains('on')
    const sq = slashCtx(input)
    const rc = roleCtx(input)
    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      S.mSel += e.key === 'ArrowDown' ? 1 : -1
      const n = sq !== null ? slashList(sq).length : rc ? roleList(rc.q).length : mentionItems(mentionCtx(input)?.q || '').length
      S.mSel = (S.mSel + n) % n
      return renderMention()
    }
    if (pop && (e.key === 'Enter' || e.key === 'Tab')) {
      e.preventDefault()
      if (rc) {
        const r = roleList(rc.q)[S.mSel]
        return r ? ui.pickRole(r[0]) : closeMention()
      }
      if (sq !== null) {
        const c = slashList(sq)[S.mSel]
        return c ? ui.pickSlash(c[0]) : closeMention()
      }
      const it = mentionItems(mentionCtx(input)?.q || '')[S.mSel]
      if (!it) return closeMention()
      return it.kind === 'friend' ? ui.pickFriend(it.nick) : ui.pickMention(it.a.id)
    }
    if (pop && e.key === 'Escape') {
      e.stopPropagation()
      return closeMention()
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      ui.send()
    }
  })
  // строка подсказки не уводит фокус из поля ввода
  $('mentionPop').addEventListener('mousedown', (e) => e.preventDefault())
  // ответы на вопросы: черновик сохраняется, Enter отправляет, Shift+Enter — новая строка
  document.addEventListener('input', (e) => {
    const t = e.target as HTMLTextAreaElement
    if (!t.dataset?.draft) return
    drafts.set(t.dataset.draft, t.value)
    t.style.height = 'auto'
    t.style.height = Math.min(140, t.scrollHeight) + 'px'
  })
  document.addEventListener('keydown', (e) => {
    const t = e.target as HTMLTextAreaElement
    if (!t.dataset?.draft || e.key !== 'Enter' || e.shiftKey) return
    e.preventDefault()
    ui.answer(t.dataset.room!, t.dataset.draft, t.value)
  })
  $('homeInput').addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter' && !(e as KeyboardEvent).shiftKey) {
      e.preventDefault()
      ui.start()
    }
  })
  // вставка скриншотов и картинок через Ctrl+V и перетаскиванием в поле ввода
  const wireImgInput = (el: HTMLElement, forHome: boolean) => {
    el.addEventListener('paste', (e: ClipboardEvent) => {
      const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'))
      if (!files.length) return
      e.preventDefault()
      void addImageFiles(files, forHome)
    })
    const box = el.closest('.composer') as HTMLElement | null
    if (!box) return
    box.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault()
        box.classList.add('drop-on')
      }
    })
    box.addEventListener('dragleave', (e) => {
      if (!box.contains(e.relatedTarget as Node)) box.classList.remove('drop-on')
    })
    box.addEventListener('drop', (e) => {
      box.classList.remove('drop-on')
      const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'))
      if (!files.length) return
      e.preventDefault()
      void addImageFiles(files, forHome)
    })
  }
  wireImgInput(input, false)
  wireImgInput($('homeInput'), true)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (S.graphOpen) return ui.closeGraph()
      if (S.planOpen) {
        S.planOpen = false
        if (cur) renderPlanbar(cur)
        return
      }
      closeDrawer()
      closeModal()
      closePop()
      hideHC(true)
      if ($('themes').classList.contains('on')) ui.closeThemes()
      if (S.tlOpen) toggleTL()
    }
  })
  renderSide()
  renderHome()
  renderNeeds()
  applyTheme()
}
boot()
