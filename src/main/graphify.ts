// Автоматическое построение и чтение графа знаний проекта (Graphify CLI + встроенный AST-фоллбэк без ИИ).
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GraphData, GraphLink, GraphNode } from '../shared/types'
import { extraMacPaths } from './bin'

const isWin = process.platform === 'win32'
const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'dist', 'build', '.next', '.nuxt', '.cache', '.turbo', '__pycache__', '.venv', 'venv', '.artel', '.wrangler', 'coverage', 'target', 'graphify-out'])
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.swift', '.cs', '.css', '.scss', '.html', '.vue', '.svelte'])
const MAX_RENDER_NODES = 420

const inFlight = new Map<string, Promise<GraphData>>()

export function findGraphify(): string | null {
  const names = isWin ? ['graphify.exe', 'graphify.cmd'] : ['graphify']
  const local = path.join(os.homedir(), '.local', 'bin', isWin ? 'graphify.exe' : 'graphify')
  if (existsSync(local)) return local
  const dirs = [...(process.env.PATH || '').split(path.delimiter), ...extraMacPaths()]
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n)
      if (d && existsSync(p)) return p
    }
  }
  return null
}

/** Добавить graphify-out/ в .git/info/exclude, чтобы граф не засорял коммиты */
function excludeInGit(cwd: string) {
  try {
    const infoDir = path.join(cwd, '.git', 'info')
    if (!existsSync(infoDir)) return
    const file = path.join(infoDir, 'exclude')
    const cur = existsSync(file) ? readFileSync(file, 'utf8') : ''
    if (!cur.split(/\r?\n/).some((l) => l.trim() === 'graphify-out/')) {
      writeFileSync(file, (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + 'graphify-out/\n')
    }
  } catch {}
}

function runCli(bin: string, args: string[], cwd: string, timeoutMs = 45_000): Promise<boolean> {
  return new Promise((res) => {
    execFile(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 4e6, windowsHide: true }, (err) => res(!err))
  })
}

/** Встроенный быстрый граф проекта (если graphify CLI не установлен на ПК друга) */
function buildFallbackGraph(cwd: string): GraphData {
  const files: string[] = []
  const walk = (rel: string, depth: number) => {
    if (depth > 5 || files.length >= 260) return
    let entries: import('node:fs').Dirent[] = []
    try {
      entries = readdirSync(path.join(cwd, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(r, depth + 1)
      else if (CODE_EXT.has(path.extname(e.name).toLowerCase())) files.push(r)
    }
  }
  walk('', 0)

  const communityMap = new Map<string, number>()
  const commOf = (rel: string) => {
    const seg = rel.includes('/') ? rel.split('/').slice(0, 2).join('/') : 'root'
    if (!communityMap.has(seg)) communityMap.set(seg, communityMap.size)
    return communityMap.get(seg)!
  }

  const fileSet = new Set(files)
  const nodes: GraphNode[] = []
  const nodeIds = new Set<string>()
  const links: GraphLink[] = []
  const linkSet = new Set<string>()
  const addLink = (s: string, t: string, rel = 'imports') => {
    if (s === t || !nodeIds.has(s) || !nodeIds.has(t)) return
    const key = `${s}->${t}`
    if (linkSet.has(key)) return
    linkSet.add(key)
    links.push({ source: s, target: t, rel })
  }

  for (const f of files) {
    nodeIds.add(f)
    nodes.push({ id: f, label: path.basename(f), kind: 'file', file: f, community: commOf(f), degree: 0 })
  }

  const resolveImport = (fromFile: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec))
    const cands = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`, `${base}.mjs`, `${base}.css`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`]
    return cands.find((c) => fileSet.has(c)) || null
  }

  for (const f of files) {
    let text = ''
    try {
      const abs = path.join(cwd, f)
      if (statSync(abs).size > 200_000) continue
      text = readFileSync(abs, 'utf8')
    } catch {
      continue
    }
    const dirComm = commOf(f)
    // импорты JS/TS/CSS/Python
    for (const m of text.matchAll(/(?:import\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*|export\s+[\s\S]*?\s+from\s+)['"]([^'"]+)['"]/g)) {
      const target = resolveImport(f, m[1])
      if (target) addLink(f, target, 'imports')
    }
    for (const m of text.matchAll(/^\s*from\s+(\.[.\w]*)\s+import\s+/gm)) {
      const relSpec = m[1].replace(/^\./, './').replace(/\./g, '/')
      const target = resolveImport(f, relSpec) || resolveImport(f, relSpec + '.py')
      if (target) addLink(f, target, 'imports')
    }
    // экспортируемые функции и классы (до 4 на файл, чтобы дерево оставалось читаемым)
    let syms = 0
    for (const m of text.matchAll(/export\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_]\w{2,})/g)) {
      if (syms >= 4 || nodes.length >= MAX_RENDER_NODES) break
      const sid = `${f}#${m[1]}`
      if (nodeIds.has(sid)) continue
      nodeIds.add(sid)
      nodes.push({ id: sid, label: m[1], kind: m[0].includes('class') ? 'class' : 'function', file: f, community: dirComm, degree: 1 })
      addLink(f, sid, 'defines')
      syms++
    }
  }

  const deg = new Map<string, number>()
  for (const l of links) {
    deg.set(l.source, (deg.get(l.source) || 0) + 1)
    deg.set(l.target, (deg.get(l.target) || 0) + 1)
  }
  for (const n of nodes) n.degree = deg.get(n.id) || 0

  const data: GraphData = {
    ok: true,
    source: 'builtin',
    nodes,
    links,
    stats: { nodes: nodes.length, links: links.length, files: files.length, communities: communityMap.size },
    generatedAt: Date.now()
  }
  try {
    const outDir = path.join(cwd, 'graphify-out')
    mkdirSync(outDir, { recursive: true })
    writeFileSync(path.join(outDir, 'graph.json'), JSON.stringify({ directed: true, graph: { source: 'builtin' }, nodes, links }, null, 2))
    excludeInGit(cwd)
  } catch {}
  return data
}

