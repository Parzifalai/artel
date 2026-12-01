// Интерфейс вкладки «Город»: шапка, фильтры, карточка мастерской (с переименованием), карточка агента, Главный офис и лента событий.
import type { Agent, RawLine, Room } from '../../shared/types'
import { createTown, type Harness, type Status, type TownAgent, type TownInstance, type TownRoom } from './town'
import { mountHQ, type HqController, type HqData } from './hq'

export type TownSummary = Pick<Room, 'id' | 'title' | 'cwd' | 'dm' | 'updated' | 'phase' | 'paused' | 'members' | 'agents' | 'shared' | 'group' | 'archived'> & {
  plan?: { done: number; total: number }
}

export interface TownViewDeps {
  nick: () => string
  agentName: (a: Agent) => string
  modelLabel: (a: Agent) => string
  agentColor: (a: Agent) => string
  onOpenDrawer: (roomId: string, agentId: string) => void
  onOpenRoom: (roomId: string) => void
  onEnsureDM: (roomId: string, agentId: string) => Promise<string | null>
  onListFiles: (roomId: string) => Promise<string[]>
  onOpenFriends: () => void
  onTogglePause: (roomId: string, paused: boolean) => void
  onStopAgent: (roomId: string, agentId: string) => void
  onRenameRoom: (roomId: string, title: string) => Promise<unknown>
  onSendToRoom: (roomId: string, text: string, interrupt?: boolean) => Promise<unknown>
  onLoadRaw: (roomId: string, agentId: string) => Promise<RawLine[]>
  onLoadRoom: (roomId: string) => Promise<Room | null>
  onPerm: (roomId: string, msgId: string, yes: boolean) => Promise<unknown>
  onAnswer: (roomId: string, msgId: string, text: string) => Promise<unknown>
  onLoadHq: () => Promise<HqData>
  onSaveHq: (data: HqData) => Promise<boolean>
  hiddenIds: () => string[]
  onToggleHide: (roomId: string) => void
  onToast: (msg: string) => void
  onNewTask: () => void
  onToggleSide: () => void
}

