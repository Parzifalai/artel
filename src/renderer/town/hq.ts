// «Главный офис» в Городе: доска задач (как в Jira) и переписка с другом.
import type { Room } from '../../shared/types'
import type { TownSummary } from './view'

export interface HqTask {
  id: string
  title: string
  desc: string
  status: 'todo' | 'in_progress' | 'review' | 'done'
  priority: 'low' | 'med' | 'high'
  assignee: string
  roomId?: string
  created: number
}
export interface HqNote {
  id: string
  by: string
  text: string
  time: string
  at: number
}
export interface HqData {
  tasks: HqTask[]
  notes: HqNote[]
}

export interface HqDeps {
  nick: () => string
  loadHq: () => Promise<HqData>
  saveHq: (data: HqData) => Promise<boolean>
  loadRoom: (id: string) => Promise<Room | null>
  sendToRoom: (roomId: string, text: string, interrupt?: boolean) => Promise<unknown>
  openFriends: () => void
  onToast: (msg: string) => void
}

export interface HqController {
  open(tab?: 'board' | 'chat'): Promise<void>
  close(): void
  isOpen(): boolean
  updateRooms(rooms: TownSummary[]): void
  destroy(): void
}

const COLS: [HqTask['status'], string][] = [
  ['todo', 'Бэклог'],
  ['in_progress', 'В работе'],
  ['review', 'На проверке'],
  ['done', 'Готово']
]
const PRIO_LABEL: Record<HqTask['priority'], string> = { low: 'низкий', med: 'средний', high: 'срочный' }
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

