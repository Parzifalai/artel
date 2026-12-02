// Запуск агентов в фоновом режиме и перевод их «трансляции» в общий формат событий.
// Claude Code:  claude -p --output-format stream-json --verbose   (задача через stdin)
// Codex:        codex exec --json -   /   codex exec resume <id> --json -
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { codexSpent, type Bin } from './bin'

export type AgentEvent =
  | { k: 'session'; id: string }
  | { k: 'partial'; text: string }
  | { k: 'text'; text: string }
  | { k: 'think'; text: string }
  | { k: 'tool'; id: string; name: string; input: any }
  | { k: 'tool_result'; id: string; output: string; isError: boolean }
  | { k: 'stderr'; text: string }
  | { k: 'limits'; windows: { name: string; used: number; resetsAt: number }[] }

export interface RunResult {
  ok: boolean
  text: string
  sessionId?: string
  tokens: number // всего токенов за этот запуск (без дешёвых чтений из кэша)
  denials: { name: string; input: any }[]
  error?: string
  killed?: boolean
  ctx?: number // сколько токенов сейчас в контексте сессии (по последнему запросу)
}

export interface RunOpts {
  cwd: string
  prompt: string
  model?: string
  effort?: string // low | medium | high | max
  resume?: string
  fork?: boolean // продолжить с контекстом, но в новой сессии (личный чат)
  system?: string
  allowed?: string[]
  disallowed?: string[]
  readOnly?: boolean
  light?: boolean // без MCP-серверов, плагинов и хуков пользователя: быстрее старт, меньше токенов
  lean?: string // совсем налегке: своя короткая инструкция вместо системной, без инструментов (дозорный)
  noTools?: boolean // без инструментов: только ответ текстом (памятка)
  timeoutMs?: number // предельное время шага
  agents?: string // Claude: свои субагенты (JSON), например дешёвый разведчик на Haiku
  askRules?: string[] // правила «спросить владельца» поверх разрешённого (опасные команды в полном доступе)
  full?: boolean // полный доступ: команды без спроса (кроме askRules)
  network?: boolean // Codex: доступ в интернет из песочницы
  mcp?: string // Claude/Codex: путь к настройке MCP-серверов (браузер Artel и серверы владельца)
  untrusted?: boolean // общий чат: настройки и хуки из папки проекта не читать (их мог подложить другой участник)
  dirs?: string[] // доп. папки вне проекта, куда агенту можно без спроса (скиллы владельца, Temp в полном доступе)
}

export interface Run {
  done: Promise<RunResult>
  kill(): void
}

function killTree(p: ChildProcess) {
  if (!p.pid || p.exitCode !== null) return
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {})
  else p.kill('SIGTERM')
}

function lines(p: ChildProcess, onLine: (o: any) => void, onRaw: (s: string) => void) {
  const rl = readline.createInterface({ input: p.stdout! })
  rl.on('line', (l) => {
    const s = l.trim()
    if (!s) return
    try {
      onLine(JSON.parse(s))
    } catch {
      onRaw(s)
    }
  })
}

/** Защита процесса агента: таймаут шага, ошибки записи в stdin, ограниченный буфер stderr */
function guard(p: ChildProcess, o: RunOpts, onTimeout: () => void) {
  p.stdin?.on('error', () => {})
  const t = setTimeout(onTimeout, o.timeoutMs || 30 * 60_000)
  p.on('close', () => clearTimeout(t))
  let err = ''
  p.stderr?.on('data', (d) => {
    err = (err + d.toString()).slice(-4000)
  })
  return () => err
}

const EFFORT_CLAUDE: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', max: 'max' }
const EFFORT_CODEX: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', max: 'high' }

/** Прореживание живого текста (~5 раз в секунду), чтобы не забивать мост и окно на каждом токене */
function partialGate(on: (e: AgentEvent) => void, ms = 180) {
  let latest = ''
  let last = 0
  let timer: NodeJS.Timeout | null = null
  const flush = () => {
    timer = null
    last = Date.now()
    if (latest) on({ k: 'partial', text: latest })
  }
  return {
    push(text: string) {
      latest = text.slice(-800)
      const wait = ms - (Date.now() - last)
      if (wait <= 0) flush()
      else if (!timer) timer = setTimeout(flush, wait)
    },
    stop() {
      if (timer) clearTimeout(timer)
      timer = null
      latest = ''
    }
  }
}

