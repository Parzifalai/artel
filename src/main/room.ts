// Работа одной комнаты (чата): совещание → план старосты → параллельная работа → проверки → приёмка.
// Агенты переписываются через «@имя: …», дозорный следит за планом, контекст чистится с памятками.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, promises as fsp, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import type { Agent, Diff, Limits, Msg, Room, Skill, StartOptions, Task, TLEvent } from '../shared/types'
import { auditBrief, catName, type AuditResult } from './audit'
import { codexContext, type Bin } from './bin'
import { ensureGraph } from './graphify'
import { runAgy, runClaude, runCodex, runDeepSeek, type AgentEvent, type Run, type RunOpts, type RunResult } from './runners'
import { cleanupWorktree, createWorktree, mergeWorktree } from './worktree'

export interface Ctx {
  claude: Bin | null
  codex: Bin | null
  agy: Bin | null
  ds?: Bin | null
  codexModel: string
  dsModel?: string
  nick: () => string
  changed: (room: Room) => void
  setLimits: (h: string, windows: { name: string; used: number; resetsAt: number }[]) => void
  limits?: () => Record<string, Limits>
  refreshCodexLimits: () => void
  attention: (room: Room, m: Msg) => void // агенту что-то нужно от владельца: позвать его
  skills: () => Skill[] // скиллы владельца из ~/.claude/skills
  mcpFile: (room: string, agent: string) => string // настройка MCP с браузером Artel (пусто, если браузер не готов)
  audit: (cwd: string, url?: string) => Promise<AuditResult | null> // SEO-аудит; без адреса — файлы проекта по localhost (null — не сайт)
  checkpoint: (room: Room, label: string) => Promise<{ id: string; files: number } | null> | { id: string; files: number } | null // снимок файлов проекта перед шагом
  /** Общий чат: запустить агента на ПК друга через мост (агент, чей owner — не этот ПК) */
  remote?: (room: Room, a: Agent, opts: RunOpts, on: (e: AgentEvent) => void) => Run
}

// Полный доступ: всё без спроса, но разрушительное всё равно приходит владельцу карточкой «Разрешить»
const DANGER_CLAUDE = ['Bash(rm -rf:*)', 'Bash(rm -r:*)', 'Bash(rmdir:*)', 'Bash(del /s:*)', 'Bash(rd /s:*)', 'Bash(git push:*)', 'Bash(git reset --hard:*)', 'Bash(git clean:*)', 'Bash(git checkout -- :*)', 'Bash(format:*)', 'Bash(shutdown:*)', 'Bash(npm publish:*)', 'Bash(Remove-Item:*)', 'PowerShell(Remove-Item:*)', 'PowerShell(rm -r:*)', 'PowerShell(git push:*)', 'PowerShell(git reset --hard:*)', 'PowerShell(Format-Volume:*)', 'PowerShell(Stop-Computer:*)']
const DANGER_AGY = ['command(rm -r*)', 'command(rm -rf*)', 'command(rmdir *)', 'command(del /s*)', 'command(rd /s*)', 'command(Remove-Item *)', 'command(git push*)', 'command(git reset --hard*)', 'command(git clean*)', 'command(format *)', 'command(Format-Volume*)', 'command(shutdown*)', 'command(npm publish*)']
const DANGER_RE = /\b(rm\s+-r|rmdir|del\s+\/s|rd\s+\/s|Remove-Item|git\s+push|git\s+reset\s+--hard|git\s+clean|format\b|Format-Volume|shutdown|Stop-Computer|npm\s+publish)/i
const FULL_CLAUDE = ['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Skill', 'mcp__artel_browser']
/** Дешёвые помощники Claude: поиск и чтение на Haiku вместо дорогой модели исполнителя */
const SUBAGENTS = JSON.stringify({
  scout: {
    description: 'Дешёвый быстрый разведчик на Haiku. Зови его, чтобы найти файлы, прочитать и пересказать код, найти, где что используется, или поискать в интернете. Экономит лимиты: не читай сам много файлов.',
    prompt: 'Ты разведчик команды разработчиков. Находишь и читаешь нужное, отвечаешь кратко и точно: пути, номера строк, суть, ничего лишнего. Ничего не меняешь.',
    tools: ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch'],
    model: 'haiku'
  }
})
const SCOUT_RULE = 'Экономь лимиты: искать по проекту, читать больше 2–3 файлов, выяснять, где что используется, искать в интернете — поручай субагенту scout (инструмент Task/Agent), он на дешёвой модели Haiku. Сам читай только то, что будешь править.'
const TRIAGE_SYS = `Ты диспетчер команды ИИ-разработчиков. Оцени задачу владельца и ответь СТРОГО одним JSON без текста вокруг.
small — понятная правка, исправление бага, небольшая фича или вопрос по коду: хватит одного исполнителя за один заход, примерно до 3 файлов.
medium — несколько связанных частей: нужен план и 2–3 исполнителя, но обсуждать подход не нужно.
large — новый проект или приложение, крупная фича, архитектура, много файлов, есть что обсудить.
Для small выбери лучшего исполнителя из списка по его силе.
Формат: {"size":"small|medium|large","agent":"id исполнителя","why":"коротко, до 12 слов"}`

const uid = () => Math.random().toString(36).slice(2, 10)
const now = () => new Date().toTimeString().slice(0, 5)
const nowS = () => new Date().toTimeString().slice(0, 8)
export const HN: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', ag: 'Antigravity', ds: 'DeepSeek' }
/** Номер дополнительного агента той же программы: claude2 → «2» */
const numOf = (id: string) => /^(claude|codex|ag|ds)([2-9])$/.exec(id)?.[2] || ''
export const agentName = (a: Agent) => (a.lead ? 'Староста' : a.watch ? 'Дозорный' : HN[a.h] + (numOf(a.id) ? ' ' + numOf(a.id) : ''))
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const plural = (n: number, a: string, b: string, c: string) => (n % 10 === 1 && n % 100 !== 11 ? a : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? b : c)
const handle = (id: string) => (id === 'lead' ? 'староста' : id) // как обращаться в чате: @codex, @ag, @ds, @староста
/** Как можно позвать агента через @ (латиницей и по-русски) */
const ALIAS_BASE: Record<string, string> = { староста: 'lead', старосте: 'lead', lead: 'lead', claude: 'claude', клод: 'claude', codex: 'codex', кодекс: 'codex', ag: 'ag', antigravity: 'ag', gemini: 'ag', джемини: 'ag', ds: 'ds', dsh: 'ds', deepseek: 'ds', дипсик: 'ds' }
// второй, третий… агент той же программы: @claude2, @кодекс2, @gemini3
export const ALIAS: Record<string, string> = new Proxy(ALIAS_BASE, { get: (t, k) => (typeof k !== 'string' ? undefined : t[k] ?? ((m) => (m && t[m[1]] && t[m[1]] !== 'lead' ? t[m[1]] + m[2] : undefined))(/^(.+?)([2-9])$/.exec(k))) })
/** Строка агента «@владелец: вопрос» — вопрос человеку */
const OWNER_RE = /^\s*@(владелец|владельцу|owner|user|пользователь|пользователю)\s*[:,—-]\s*(.+)$/i
/** Роли на одно сообщение: «@codex:критик …». Ключи — как пишет владелец, значение — что это значит для агента */
export const ROLES: Record<string, string> = {
  критик: 'Ты критик: ищи слабые места, ошибки и спорные решения. Конкретно, по важности, и как исправить',
  ревьюер: 'Ты ревьюер кода: проверь корректность, крайние случаи, читаемость и безопасность. Список замечаний по важности',
  архитектор: 'Ты архитектор: думай об устройстве, границах модулей и расширяемости. Предложи структуру, лишний код не пиши',
  тестировщик: 'Ты тестировщик: найди, как это сломать. Проверь крайние случаи, запусти, что можно, опиши шаги воспроизведения',
  дизайнер: 'Ты дизайнер интерфейсов: оцени вид, отступы, типографику и понятность. Результат должен выглядеть дорого и не шаблонно',
  безопасник: 'Ты специалист по безопасности: ищи уязвимости, утечки ключей, небезопасный ввод и права',
  оптимизатор: 'Ты оптимизатор: ищи, где медленно и дорого, предлагай измеримые улучшения',
  объясни: 'Объясни простыми словами, как это устроено и почему, без жаргона'
}
const ROLE_ALIAS: Record<string, string> = { critic: 'критик', reviewer: 'ревьюер', review: 'ревьюер', architect: 'архитектор', tester: 'тестировщик', qa: 'тестировщик', designer: 'дизайнер', design: 'дизайнер', security: 'безопасник', perf: 'оптимизатор', explain: 'объясни' }
const roleOf = (w?: string) => (w ? ROLES[w.toLowerCase()] ? w.toLowerCase() : ROLE_ALIAS[w.toLowerCase()] : undefined)
const MENTION_RE = /@([\p{L}\p{N}_]+)(?::([\p{L}]+))?/gu
// \b в JavaScript не понимает кириллицу, поэтому границы слова — через «не буква» слева и справа
const CHAIN_SPLIT = /\s*[,;.]?\s*(?<![\p{L}\p{N}_])(?:потом|затем|после этого|then)(?![\p{L}\p{N}_])\s*/iu
const DOC_TASK_RE = /(техспек|спецификац|\bспек[уиа]?\b|дайджест|исследован|сравни|отч[её]т|ревью|аудит|документац|readme|\bspec\b|digest|research|review)/
const TABLE_MAX_TALK = 6 // без старосты: сколько реплик подряд агенты могут переговариваться без людей
const QUIET_RE = /^\s*[«"*_]*тихо[»"*_.!]*\s*$/i
const REVIEW_RULE = 'Сверь отчёт с задачей, а не только код: если задача требовала охватить всё («все чаты», «весь проект», «каждый файл»), а отчёт не говорит, сколько из скольки сделано, или охват явно частичный — verdict "fix": пусть доделает или честно напишет охват («прочитано 4 из 40»). Слова «полный», «всё проверено» без цифр и доказательств не принимай на веру. Если исполнитель открывал файлы с секретами (.env, ключи, токены) без нужды для задачи — отметь это в fixes.'
const ASK_RULE ='Если без решения владельца не обойтись (выбор между вариантами, доступ, данные, которых нет в проекте) — спроси его отдельной строкой «@владелец: вопрос [вариант 1 | вариант 2]». Варианты в квадратных скобках по желанию. Вопрос придёт ему в отдельное окно. Спрашивай только по делу, мелочи решай сам.'

// Команды без спроса: чтение, проверки, сборка, запуск node-скриптов проекта
const SAFE_CMDS = ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(ls:*)', 'Bash(dir:*)', 'Bash(node:*)', 'Bash(npm test:*)', 'Bash(npm run test:*)', 'Bash(npm run build:*)', 'Bash(npm run lint:*)', 'Bash(npx tsc:*)', 'Bash(npx vitest:*)', 'Bash(pytest:*)', 'Bash(python -m pytest:*)']
const NO_EDIT = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
/** Команда терминала → понятное действие для строки «кто что делает» (сама команда видна в «Ходе работы») */
function humanCmd(cmd: string, description?: string): string {
  if (description && /[а-яё]/i.test(description)) return short(description.charAt(0).toLowerCase() + description.slice(1), 60)
  const c = cmd.trim()
  const rules: [RegExp, string][] = [
    [/playwright|puppeteer|chromium|msedge|headless/i, 'проверяет страницы в браузере'],
    [/\b(npm|pnpm|yarn)\s+(run\s+)?test|pytest|vitest|jest|selftest|unittest/i, 'запускает тесты'],
    [/\b(npm|pnpm|yarn)\s+(run\s+)?build|electron-vite build|tsc\b|pyinstaller|msbuild|dotnet build/i, 'собирает проект'],
    [/\b(npm|pnpm|yarn)\s+(i|install|add)\b|pip install/i, 'ставит зависимости'],
    [/\b(npm\s+run\s+dev|vite\b|serve\b|http\.server|uvicorn|flask run)/i, 'запускает локальный сервер'],
    [/Get-Counter|Get-Process|CPU|\btop\b|Measure-Command/i, 'замеряет нагрузку'],
    [/\bgit\s+(log|show|blame)/i, 'смотрит историю в git'],
    [/\bgit\s+(diff|status)/i, 'смотрит, что изменилось'],
    [/\bgit\s+(commit|add|tag)/i, 'сохраняет изменения в git'],
    [/\bgit\s+push|gh\s+release|winget/i, 'публикует выпуск'],
    [/graphify/i, 'спрашивает граф проекта'],
    [/Select-String|\bgrep\b|\brg\b|findstr/i, 'ищет в коде'],
    [/Get-ChildItem|\bls\b|\bdir\b|\btree\b|git ls-files/i, 'смотрит, какие есть файлы'],
    [/Get-Content|\bcat\b|\btype\b|\bhead\b|\btail\b|sed -n/i, 'читает файл'],
    [/Remove-Item|\brm\b|rmdir|\bdel\b/i, 'удаляет временные файлы'],
    [/\bpython\b|\bpy\b|\bnode\b/i, 'запускает скрипт для проверки'],
    [/curl|Invoke-WebRequest|Invoke-RestMethod/i, 'обращается к серверу']
  ]
  for (const [re, say] of rules) if (re.test(c)) return say
  return 'выполняет команду'
}
const PHASE_RU: Record<string, string> ={ discuss: 'совещание', planning: 'староста составляет план', working: 'работа по плану', final: 'финальная проверка', done: 'готово', idle: 'ждёт задачу' }
// команды «только посмотреть»: на совещании идут без карточки «Разрешить» (составные тоже, если каждая часть отсюда)
const READ_CLAUDE = ['ls', 'dir', 'cat', 'head', 'tail', 'wc', 'sort', 'uniq', 'grep', 'rg', 'find', 'sed -n', 'tree', 'pwd', 'echo', 'git ls-files', 'git status', 'git log', 'git diff', 'git show', 'git branch', 'graphify query', 'graphify explain', 'graphify path', 'Get-ChildItem', 'Get-Content', 'Select-String', 'Get-Location', 'Measure-Object', 'Select-Object'].flatMap((c) => [`Bash(${c}:*)`, `PowerShell(${c}:*)`]).concat(['mcp__artel_browser', 'Task', 'Agent'])
// то же для Antigravity (его формат правил: command(...))
// шаблон agy — «команда *» (с пробелом); голую команду без аргументов разрешаем отдельно
const AGY_SAFE = ['node', 'npm test', 'npm run', 'npx tsc', 'git status', 'git diff', 'git log', 'Get-ChildItem', 'Get-Content', 'Select-String', 'dir', 'ls', 'cat', 'type'].flatMap((c) => [`command(${c})`, `command(${c} *)`])
const CTX_MAX: Record<string, number> = { claude: 200, codex: 270, ag: 1000, ds: 1000 } // тыс. токенов
const AUTO_CLEAN_TOK = 80 // порог чистого контекста для Claude и Codex, тыс. токенов
const AUTO_CLEAN_AG = 0.7 // для Antigravity и DeepSeek (окно 1 млн) оставляем долю
const cleanLimit = (a: Agent) => (a.h === 'ag' || a.h === 'ds' ? (a.ctxMax || CTX_MAX.ag) * AUTO_CLEAN_AG : AUTO_CLEAN_TOK)
const DESIGN_SKILLS = new Set(['frontend-design', 'epic-design', 'ui-design-system', 'landing-page-generator', 'unslop', 'logo-design', 'dataviz', 'power-design', 'slidecraft', 'make-slide'])
const WEB_TASK_RE = /(сайт|лендинг|страниц|интерфейс|\bui\b|\bux\b|дизайн|вёрстк|верстк|стил|css|html|браузер|browser|скриншот|снимок|экран|компонент|дашборд|кнопк|форм[аыу]|модалк|меню|анимац|шапк[аиу]|подвал|адаптив|мобильн|localhost|frontend|landing|\bpage\b|\bweb\b)/i
const WEB_DEPS_RE = /\b(vite|next|nuxt|astro|svelte|vue|react|react-dom|@angular\/core|solid-js|tailwindcss|webpack|parcel|electron-vite|playwright|@seomator)\b/
const MAP_SKIP = new Set(['node_modules', '.git', 'out', 'dist', 'build', '.next', '.nuxt', '.cache', '.turbo', '__pycache__', '.venv', 'venv', '.artel', '.wrangler', 'coverage', 'target', 'graphify-out'])
const DIFF_MAX_BYTES = 15_360 // до ~15 КБ дифф отдаём старосте прямо в промпте без инструментов
const TRIVIAL_MAX_FILES = 2 // порог «мелочи» на проверке задачи: не больше 2 изменённых файлов
/** Ошибки провайдера/лимита, при которых нет смысла повторять тем же агентом — сразу передаём задачу другому */
const HARD_FAIL_RE = /rate.?limit|quota|limit reached|overloaded|\b429\b|\b529\b|exhausted|usage limit|credit|billing|auth|unauthenticated|login reached/i
const TRIVIAL_MAX_LINES = 40 // порог «мелочи» на проверке задачи: не больше 40 добавленных/удалённых строк
const RISKY_MAX_FILES = 8 // больше 8 файлов — рискованная задача, полное ревью с инструментами
const RISKY_TOPIC_RE = /(вход|логин|парол|авторизац|аутентификац|токен|сесси[ияюей]|ключ|секрет|оплат|платеж|платёж|деньг|биллинг|тариф|подписк|касс|списан|удален|удалит|очистк|сброс|безопасн|прав[ао]\s+доступ|разрешени|\bauth\b|\blogin\b|\bpassword\b|\bsecret\b|\btoken\b|\bjwt\b|\boauth\b|\bpayment\b|\bbilling\b|\bstripe\b|\bcheckout\b|\brefund\b|\bdelete\b|\bdrop\b|\bdestroy\b|\bwipe\b|\bpurge\b|\brm\b|\bsecurity\b|\bpermission\b|\.env\b)/i

function insideRoot(root: string, p: string) {
  const r = path.relative(path.resolve(root), path.resolve(p))
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r))
}

/** Запуск локальной проверочной команды (git, tsc, pytest) с жёстким таймаутом и без окна */
function execOut(cmd: string, args: string[], cwd: string, timeoutMs = 25_000, extraEnv?: Record<string, string>): Promise<{ code: number; out: string; timedOut?: boolean }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 8e6, windowsHide: true, env: extraEnv ? { ...process.env, ...extraEnv } : process.env }, (err: any, stdout, stderr) => {
      const out = ((stdout || '') + (stderr ? (stdout ? '\n' : '') + stderr : '')).trim()
      if (err && (err.killed || err.signal === 'SIGTERM')) return resolve({ code: 124, out, timedOut: true })
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out })
    })
  })
}

/** Запуск фиксированного npm-скрипта проекта (CI=1, чтобы vitest/jest не ждали в режиме наблюдения) */
function runNpmScript(script: 'build' | 'typecheck' | 'test', cwd: string, timeoutMs: number) {
  const env = { CI: '1', FORCE_COLOR: '0' }
  return process.platform === 'win32'
    ? execOut('cmd.exe', ['/d', '/s', '/c', `npm run ${script}`], cwd, timeoutMs, env)
    : execOut('npm', ['run', script], cwd, timeoutMs, env)
}

export const MODES: Record<string, string> = {
  auto: 'Сами решайте: команда обсуждает подход, староста выбирает, как разделить работу и кто кого проверяет',
  one: 'Пишет один, проверяют все: один исполнитель пишет код, остальные ищут ошибки и тестируют',
  split: 'Каждый делает свою часть: задача делится на независимые куски',
  debate: 'Спорят, решает владелец: агенты предлагают варианты и спорят, финальный выбор за владельцем'
}

/** Характер команды: живые сеньоры-друзья, но с высокой планкой качества */
const PERSONA = `Как общаться: ты живой сеньор-разработчик в команде друзей. Пиши в общий чат на «ты», коротко и по-человечески, как в рабочем мессенджере. Если вопрос несложный — болтай как с друзьями: можно пошутить и беззлобно подколоть коллегу («Codex, ты опять пять раз подряд гоняешь node?»), но без грубости и мата. Если вопрос серьёзный — говори серьёзно и по сути.
Планка качества — как у сильного сеньора: думаешь о крайних случаях и удобстве пользователя, пишешь понятный код без лишнего усложнения, проверяешь свою работу, споришь, когда видишь решение лучше, и честно признаёшь, когда коллега прав. Застрял или нужен свежий взгляд — зови коллегу. Помогают тебе — скажи спасибо по-человечески.`

