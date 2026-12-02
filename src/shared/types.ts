// Общие типы для основного процесса и окна

export type Harness = 'claude' | 'codex' | 'ag' | 'ds'
export type AgentStatus = 'idle' | 'work' | 'wait' | 'stopped' | 'error'

/** Агент в конкретном чате: своя сессия, своя модель, своя роль */
export interface Agent {
  id: string
  h: Harness
  model: string
  effort: string
  owner: string // ник владельца ПК
  role: string
  lead?: boolean
  watch?: boolean
  sessionId?: string
  status: AgentStatus
  doing: string
  tok: number // токены за чат, в тысячах
  allowed: string[] // команды, которые владелец разрешил
  fork?: string // личный чат: сессия командного агента, от которой ответвиться
  note?: string // личный чат: чем агент занят в команде
  ctx?: number // заполненность контекста, тыс. токенов
  ctxMax?: number // размер окна контекста модели, тыс. токенов
  memo?: string // памятка самому себе при переходе в чистый контекст
  needsClean?: boolean // перейти в чистый контекст перед следующим шагом
  live?: string // что агент пишет прямо сейчас (живой текст шага, до ~600 символов); пусто, когда шаг закончен
  loadedSkills?: string[] // какие SKILL.md агент уже прочитал в текущей сессии
  lastTaskId?: string // последняя выполненная в этой сессии задача
}

export interface LimitWindow {
  name: string
  used: number // процент
  resetsAt: number // unix-время, секунды
}
export interface Limits {
  windows: LimitWindow[]
  plan?: string
  updated: number
  note?: string
}

export type TaskStatus = 'todo' | 'work' | 'review' | 'done' | 'blocked'
export interface Task {
  id: string
  title: string
  agent: string
  files: string[]
  details: string
  after: string[]
  status: TaskStatus
  fixes: number
  report?: string
  block?: 'perm' | 'error' | 'ask' // почему задача ждёт
  retries?: number
  skills?: string[] // скиллы владельца, которые староста назначил задаче
  wtDir?: string // изолированная папка git worktree для этой задачи
  wtBranch?: string // ветка git worktree
  failedAgents?: string[] // исполнители, у которых эта задача не пошла (чтобы не гонять по кругу)
}

export interface Diff {
  file: string
  add: number
  del: number
  lines: [string, string][]
}

export type MsgType = 'me' | 'm' | 'ev' | 'plan' | 'review' | 'perm' | 'watch' | 'final' | 'error' | 'ask' | 'audit' | 'chain'
export interface Msg {
  id: string
  t: MsgType
  a?: string
  time: string
  h: string // текст (без HTML — окно само экранирует)
  ico?: string
  queued?: boolean
  read?: string
  tag?: [string, string]
  verdict?: 'ok' | 'fix'
  fixes?: string[]
  task?: string
  tasks?: string[] // карточка плана/итога: какие задачи были в плане на момент сообщения (позже добавленные не показываем)
  cmd?: string
  permState?: 'ask' | 'yes' | 'no'
  stats?: [string, string][]
  to?: string[] // моё сообщение: кому адресовано (id агентов)
  askState?: 'open' | 'done' | 'skip' // вопрос агента владельцу; skip — вопрос устарел (задан новый)
  options?: string[] // готовые варианты ответа
  answer?: string
  act?: 'team' // кнопка под событием: «Сделать всей командой»
  score?: number // SEO-аудит: оценка 0–100
  cats?: [string, number][] // SEO-аудит: слабые категории
  issues?: string[] // SEO-аудит: главное, что исправить
  url?: string
  by?: string // сообщение владельца: ник того, кто написал (в общем чате с другом)
  images?: string[] // приложенные изображения (data:image/...)
  reply?: { id: string; who: string; text: string } // цитата сообщения, на которое отвечают
  durMs?: number // сколько времени агент выполнял этот шаг (мс)
  stepLog?: { k: string; text: string }[] // компактная сводка шагов этого ответа (для спойлера в чате)
  steps?: { agent: string; text: string; role?: string; state: 'wait' | 'work' | 'done' | 'fail'; result?: string }[] // цепочка «потом»
}

/** Что сейчас ждёт владельца: вопросы агентов и запросы разрешений (для окна «Нужно от тебя») */
export interface Pending {
  room: string
  roomTitle: string
  msg: Msg
}

/** Одно действие агента для панели «Ход работы» */
export interface TLEvent {
  id: string
  time: string
  a: string
  k: 'read' | 'edit' | 'run' | 'perm' | 'check' | 'msg' | 'plan' | 'think' | 'help' | 'search'
  f: string // что: файл, команда
  d: string // где: папка
  det?: string
  diff?: Diff
  shot?: string // снимок страницы, сделанный агентом (файл в папке данных Artel)
}

/** Сырые события агента для его рабочего окна */
export interface RawLine {
  time: string
  k: 'text' | 'tool' | 'result' | 'think' | 'sys' | 'err' | 'me'
  s: string
}