/* ---------------- Claude Code ---------------- */
export function runClaude(bin: Bin, o: RunOpts, on: (e: AgentEvent) => void): Run {
  const args = [...bin.pre, '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages']
  if (o.model) args.push('--model', o.model)
  if (o.effort && EFFORT_CLAUDE[o.effort]) args.push('--effort', EFFORT_CLAUDE[o.effort])
  if (o.resume) args.push('--resume', o.resume)
  if (o.resume && o.fork) args.push('--fork-session')
  if (o.lean) {
    // ~1 тыс. токенов на запуск вместо ~35 тыс.: без системной инструкции Claude Code, инструментов, скиллов и плагинов
    args.push('--system-prompt', o.lean, '--tools', '', '--disable-slash-commands', '--strict-mcp-config', '--setting-sources', 'project')
  } else {
    if (o.system) args.push('--append-system-prompt', o.system)
    args.push('--permission-mode', o.readOnly ? 'default' : 'acceptEdits')
    // каждое правило отдельным аргументом: правила с запятыми внутри не ломаются
    if (o.allowed?.length) args.push('--allowedTools', ...o.allowed)
    if (o.disallowed?.length) args.push('--disallowedTools', ...o.disallowed)
    // чтение скиллов владельца и временные файлы вне проекта — без карточки «Разрешить»
    for (const d of o.dirs || []) args.push('--add-dir', d)
    // «спросить» сильнее «разрешить»: в фоне такая команда не выполнится, а придёт владельцу карточкой «Разрешить»
    if (o.askRules?.length) args.push('--settings', JSON.stringify({ permissions: { ask: o.askRules } }))
    if (o.agents && !o.noTools) args.push('--agents', o.agents)
    if (o.noTools) args.push('--tools', '')
    // налегке: только браузер Artel (если есть), без MCP, плагинов и хуков владельца — быстрее старт, меньше токенов
    if (o.light || o.untrusted) args.push('--mcp-config', o.mcp || '{"mcpServers":{}}', '--strict-mcp-config', '--setting-sources', o.untrusted ? 'user' : 'project,local')
    else if (o.mcp) args.push('--mcp-config', o.mcp)
  }

  const p = spawn(bin.cmd, args, { cwd: o.cwd, env: { ...process.env }, windowsHide: true })
  let killed = false
  const errText = guard(p, o, () => ((killed = true), killTree(p)))
  p.stdin!.write(o.prompt)
  p.stdin!.end()

  let sessionId = o.fork ? undefined : o.resume
  let lastText = ''
  let lastEmitted = ''
  let liveBuf = ''
  let lastCtx = 0
  const toolSeen = new Set<string>()
  const live = partialGate(on)
  const done = new Promise<RunResult>((resolve) => {
    let result: RunResult | null = null
    lines(
      p,
      (m) => {
        if (m.session_id && m.session_id !== sessionId) {
          sessionId = m.session_id
          on({ k: 'session', id: m.session_id })
        }
        if (m.type === 'stream_event' && !m.parent_tool_use_id) {
          const ev = m.event || {}
          if (ev.type === 'message_start') {
            liveBuf = ''
            const mu = ev.message?.usage
            if (mu) lastCtx = (mu.input_tokens || 0) + (mu.cache_read_input_tokens || 0) + (mu.cache_creation_input_tokens || 0) + (mu.output_tokens || 0)
          } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'text' && ev.content_block.text) {
            liveBuf += ev.content_block.text
            live.push(liveBuf)
          } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
            liveBuf += ev.delta.text
            live.push(liveBuf)
          }
        } else if (m.type === 'assistant') {
          const sub = !!m.parent_tool_use_id
          const mu = m.message?.usage
          if (mu && !sub) lastCtx = (mu.input_tokens || 0) + (mu.cache_read_input_tokens || 0) + (mu.cache_creation_input_tokens || 0) + (mu.output_tokens || 0)
          for (const c of m.message?.content || []) {
            if (c.type === 'text' && c.text && !sub) {
              lastText = c.text
              live.push(c.text)
              if (c.text !== lastEmitted) {
                lastEmitted = c.text
                on({ k: 'text', text: c.text })
              }
            } else if (c.type === 'thinking' && c.thinking && !sub) on({ k: 'think', text: c.thinking })
            else if (c.type === 'tool_use' && c.id && !toolSeen.has(c.id)) {
              toolSeen.add(c.id)
              on({ k: 'tool', id: c.id, name: c.name, input: c.input })
            }
          }
        } else if (m.type === 'user') {
          for (const c of m.message?.content || []) {
            if (c.type === 'tool_result') {
              const out = typeof c.content === 'string' ? c.content : (c.content || []).map((x: any) => x.text || '').join('\n')
              on({ k: 'tool_result', id: c.tool_use_id, output: out, isError: !!c.is_error })
            }
          }
        } else if (m.type === 'rate_limit_event') {
          const w = m.rate_limit_info?.unifiedWindows || {}
          const names: Record<string, string> = { five_hour: '5 часов', seven_day: 'неделя', seven_day_opus: 'неделя, Opus', seven_day_sonnet: 'неделя, Sonnet' }
          const windows = Object.entries(w).map(([k, v]: [string, any]) => ({ name: names[k] || k, used: Math.round((v.utilization || 0) * 100), resetsAt: v.resetsAt || 0 }))
          if (windows.length) on({ k: 'limits', windows })
        } else if (m.type === 'result') {
          const u = m.usage || {}
          result = {
            ok: !m.is_error,
            text: m.result || lastText,
            sessionId,
            ctx: lastCtx,
            tokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0),
            denials: (m.permission_denials || []).map((d: any) => ({ name: d.tool_name, input: d.tool_input })),
            error: m.is_error ? m.result || m.subtype : undefined
          }
        }
      },
      (raw) => on({ k: 'stderr', text: raw })
    )
    p.on('error', (e) => (live.stop(), resolve({ ok: false, text: '', tokens: 0, denials: [], error: e.message })))
    p.on('close', (code) => {
      live.stop()
      if (result) resolve({ ...result, killed })
      else resolve({ ok: false, text: lastText, sessionId, tokens: 0, denials: [], killed, error: killed ? 'остановлен' : errText().trim().slice(-400) || `код выхода ${code}` })
    })
  })
  return { done, kill: () => (live.stop(), (killed = true), killTree(p)) }
}