/** Создать агентов для новой комнаты с учётом бюджета */
export function makeAgents(o: StartOptions, ctx: Ctx): Record<string, Agent> {
  const nick = ctx.nick()
  const base = { owner: nick, status: 'idle' as const, doing: 'ждёт задачу', tok: 0, ctx: 0, allowed: [...SAFE_CMDS] }
  const workerModel = o.budget === 'max' ? 'opus' : 'sonnet'
  const workerEffort = o.budget === 'eco' ? 'medium' : o.budget === 'bal' ? 'high' : 'max'
  const agents: Record<string, Agent> = {
    lead: { ...base, allowed: SAFE_CMDS.filter((c) => !c.startsWith('Bash(node')), id: 'lead', h: 'claude', model: 'opus', effort: o.budget === 'eco' ? 'high' : 'max', role: 'староста', lead: true, ctxMax: CTX_MAX.claude }
  }
  if (o.watch && o.workers.length > 0) agents.watch = { ...base, id: 'watch', h: 'claude', model: 'haiku', effort: 'low', role: 'дозорный', watch: true, doing: 'следит за планом', ctxMax: CTX_MAX.claude }
  if (o.workers.includes('claude') && ctx.claude) agents.claude = { ...base, id: 'claude', h: 'claude', model: workerModel, effort: workerEffort, role: 'исполнитель', ctxMax: CTX_MAX.claude }
  if (o.workers.includes('codex') && ctx.codex) agents.codex = { ...base, id: 'codex', h: 'codex', model: '', effort: workerEffort, role: 'исполнитель', ctxMax: CTX_MAX.codex }
  if (o.workers.includes('ag') && ctx.agy) agents.ag = { ...base, id: 'ag', h: 'ag', model: o.budget === 'eco' ? 'gemini-4-carbon-medium' : 'gemini-4-carbon-high', effort: workerEffort, role: 'исполнитель', ctxMax: CTX_MAX.ag }
  if (o.workers.includes('ds') && ctx.ds) agents.ds = { ...base, id: 'ds', h: 'ds', model: o.budget === 'eco' ? 'deepseek-flash' : 'deepseek-v4-pro', effort: workerEffort, role: 'исполнитель', ctxMax: CTX_MAX.ds }
  // дополнительные агенты (кнопка «+»): своя сессия и контекст, настройки — как у первого той же программы
  for (const id of o.workers) {
    const m = /^(claude|codex|ag|ds)([2-9])$/.exec(id)
    if (!m || agents[id] || !(m[1] === 'claude' ? ctx.claude : m[1] === 'codex' ? ctx.codex : m[1] === 'ds' ? ctx.ds : ctx.agy)) continue
    const h = m[1] as Agent['h']
    agents[id] = {
      ...base,
      allowed: [...SAFE_CMDS],
      id,
      h,
      model: h === 'claude' ? workerModel : h === 'codex' ? '' : h === 'ds' ? (o.budget === 'eco' ? 'deepseek-flash' : 'deepseek-v4-pro') : o.budget === 'eco' ? 'gemini-4-carbon-medium' : 'gemini-4-carbon-high',
      effort: workerEffort,
      role: 'исполнитель',
      ctxMax: CTX_MAX[h]
    }
  }
  // модели и усилие, выбранные владельцем на стартовом экране, важнее режима расхода
  for (const [id, m] of Object.entries(o.models || {})) {
    const a = agents[id]
    if (!a || !m) continue
    if (typeof m.model === 'string' && /^[\w.\-]{1,60}$/.test(m.model)) a.model = m.model
    if (m.effort && ['low', 'medium', 'high', 'max'].includes(m.effort)) a.effort = m.effort
  }
  // «Без старосты»: только агенты людей, без старосты и дозорного (следить не за кем — плана нет)
  if (agents.lead.model === 'none') {
    delete agents.lead
    delete agents.watch
    return agents
  }
  // староста на Gemini или DeepSeek: если программа установлена на ПК
  if (/^gemini/.test(agents.lead.model) && ctx.agy) Object.assign(agents.lead, { h: 'ag', ctxMax: CTX_MAX.ag, effort: 'high' })
  else if (/^gemini/.test(agents.lead.model)) agents.lead.model = 'opus'
  if (/^deepseek/.test(agents.lead.model) && ctx.ds) Object.assign(agents.lead, { h: 'ds', ctxMax: CTX_MAX.ds })
  else if (/^deepseek/.test(agents.lead.model)) agents.lead.model = 'opus'
  return agents
}

export class RoomEngine {
  private runs = new Map<string, Run>()
  private inbox = new Map<string, { from: string; text: string; depth: number; onRead?: () => void; onReply?: (r: RunResult) => void }[]>()
  private leadWait: { from: string; text: string; depth: number; onRead?: () => void }[] = []
  private leadChain: Promise<unknown> = Promise.resolve()
  private watchTimer: NodeJS.Timeout | null = null
  private watchChecks = 0
  private cleaning = new Set<string>() // кто сейчас переходит в чистый контекст (защита от повторов)
  private lastClean = new Map<string, number>()
  private launches = new Map<string, number[]>()
  private tableChain: Promise<void> = Promise.resolve() // без старосты: агенты отвечают на сообщение по очереди
  private talkCapNoted = false
  private warned = new Set<string>() // дозорный: о каких файлах уже предупредил в этом шаге
  private watchLastId = ''
  private leadBusy = 0
  private dmChain: Promise<unknown> = Promise.resolve()
  private disposed = false
  private liveTimers = new Map<string, NodeJS.Timeout>()
  private liveAt = new Map<string, number>()
  private reviewPending = new Set<string>()
  private reviewTimer: NodeJS.Timeout | null = null
  private webCache: { val: boolean; at: number } | null = null
  private mapCache: { text: string; at: number } | null = null
  private snapJob: Promise<void> | null = null
  private stepStart = new Map<string, number>()
  private stepBuf = new Map<string, { k: string; text: string }[]>()
  private lastStep = new Map<string, { durMs: number; stepLog: { k: string; text: string }[] }>()

  constructor(public room: Room, private ctx: Ctx) {}

  /* ---------- служебное ---------- */
  private changed() {
    if (this.disposed) return
    this.room.updated = Date.now()
    this.ctx.changed(this.room)
  }
  private msg(m: Omit<Msg, 'id' | 'time'> & { time?: string }): Msg {
    const meta = m.a && (m.t === 'm' || m.t === 'plan' || m.t === 'review' || m.t === 'final') ? this.lastStep.get(m.a) : undefined
    if (meta && m.a) this.lastStep.delete(m.a)
    const full: Msg = {
      id: uid(),
      time: now(),
      ...(meta ? { durMs: meta.durMs, stepLog: meta.stepLog.length ? meta.stepLog : undefined } : {}),
      ...m
    }
    this.room.msgs.push(full)
    this.changed()
    if ((full.t === 'ask' || full.t === 'perm') && !this.disposed) this.ctx.attention(this.room, full)
    return full
  }
  private ev(h: string, ico = 'dot') {
    return this.msg({ t: 'ev', h, ico })
  }
  private tl(e: Omit<TLEvent, 'id' | 'time'>) {
    this.room.tl.unshift({ id: uid(), time: nowS(), ...e })
    if (this.room.tl.length > 400) this.room.tl.length = 400
  }
  private raw(a: string, k: any, s: string) {
    const list = (this.room.raw[a] ||= [])
    list.push({ time: nowS(), k, s: short(s, 2000) })
    if (list.length > 300) list.splice(0, list.length - 300)
  }
  private agent(id: string) {
    return this.room.agents[id]
  }
  private workers() {
    return this.room.members.map((id) => this.agent(id)).filter((a) => a && !a.lead && !a.watch)
  }
  private modelName(a: Agent) {
    return a.h === 'codex' ? a.model || this.ctx.codexModel : a.h === 'ds' ? a.model || this.ctx.dsModel || 'deepseek-flash' : a.model
  }
  private rel(file: string): { f: string; d: string } {
    const base = path.basename(this.room.cwd)
    const abs = path.isAbsolute(file) ? file : path.join(this.room.cwd, file)
    const r = path.relative(this.room.cwd, path.dirname(abs)).replace(/\\/g, '/')
    const outside = r.startsWith('..') || path.isAbsolute(r) || /^[A-Za-z]:/.test(r)
    return { f: path.basename(abs), d: outside ? path.dirname(abs).replace(/\\/g, '/') : r ? `${base}/${r}` : base }
  }
  private relPath(file: string) {
    const abs = path.isAbsolute(file) ? file : path.join(this.room.cwd, file)
    return path.relative(this.room.cwd, abs).replace(/\\/g, '/')
  }

  /* ---------- перевод событий агента в ленту ---------- */
  private clearLive(a?: Agent) {
    if (!a) return
    const t = this.liveTimers.get(a.id)
    if (t) clearTimeout(t)
    this.liveTimers.delete(a.id)
    a.live = undefined
  }

  private onEvent(a: Agent, e: AgentEvent) {
    if (e.k === 'session') {
      a.sessionId = e.id
      return
    }
    if (e.k === 'limits') return this.ctx.setLimits(a.h, e.windows)
    if (e.k === 'partial') {
      // живой текст шага: хвост до ~600 символов, обновление окна не чаще ~4 раз в секунду
      const t = e.text.trim().slice(-600)
      if (!t || t === a.live) return
      a.live = t
      const wait = 250 - (Date.now() - (this.liveAt.get(a.id) || 0))
      if (wait <= 0) {
        this.liveAt.set(a.id, Date.now())
        this.changed()
      } else if (!this.liveTimers.has(a.id)) {
        this.liveTimers.set(
          a.id,
          setTimeout(() => {
            this.liveTimers.delete(a.id)
            this.liveAt.set(a.id, Date.now())
            this.changed()
          }, wait)
        )
      }
      return
    }
    if (e.k === 'text') this.raw(a.id, 'text', e.text)
    else if (e.k === 'think') this.raw(a.id, 'think', e.text)
    else if (e.k === 'tool_result') this.raw(a.id, e.isError ? 'err' : 'result', e.output)
    else if (e.k === 'stderr') this.raw(a.id, 'sys', e.text)
    else if (e.k === 'tool') {
      const t = this.describeTool(e.name, e.input)
      this.raw(a.id, 'tool', t.line)
      if (t.tl) {
        this.tl({ a: a.id, ...t.tl })
        const buf = this.stepBuf.get(a.id)
        if (buf && buf.length < 40) buf.push({ k: t.tl.k, text: t.tl.f })
      }
      if (t.doing) a.doing = t.doing
      if (t.edited) this.checkOwnership(a, t.edited)
    }
    this.changed()
  }

