// «Главный офис» в Городе: доска задач (как в Jira) и заметки для друга по проектам (не попадают в чаты агентов).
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
  roomId?: string
  roomTitle?: string
  text: string
  status?: 'open' | 'wip' | 'done'
  images?: string[]
  files?: string[]
  links?: string[]
  checks?: { text: string; done: boolean }[]
  snapshot?: string
  replies?: { by: string; text: string; time: string }[]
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
const NOTE_ST: Record<'open' | 'wip' | 'done', string> = { open: 'ждёт друга', wip: 'в работе', done: 'готово' }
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
  let data: HqData = { tasks: [], notes: [] }
  let loaded = false
  let roomFilter = ''
  let noteProject = '' // фильтр и целевой проект для заметок другу ('' = все)
  let draftText = ''
  let draftImgs: string[] = []
  let draftFiles: string[] = []
  let draftLinks: string[] = []
  let draftChecksRaw = ''
  let draftSnapshot = ''
  let showChecksBox = false
  let showLinkBox = false
  let filePickerList: string[] | null = null
  let lightboxImg: string | null = null

  const save = () => void deps.saveHq(data)
  const teamRooms = () => rooms.filter((r) => !r.archived && !r.dm)

  function friendNickFor(r: TownSummary): string {
    if (!r.shared) return ''
    if (r.shared.role === 'guest') return r.shared.host || ''
    const me = deps.nick()
    const peer = (r.shared.peers || []).find((p) => p.nick !== me)
    return peer?.nick || ''
  }

  function render() {
    if (!openState) return
    const teams = teamRooms()
    const assignees = new Set<string>(['Староста', 'Claude Code', 'Codex', 'Antigravity', 'DeepSeek'])
    for (const r of teams) {
      const fn = friendNickFor(r)
      if (fn) assignees.add(fn)
    }

    const boardHtml = () => {
      const filtered = roomFilter ? data.tasks.filter((t) => t.roomId === roomFilter) : data.tasks
      return `
        <form class="town-hq-form" id="hqAddForm">
          <input class="town-hq-in grow" name="title" placeholder="Новая задача…" required maxlength="140">
          <select class="town-hq-sel" name="priority" title="Приоритет">
            <option value="med">средний</option>
            <option value="high">срочный</option>
            <option value="low">низкий</option>
          </select>
          <select class="town-hq-sel" name="assignee" title="Исполнитель">
            ${[...assignees].map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('')}
          </select>
          <select class="town-hq-sel" name="roomId" title="Проект">
            <option value="">без проекта</option>
            ${teams.map((r) => `<option value="${esc(r.id)}" ${roomFilter === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
          </select>
          <button type="submit" class="town-btn pri">Добавить</button>
        </form>
        <div class="town-hq-subbar">
          <div class="town-hq-filter">
            <span>Проект:</span>
            <select class="town-hq-sel sm" id="hqRoomFilter">
              <option value="">все (${data.tasks.length})</option>
              ${teams.map((r) => `<option value="${esc(r.id)}" ${roomFilter === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="town-hq-cols">
          ${COLS.map(([colId, colName], ci) => {
            const list = filtered.filter((t) => t.status === colId)
            return `<div class="town-hq-col">
              <div class="town-hq-col-h"><b>${colName}</b><span>${list.length}</span></div>
              <div class="town-hq-col-b">
                ${list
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
                        ${ci > 0 ? `<button type="button" class="town-hq-mini" data-tmove="${esc(t.id)}:${COLS[ci - 1][0]}" title="Левее">←</button>` : ''}
                        ${ci < COLS.length - 1 ? `<button type="button" class="town-hq-mini" data-tmove="${esc(t.id)}:${COLS[ci + 1][0]}" title="Правее">→</button>` : ''}
                        ${rm && colId !== 'done' ? `<button type="button" class="town-hq-mini acc" data-tsend="${esc(t.id)}">В работу</button>` : ''}
                      </div>
                    </article>`
                  })
                  .join('')}
              </div>
            </div>`
          }).join('')}
        </div>`
    }

    const handoffHtml = () => {
      const notes = (noteProject ? data.notes.filter((n) => n.roomId === noteProject) : data.notes).slice().sort((a, b) => b.at - a.at)
      const draftAttachHtml =
        draftImgs.length || draftFiles.length || draftLinks.length || draftSnapshot
          ? `<div class="town-fn-att">
              ${draftImgs
                .map(
                  (src, idx) =>
                    `<span class="town-fn-thumb"><img src="${src}" alt=""><button type="button" data-rmimg="${idx}" title="Убрать">×</button></span>`
                )
                .join('')}
              ${draftFiles
                .map((f, idx) => `<span class="town-fn-chip">${esc(f)}<button type="button" data-rmfile="${idx}">×</button></span>`)
                .join('')}
              ${draftLinks
                .map((u, idx) => `<span class="town-fn-chip link">${esc(u.replace(/^https?:\/\//, '').slice(0, 36))}<button type="button" data-rmlink="${idx}">×</button></span>`)
                .join('')}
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
        <div class="town-hq-chat-top">
          <div class="town-hq-chans">
            <button type="button" class="town-hq-chan ${!noteProject ? 'on' : ''}" data-nproj="">Все проекты</button>
            ${teams
              .map(
                (r) =>
                  `<button type="button" class="town-hq-chan ${noteProject === r.id ? 'on' : ''}" data-nproj="${esc(r.id)}">${esc(r.title)}</button>`
              )
              .join('')}
          </div>
          <button type="button" class="town-btn" data-hact="friends">Друзья</button>
        </div>

        <form class="town-fn-compose" id="hqNoteForm">
          <textarea class="town-fn-ta" id="hqNoteTa" name="text" rows="2" placeholder="Заметка для друга (не попадает в чат агентов; можно вставить фото Ctrl+V)…">${esc(draftText)}</textarea>
          ${draftAttachHtml}
          ${
            showChecksBox
              ? `<textarea class="town-fn-ta sm" id="hqChecksIn" rows="2" placeholder="Чек-лист для друга (каждый пункт с новой строки)…">${esc(draftChecksRaw)}</textarea>`
              : ''
          }
          ${
            showLinkBox
              ? `<div class="town-fn-lrow"><input class="town-hq-in grow" id="hqLinkIn" placeholder="https://…"><button type="button" class="town-btn" data-fnact="addLink">Прикрепить</button></div>`
              : ''
          }
          ${filePickerHtml}
          <div class="town-fn-bar">
            <input type="file" id="hqFileIn" accept="image/*" multiple class="hidden">
            <button type="button" class="town-hq-mini" data-fnact="photo">+ Фото</button>
            <button type="button" class="town-hq-mini" data-fnact="files" ${!noteProject && !teams.length ? 'disabled' : ''}>+ Файл</button>
            <button type="button" class="town-hq-mini ${showChecksBox ? 'acc' : ''}" data-fnact="checks">+ Чек-лист</button>
            <button type="button" class="town-hq-mini ${showLinkBox ? 'acc' : ''}" data-fnact="link">+ Ссылка</button>
            <button type="button" class="town-hq-mini" data-fnact="snap">+ Срез проекта</button>
            <select class="town-hq-sel sm town-fn-psel" id="hqNoteProjSel" title="Проект заметки">
              <option value="">общая</option>
              ${teams.map((r) => `<option value="${esc(r.id)}" ${noteProject === r.id ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}
            </select>
            <button type="submit" class="town-btn pri">Оставить другу</button>
          </div>
        </form>

        <div class="town-fn-list">
          ${
            notes.length
              ? notes
                  .map((n) => {
                    const st = n.status || 'open'
                    const nextSt = st === 'open' ? 'wip' : st === 'wip' ? 'done' : 'open'
                    const rm = n.roomId ? teams.find((x) => x.id === n.roomId) : null
                    const pLabel = rm?.title || n.roomTitle || ''
                    return `<article class="town-fn-card ${st}" data-nid="${esc(n.id)}">
                      <div class="town-fn-ch">
                        <span class="town-fn-who"><b>${esc(n.by)}</b> · ${esc(n.time)}${pLabel ? ` · <em>${esc(pLabel)}</em>` : ''}</span>
                        <div class="town-fn-cacts">
                          <button type="button" class="town-fn-st ${st}" data-nst="${esc(n.id)}:${nextSt}" title="Сменить статус">${NOTE_ST[st]}</button>
                          <button type="button" class="town-hq-x" data-ndel="${esc(n.id)}" title="Удалить">×</button>
                        </div>
                      </div>
                      ${n.text ? `<div class="town-fn-body">${esc(n.text)}</div>` : ''}
                      ${n.snapshot ? `<div class="town-fn-snap">${esc(n.snapshot)}</div>` : ''}
                      ${
                        n.checks?.length
                          ? `<ul class="town-fn-checks">${n.checks
                              .map(
                                (c, ci) =>
                                  `<li class="${c.done ? 'done' : ''}"><label><input type="checkbox" data-nchk="${esc(n.id)}:${ci}" ${c.done ? 'checked' : ''}><span>${esc(c.text)}</span></label></li>`
                              )
                              .join('')}</ul>`
                          : ''
                      }
                      ${
                        n.files?.length || n.links?.length
                          ? `<div class="town-fn-chips">
                              ${(n.files || []).map((f) => `<span class="town-fn-chip">${esc(f)}</span>`).join('')}
                              ${(n.links || []).map((u) => `<a class="town-fn-chip link" href="${esc(u)}" target="_blank" rel="noreferrer">${esc(u.replace(/^https?:\/\//, '').slice(0, 40))}</a>`).join('')}
                            </div>`
                          : ''
                      }
                      ${
                        n.images?.length
                          ? `<div class="town-fn-gal">${n.images
                              .map((src) => `<button type="button" class="town-fn-imgbtn" data-lb="${esc(src)}"><img src="${src}" alt=""></button>`)
                              .join('')}</div>`
                          : ''
                      }
                      ${
                        n.replies?.length
                          ? `<div class="town-fn-reps">${n.replies
                              .map((rp) => `<div><b>${esc(rp.by)}</b> <span>${esc(rp.text)}</span> <time>${esc(rp.time)}</time></div>`)
                              .join('')}</div>`
                          : ''
                      }
                      <form class="town-fn-repform" data-nrep="${esc(n.id)}">
                        <input class="town-hq-in grow sm" name="rep" placeholder="Ответить по заметке…">
                        <button type="submit" class="town-hq-mini">Ответить</button>
                      </form>
                    </article>`
                  })
                  .join('')
              : '<div class="town-hq-empty">Заметок для друга пока нет</div>'
          }
        </div>`
    }

    const openNotes = data.notes.filter((n) => (n.status || 'open') !== 'done').length
    modal.innerHTML = `<div class="town-hq-panel" role="dialog" aria-modal="true" aria-label="Главный офис">
      <header class="town-hq-head">
        <h2>Главный офис</h2>
        <div class="town-seg">
          <button type="button" data-htab="board" class="${tab === 'board' ? 'on' : ''}">Задачи (${data.tasks.length})</button>
          <button type="button" data-htab="chat" class="${tab === 'chat' ? 'on' : ''}">Для друга${openNotes ? ` (${openNotes})` : ''}</button>
        </div>
        <button type="button" class="town-hq-close" data-hact="close" aria-label="Закрыть">×</button>
      </header>
      <div class="town-hq-body">${tab === 'board' ? boardHtml() : handoffHtml()}</div>
      ${
        lightboxImg
          ? `<div class="town-fn-lb" data-fnact="closeLb"><img src="${lightboxImg}" alt=""></div>`
          : ''
      }
    </div>`
  }

  const syncDraftFields = () => {
    const ta = modal.querySelector<HTMLTextAreaElement>('#hqNoteTa')
    if (ta) draftText = ta.value
    const ck = modal.querySelector<HTMLTextAreaElement>('#hqChecksIn')
    if (ck) draftChecksRaw = ck.value
  }

  const onClick = async (e: MouseEvent) => {
    if (e.target === modal) return close()
    const el = (e.target as HTMLElement).closest<HTMLElement>(
      '[data-htab],[data-hact],[data-nproj],[data-tdel],[data-tmove],[data-tsend],[data-fnact],[data-rmimg],[data-rmfile],[data-rmlink],[data-rmsnap],[data-addfile],[data-nst],[data-ndel],[data-lb]'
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
      return render()
    }
    if (el.dataset.nproj !== undefined) {
      syncDraftFields()
      noteProject = el.dataset.nproj
      filePickerList = null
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
      deps.onToast('Задача отправлена в мастерскую')
      render()
      return
    }
    if (el.dataset.fnact) {
      syncDraftFields()
      const act = el.dataset.fnact
      if (act === 'photo') modal.querySelector<HTMLInputElement>('#hqFileIn')?.click()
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
        const targetId = noteProject || teamRooms()[0]?.id
        if (!targetId) return
        filePickerList = await deps.listFiles(targetId).catch(() => [])
        render()
      } else if (act === 'closeFiles') {
        filePickerList = null
        render()
      } else if (act === 'snap') {
        const rm = teamRooms().find((r) => r.id === (noteProject || teamRooms()[0]?.id))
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
    if (el.dataset.nst) {
      const [id, st] = el.dataset.nst.split(':')
      const n = data.notes.find((x) => x.id === id)
      if (n) {
        n.status = st as HqNote['status']
        save()
        render()
      }
      return
    }
    if (el.dataset.ndel) {
      data.notes = data.notes.filter((x) => x.id !== el.dataset.ndel)
      save()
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
      roomFilter = (t as HTMLSelectElement).value
      render()
    } else if (t.id === 'hqNoteProjSel') {
      syncDraftFields()
      noteProject = (t as HTMLSelectElement).value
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
    } else if (t.dataset.nchk) {
      const [id, ci] = t.dataset.nchk.split(':')
      const n = data.notes.find((x) => x.id === id)
      const item = n?.checks?.[Number(ci)]
      if (item) {
        item.done = (t as HTMLInputElement).checked
        save()
        render()
      }
    }
  }

  const onPaste = async (e: ClipboardEvent) => {
    if (!openState || tab !== 'chat') return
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
    } else if (form.id === 'hqNoteForm') {
      e.preventDefault()
      syncDraftFields()
      const text = draftText.trim()
      const checks = draftChecksRaw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => ({ text: s, done: false }))
      if (!text && !draftImgs.length && !draftFiles.length && !checks.length && !draftLinks.length) return
      const targetId = noteProject || undefined
      const rm = targetId ? teamRooms().find((r) => r.id === targetId) : undefined
      const now = new Date()
      data.notes.unshift({
        id: 'n_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 4),
        by: deps.nick(),
        roomId: targetId,
        roomTitle: rm?.title,
        text,
        status: 'open',
        images: draftImgs.length ? [...draftImgs] : undefined,
        files: draftFiles.length ? [...draftFiles] : undefined,
        links: draftLinks.length ? [...draftLinks] : undefined,
        checks: checks.length ? checks : undefined,
        snapshot: draftSnapshot || undefined,
        replies: [],
        time: now.toTimeString().slice(0, 5),
        at: Date.now()
      })
      draftText = ''
      draftImgs = []
      draftFiles = []
      draftLinks = []
      draftChecksRaw = ''
      draftSnapshot = ''
      showChecksBox = false
      showLinkBox = false
      filePickerList = null
      save()
      deps.onToast('Заметка сохранена для друга')
      render()
    } else if (form.dataset.nrep) {
      e.preventDefault()
      const inp = form.querySelector<HTMLInputElement>('input[name="rep"]')
      const text = (inp?.value || '').trim()
      if (!text) return
      const n = data.notes.find((x) => x.id === form.dataset.nrep)
      if (!n) return
      ;(n.replies ||= []).push({ by: deps.nick(), text, time: new Date().toTimeString().slice(0, 5) })
      save()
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
      if (d && Array.isArray(d.tasks)) data = { tasks: d.tasks, notes: Array.isArray(d.notes) ? d.notes : [] }
      loaded = true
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
      if (openState) render()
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