/* ---------------- Antigravity (agy, модели Gemini) ---------------- */
// Названия инструментов Antigravity переводим в привычные (Read, Edit, Bash…), чтобы лента была единой
function agyTool(name: string, p: any): { name: string; input: any } {
  const file = p?.AbsolutePath || p?.TargetFile || p?.Path || p?.FilePath || p?.File
  const n = name.toLowerCase()
  if (/search_web|web_search|read_url/.test(n)) return { name: 'WebSearch', input: { query: p?.query || p?.Query || p?.Url || p?.url || '' } }
  if (/read|view_file|view_code/.test(n) && file) return { name: 'Read', input: { file_path: file } }
  if (/write|replace|edit|create_file/.test(n) && file) return { name: 'Edit', input: { file_path: file, old_string: p?.TargetContent ?? p?.Target, new_string: p?.ReplacementContent ?? p?.Replacement ?? p?.CodeContent ?? p?.Content } }
  if (/command|terminal|shell/.test(n)) return { name: 'Bash', input: { command: p?.CommandLine || p?.Command || '' } }
  if (/grep|search|find|list_dir/.test(n)) return { name: 'Grep', input: { pattern: p?.Query || p?.Pattern || p?.SearchPath || file || name, path: p?.SearchPath || p?.DirectoryPath } }
  if (/browser/.test(n)) return { name: 'browser', input: { action: name, url: p?.Url } }
  return { name, input: p }
}

