// Интерфейс вкладки «Город»: шапка, фильтры, карточка мастерской, лента событий и связка с 3D-сценой.
import type { Agent, Room } from '../../shared/types'
import { createTown, type Harness, type Status, type TownAgent, type TownInstance, type TownRoom } from './town'

export type TownSummary = Pick<Room, 'id' | 'title' | 'cwd' | 'dm' | 'updated' | 'phase' | 'paused' | 'members' | 'agents' | 'shared' | 'group' | 'archived'> & {
  plan?: { done: number; total: number }
}

export interface TownViewDeps {
  nick: () => string
  agentName: (a: Agent) => string
  modelLabel: (a: Agent) => string
  agentColor: (a: Agent) => string
  onAgent: (roomId: string, agentId: string) => void
  onOpenRoom: (roomId: string) => void
  onTogglePause: (roomId: string, paused: boolean) => void
  onNewTask: () => void
  onToggleSide: () => void
}

export interface TownController {
  update(list: TownSummary[]): void
  focus(id: string, instant?: boolean): void
  setFilter(f: 'all' | 'mine' | 'friend'): void
  destroy(): void
}

// спокойная тёмная палитра для вывесок чатов (без неона)
const SIGN_PALETTE = ['#3f6fb0', '#8a4f6e', '#3d7a62', '#6b6a3a', '#5a5f8a', '#8a6a3a', '#4c6d7a', '#7a5a4e']
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

function roomColor(id: string): string {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return SIGN_PALETTE[Math.abs(h) % SIGN_PALETTE.length]
}

function normHarness(h: string): Harness {
  return h === 'codex' || h === 'ag' || h === 'ds' ? h : 'claude'
}
function normStatus(s: string): Status {
  return s === 'work' || s === 'wait' || s === 'stopped' || s === 'error' ? s : 'idle'
}