export interface Room {
  id: string
  title: string
  cwd: string
  mode: string
  members: string[]
  agents: Record<string, Agent>
  msgs: Msg[]
  tl: TLEvent[]
  raw: Record<string, RawLine[]>
  plan: Task[]
  turn: number
  max: number
  paused: boolean
  phase: 'discuss' | 'planning' | 'working' | 'final' | 'done' | 'idle'
  notes?: string // итоги совещания: что решили и почему
  access?: Access // насколько агентам можно действовать без спроса
  size?: 'small' | 'medium' | 'large' // как сортировка оценила задачу
  quick?: string // мелкая задача: её делает один этот агент, без совещания и плана
  mcp?: boolean // подключать агентам MCP-серверы и плагины владельца (дороже по токенам)
  audited?: number // сколько раз староста уже получал SEO-аудит в финальной проверке
  talk?: Talk // как команда совещается перед планом
  checkpoints?: { id: string; time: string; label: string; files: number }[]
  dm?: string // id агента, если это личный чат
  shared?: Shared // общий чат с другом через мост
  noLead?: boolean // чат без старосты: каждый (владелец, друг) добавляет своего агента, агенты договариваются сами
  quiet?: boolean // переписка без агентов: агенты молчат, пока не позовёшь через @
  worktrees?: boolean // изоляция исполнителей через git worktree
  graphStatus?: 'idle' | 'building' | 'ready' | 'error' // статус автосборки Graphify
  limSpent?: Record<string, number> // сколько % лимита подписки каждого провайдера ушло на этот чат
  group?: string // папка в боковом меню
  archived?: boolean // убран в архив
  renamed?: boolean // название задал владелец (у гостя хозяин его не перезапишет)
  created: number
  updated: number
}

/** Общий чат: хозяин ведёт команду, гость видит то же самое и действует наравне. Код — в приватном репозитории GitHub */
export interface Shared {
  role: 'host' | 'guest'
  code: string // код приглашения: ABCD-EFGH
  key?: string // только у хозяина: подтверждает, что он хозяин этого кода
  relay: string // адрес сервера-посредника
  repo?: string // owner/name на GitHub
  url?: string // ссылка на репозиторий
  base?: string // основная ветка
  host?: string // ник хозяина
  peers?: { id: string; nick: string; role: 'host' | 'guest' }[] // кто сейчас на связи
  online?: boolean // есть ли связь с сервером-посредником
  note?: string // что сейчас происходит с мостом (для окна приглашения)
  parent?: string // у гостя: куда скачать проект
  allowFull?: boolean // у гостя: можно ли агентам на его ПК работать с полным доступом
  approved?: string[] // у гостя: команды, которые он сам разрешил на своём ПК
  faces?: Record<string, string> // аватарки участников общего чата (ник → картинка)
  admitted?: string[] // у хозяина: кого он пустил в чат (ники)
  refused?: string[] // у хозяина: кого не пустил
}

/** ask — спрашивать команды и правки, edits — правки сами, команды по списку, full — всё само, кроме опасного */
export type Access = 'ask' | 'edits' | 'full'
/** Стратегии совещания: быстро (1 раунд), спор (2 раунда), красная команда (ищут дыры), Delphi (независимые оценки → сведение) */
export type Talk = 'quick' | 'debate' | 'redteam' | 'delphi'

export interface Skill {
  name: string
  description: string
  path: string
  mode?: 'auto' | 'always' | 'off' // по задаче (Artel подбирает сам), всегда в задачах, не предлагать
  agents?: string[] // каким программам доступен: claude, codex, ag (пусто — всем)
}

export interface Env {
  claude: string | null
  claudeVersion: string
  codex: string | null
  codexVersion: string
  codexModel: string
  codexEffort: string
  agy: string | null
  agyVersion: string
  ds?: string | null
  dsVersion?: string
  dsModel?: string
  nick: string
  platform?: string
}

export interface StartOptions {
  text: string
  cwd: string
  mode: string
  workers: string[] // какие исполнители: claude, codex, ag, ds
  watch: boolean
  budget: 'eco' | 'bal' | 'max'
  access?: Access
  mcp?: boolean
  models?: Record<string, { model?: string; effort?: string }> // выбор на стартовом экране: lead, claude, codex, ag, ds
  talk?: Talk
  images?: string[]
}

export interface GraphNode {
  id: string
  label: string
  kind: string
  file?: string
  community: number
  degree: number
}

export interface GraphLink {
  source: string
  target: string
  rel?: string
}

export interface GraphData {
  ok: boolean
  source: 'graphify' | 'builtin'
  nodes: GraphNode[]
  links: GraphLink[]
  stats: { nodes: number; links: number; files: number; communities: number }
  generatedAt: number
  error?: string
}

export interface MobileStatus {
  on: boolean
  url: string
  qrSvg: string
  clients: number
  port: number
}