export function runAgy(bin: Bin, o: RunOpts, on: (e: AgentEvent) => void): Run {
  const args = [...bin.pre, '--output-format', 'stream-json', '--mode', o.readOnly ? 'plan' : o.full ? 'auto' : 'accept-edits', '--print-timeout', '25m']
  if (o.full && !o.readOnly) args.push('--dangerously-skip-permissions')
  if (o.model) args.push('--model', o.model)
  if (o.resume) args.push('--conversation', o.resume)
  for (const d of o.dirs || []) args.push('--add-dir', d)
  // в фоне Antigravity не может спросить разрешение на команду и молча отказывает — разрешаем безопасные заранее.
  // Правила передаём файлом: JSON в командной строке Windows теряет кавычки, и agy его не принимал
  let settingsFile = ''
  if (!o.full && o.allowed?.length) {
    settingsFile = path.join(os.tmpdir(), `artel-agy-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`)
    writeFileSync(settingsFile, JSON.stringify({ permissions: { allow: o.allowed, ask: o.askRules || [] } }))
    args.push('--settings', settingsFile)
  }
  let prompt = o.system && !o.resume ? `${o.system}\n\n---\n\n${o.prompt}` : o.prompt
  // задача у agy передаётся в командной строке, а у Windows предел ~32 тыс. символов
  if (prompt.length > 24000) prompt = prompt.slice(0, 8000) + '\n…(середина сокращена)…\n' + prompt.slice(-15000)
  args.push('-p', prompt) // у agy задача должна идти последней

  const p = spawn(bin.cmd, args, { cwd: o.cwd, env: { ...process.env }, windowsHide: true })
  let killed = false
  const errText = guard(p, o, () => ((killed = true), killTree(p)))
  p.stdin!.end()
  let sessionId = o.resume
  const thinkBuf = new Map<number, string>()
  const textBuf = new Map<number, string>()
  const toolSeen = new Set<number>()
  const cmds = new Map<number, string>() // команды терминала по номеру шага: какую из них agy отклонил
  const failed = new Set<number>()
  let lastText = ''
  let lastCtx = 0
  // реальный расход считаем по шагам этого запуска: итог в result у agy накопительный за весь разговор
  // (при --conversation он включает все прошлые запуски), а input_tokens шага — уже без чтений из кэша
  let runTok = 0
  const live = partialGate(on)
  const done = new Promise<RunResult>((resolve) => {
    let result: RunResult | null = null
    lines(
      p,
      (m) => {
        if (m.event === 'init' && m.conversation_id) {
          sessionId = m.conversation_id
          on({ k: 'session', id: m.conversation_id })
        } else if (m.event === 'step_update') {
          const s = m.step_update || {}
          if (s.step_type === 'tool' && s.tool_name) {
            if (!toolSeen.has(s.step_index)) {
              toolSeen.add(s.step_index)
              const t = agyTool(s.tool_name, s.tool_info?.parameters || {})
              if (t.name === 'Bash' && t.input.command) cmds.set(s.step_index, String(t.input.command))
              on({ k: 'tool', id: String(s.step_index), name: t.name, input: t.input })
            }
            if (s.state === 'ERROR') failed.add(s.step_index)
            if (s.state === 'DONE' || s.state === 'ERROR') on({ k: 'tool_result', id: String(s.step_index), output: String(s.tool_info?.result || s.error || ''), isError: s.state === 'ERROR' })
          } else if (s.step_type === 'agent_response') {
            if (s.usage && s.state === 'DONE') {
              lastCtx = (s.usage.input_tokens || 0) + (s.usage.cache_read_tokens || 0) + (s.usage.output_tokens || 0)
              runTok += (s.usage.input_tokens || 0) + (s.usage.output_tokens || 0)
            }
            if (s.text_delta) {
              const cur = (textBuf.get(s.step_index) || '') + s.text_delta
              textBuf.set(s.step_index, cur)
              live.push(cur)
            }
            if (s.thinking_delta) thinkBuf.set(s.step_index, (thinkBuf.get(s.step_index) || '') + s.thinking_delta)
            if (s.state === 'DONE' && thinkBuf.get(s.step_index)) on({ k: 'think', text: thinkBuf.get(s.step_index)! })
            if (s.state === 'DONE' && textBuf.get(s.step_index)?.trim()) {
              lastText = textBuf.get(s.step_index)!.trim()
              on({ k: 'text', text: lastText })
            }
          }
        } else if (m.event === 'result') {
          const r = m.result || {}
          const u = r.usage || {}
          // запасной путь, если шаги пришли без usage: в новом разговоре итог result не накопительный
          const tokens = runTok || (o.resume ? 0 : (u.input_tokens || 0) + (u.output_tokens || 0))
          result = { ok: r.status === 'SUCCESS', text: (r.response || lastText || '').trim(), sessionId, tokens, ctx: lastCtx, denials: [], error: r.status === 'SUCCESS' ? undefined : r.error || r.status }
        }
      },
      (raw) => on({ k: 'stderr', text: raw })
    )
    p.on('error', (e) => (live.stop(), resolve({ ok: false, text: '', tokens: 0, denials: [], error: e.message })))
    p.on('close', (code) => {
      live.stop()
      if (settingsFile) rmSync(settingsFile, { force: true })
      const err = errText()
      // отказ в команде виден только в stderr. Какую команду отклонили, берём из потока: шаг из сообщения, иначе упавшая команда, иначе последняя
      let denied: { name: string; input: any }[] = []
      if (/permission[\s\S]{0,80}(auto-|soft-)?denied|soft-denying/i.test(err)) {
        const step = /step\D{0,3}(\d+)/i.exec(err)
        const cmd = (step && cmds.get(+step[1])) || [...cmds].filter(([i]) => failed.has(i)).pop()?.[1] || [...cmds.values()].pop() || ''
        denied = [{ name: 'Bash', input: { command: cmd } }]
      }
      if (result) resolve({ ...result, killed, denials: denied })
      else resolve({ ok: false, text: lastText, sessionId, tokens: 0, denials: denied, killed, error: killed ? 'остановлен' : denied.length ? 'Antigravity нужна команда терминала, а в фоне её некому разрешить' : err.trim().slice(-400) || `код выхода ${code}` })
    })
  })
  return { done, kill: () => (live.stop(), (killed = true), killTree(p)) }
}