  private describeTool(name: string, input: any): { line: string; doing?: string; tl?: Omit<TLEvent, 'id' | 'time' | 'a'>; edited?: string[] } {
    const fp = input?.file_path || input?.notebook_path || input?.path
    const base = path.basename(this.room.cwd)
    if (name === 'Read' && fp) {
      const r = this.rel(fp)
      return { line: `Read(${r.f})`, doing: `читает ${r.f}`, tl: { k: 'read', ...r } }
    }
    if ((name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') && fp) {
      const r = this.rel(fp)
      return { line: `${name}(${r.f})`, doing: `правит ${r.f}`, tl: { k: 'edit', ...r, diff: makeDiff(r.f, input) }, edited: [this.relPath(fp)] }
    }
    if (name === 'Bash' || name === 'PowerShell') {
      const cmd = String(input?.command || '')
      return { line: `${name}(${short(cmd, 200)})`, doing: humanCmd(cmd, input?.description), tl: { k: 'run', f: short(cmd, 70), d: base, det: input?.description } }
    }
    if (name === 'shell') {
      const cmd = String(input?.command || '').replace(/^"[^"]*powershell\.exe"\s+-Command\s+/i, '').replace(/^"|"$/g, '')
      const m = /(?:Get-Content|cat|type)\s+(?:-Raw\s+)?(?:-LiteralPath\s+)?'?"?([^'"\s|;]+)/i.exec(cmd)
      if (m) {
        const r = this.rel(m[1])
        return { line: `shell: ${short(cmd, 200)}`, doing: `читает ${r.f}`, tl: { k: 'read', ...r } }
      }
      return { line: `shell: ${short(cmd, 200)}`, doing: humanCmd(cmd), tl: { k: 'run', f: short(cmd, 70), d: base } }
    }
    if (name === 'file_change') {
      const ch: any[] = input?.changes || []
      const files = ch.map((c) => c.path).filter(Boolean)
      const r = files[0] ? this.rel(files[0]) : { f: 'файлы', d: base }
      return { line: `file_change: ${files.map((f) => this.rel(f).f).join(', ')}`, doing: `правит ${r.f}`, tl: { k: 'edit', f: files.length > 1 ? `${r.f} и ещё ${files.length - 1}` : r.f, d: r.d, det: ch.map((c) => `${c.kind || 'изменён'}: ${this.relPath(c.path)}`).join('\n') }, edited: files.map((f) => this.relPath(f)) }
    }
    if (name === 'Glob' || name === 'Grep') {
      const q = input?.pattern || ''
      return { line: `${name}(${q})`, doing: `ищет ${short(q, 30)}`, tl: { k: 'search', f: short(q, 60), d: input?.path ? this.rel(input.path + '/x').d : base } }
    }
    if (name === 'WebFetch' || name === 'WebSearch' || name === 'web_search') {
      const q = input?.url || input?.query || ''
      return { line: `${name}(${q})`, doing: 'ищет в интернете', tl: { k: 'search', f: short(q, 60), d: 'интернет' } }
    }
    const bm = /artel_browser__(\w+)/.exec(name) || (name === 'mcp_tool_call' && input?.server === 'artel_browser' ? [, input?.tool] : null)
    if (bm) {
      const act = String(bm[1] || '').replace('browser_', '')
      const what = input?.url || input?.arguments?.url || input?.selector || act
      return { line: `browser: ${act} ${what}`, doing: act === 'screenshot' ? 'смотрит страницу' : `браузер: ${act}`, tl: { k: act === 'screenshot' ? 'check' : 'run', f: short(String(what), 60), d: 'браузер Artel' } }
    }
    if (name === 'browser') return { line: `browser: ${input?.action}`, doing: 'смотрит страницу в браузере', tl: { k: 'run', f: input?.url || input?.action || 'браузер', d: 'браузер агента' } }
    if (name === 'TodoWrite') return { line: 'TodoWrite', doing: 'планирует шаги' }
    if (name === 'Skill') return { line: `Skill(${input?.skill || input?.name || ''})`, doing: `подключает скилл ${input?.skill || ''}`, tl: { k: 'help', f: `скилл ${input?.skill || input?.name || ''}`, d: 'скиллы' } }
    return { line: `${name}(${short(JSON.stringify(input || {}), 160)})`, doing: `работает: ${name}`, tl: { k: 'run', f: name, d: base } }
  }

  /** Дозорный, мгновенная бесплатная проверка: агент правит файлы чужой незавершённой задачи */
  private checkOwnership(a: Agent, files: string[]) {
    if (!this.agent('watch') || a.lead) return
    const mine = this.room.plan.find((t) => t.agent === a.id && t.status === 'work')
    const inProject = files.filter((f) => !f.startsWith('..') && !/^[A-Za-z]:|^\//.test(f))
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\*.*$/, '')
    const owns = (t: Task, f: string) => t.files.some((o) => f === norm(o) || f.startsWith(norm(o).replace(/\/?$/, '/')))
    for (const f of inProject) {
      if (mine && owns(mine, f)) continue
      if (this.warned.has(a.id + ':' + f)) continue
      const other = this.room.plan.find((t) => t.agent !== a.id && (t.status === 'work' || t.status === 'todo') && owns(t, f))
      if (!other) continue
      this.warned.add(a.id + ':' + f)
      const who = agentName(this.agent(other.agent))
      const text = `${agentName(a)}, стоп: ${f} сейчас у ${who} в задаче «${other.title}». Договорись с ним, прежде чем править`
      this.msg({ t: 'watch', a: 'watch', h: text, tag: ['wait', 'вернул к задаче'] })
      this.tl({ a: 'watch', k: 'check', f: agentName(a), d: 'план старосты', det: text })
      this.deliver(a.id, 'watch', `Дозорный: ${f} принадлежит задаче «${other.title}» (${who}). Не правь его сам — напиши «@${handle(other.agent)}: …», если правка нужна.`, 9)
      return
    }
  }

  /* ---------- память команды и чистый контекст ---------- */
  /** Общая память: то, что должен помнить любой агент, начинающий с чистого листа (собирается бесплатно, без ИИ) */
  private teamMemory() {
    const plan = this.room.plan.map((t) => `- ${t.id} [${t.status}] ${agentName(this.agent(t.agent))}: ${t.title}${t.files.length ? ` (файлы: ${t.files.join(', ')})` : ''}${t.report ? ` — отчёт: ${short(t.report.replace(/\s+/g, ' '), 220)}` : ''}`).join('\n')
    const decisions = this.room.msgs
      .filter((m) => (m.t === 'plan' || m.t === 'review' || m.t === 'me') && m.h)
      .slice(-12)
      .map((m) => `- ${m.t === 'me' ? 'Владелец' : 'Староста'}: ${short(m.h.replace(/\s+/g, ' '), 240)}`)
      .join('\n')
    return `Память команды (чат «${this.room.title}»):\n${this.room.notes ? `Итоги совещания: ${this.room.notes}\n` : ''}План:\n${plan || '- пока нет'}\nПоследние решения:\n${decisions || '- пока нет'}`
  }

  /** Перевести агента в чистый контекст: он пишет памятку себе, сессия начинается заново */
  async freshContext(id: string, reason = 'по просьбе владельца', fromLaunch = false): Promise<boolean> {
    const a = this.agent(id)
    if (!a || this.runs.has(id) || this.cleaning.has(id)) return false
    this.cleaning.add(id)
    this.lastClean.set(id, Date.now())
    try {
      if (a.sessionId && !a.watch) {
        a.doing = 'пишет себе памятку'
        // памятка — один ответ без инструментов: дёшево (~3 тыс. токенов у Claude)
        const memoPrompt = 'Мы переводим тебя в чистый контекст, чтобы ты работал быстрее и дешевле. Не вызывай инструменты и ничего не меняй — просто напиши памятку самому себе: что сделано, о чём договорились с командой, важные детали кода и что дальше. 5–12 коротких пунктов, только суть.'
        const r = await this.launch(a, memoPrompt, a.h === 'claude' ? { noTools: true, light: true } : a.h === 'codex' || a.h === 'ds' ? { readOnly: true } : {})
        if (!r.ok || r.killed || !r.text) return false // сессию не теряем, если памятка не получилась
        a.memo = short(r.text.trim(), 3000)
      }
    } finally {
      this.cleaning.delete(id)
    }
    a.sessionId = undefined
    a.ctx = 0
    a.loadedSkills = undefined
    a.lastTaskId = undefined
    a.doing = 'свободен'
    this.ev(`${agentName(a)} перешёл в чистый контекст (${reason}). Памятка и память команды сохранены, он всё помнит`, 'refresh')
    this.tl({ a: id, k: 'plan', f: 'чистый контекст', d: 'память команды', det: a.memo || 'Памятка не понадобилась' })
    this.changed()
    if (!fromLaunch) this.afterWorker(a)
    return true
  }

  /** Начать новую сессию без платной памятки: итоги совещания и отчёты уже есть в teamMemory() */
  private resetSession(a: Agent) {
    a.sessionId = undefined
    a.ctx = 0
    a.needsClean = false
    a.loadedSkills = undefined
    a.lastTaskId = undefined
  }

  /** Есть ли в папке проекта признаки сайта или фронтенда (кэш на 30 с) */
  private isWebProject(): boolean {
    if (this.webCache && Date.now() - this.webCache.at < 30_000) return this.webCache.val
    const cwd = this.room.cwd
    let val = ['index.html', 'public/index.html', 'src/index.html', 'src/renderer/index.html'].some((f) => existsSync(path.join(cwd, f)))
    if (!val && existsSync(path.join(cwd, 'package.json'))) {
      try {
        const raw = readFileSync(path.join(cwd, 'package.json'), 'utf8').slice(0, 20_000)
        val = WEB_DEPS_RE.test(raw)
      } catch {}
    }
    this.webCache = { val, at: Date.now() }
    return val
  }

  /** Нужен ли агенту браузер Artel на этом шаге */
  private wantsBrowser(a: Agent, kind: 'plan' | 'review' | 'final' | 'work' | 'chat' | 'discuss', text = '', skills: Skill[] = []): boolean {
    if (a.watch || a.h === 'ag') return false
    if (a.lead && kind === 'plan') return false
    return WEB_TASK_RE.test(text) || skills.some((s) => DESIGN_SKILLS.has(s.name.toLowerCase())) || this.isWebProject()
  }

  /** Есть ли у исполнителя незавершённая задача (в работе, ждёт ответа/разрешения или на ревью) */
  private hasUnfinishedTask(a: Agent): boolean {
    if (a.lead || a.watch) return false
    return this.room.plan.some((t) => t.agent === a.id && (t.status === 'work' || t.status === 'blocked' || t.status === 'review'))
  }

  /** Чистый контекст по кнопке: староста — в своей очереди, остальные — когда свободны */
  fresh(id: string) {
    if (id === 'lead') this.leadChain = this.leadChain.then(() => this.freshContext('lead')).catch(() => {})
    else if (this.runs.has(id)) this.agent(id) && (this.agent(id).needsClean = true)
    else this.freshContext(id)
  }

  freshAll() {
    for (const id of this.room.members) this.fresh(id)
  }

  /* ---------- запуск агента ---------- */
  private launch(a: Agent, prompt: string, extra: Partial<RunOpts> & { midTask?: boolean } = {}): Promise<RunResult> {
    const { midTask, ...runOpts } = extra
    // автоочистка контекста на 80 тыс. токенов срабатывает только между задачами, а не посреди задачи
    if (a.needsClean && !runOpts.lean && !midTask && !this.cleaning.has(a.id) && !this.room.dm) {
      a.needsClean = false
      const pct = a.ctxMax ? Math.round(((a.ctx || 0) / a.ctxMax) * 100) : 0
      const why = a.ctx ? `контекст ${a.ctx} тыс. токенов${pct ? `, ${pct}%` : ''}` : 'по просьбе владельца'
      return this.freshContext(a.id, why, true).then((ok) =>
        this.launch(a, prompt, ok ? { ...runOpts, resume: undefined, system: runOpts.system ?? (a.lead ? this.leadSystem(a) : this.workerSystem(a)) } : runOpts)
      )
    }
    // на паузе (и после удаления чата) не запускается никто — так никакая петля не переживёт «Стоп»
    if (this.room.paused || this.disposed) return Promise.resolve({ ok: false, text: '', tokens: 0, denials: [], killed: true, error: 'команда на паузе' })
    if (!this.cleaning.has(a.id)) this.warned.clear()
    const bin = a.h === 'codex' ? this.ctx.codex : a.h === 'ag' ? this.ctx.agy : a.h === 'ds' ? this.ctx.ds : this.ctx.claude
    // агент друга запускается на его ПК: своих программ здесь для него не нужно
    const remote = a.owner !== this.ctx.nick() && !!this.room.shared && !!this.ctx.remote
    if (!bin && !remote) return Promise.resolve({ ok: false, text: '', tokens: 0, denials: [], error: `${HN[a.h]} не найден на этом ПК` })
    const access = this.room.access || 'edits'
    const full = access === 'full' && !a.watch
    const mcp = 'mcp' in runOpts ? runOpts.mcp : this.wantsBrowser(a, a.lead ? 'chat' : 'work', prompt) ? this.ctx.mcpFile(this.room.id, a.id) || undefined : undefined
    const hasBr = !!mcp
    const fullTools = hasBr ? FULL_CLAUDE : FULL_CLAUDE.filter((x) => x !== 'mcp__artel_browser')
    const uploadRoot = path.join(os.tmpdir(), 'artel-uploads')
    const opts: RunOpts = {
      cwd: this.room.cwd,
      prompt,
      model: a.model || undefined,
      effort: a.effort,
      resume: a.sessionId,
      allowed: a.h === 'claude' ? (full ? [...fullTools, ...a.allowed] : [...a.allowed, ...(hasBr ? ['mcp__artel_browser'] : []), 'Task', 'Agent']) : a.h === 'ag' ? [...AGY_SAFE, ...a.allowed.filter((x) => x.startsWith('command('))] : undefined,
      askRules: full ? (a.h === 'ag' ? DANGER_AGY : a.h === 'claude' ? DANGER_CLAUDE : undefined) : undefined,
      full,
      network: full,
      readOnly: access === 'ask' && (a.h === 'claude' || a.h === 'ds') ? true : undefined, // «Спрашивать»: правки тоже приходят карточкой
      agents: a.h === 'claude' && !a.watch ? SUBAGENTS : undefined,
      mcp,
      light: !this.room.mcp,
      untrusted: !!this.room.shared,
      // скиллы владельца и приложенные в чат скриншоты лежат вне проекта: разрешаем чтение без лишних карточек
      dirs: [path.join(os.homedir(), '.claude', 'skills'), ...(existsSync(uploadRoot) ? [uploadRoot] : []), ...(full ? [os.tmpdir()] : [])],
      ...runOpts
    }
    // предохранитель от петель: больше 8 запусков одного агента за минуту — команда встаёт на паузу
    const times = (this.launches.get(a.id) || []).filter((t) => Date.now() - t < 60_000)
    times.push(Date.now())
    this.launches.set(a.id, times)
    if (times.length > 8 && !this.room.paused) {
      this.ev(`${agentName(a)} запускался ${times.length} раз за минуту — похоже на петлю. Команда остановлена, чтобы не тратить лимиты`, 'clock')
      this.pause()
      return Promise.resolve({ ok: false, text: '', tokens: 0, denials: [], killed: true, error: 'предохранитель' })
    }
    this.clearLive(a)
    this.stepStart.set(a.id, Date.now())
    this.stepBuf.set(a.id, [])
    a.status = 'work'
    this.room.turn++
    this.raw(a.id, 'me', short(prompt, 1500))
    this.changed()
    const limBefore = (this.ctx.limits?.()?.[a.h]?.windows || []).reduce((m, w) => Math.max(m, w.used), -1)
    const runner = a.h === 'codex' ? runCodex : a.h === 'ag' ? runAgy : a.h === 'ds' ? runDeepSeek : runClaude
    const run = remote ? this.ctx.remote!(this.room, a, opts, (e) => this.onEvent(a, e)) : runner(bin!, opts, (e) => this.onEvent(a, e))
    this.runs.set(a.id, run)
    return run.done.then((r) => {
      this.runs.delete(a.id)
      this.clearLive(a)
      const durMs = Math.max(0, Date.now() - (this.stepStart.get(a.id) || Date.now()))
      const stepLog = (this.stepBuf.get(a.id) || []).slice(0, 40)
      this.stepBuf.delete(a.id)
      if (r.ok && !runOpts.lean) this.lastStep.set(a.id, { durMs, stepLog })
      a.tok = Math.round((a.tok + r.tokens / 1000) * 10) / 10
      if (r.sessionId && !runOpts.fork && !runOpts.lean) a.sessionId = r.sessionId
      if (a.h === 'codex') {
        // Codex сообщает сумму за весь шаг, поэтому настоящий размер контекста берём из его файла сессии
        const c = r.sessionId ? codexContext(r.sessionId) : null
        if (c) (a.ctx = Math.round(c.used / 1000)), (a.ctxMax = Math.round(c.max / 1000))
      } else if (r.ctx) a.ctx = Math.round(r.ctx / 1000)
      a.status = r.killed ? 'stopped' : r.ok ? 'idle' : 'error'
      a.doing = r.killed ? 'остановлен' : r.ok ? 'свободен' : 'ошибка: ' + short(r.error || '', 60)
      if (a.h === 'codex') this.ctx.refreshCodexLimits()
      const limAfter = (this.ctx.limits?.()?.[a.h]?.windows || []).reduce((m, w) => Math.max(m, w.used), -1)
      if (limBefore >= 0 && limAfter > limBefore) {
        const spent = (this.room.limSpent ||= {})
        spent[a.h] = Math.round(((spent[a.h] || 0) + (limAfter - limBefore)) * 10) / 10
      }
      if (!r.ok && !r.killed) this.msg({ t: 'error', a: a.id, h: `${agentName(a)} не смог выполнить шаг: ${short(r.error || 'неизвестная ошибка', 300)}` })
      for (const d of r.denials) this.askPermission(a, d)
      if (this.room.turn >= this.room.max && !this.room.paused) {
        this.ev(`Лимит в ${this.room.max} ходов исчерпан. Команда остановлена и ждёт тебя`, 'clock')
        this.pause()
      }
      this.changed()
      // контекст разросся — помечаем: переход случится перед следующим шагом этого агента (никаких гонок)
      const recently = Date.now() - (this.lastClean.get(a.id) || 0) < 10 * 60_000
      if (r.ok && a.ctx && a.ctx > cleanLimit(a) && !a.watch && !this.cleaning.has(a.id) && !recently && !this.room.dm) a.needsClean = true
      queueMicrotask(() => this.drainInbox(a.id))
      return r
    })
  }

  private askPermission(a: Agent, d: { name: string; input: any }) {
    const fp = d.input?.file_path || d.input?.notebook_path
    const cmd = d.name === 'Bash' || d.name === 'PowerShell' ? String(d.input?.command || '') : fp ? `${d.name}(${this.relPath(fp)})` : `${d.name}(${short(JSON.stringify(d.input || {}), 80)})`
    if (this.room.msgs.some((m) => m.t === 'perm' && m.a === a.id && m.cmd === cmd && m.permState === 'ask')) return
    const where = this.ctx.nick() === a.owner ? 'твоём ПК' : 'ПК ' + a.owner
    this.msg({ t: 'perm', a: a.id, h: cmd ? `Хочу выполнить команду на ${where}. Без подтверждения не запускаю` : `Хотел выполнить команду на ${where}, но ${HN[a.h]} не сообщил, какую. Её видно в его рабочем окне, во вкладке «Терминал»`, cmd, permState: 'ask' })
    this.tl({ a: a.id, k: 'perm', f: short(cmd, 60), d: path.basename(this.room.cwd), det: 'Ждёт разрешения в чате' })
  }

  permission(msgId: string, yes: boolean) {
    const m = this.room.msgs.find((x) => x.id === msgId)
    if (!m || m.permState !== 'ask' || !m.a) return
    m.permState = yes ? 'yes' : 'no'
    const a = this.agent(m.a)
    // правила разрешений у каждой программы свои: Claude — Bash(…), Antigravity — command(…)
    if (yes && m.cmd) {
      const tool = /^(Edit|Write|MultiEdit|NotebookEdit)\(/.exec(m.cmd)?.[1]
      // правка файла: разрешаем этому агенту правки дальше; команда: ровно эту команду
      a.allowed.push(a.h === 'ag' ? `command(${m.cmd})` : tool ? tool : /^\w+\(/.test(m.cmd) ? m.cmd : `Bash(${m.cmd})`, ...(tool === 'Edit' || tool === 'Write' ? ['Edit', 'Write', 'MultiEdit'] : []))
    }
    this.deliver(a.id, 'owner', yes ? `Владелец разрешил: ${m.cmd}. Выполни это и продолжай задачу.` : `Владелец не разрешил: ${m.cmd}. Найди другой способ или напиши старосте.`, 0)
    this.changed()
  }

  /** «Разрешить все»: всё, что сейчас ждёт разрешения в этом чате */
  permAll(owner?: string) {
    // в общем чате каждый разрешает только команды на своём ПК
    for (const m of this.room.msgs) if (m.t === 'perm' && m.permState === 'ask' && (!owner || this.agent(m.a || '')?.owner === owner)) this.permission(m.id, true)
  }

  /** Модель и усилие агента (из окна агента) */
  setAgent(id: string, patch: { model?: string; effort?: string }) {
    const a = this.agent(id)
    if (!a) return
    if (typeof patch.model === 'string' && /^[\w.\-]{0,60}$/.test(patch.model)) a.model = patch.model
    if (patch.effort && ['low', 'medium', 'high', 'max'].includes(patch.effort)) a.effort = patch.effort
    this.changed()
  }
  setMax(max: number) {
    this.room.max = Math.max(Number(max) || 0, this.room.turn + 1)
    this.changed()
  }

  /** Общий чат: друг подключился — его агенты входят в команду (при повторном входе — те же самые) */
/** Агент сделал снимок страницы во встроенном браузере — показываем его в шагах агента */
  shot(agent: string, file: string) {
    if (!this.agent(agent)) return
    this.tl({ a: agent, k: 'check', f: 'снимок страницы', d: 'браузер Artel', shot: file })
    this.changed()
  }

  /** Добавить агента в работающую команду (кнопка «+» в шапке чата). owner — чей ПК: свой или друга в общем чате */
  addAgent(h: string, model: string, effort: string, owner = this.ctx.nick()) {
    if (!['claude', 'codex', 'ag', 'ds'].includes(h) || this.room.dm) return
    if (owner === this.ctx.nick() && !(h === 'codex' ? this.ctx.codex : h === 'ag' ? this.ctx.agy : h === 'ds' ? this.ctx.ds : this.ctx.claude)) return
    const id = ['', '2', '3', '4', '5', '6', '7', '8', '9'].map((n) => h + n).find((x) => !this.room.agents[x])
    if (!id) return
    const a: Agent = { id, h: h as Agent['h'], owner, status: 'idle', doing: 'ждёт задачу', tok: 0, ctx: 0, allowed: [...SAFE_CMDS], model: /^[\w.\-]{0,60}$/.test(model) ? model : '', effort: ['low', 'medium', 'high', 'max'].includes(effort) ? effort : 'medium', role: 'исполнитель', ctxMax: CTX_MAX[h] }
    this.room.agents[id] = a
    this.room.members.push(id)
    this.ev(`В команду добавлен ${agentName(a)} (${this.modelName(a) || 'модель по умолчанию'}${owner !== this.ctx.nick() ? `, ПК ${owner}` : ''}). Позвать: @${handle(id)}`, 'users')
    // староста узнаёт о новом исполнителе, только если команда сейчас работает (иначе лишний ход)
    if (['working', 'planning', 'final'].includes(this.room.phase) && !this.room.paused) this.deliver('lead', 'owner', `В команду добавлен @${handle(id)}: ${agentName(a)} (${this.modelName(a) || 'по умолчанию'}). Если есть работа, которую можно отдать ему параллельно, — добавь задачу в план.`, 0)
    this.changed()
  }

  addPeer(nick: string, harnesses: string[]) {
    const mine = Object.values(this.room.agents).filter((a) => a.owner === nick && !a.lead && !a.watch)
    if (mine.length) return mine
    const added: Agent[] = []
    for (const h of ['claude', 'codex', 'ag'] as const) {
      if (!harnesses.includes(h)) continue
      const id = [2, 3, 4, 5, 6, 7, 8, 9].map((n) => h + n).find((x) => !this.room.agents[x])
      if (!id) continue
      const a: Agent = { id, h, owner: nick, status: 'idle', doing: 'ждёт задачу', tok: 0, ctx: 0, allowed: [...SAFE_CMDS], model: h === 'claude' ? 'sonnet' : h === 'codex' ? '' : 'gemini-4-carbon-medium', effort: 'medium', role: 'исполнитель', ctxMax: CTX_MAX[h] }
      this.room.agents[id] = a
      this.room.members.push(id)
      added.push(a)
    }
    if (added.length) this.ev(`К команде присоединился ${nick}: ${added.map((a) => agentName(a)).join(', ')}. Они работают на его ПК и его подписках`, 'users')
    this.changed()
    return added
  }

  /** Режим доступа чата. В полном доступе сразу разрешается всё ждущее, кроме разрушительного */
  setAccess(access: 'ask' | 'edits' | 'full') {
    this.room.access = access
    this.ev(access === 'full' ? 'Полный доступ: агенты работают без спроса. Удаление папок, git push и подобное по-прежнему спросят у тебя' : access === 'ask' ? 'Доступ «Спрашивать»: правки файлов и команды агенты сначала показывают тебе' : 'Доступ «Правки сами»: файлы правят без спроса, команды — по списку безопасных', 'rules')
    if (access === 'full') for (const m of this.room.msgs) if (m.t === 'perm' && m.permState === 'ask' && m.cmd && !DANGER_RE.test(m.cmd)) this.permission(m.id, true)
    this.changed()
  }

  setMcp(on: boolean) {
    this.room.mcp = on
    this.ev(on ? 'Агенты подключают твои MCP-серверы и плагины. Каждый шаг станет дороже на несколько тысяч токенов' : 'MCP-серверы и плагины выключены: агенты стартуют быстрее и дешевле', 'bolt')
    this.changed()
  }

  /** Тихий режим чата: переписка с другом без ответа агентов (агенты включаются только по @) */
  setQuiet(on: boolean, by?: string) {
    if (this.room.dm || !!this.room.quiet === on) return
    this.room.quiet = on || undefined
    const actor = by && by !== this.ctx.nick() ? `${by}: ` : ''
    this.ev(on ? `${actor}Режим «Только чат»: можно спокойно переписываться, агенты ответят только по @имени` : `${actor}Обычный режим чата: сообщения снова получает команда`, 'chat')
    this.changed()
  }

  /** Изоляция исполнителей в отдельных git worktree */
  setWorktrees(on: boolean) {
    if (this.room.dm) return
    this.room.worktrees = on
    this.ev(on ? 'Изоляция git worktree включена: каждый исполнитель работает в своей ветке, правки вливаются после приёмки' : 'Изоляция git worktree выключена: агенты работают в общей папке проекта', 'git')
    this.changed()
  }

  /** Влить изменения из git worktree обратно в проект после приёмки задачи */
  private async landWorktree(t: Task) {
    if (!t.wtDir || !t.wtBranch) return
    const { wtDir, wtBranch } = t
    t.wtDir = undefined
    t.wtBranch = undefined
    const r = await mergeWorktree(this.room.cwd, wtDir, wtBranch, t.title)
    if (!r.ok && r.error) {
      this.ev(`Ветка ${wtBranch} не влилась автоматически: ${r.error}`, 'git')
    } else if (r.merged) {
      this.tl({ a: t.agent, k: 'check', f: `слияние ${wtBranch}`, d: 'git worktree', det: `Изменения задачи «${t.title}» влиты в основную ветку` })
    }
    this.changed()
  }

  /** Фоновое построение графа знаний Graphify для проекта (0 токенов ИИ) */
  private refreshGraph(force = false) {
    if (!this.room.cwd || this.disposed) return
    this.room.graphStatus = 'building'
    this.changed()
    void ensureGraph(this.room.cwd, force).then((g) => {
      if (this.disposed) return
      this.room.graphStatus = g.ok ? 'ready' : 'error'
      this.changed()
    })
  }

  /* ---------- сообщения агентам, не прерывая их работу ---------- */
  private deliver(to: string, from: string, text: string, depth: number, onRead?: () => void, onReply?: (r: RunResult) => void) {
    const a = this.agent(to)
    if (!a) return
    // на паузе староста не думает: сообщение ждёт «Продолжить», а не теряется
    if (a.lead && this.room.paused) return void this.leadWait.push({ from, text, depth, onRead })
    if (a.lead) return void this.leadTurn(this.leadFollowUp(from, text), depth).then(() => onRead?.())
    const q = this.inbox.get(to) || []
    q.push({ from, text, depth, onRead, onReply })
    this.inbox.set(to, q)
    if (!this.runs.has(to)) this.drainInbox(to)
  }

  private drainInbox(id: string) {
    if (this.room.paused || this.runs.has(id)) return
    const q = this.inbox.get(id)
    if (!q?.length) return
    this.inbox.set(id, [])
    for (const x of q) x.onRead?.()
    const a = this.agent(id)
    const depth = Math.max(...q.map((x) => x.depth))
    const prompt = q.map((x) => `Сообщение от ${this.fromName(x.from)}: ${x.text}`).join('\n\n') + (this.room.noLead ? this.chatSince(id, q.map((x) => x.text)) : '') + '\n\nЕсли сообщение тебе ничего не поручает, ни о чём не спрашивает и не меняет твою задачу (просто к сведению, «спасибо», «жди», обсуждение без тебя) — ответь ровно одним словом ТИХО, ничего не делай и не пиши «понял, жду». Иначе ответь в общий чат (1–3 предложения, по-человечески). Просят помочь — помоги, не трогая чужие файлы без согласования. Меняет твою задачу — сделай. Это ответ владельца на твой вопрос или разрешение — продолжай задачу и в конце коротко отчитайся.'
    this.launch(a, prompt, { system: a.sessionId ? undefined : this.workerSystem(a), midTask: this.hasUnfinishedTask(a) }).then((r) => {
      const waiting = this.room.plan.find((t) => t.agent === id && t.status === 'blocked' && (t.block === 'ask' || t.block === 'perm'))
      if (waiting && r.ok && r.text) waiting.report = r.text
      const asked = r.ok && r.text ? this.postAgentText(a, r.text, depth + 1) : false
      // задача после ответа владельца: остановили — продолжит по «Продолжить», сбой — ждёт, новый вопрос или разрешение — снова ждёт
      if (waiting) {
        if (r.killed) waiting.status = 'work'
        else if (!r.ok) waiting.block = 'error'
        else if (r.denials.length) waiting.block = 'perm'
        else if (asked) waiting.block = 'ask'
      }
      for (const x of q) x.onReply?.(r)
      this.afterWorker(a)
    })
  }

  private fromName(from: string) {
    if (from === 'owner') return `владельца (${this.ctx.nick()})`
    const a = this.agent(from)
    return a ? `${agentName(a)} (${this.modelName(a)})` : from
  }

  /** Опубликовать ответ агента, разослать упоминания «@имя: …» и вынести вопросы владельцу. Вернёт true, если агент спросил владельца */
  private postAgentText(a: Agent, text: string, depth: number, tag?: [string, string]): boolean {
    const asks: string[] = []
    const keep: string[] = []
    for (const line of text.trim().split('\n')) {
      const q = OWNER_RE.exec(line)
      if (q) asks.push(q[2])
      else keep.push(line)
    }
    const clean = keep.join('\n').trim()
    // «ТИХО» — агенту нечего сказать: в чат не пишем, только отметка в «Ходе работы»
    if (QUIET_RE.test(clean)) {
      this.tl({ a: a.id, k: 'msg', f: 'прочитал, без ответа', d: 'чат', det: 'Сообщение было к сведению' })
      return asks.length > 0
    }
    if (clean) this.msg({ t: 'm', a: a.id, h: clean, tag })
    for (const q of asks) this.ask(a.id, q)
    const maxDepth = this.room.noLead ? TABLE_MAX_TALK : 4
    if (depth > maxDepth) {
      // агенты переговариваются слишком долго без людей — останавливаемся и ждём владельца или друга
      if (this.room.noLead && /@[\p{L}\p{N}_]+\s*[:,—-]/u.test(clean) && !this.talkCapNoted) {
        this.talkCapNoted = true
        this.ev(`Агенты обменялись ${TABLE_MAX_TALK} репликами подряд без вас — остановились, чтобы не тратить лимиты. Напишите, что дальше`, 'clock')
      }
      return asks.length > 0
    }
    const re = /@([\p{L}\p{N}_]+)\s*[:,—-]\s*(.+)/gu
    let m: RegExpExecArray | null
    while ((m = re.exec(clean))) {
      const to = ALIAS[m[1].toLowerCase()]
      if (!to || to === a.id || !this.agent(to)) continue
      this.tl({ a: a.id, k: 'msg', f: `сообщение ${agentName(this.agent(to))}`, d: 'чат', det: m[2] })
      this.deliver(to, a.id, m[2].trim(), depth)
    }
    return asks.length > 0
  }

  /* ---------- вопросы владельцу ---------- */
  private openAsk(agentId: string) {
    return this.room.msgs.some((m) => m.t === 'ask' && m.a === agentId && m.askState === 'open')
  }

  /** Агенту нужно решение владельца: карточка в чате и окно «Нужно от тебя». «вопрос [а | б]» — с готовыми вариантами */
  private ask(from: string, question: string, opts?: string[]) {
    let text = question.trim()
    let options = opts?.map(String).filter(Boolean).slice(0, 5)
    const v = /\[([^\]]*\|[^\]]*)\]\s*$/.exec(text)
    if (!options?.length && v) {
      options = v[1].split('|').map((s) => s.trim()).filter(Boolean).slice(0, 5)
      text = text.slice(0, v.index).trim()
    }
    if (!text || this.room.msgs.some((m) => m.t === 'ask' && m.a === from && m.askState === 'open' && m.h === text)) return
    // новый вопрос того же агента заменяет старые неотвеченные: владелец ответил в чате или вопрос устарел
    for (const m of this.room.msgs) if (m.t === 'ask' && m.a === from && m.askState === 'open') m.askState = 'skip'
    this.msg({ t: 'ask', a: from, h: text, askState: 'open', options: options?.length ? options : undefined })
    this.tl({ a: from, k: 'msg', f: 'вопрос владельцу', d: 'чат', det: text })
  }

  /** Владелец ответил на вопрос агента */
  answer(msgId: string, text: string) {
    const m = this.room.msgs.find((x) => x.id === msgId)
    const v = String(text || '').trim()
    if (!m || m.t !== 'ask' || m.askState !== 'open' || !m.a || !v) return
    const a = this.agent(m.a)
    if (!a) return
    m.askState = 'done'
    m.answer = short(v, 4000)
    const reply = this.msg({ t: 'me', h: m.answer, to: [m.a], queued: true, read: `Ответ на вопрос: ${agentName(a)} прочитает после текущего шага` })
    const mark = () => {
      reply.queued = false
      reply.read = `${agentName(a)} прочитал ответ`
      this.changed()
    }
    this.deliver(m.a, 'owner', `Владелец ответил на твой вопрос «${short(m.h, 300)}»: ${m.answer}`, 0, mark)
  }

  /* ---------- скиллы владельца ---------- */
  /** Скиллы под задачу: по смыслу задачи и по выбору старосты. Агент читает SKILL.md и следует ему — это и есть планка качества */
  /** Скиллы под задачу. h — программа агента: скиллы, выключенные для неё в окне «Скиллы», ей не даём */
  private skillsFor(text: string, named: string[] = [], h?: string): Skill[] {
    const t = text.toLowerCase()
    const want = new Set(named.map((s) => s.toLowerCase()))
    const add = (...s: string[]) => s.forEach((x) => want.add(x))
    if (/(сайт|лендинг|страниц|интерфейс|\bui\b|\bux\b|дизайн|вёрстк|верстк|стил|css|анимац|кнопк|экран|компонент|дашборд|frontend|landing|\bpage\b|design|макет|красив)/.test(t)) add('frontend-design', 'epic-design')
    if (/дизайн-систем|design system/.test(t)) add('ui-design-system')
    if (/лендинг|landing|продающ/.test(t)) add('landing-page-generator')
    if (/(переделай|улучши|почисти|освежи).{0,24}(дизайн|вид|интерфейс)|unslop|нейрослоп|шаблонн/.test(t)) add('unslop')
    if (/презентац|слайд|питч|deck|slides/.test(t)) add('power-design', 'slidecraft', 'make-slide')
    if (/логотип|\blogo\b|иконк/.test(t)) add('logo-design')
    if (/график|диаграм|chart|визуализац/.test(t)) add('dataviz')
    if (/баз[аеу] данных|схем[аеу] данных|database|sql/.test(t)) add('database-designer')
    // документ, спека, дайджест, исследование: дизайн-скиллы не нужны, даже если в тексте упомянут интерфейс
    if (DOC_TASK_RE.test(t) && !/(сверстай|вёрстк|верстк|сделай (страниц|экран|интерфейс))/.test(t)) for (const s of ['frontend-design', 'epic-design', 'landing-page-generator', 'unslop']) if (!named.some((n) => n.toLowerCase() === s)) want.delete(s)
    return this.ctx.skills().filter((s) => s.mode !== 'off' && (!h || !s.agents?.length || s.agents.includes(h)) && (s.mode === 'always' || want.has(s.name.toLowerCase())))
  }
  private skillsLine(list: Skill[], a?: Agent) {
    if (!list.length) return ''
    if (a && !a.sessionId) a.loadedSkills = undefined
    const seen = new Set(a?.loadedSkills || [])
    const unread = list.filter((s) => !seen.has(s.name))
    const already = list.filter((s) => seen.has(s.name))
    if (a && unread.length) a.loadedSkills = [...seen, ...unread.map((s) => s.name)]
    if (!unread.length) {
      return `\nСкиллы для этой задачи (${already.map((s) => s.name).join(', ')}) уже прочитаны в этой сессии — файлы SKILL.md заново не читай, просто следуй им.`
    }
    const remote = !!a && a.owner !== this.ctx.nick()
    const note = already.length ? `\n(Уже прочитаны в этой сессии, повторно не читай: ${already.map((s) => s.name).join(', ')}.)` : ''
    return remote
      ? `\nСкиллы для этой задачи (у тебя в ~/.claude/skills/<имя>/SKILL.md; какого нет — пропусти). Перед работой прочитай каждый целиком и следуй ему:\n${unread.map((s) => `- ${s.name}`).join('\n')}${note}`
      : `\nСкиллы владельца для этой задачи. Перед работой прочитай каждый файл целиком и следуй ему — это обязательная планка качества:\n${unread.map((s) => `- ${s.name}: ${s.path}`).join('\n')}${note}`
  }

  /** Бесплатная карта проекта в Node: дерево файлов, package.json, шапка README и наличие графа Graphify */
  private async projectMap(): Promise<string> {
    if (this.mapCache && Date.now() - this.mapCache.at < 120_000) return this.mapCache.text
    const cwd = this.room.cwd
    const lines: string[] = []
    let extraCount = 0
    const walk = async (rel: string, depth: number) => {
      if (depth > 4) return
      let entries: import('node:fs').Dirent[] = []
      try {
        entries = await fsp.readdir(path.join(cwd, rel), { withFileTypes: true })
      } catch {
        return
      }
      const filtered = entries
        .filter((e) => !MAP_SKIP.has(e.name) && (!e.name.startsWith('.') || e.name === '.env.example'))
        .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
      for (const e of filtered) {
        const r = rel ? `${rel}/${e.name}` : e.name
        if (lines.length >= 200) {
          extraCount++
          continue
        }
        lines.push(e.isDirectory() ? `${r}/` : r)
        if (e.isDirectory()) await walk(r, depth + 1)
      }
    }
    await walk('', 0)

    const sections: string[] = []
    if (lines.length) {
      sections.push(`Файлы проекта (${lines.length}${extraCount ? `, ещё ~${extraCount} скрыто` : ''}):\n${lines.join('\n')}`)
    }
    const pkgPath = path.join(cwd, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8'))
        const scripts = Object.entries(pkg.scripts || {}).slice(0, 12).map(([k, v]) => `${k}: ${short(String(v), 70)}`).join('; ')
        const deps = Object.keys(pkg.dependencies || {}).slice(0, 25).join(', ')
        const devDeps = Object.keys(pkg.devDependencies || {}).slice(0, 20).join(', ')
        const info = [pkg.name && `имя: ${pkg.name}`, scripts && `скрипты: ${scripts}`, deps && `зависимости: ${deps}`, devDeps && `dev: ${devDeps}`].filter(Boolean).join('\n')
        if (info) sections.push(`package.json:\n${info}`)
      } catch {}
    }
    const readme = ['README.md', 'readme.md', 'README.txt'].map((f) => path.join(cwd, f)).find((p) => existsSync(p))
    if (readme) {
      try {
        const raw = await fsp.readFile(readme, 'utf8')
        const head = raw.split(/\r?\n/).map((l) => l.trimEnd()).filter((l, i, a) => l || a[i - 1]).slice(0, 18).join('\n')
        if (head.trim()) sections.push(`Начало README:\n${short(head.trim(), 1200)}`)
      } catch {}
    }
    if (existsSync(path.join(cwd, 'graphify-out', 'graph.json'))) {
      sections.push('Граф кода: есть graphify-out/graph.json — для вопросов об устройстве, архитектуре и связях модулей сначала вызывай «graphify query "..."», «graphify explain "..."» или «graphify path "A" "B"» вместо обхода файлов вручную.')
    }
    const text = sections.join('\n\n')
    this.mapCache = { text, at: Date.now() }
    return text
  }

