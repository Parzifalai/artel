// «Главный офис» в Городе:
// 1. «Задачи» — доска задач для друга (как в Jira: 4 колонки, фото/файлы/чек-листы/ссылки/ответы, не попадает в чаты агентов).
// 2. «Чат с другом» — переписка с другом напрямую (по умолчанию @ник, без агентов).
import type { Room } from '../../shared/types'
import type { TownSummary } from './view'

export interface HqTask {
  id: string
  title: string
  desc?: string
  status: 'todo' | 'in_progress' | 'review' | 'done'
  priority: 'low' | 'med' | 'high'
  by?: string
  roomId?: string
  roomTitle?: string
  images?: string[]
  files?: string[]
  links?: string[]
  checks?: { text: string; done: boolean }[]
  snapshot?: string
  replies?: { by: string; text: string; time: string }[]
  time?: string
  created: number
}
export interface HqData {
  tasks: HqTask[]
  notes?: unknown[]
}

export interface HqDeps {
  nick: () => string
  loadHq: () => Promise<HqData>
  saveHq: (data: HqData) => Promise<boolean>
  loadRoom: (id: string) => Promise<Room | null>
  sendToRoom: (roomId: string, text: string, interrupt?: boolean) => Promise<unknown>
  listFiles: (roomId: string) => Promise<string[]>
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

function shrinkImage(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onerror = () => reject(new Error('read'))
    fr.onload = () => {
      const img = new Image()
      img.onerror = () => resolve(String(fr.result || ''))
      img.onload = () => {
        const max = 1280
        const scale = Math.min(1, max / Math.max(img.width || 1, img.height || 1))
        const c = document.createElement('canvas')
        c.width = Math.max(1, Math.round(img.width * scale))
        c.height = Math.max(1, Math.round(img.height * scale))
        c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height)
        resolve(c.toDataURL('image/jpeg', 0.82))
      }
      img.src = String(fr.result || '')
    }
    fr.readAsDataURL(file)
  })
}