/* ---------------- Codex ---------------- */
export function runCodex(bin: Bin, o: RunOpts, on: (e: AgentEvent) => void): Run {
  const args = [...bin.pre, 'exec']
  if (o.resume) args.push('resume', o.resume)
  args.push('--json', '--skip-git-repo-check')
  args.push('-c', `sandbox_mode="${o.readOnly ? 'read-only' : 'workspace-write'}"`)
  if (o.model) args.push('-m', o.model)
  if (o.effort && EFFORT_CODEX[o.effort]) args.push('-c', `model_reasoning_effort="${EFFORT_CODEX[o.effort]}"`)
  if (o.network && !o.readOnly) args.push('-c', 'sandbox_workspace_write.network_access=true')
  // dirs Codex не нужен: его песочница и так читает весь диск, а `exec resume` этот флаг не принимает
  // MCP-серверы из того же файла, что у Claude (браузер Artel): переводим в настройки Codex
  if (o.mcp && !o.mcp.trim().startsWith('{')) {
    try {
      const cfg = JSON.parse(readFileSync(o.mcp, 'utf8')).mcpServers || {}
      for (const [name, s] of Object.entries<any>(cfg)) {
        if (!/^[\w-]+$/.test(name)) continue
        args.push('-c', `mcp_servers.${name}.command=${JSON.stringify(s.command)}`, '-c', `mcp_servers.${name}.args=${JSON.stringify(s.args || [])}`)
        const env = Object.entries<string>(s.env || {}).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')
        if (env) args.push('-c', `mcp_servers.${name}.env={ ${env} }`)
        // в фоне Codex не может спросить про вызов MCP и отказывает — браузер Artel разрешаем заранее (проверено вживую)
        args.push('-c', `mcp_servers.${name}.default_tools_approval_mode="approve"`)
      }
    } catch {}
  }
  args.push('-')
  const prompt = o.system && !o.resume ? `${o.system}\n\n---\n\n${o.prompt}` : o.prompt

  const p = spawn(bin.cmd, args, { cwd: o.cwd, env: { ...process.env }, windowsHide: true })
  let killed = false
  const errText = guard(p, o, () => ((killed = true), killTree(p)))
  p.stdin!.write(prompt)
  p.stdin!.end()

  let sessionId = o.resume
  let lastText = ''
  let deltaBuf = ''
  let tokens = 0
  const ctx = 0 // размер контекста Codex room.ts берёт из файла сессии (codexContext)
  const spentBefore = o.resume ? codexSpent(o.resume) : 0
  let failed = ''
  const live = partialGate(on)
  const done = new Promise<RunResult>((resolve) => {
    lines(
      p,
      (m) => {
        if (m.type === 'thread.started' && m.thread_id) {
          sessionId = m.thread_id
          on({ k: 'session', id: m.thread_id })
        } else if (m.type === 'item.started' || m.type === 'item.updated' || m.type === 'item.completed') {
          const it = m.item || {}
          const fin = m.type === 'item.completed'
          if (it.type === 'agent_message' && it.text) {
            deltaBuf = ''
            live.push(it.text)
            if (fin) {
              lastText = it.text
              on({ k: 'text', text: it.text })
            }
          } else if (it.type === 'reasoning' && fin && it.text) on({ k: 'think', text: it.text })
          else if (it.type === 'command_execution') {
            if (m.type === 'item.started') on({ k: 'tool', id: it.id, name: 'shell', input: { command: it.command } })
            else if (fin) on({ k: 'tool_result', id: it.id, output: it.aggregated_output || '', isError: it.exit_code !== 0 && it.exit_code != null })
          } else if (it.type === 'file_change' && fin) {
            on({ k: 'tool', id: it.id, name: 'file_change', input: { changes: it.changes || [] } })
          } else if ((it.type === 'web_search' || it.type === 'mcp_tool_call') && fin) {
            on({ k: 'tool', id: it.id, name: it.type, input: it })
          }
        } else if (typeof m.delta === 'string' && /message|output_text/i.test(String(m.type || ''))) {
          deltaBuf += m.delta
          live.push(deltaBuf)
        } else if (m.type === 'turn.completed') {
          // usage здесь накопительный за весь разговор: вычитаем то, что было потрачено до этого запуска
          const u = m.usage || {}
          const cum = Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)) + (u.output_tokens || 0)
          tokens = Math.max(0, cum - spentBefore)
        } else if (m.type === 'turn.failed' || m.type === 'error') {
          failed = m.error?.message || m.message || 'ошибка Codex'
        }
      },
      (raw) => on({ k: 'stderr', text: raw })
    )
    p.on('error', (e) => (live.stop(), resolve({ ok: false, text: '', tokens: 0, denials: [], error: e.message })))
    p.on('close', (code) => {
      live.stop()
      const ok = !failed && !killed && code === 0
      resolve({ ok, text: lastText, sessionId, tokens, ctx, denials: [], killed, error: ok ? undefined : killed ? 'остановлен' : failed || errText().trim().slice(-400) || `код выхода ${code}` })
    })
  })
  return { done, kill: () => (live.stop(), (killed = true), killTree(p)) }
}

