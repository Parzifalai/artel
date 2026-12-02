// Поиск установленных Claude Code и Codex на ПК пользователя.
// Artel запускает именно их, поэтому агенты работают на подписках владельца, без API-ключей.
import { execFile, execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import os from 'node:os'

export interface Bin {
  cmd: string // исполняемый файл
  pre: string[] // аргументы перед нашими (например путь к codex.js для node)
  env?: Record<string, string> // доп. переменные окружения для запуска (например ELECTRON_RUN_AS_NODE=1 у DeepSeek Harness)
}

const isWin = process.platform === 'win32'

/** Дополнительные папки PATH на macOS (при запуске из Finder/Dock Homebrew и nvm не попадают в PATH) */
export function extraMacPaths(): string[] {
  if (process.platform !== 'darwin') return []
  const home = os.homedir()
  const dirs = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.volta', 'bin')]
  const nvmDir = join(home, '.nvm', 'versions', 'node')
  if (existsSync(nvmDir)) {
    try {
      for (const v of readdirSync(nvmDir).sort().reverse()) dirs.push(join(nvmDir, v, 'bin'))
    } catch {}
  }
  return dirs.filter((d) => existsSync(d))
}

function onPath(names: string[]): string | null {
  const dirs = [...(process.env.PATH || '').split(delimiter), ...extraMacPaths()]
  for (const dir of dirs) {
    for (const n of names) {
      const p = join(dir, n)
      if (dir && existsSync(p)) return p
    }
  }
  return null
}

export function findClaude(): Bin | null {
  const local = join(os.homedir(), '.local', 'bin', isWin ? 'claude.exe' : 'claude')
  if (existsSync(local)) return { cmd: local, pre: [] }
  const p = onPath(isWin ? ['claude.exe'] : ['claude'])
  if (p) return { cmd: p, pre: [] }
  const node = onPath(isWin ? ['node.exe'] : ['node'])
  const js = join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
  if (node && existsSync(js)) return { cmd: node, pre: [js] }
  return null
}

export function findCodex(): Bin | null {
  const p = onPath(isWin ? ['codex.exe'] : ['codex'])
  if (p) return { cmd: p, pre: [] }
  // npm-установка на Windows: запускаем codex.js через node (обёртку .cmd без shell запустить нельзя)
  const node = onPath(isWin ? ['node.exe'] : ['node'])
  const js = join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  if (node && existsSync(js)) return { cmd: node, pre: [js] }
  return null
}

/** Antigravity CLI (agy) — фоновый режим Antigravity с моделями Gemini */
export function findAgy(): Bin | null {
  const p = join(os.homedir(), '.gemini', 'bin', isWin ? 'agy.exe' : 'agy')
  if (existsSync(p)) return { cmd: p, pre: [] }
  const q = onPath(isWin ? ['agy.exe'] : ['agy'])
  return q ? { cmd: q, pre: [] } : null
}

/** DeepSeek Harness (dsh) — настольное приложение или установленный CLI */
export function findDeepSeek(): Bin | null {
  if (isWin) {
    const appDir = join(process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness')
    const exe = join(appDir, 'DeepSeek Harness.exe')
    const asar = join(appDir, 'resources', 'app.asar')
    const unpackedCli = join(appDir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    const asarCli = join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    if (existsSync(exe) && existsSync(asar)) return { cmd: exe, pre: ['--expose-internals', asarCli], env: { ELECTRON_RUN_AS_NODE: '1' } }
    if (existsSync(exe) && existsSync(unpackedCli)) return { cmd: exe, pre: ['--expose-internals', unpackedCli], env: { ELECTRON_RUN_AS_NODE: '1' } }
  } else if (process.platform === 'darwin') {
    const macBin = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    if (existsSync(macBin)) return { cmd: macBin, pre: [] }
    if (existsSync('/usr/local/bin/dsh')) return { cmd: '/usr/local/bin/dsh', pre: [] }
  }
  const q = onPath(isWin ? ['dsh.exe', 'dsh'] : ['dsh'])
  return q ? { cmd: q, pre: [] } : null
}

/** Настройки DeepSeek Harness из ~/.dsh (выбранная модель и вход в аккаунт) */
export function dshConfig(): { model: string; effort: string; hasAccount: boolean } {
  const home = process.env.DSH_HOME || join(os.homedir(), '.dsh')
  const hasAccount = existsSync(join(home, '.credentials.yaml'))
  try {
    const t = readFileSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
    const model = /^\s*model:\s*([\w.-]+)/m.exec(t)?.[1] || 'deepseek-flash'
    const effort = /^\s*reasoningEffort:\s*([\w-]+)/m.exec(t)?.[1] || 'high'
    return { model, effort, hasAccount }
  } catch {
    return { model: 'deepseek-flash', effort: 'high', hasAccount }
  }
}

/** Лимиты подписки Codex: последняя запись rate_limits в самой свежей сессии */
export function codexLimits(): { used: number; windowMin: number; resetsAt: number; plan: string } | null {
  try {
    for (const f of codexSessions()) {
      const txt = tail(f)
      const i = txt.lastIndexOf('"rate_limits":')
      if (i < 0) continue
      const m = /"primary":\{"used_percent":([\d.]+),"window_minutes":(\d+),"resets_at":(\d+)\}[\s\S]*?"plan_type":"?([\w-]*)"?/.exec(txt.slice(i, i + 800))
      return m ? { used: +m[1], windowMin: +m[2], resetsAt: +m[3], plan: m[4] } : null
    }
  } catch {}
  return null
}

/** Настоящий размер контекста сессии Codex: последний запрос (last_token_usage) и окно модели */
export function codexContext(threadId: string): { used: number; max: number } | null {
  try {
    let n = 0
    for (const f of codexSessions()) {
      if (++n > 400) break
      if (!f.includes(threadId)) continue
      const txt = tail(f)
      const i = txt.lastIndexOf('"last_token_usage":')
      const used = i >= 0 ? Number(/"input_tokens":(\d+)/.exec(txt.slice(i, i + 300))?.[1] || 0) : 0
      const w = txt.lastIndexOf('"model_context_window":')
      const max = w >= 0 ? Number(/(\d+)/.exec(txt.slice(w + 22, w + 40))?.[1] || 258400) : 258400
      return { used, max }
    }
  } catch {}
  return null
}

/** Сколько «настоящих» токенов (новые входные + ответ, без чтений из кэша) сессия Codex уже потратила всего.
 *  Codex в turn.completed отдаёт сумму за весь разговор, поэтому расход шага = итог после − итог до */
export function codexSpent(threadId: string): number {
  try {
    let n = 0
    for (const f of codexSessions()) {
      if (++n > 400) break
      if (!f.includes(threadId)) continue
      const txt = tail(f)
      const i = txt.lastIndexOf('"total_token_usage":')
      if (i < 0) return 0
      const s = txt.slice(i, i + 400)
      const num = (k: string) => Number(new RegExp(`"${k}":(\\d+)`).exec(s)?.[1] || 0)
      return Math.max(0, num('input_tokens') - num('cached_input_tokens')) + num('output_tokens')
    }
  } catch {}
  return 0
}

/** Версия без заморозки окна */
export function versionAsync(b: Bin | null): Promise<string> {
  if (!b) return Promise.resolve('')
  const env = b.env ? { ...process.env, ...b.env } : process.env
  return new Promise((res) => execFile(b.cmd, [...b.pre, '--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env }, (e, out) => res(e ? '' : String(out).trim().split('\n')[0])))
}

const codexHome = () => process.env.CODEX_HOME || join(os.homedir(), '.codex')

/** Последние байты файла: сессии Codex бывают многомегабайтными, а нужное — в конце */
function tail(file: string, bytes = 65536) {
  const fd = openSync(file, 'r')
  try {
    const size = statSync(file).size
    const len = Math.min(bytes, size)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    return buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** Файлы сессий Codex от новых к старым (папки год/месяц/день по убыванию) */
function* codexSessions(): Generator<string> {
  const root = join(codexHome(), 'sessions')
  const desc = (d: string) => (existsSync(d) ? readdirSync(d).sort().reverse() : [])
  for (const y of desc(root)) for (const m of desc(join(root, y))) for (const d of desc(join(root, y, m))) {
    const dir = join(root, y, m, d)
    const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => ({ f: join(dir, f), t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t)
    for (const x of files) yield x.f
  }
}

export function version(b: Bin | null): string {
  if (!b) return ''
  try {
    const env = b.env ? { ...process.env, ...b.env } : process.env
    return execFileSync(b.cmd, [...b.pre, '--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env }).trim().split('\n')[0]
  } catch {
    return ''
  }
}

/** Модель и усилие Codex из его настроек (~/.codex/config.toml) */
export function codexConfig(): { model: string; effort: string } {
  try {
    const t = readFileSync(join(codexHome(), 'config.toml'), 'utf8')
    const model = /^model\s*=\s*"([^"]+)"/m.exec(t)?.[1] || 'по умолчанию'
    const effort = /^model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(t)?.[1] || 'medium'
    return { model, effort }
  } catch {
    return { model: 'по умолчанию', effort: 'medium' }
  }
}