export function mountTownView(root: HTMLElement, initial: TownSummary[], deps: TownViewDeps): TownController {
  root.innerHTML = `
    <div class="town-stage" id="townStage" aria-label="Город артели: мастерские команд агентов"></div>
    <header class="town-top drag">
      <button class="icbtn nodrag town-side-btn" type="button" title="Боковая панель (Ctrl+B)" aria-label="Боковая панель"><svg class="ico"><use href="#i-side"/></svg></button>
      <h1>Город</h1>
      <div class="town-counts" id="townCounts"></div>
      <div class="town-tools nodrag">
        <button class="town-btn town-wait-btn hidden" id="townWaitBtn" type="button">Ждут меня</button>
        <div class="town-seg" role="group" aria-label="Какие мастерские показать">
          <button type="button" data-tf="all" class="on">Все</button>
          <button type="button" data-tf="mine">Мои</button>
          <button type="button" data-tf="friend">Друга</button>
        </div>
        <button class="town-btn" id="townFit" type="button">Весь город</button>
      </div>
    </header>
    <aside class="town-card" id="townCard" aria-live="polite"></aside>
    <div class="town-feed" id="townFeed" aria-live="polite"></div>
    <div class="town-empty hidden" id="townEmpty">
      <p>Пока пусто. Начни задачу на главном экране — здесь появится мастерская её команды</p>
      <button class="town-btn pri" id="townNewBtn" type="button">Новая задача</button>
    </div>`

  const stage = root.querySelector<HTMLElement>('#townStage')!
  const countsEl = root.querySelector<HTMLElement>('#townCounts')!
  const waitBtn = root.querySelector<HTMLButtonElement>('#townWaitBtn')!
  const fitBtn = root.querySelector<HTMLButtonElement>('#townFit')!
  const cardEl = root.querySelector<HTMLElement>('#townCard')!
  const feedEl = root.querySelector<HTMLElement>('#townFeed')!
  const emptyEl = root.querySelector<HTMLElement>('#townEmpty')!
  const newBtn = root.querySelector<HTMLButtonElement>('#townNewBtn')!
  const sideBtn = root.querySelector<HTMLButtonElement>('.town-side-btn')!
  const filterBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-tf]')]

  let allRooms: TownRoom[] = []
  let filter: 'all' | 'mine' | 'friend' = 'all'
  let selectedId: string | null = null
  let waitIdx = 0
  const prevState = new Map<string, string>()
  const feedItems: { text: string; at: number }[] = []
  let town: TownInstance | null = null

  const mapRooms = (list: TownSummary[]): TownRoom[] => {
    const me = deps.nick()
    return list
      .filter((r) => !r.archived && !r.dm)
      .map((r) => {
        const host = r.shared?.role === 'guest' ? r.shared.host : undefined
        const agents: TownAgent[] = (r.members || [])
          .map((id) => r.agents?.[id])
          .filter((a): a is Agent => !!a)
          .map((a) => ({
            id: a.id,
            h: normHarness(a.h),
            name: deps.agentName(a),
            model: deps.modelLabel(a),
            status: normStatus(a.status),
            doing: a.doing || 'свободен',
            live: a.live || undefined,
            lead: !!a.lead,
            watch: !!a.watch,
            owner: a.owner,
            isFriend: !host && !!a.owner && a.owner !== me,
            color: deps.agentColor(a)
          }))
        return {
          id: r.id,
          title: r.title,
          phase: r.phase,
          paused: !!r.paused,
          updated: r.updated,
          host,
          plan: r.plan,
          color: roomColor(r.id),
          agents
        }
      })
  }

  const visible = () => allRooms.filter((r) => (filter === 'all' ? true : filter === 'mine' ? !r.host : !!r.host))

  function renderCounts() {
    const ags = allRooms.flatMap((r) => r.agents)
    const w = ags.filter((a) => a.status === 'work').length
    const q = ags.filter((a) => a.status === 'wait').length
    const f = ags.filter((a) => a.status === 'idle').length
    countsEl.innerHTML = `<span><i class="town-dot work"></i>${w} работают</span>${q ? `<span><i class="town-dot wait"></i>${q} ждёт тебя</span>` : ''}<span><i class="town-dot"></i>${f} свободны</span>`
    waitBtn.classList.toggle('hidden', q === 0)
    if (q > 0) waitBtn.textContent = q > 1 ? `Ждут меня (${q})` : 'Ждут меня'
  }

  function renderCard(id: string | null) {
    selectedId = id
    const r = id ? allRooms.find((x) => x.id === id) : null
    if (!r) {
      cardEl.classList.remove('on')
      return
    }
    const st = (a: TownAgent) => (a.status === 'wait' ? 'wait' : a.status === 'work' ? 'work' : a.status === 'error' ? 'err' : '')
    const canPause = !r.paused && ['working', 'planning', 'final', 'discuss'].includes(r.phase)
    const planHtml =
      r.plan && r.plan.total
        ? `<div class="town-c-plan"><div class="town-c-bar"><i style="width:${Math.min(100, (r.plan.done / r.plan.total) * 100)}%"></i></div><span>план ${r.plan.done} из ${r.plan.total}</span></div>`
        : ''
    cardEl.innerHTML = `<div class="town-c-h"><h2>${esc(r.title)}</h2>${r.host ? `<span class="town-c-host">мастерская ${esc(r.host)}</span>` : ''}</div>
      ${planHtml}
      <ul class="town-c-list">${r.agents
        .map(
          (a) =>
            `<li><button type="button" class="town-c-ag" data-ca="${esc(a.id)}"><i class="town-dot ${st(a)}"></i><b>${esc(a.name)}</b><span>${esc(a.doing || 'свободен')}</span></button></li>`
        )
        .join('')}</ul>
      <div class="town-c-act">
        <button type="button" class="town-btn pri" data-act="open">Открыть чат</button>
        <button type="button" class="town-btn" data-act="pause">${canPause ? 'Пауза' : 'Продолжить'}</button>
      </div>`
    cardEl.classList.add('on')
  }

  function renderFeed() {
    const now = Date.now()
    for (let i = feedItems.length - 1; i >= 0; i--) {
      if (now - feedItems[i].at > 15_000) feedItems.splice(i, 1)
    }
    feedEl.innerHTML = feedItems.map((it) => `<div>${esc(it.text)}</div>`).join('')
  }

  function pushFeed(text: string) {
    feedItems.unshift({ text, at: Date.now() })
    if (feedItems.length > 4) feedItems.length = 4
    renderFeed()
  }

  function trackChanges(next: TownRoom[], initialLoad: boolean) {
    for (const r of next) {
      for (const a of r.agents) {
        const key = r.id + ':' + a.id
        const sig = `${a.status}|${a.doing}`
        const old = prevState.get(key)
        prevState.set(key, sig)
        if (!initialLoad && old && old !== sig) {
          const phrase = a.status === 'wait' ? 'ждёт тебя' : a.status === 'error' ? 'сообщил об ошибке' : a.status === 'idle' ? 'освободился' : a.doing || 'работает'
          pushFeed(`${a.name}: ${phrase} · ${r.title}`)
        }
      }
    }
  }

  function syncScene() {
    const isEmpty = allRooms.length === 0
    emptyEl.classList.toggle('hidden', !isEmpty)
    stage.classList.toggle('hidden', isEmpty)
    if (isEmpty) {
      if (town) {
        town.destroy()
        town = null
      }
      renderCard(null)
      return
    }
    if (!town) {
      town = createTown(stage, {
        onRoom: (id) => renderCard(id),
        onAgent: (rid, aid) => deps.onAgent(rid, aid),
        onOpenRoom: (rid) => deps.onOpenRoom(rid)
      })
    }
    town.set(visible())
    if (selectedId) renderCard(selectedId)
  }

  const onCardClick = (e: MouseEvent) => {
    if (!selectedId) return
    const ag = (e.target as HTMLElement).closest<HTMLElement>('[data-ca]')
    if (ag) return deps.onAgent(selectedId, ag.dataset.ca!)
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')
    if (!act) return
    if (act.dataset.act === 'open') deps.onOpenRoom(selectedId)
    else if (act.dataset.act === 'pause') {
      const r = allRooms.find((x) => x.id === selectedId)
      if (r) {
        const isRunning = !r.paused && ['working', 'planning', 'final', 'discuss'].includes(r.phase)
        deps.onTogglePause(r.id, isRunning)
      }
    }
  }

  const onWaitClick = () => {
    const waiting = visible().filter((r) => r.agents.some((a) => a.status === 'wait'))
    if (!waiting.length) return
    const target = waiting[waitIdx++ % waiting.length]
    town?.focus(target.id, false)
  }

  const onFitClick = () => town?.fitAll()
  const onNewClick = () => deps.onNewTask()
  const onSideClick = () => deps.onToggleSide()

  const setFilter = (f: 'all' | 'mine' | 'friend') => {
    filter = f
    filterBtns.forEach((b) => b.classList.toggle('on', b.dataset.tf === f))
    if (selectedId && !visible().some((r) => r.id === selectedId)) renderCard(null)
    syncScene()
  }
  const onFilterClick = (e: MouseEvent) => {
    const b = (e.currentTarget as HTMLButtonElement).dataset.tf as 'all' | 'mine' | 'friend'
    setFilter(b)
  }

  cardEl.addEventListener('click', onCardClick)
  waitBtn.addEventListener('click', onWaitClick)
  fitBtn.addEventListener('click', onFitClick)
  newBtn.addEventListener('click', onNewClick)
  sideBtn.addEventListener('click', onSideClick)
  filterBtns.forEach((b) => b.addEventListener('click', onFilterClick))
  const feedTimer = setInterval(renderFeed, 2000)

  allRooms = mapRooms(initial)
  trackChanges(allRooms, true)
  renderCounts()
  syncScene()

  return {
    update(list: TownSummary[]) {
      allRooms = mapRooms(list)
      trackChanges(allRooms, false)
      renderCounts()
      syncScene()
    },
    focus(id: string, instant = false) {
      town?.focus(id, instant)
    },
    setFilter,
    destroy() {
      clearInterval(feedTimer)
      cardEl.removeEventListener('click', onCardClick)
      waitBtn.removeEventListener('click', onWaitClick)
      fitBtn.removeEventListener('click', onFitClick)
      newBtn.removeEventListener('click', onNewClick)
      sideBtn.removeEventListener('click', onSideClick)
      filterBtns.forEach((b) => b.removeEventListener('click', onFilterClick))
      town?.destroy()
      town = null
      root.innerHTML = ''
    }
  }
}