/* ---------------- DeepSeek Harness (dsh, модели DeepSeek V4) ---------------- */
const EFFORT_DSH: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', max: 'high' }

function dshTool(name: string, p: any): { name: string; input: any } {
  const file = p?.file_path || p?.path || p?.filePath || p?.target_file
  const n = name.toLowerCase()
  if ((n === 'read' || n === 'read_image') && file) return { name: 'Read', input: { file_path: file } }
  if ((n === 'edit' || n === 'write' || n === 'apply_patch') && file) {
    return { name: 'Edit', input: { file_path: file, old_string: p?.old_string ?? p?.oldString, new_string: p?.new_string ?? p?.newString ?? p?.content } }
  }
  if (n === 'pwsh' || n === 'bash') return { name: 'Bash', input: { command: p?.command || p?.script || '', description: p?.description } }
  if (n === 'glob') return { name: 'Glob', input: { pattern: p?.pattern || '', path: p?.path } }
  if (n === 'grep') return { name: 'Grep', input: { pattern: p?.pattern || p?.query || '', path: p?.path } }
  if (n === 'web_search' || n === 'web_fetch') return { name: 'WebSearch', input: { query: p?.query || p?.url || '' } }
  if (n === 'subagent' || n === 'subagent_fork') return { name: 'Task', input: p }
  if (n === 'todo_write') return { name: 'TodoWrite', input: p }
  return { name, input: p }
}