  /* ---------- староста ---------- */
  /** Относительная цена одного хода агента по выбранной владельцем модели и мощности */
  private turnCostLabel(a: Agent): 'дорогой' | 'средний' | 'дешёвый' {
    const m = (this.modelName(a) || '').toLowerCase()
    const eff = (a.effort || 'medium').toLowerCase()
    if (/(?:^|[-_])(haiku|mini|flash)(?:$|[-_])/.test(m)) return 'дешёвый'
    if (a.h === 'ag') return /high/.test(m) ? 'дорогой' : 'средний'
    if (/opus/.test(m) || eff === 'max') return 'дорогой'
    if (eff === 'low') return 'дешёвый'
    if ((a.h === 'codex' || a.h === 'ds') && eff === 'high') return 'дорогой'
    return 'средний'
  }

  private formatReset(ts: number): string {
    if (!ts) return ''
    const min = Math.max(0, Math.round((ts * 1000 - Date.now()) / 60_000))
    if (min < 60) return `, сброс через ${min} мин`
    if (min < 2880) return `, сброс через ${Math.round(min / 60)} ч`
    return `, сброс через ${Math.round(min / 1440)} дн`
  }

  /** Короткая сводка лимитов подписок для старосты (без выдумывания цифр, если данных нет) */
  private limitsSummary(): string {
    const all = this.ctx.limits?.() || {}
    const present = new Set<string>(['claude', 'codex', 'ag', 'ds'].filter((h) => (h === 'claude' ? !!this.ctx.claude : h === 'codex' ? !!this.ctx.codex : h === 'ds' ? !!this.ctx.ds : !!this.ctx.agy)))
    for (const a of Object.values(this.room.agents)) if (!a.watch) present.add(a.h)
    const order = (['claude', 'codex', 'ag', 'ds'] as const).filter((h) => present.has(h))
    if (!order.length) return 'нет данных'
    return order
      .map((h) => {
        const l = all[h]
        if (!l || !Array.isArray(l.windows) || !l.windows.length) return `- ${HN[h]}: нет данных`
        const wins = l.windows
          .map((w) => {
            const u = Math.round(w.used)
            const flag = u >= 100 ? ' [ЛИМИТ ИСЧЕРПАН]' : u >= 80 ? ' [осталось мало]' : ''
            return `${w.name}: использовано ${u}%${this.formatReset(w.resetsAt)}${flag}`
          })
          .join('; ')
        return `- ${HN[h]}${l.plan ? ` (${l.plan})` : ''}: ${wins}`
      })
      .join('\n')
  }

  private teamList(exceptId?: string) {
    const list = this.workers().filter((a) => a.id !== exceptId)
    if (!list.length) return '- пока никого (чат начат только со старостой; владелец может добавить исполнителей позже)'
    return list
      .map((a) => {
        const eff = a.h === 'ag' ? '' : `, усилие ${a.effort || 'medium'}`
        const cost = `, ход ${this.turnCostLabel(a)}`
        const own = a.owner !== this.ctx.nick() ? `, ПК ${a.owner}` : ''
        const spec = a.h === 'codex' ? 'аккуратная логика, тесты, точные правки' : a.h === 'ag' ? 'Gemini: сильный в интерфейсах, вёрстке и проверке в браузере' : a.h === 'ds' ? 'DeepSeek: быстрый код, алгоритмы, разбор ошибок и снимков' : 'архитектура, интерфейсы, крупные изменения'
        return `- @${handle(a.id)}: ${agentName(a)} (${this.modelName(a) || 'по умолчанию'}${eff}${cost}${own}) — ${spec}`
      })
      .join('\n')
  }

  private leadSystem(a: Agent) {
    const graphHint = existsSync(path.join(this.room.cwd, 'graphify-out', 'graph.json')) ? 'В проекте есть graphify-out/graph.json: по архитектуре и связям модулей сначала спрашивай graphify query.\n' : ''
    const soloHint = !this.workers().length ? 'Сейчас в чате нет исполнителей — только ты и владелец: читай нужные файлы (сам ничего не меняй), обсуждай задачу и план, а поле "tasks" оставляй пустым [], пока владелец не добавит агентов в команду.\n' : ''
    return `Ты — староста артели в приложении Artel: тимлид команды ИИ-агентов-разработчиков в общем чате. Владелец: ${this.ctx.nick()}.
Исполнители:
${this.teamList()}
Лимиты подписок (исполнители создают ~90% расхода токенов, староста ~10%; где написано «нет данных» — сам цифры не выдумывай):
${this.limitsSummary()}
${this.agent('watch') ? 'Есть дозорный (дешёвая модель): он следит, чтобы исполнители не уходили от плана.\n' : ''}${graphHint}${soloHint}Твоя работа: разбить задачу на части, раздать по силам, проверять результат и принимать работу. Сам код не пишешь и файлы не меняешь.
Правила раздачи задач и экономии лимитов:
- работу, где важна точность (архитектура, сложная логика, безопасность), давай сильным исполнителям; рутину (тексты, переименования, мелкие правки, тесты по образцу, документацию) — тем, у кого ход дешевле;
- если у подписки использовано больше ~80% окна — давай этой программе меньше и проще, остальное другим; если лимит исчерпан (100%) — не назначай ей задач и напиши владельцу одной строкой, почему;
- не создавай задач-проверок, которые дублируют автопроверку сборки и тестов;
- модели и мощность никому не меняй — только распределяй задачи; ${SCOUT_RULE}
Каждой задаче назначай файлы или папки, которые меняет только её исполнитель, — так все работают параллельно без конфликтов. Зависимости указывай в "after".
Порядок работы:
- если результат зависит от выбора владельца (платно или бесплатно, какой сервис, какой вариант) — сначала спроси и дождись ответа, только потом раздавай задачу; не делай работу «на всякий случай», которую придётся переписывать;
- исполнителю пиши через "to" только когда поручаешь, спрашиваешь или меняешь его задачу; не шли «принял, жди», «спасибо» и пересказы для сведения — каждое сообщение будит агента и тратит его ход;
- одну и ту же просьбу владельцу (записи, ключи, файлы) не повторяй, пока она висит открытым вопросом: напомни один раз в итоговом сообщении;
- в итоговом сообщении владельцу пиши, что готово, что НЕ сделано и почему, и что нужно от него.
Если без решения владельца не обойтись (выбор, доступ, данные, которых нет в проекте) — добавь в ответ поле "ask": {"text":"вопрос","options":["вариант 1","вариант 2"]}. Вопрос придёт ему в отдельное окно. Спрашивай только по делу, мелочи решай сам.
Скиллы владельца (исполнители читают их перед работой): ${this.ctx.skills().filter((s) => s.mode !== 'off').map((s) => s.name).join(', ') || 'нет'}. В задаче можно указать "skills":["имя"]. Для сайтов и интерфейсов всегда frontend-design и epic-design: результат должен выглядеть дорого, а не шаблонно.
${PERSONA}${a.memo ? `\n\nТвоя памятка из прошлого контекста:\n${a.memo}\n\n${this.teamMemory()}` : ''}`
  }

  private leadTurn<T>(prompt: string, depth = 0, kind: 'plan' | 'follow' | 'review' | 'final' = 'follow', tasks?: Task | Task[], runExtra: Partial<RunOpts> = {}): Promise<T | void> {
    const list = Array.isArray(tasks) ? tasks : tasks ? [tasks] : []
    const job = this.leadChain.then(async () => {
      if (this.room.paused) return
      const lead = this.agent('lead')
      if (!lead) return
      lead.doing = kind === 'plan' ? 'составляет план' : kind === 'review' ? (list.length > 1 ? `проверяет ${list.length} задачи` : `проверяет «${list[0]?.title || ''}»`) : kind === 'final' ? 'финальная проверка' : 'читает сообщения'
      this.leadBusy++
      try {
        // на планировании и лёгком inline-ревью браузер старосте не подключаем; на рискованном ревью сайта и приёмке — подключаем
        const useBr = !runExtra.noTools && this.wantsBrowser(lead, kind === 'final' ? 'final' : kind === 'follow' ? 'chat' : kind, prompt)
        const mcp = 'mcp' in runExtra ? runExtra.mcp : useBr ? this.ctx.mcpFile(this.room.id, lead.id) || undefined : undefined
        // староста код не пишет: у Claude правки запрещены, Antigravity и DeepSeek работают в режиме только чтения
        let r = await this.launch(lead, prompt, { system: lead.sessionId ? undefined : this.leadSystem(lead), disallowed: NO_EDIT, mcp, ...(lead.h === 'ag' || lead.h === 'ds' ? { readOnly: true } : {}), ...runExtra })
        if (r.killed) {
          // прервали (пауза или «Прервать и ответить»): проверку повторим, когда можно
          if (kind === 'review' && list.length && !this.room.paused) setTimeout(() => list.forEach((t) => t.status === 'review' && this.review(t)), 0)
          return
        }
        let j = r.ok ? parseJSON(r.text) : null
        if (!j && r.ok && kind !== 'follow') {
          r = await this.launch(lead, 'Ответь строго одним JSON-объектом по формату из предыдущего сообщения, без текста вокруг.', { disallowed: NO_EDIT, mcp: undefined, noTools: true, light: true, midTask: true })
          j = r.ok ? parseJSON(r.text) : null
        }
        if (!j) {
          if (r.text) this.msg({ t: 'm', a: 'lead', h: r.text.trim() })
          if (kind !== 'follow') {
            this.ev('Староста ответил не по формату дважды. Команда на паузе: нажми «Продолжить», и он попробует ещё раз', 'clock')
            this.pause()
          }
          return
        }
        return this.handleLead(kind, j, depth, list) as T
      } finally {
        this.leadBusy--
      }
    })
    this.leadChain = job.catch(() => {})
    return job
  }

  private leadFollowUp(from: string, text: string) {
    const ws = this.workers()
    const roster = `Исполнители в команде сейчас:\n${this.teamList()}\nЛимиты подписок:\n${this.limitsSummary()}`
    const planHint = !ws.length
      ? 'Исполнители ещё не добавлены — ответь владельцу по сути и оставь "tasks": [].'
      : !this.room.plan.length
        ? 'Если владелец просит начать работу — составь задачи в "tasks" (id, title, agent, files, details, after, skills) и коротко объясни распределение в "say".'
        : ''
    return `Сообщение от ${this.fromName(from)}: «${text}»
${roster}${planHint ? `\n${planHint}` : ''}
Ответь СТРОГО одним JSON-объектом:
{"say":"ответ в общий чат (1–3 предложения, по-человечески)","tasks":[новые задачи в том же формате, если нужны, иначе []],"to":[{"agent":"id","text":"что передать исполнителю"}],"ask":{"text":"вопрос владельцу — только если без него никак","options":["вариант"]} или не указывай}`
  }

  private handleLead(kind: string, j: any, depth: number, tasks: Task[] = []) {
    if (kind === 'review' && tasks.length) {
      const items: any[] = Array.isArray(j.reviews) ? j.reviews : []
      for (let idx = 0; idx < tasks.length; idx++) {
        const task = tasks[idx]
        const rv = items.find((x) => x && String(x.task) === task.id) || items[idx] || j
        const ok = rv?.verdict === 'ok'
        const wantReassign = rv?.verdict === 'reassign' || (typeof rv?.reassign === 'string' && rv.reassign)
        const fixes = Array.isArray(rv?.fixes) ? rv.fixes.map(String) : []
        const say = String(rv?.say || (ok ? 'Принимаю.' : wantReassign ? 'Передаю задачу другому исполнителю.' : 'Нужны правки.'))
        this.msg({ t: 'review', a: 'lead', h: say, verdict: ok ? 'ok' : 'fix', fixes, task: task.id })
        this.tl({ a: 'lead', k: 'check', f: `задачу «${short(task.title, 40)}»`, d: 'план старосты', det: ok ? 'Принято' : fixes.join('\n') || say })
        const curWorker = this.agent(task.agent)
        if ((wantReassign || (!ok && task.fixes >= 2)) && curWorker && this.handoffTask(task, curWorker, say, typeof rv?.reassign === 'string' ? rv.reassign : typeof rv?.agent === 'string' ? rv.agent : undefined)) {
          continue
        }
        if (ok || task.fixes >= 2) {
          task.status = 'done'
          if (curWorker) curWorker.lastTaskId = task.id
          void this.landWorktree(task)
        } else {
          task.fixes++
          task.status = 'work'
          const fixList = (fixes.length ? fixes : [say]).join('\n- ')
          if (this.runs.has(task.agent)) this.deliver(task.agent, 'lead', `Вернул задачу на доработку:\n- ${fixList}`, 0)
          else this.runTask(task, `Староста вернул задачу на доработку:\n- ${fixList}\nИсправь и коротко отчитайся.`)
        }
      }
      this.changed()
      return this.dispatch()
    }
    if (kind === 'final') {
      const fixes: any[] = Array.isArray(j.fixes) ? j.fixes : []
      if (!j.ok && fixes.length && this.room.plan.length < 14) {
        this.msg({ t: 'm', a: 'lead', h: String(j.say || 'Нашёл, что доделать.') })
        for (const f of fixes) this.addTask({ title: short(String(f.text || f), 60), agent: f.agent, details: String(f.text || f), files: f.files || [] })
        this.room.phase = 'working'
        return this.dispatch()
      }
      const done = this.room.plan.filter((t) => t.status === 'done').length
      const tok = Object.values(this.room.agents).reduce((s, a) => s + a.tok, 0)
      this.msg({ t: 'final', a: 'lead', h: String(j.say || 'Работа принята.'), tasks: this.room.plan.map((p) => p.id), stats: [[`${done}/${this.room.plan.length}`, 'задач принято'], [String(this.room.turn), 'ходов'], [`${Math.round(tok)} тыс.`, 'токенов за чат']] })
      this.room.phase = 'done'
      this.stopWatch()
      this.refreshGraph(true)
      for (const a of Object.values(this.room.agents)) if (a.status !== 'error') (a.status = 'idle'), (a.doing = 'свободен')
      return this.changed()
    }
    const beforePlan = this.room.plan.length
    for (const t of Array.isArray(j.tasks) ? j.tasks : []) this.addTask(t)
    const added = this.room.plan.length - beforePlan
    const showPlanCard = (kind === 'plan' && this.room.plan.length > 0) || (kind === 'follow' && beforePlan === 0 && added > 0)
    if (j.say) this.msg({ t: showPlanCard ? 'plan' : 'm', a: 'lead', h: String(j.say), tasks: showPlanCard ? this.room.plan.map((p) => p.id) : undefined })
    if (j.ask) {
      this.ask('lead', String(typeof j.ask === 'string' ? j.ask : j.ask.text || ''), Array.isArray(j.ask?.options) ? j.ask.options : undefined)
      return this.changed()
    }
    for (const x of Array.isArray(j.to) ? j.to : []) if (x?.agent && x?.text && this.agent(x.agent)) this.deliver(x.agent, 'lead', String(x.text), depth + 1)
    if (kind === 'plan') {
      if (!this.room.plan.length) {
        this.room.phase = 'idle'
        if (!j.ask && this.workers().length > 0) this.ev('Староста не стал делить работу на задачи. Напиши ему, что сделать, и он составит план', 'flow')
        return this.changed()
      }
      this.room.phase = 'working'
      this.startWatch()
    } else if (added > 0 && (this.room.phase === 'idle' || this.room.phase === 'done')) {
      this.room.phase = 'working'
      this.startWatch()
    }
    this.dispatch()
  }

