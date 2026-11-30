// Контрольные точки: копия файлов проекта перед шагом агента и откат к ней.
// Папки зависимостей и сборки не копируются; слишком большие проекты пропускаются (для них — git).
import { copyFileSync, existsSync, mkdirSync, promises as fsp, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const SKIP = new Set(['node_modules', '.git', 'out', 'dist', 'build', '.next', '.nuxt', '.cache', '.turbo', '__pycache__', '.venv', 'venv', '.artel'])
const MAX_FILES = 4000
const MAX_BYTES = 120 * 1024 * 1024
const KEEP = 15
const COPY_PAR = 24

interface PendingSnap {
  root: string
  store: string
  id: string
  label: string
  synced: boolean
  resolve: (v: { id: string; files: number } | null) => void
}

// если сразу после старта фонового снимка вызвали синхронный restore(), дописываем снимок до затирания файлов
const inFlight = new Map<string, PendingSnap>()

/** Все файлы проекта (синхронно — только для редкого ручного отката) */
function listFilesSync(root: string): string[] | null {
  const out: string[] = []
  let bytes = 0
  const walk = (rel: string) => {
    for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(r)
      else if (e.isFile()) {
        bytes += statSync(path.join(root, r)).size
        out.push(r)
        if (out.length > MAX_FILES || bytes > MAX_BYTES) throw new Error('big')
      }
    }
  }
  try {
    walk('')
    return out
  } catch {
    return null
  }
}

/** Все файлы проекта без блокировки главного потока; null — проект слишком большой */
async function listFilesAsync(root: string): Promise<string[] | null> {
  const out: string[] = []
  let bytes = 0
  const walk = async (rel: string): Promise<boolean> => {
    const entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true })
    for (const e of entries) {
      if (SKIP.has(e.name)) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (!(await walk(r))) return false
      } else if (e.isFile()) {
        const st = await fsp.stat(path.join(root, r))
        bytes += st.size
        out.push(r)
        if (out.length > MAX_FILES || bytes > MAX_BYTES) return false
      }
    }
    return true
  }
  try {
    return (await walk('')) ? out : null
  } catch {
    return null
  }
}

function finishSync(p: PendingSnap): { id: string; files: number } | null {
  const files = listFilesSync(p.root)
  if (!files) return null
  const dir = path.join(p.store, p.id)
  for (const f of files) {
    const to = path.join(dir, f)
    mkdirSync(path.dirname(to), { recursive: true })
    copyFileSync(path.join(p.root, f), to)
  }
  mkdirSync(p.store, { recursive: true })
  writeFileSync(path.join(p.store, p.id + '.json'), JSON.stringify({ id: p.id, label: p.label, files }))
  return { id: p.id, files: files.length }
}

async function runSnapshotAsync(state: PendingSnap): Promise<{ id: string; files: number } | null> {
  const { root, store, id, label } = state
  try {
    const files = await listFilesAsync(root)
    if (state.synced || !files) return null
    const dir = path.join(store, id)
    const dirs = new Set<string>([store, dir])
    for (const f of files) dirs.add(path.dirname(path.join(dir, f)))
    await Promise.all([...dirs].map((d) => fsp.mkdir(d, { recursive: true })))
    if (state.synced) return null

    // копируем файлы пачками, не открывая тысячи дескрипторов разом
    let idx = 0
    const worker = async () => {
      while (idx < files.length && !state.synced) {
        const f = files[idx++]
        await fsp.copyFile(path.join(root, f), path.join(dir, f))
      }
    }
    await Promise.all(Array.from({ length: Math.min(COPY_PAR, files.length || 1) }, () => worker()))
    if (state.synced) return null

    await fsp.writeFile(path.join(store, id + '.json'), JSON.stringify({ id, label, files }))
    // храним последние KEEP точек
    const all = (await fsp.readdir(store)).filter((x) => x.endsWith('.json')).sort()
    for (const old of all.slice(0, Math.max(0, all.length - KEEP))) {
      await fsp.rm(path.join(store, old), { force: true })
      await fsp.rm(path.join(store, old.replace(/\.json$/, '')), { recursive: true, force: true })
    }
    return { id, files: files.length }
  } catch {
    return null
  } finally {
    if (inFlight.get(store) === state) inFlight.delete(store)
  }
}

/** Асинхронный снимок файлов проекта: окно и поток событий не замирают */
export function snapshot(root: string, store: string, label: string): Promise<{ id: string; files: number } | null> {
  if (!existsSync(root)) return Promise.resolve(null)
  const id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  let resolve!: (v: { id: string; files: number } | null) => void
  const done = new Promise<{ id: string; files: number } | null>((res) => (resolve = res))
  const state: PendingSnap = { root, store, id, label, synced: false, resolve }
  inFlight.set(store, state)
  void runSnapshotAsync(state).then((r) => {
    if (!state.synced) resolve(r)
  })
  return done
}

/** Вернуть проект к точке: файлы из снимка возвращаются, появившиеся позже — удаляются */
export function restore(root: string, store: string, id: string): { restored: number; removed: number } | null {
  if (!/^c[a-z0-9]+$/.test(id)) return null
  const pending = inFlight.get(store)
  if (pending && !pending.synced && pending.id !== id) {
    pending.synced = true
    inFlight.delete(store)
    try {
      pending.resolve(finishSync(pending))
    } catch {
      pending.resolve(null)
    }
  }
  const meta = path.join(store, id + '.json')
  if (!existsSync(meta)) return null
  const { files } = JSON.parse(readFileSync(meta, 'utf8')) as { files: string[] }
  const keep = new Set(files)
  const now = listFilesSync(root) || []
  let removed = 0
  for (const f of now)
    if (!keep.has(f)) {
      rmSync(path.join(root, f), { force: true })
      removed++
    }
  for (const f of files) {
    const to = path.join(root, f)
    mkdirSync(path.dirname(to), { recursive: true })
    copyFileSync(path.join(store, id, f), to)
  }
  return { restored: files.length, removed }
}