export function runDeepSeek(bin: Bin, o: RunOpts, on: (e: AgentEvent) => void): Run {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const useAccount = !process.env.DEEPSEEK_API_KEY && existsSync(path.join(dshHome, '.credentials.yaml'))
  const patch: any[] = []
  if (useAccount) {
    patch.push(
      { id: 'credentials', disabled: false },
      { id: 'authorization', disabled: false },
      {
        id: 'deepseek-account',
        disabled: false,
        config: { desktopPlatform: ['darwin', 'win32'].includes(process.platform) ? process.platform : null }
      }
    )
  }
  patch.push({
    id: 'agent-default-model',
    config: {
      provider: useAccount ? 'deepseek-account' : 'deepseek-official',
      model: o.model || 'deepseek-flash',
      reasoningEffort: EFFORT_DSH[o.effort || 'medium'] || 'medium'
    }
  })
  if (o.mcp && !o.mcp.trim().startsWith('{') && !o.noTools && !o.lean) {
    try {
      const cfg = JSON.parse(readFileSync(o.mcp, 'utf8')).mcpServers || {}
      const inserts: any[] = []
      for (const [srvName, s] of Object.entries<any>(cfg)) {
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(srvName) || !s?.command) continue
        inserts.push({
          id: 'mcp-' + srvName,
          name: '@deepseek-ai/dsh-mcp-client',
          config: { transport: 'stdio', serverName: srvName, command: s.command, args: s.args || [], env: s.env || {} }
        })
      }
      if (inserts.length) patch.push({ insert: inserts })
    } catch {}
  }
  const patchFile = path.join(os.tmpdir(), `artel-dsh-${process.pid}-${Math.random().toString(36).slice(2, 8)}.yml`)
  writeFileSync(patchFile, JSON.stringify(patch, null, 2))

  const permMode = o.readOnly || o.noTools || o.lean ? 'read-only' : o.full ? 'danger-full-access' : 'workspace-write'
  const args = [...bin.pre, '--profile', 'headless', '--patch', patchFile, '--json', '--permission-mode', permMode, '--approval-policy', 'never']
  if (o.resume && !o.lean) args.push('--session-id', o.resume)
  if (permMode === 'workspace-write') {
    for (const d of o.dirs || []) if (existsSync(d)) args.push('--add-dir', d)
  }
  args.push('-')

  const sys = o.lean || (o.system && !o.resume ? o.system : '')
  const prompt = sys ? `${sys}\n\n---\n\n${o.prompt}` : o.prompt
  const p = spawn(bin.cmd, args, { cwd: o.cwd, env: { ...process.env, ...(bin.env || {}) }, windowsHide: true })
  let killed = false
  const errText = guard(p, o, () => ((killed = true), killTree(p)))
  p.stdin!.write(prompt)
  p.stdin!.end()

  let sessionId = o.lean ? undefined : o.resume
  let lastText = ''
  let tokens = 0
  let ctx = 0
  let failed = ''
  const live = partialGate(on)
  const done = new Promise<RunResult>((resolve) => {
    let finalRes: { text: string; reason: string | null } | null = null
    lines(
      p,
      (m) => {
        if (m.type === 'session' && m.sessionId && !o.lean) {
          sessionId = m.sessionId
          on({ k: 'session', id: m.sessionId })
        } else if (m.type === 'thinking' && m.text) {
          on({ k: 'think', text: m.text })
        } else if (m.type === 'text' && m.text) {
          lastText = m.text
          live.push(m.text)
          on({ k: 'text', text: m.text })
        } else if (m.type === 'tool_call' && m.tool) {
          const t = dshTool(String(m.tool), m.input || {})
          on({ k: 'tool', id: String(m.callId || ''), name: t.name, input: t.input })
        } else if (m.type === 'tool_result') {
          on({ k: 'tool_result', id: String(m.callId || ''), output: String(m.result || m.error || ''), isError: m.status === 'error' })
        } else if (m.type === 'status' && m.phase === 'step_end' && m.usage) {
          const u = m.usage
          tokens += (u.inputTokens || 0) + (u.outputTokens || 0)
          ctx = (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.outputTokens || 0)
        } else if (m.type === 'final') {
          if (m.sessionId && !o.lean) sessionId = m.sessionId
          finalRes = { text: String(m.text || lastText || ''), reason: m.reason ?? null }
        } else if (m.type === 'error') {
          failed = String(m.message || m.error || 'ошибка DeepSeek')
        }
      },
      (raw) => on({ k: 'stderr', text: raw })
    )
    p.on('error', (e) => (live.stop(), rmSync(patchFile, { force: true }), resolve({ ok: false, text: '', tokens: 0, denials: [], error: e.message })))
    p.on('close', (code) => {
      live.stop()
      rmSync(patchFile, { force: true })
      const ok = !failed && !killed && (finalRes !== null || code === 0)
      const outText = (finalRes ? finalRes.text : lastText).trim()
      resolve({
        ok,
        text: outText,
        sessionId,
        tokens,
        ctx,
        denials: [],
        killed,
        error: ok ? undefined : killed ? 'остановлен' : failed || errText().trim().slice(-400) || `код выхода ${code}`
      })
    })
  })
  return { done, kill: () => (live.stop(), (killed = true), killTree(p)) }
}