export function mountHQ(container: HTMLElement, deps: HqDeps): HqController {
  const modal = document.createElement('div')
  modal.className = 'town-hq-wrap hidden'
  modal.id = 'townHq'
  container.append(modal)

  let openState = false
  let tab: 'board' | 'chat' = 'board'
  let rooms: TownSummary[] = []
  let data: HqData = { tasks: [], notes: [] }
  let loaded = false
  let roomFilter = ''
  let chatTarget = '' // roomId общего чата с другом, или '' для «Заметки штаба»
  let privateOnly = true
  let chatRoom: Room | null = null

  const save = () => void deps.saveHq(data)

  const sharedRooms = () => rooms.filter((r) => !r.archived && !r.dm && r.shared)
  const teamRooms = () => rooms.filter((r) => !r.archived && !r.dm)

  function friendNickFor(r: TownSummary | Room): string {
    if (!r.shared) return ''
    if (r.shared.role === 'guest') return r.shared.host || ''
    const me = deps.nick()
    const peer = (r.shared.peers || []).find((p) => p.nick !== me)
    return peer?.nick || ''
  }

  async function refreshChat() {
    if (!chatTarget) {
      chatRoom = null
      return
    }
    chatRoom = await deps.loadRoom(chatTarget)
  }

  function render() {
    if (!openState) return
    const teams = teamRooms()
    const shared = sharedRooms()
    const assignees = new Set<string>(['Староста', 'Claude Code', 'Codex', 'Antigravity', 'DeepSeek'])
    for (const r of shared) {
      const fn = friendNickFor(r)
      if (fn) assignees.add(fn)
    }

    const boardHtml = () => {
      const filtered = roomFilter ? data.tasks.filter((t) => t.roomId === roomFilter) : data.tasks
      return `
        <form class="town-hq-form" id="hqAddForm">
          <input class="town-hq-in grow" name="title" placeholder="Новая задача (например: доделать мобильное меню)…" required maxlength="140">
          <select class="town-hq-sel" name="priority" title="Приоритет">
            <option value="med">средний</option>
            <option value="high">срочный</option>
            <option value="low">низкий</option>
          </select>
          <select class="town-hq-sel" name="assignee" title="Исполнитель">
            ${[...assignees].map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('')}
          </select>
          <select class="town-hq-sel" name="roomId" title="Мастерская">
            <option value="">без мастерской</option>
            ${teams.map((r) => `<option value="${esc(r.id)}" ${roomFilter === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
          </select>
          <button type="submit" class="town-btn pri">Добавить</button>
        </form>
        <div class="town-hq-subbar">
          <div class="town-hq-filter">
            <span>Мастерская:</span>
            <select class="town-hq-sel sm" id="hqRoomFilter">
              <option value="">все (${data.tasks.length})</option>
              ${teams.map((r) => `<option value="${esc(r.id)}" ${roomFilter === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
            </select>
          </div>
          <span class="town-hq-hint">Задачи сохраняются локально и могут отправляться в любую мастерскую одним кликом</span>
        </div>
        <div class="town-hq-cols">
          ${COLS.map(([colId, colName], ci) => {
            const list = filtered.filter((t) => t.status === colId)
            return `<div class="town-hq-col">
              <div class="town-hq-col-h"><b>${colName}</b><span>${list.length}</span></div>
              <div class="town-hq-col-b">
                ${
                  list.length
                    ? list
                        .map((t) => {
                          const rm = t.roomId ? teams.find((x) => x.id === t.roomId) : null
                          return `<article class="town-hq-task" data-tid="${esc(t.id)}">
                            <div class="town-hq-task-top">
                              <span class="town-hq-prio ${t.priority}">${PRIO_LABEL[t.priority]}</span>
                              <button type="button" class="town-hq-x" data-tdel="${esc(t.id)}" title="Удалить">×</button>
                            </div>
                            <div class="town-hq-task-t">${esc(t.title)}</div>
                            ${t.desc ? `<div class="town-hq-task-d">${esc(t.desc)}</div>` : ''}
                            <div class="town-hq-task-meta">
                              <span>${esc(t.assignee)}</span>
                              ${rm ? `<span>· ${esc(rm.title)}</span>` : ''}
                            </div>
                            <div class="town-hq-task-acts">
                              ${ci > 0 ? `<button type="button" class="town-hq-mini" data-tmove="${esc(t.id)}:${COLS[ci - 1][0]}" title="Переместить левее">←</button>` : ''}
                              ${ci < COLS.length - 1 ? `<button type="button" class="town-hq-mini" data-tmove="${esc(t.id)}:${COLS[ci + 1][0]}" title="Переместить правее">→</button>` : ''}
                              ${rm && colId !== 'done' ? `<button type="button" class="town-hq-mini acc" data-tsend="${esc(t.id)}" title="Отправить задачу в чат мастерской">В работу</button>` : ''}
                            </div>
                          </article>`
                        })
                        .join('')
                    : '<div class="town-hq-empty">Пусто</div>'
                }
              </div>
            </div>`
          }).join('')}
        </div>`
    }

    const chatHtml = () => {
      const activeShared = chatTarget ? shared.find((r) => r.id === chatTarget) : null
      const fNick = activeShared ? friendNickFor(activeShared) : ''
      const msgsHtml = activeShared
        ? (chatRoom?.msgs || [])
            .filter((m) => m.t === 'me' || m.t === 'm')
            .slice(-30)
            .map((m) => {
              const isMine = m.t === 'me' && (!m.by || m.by === deps.nick())
              const who = m.t === 'me' ? m.by || deps.nick() : chatRoom?.agents[m.a || '']?.h || 'Агент'
              return `<div class="town-hq-msg ${isMine ? 'mine' : ''}">
                <div class="town-hq-msg-h"><b>${esc(who)}</b><time>${esc(m.time || '')}</time></div>
                <div class="town-hq-msg-b">${esc(m.h)}</div>
              </div>`
            })
            .join('') || '<div class="town-hq-empty">Пока нет сообщений</div>'
        : data.notes
            .slice(-40)
            .map(
              (n) => `<div class="town-hq-msg mine">
                <div class="town-hq-msg-h"><b>${esc(n.by)}</b><time>${esc(n.time)}</time></div>
                <div class="town-hq-msg-b">${esc(n.text)}</div>
              </div>`
            )
            .join('') || '<div class="town-hq-empty">Здесь можно оставлять заметки штаба или выбрать общий чат с другом выше</div>'

      return `
        <div class="town-hq-chat-top">
          <div class="town-hq-chans">
            ${shared
              .map(
                (r) =>
                  `<button type="button" class="town-hq-chan ${chatTarget === r.id ? 'on' : ''}" data-hchan="${esc(r.id)}">${esc(friendNickFor(r) || r.title)} <span>${esc(r.title)}</span></button>`
              )
              .join('')}
            <button type="button" class="town-hq-chan ${!chatTarget ? 'on' : ''}" data-hchan="">Заметки штаба</button>
          </div>
          <button type="button" class="town-btn" data-hact="friends">Пригласить друга</button>
        </div>
        <div class="town-hq-msgs" id="hqMsgs">${msgsHtml}</div>
        <form class="town-hq-cform" id="hqChatForm">
          ${
            activeShared && fNick
              ? `<label class="town-hq-priv"><input type="checkbox" id="hqPriv" ${privateOnly ? 'checked' : ''}><span>лично @${esc(fNick)} (без агентов)</span></label>`
              : ''
          }
          <div class="town-hq-crow">
            <input class="town-hq-in grow" name="text" placeholder="${activeShared ? (fNick && privateOnly ? `Написать @${esc(fNick)}…` : `Написать в «${esc(activeShared.title)}»…`) : 'Заметка в штаб…'}" required>
            <button type="submit" class="town-btn pri">Отправить</button>
          </div>
        </form>`
    }

    modal.innerHTML = `<div class="town-hq-panel" role="dialog" aria-modal="true" aria-label="Главный офис">
      <header class="town-hq-head">
        <div>
          <h2>Главный офис</h2>
          <span class="town-hq-sub">доска задач и связь с командой</span>
        </div>
        <div class="town-seg">
          <button type="button" data-htab="board" class="${tab === 'board' ? 'on' : ''}">Задачи (${data.tasks.length})</button>
          <button type="button" data-htab="chat" class="${tab === 'chat' ? 'on' : ''}">Переписка${shared.length ? ` (${shared.length})` : ''}</button>
        </div>
        <button type="button" class="town-hq-close" data-hact="close" aria-label="Закрыть">×</button>
      </header>
      <div class="town-hq-body">${tab === 'board' ? boardHtml() : chatHtml()}</div>
    </div>`

    const msgBox = modal.querySelector<HTMLElement>('#hqMsgs')
    if (msgBox) msgBox.scrollTop = msgBox.scrollHeight
  }

  const onClick = async (e: MouseEvent) => {
    if (e.target === modal) return close()
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-htab],[data-hact],[data-hchan],[data-tdel],[data-tmove],[data-tsend]')
    if (!el) return
    if (el.dataset.hact === 'close') return close()
    if (el.dataset.hact === 'friends') {
      close()
      deps.openFriends()
      return
    }
    if (el.dataset.htab) {
      tab = el.dataset.htab as 'board' | 'chat'
      if (tab === 'chat') {
        if (!chatTarget && sharedRooms().length) chatTarget = sharedRooms()[0].id
        await refreshChat()
      }
      return render()
    }
    if (el.dataset.hchan !== undefined) {
      chatTarget = el.dataset.hchan
      await refreshChat()
      return render()
    }
    if (el.dataset.tdel) {
      data.tasks = data.tasks.filter((t) => t.id !== el.dataset.tdel)
      save()
      return render()
    }
    if (el.dataset.tmove) {
      const [id, st] = el.dataset.tmove.split(':')
      const t = data.tasks.find((x) => x.id === id)
      if (t) {
        t.status = st as HqTask['status']
        save()
        render()
      }
      return
    }
    if (el.dataset.tsend) {
      const t = data.tasks.find((x) => x.id === el.dataset.tsend)
      if (!t || !t.roomId) return
      const mention =
        t.assignee === 'Claude Code'
          ? '@claude '
          : t.assignee === 'Codex'
            ? '@codex '
            : t.assignee === 'Antigravity'
              ? '@ag '
              : t.assignee === 'DeepSeek'
                ? '@ds '
                : ''
      await deps.sendToRoom(t.roomId, `${mention}Задача из Главного офиса: ${t.title}${t.desc ? '\n' + t.desc : ''}`, false)
      t.status = 'in_progress'
      save()
      deps.onToast(`Задача отправлена в мастерскую`)
      render()
    }
  }

  const onChange = (e: Event) => {
    const t = e.target as HTMLElement
    if (t.id === 'hqRoomFilter') {
      roomFilter = (t as HTMLSelectElement).value
      render()
    } else if (t.id === 'hqPriv') {
      privateOnly = (t as HTMLInputElement).checked
      render()
    }
  }

  const onSubmit = async (e: Event) => {
    const form = e.target as HTMLFormElement
    if (form.id === 'hqAddForm') {
      e.preventDefault()
      const fd = new FormData(form)
      const title = String(fd.get('title') || '').trim()
      if (!title) return
      data.tasks.unshift({
        id: 'hq_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        title,
        desc: '',
        status: 'todo',
        priority: (fd.get('priority') as HqTask['priority']) || 'med',
        assignee: String(fd.get('assignee') || 'Староста'),
        roomId: String(fd.get('roomId') || '') || undefined,
        created: Date.now()
      })
      save()
      render()
    } else if (form.id === 'hqChatForm') {
      e.preventDefault()
      const fd = new FormData(form)
      const raw = String(fd.get('text') || '').trim()
      if (!raw) return
      if (chatTarget) {
        const activeShared = sharedRooms().find((r) => r.id === chatTarget)
        const fNick = activeShared ? friendNickFor(activeShared) : ''
        const text = privateOnly && fNick && !raw.startsWith('@') ? `@${fNick} ${raw}` : raw
        await deps.sendToRoom(chatTarget, text, false)
        await refreshChat()
      } else {
        const now = new Date()
        data.notes.push({
          id: 'n_' + Date.now().toString(36),
          by: deps.nick(),
          text: raw,
          time: now.toTimeString().slice(0, 5),
          at: Date.now()
        })
        save()
      }
      render()
    }
  }

  const onKey = (e: KeyboardEvent) => {
    if (openState && e.key === 'Escape') {
      e.stopPropagation()
      close()
    }
  }

  modal.addEventListener('click', onClick)
  modal.addEventListener('change', onChange)
  modal.addEventListener('submit', onSubmit)
  addEventListener('keydown', onKey, true)

  async function open(nextTab: 'board' | 'chat' = 'board') {
    tab = nextTab
    openState = true
    modal.classList.remove('hidden')
    if (!loaded) {
      const d = await deps.loadHq()
      if (d && Array.isArray(d.tasks)) data = { tasks: d.tasks, notes: Array.isArray(d.notes) ? d.notes : [] }
      loaded = true
    }
    if (tab === 'chat') {
      if (!chatTarget && sharedRooms().length) chatTarget = sharedRooms()[0].id
      await refreshChat()
    }
    render()
  }

  function close() {
    openState = false
    modal.classList.add('hidden')
  }

  return {
    open,
    close,
    isOpen: () => openState,
    updateRooms(next: TownSummary[]) {
      rooms = next
      if (openState && tab === 'chat' && chatTarget) void refreshChat().then(() => render())
      else if (openState) render()
    },
    destroy() {
      modal.removeEventListener('click', onClick)
      modal.removeEventListener('change', onChange)
      modal.removeEventListener('submit', onSubmit)
      removeEventListener('keydown', onKey, true)
      modal.remove()
    }
  }
}