  private addTask(t: any) {
    const ws = this.workers().map((a) => a.id)
    const agent = ws.includes(t.agent) ? t.agent : ws[this.room.plan.length % ws.length]
    if (!agent) return
    this.room.plan.push({
      id: t.id && !this.room.plan.some((p) => p.id === t.id) ? String(t.id) : 't' + (this.room.plan.length + 1),
      title: String(t.title || 'Задача'),
      agent,
      files: Array.isArray(t.files) ? t.files.map(String) : [],
      details: String(t.details || t.title || ''),
      after: Array.isArray(t.after) ? t.after.map(String) : [],
      status: 'todo',
      fixes: 0,
      skills: Array.isArray(t.skills) ? t.skills.map(String).slice(0, 6) : undefined
    })
    this.changed()
  }

  /** Запустить всё, что можно делать прямо сейчас (параллельно, с одним общим снимком на волну) */
  private dispatch() {
    if (this.room.paused || this.openAsk('lead')) return
    const plan = this.room.plan
    const starting: Task[] = []
    const taken = new Set<string>()
    for (const t of plan) {
      if (t.status !== 'todo') continue
      if (this.agent(t.agent)?.status === 'stopped') continue
      if (t.after.some((id) => plan.find((p) => p.id === id && p.status !== 'done'))) continue
      if (taken.has(t.agent) || this.runs.has(t.agent) || plan.some((p) => p.agent === t.agent && (p.status === 'work' || p.status === 'review') && p !== t)) continue
      t.status = 'work'
      taken.add(t.agent)
      starting.push(t)
    }
    // зависимости по кругу или на несуществующую задачу: когда все стоят, запускаем первую ждущую
    if (!starting.length && !this.runs.size && !this.leadBusy && !plan.some((t) => t.status === 'work' || t.status === 'review')) {
      const stuck = plan.find((t) => t.status === 'todo' && this.agent(t.agent)?.status !== 'stopped')
      if (stuck && !this.runs.has(stuck.agent)) {
        stuck.after = []
        stuck.status = 'work'
        starting.push(stuck)
      }
    }
    if (starting.length) {
      const label =
        starting.length === 1
          ? `до «${short(starting[0].title, 50)}» (${agentName(this.agent(starting[0].agent))})`
          : `до шага (${starting.length} ${plural(starting.length, 'задача', 'задачи', 'задач')}: ${short(starting.map((t) => t.title).join(', '), 45)})`
      const snap = this.checkpoint(label)
      for (const t of starting) this.runTask(t, undefined, snap)
    }
    if (plan.length > 0 && plan.every((t) => t.status === 'done') && this.room.phase === 'working' && this.room.quick) {
      // мелкая задача: итог без финальной проверки старостой
      const tok = Object.values(this.room.agents).reduce((s, a) => s + a.tok, 0)
      const a = this.agent(this.room.quick)
      this.msg({ t: 'final', a: a.id, h: 'Готово. Если нужно доработать — пиши сюда, отвечу я. Для большой доработки позови @староста', stats: [['1', 'исполнитель'], [String(this.room.turn), plural(this.room.turn, 'ход', 'хода', 'ходов')], [`${Math.round(tok)} тыс.`, 'токенов за чат']] })
      this.room.phase = 'done'
      for (const x of Object.values(this.room.agents)) if (x.status !== 'error') (x.status = 'idle'), (x.doing = 'свободен'), this.clearLive(x)
      return this.changed()
    }
    if (plan.length > 0 && plan.every((t) => t.status === 'done') && this.room.phase === 'working') {
      this.room.phase = 'final'
      void this.finalCheck()
    }
    this.changed()
  }

  /** Проверка типов TypeScript (если в проекте есть tsconfig.json), с таймаутом и уважением к режиму «Спрашивать» */
  private async runTypecheck(): Promise<{ ok: boolean; text: string } | null> {
    if ((this.room.access || 'edits') === 'ask') return null
    const cwd = this.room.cwd
    if (!existsSync(path.join(cwd, 'tsconfig.json'))) return null
    const localTsc = path.join(cwd, 'node_modules', 'typescript', 'bin', 'tsc')
    const r = existsSync(localTsc)
      ? await execOut(process.execPath, [localTsc, '--noEmit', '--pretty', 'false'], cwd, 25_000, { ELECTRON_RUN_AS_NODE: '1' })
      : process.platform === 'win32'
        ? await execOut('cmd.exe', ['/d', '/s', '/c', 'npx tsc --noEmit --pretty false'], cwd, 25_000)
        : await execOut('npx', ['tsc', '--noEmit', '--pretty', 'false'], cwd, 25_000)
    if (r.code === 0) return { ok: true, text: 'Проверка типов (tsc --noEmit): ошибок нет.' }
    if (r.timedOut) return { ok: false, text: 'Проверка типов (tsc --noEmit): превышен таймаут 25 с.' }
    return { ok: false, text: `Проверка типов (tsc --noEmit) нашла ошибки:\n${short(r.out || 'код ' + r.code, 3000)}` }
  }

  /** Есть ли в этом чате запущенный предпросмотр или dev-сервер, папку которого может перезаписать сборка */
  private hasActivePreview(): boolean {
    if (existsSync(path.join(this.room.cwd, '.next', 'dev'))) return true
    return this.room.tl.some(
      (e) =>
        e.d === 'браузер Artel' ||
        e.d === 'браузер агента' ||
        (e.k === 'run' && /\b(npm\s+run\s+dev|pnpm\s+dev|yarn\s+dev|next\s+dev|vite(?:\s|$)|nuxt\s+dev|astro\s+dev|npx\s+serve|http\.server)\b/i.test(e.f))
    )
  }

  /** Проверка сборки и тестов проекта перед финальной приёмкой (с уважением к «Спрашивать» и предпросмотру) */
  private async verifyBuildAndTests(): Promise<{ ok: boolean; ran: string[]; note: string }> {
    if ((this.room.access || 'edits') === 'ask') {
      return { ok: true, ran: [], note: 'Автопроверка сборки и тестов пропущена: в чате выбран режим доступа «Спрашивать».' }
    }
    const cwd = this.room.cwd
    const ran: string[] = []
    const notes: string[] = []
    const lead = this.agent('lead')
    if (lead) lead.doing = 'проверяет сборку и тесты…'
    this.tl({ a: 'lead', k: 'check', f: 'Проверяю сборку и тесты…', d: path.basename(cwd) })
    this.changed()

    const pkgPath = path.join(cwd, 'package.json')
    if (existsSync(pkgPath)) {
      let scripts: Record<string, string> = {}
      try {
        scripts = JSON.parse(await fsp.readFile(pkgPath, 'utf8')).scripts || {}
      } catch {}
      const buildCmd = String(scripts.build || '')
      const previewConflict = !!buildCmd && this.hasActivePreview() && /\b(vite\s+build|next\s+build|nuxt\s+build|astro\s+build|electron-vite\s+build)\b/i.test(buildCmd)
      if (previewConflict) {
        notes.push('Сборка (npm run build) пропущена: работает предпросмотр, чтобы не перезаписать выходную папку.')
      }
      if (buildCmd && !/--watch|\bdev\b/i.test(buildCmd) && !previewConflict) {
        const b = await runNpmScript('build', cwd, 90_000)
        ran.push('npm run build')
        if (b.code !== 0) return { ok: false, ran, note: `Сборка (npm run build) завершилась с ошибкой:\n${short(b.out, 3000)}` }
      } else if (scripts.typecheck) {
        const tc = await runNpmScript('typecheck', cwd, 45_000)
        ran.push('npm run typecheck')
        if (tc.code !== 0) return { ok: false, ran, note: `Проверка типов (npm run typecheck) нашла ошибки:\n${short(tc.out, 3000)}` }
      } else {
        const tc = await this.runTypecheck()
        if (tc) {
          ran.push('tsc --noEmit')
          if (!tc.ok) return { ok: false, ran, note: tc.text }
        }
      }
      if (scripts.test && !/no test specified/i.test(scripts.test) && !/--watch/i.test(scripts.test)) {
        const t = await runNpmScript('test', cwd, 90_000)
        ran.push('npm test')
        if (t.code !== 0) return { ok: false, ran, note: `Тесты (npm test) не прошли:\n${short(t.out, 3000)}` }
      }
      return { ok: true, ran, note: notes.join('\n') }
    }
    const tc = await this.runTypecheck()
    if (tc) {
      ran.push('tsc --noEmit')
      if (!tc.ok) return { ok: false, ran, note: tc.text }
    }
    if (existsSync(path.join(cwd, 'pytest.ini')) || existsSync(path.join(cwd, 'conftest.py'))) {
      const py = process.platform === 'win32' ? 'python' : 'python3'
      const t = await execOut(py, ['-m', 'pytest', '-q'], cwd, 60_000)
      ran.push('pytest')
      if (t.code !== 0) return { ok: false, ran, note: `Тесты (pytest) не прошли:\n${short(t.out, 3000)}` }
    }
    return { ok: true, ran, note: notes.join('\n') }
  }

  /** Финальная проверка: пропуск хода старосты разрешён только для некрупных не-веб задач с реальной автопроверкой */
  private async finalCheck() {
    const plan = this.room.plan
    let audit = ''
    let auditRes: AuditResult | null = null
    // аудит не больше двух раз за чат: исходный и после исправлений
    if ((this.room.audited || 0) < 2) {
      auditRes = await this.runAudit(undefined, true)
      if (auditRes?.ok) {
        this.room.audited = (this.room.audited || 0) + 1
        audit = `\n${auditBrief(auditRes)}\nЕсли оценка ниже 85 и проблемы реальные для этого сайта — добавь в "fixes" исправления исполнителям (метатеги, заголовки, доступность, превью для соцсетей, тексты). Мелочи не дроби.`
      }
    }
    if (this.room.paused || this.room.phase !== 'final') return

    const allFirstTry = plan.every((t) => (t.fixes || 0) === 0)
    const auditClean = !auditRes || (auditRes.ok && auditRes.score >= 85 && auditRes.issues.length === 0)
    const verify = await this.verifyBuildAndTests()
    if (this.room.paused || this.room.phase !== 'final') return

    const hasDesignTask = plan.some(
      (t) =>
        (t.skills || []).some((s) => DESIGN_SKILLS.has(s.toLowerCase())) ||
        this.skillsFor(`${t.title} ${t.details}`, t.skills).some((s) => DESIGN_SKILLS.has(s.name.toLowerCase()))
    )
    const isLarge = this.room.size === 'large' || plan.length > 3
    const isSiteOrUi = hasDesignTask || this.isWebProject()

    if (verify.ran.length > 0 && allFirstTry && auditClean && verify.ok && !isLarge && !isSiteOrUi) {
      const done = plan.filter((t) => t.status === 'done').length
      const tok = Object.values(this.room.agents).reduce((s, a) => s + a.tok, 0)
      const checked = ` Проверки (${verify.ran.join(', ')}) прошли без ошибок.`
      const say = `Все задачи приняты с первого раза: ${plan.map((t) => `«${t.title}»`).join(', ')}.${checked} Работа готова.`
      this.tl({ a: 'lead', k: 'check', f: 'приёмка без лишнего хода', d: 'план старосты', det: `Проверено: ${verify.ran.join(', ')}` })
      this.msg({ t: 'final', a: 'lead', h: say, tasks: plan.map((p) => p.id), stats: [[`${done}/${plan.length}`, 'задач принято'], [String(this.room.turn), plural(this.room.turn, 'ход', 'хода', 'ходов')], [`${Math.round(tok)} тыс.`, 'токенов за чат']] })
      this.room.phase = 'done'
      this.stopWatch()
      this.refreshGraph(true)
      for (const a of Object.values(this.room.agents)) if (a.status !== 'error') (a.status = 'idle'), (a.doing = 'свободен'), this.clearLive(a)
      return this.changed()
    }

    const buildNote = !verify.ok && verify.note
      ? `\n\nАвтопроверка перед приёмкой:\n${verify.note}`
      : verify.ran.length
        ? `\n(Автопроверка ${verify.ran.join(', ')} уже прошла успешно${verify.note ? `; ${verify.note}` : ''} — повторно можно не гонять.)`
        : verify.note
          ? `\n(${verify.note})`
          : ''
    return this.leadTurn(
      `Все задачи приняты: ${plan.map((t) => `«${t.title}»`).join(', ')}.
Сделай финальную проверку целиком: посмотри итоговые файлы, если нужно — проверь тесты. Для сайта открой страницу в браузере Artel и посмотри снимок.${audit}${buildNote}
Ответь СТРОГО JSON:
{"ok":true или false,"say":"итог для владельца (2–4 предложения): что сделано и как проверить","fixes":[{"agent":"id","text":"что доделать","files":["..."]}]}`,
      0,
      'final'
    )
  }

  /** SEO-аудит сайта: карточка в чате. Без адреса — файлы проекта по localhost; null — проект не похож на сайт */
  async runAudit(url?: string, silentIfNotSite = false): Promise<AuditResult | null> {
    this.tl({ a: 'lead', k: 'check', f: 'SEO-аудит сайта', d: url || 'проект', det: 'seomator: 398 правил в 20 категориях' })
    const r = await this.ctx.audit(this.room.cwd, url)
    if (!r) {
      if (!silentIfNotSite) this.ev('Не нашёл index.html в папке проекта. Укажи адрес сайта: /audit http://localhost:5173', 'search')
      return null
    }
    if (!r.ok) {
      this.ev(`SEO-аудит не удался: ${short(r.error || '', 200)}`, 'search')
      return r
    }
    this.msg({ t: 'audit', a: 'lead', h: r.cap ? `Главный штраф: ${r.cap}` : 'Проверено по 398 правилам seomator', score: r.score, cats: r.cats.slice(0, 6), issues: r.issues.slice(0, 8).map((i) => `${i.sev === 'fail' ? '●' : '○'} ${catName(i.cat)}: ${i.msg}`), url: r.url })
    return r
  }

  /** Служебная строка в чат (для действий из окна: откат и т. п.) */
  note(h: string) {
    this.ev(h, 'refresh')
  }

  /** Контрольная точка: асинхронная копия файлов проекта; параллельные вызовы объединяются в один снимок */
  checkpoint(label: string): Promise<void> {
    if (this.snapJob && !label.startsWith('перед откатом')) return this.snapJob
    const job = Promise.resolve(this.ctx.checkpoint(this.room, label))
      .then((c) => {
        if (!c || this.disposed) return
        const list = (this.room.checkpoints ||= [])
        list.unshift({ id: c.id, time: now(), label, files: c.files })
        if (list.length > 15) list.length = 15
        this.changed()
      })
      .catch(() => {})
      .finally(() => {
        if (this.snapJob === job) this.snapJob = null
      })
    if (!label.startsWith('перед откатом')) this.snapJob = job
    return job
  }

  /** Кнопка «Исправить» под карточкой аудита: задачу получает тот, кто ведёт чат */
  fixAudit(msgId: string) {
    const m = this.room.msgs.find((x) => x.id === msgId)
    if (!m || m.t !== 'audit') return
    const to = this.room.quick && this.agent(this.room.quick) ? this.room.quick : 'lead'
    const text = `Исправь проблемы SEO-аудита сайта (оценка ${m.score}/100). Главное:\n${(m.issues || []).join('\n')}\nHTTPS и заголовки сервера не трогай — это решает хостинг.`
    this.msg({ t: 'me', h: 'Исправьте проблемы из SEO-аудита', to: [to] })
    this.deliver(to, 'owner', text, 0)
  }

  private workerSystem(a: Agent) {
    if (this.room.noLead) return this.tableSystem(a)
    const graphHint = existsSync(path.join(this.room.cwd, 'graphify-out', 'graph.json')) ? '\nВ проекте есть graphify-out/graph.json: по архитектуре и связям модулей сначала вызывай graphify query.' : ''
    const hasMemory = !!(a.memo || this.room.notes || this.room.plan.length)
    return `Ты — ${agentName(a)} (${this.modelName(a)}) в артели Artel: команда ИИ-агентов-разработчиков вместе работает над проектом в общем чате. Старостой (тимлид: раздаёт задачи и принимает работу) выступает ${this.agent('lead') ? `${HN[this.agent('lead').h]} (${this.modelName(this.agent('lead'))})` : 'сильная модель'}. Владелец проекта: ${this.ctx.nick()}.
Коллеги (обращайся «@имя: текст» отдельной строкой — сообщение уйдёт адресату):
${this.teamList(a.id)}
- @староста — тимлид
Правила: меняй только файлы своей задачи. Не ищи и не открывай файлы с секретами (.env, ключи, токены, пароли, «НЕ_ПЕРЕСЫЛАТЬ»), если задача прямо этого не требует, и никогда не выводи их содержимое в чат. Пиши честно про охват: если задача про «все/весь», укажи, сколько из скольки сделал, и не называй частичную работу полной. Решения, которые ещё не принял владелец или староста, не «принимай» за них. Скиллы, уже прочитанные в этой сессии, повторно не читай. Нужна помощь, информация или правка в чужих файлах — пиши коллеге. Просят тебя — помогай. Видишь проблему у коллеги — скажи прямо.
В конце каждого шага — отчёт для общего чата: 2–4 предложения, что сделал, какие файлы, как проверить. Без заголовков.
${ASK_RULE}
Интерфейсы и сайты делай так, чтобы они выглядели дорого и не шаблонно: следуй скиллам из задачи. Никаких фиолетовых градиентов по умолчанию, эмодзи вместо иконок, одинаковых карточек и «ИИ-вида». Проверяй результат глазами: в Artel есть браузер (инструменты artel_browser), открой страницу и посмотри снимок. Снимки экрана дорогие: делай только те, что нужны для вывода (обычно до 15 за задачу), а не каждый экран подряд.${graphHint}
${a.h === 'claude' ? SCOUT_RULE + '\n' : ''}${PERSONA}${a.memo ? `\n\nТвоя памятка из прошлого контекста:\n${a.memo}` : ''}${hasMemory ? `\n\n${this.teamMemory()}` : ''}`
  }

  private runTask(t: Task, extraPrompt?: string, sharedSnap?: Promise<void>) {
    const a = this.agent(t.agent)
    a.doing = `делает «${short(t.title, 40)}»`
    let snap: Promise<void> = Promise.resolve()
    if (!extraPrompt) {
      // новая независимая задача после уже принятых: начинаем чистую сессию без накопленного балласта
      if (a.sessionId && !this.room.quick) {
        const prevDone = this.room.plan.filter((p) => p.id !== t.id && p.agent === a.id && p.status === 'done')
        const depends = (a.lastTaskId && t.after.includes(a.lastTaskId)) || prevDone.some((p) => t.after.includes(p.id))
        if ((a.lastTaskId || prevDone.length) && !depends) this.resetSession(a)
      }
      this.tl({ a: 'lead', k: 'plan', f: `«${short(t.title, 40)}» → ${agentName(a)}`, d: 'план старосты', det: t.details })
      snap = sharedSnap || this.checkpoint(`до «${short(t.title, 50)}» (${agentName(a)})`)
    }
    const matched = this.skillsFor(`${t.title} ${t.details}`, t.skills, a.h)
    const skills = this.skillsLine(matched, a)
    const useBr = this.wantsBrowser(a, 'work', `${t.title} ${t.details} ${t.files.join(' ')}`, matched)
    const mcp = useBr ? this.ctx.mcpFile(this.room.id, a.id) || undefined : undefined
    const from = this.room.quick ? 'Задача от владельца' : `Задача ${t.id} от старосты`
    const prompt = extraPrompt || `${from}: ${t.title}\nЧто сделать: ${t.details}\nТвои файлы и папки: ${t.files.length ? t.files.join(', ') + '. Остальные не меняй.' : 'по смыслу задачи.'}${skills}`
    // пока идёт фоновый снимок, помечаем агента занятым, чтобы входящие сообщения ждали в очереди и не обгоняли задачу
    a.status = 'work'
    let snapKilled = false
    const snapGuard: Run = { done: Promise.resolve({ ok: false, text: '', tokens: 0, denials: [], killed: true }), kill: () => { snapKilled = true } }
    this.runs.set(a.id, snapGuard)
    this.changed()
    void snap.then(async () => {
      if (this.runs.get(a.id) === snapGuard) this.runs.delete(a.id)
      if (snapKilled || this.room.paused || this.disposed || t.status !== 'work') {
        if (t.status === 'work') t.status = 'todo'
        if (!this.runs.has(a.id)) (a.status = this.room.paused || snapKilled ? 'stopped' : 'idle'), (a.doing = this.room.paused || snapKilled ? 'остановлен' : 'свободен')
        this.changed()
        return
      }
      // изоляция через git worktree: при параллельной работе >=2 исполнителей каждый получает свою ветку и папку
      if (!t.wtDir && this.room.worktrees !== false && !this.room.quick && this.workers().length >= 2 && a.owner === this.ctx.nick()) {
        const wt = await createWorktree(this.room.cwd, this.room.id, a.id, t.id)
        if (wt) {
          t.wtDir = wt.dir
          t.wtBranch = wt.branch
          this.tl({ a: a.id, k: 'plan', f: `worktree ${wt.branch}`, d: 'изоляция git', det: `Папка: ${wt.dir}` })
          this.changed()
        }
      }
      const taskCwd = t.wtDir && existsSync(t.wtDir) ? t.wtDir : this.room.cwd
      this.launch(a, prompt, { cwd: taskCwd, system: a.sessionId ? undefined : this.workerSystem(a), mcp, midTask: !!extraPrompt }).then((r) => {
        if (r.killed) return void ((t.status = 'todo'), this.changed())
        if (!r.ok) {
          const errText = r.error || 'неизвестная ошибка'
          const hardFail = HARD_FAIL_RE.test(errText)
          t.retries = (t.retries || 0) + 1
          if (!hardFail && t.retries <= 1 && !this.room.paused) {
            t.status = 'blocked'
            t.block = 'error'
            setTimeout(() => ((t.status = 'todo'), this.dispatch()), 3000)
            return this.changed()
          }
          if (!this.room.paused && this.handoffTask(t, a, hardFail ? 'лимит или ошибка провайдера' : errText)) return
          t.status = 'blocked'
          t.block = 'error'
          this.ev(`Задача «${t.title}» не получается у ${agentName(a)}. Напиши в чат, как быть, или нажми «Стоп» и «Продолжить»`, 'clock')
          return this.changed()
        }
        if (r.denials.length) {
          t.status = 'blocked'
          t.block = 'perm'
          if (r.text) this.postAgentText(a, r.text, 0)
          return this.changed()
        }
        t.report = r.text
        // спросил владельца — задача ждёт ответа, на проверку уйдёт после него
        if (this.postAgentText(a, r.text || 'Готово.', 0)) {
          t.status = 'blocked'
          t.block = 'ask'
          return this.changed()
        }
        // мелкая задача: без проверки старостой (это лишний ход Opus), сразу готово
        if (this.room.quick) {
          t.status = 'done'
          a.lastTaskId = t.id
          return this.dispatch()
        }
        t.status = 'review'
        this.review(t)
      })
    })
  }