export function mountHQ(container: HTMLElement, deps: HqDeps): HqController {
  const modal = document.createElement('div')
  modal.className = 'town-hq-wrap hidden'
  modal.id = 'townHq'
  container.append(modal)

  let openState = false
  let tab: 'board' | 'chat' = 'board'
  let rooms: TownSummary[] = []
  let data: HqData = { tasks: [] }
  let loaded = false

  // состояние доски задач (только для друга, не попадает к агентам)
  let roomFilter = ''
  let draftTitle = ''
  let draftDesc = ''
  let draftPrio: HqTask['priority'] = 'med'
  let draftRoomId = ''
  let draftImgs: string[] = []
  let draftFiles: string[] = []
  let draftLinks: string[] = []
  let draftChecksRaw = ''
  let draftSnapshot = ''
  let showExtra = false
  let showChecksBox = false
  let showLinkBox = false
  let filePickerList: string[] | null = null
  let lightboxImg: string | null = null
  let openTaskId: string | null = null

  // состояние чата с другом
  let chatTarget = ''
  let chatRoom: Room | null = null

  const save = () => void deps.saveHq(data)
  const teamRooms = () => rooms.filter((r) => !r.archived && !r.dm)
  const sharedRooms = () => rooms.filter((r) => !r.archived && !r.dm && r.shared)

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

    const boardHtml = () => {
      const filtered = roomFilter ? data.tasks.filter((t) => t.roomId === roomFilter) : data.tasks
      const draftAttachHtml =
        draftImgs.length || draftFiles.length || draftLinks.length || draftSnapshot
          ? `<div class="town-fn-att">
              ${draftImgs.map((src, idx) => `<span class="town-fn-thumb"><img src="${src}" alt=""><button type="button" data-rmimg="${idx}" title="Убрать">×</button></span>`).join('')}
              ${draftFiles.map((f, idx) => `<span class="town-fn-chip">${esc(f)}<button type="button" data-rmfile="${idx}">×</button></span>`).join('')}
              ${draftLinks.map((u, idx) => `<span class="town-fn-chip link">${esc(u.replace(/^https?:\/\//, '').slice(0, 36))}<button type="button" data-rmlink="${idx}">×</button></span>`).join('')}
              ${draftSnapshot ? `<span class="town-fn-chip snap">${esc(draftSnapshot)}<button type="button" data-rmsnap="1">×</button></span>` : ''}
            </div>`
          : ''

      const filePickerHtml = filePickerList
        ? `<div class="town-fn-fpick">
            <div class="town-fn-fph"><span>Выбрать файл проекта</span><button type="button" class="town-hq-x" data-fnact="closeFiles">×</button></div>
            <div class="town-fn-fpl">${
              filePickerList.length
                ? filePickerList.slice(0, 40).map((f) => `<button type="button" data-addfile="${esc(f)}">${esc(f)}</button>`).join('')
                : '<div class="town-hq-empty">Файлы не найдены</div>'
            }</div>
          </div>`
        : ''

      return `
        <form class="town-fn-compose" id="hqAddForm">
          <div class="town-hq-form">
            <input class="town-hq-in grow" id="hqTitleIn" name="title" value="${esc(draftTitle)}" placeholder="Задача для друга (Ctrl+V — прикрепить фото)…" required maxlength="140">
            <select class="town-hq-sel" id="hqPrioSel" name="priority" title="Приоритет">
              <option value="med" ${draftPrio === 'med' ? 'selected' : ''}>средний</option>
              <option value="high" ${draftPrio === 'high' ? 'selected' : ''}>срочный</option>
              <option value="low" ${draftPrio === 'low' ? 'selected' : ''}>низкий</option>
            </select>
            <select class="town-hq-sel" id="hqRoomSel" name="roomId" title="Проект">
              <option value="">без проекта</option>
              ${teams.map((r) => `<option value="${esc(r.id)}" ${(draftRoomId || roomFilter) === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
            </select>
            <button type="submit" class="town-btn pri">Добавить</button>
          </div>
          ${showExtra ? `<textarea class="town-fn-ta sm" id="hqDescIn" rows="2" placeholder="Подробности…">${esc(draftDesc)}</textarea>` : ''}
          ${draftAttachHtml}
          ${showChecksBox ? `<textarea class="town-fn-ta sm" id="hqChecksIn" rows="2" placeholder="Чек-лист (каждый пункт с новой строки)…">${esc(draftChecksRaw)}</textarea>` : ''}
          ${showLinkBox ? `<div class="town-fn-lrow"><input class="town-hq-in grow" id="hqLinkIn" placeholder="https://…"><button type="button" class="town-btn" data-fnact="addLink">Прикрепить</button></div>` : ''}
          ${filePickerHtml}
          <div class="town-fn-bar">
            <input type="file" id="hqFileIn" accept="image/*" multiple class="hidden">
            <button type="button" class="town-hq-mini ${showExtra ? 'acc' : ''}" data-fnact="desc">+ Описание</button>
            <button type="button" class="town-hq-mini" data-fnact="photo">+ Фото</button>
            <button type="button" class="town-hq-mini" data-fnact="files" ${!teams.length ? 'disabled' : ''}>+ Файл</button>
            <button type="button" class="town-hq-mini ${showChecksBox ? 'acc' : ''}" data-fnact="checks">+ Чек-лист</button>
            <button type="button" class="town-hq-mini ${showLinkBox ? 'acc' : ''}" data-fnact="link">+ Ссылка</button>
            <button type="button" class="town-hq-mini" data-fnact="snap">+ Срез проекта</button>
            <div class="town-hq-filter town-fn-psel">
              <span>Проект:</span>
              <select class="town-hq-sel sm" id="hqRoomFilter">
                <option value="">все (${data.tasks.length})</option>
                ${teams.map((r) => `<option value="${esc(r.id)}" ${roomFilter === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
              </select>
            </div>
          </div>
        </form>

        <div class="town-hq-cols">
          ${COLS.map(([colId, colName], ci) => {
            const list = filtered.filter((t) => t.status === colId)
            return `<div class="town-hq-col">
              <div class="town-hq-col-h"><b>${colName}</b><span>${list.length}</span></div>
              <div class="town-hq-col-b">
                ${list
                  .map((t) => {
                    const rm = t.roomId ? teams.find((x) => x.id === t.roomId) : null
                    const pTitle = rm?.title || t.roomTitle || ''
                    const expanded = openTaskId === t.id
                    const doneChk = (t.checks || []).filter((c) => c.done).length
                    const hasExtra = !!(t.desc || t.images?.length || t.files?.length || t.links?.length || t.checks?.length || t.snapshot || t.replies?.length)
                    return `<article class="town-hq-task" data-tid="${esc(t.id)}">
                      <div class="town-hq-task-top">
                        <span class="town-hq-prio ${t.priority}">${PRIO_LABEL[t.priority]}</span>
                        <button type="button" class="town-hq-x" data-tdel="${esc(t.id)}" title="Удалить">×</button>
                      </div>
                      <div class="town-hq-task-t" data-topen="${esc(t.id)}">${esc(t.title)}</div>
                      ${t.desc ? `<div class="town-hq-task-d">${esc(t.desc)}</div>` : ''}
                      ${t.snapshot ? `<div class="town-fn-snap">${esc(t.snapshot)}</div>` : ''}
                      <div class="town-hq-task-meta">
                        ${t.by ? `<span>${esc(t.by)}</span>` : ''}
                        ${pTitle ? `<span>· ${esc(pTitle)}</span>` : ''}
                        ${t.checks?.length ? `<span>· ${doneChk}/${t.checks.length}</span>` : ''}
                        ${t.images?.length ? `<span>· фото ${t.images.length}</span>` : ''}
                      </div>
                      ${
                        t.checks?.length
                          ? `<ul class="town-fn-checks">${t.checks
                              .map(
                                (c, cIdx) =>
                                  `<li class="${c.done ? 'done' : ''}"><label><input type="checkbox" data-tchk="${esc(t.id)}:${cIdx}" ${c.done ? 'checked' : ''}><span>${esc(c.text)}</span></label></li>`
                              )
                              .join('')}</ul>`
                          : ''
                      }
                      ${
                        t.files?.length || t.links?.length
                          ? `<div class="town-fn-chips">
                              ${(t.files || []).map((f) => `<span class="town-fn-chip">${esc(f)}</span>`).join('')}
                              ${(t.links || []).map((u) => `<a class="town-fn-chip link" href="${esc(u)}" target="_blank" rel="noreferrer">${esc(u.replace(/^https?:\/\//, '').slice(0, 32))}</a>`).join('')}
                            </div>`
                          : ''
                      }
                      ${
                        t.images?.length
                          ? `<div class="town-fn-gal">${t.images
                              .map((src) => `<button type="button" class="town-fn-imgbtn sm" data-lb="${esc(src)}"><img src="${src}" alt=""></button>`)
                              .join('')}</div>`
                          : ''
                      }
                      ${
                        expanded && t.replies?.length
                          ? `<div class="town-fn-reps">${t.replies
                              .map((rp) => `<div><b>${esc(rp.by)}</b> <span>${esc(rp.text)}</span> <time>${esc(rp.time)}</time></div>`)
                              .join('')}</div>`
                          : ''
                      }
                      ${
                        expanded
                          ? `<form class="town-fn-repform" data-trep="${esc(t.id)}">
                              <input class="town-hq-in grow sm" name="rep" placeholder="Комментарий…">
                              <button type="submit" class="town-hq-mini">Ок</button>
                            </form>`
                          : ''
                      }
                      <div class="town-hq-task-acts">
                        ${ci > 0 ? `<button type="button" class="town-hq-mini" data-tmove="${esc(t.id)}:${COLS[ci - 1][0]}" title="Левее">←</button>` : ''}
                        ${ci < COLS.length - 1 ? `<button type="button" class="town-hq-mini" data-tmove="${esc(t.id)}:${COLS[ci + 1][0]}" title="Правее">→</button>` : ''}
                        <button type="button" class="town-hq-mini" data-topen="${esc(t.id)}">${expanded ? 'Свернуть' : t.replies?.length ? `Комм. (${t.replies.length})` : hasExtra ? 'Комм.' : 'Комм.'}</button>
                      </div>
                    </article>`
                  })
                  .join('')}
              </div>
            </div>`
          }).join('')}
        </div>`
    }

    const chatHtml = () => {
      const activeShared = chatTarget ? shared.find((r) => r.id === chatTarget) : null
      const fNick = activeShared ? friendNickFor(activeShared) : ''
      // в «Чате с другом» показываем ТОЛЬКО сообщения людей (m.t === 'me'), агенты сюда не попадают
      const humanMsgs = activeShared ? (chatRoom?.msgs || []).filter((m) => m.t === 'me').slice(-40) : []
      const msgsHtml = !activeShared
        ? '<div class="town-hq-empty">Нет общих чатов с друзьями. Нажми «Пригласить друга», чтобы подключиться</div>'
        : !fNick
          ? `<div class="town-hq-empty">Друг ещё не подключился к чату «${esc(activeShared.title)}»${activeShared.shared?.code ? `. Код приглашения: <b>${esc(activeShared.shared.code)}</b>` : ''}</div>`
          : humanMsgs.length
            ? humanMsgs
                .map((m) => {
                  const isMine = !m.by || m.by === deps.nick()
                  const who = m.by || deps.nick()
                  const body = m.h.replace(new RegExp(`^@${fNick.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i'), '')
                  return `<div class="town-hq-msg ${isMine ? 'mine' : ''}">
                    <div class="town-hq-msg-h"><b>${esc(who)}</b><time>${esc(m.time || '')}</time></div>
                    <div class="town-hq-msg-b">${esc(body)}</div>
                  </div>`
                })
                .join('')
            : `<div class="town-hq-empty">Напиши ${esc(fNick)} — агенты эти сообщения не видят</div>`

      return `
        <div class="town-hq-chat-top">
          <div class="town-hq-chans">
            ${shared
              .map(
                (r) =>
                  `<button type="button" class="town-hq-chan ${chatTarget === r.id ? 'on' : ''}" data-hchan="${esc(r.id)}">${esc(friendNickFor(r) || 'Ждёт друга')} <span>${esc(r.title)}</span></button>`
              )
              .join('')}
          </div>
          <button type="button" class="town-btn" data-hact="friends">Пригласить друга</button>
        </div>
        <div class="town-hq-msgs" id="hqMsgs">${msgsHtml}</div>
        ${
          activeShared && fNick
            ? `<form class="town-hq-cform" id="hqChatForm">
                <div class="town-hq-crow">
                  <input class="town-hq-in grow" name="text" placeholder="Написать ${esc(fNick)} (без агентов)…" required>
                  <button type="submit" class="town-btn pri">Отправить</button>
                </div>
              </form>`
            : ''
        }`
    }

    modal.innerHTML = `<div class="town-hq-panel" role="dialog" aria-modal="true" aria-label="Главный офис">
      <header class="town-hq-head">
        <h2>Главный офис</h2>
        <div class="town-seg">
          <button type="button" data-htab="board" class="${tab === 'board' ? 'on' : ''}">Задачи (${data.tasks.length})</button>
          <button type="button" data-htab="chat" class="${tab === 'chat' ? 'on' : ''}">Чат с другом${shared.length ? ` (${shared.length})` : ''}</button>
        </div>
        <button type="button" class="town-hq-close" data-hact="close" aria-label="Закрыть">×</button>
      </header>
      <div class="town-hq-body">${tab === 'board' ? boardHtml() : chatHtml()}</div>
      ${lightboxImg ? `<div class="town-fn-lb" data-fnact="closeLb"><img src="${lightboxImg}" alt=""></div>` : ''}
    </div>`

    const msgBox = modal.querySelector<HTMLElement>('#hqMsgs')
    if (msgBox) msgBox.scrollTop = msgBox.scrollHeight
  }

  const syncDraftFields = () => {
    const ti = modal.querySelector<HTMLInputElement>('#hqTitleIn')
    if (ti) draftTitle = ti.value
    const de = modal.querySelector<HTMLTextAreaElement>('#hqDescIn')
    if (de) draftDesc = de.value
    const pr = modal.querySelector<HTMLSelectElement>('#hqPrioSel')
    if (pr) draftPrio = pr.value as HqTask['priority']
    const rm = modal.querySelector<HTMLSelectElement>('#hqRoomSel')
    if (rm) draftRoomId = rm.value
    const ck = modal.querySelector<HTMLTextAreaElement>('#hqChecksIn')
    if (ck) draftChecksRaw = ck.value
  }

  const onClick = async (e: MouseEvent) => {
    if (e.target === modal) return close()
    const el = (e.target as HTMLElement).closest<HTMLElement>(
      '[data-htab],[data-hact],[data-hchan],[data-tdel],[data-tmove],[data-topen],[data-fnact],[data-rmimg],[data-rmfile],[data-rmlink],[data-rmsnap],[data-addfile],[data-lb]'
    )
    if (!el) return
    if (el.dataset.hact === 'close') return close()
    if (el.dataset.hact === 'friends') {
      close()
      deps.openFriends()
      return
    }
    if (el.dataset.htab) {
      syncDraftFields()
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
    if (el.dataset.topen) {
      openTaskId = openTaskId === el.dataset.topen ? null : el.dataset.topen
      return render()
    }
    if (el.dataset.fnact) {
      syncDraftFields()
      const act = el.dataset.fnact
      if (act === 'desc') {
        showExtra = !showExtra
        render()
      } else if (act === 'photo') modal.querySelector<HTMLInputElement>('#hqFileIn')?.click()
      else if (act === 'checks') {
        showChecksBox = !showChecksBox
        render()
      } else if (act === 'link') {
        showLinkBox = !showLinkBox
        render()
      } else if (act === 'addLink') {
        const inp = modal.querySelector<HTMLInputElement>('#hqLinkIn')
        const u = (inp?.value || '').trim()
        if (u && /^https?:\/\//i.test(u)) {
          draftLinks.push(u)
          showLinkBox = false
          render()
        } else deps.onToast('Ссылка должна начинаться с http:// или https://')
      } else if (act === 'files') {
        const targetId = draftRoomId || roomFilter || teamRooms()[0]?.id
        if (!targetId) return
        filePickerList = await deps.listFiles(targetId).catch(() => [])
        render()
      } else if (act === 'closeFiles') {
        filePickerList = null
        render()
      } else if (act === 'snap') {
        const rm = teamRooms().find((r) => r.id === (draftRoomId || roomFilter || teamRooms()[0]?.id))
        if (!rm) return
        const workN = Object.values(rm.agents || {}).filter((a) => a.status === 'work').length
        const pl = rm.plan ? `план ${rm.plan.done}/${rm.plan.total}` : 'без плана'
        draftSnapshot = `${rm.title} · ${pl} · фаза ${rm.phase}${workN ? ` · работают ${workN}` : ''}`
        render()
      } else if (act === 'closeLb') {
        lightboxImg = null
        render()
      }
      return
    }
    if (el.dataset.addfile) {
      if (!draftFiles.includes(el.dataset.addfile)) draftFiles.push(el.dataset.addfile)
      filePickerList = null
      return render()
    }
    if (el.dataset.rmimg !== undefined) {
      syncDraftFields()
      draftImgs.splice(Number(el.dataset.rmimg), 1)
      return render()
    }
    if (el.dataset.rmfile !== undefined) {
      syncDraftFields()
      draftFiles.splice(Number(el.dataset.rmfile), 1)
      return render()
    }
    if (el.dataset.rmlink !== undefined) {
      syncDraftFields()
      draftLinks.splice(Number(el.dataset.rmlink), 1)
      return render()
    }
    if (el.dataset.rmsnap) {
      syncDraftFields()
      draftSnapshot = ''
      return render()
    }
    if (el.dataset.lb) {
      lightboxImg = el.dataset.lb
      return render()
    }
  }

  const onChange = async (e: Event) => {
    const t = e.target as HTMLElement
    if (t.id === 'hqRoomFilter') {
      syncDraftFields()
      roomFilter = (t as HTMLSelectElement).value
      render()
    } else if (t.id === 'hqFileIn') {
      syncDraftFields()
      const files = [...((t as HTMLInputElement).files || [])].slice(0, 6)
      for (const f of files) {
        try {
          draftImgs.push(await shrinkImage(f))
        } catch {}
      }
      render()
    } else if (t.dataset.tchk) {
      const [id, ci] = t.dataset.tchk.split(':')
      const task = data.tasks.find((x) => x.id === id)
      const item = task?.checks?.[Number(ci)]
      if (item) {
        item.done = (t as HTMLInputElement).checked
        save()
        render()
      }
    }
  }

  const onPaste = async (e: ClipboardEvent) => {
    if (!openState || tab !== 'board') return
    const items = [...(e.clipboardData?.items || [])].filter((i) => i.type.startsWith('image/'))
    if (!items.length) return
    e.preventDefault()
    syncDraftFields()
    for (const it of items.slice(0, 4)) {
      const f = it.getAsFile()
      if (f) {
        try {
          draftImgs.push(await shrinkImage(f))
        } catch {}
      }
    }
    render()
  }

  const onSubmit = async (e: Event) => {
    const form = e.target as HTMLFormElement
    if (form.id === 'hqAddForm') {
      e.preventDefault()
      syncDraftFields()
      const title = draftTitle.trim()
      if (!title) return
      const checks = draftChecksRaw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => ({ text: s, done: false }))
      const targetId = draftRoomId || roomFilter || undefined
      const rm = targetId ? teamRooms().find((r) => r.id === targetId) : undefined
      data.tasks.unshift({
        id: 'hq_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        title,
        desc: draftDesc.trim() || undefined,
        status: 'todo',
        priority: draftPrio,
        by: deps.nick(),
        roomId: targetId,
        roomTitle: rm?.title,
        images: draftImgs.length ? [...draftImgs] : undefined,
        files: draftFiles.length ? [...draftFiles] : undefined,
        links: draftLinks.length ? [...draftLinks] : undefined,
        checks: checks.length ? checks : undefined,
        snapshot: draftSnapshot || undefined,
        replies: [],
        time: new Date().toTimeString().slice(0, 5),
        created: Date.now()
      })
      draftTitle = ''
      draftDesc = ''
      draftImgs = []
      draftFiles = []
      draftLinks = []
      draftChecksRaw = ''
      draftSnapshot = ''
      showExtra = false
      showChecksBox = false
      showLinkBox = false
      filePickerList = null
      save()
      deps.onToast('Задача добавлена для друга')
      render()
    } else if (form.dataset.trep) {
      e.preventDefault()
      const inp = form.querySelector<HTMLInputElement>('input[name="rep"]')
      const text = (inp?.value || '').trim()
      if (!text) return
      const t = data.tasks.find((x) => x.id === form.dataset.trep)
      if (!t) return
      ;(t.replies ||= []).push({ by: deps.nick(), text, time: new Date().toTimeString().slice(0, 5) })
      save()
      render()
    } else if (form.id === 'hqChatForm') {
      e.preventDefault()
      const fd = new FormData(form)
      const raw = String(fd.get('text') || '').trim()
      if (!raw || !chatTarget) return
      const activeShared = sharedRooms().find((r) => r.id === chatTarget)
      const fNick = activeShared ? friendNickFor(activeShared) : ''
      if (!fNick) return deps.onToast('Друг ещё не подключился к этому чату')
      const text = raw.startsWith('@') ? raw : `@${fNick} ${raw}`
      await deps.sendToRoom(chatTarget, text, false)
      await refreshChat()
      render()
    }
  }

  const onKey = (e: KeyboardEvent) => {
    if (!openState) return
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (lightboxImg) {
        lightboxImg = null
        render()
      } else close()
    }
  }

  modal.addEventListener('click', onClick)
  modal.addEventListener('change', onChange)
  modal.addEventListener('submit', onSubmit)
  modal.addEventListener('paste', onPaste)
  addEventListener('keydown', onKey, true)

  async function open(nextTab: 'board' | 'chat' = 'board') {
    tab = nextTab
    openState = true
    modal.classList.remove('hidden')
    if (!loaded) {
      const d = await deps.loadHq()
      if (d && Array.isArray(d.tasks)) data = { tasks: d.tasks }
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
    lightboxImg = null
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
      modal.removeEventListener('paste', onPaste)
      removeEventListener('keydown', onKey, true)
      modal.remove()
    }
  }
}