/** Прочитать graphify-out/graph.json и привести к удобному формату для интерактивного графа */
export function readGraph(cwd: string): GraphData | null {
  const fp = path.join(cwd, 'graphify-out', 'graph.json')
  if (!existsSync(fp)) return null
  try {
    const raw = JSON.parse(readFileSync(fp, 'utf8'))
    const rawNodes: any[] = Array.isArray(raw.nodes) ? raw.nodes : []
    const rawLinks: any[] = Array.isArray(raw.links) ? raw.links : Array.isArray(raw.edges) ? raw.edges : []
    if (!rawNodes.length) return null

    const deg = new Map<string, number>()
    for (const l of rawLinks) {
      const s = String(l.source ?? l.from ?? '')
      const t = String(l.target ?? l.to ?? '')
      if (!s || !t) continue
      deg.set(s, (deg.get(s) || 0) + 1)
      deg.set(t, (deg.get(t) || 0) + 1)
    }

    const commIndex = new Map<string, number>()
    const toComm = (v: unknown, file?: string): number => {
      if (typeof v === 'number' && Number.isFinite(v)) return v
      const key = typeof v === 'string' && v ? v : file ? file.split(/[\\/]/).slice(0, 2).join('/') : 'core'
      if (!commIndex.has(key)) commIndex.set(key, commIndex.size)
      return commIndex.get(key)!
    }

    let nodes: GraphNode[] = rawNodes.map((n, i) => {
      const id = String(n.id ?? i)
      const file = typeof n.source_file === 'string' ? n.source_file : typeof n.file === 'string' ? n.file : undefined
      const label = String(n.label || n.name || (file ? path.basename(file) : id)).slice(0, 48)
      const kind = String(n.file_type || n.type || n.kind || 'code')
      return {
        id,
        label,
        kind,
        file,
        community: toComm(n.community ?? n.cluster ?? n.group, file),
        degree: deg.get(id) || 0
      }
    })

    // если проект огромный — показываем самые связные узлы, чтобы граф летал в 60 FPS
    if (nodes.length > MAX_RENDER_NODES) {
      nodes = nodes.sort((a, b) => b.degree - a.degree).slice(0, MAX_RENDER_NODES)
    }
    const keep = new Set(nodes.map((n) => n.id))
    const links: GraphLink[] = []
    for (const l of rawLinks) {
      const source = String(l.source ?? l.from ?? '')
      const target = String(l.target ?? l.to ?? '')
      if (source && target && source !== target && keep.has(source) && keep.has(target)) {
        links.push({ source, target, rel: l.relation || l.rel || l.type || '' })
      }
    }

    const files = new Set(nodes.map((n) => n.file || n.id)).size
    const communities = new Set(nodes.map((n) => n.community)).size
    const st = statSync(fp)
    return {
      ok: true,
      source: raw.graph?.source === 'builtin' ? 'builtin' : 'graphify',
      nodes,
      links,
      stats: { nodes: rawNodes.length, links: rawLinks.length, files, communities },
      generatedAt: Math.round(st.mtimeMs)
    }
  } catch (e: any) {
    return { ok: false, source: 'graphify', nodes: [], links: [], stats: { nodes: 0, links: 0, files: 0, communities: 0 }, generatedAt: Date.now(), error: e?.message || 'Не удалось прочитать graph.json' }
  }
}

/** Автоматически построить или обновить граф проекта (0 токенов ИИ — только локальный AST) */
export function ensureGraph(cwd: string, force = false): Promise<GraphData> {
  if (!cwd || !existsSync(cwd)) {
    return Promise.resolve({ ok: false, source: 'builtin', nodes: [], links: [], stats: { nodes: 0, links: 0, files: 0, communities: 0 }, generatedAt: Date.now(), error: 'Папка проекта не найдена' })
  }
  const existing = !force ? readGraph(cwd) : null
  if (existing?.ok && existing.nodes.length > 0) return Promise.resolve(existing)

  const key = path.resolve(cwd)
  const running = inFlight.get(key)
  if (running) return running

  const job = (async (): Promise<GraphData> => {
    try {
      excludeInGit(cwd)
      const bin = findGraphify()
      if (bin) {
        const hasPrev = existsSync(path.join(cwd, 'graphify-out', 'graph.json'))
        const ok = await runCli(bin, hasPrev ? ['update', '.'] : ['extract', '.', '--code-only'], cwd)
        if (ok) {
          excludeInGit(cwd)
          const parsed = readGraph(cwd)
          if (parsed?.ok && parsed.nodes.length > 0) return parsed
        }
      }
      return buildFallbackGraph(cwd)
    } finally {
      inFlight.delete(key)
    }
  })()
  inFlight.set(key, job)
  return job
}