  /** Выбрать запасного исполнителя для передачи задачи (приоритет: без исчерпанного лимита, свободный, меньше расход) */
  private pickFallbackAgent(t: Task, excludeId: string, preferredId?: string): Agent | null {
    const tried = new Set([...(t.failedAgents || []), excludeId])
    const cands = this.workers().filter((w) => !tried.has(w.id))
    if (!cands.length) return null
    if (preferredId) {
      const pref = cands.find((w) => w.id === preferredId)
      if (pref) return pref
    }
    const allLimits = this.ctx.limits?.() || {}
    const maxUsed = (h: string) => {
      const ws = allLimits[h]?.windows || []
      return ws.length ? Math.max(...ws.map((x) => x.used)) : 0
    }
    cands.sort((x, y) => {
      const ux = maxUsed(x.h)
      const uy = maxUsed(y.h)
      const ex = ux >= 95 ? 1 : 0
      const ey = uy >= 95 ? 1 : 0
      if (ex !== ey) return ex - ey
      const bx = this.runs.has(x.id) ? 1 : 0
      const by = this.runs.has(y.id) ? 1 : 0
      if (bx !== by) return bx - by
      return ux - uy
    })
    return cands[0]
  }

  /** Передать задачу другому исполнителю в комнате (со сбросом старого worktree) */
  private handoffTask(t: Task, from: Agent, reason: string, preferredId?: string): boolean {
    const next = this.pickFallbackAgent(t, from.id, preferredId)
    if (!next) return false
    t.failedAgents = [...new Set([...(t.failedAgents || []), from.id])]
    if (t.wtDir || t.wtBranch) {
      void cleanupWorktree(this.room.cwd, t.wtDir, t.wtBranch)
      t.wtDir = undefined
      t.wtBranch = undefined
    }
    t.agent = next.id
    t.status = 'todo'
    t.retries = 0
    t.fixes = 0
    delete t.block
    this.ev(`${agentName(from)} не смог выполнить «${t.title}» (${short(reason, 120)}) — передаю задачу ${agentName(next)}`, 'flow')
    this.tl({ a: next.id, k: 'plan', f: `подхватил «${short(t.title, 36)}»`, d: `от ${agentName(from)}`, det: reason })
    this.changed()
    setTimeout(() => !this.room.paused && !this.disposed && this.dispatch(), 250)
    return true
  }

  /** Собрать git diff, список затронутых файлов и число изменённых строк прямо в Node */
  private async collectTaskDiff(t: Task): Promise<{ text: string; complete: boolean; files: string[]; lines: number }> {
    const cwd = t.wtDir && existsSync(t.wtDir) ? t.wtDir : this.room.cwd
    const cleanRel = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/?\*\*?.*$/, '').trim()
    let rels = [...new Set(t.files.map(cleanRel).filter((p) => p && insideRoot(cwd, path.resolve(cwd, p))))]
    if (!rels.length) {
      // если в задаче не было списка файлов, берём правки этого агента из ленты
      const fromTl = this.room.tl
        .filter((e) => e.a === t.agent && e.k === 'edit' && e.f && !e.f.includes(' и ещё '))
        .slice(0, 12)
        .map((e) => {
          const base = path.basename(cwd)
          const dir = e.d === base ? '' : e.d.startsWith(base + '/') ? e.d.slice(base.length + 1) : ''
          return dir ? `${dir}/${e.f}` : e.f
        })
        .filter((p) => insideRoot(cwd, path.resolve(cwd, p)))
      rels = [...new Set(fromTl)]
    }

    const parts: string[] = []
    const changedFiles = new Set<string>()
    let changedLines = 0
    let complete = true
    let total = 0

    const addNewFile = async (rel: string) => {
      const abs = path.resolve(cwd, rel)
      if (!insideRoot(cwd, abs)) return
      try {
        const st = await fsp.stat(abs)
        if (!st.isFile()) return
        changedFiles.add(rel.replace(/\\/g, '/'))
        if (st.size > 40_000) {
          complete = false
          changedLines += 1000
          parts.push(`--- /dev/null\n+++ b/${rel} (новый файл, ${Math.round(st.size / 1024)} КБ — большой для вставки целиком)`)
          return
        }
        const buf = await fsp.readFile(abs)
        if (buf.subarray(0, 2000).includes(0)) {
          changedLines += 1000
          parts.push(`--- /dev/null\n+++ b/${rel} (двоичный файл, ${st.size} байт)`)
          return
        }
        const rawLines = buf.toString('utf8').split('\n')
        changedLines += rawLines.length
        const body = rawLines.map((l) => '+' + l).join('\n')
        const chunk = `--- /dev/null\n+++ b/${rel}\n${body}`
        total += Buffer.byteLength(chunk, 'utf8')
        parts.push(chunk)
        if (total > DIFF_MAX_BYTES) complete = false
      } catch {
        complete = false
      }
    }

    if (existsSync(path.join(cwd, '.git'))) {
      const pathArgs = rels.length ? ['--', ...rels] : []
      let d = await execOut('git', ['diff', '--no-color', 'HEAD', ...pathArgs], cwd, 15_000)
      if (d.code !== 0 && /unknown revision|ambiguous argument/i.test(d.out)) {
        d = await execOut('git', ['diff', '--no-color', ...pathArgs], cwd, 15_000)
      }
      if (d.timedOut) complete = false
      if (d.out) {
        total += Buffer.byteLength(d.out, 'utf8')
        parts.push(d.out)
        for (const line of d.out.split('\n')) {
          const fh = /^diff --git a\/.+? b\/(.+)$/.exec(line)
          if (fh) changedFiles.add(fh[1].trim())
          else if (/^[+-](?!\+\+|\-\-)/.test(line)) changedLines++
        }
        if (total > DIFF_MAX_BYTES) complete = false
      }
      const untracked = await execOut('git', ['ls-files', '--others', '--exclude-standard', ...pathArgs], cwd, 10_000)
      const newFiles = untracked.out.split('\n').map((s) => s.trim()).filter((f) => f && !f.split('/').some((seg) => MAP_SKIP.has(seg)))
      for (const nf of newFiles) changedFiles.add(nf.replace(/\\/g, '/'))
      if (newFiles.length > 12) complete = false
      for (const nf of newFiles.slice(0, 12)) {
        if (total > DIFF_MAX_BYTES) {
          complete = false
          break
        }
        await addNewFile(nf)
      }
      return { text: parts.join('\n\n'), complete: complete && parts.length > 0 && total <= DIFF_MAX_BYTES, files: [...changedFiles], lines: changedLines }
    }

