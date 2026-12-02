// Запуск Artel из исходников. Ярлык «Artel» (рабочий стол и «Пуск») ведёт сюда через launch.vbs.
// Если код новее сборки — сначала пересобираем (пара секунд), потом открываем окно.
// Так любая правка (Claude Code, Antigravity) видна после простого перезапуска Artel.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const log = (s) => appendFileSync(path.join(root, 'launch.log'), `[${new Date().toISOString()}] ${s}\n`)

/** Самый свежий файл в папке (без node_modules и служебных папок) */
function newest(p) {
  if (!existsSync(p)) return 0
  const st = statSync(p)
  if (!st.isDirectory()) return st.mtimeMs
  let m = 0
  for (const n of readdirSync(p)) if (!['node_modules', '.git'].includes(n)) m = Math.max(m, newest(path.join(p, n)))
  return m
}

const src = Math.max(newest(path.join(root, 'src')), newest(path.join(root, 'package.json')), newest(path.join(root, 'electron.vite.config.ts')))
const built = existsSync(path.join(root, 'out', 'main', 'index.js')) ? newest(path.join(root, 'out')) : 0
if (src > built) {
  const vite = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  const r = spawnSync(process.execPath, [vite, 'build'], { cwd: root, encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) {
    // сборка не удалась (например, правка ещё не дописана) — открываем прошлую рабочую сборку
    try { log('сборка не удалась:\n' + (r.stderr || r.stdout || '').slice(-3000)) } catch {}
  }
}

const electron = createRequire(import.meta.url)('electron') // в Node этот пакет отдаёт путь к electron.exe
const env = { ...process.env, ARTEL_LAUNCHER: path.join(root, 'scripts', 'launch.vbs') }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(electron, [root], { cwd: root, detached: true, stdio: 'ignore', env })
child.unref()