export interface TownController {
  update(list: TownSummary[]): void
  onRoomUpdate(r: Room): void
  focus(id: string, instant?: boolean): void
  openHQ(tab?: 'board' | 'chat'): void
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

const STATUS_RU: Record<Status, string> = {
  work: 'работает',
  wait: 'ждёт ответа',
  error: 'ошибка',
  stopped: 'остановлен',
  idle: 'свободен'
}

function formatRawSteps(lines: RawLine[]): { k: string; text: string }[] {
  const out: { k: string; text: string }[] = []
  for (let i = lines.length - 1; i >= 0 && out.length < 6; i--) {
    const l = lines[i]
    const t = (l.s || '').replace(/\s+/g, ' ').trim()
    if (!t || l.k === 'sys') continue
    out.push({ k: l.k, text: t.length > 95 ? t.slice(0, 94) + '…' : t })
  }
  return out.reverse()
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
        <div class="town-hid-wrap hidden" id="townHidWrap">
          <button class="town-btn" id="townHidBtn" type="button"></button>
          <div class="town-hid-pop hidden" id="townHidPop"></div>
        </div>
        <button class="town-btn town-hq-btn" id="townHqBtn" type="button">Главный офис</button>
        <div class="town-seg" role="group" aria-label="Какие мастерские показать">
          <button type="button" data-tf="all" class="on">Все</button>
          <button type="button" data-tf="mine">Мои</button>
          <button type="button" data-tf="friend">Друга</button>
        </div>
        <button class="town-btn" id="townFit" type="button">Весь город</button>
      </div>
    </header>
    <aside class="town-card" id="townCard" aria-live="polite"></aside>
    <aside class="town-card town-acard" id="townAgentCard" aria-live="polite"></aside>
    <div class="town-feed" id="townFeed" aria-live="polite"></div>
    <div class="town-empty hidden" id="townEmpty">
      <p>Пока пусто. Начни задачу на главном экране — здесь появится мастерская её команды</p>
      <button class="town-btn pri" id="townNewBtn" type="button">Новая задача</button>
    </div>`

  const stage = root.querySelector<HTMLElement>('#townStage')!
  const countsEl = root.querySelector<HTMLElement>('#townCounts')!
  const waitBtn = root.querySelector<HTMLButtonElement>('#townWaitBtn')!
  const hidWrap = root.querySelector<HTMLElement>('#townHidWrap')!
  const hidBtn = root.querySelector<HTMLButtonElement>('#townHidBtn')!
  const hidPop = root.querySelector<HTMLElement>('#townHidPop')!
  const hqBtn = root.querySelector<HTMLButtonElement>('#townHqBtn')!
  const fitBtn = root.querySelector<HTMLButtonElement>('#townFit')!
  const cardEl = root.querySelector<HTMLElement>('#townCard')!
  const agentCardEl = root.querySelector<HTMLElement>('#townAgentCard')!
  const feedEl = root.querySelector<HTMLElement>('#townFeed')!
  const emptyEl = root.querySelector<HTMLElement>('#townEmpty')!
  const newBtn = root.querySelector<HTMLButtonElement>('#townNewBtn')!
  const sideBtn = root.querySelector<HTMLButtonElement>('.town-side-btn')!
  const filterBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-tf]')]

  let rawSummaries: TownSummary[] = initial
  let allRooms: TownRoom[] = []
  let filter: 'all' | 'mine' | 'friend' = 'all'
  let selectedId: string | null = null
  let editingRename = false
  let selectedAgent: { roomId: string; agentId: string } | null = null
  let agentMode: 'info' | 'dm' = 'info'
  let dmRoomId: string | null = null
  let dmRoom: Room | null = null
  let agentSteps: { k: string; text: string }[] = []
  let agentFullRoom: Room | null = null
  let waitIdx = 0
  const prevState = new Map<string, string>()
  const feedItems: { text: string; at: number }[] = []
  let town: TownInstance | null = null

  const hq: HqController = mountHQ(root, {
    nick: deps.nick,
    loadHq: deps.onLoadHq,
    saveHq: deps.onSaveHq,
    loadRoom: deps.onLoadRoom,
    sendToRoom: deps.onSendToRoom,
    listFiles: deps.onListFiles,
    openFriends: deps.onOpenFriends,
    onToast: deps.onToast
  })

  const mapRooms = (list: TownSummary[]): TownRoom[] => {
    const me = deps.nick()
    const hidden = new Set(deps.hiddenIds())
    return list
      .filter((r) => !r.archived && !r.dm && !hidden.has(r.id))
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
    const hidden = new Set(deps.hiddenIds())
    const hiddenRooms = rawSummaries.filter((r) => !r.archived && !r.dm && hidden.has(r.id))
    hidWrap.classList.toggle('hidden', hiddenRooms.length === 0)
    if (hiddenRooms.length) {
      hidBtn.textContent = `Скрыто: ${hiddenRooms.length}`
      hidPop.innerHTML = hiddenRooms
        .map((r) => `<button type="button" data-unhide="${esc(r.id)}"><span>${esc(r.title)}</span><small>показать</small></button>`)
        .join('')
    } else {
      hidPop.classList.add('hidden')
    }
  }

  function renderCard(id: string | null) {
    if (selectedId !== id) editingRename = false
    selectedId = id
    const r = id ? allRooms.find((x) => x.id === id) : null
    if (!r || selectedAgent) {
      cardEl.classList.remove('on')
      return
    }
    const st = (a: TownAgent) => (a.status === 'wait' ? 'wait' : a.status === 'work' ? 'work' : a.status === 'error' ? 'err' : '')
    const canPause = !r.paused && ['working', 'planning', 'final', 'discuss'].includes(r.phase)
    const planHtml =
      r.plan && r.plan.total
        ? `<div class="town-c-plan"><div class="town-c-bar"><i style="width:${Math.min(100, (r.plan.done / r.plan.total) * 100)}%"></i></div><span>план ${r.plan.done} из ${r.plan.total}</span></div>`
        : ''
    const titleHtml = editingRename
      ? `<form class="town-ren-form" id="townRenForm"><input class="town-ren-in" id="townRenIn" value="${esc(r.title)}" maxlength="80" autocomplete="off"><button type="submit" class="town-btn pri">Ок</button></form>`
      : `<div class="town-c-title"><h2 title="Двойной клик — переименовать">${esc(r.title)}</h2><button type="button" class="town-ren-btn" data-act="rename" title="Переименовать">Переим.</button></div>`
    cardEl.innerHTML = `<div class="town-c-h">${titleHtml}${r.host ? `<span class="town-c-host">мастерская ${esc(r.host)}</span>` : ''}</div>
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
      </div>
      <button type="button" class="town-hide-link" data-act="hide">Скрыть в городе</button>`
    cardEl.classList.add('on')
    if (editingRename) {
      const inp = cardEl.querySelector<HTMLInputElement>('#townRenIn')
      if (inp) (inp.focus(), inp.select())
    }
  }

  async function openAgentCard(roomId: string, agentId: string, mode: 'info' | 'dm' = 'info') {
    const same = selectedAgent?.roomId === roomId && selectedAgent?.agentId === agentId
    selectedAgent = { roomId, agentId }
    selectedId = roomId
    if (!same) {
      agentMode = mode
      dmRoomId = null
      dmRoom = null
      agentSteps = []
    } else if (mode === 'dm') {
      agentMode = 'dm'
    }
    cardEl.classList.remove('on')
    renderAgentCard()
    if (agentMode === 'dm') {
      const id = dmRoomId || (await deps.onEnsureDM(roomId, agentId))
      if (id && selectedAgent?.roomId === roomId && selectedAgent?.agentId === agentId) {
        dmRoomId = id
        dmRoom = await deps.onLoadRoom(id).catch(() => null)
        renderAgentCard()
      }
    }
    const [raw, full] = await Promise.all([deps.onLoadRaw(roomId, agentId).catch(() => []), deps.onLoadRoom(roomId).catch(() => null)])
    if (selectedAgent?.roomId === roomId && selectedAgent?.agentId === agentId) {
      agentSteps = formatRawSteps(raw)
      agentFullRoom = full
      renderAgentCard()
    }
  }

  function closeAgentCard(backToHouse = false) {
    selectedAgent = null
    agentMode = 'info'
    dmRoomId = null
    dmRoom = null
    agentCardEl.classList.remove('on')
    if (backToHouse && selectedId) renderCard(selectedId)
  }

  function renderAgentCard() {
    if (!selectedAgent) {
      agentCardEl.classList.remove('on')
      return
    }
    const { roomId, agentId } = selectedAgent
    const r = allRooms.find((x) => x.id === roomId)
    const rawR = rawSummaries.find((x) => x.id === roomId)
    const a = r?.agents.find((x) => x.id === agentId)
    const rawA = rawR?.agents?.[agentId]
    if (!r || !a) return closeAgentCard(false)

    const ctxUsed = rawA?.ctx || 0
    const ctxMax = rawA?.ctxMax || 200
    const ctxPct = Math.min(100, Math.round((ctxUsed / Math.max(1, ctxMax)) * 100))
    const openPerm = agentFullRoom?.msgs.find((m) => m.t === 'perm' && m.a === agentId && m.permState === 'ask')
    const openAsk = agentFullRoom?.msgs.find((m) => m.t === 'ask' && m.a === agentId && m.askState === 'open')

    const pendingHtml = openPerm
      ? `<div class="town-a-wait">
          <div class="town-a-wt">Просит разрешение</div>
          <div class="town-a-wb">${esc(openPerm.cmd || openPerm.h)}</div>
          <div class="town-a-wact">
            <button type="button" class="town-btn pri" data-aperm="${esc(openPerm.id)}:1">Разрешить</button>
            <button type="button" class="town-btn" data-aperm="${esc(openPerm.id)}:0">Отклонить</button>
          </div>
        </div>`
      : openAsk
        ? `<div class="town-a-wait">
            <div class="town-a-wt">Спрашивает тебя</div>
            <div class="town-a-wb">${esc(openAsk.h)}</div>
            <form class="town-a-askform" data-aask="${esc(openAsk.id)}">
              <input class="town-hq-in grow" name="ans" placeholder="Ответ агенту…" required>
              <button type="submit" class="town-btn pri">Ответить</button>
            </form>
          </div>`
        : ''

    const stepsHtml = agentSteps.length
      ? `<div class="town-a-sec">Последние шаги</div><ul class="town-a-steps">${agentSteps.map((s) => `<li class="${esc(s.k)}">${esc(s.text)}</li>`).join('')}</ul>`
      : ''

    const stCls = a.status === 'wait' ? 'wait' : a.status === 'work' ? 'work' : a.status === 'error' ? 'err' : ''
    const dmMsgs = (dmRoom?.msgs || []).filter((m) => m.t === 'me' || m.t === 'm' || m.t === 'error')
    const dmAg = dmRoom?.agents?.[agentId]
    const dmBusy = dmAg?.status === 'work'
    const dmHtml = `
      <div class="town-dm-list" id="townDmList">
        ${
          dmMsgs.length
            ? dmMsgs
                .slice(-24)
                .map(
                  (m) => `<div class="town-dm-msg ${m.t === 'me' ? 'me' : m.t === 'error' ? 'err' : ''}">
                    <div class="town-dm-b">${esc(m.h)}</div>
                    <time>${esc(m.time || '')}</time>
                  </div>`
                )
                .join('')
            : `<div class="town-dm-empty">Спроси по проекту «${esc(r.title)}» — ответ придёт сюда, основной чат не засорится</div>`
        }
        ${dmBusy ? `<div class="town-dm-msg live"><div class="town-dm-b">${esc(dmAg?.live || dmAg?.doing || 'думает…')}</div></div>` : ''}
      </div>`

    agentCardEl.innerHTML = `
      <div class="town-a-top">
        <button type="button" class="town-a-back" data-aact="back">← ${esc(r.title)}</button>
        <div class="town-seg town-a-seg">
          <button type="button" data-aact="mode-info" class="${agentMode === 'info' ? 'on' : ''}">Статус</button>
          <button type="button" data-aact="mode-dm" class="${agentMode === 'dm' ? 'on' : ''}">Чат</button>
        </div>
        <button type="button" class="town-hq-close sm" data-aact="close" aria-label="Закрыть">×</button>
      </div>
      <div class="town-a-head">
        <div>
          <h2>${esc(a.name)}</h2>
          <div class="town-a-meta">${esc(a.model)}${a.owner ? ` · ${esc(a.owner)}` : ''}</div>
        </div>
        <span class="town-a-st ${stCls}"><i class="town-dot ${stCls}"></i>${STATUS_RU[a.status]}</span>
      </div>
      ${
        agentMode === 'dm'
          ? dmHtml
          : `
      <div class="town-a-doing">${esc(a.doing || 'свободен')}</div>
      ${a.live ? `<div class="town-a-live">${esc(a.live)}</div>` : ''}
      <div class="town-c-plan town-a-ctx">
        <div class="town-c-bar"><i style="width:${ctxPct}%"></i></div>
        <span>контекст ${ctxUsed}/${ctxMax}k</span>
      </div>
      ${pendingHtml}
      ${stepsHtml}`
      }
      <form class="town-a-form" id="townAgentForm">
        <input class="town-hq-in grow" name="text" placeholder="Спросить ${esc(a.name)} по проекту…" required>
        <button type="submit" class="town-btn pri">Сказать</button>
      </form>
      <div class="town-a-acts">
        ${a.status === 'work' ? `<button type="button" class="town-btn town-stop-btn" data-aact="stop">Остановить</button>` : ''}
        <button type="button" class="town-btn" data-aact="dm">${agentMode === 'dm' && dmRoomId ? 'В окне чата' : 'Личный чат'}</button>
        <button type="button" class="town-btn town-a-drawer" data-aact="drawer">Подробно</button>
      </div>`
    agentCardEl.classList.add('on')
    const dmBox = agentCardEl.querySelector<HTMLElement>('#townDmList')
    if (dmBox) dmBox.scrollTop = dmBox.scrollHeight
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
      closeAgentCard(false)
      renderCard(null)
      return
    }
    if (!town) {
      town = createTown(stage, {
        onRoom: (id) => {
          if (id !== selectedAgent?.roomId) closeAgentCard(false)
          renderCard(id)
        },
        onAgent: (rid, aid) => void openAgentCard(rid, aid),
        onOpenRoom: (rid) => deps.onOpenRoom(rid),
        onHQ: () => {
          closeAgentCard(false)
          renderCard(null)
          void hq.open('board')
        }
      })
    }
    town.set(visible())
    if (selectedAgent) renderAgentCard()
    else if (selectedId && !editingRename) renderCard(selectedId)
  }

  const commitRename = async () => {
    if (!editingRename || !selectedId) return
    const inp = cardEl.querySelector<HTMLInputElement>('#townRenIn')
    const val = (inp?.value || '').trim()
    editingRename = false
    const cur = allRooms.find((x) => x.id === selectedId)
    if (val && cur && val !== cur.title) {
      await deps.onRenameRoom(selectedId, val)
      deps.onToast(`Переименовано: ${val}`)
    } else {
      renderCard(selectedId)
    }
  }

  const onCardClick = (e: MouseEvent) => {
    if (!selectedId) return
    const ag = (e.target as HTMLElement).closest<HTMLElement>('[data-ca]')
    if (ag) return void openAgentCard(selectedId, ag.dataset.ca!)
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')
    if (!act) return
    if (act.dataset.act === 'rename') {
      editingRename = true
      renderCard(selectedId)
    } else if (act.dataset.act === 'open') {
      deps.onOpenRoom(selectedId)
    } else if (act.dataset.act === 'hide') {
      const id = selectedId
      renderCard(null)
      deps.onToggleHide(id)
      deps.onToast('Скрыто в городе')
    } else if (act.dataset.act === 'pause') {
      const r = allRooms.find((x) => x.id === selectedId)
      if (r) {
        const isRunning = !r.paused && ['working', 'planning', 'final', 'discuss'].includes(r.phase)
        deps.onTogglePause(r.id, isRunning)
      }
    }
  }

  const onCardDbl = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('.town-c-title h2') && selectedId && !editingRename) {
      editingRename = true
      renderCard(selectedId)
    }
  }

  const onCardSubmit = (e: Event) => {
    if ((e.target as HTMLElement).id === 'townRenForm') {
      e.preventDefault()
      void commitRename()
    }
  }

  const onCardKey = (e: KeyboardEvent) => {
    if (editingRename && e.key === 'Escape') {
      e.stopPropagation()
      editingRename = false
      renderCard(selectedId)
    }
  }

  const onAgentCardClick = async (e: MouseEvent) => {
    if (!selectedAgent) return
    const { roomId, agentId } = selectedAgent
    const perm = (e.target as HTMLElement).closest<HTMLElement>('[data-aperm]')
    if (perm) {
      const [msgId, yes] = perm.dataset.aperm!.split(':')
      await deps.onPerm(roomId, msgId, yes === '1')
      void openAgentCard(roomId, agentId)
      return
    }
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-aact]')
    if (!act) return
    if (act.dataset.aact === 'back') closeAgentCard(true)
    else if (act.dataset.aact === 'close') closeAgentCard(false)
    else if (act.dataset.aact === 'mode-info') {
      agentMode = 'info'
      renderAgentCard()
    } else if (act.dataset.aact === 'mode-dm') {
      void openAgentCard(roomId, agentId, 'dm')
    } else if (act.dataset.aact === 'stop') {
      deps.onStopAgent(roomId, agentId)
      deps.onToast('Остановлен')
    } else if (act.dataset.aact === 'dm') {
      if (agentMode === 'dm' && dmRoomId) deps.onOpenRoom(dmRoomId)
      else void openAgentCard(roomId, agentId, 'dm')
    } else if (act.dataset.aact === 'drawer') {
      deps.onOpenDrawer(roomId, agentId)
    }
  }

  const onAgentCardSubmit = async (e: Event) => {
    if (!selectedAgent) return
    const { roomId, agentId } = selectedAgent
    const form = e.target as HTMLFormElement
    if (form.id === 'townAgentForm') {
      e.preventDefault()
      const inp = form.querySelector<HTMLInputElement>('input[name="text"]')
      const text = (inp?.value || '').trim()
      if (!text) return
      if (inp) inp.value = ''
      // отправляем в отдельный личный чат по проекту прямо в окне Города — основной чат не трогаем
      const id = dmRoomId || (await deps.onEnsureDM(roomId, agentId))
      if (!id) return deps.onToast('Личный чат доступен только со своими агентами')
      dmRoomId = id
      agentMode = 'dm'
      await deps.onSendToRoom(id, text, false)
      dmRoom = await deps.onLoadRoom(id).catch(() => dmRoom)
      renderAgentCard()
    } else if (form.dataset.aask) {
      e.preventDefault()
      const inp = form.querySelector<HTMLInputElement>('input[name="ans"]')
      const ans = (inp?.value || '').trim()
      if (!ans) return
      await deps.onAnswer(roomId, form.dataset.aask, ans)
      void openAgentCard(roomId, agentId)
    }
  }

  const onWaitClick = () => {
    const waiting = visible().filter((r) => r.agents.some((a) => a.status === 'wait'))
    if (!waiting.length) return
    const target = waiting[waitIdx++ % waiting.length]
    town?.focus(target.id, false)
  }

  const onHqClick = () => {
    closeAgentCard(false)
    renderCard(null)
    town?.focusHQ(false)
    void hq.open('board')
  }

  const onFitClick = () => {
    closeAgentCard(false)
    town?.fitAll()
  }
  const onNewClick = () => deps.onNewTask()
  const onSideClick = () => deps.onToggleSide()

  const setFilter = (f: 'all' | 'mine' | 'friend') => {
    filter = f
    filterBtns.forEach((b) => b.classList.toggle('on', b.dataset.tf === f))
    if (selectedId && !visible().some((r) => r.id === selectedId)) {
      closeAgentCard(false)
      renderCard(null)
    }
    syncScene()
  }
  const onFilterClick = (e: MouseEvent) => {
    const b = (e.currentTarget as HTMLButtonElement).dataset.tf as 'all' | 'mine' | 'friend'
    setFilter(b)
  }

  cardEl.addEventListener('click', onCardClick)
  cardEl.addEventListener('dblclick', onCardDbl)
  cardEl.addEventListener('submit', onCardSubmit)
  cardEl.addEventListener('keydown', onCardKey)
  agentCardEl.addEventListener('click', onAgentCardClick)
  agentCardEl.addEventListener('submit', onAgentCardSubmit)
  const onHidBtnClick = () => hidPop.classList.toggle('hidden')
  const onHidPopClick = (e: MouseEvent) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-unhide]')
    if (!b) return
    deps.onToggleHide(b.dataset.unhide!)
    hidPop.classList.add('hidden')
  }
  hidBtn.addEventListener('click', onHidBtnClick)
  hidPop.addEventListener('click', onHidPopClick)
  waitBtn.addEventListener('click', onWaitClick)
  hqBtn.addEventListener('click', onHqClick)
  fitBtn.addEventListener('click', onFitClick)
  newBtn.addEventListener('click', onNewClick)
  sideBtn.addEventListener('click', onSideClick)
  filterBtns.forEach((b) => b.addEventListener('click', onFilterClick))
  const feedTimer = setInterval(renderFeed, 2000)

  allRooms = mapRooms(initial)
  hq.updateRooms(initial)
  trackChanges(allRooms, true)
  renderCounts()
  syncScene()

  return {
    update(list: TownSummary[]) {
      rawSummaries = list
      allRooms = mapRooms(list)
      hq.updateRooms(list)
      trackChanges(allRooms, false)
      renderCounts()
      syncScene()
      if (selectedAgent) {
        const { roomId, agentId } = selectedAgent
        void deps
          .onLoadRaw(roomId, agentId)
          .then((raw) => {
            if (selectedAgent?.roomId === roomId && selectedAgent?.agentId === agentId) {
              agentSteps = formatRawSteps(raw)
              renderAgentCard()
            }
          })
          .catch(() => {})
      }
    },
    onRoomUpdate(r: Room) {
      if (dmRoomId && r.id === dmRoomId && selectedAgent) {
        dmRoom = r
        renderAgentCard()
      }
      if (selectedAgent && r.id === selectedAgent.roomId) {
        agentFullRoom = r
        renderAgentCard()
      }
    },
    focus(id: string, instant = false) {
      closeAgentCard(false)
      town?.focus(id, instant)
    },
    openHQ(tab: 'board' | 'chat' = 'board') {
      closeAgentCard(false)
      renderCard(null)
      town?.focusHQ(true)
      void hq.open(tab)
    },
    setFilter,
    destroy() {
      clearInterval(feedTimer)
      cardEl.removeEventListener('click', onCardClick)
      cardEl.removeEventListener('dblclick', onCardDbl)
      cardEl.removeEventListener('submit', onCardSubmit)
      cardEl.removeEventListener('keydown', onCardKey)
      agentCardEl.removeEventListener('click', onAgentCardClick)
      agentCardEl.removeEventListener('submit', onAgentCardSubmit)
      hidBtn.removeEventListener('click', onHidBtnClick)
      hidPop.removeEventListener('click', onHidPopClick)
      waitBtn.removeEventListener('click', onWaitClick)
      hqBtn.removeEventListener('click', onHqClick)
      fitBtn.removeEventListener('click', onFitClick)
      newBtn.removeEventListener('click', onNewClick)
      sideBtn.removeEventListener('click', onSideClick)
      filterBtns.forEach((b) => b.removeEventListener('click', onFilterClick))
      hq.destroy()
      town?.destroy()
      town = null
      root.innerHTML = ''
    }
  }
}