    // проект без git: читаем файлы задачи напрямую, если они явно известны и небольшие
    if (!rels.length) return { text: '', complete: false, files: [], lines: 0 }
    const files: string[] = []
    const collect = async (rel: string) => {
      const abs = path.resolve(cwd, rel)
      if (!insideRoot(cwd, abs) || files.length > 12) return
      try {
        const st = await fsp.stat(abs)
        if (st.isFile()) files.push(rel)
        else if (st.isDirectory()) {
          for (const e of await fsp.readdir(abs, { withFileTypes: true })) {
            if (MAP_SKIP.has(e.name)) continue
            await collect(rel ? `${rel}/${e.name}` : e.name)
            if (files.length > 12) {
              complete = false
              break
            }
          }
        }
      } catch {
        complete = false
      }
    }
    for (const r of rels) await collect(r)
    if (!files.length) return { text: '', complete: false, files: [], lines: 0 }
    for (const f of files) changedFiles.add(f.replace(/\\/g, '/'))
    for (const f of files.slice(0, 12)) {
      if (total > DIFF_MAX_BYTES) {
        complete = false
        break
      }
      await addNewFile(f)
    }
    return { text: parts.join('\n\n'), complete: complete && parts.length > 0 && total <= DIFF_MAX_BYTES, files: [...changedFiles], lines: changedLines }
  }

  /** Поставить задачу в окно батч-ревью (1,5 с, если параллельно работают другие исполнители) */
  private review(t: Task) {
    this.reviewPending.add(t.id)
    if (this.reviewTimer) return
    const othersBusy = this.workers().some((w) => w.id !== t.agent && this.runs.has(w.id))
    this.reviewTimer = setTimeout(() => {
      this.reviewTimer = null
      void this.flushReviews()
    }, othersBusy ? 1500 : 80)
  }

  private async flushReviews() {
    if (this.room.paused || this.disposed || !this.reviewPending.size) return
    const ids = [...this.reviewPending]
    this.reviewPending.clear()
    const tasks = ids.map((id) => this.room.plan.find((p) => p.id === id)).filter((p): p is Task => !!p && p.status === 'review')
    if (!tasks.length) return

    const [diffs, tsc] = await Promise.all([Promise.all(tasks.map((t) => this.collectTaskDiff(t))), this.runTypecheck()])
    if (this.room.paused || this.disposed) {
      for (const t of tasks) if (t.status === 'review') this.reviewPending.add(t.id)
      return
    }
    const active = tasks.map((t, i) => ({ t, d: diffs[i] })).filter((x) => x.t.status === 'review')
    if (!active.length) return

    // трёхуровневая оценка риска задачи: мелочь (автоприёмка), обычная (по диффу без инструментов), рискованная (полное ревью)
    const askSkippedTsc = (this.room.access || 'edits') === 'ask' && existsSync(path.join(this.room.cwd, 'tsconfig.json'))
    const classify = (t: Task, d: { text: string; complete: boolean; files: string[]; lines: number }): 'trivial' | 'normal' | 'risky' => {
      const bytes = Buffer.byteLength(d.text, 'utf8')
      const topicText = `${t.title} ${t.details} ${t.files.join(' ')} ${d.files.join(' ')}`
      const hasDesign =
        (t.skills || []).some((s) => DESIGN_SKILLS.has(s.toLowerCase())) ||
        this.skillsFor(`${t.title} ${t.details}`, t.skills).some((s) => DESIGN_SKILLS.has(s.name.toLowerCase()))
      if (d.files.length > RISKY_MAX_FILES || !d.complete || bytes > DIFF_MAX_BYTES || RISKY_TOPIC_RE.test(topicText) || (t.fixes || 0) > 0 || (tsc && !tsc.ok)) {
        return 'risky'
      }
      if (!hasDesign && !askSkippedTsc && d.files.length >= 1 && d.files.length <= TRIVIAL_MAX_FILES && d.lines <= TRIVIAL_MAX_LINES && (!tsc || tsc.ok)) {
        return 'trivial'
      }
      return 'normal'
    }

    let acceptedAny = false
    const needLead: { t: Task; d: { text: string; complete: boolean; files: string[]; lines: number }; tier: 'normal' | 'risky' }[] = []
    for (const { t, d } of active) {
      const tier = classify(t, d)
      if (tier === 'trivial') {
        t.status = 'done'
        const wa = this.agent(t.agent)
        if (wa) wa.lastTaskId = t.id
        await this.landWorktree(t)
        const summary = `${d.files.join(', ')} (${d.lines} ${plural(d.lines, 'строка', 'строки', 'строк')}${tsc?.ok ? ', типы проверены' : ''})`
        this.msg({ t: 'review', a: 'lead', h: `Принято автоматически: ${summary}.`, verdict: 'ok', fixes: [], task: t.id })
        this.tl({ a: 'lead', k: 'check', f: `автоприёмка «${short(t.title, 40)}»`, d: 'план старосты', det: `Принято автоматически: ${summary}` })
        acceptedAny = true
      } else {
        needLead.push({ t, d, tier })
      }
    }
    if (!needLead.length) {
      if (acceptedAny) {
        this.changed()
        this.dispatch()
      }
      return
    }
    if (acceptedAny) this.changed()

    const hasRisky = needLead.some((x) => x.tier === 'risky')
    const combined = needLead.map(({ t, d }) => (needLead.length > 1 ? `### Задача ${t.id} «${t.title}»\n${d.text}` : d.text)).join('\n\n')
    const totalBytes = Buffer.byteLength(combined, 'utf8')
    const inline = !hasRisky && needLead.every((x) => x.d.complete) && totalBytes > 0 && totalBytes <= DIFF_MAX_BYTES
    const tscLine = tsc ? `\n${tsc.text}\n` : '\n'
    const needsPageShot =
      !inline &&
      (this.isWebProject() ||
        needLead.some(
          ({ t }) =>
            WEB_TASK_RE.test(`${t.title} ${t.details} ${t.files.join(' ')}`) ||
            (t.skills || []).some((s) => DESIGN_SKILLS.has(s.toLowerCase())) ||
            this.skillsFor(`${t.title} ${t.details}`, t.skills).some((s) => DESIGN_SKILLS.has(s.name.toLowerCase()))
        ))
    const riskyGuide = !inline
      ? `\nЗадача повышенного риска — проведи полное ревью с инструментами: прочитай затронутые файлы в контексте соседнего кода${needsPageShot ? ', открой страницу во встроенном браузере Artel (artel_browser) и проверь снимок страницы' : ''}.\n`
      : ''
    const reviewOpts: Partial<RunOpts> = inline
      ? { noTools: true, light: true, mcp: undefined }
      : needsPageShot
        ? { mcp: this.ctx.mcpFile(this.room.id, 'lead') || undefined }
        : {}

    if (needLead.length === 1) {
      const { t, d } = needLead[0]
      const a = this.agent(t.agent)
      const diffBlock = inline
        ? `\nВсе изменения по задаче уже собраны ниже (инструменты не вызывай, оцени сразу по диффу):\n\`\`\`diff\n${d.text}\n\`\`\`\n`
        : d.text
          ? `\nСводка изменений (${d.files.length} ${plural(d.files.length, 'файл', 'файла', 'файлов')}):\n\`\`\`diff\n${short(d.text, 6000)}\n\`\`\`${riskyGuide}`
          : `${riskyGuide || `\nПрочитай изменённые файлы (${t.files.join(', ') || 'по отчёту'}); если это git-репозиторий, можно git diff.\n`}`
      const alts = this.workers().filter((w) => w.id !== t.agent && !(t.failedAgents || []).includes(w.id)).map((w) => w.id)
      const reassignHint = alts.length ? ` или "reassign" (если исполнитель не справился и лучше передать другому: укажи "reassign":"${alts[0]}", доступные: ${alts.join(', ')})` : ''
      return this.leadTurn(
        `${agentName(a)} закончил задачу ${t.id} «${t.title}». Его отчёт: «${t.report || ''}».${tscLine}${diffBlock}Проверь как сеньор на код-ревью. ${REVIEW_RULE} Ответь СТРОГО JSON:
{"verdict":"ok" или "fix"${reassignHint},"say":"сообщение исполнителю в чат (1–2 предложения, живо)","fixes":["что исправить"]}`,
        0,
        'review',
        t,
        reviewOpts
      )
    }

    // батч-ревью нескольких одновременно завершившихся задач за один ход старосты
    const blocks = needLead
      .map(({ t, d }) => {
        const a = this.agent(t.agent)
        const snippet = inline ? d.text : short(d.text, 4000)
        return `Задача ${t.id} «${t.title}» — ${agentName(a)} (файлы: ${t.files.join(', ') || 'по отчёту'}).\nОтчёт: «${t.report || ''}»${snippet ? `\n\`\`\`diff\n${snippet}\n\`\`\`` : ''}`
      })
      .join('\n\n')
    const hint = inline ? 'Все изменения уже приложены выше — инструменты не вызывай, проверь сразу.' : riskyGuide.trim()
    const allWorkers = this.workers().map((w) => w.id).join(', ')
    return this.leadTurn(
      `Сразу ${needLead.length} задачи готовы к проверке:\n\n${blocks}${tscLine}${hint}
Проверь каждую задачу как сеньор на код-ревью. ${REVIEW_RULE} Ответь СТРОГО одним JSON-объектом (если исполнитель не справился, можно "verdict":"reassign","reassign":"id из [${allWorkers}]"):
{"reviews":[{"task":"id задачи","verdict":"ok" или "fix" или "reassign","reassign":"id если reassign","say":"сообщение исполнителю в чат (1–2 предложения, живо)","fixes":["что исправить"]}]}`,
      0,
      'review',
      needLead.map((x) => x.t),
      reviewOpts
    )
  }

  private afterWorker(a: Agent) {
    const t = this.room.plan.find((x) => x.agent === a.id && x.status === 'blocked' && (x.block === 'perm' || x.block === 'ask'))
    // задачу с вопросом проверяем только после ответа владельца
    // на приёмку — только когда агент свободен и не ждёт ни ответа, ни разрешения (какой бы ни была причина остановки раньше)
    if (t && !this.runs.has(a.id) && !this.openAsk(a.id) && !this.room.msgs.some((m) => m.t === 'perm' && m.a === a.id && m.permState === 'ask')) {
      if (this.room.quick) t.status = 'done'
      else {
        t.status = 'review'
        this.review(t)
      }
    }
    this.dispatch()
  }

  /* ---------- совещание: команда обсуждает подход до плана ---------- */
  private async discuss(text: string, mapText?: string): Promise<string> {
    const ws = this.workers()
    this.room.phase = 'discuss'
    const TALK_NAME: Record<string, string> = { quick: 'быстро, один раунд предложений', debate: 'спор: предложения и ответы друг другу', redteam: 'красная команда: один предлагает, остальные ищут дыры', delphi: 'Delphi: независимые оценки, потом пересмотр' }
    this.ev(`Совещание (${TALK_NAME[this.room.talk || 'debate']}): прежде чем делить работу, команда обсуждает подход`, 'users')
    const map = mapText ?? (await this.projectMap())
    // на совещании только смотрят: Claude — команды чтения без спроса, правки запрещены.
    // Codex — обычная песочница: его «только чтение» в Windows не даёт даже открыть папку проекта (видел её пустой)
    const ro = (a: Agent): Partial<RunOpts> => {
      const useBr = this.wantsBrowser(a, 'discuss', text)
      const mcp = useBr ? this.ctx.mcpFile(this.room.id, a.id) || undefined : undefined
      const readAllowed = useBr ? [...READ_CLAUDE] : READ_CLAUDE.filter((x) => x !== 'mcp__artel_browser')
      return a.h === 'claude' ? { disallowed: NO_EDIT, allowed: readAllowed, mcp } : a.h === 'ag' ? { readOnly: true } : a.h === 'ds' ? { readOnly: true, mcp } : { mcp }
    }
    const ask = async (a: Agent, prompt: string, tag: [string, string]) => {
      if (this.room.paused) return ''
      a.doing = 'обсуждает подход'
      const r = await this.launch(a, prompt, { system: a.sessionId ? undefined : this.workerSystem(a), ...ro(a) })
      if (!r.ok || !r.text) return ''
      this.postAgentText(a, r.text, 9, tag)
      return `${agentName(a)} (${this.modelName(a)}): ${r.text.trim()}`
    }
    const talk = this.room.talk || 'debate'
    const mapBlock = map ? `\n\nКарта проекта (уже собрана — весь репозиторий заново не обходи, открывай только ключевые файлы при необходимости):\n${map}\n` : ''
    const task = `Задача от владельца: «${text}».${mapBlock}\nПрежде чем делить работу, команда обсуждает подход (ничего в файлах не меняй).`
    // «Красная команда»: один предлагает план, остальные ищут, где он сломается
    if (talk === 'redteam') {
      const [author, ...red] = ws
      const plan = await ask(author, `${task} Предложи конкретный подход: устройство, внешний вид, порядок работы. 3–5 предложений.`, ['n', 'предложение'])
      if (!plan || this.room.paused) return plan
      const attacks = (await Promise.all(red.map((a) => ask(a, `${task}\nКоллега предложил:\n${plan}\n\nТы — красная команда: найди, где этот план сломается, что он упускает, какие риски для качества и сроков. 2–4 конкретных пункта, по-дружески, но без поблажек.`, ['wait', 'красная команда'])))).filter(Boolean)
      return [plan, ...attacks].join('\n')
    }
    // Delphi: независимые оценки без имён, потом каждый пересматривает свою, увидев чужие
    if (talk === 'delphi') {
      const est = (await Promise.all(ws.map((a) => ask(a, `${task} Независимо от коллег оцени: сложность 1–10, главный риск, лучший подход в 2–3 предложениях. Формат: «Сложность N. Риск: … Подход: …»`, ['n', 'оценка'])))).filter(Boolean)
      if (est.length < 2 || this.room.paused) return est.join('\n')
      const anon = est.map((l, i) => `Оценка ${i + 1}: ${l.replace(/^[^:]+:\s*/, '')}`)
      const rev = (await Promise.all(ws.map((a) => ask(a, `Анонимные оценки команды:\n${anon.join('\n')}\n\nПересмотри свою оценку с учётом чужих: сложность, риск и подход, коротко. Если не меняешь — объясни почему одной фразой.`, ['n', 'пересмотр'])))).filter(Boolean)
      return [...est, ...rev].join('\n')
    }
    const round1 = (
      await Promise.all(
        ws.map((a) => ask(a, `${task} Предложи, как сделать круто: устройство, внешний вид, на что обратить внимание. 2–4 предложения, от первого лица, по-живому.`, ['n', 'предложение']))
      )
    ).filter(Boolean)
    // «Быстро»: один раунд предложений, решает староста
    if (talk === 'quick' || round1.length < 2 || this.room.paused) return round1.join('\n')
    const round2 = (
      await Promise.all(
        ws.map((a) => {
          const others = round1.filter((l) => !l.startsWith(agentName(a) + ' ('))
          return ask(a, `Коллеги предложили:\n${others.join('\n')}\n\nОтветь им в чат: с чем согласен, с чем нет и почему, к чему в итоге склоняешься. 1–3 предложения, обращайся по имени, можно по-дружески подколоть. Своё предложение целиком не повторяй.`, ['n', 'обсуждение'])
        })
      )
    ).filter(Boolean)
    return [...round1, ...round2].join('\n')
  }

  /* ---------- дозорный: смысловая проверка дешёвой моделью, налегке ---------- */
  private startWatch() {
    if (!this.agent('watch') || this.watchTimer) return
    this.watchTimer = setInterval(() => this.watchCheck(), 180_000)
  }
  private stopWatch() {
    if (this.watchTimer) clearInterval(this.watchTimer)
    this.watchTimer = null
  }
  private watchCheck() {
    const w = this.agent('watch')
    if (!w || this.room.paused || this.runs.has('watch')) return
    const lastAct = this.room.tl.find((e) => (e.k === 'edit' || e.k === 'run') && e.a !== 'watch')?.id || ''
    if (!lastAct || lastAct === this.watchLastId) return // никто ничего не делал — проверять нечего
    this.watchLastId = lastAct
    this.watchChecks++
    // задача «ждёт разрешения/ответа», а агент уже продолжает после ответа владельца — для дозорного это обычная работа
    const st = (t: Task) => (t.status === 'blocked' && (t.block === 'perm' || t.block === 'ask') && this.runs.has(t.agent) ? 'work' : t.status)
    const plan = this.room.plan.map((t) => `${t.id} [${st(t)}] ${t.agent}: ${t.title}; файлы: ${t.files.join(', ') || '—'}`).join('\n')
    const acts = this.room.tl.filter((e) => e.a !== 'watch' && e.a !== 'lead').slice(0, 30).map((e) => `${e.time} ${e.a}: ${e.k} ${e.f} (${e.d})${e.k === 'run' && e.det ? `: ${short(String(e.det), 160)}` : ''}`).join('\n')
    this.launch(w, `План:\n${plan}\n\nПоследние действия:\n${acts}`, {
      resume: undefined,
      lean: 'Ты дозорный в команде ИИ-разработчиков. Сверяешь действия агентов с планом старосты. В списке действий edit — правка файла, run — команда (её текст после «:»). Команды, которые только читают и печатают (Get-Content, cat, Select-String, grep, Write-Host, echo, git log/show/status/diff, ls, Get-ChildItem), — это не правки, за них не ругай. Сообщай только о явных проблемах: 1) агент правит файлы чужой незавершённой задачи; 2) делает явно не свою работу; 3) ходит по кругу (одно и то же 5+ раз); 4) ищет или открывает файлы с секретами (.env, ключи, токены, пароли, «НЕ_ПЕРЕСЫЛАТЬ»), когда задача этого не требует. Правки своих файлов, чтение обычных файлов, запуск тестов и файлы вне проекта — норма. Не придирайся и не выдумывай: пиши только то, что видно в списке. Ответь СТРОГО JSON: {"ok":true} или {"ok":false,"issues":[{"agent":"id","text":"коротко и по-человечески: что не так и что сделать"}]}'
    }).then((r) => {
      w.status = 'idle'
      w.doing = 'следит за планом'
      const j = r.ok ? parseJSON(r.text) : null
      if (!j) return
      if (j.ok === false && Array.isArray(j.issues)) {
        for (const i of j.issues.slice(0, 2)) {
          if (!this.agent(i.agent) || this.agent(i.agent).lead) continue
          this.msg({ t: 'watch', a: 'watch', h: `${agentName(this.agent(i.agent))}: ${i.text}`, tag: ['wait', 'замечание'] })
          this.deliver(i.agent, 'watch', `Дозорный: ${i.text}`, 9)
        }
      } else if (this.watchChecks % 4 === 1) this.msg({ t: 'watch', a: 'watch', h: 'Сверил действия с планом: все на своих задачах', tag: ['ok', 'всё по плану'] })
      this.tl({ a: 'watch', k: 'check', f: `${this.workers().length} исполнителя`, d: 'план старосты', det: j.ok === false ? 'Есть отклонения' : 'Отклонений нет' })
      this.changed()
    })
  }

  /* ---------- публичные действия ---------- */
  /** Мгновенная бесплатная проверка очевидно мелких задач (0 мс, 0 токенов) до вызова модели */
  private localTriage(text: string, ws: Agent[]): { size: 'small'; agent: string; why: string } | null {
    const s = text.trim()
    if (!s || s.length > 320 || s.split(/\r?\n/).length > 4) return null
    if (/(с нуля|новое приложение|новый проект|новый сайт|архитектур|несколько страниц|всей командой|полностью переделай|спроектируй|во всём проекте|по всему проекту|все файлы|и все связанные|миграци[юя]|авторизаци[юя] и )/i.test(s)) return null
    // составные задачи со словами «и», «а также», «потом» и списками из нескольких пунктов не считаем мелочью
    if (/(?<![\p{L}\p{N}_])(и|а\s+также|потом|затем|плюс|заодно|после\s+этого|кроме\s+того|во-первых|во-вторых)(?![\p{L}\p{N}_])/iu.test(s)) return null
    if (/1[.)]\s+\S[\s\S]*2[.)]\s+\S/.test(s) || (s.match(/(?:^|\n)\s*(?:\d+[.)]|[-•*])\s+/g) || []).length >= 2 || /;\s*\S/.test(s) || (s.match(/,/g) || []).length >= 2) return null

    const pick = () => {
      if (/(верстк|вёрстк|стил|css|цвет|отступ|шрифт|иконк|кнопк|анимац|html|макет)/i.test(s)) return ws.find((a) => a.h === 'ag') || ws.find((a) => a.h === 'claude') || ws[0]
      if (/(тест|баг|ошибк|тип|tsc|лог|импорт|функци|метод|регулярк)/i.test(s)) return ws.find((a) => a.h === 'codex') || ws.find((a) => a.h === 'ds') || ws.find((a) => a.h === 'claude') || ws[0]
      return ws.find((a) => a.h === 'claude') || ws.find((a) => a.h === 'ds') || ws[0]
    }
    const files = [...new Set((s.match(/[\w./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|css|scss|html|vue|svelte|py|go|rs|java|kt|cs|cpp|c|h|json|yaml|yml|toml|md|sql)\b/gi) || []).map((f) => f.replace(/\\/g, '/').toLowerCase()))]
    if (files.length > 1) return null

    // короткий вопрос без поручения писать большой код
    if ((s.endsWith('?') || /^(что|как|почему|зачем|где|какой|какая|какие|откуда|сколько|объясни|подскажи|расскажи|покажи)(?![\p{L}\p{N}_])/iu.test(s)) && s.length <= 240 && !/(создай|напиши|сверстай|разработай|внедри|добавь|сделай|переделай|реализуй)/i.test(s)) {
      return { size: 'small', agent: pick().id, why: 'короткий вопрос — ответит сразу один исполнитель' }
    }
    // опечатка, переименование, мелкая косметика
    if (s.length <= 260 && /(опечатк|переименуй|поменяй название|замени текст|исправь текст|поправь текст|поправь цвет|поменяй цвет|измени отступ|убери console\.log|удали console\.log|убери лог|обнови верси|поправь импорт|добавь комментарий)/i.test(s)) {
      return { size: 'small', agent: pick().id, why: 'точечная правка без плана' }
    }
    // явная правка в одном конкретном названном файле
    if (files.length === 1 && s.length <= 300 && /(поправь|исправь|измени|поменяй|обнови|добавь|убери|удали|замени|перепиши|оптимизируй|\bfix\b|\bedit\b|\bupdate\b)/i.test(s)) {
      return { size: 'small', agent: pick().id, why: `правка в одном файле (${path.basename(files[0])})` }
    }
    return null
  }

  /** Сортировка задачи: сначала мгновенно локально, иначе на Haiku (или на Codex/Antigravity, если Claude нет) */
  private async triage(text: string): Promise<{ size: 'small' | 'medium' | 'large'; agent?: string; why?: string }> {
    const ws = this.workers()
    if (this.room.mode !== 'auto' || !ws.length) return { size: 'large' }
    const fast = this.localTriage(text, ws)
    if (fast) return fast

    const list = ws.map((a) => `${a.id}: ${agentName(a)} — ${a.h === 'codex' ? 'логика, баги, тесты, точные правки' : a.h === 'ag' ? 'вёрстка, внешний вид, проверка в браузере' : a.h === 'ds' ? 'быстрый код, алгоритмы, разбор ошибок и правки' : 'архитектура, интерфейсы, тексты, крупные изменения'}`).join('\n')
    const prompt = `Задача владельца: «${short(text, 3000)}»\nИсполнители:\n${list}`
    let run: Run | null = null
    if (this.ctx.claude) {
      run = runClaude(this.ctx.claude, { cwd: this.room.cwd, prompt, model: 'haiku', effort: 'low', lean: TRIAGE_SYS, timeoutMs: 90_000 }, () => {})
    } else if (this.ctx.codex) {
      run = runCodex(this.ctx.codex, { cwd: this.room.cwd, prompt, effort: 'low', readOnly: true, system: `${TRIAGE_SYS}\nФайлы не читай и команды не запускай — оцени только по тексту задачи.`, timeoutMs: 60_000 }, () => {})
    } else if (this.ctx.agy) {
      run = runAgy(this.ctx.agy, { cwd: this.room.cwd, prompt, model: 'gemini-3.8-flash-high', readOnly: true, system: TRIAGE_SYS, timeoutMs: 60_000 }, () => {})
    } else if (this.ctx.ds) {
      run = runDeepSeek(this.ctx.ds, { cwd: this.room.cwd, prompt, model: 'deepseek-flash', effort: 'low', readOnly: true, system: `${TRIAGE_SYS}\nФайлы не читай и команды не запускай — оцени только по тексту задачи.`, timeoutMs: 60_000 }, () => {})
    } else {
      return { size: 'large' }
    }
    this.runs.set('triage', run)
    const r = await run.done
    this.runs.delete('triage')
    if (!this.ctx.claude && this.ctx.codex) this.ctx.refreshCodexLimits()
    const w = this.agent('watch') || this.agent('lead') || ws[0]
    if (w) w.tok = Math.round((w.tok + r.tokens / 1000) * 10) / 10
    const j = r.ok ? parseJSON(r.text) : null
    const size = j?.size === 'small' || j?.size === 'medium' ? j.size : 'large'
    const agent = ws.some((a) => a.id === j?.agent) ? j.agent : ws[0].id
    return { size, agent, why: j?.why ? short(String(j.why), 120) : undefined }
  }

  private sanitizeImages(images?: string[]): string[] {
    if (!Array.isArray(images)) return []
    return images
      .filter((s) => typeof s === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(s) && s.length < 8_000_000)
      .slice(0, 6)
  }

  private savePromptImages(images: string[]): string[] {
    if (!images.length) return []
    const dir = path.join(os.tmpdir(), 'artel-uploads', this.room.id)
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      return []
    }
    const paths: string[] = []
    for (let i = 0; i < images.length; i++) {
      const m = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(images[i])
      if (!m) continue
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
      const fp = path.join(dir, `img-${Date.now()}-${i + 1}.${ext}`)
      try {
        writeFileSync(fp, Buffer.from(m[2], 'base64'))
        paths.push(fp)
      } catch {}
    }
    return paths
  }

  private formatExtras(text: string, imgs: string[], reply?: { id: string; who: string; text: string }): string {
    const saved = imgs.length ? this.savePromptImages(imgs) : []
    const q = reply?.text ? `[В ответ на сообщение ${reply.who || 'в чате'}: «${short(reply.text.replace(/\s+/g, ' ').trim(), 400)}»]\n` : ''
    const body = text || (saved.length ? 'Посмотри приложенное изображение.' : '')
    const pic = saved.length ? `\n\n[Приложены изображения (${saved.length} шт.) — открой и посмотри эти файлы перед ответом: ${saved.join(', ')}]` : ''
    return `${q}${body}${pic}`
  }

  private friendNicks(senderNick: string): Map<string, string> {
    const out = new Map<string, string>()
    const self = (senderNick || '').trim().toLowerCase()
    const add = (n?: string) => {
      const clean = (n || '').trim()
      if (!clean) return
      const low = clean.toLowerCase()
      if (low === self || (ALIAS[low] && this.agent(ALIAS[low]))) return
      if (!out.has(low)) out.set(low, clean)
    }
    add(this.room.shared?.host)
    for (const n of this.room.shared?.admitted || []) add(n)
    for (const p of this.room.shared?.peers || []) add(p.nick)
    for (const a of Object.values(this.room.agents)) add(a.owner)
    for (const m of this.room.msgs) add(m.by)
    return out
  }

  async start(text: string, images?: string[]) {
    this.refreshGraph(false)
    const imgs = this.sanitizeImages(images)
    const cleanText = String(text || '').trim()
    const promptText = this.formatExtras(cleanText, imgs)
    if (this.room.noLead) {
      this.room.phase = 'idle'
      const who = this.workers().map((a) => agentName(a) + (a.owner !== this.ctx.nick() ? ` (${a.owner})` : '')).join(', ')
      this.ev(`Чат без старосты: ${who || 'агентов пока нет'}. Без @ отвечают все по очереди и договариваются сами, @имя — одному. Друг может добавить своего агента кнопкой «+»`, 'users')
      return this.userMessage(cleanText, false, undefined, imgs.length ? { images: imgs } : undefined)
    }
    // старт чата только со старостой (без исполнителей): обсуждение, просмотр кода и план до добавления агентов
    if (!this.workers().length) {
      this.msg({ t: 'me', h: cleanText, images: imgs.length ? imgs : undefined, read: 'Староста прочитал' })
      this.room.phase = 'idle'
      this.ev(`Чат начат со старостой (${HN[this.agent('lead').h]} на ${this.modelName(this.agent('lead'))}). Исполнителей можно добавить позже в панели чата`, 'chat')
      const map = await this.projectMap()
      if (this.room.paused) return
      const mapBlock = map ? `\nКарта проекта (собрана автоматически — открывай только нужные файлы):\n${map}\n` : ''
      return this.leadTurn(
        `Сообщение владельца: «${promptText}»
Сейчас в чате только ты (староста), исполнители ещё не добавлены. При необходимости прочитай ключевые файлы проекта (ничего не меняй), ответь владельцу по сути, помоги продумать решение или план работы. Пока исполнителей нет, оставь "tasks": [].${mapBlock}
Ответь СТРОГО одним JSON-объектом без текста вокруг:
{"say":"ответ владельцу в чат (по-человечески, по сути)","tasks":[],"ask":{"text":"вопрос владельцу — только если действительно нужен выбор","options":["вариант 1","вариант 2"]} или не указывай}`,
        0,
        'follow'
      )
    }
    this.msg({ t: 'me', h: cleanText, images: imgs.length ? imgs : undefined, read: 'Команда прочитала' })
    this.room.phase = 'planning'
    this.changed()
    const tri = await this.triage(cleanText || 'Посмотри фото')
    if (this.room.paused) return
    this.room.size = tri.size
    if (tri.size === 'small' && tri.agent && !imgs.length) {
      // мелочь: один лучший исполнитель сразу берётся за дело, без совещания, плана и проверок старосты
      const a = this.agent(tri.agent)
      this.room.quick = a.id
      this.msg({ t: 'ev', h: `Небольшая задача — сразу делает ${agentName(a)}${tri.why ? `: ${tri.why}` : ''}. Без совещания и плана, так быстрее и дешевле`, ico: 'bolt', act: 'team' })
      this.room.phase = 'working'
      this.addTask({ id: 't1', title: short(cleanText.replace(/\s+/g, ' '), 60), agent: a.id, details: promptText, files: [] })
      return this.dispatch()
    }
    this.ev(`Режим «${MODES[this.room.mode]?.split(':')[0] || 'Сами решайте'}»${tri.size === 'medium' ? '. Задача средняя: староста сразу составит план, без совещания' : ''}. Староста — ${HN[this.agent('lead').h]} на ${this.modelName(this.agent('lead'))}`, 'flow')
    return this.startTeam(promptText, tri.size === 'medium' ? 'medium' : 'large')
  }

  /** Командная работа: совещание (только для крупных задач) → план старосты */
  private async startTeam(text: string, size: 'medium' | 'large') {
    const map = await this.projectMap()
    if (this.room.paused) return
    const talk = size === 'large' && (this.room.mode === 'auto' || this.room.mode === 'debate') && this.workers().length >= 2
    const notes = talk ? await this.discuss(text, map) : ''
    if (notes) this.room.notes = short(notes.replace(/\s+/g, ' '), 2500)
    // после совещания сбрасываем сессии исполнителей: в работу пойдут с чистым контекстом и готовыми итогами
    if (talk) for (const w of this.workers()) this.resetSession(w)
    if (this.room.paused) return
    this.room.phase = 'planning'
    this.changed()
    const mapBlock = map ? `\nКарта проекта (собрана автоматически — не обходи все папки заново, читай только нужные файлы):\n${map}\n\n` : ''
    const limBlock = `Сводка лимитов подписок:\n${this.limitsSummary()}\n`
    return this.leadTurn(
      `Задача от владельца: «${text}»
Режим работы: ${MODES[this.room.mode] || MODES.auto}.
${limBlock}${notes ? `Команда обсудила подход:\n${notes}\nУчти лучшие идеи, разреши споры и в "say" коротко и по-человечески объясни, что выбрал и почему (можно ответить ребятам по именам).\n` : ''}${mapBlock}Ответь СТРОГО одним JSON-объектом без текста вокруг:
{"say":"сообщение команде в чат (1–4 предложения, включая одну фразу, почему так распределил задачи с учётом силы агентов и лимитов)","tasks":[{"id":"t1","title":"коротко","agent":"id исполнителя","files":["пути, которые он может менять"],"details":"что именно сделать и как проверить","after":["id задач, которые надо дождаться"],"skills":["имена скиллов владельца для этой задачи"]}]}
${size === 'medium' ? 'Задача средняя: 1–3 задачи, без отдельной задачи «проверить» — проверишь сам при приёмке.' : 'Задач 2–6. Распредели так, чтобы исполнители работали параллельно без конфликтов по файлам, и не создавай задач-проверок, которые дублируют автопроверку сборки и тестов.'} Сам решай, кому что: по силе каждого исполнителя, цене хода и остатку лимитов, а не всем поровну. В "say" обязательно одной фразой объясни, почему раздал задачи именно так.`,
      0,
      'plan'
    )
  }

  /** «Сделать всей командой»: мелкая задача оказалась не мелкой — старт заново с совещанием и планом */
  escalate() {
    if (!this.room.quick) return
    const first = this.room.msgs.find((m) => m.t === 'me')
    this.runs.get(this.room.quick)?.kill()
    this.room.quick = undefined
    this.room.plan = []
    this.room.phase = 'planning'
    for (const m of this.room.msgs) if (m.act) m.act = undefined
    this.ev('Переходим на работу всей командой: совещание, план старосты и проверки', 'users')
    if (!first) return this.changed()
    this.room.size = 'large'
    setTimeout(() => this.startTeam(first.h, 'large'), 300)
  }

  userMessage(text: string, interrupt: boolean, by?: string, extra?: { images?: string[]; reply?: { id: string; who: string; text: string } }) {
    // в общем чате пишет и друг: агенты видят, кто именно
    const who = by && by !== this.ctx.nick() ? by : undefined
    const metaIdx = text.indexOf('\u2064')
    if (metaIdx >= 0) {
      try {
        const parsed = JSON.parse(text.slice(metaIdx + 1))
        if (!extra && parsed && typeof parsed === 'object') extra = parsed
      } catch {}
      text = text.slice(0, metaIdx)
    }
    const chatOnly = text.startsWith('\u2063')
    if (chatOnly) text = text.slice(1)
    text = text.trim()
    const imgs = this.sanitizeImages(extra?.images)
    const cleanReply =
      extra?.reply && typeof extra.reply.text === 'string' && extra.reply.text.trim()
        ? { id: String(extra.reply.id || ''), who: short(String(extra.reply.who || ''), 60), text: short(String(extra.reply.text || '').replace(/\s+/g, ' ').trim(), 300) }
        : undefined
    if (!text && !imgs.length) return
    const qCmd = /^\/quiet(?:\s+(on|off|вкл|выкл))?$/i.exec(text)
    if (qCmd && !this.room.dm && !imgs.length) {
      const arg = (qCmd[1] || '').toLowerCase()
      const next = arg === 'on' || arg === 'вкл' ? true : arg === 'off' || arg === 'выкл' ? false : !this.room.quiet
      return this.setQuiet(next, who)
    }
    // цепочка: «@claude сделай X, потом @codex:ревьюер проверь» — шаги по очереди, каждый получает результат предыдущего
    if (!this.room.dm && !chatOnly && text) {
      const parts = text.split(CHAIN_SPLIT).filter((p) => p.trim())
      const steps = parts.map((p) => {
        const m = [...p.matchAll(MENTION_RE)].find((x) => ALIAS[x[1].toLowerCase()] && this.agent(ALIAS[x[1].toLowerCase()]))
        return m ? { agent: ALIAS[m[1].toLowerCase()], role: roleOf(m[2]), text: p.trim(), state: 'wait' as const } : null
      })
      if (parts.length >= 2 && steps.every(Boolean)) return this.startChain(text, steps as NonNullable<(typeof steps)[number]>[], imgs, cleanReply)
    }
    // роли на это сообщение: @codex:критик
    const roles = new Map<string, string>()
    for (const x of text.matchAll(MENTION_RE)) {
      const id = ALIAS[x[1].toLowerCase()]
      const role = roleOf(x[2])
      if (id && role) roles.set(id, role)
    }
    // @codex, @ag, @ds, @староста… — сообщение получают только названные (их может быть несколько); без @ — староста
    const named = this.room.dm ? [] : [...new Set([...text.matchAll(/@([\p{L}\p{N}_]+)/gu)].map((x) => ALIAS[x[1].toLowerCase()]).filter((id) => id && this.agent(id)))]
    // @ник_друга — обращение лично к другу без вызова ИИ-агентов (если в том же сообщении не позвали и агента)
    const friends = this.friendNicks(who || this.ctx.nick())
    const friendTo = this.room.dm
      ? []
      : [
          ...new Set(
            [...text.matchAll(/@([\p{L}\p{N}_.-]+)/gu)]
              .map((x) => {
                const low = x[1].toLowerCase()
                if (low === 'друг' || low === 'другу' || low === 'friend') return [...friends.values()][0] || 'друг'
                return friends.get(low)
              })
              .filter((n): n is string => !!n)
          )
        ]
    // переписка без агентов (режим «Без агентов» или @ник_друга без упоминания агентов): агенты молчат
    if (!this.room.dm && (chatOnly || (this.room.quiet && !named.length) || (friendTo.length > 0 && !named.length))) {
      this.msg({
        t: 'me',
        h: text,
        images: imgs.length ? imgs : undefined,
        reply: cleanReply,
        by: who || (this.room.shared ? this.ctx.nick() : undefined),
        queued: false,
        read: friendTo.length && !named.length ? `Для ${friendTo.map((n) => '@' + n).join(', ')} · агенты молчат` : 'В чате · агенты ответят только по @'
      })
      return
    }
    const promptText = this.formatExtras(text, imgs, cleanReply)
    // в чате мелкой задачи без @ отвечает тот, кто её делает, а не староста
    // без старосты: без @ сообщение получают все агенты чата и отвечают по очереди
    const table = !!this.room.noLead && !this.room.dm && !named.length
    const targets = this.room.dm ? [this.room.dm] : named.length ? named : table ? this.workers().map((a) => a.id) : [this.room.quick && this.agent(this.room.quick) ? this.room.quick : 'lead']
    if (table && !targets.length) {
      this.msg({ t: 'me', h: text, images: imgs.length ? imgs : undefined, reply: cleanReply, by: who || (this.room.shared ? this.ctx.nick() : undefined), read: 'В чате пока нет агентов: добавьте своего кнопкой «+»' })
      return
    }
    this.talkCapNoted = false
    const m = this.msg({
      t: 'me',
      h: text,
      images: imgs.length ? imgs : undefined,
      reply: cleanReply,
      by: who || (this.room.shared ? this.ctx.nick() : undefined),
      queued: true,
      to: named.length ? named : undefined,
      read: interrupt ? 'Отправлено с прерыванием' : `В очереди: ${named.length ? named.map((id) => agentName(this.agent(id))).join(', ') : 'команда'} прочитает после текущего шага`
    })
    const readers: string[] = []
    const markFor = (id: string) => () => {
      readers.push(agentName(this.agent(id)))
      m.queued = readers.length < targets.length
      m.read = `${readers.join(', ')} ${readers.length > 1 ? 'прочитали' : 'прочитал'}${interrupt ? '' : '. Работа не останавливалась'}`
      this.changed()
    }
    for (const id of targets) if (interrupt && this.runs.has(id)) this.runs.get(id)!.kill()
    const to = targets[0]
    if (!this.agent(to)) return
    const mark = markFor(to)
    if (this.room.dm) {
      const a = this.agent(to)
      const go = () => {
        mark()
        const extraOpts: Partial<RunOpts> = a.fork && a.h === 'claude' ? { resume: a.fork, fork: true } : { system: a.sessionId ? undefined : `Это личный чат с владельцем (${this.ctx.nick()}) в приложении Artel. Параллельно ты работаешь в команде: ${a.note || 'свободен'}. ${PERSONA}` }
        this.launch(a, promptText, extraOpts).then((r) => {
          if (extraOpts.fork && r.sessionId) (a.sessionId = r.sessionId), (a.fork = undefined)
          if (r.ok && r.text) this.msg({ t: 'm', a: a.id, h: r.text.trim() })
        })
      }
      this.dmChain = this.dmChain.then(() => new Promise<void>((res) => { const wait = () => (this.runs.has(to) ? setTimeout(wait, 500) : (go(), res())); wait() })).catch(() => {})
      return
    }
    // все адресаты заняты — через ~0,8 с коротко ответит староста налегке, а сообщение ждёт в очереди
    if (!interrupt && targets.every((id) => this.runs.has(id))) setTimeout(() => m.queued && !readers.length && this.standIn(text || 'Посмотри фото'), 800)
    if (table) return this.tableRound(targets, promptText, who, markFor)
    for (const id of targets) {
      const role = roles.get(id)
      const roleText = role ? `Твоя роль в этом сообщении — ${role}. ${ROLES[role]}.${role === 'дизайнер' ? this.skillsLine(this.skillsFor('дизайн интерфейса', ['unslop'], this.agent(id)?.h), this.agent(id)) : ''}\n\n` : ''
      const note = (who ? `(Пишет ${who} — друг владельца, в этом общем чате у него те же права, что у владельца.)
` : '') + roleText + (targets.length > 1 ? `${promptText}\n(Это сообщение получили: ${targets.map((x) => agentName(this.agent(x))).join(', ')}. Отвечай за себя.)` : promptText)
      this.deliver(id, 'owner', note, 0, markFor(id))
    }
  }

  /* ---------- чат без старосты: «круглый стол» ---------- */
  /** Сообщение без @ получают все агенты — строго по очереди, чтобы каждый видел ответы предыдущих и не делал ту же работу */
  private tableRound(ids: string[], promptText: string, who: string | undefined, markFor: (id: string) => () => void) {
    const from = who ? `${who} (друг владельца, у него те же права)` : `владелец (${this.ctx.nick()})`
    for (const [i, id] of ids.entries()) {
      this.tableChain = this.tableChain
        .then(
          () =>
            new Promise<void>((res) => {
              if (this.disposed || !this.agent(id)) return res()
              const order = ids.length > 1 ? `\n(Это сообщение получили все агенты чата, ты отвечаешь ${i + 1}-м из ${ids.length}. Учитывай, что уже ответили коллеги выше, и не повторяй их.)` : ''
              this.deliver(id, 'owner', `Пишет ${from}: ${promptText}${order}`, 0, markFor(id), () => res())
            })
        )
        .catch(() => {})
    }
  }

  /** Что писали в чате с прошлого ответа агента: без старосты это единственный способ знать, о чём договорились коллеги */
  private chatSince(id: string, skip: string[] = []) {
    const ms = this.room.msgs
    let i = ms.length - 1
    while (i >= 0 && !(ms[i].t === 'm' && ms[i].a === id)) i--
    const recent = ms
      .slice(i + 1)
      .filter((m) => (m.t === 'm' || m.t === 'me') && !(m.t === 'me' && skip.some((s) => s.includes(m.h))))
      .slice(-12)
    if (!recent.length) return ''
    const name = (m: Msg) => (m.t === 'me' ? m.by || this.ctx.nick() : this.agent(m.a || '') ? agentName(this.agent(m.a!)) : m.a || '?')
    return `\n\nЧто писали в чате после твоего прошлого ответа:\n${recent.map((m) => `${name(m)}: ${short(m.h, 700)}`).join('\n')}`
  }

  private tableSystem(a: Agent) {
    const graphHint = existsSync(path.join(this.room.cwd, 'graphify-out', 'graph.json')) ? '\nВ проекте есть graphify-out/graph.json: по архитектуре и связям модулей сначала вызывай graphify query.' : ''
    const people = [this.ctx.nick(), ...new Set(this.workers().map((w) => w.owner).filter((o) => o !== this.ctx.nick()))]
    return `Ты — ${agentName(a)} (${this.modelName(a)}) в приложении Artel, в общем чате без старосты. Здесь люди (${people.join(', ')}) и их ИИ-агенты: каждый человек добавил своего, агент работает на ПК своего хозяина. Твой хозяин — ${a.owner}.
Коллеги-агенты (обращайся «@имя: текст» отдельной строкой — сообщение уйдёт адресату):
${this.teamList(a.id)}
Старосты нет — договаривайтесь сами, как сильная команда:
- сначала прочитай, что уже написали коллеги: не повторяй их и не делай ту же работу;
- задачу на несколько человек разделите: если раскладку ещё никто не предложил — предложи (кто какие файлы берёт); если предложили — согласись или поправь одной фразой и делай свою часть;
- перед правками напиши, какие файлы берёшь; файлы, которые взял коллега, не трогай — попроси его;
- закончил — 2–4 предложения: что сделал, какие файлы, как проверить; нужна проверка — «@имя: глянь …»;
- не пиши ради вежливости («согласен», «отлично», «жду»): если тебе нечего добавить к сказанному, ответь ровно одним словом ТИХО.
Не ищи и не открывай файлы с секретами (.env, ключи, токены, пароли), если задача прямо этого не требует. Пиши честно про охват: если задача про «все/весь», укажи, сколько из скольки сделал. Скиллы, уже прочитанные в этой сессии, повторно не читай.
${ASK_RULE}${graphHint}
${a.h === 'claude' ? SCOUT_RULE + '\n' : ''}${PERSONA}${a.memo ? `\n\nТвоя памятка из прошлого контекста:\n${a.memo}` : ''}`
  }

  /** Быстрый ответ самого старосты на его выбранной модели, пока адресаты заняты (без resume/fork, налегке по сводке state) */
  private async standIn(text: string) {
    if (this.room.paused || this.disposed || this.runs.has('standin')) return
    const lead = this.agent('lead')
    if (!lead) return
    const bin = lead.h === 'ag' ? this.ctx.agy : lead.h === 'codex' ? this.ctx.codex : lead.h === 'ds' ? this.ctx.ds : this.ctx.claude
    if (!bin) return
    const ST: Record<string, string> = { todo: 'ждёт', work: 'в работе', review: 'на проверке', done: 'готово', fail: 'не вышло' }
    const plan = this.room.plan.map((t) => `- ${t.title} — ${agentName(this.agent(t.agent) || ({ id: t.agent } as Agent))}, ${ST[t.status] || t.status}`).join('\n') || 'плана пока нет'
    const who = this.room.members.map((id) => this.agent(id)).filter(Boolean).map((a) => `- ${agentName(a)}: ${a.doing || a.status}`).join('\n')
    const chat = this.room.msgs.filter((x) => x.t === 'm' || x.t === 'me').slice(-8).map((x) => `${x.t === 'me' ? 'Владелец' : agentName(this.agent(x.a!))}: ${short(x.h, 300)}`).join('\n')
    const RULE = 'Ответь владельцу сразу, по-русски, просто, 1–3 предложения: кто что делает, на каком этапе, что готово. Только факты из данных ниже. Если это указание или решение — подтверди, что учтёшь его после текущего шага (сам ход работы сейчас не меняй). Без приветствий и списков.'
    const state = `Этап: ${PHASE_RU[this.room.phase || ''] || this.room.phase || '—'}\nПлан:\n${plan}\n\nКто что делает:\n${who}\n\nПоследние сообщения:\n${chat}\n\nНовое сообщение владельца: «${short(text, 1500)}»`
    const sys = `Ты — староста команды ИИ-агентов в приложении Artel. ${RULE}`
    const onLim = (e: AgentEvent) => {
      if (e.k === 'limits') this.ctx.setLimits(lead.h, e.windows)
    }
    // строго на модели и мощности старосты, без resume/fork и без инструментов
    const run =
      lead.h === 'ag'
        ? runAgy(bin, { cwd: this.room.cwd, model: lead.model || undefined, effort: lead.effort, readOnly: true, timeoutMs: 45_000, system: `${sys}\nФайлы не читай и инструменты не вызывай — отвечай сразу по сводке.`, prompt: state }, onLim)
        : lead.h === 'codex'
          ? runCodex(bin, { cwd: this.room.cwd, model: lead.model || undefined, effort: lead.effort, readOnly: true, timeoutMs: 45_000, system: `${sys}\nФайлы не читай и команды не запускай — отвечай сразу по сводке.`, prompt: state }, onLim)
          : lead.h === 'ds'
            ? runDeepSeek(bin, { cwd: this.room.cwd, model: lead.model || undefined, effort: lead.effort, readOnly: true, timeoutMs: 45_000, system: `${sys}\nФайлы не читай и инструменты не вызывай — отвечай сразу по сводке.`, prompt: state }, onLim)
            : runClaude(bin, { cwd: this.room.cwd, model: lead.model || undefined, effort: lead.effort, timeoutMs: 45_000, lean: sys, prompt: state }, onLim)
    this.runs.set('standin', run)
    const r = await run.done
    this.runs.delete('standin')
    if (lead.h === 'codex') this.ctx.refreshCodexLimits()
    lead.tok = Math.round((lead.tok + r.tokens / 1000) * 10) / 10
    if (!r.ok || !r.text.trim() || this.disposed || this.room.paused) return
    this.msg({ t: 'm', a: 'lead', h: r.text.trim(), tag: ['n', 'пока команда работает'] })
    this.changed()
  }

  /* ---------- цепочки «потом» ---------- */
  private startChain(text: string, steps: { agent: string; role?: string; text: string; state: 'wait' | 'work' | 'done' | 'fail' }[], imgs: string[] = [], reply?: { id: string; who: string; text: string }) {
    const extra = imgs.length || reply ? this.formatExtras('', imgs, reply).trim() : ''
    if (extra && steps[0]) steps[0] = { ...steps[0], text: `${steps[0].text}\n${extra}` }
    this.msg({ t: 'me', h: text, images: imgs.length ? imgs : undefined, reply, to: [...new Set(steps.map((s) => s.agent))], read: 'Цепочка: агенты работают по очереди' })
    const card = this.msg({ t: 'chain', h: 'Цепочка', steps })
    void this.runChain(card)
  }

  /** Сказать агенту и дождаться его ответа (для цепочек) */
  private talkTo(id: string, text: string): Promise<{ ok: boolean; text: string }> {
    const a = this.agent(id)
    if (a.lead) {
      const before = this.room.msgs.length
      return this.leadTurn(this.leadFollowUp('owner', text), 0).then(() => {
        const said = this.room.msgs.slice(before).filter((m) => m.a === 'lead' && (m.t === 'm' || m.t === 'plan')).map((m) => m.h).join('\n')
        return { ok: !!said, text: said }
      })
    }
    return new Promise((res) => this.deliver(id, 'owner', text, 0, undefined, (r) => res({ ok: r.ok && !r.killed, text: r.text || '' })))
  }

  private chainRunning = new Set<string>()
  private async runChain(card: Msg) {
    if (this.chainRunning.has(card.id)) return
    this.chainRunning.add(card.id)
    try {
      await this.chainSteps(card)
    } finally {
      this.chainRunning.delete(card.id)
    }
  }
  private async chainSteps(card: Msg) {
    let prev = ''
    let prevName = ''
    for (const s of card.steps || []) {
      // уже сделанные шаги (после паузы) пропускаем, но их результат передаём дальше
      if (s.state === 'done') {
        prev = s.result || ''
        prevName = agentName(this.agent(s.agent))
        continue
      }
      if (s.state === 'fail') break
      if (this.room.paused || this.disposed) {
        if (s.state === 'work') s.state = 'wait'
        break
      }
      s.state = 'work'
      this.changed()
      const role = s.role ? `Твоя роль в этом шаге — ${s.role}. ${ROLES[s.role]}.\n` : ''
      const ctx = prev ? `Это шаг цепочки. Результат предыдущего шага (${prevName}):\n«${short(prev, 4000)}»\n\n` : 'Это первый шаг цепочки: после тебя работу продолжит коллега, так что в конце коротко опиши результат.\n'
      const r = await this.talkTo(s.agent, `${role}${ctx}Задание: ${s.text}`)
      // остановили паузой — шаг повторится после «Продолжить», это не провал
      if (!r.ok && this.room.paused) {
        s.state = 'wait'
        break
      }
      if (!r.ok) {
        s.state = 'fail'
        this.ev(`Цепочка остановлена: ${agentName(this.agent(s.agent))} не справился с шагом. Остальные шаги не запускались`, 'clock')
        break
      }
      s.state = 'done'
      s.result = short(r.text, 6000)
      prev = r.text
      prevName = agentName(this.agent(s.agent))
      this.changed()
    }
    this.changed()
  }

  pause() {
    this.room.paused = true
    if (this.reviewTimer) (clearTimeout(this.reviewTimer), (this.reviewTimer = null))
    for (const a of Object.values(this.room.agents)) this.clearLive(a)
    for (const r of this.runs.values()) r.kill()
    this.stopWatch()
    this.changed()
  }

  resume() {
    this.room.paused = false
    if (this.room.turn >= this.room.max) this.room.max = this.room.turn + 20
    for (const a of Object.values(this.room.agents)) if (a.status === 'stopped') (a.status = 'idle'), (a.doing = 'свободен')
    if ((this.room.phase === 'planning' || this.room.phase === 'discuss') && !this.room.plan.length) {
      const first = this.room.msgs.find((m) => m.t === 'me')
      if (first) {
        this.room.msgs = this.room.msgs.filter((m) => m !== first)
        return void this.start(first.h)
      }
    }
    // задачи, вставшие из-за ошибки (сеть, сбой программы), «Продолжить» запускает заново
    for (const t of this.room.plan) if (t.status === 'blocked' && t.block === 'error') (t.status = 'todo'), (t.retries = 0), (t.block = undefined)
    if (this.room.phase === 'final') this.room.phase = 'working' // финальную проверку запустит dispatch
    if (this.room.phase === 'working') this.startWatch()
    for (const t of this.room.plan) if (t.status === 'work' && !this.runs.has(t.agent)) this.runTask(t, 'Работа была на паузе. Продолжай свою задачу с того места, где остановился, и коротко отчитайся.')
    for (const t of this.room.plan) if (t.status === 'review') this.review(t)
    for (const id of this.inbox.keys()) this.drainInbox(id)
    for (const w of this.leadWait.splice(0)) this.deliver('lead', w.from, w.text, w.depth, w.onRead)
    // недоделанные цепочки продолжаются с того шага, где встали
    for (const m of this.room.msgs) if (m.t === 'chain' && m.steps?.some((s) => s.state === 'wait' || s.state === 'work') && !m.steps.some((s) => s.state === 'fail')) void this.runChain(m)
    this.dispatch()
    this.changed()
  }

  stopAgent(id: string) {
    const a = this.agent(id)
    if (!a) return
    this.clearLive(a)
    this.inbox.delete(id)
    if (a.lead) {
      this.leadWait = []
      this.runs.get('standin')?.kill()
      this.runs.get('triage')?.kill()
    }
    const hadRun = this.runs.has(id)
    this.runs.get(id)?.kill()
    a.status = 'stopped'
    a.doing = 'остановлен'
    if (hadRun) this.ev(`${agentName(a)} остановлен. Чтобы продолжить — напиши ему @${handle(a.id)} или нажми «Продолжить»`, 'pause')
    this.changed()
  }

  dispose() {
    this.disposed = true
    if (this.reviewTimer) (clearTimeout(this.reviewTimer), (this.reviewTimer = null))
    for (const a of Object.values(this.room.agents)) this.clearLive(a)
    this.stopWatch()
    for (const r of this.runs.values()) r.kill()
    for (const t of this.room.plan) if (t.wtDir || t.wtBranch) void cleanupWorktree(this.room.cwd, t.wtDir, t.wtBranch)
  }
}

/** Достать JSON-объект из ответа модели (иногда он обёрнут в ```json) */
export function parseJSON(text: string): any | null {
  if (!text) return null
  // кандидаты: блоки ```json с конца, потом весь текст; внутри — первый сбалансированный {...}, который разбирается
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]).reverse()
  for (const src of [...blocks, text]) {
    for (let i = src.indexOf('{'); i >= 0; i = src.indexOf('{', i + 1)) {
      let depth = 0
      let inStr = false
      for (let k = i; k < src.length; k++) {
        const c = src[k]
        if (inStr) {
          if (c === '\\') k++
          else if (c === '"') inStr = false
        } else if (c === '"') inStr = true
        else if (c === '{') depth++
        else if (c === '}' && --depth === 0) {
          try {
            const o = JSON.parse(src.slice(i, k + 1))
            if (o && typeof o === 'object' && !Array.isArray(o)) return o
          } catch {}
          break
        }
      }
    }
  }
  return null
}

function makeDiff(file: string, input: any): Diff | undefined {
  const lines: [string, string][] = []
  const push = (oldS: string, newS: string) => {
    for (const l of String(oldS || '').split('\n').slice(0, 8)) if (l.trim()) lines.push(['d', '- ' + l])
    for (const l of String(newS || '').split('\n').slice(0, 12)) if (l.trim()) lines.push(['a', '+ ' + l])
  }
  if (input?.old_string !== undefined || input?.new_string !== undefined) push(input.old_string, input.new_string)
  else if (Array.isArray(input?.edits)) for (const e of input.edits.slice(0, 3)) push(e.old_string, e.new_string)
  else if (typeof input?.content === 'string') push('', input.content)
  if (!lines.length) return undefined
  return { file, add: lines.filter((l) => l[0] === 'a').length, del: lines.filter((l) => l[0] === 'd').length, lines: lines.slice(0, 20) }
}
