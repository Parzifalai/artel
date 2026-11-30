// Изоляция исполнителей через git worktree: каждая задача работает в своей ветке и папке, а при приёмке вливается обратно.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function git(args: string[], cwd: string, timeoutMs = 25_000): Promise<{ ok: boolean; out: string }> {
  return new Promise((res) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 8e6, windowsHide: true }, (err, stdout, stderr) => {
      const out = ((stdout || '') + (stderr ? (stdout ? '\n' : '') + stderr : '')).trim()
      res({ ok: !err, out })
    })
  })
}

export async function canUseWorktree(cwd: string): Promise<boolean> {
  if (!cwd || !existsSync(path.join(cwd, '.git'))) return false
  const head = await git(['rev-parse', '--verify', 'HEAD'], cwd, 8000)
  return head.ok
}

export interface WorktreeInfo {
  dir: string
  branch: string
}

/** Создать изолированный git worktree для задачи агента (мгновенно, без копирования .git и node_modules) */
export async function createWorktree(cwd: string, roomId: string, agentId: string, taskId: string): Promise<WorktreeInfo | null> {
  if (!(await canUseWorktree(cwd))) return null
  const safeRoom = roomId.replace(/[^\w-]/g, '').slice(0, 12) || 'room'
  const safeTask = `${agentId}-${taskId}`.replace(/[^\w-]/g, '').slice(0, 24)
  const stamp = Date.now().toString(36).slice(-4)
  const branch = `artel/${safeRoom}/${safeTask}-${stamp}`
  const baseDir = path.join(os.tmpdir(), 'artel-wt', safeRoom)
  const dir = path.join(baseDir, `${safeTask}-${stamp}`)
  try {
    mkdirSync(baseDir, { recursive: true })
  } catch {
    return null
  }
  const r = await git(['worktree', 'add', '-b', branch, dir, 'HEAD'], cwd, 30_000)
  if (!r.ok) return null

  // подключаем node_modules через junction/symlink, чтобы tsc и тесты работали в worktree без повторного npm install
  const srcMods = path.join(cwd, 'node_modules')
  const dstMods = path.join(dir, 'node_modules')
  if (existsSync(srcMods) && !existsSync(dstMods)) {
    try {
      symlinkSync(srcMods, dstMods, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {}
  }
  return { dir, branch }
}

/** Влить изменения из worktree обратно в основную рабочую папку проекта и убрать временную ветку */
export async function mergeWorktree(cwd: string, wtDir: string, branch: string, title: string): Promise<{ ok: boolean; merged: boolean; error?: string }> {
  if (!wtDir || !existsSync(wtDir)) return { ok: true, merged: false }
  // убираем временный symlink node_modules перед git add -A, чтобы он не попал в коммит
  const dstMods = path.join(wtDir, 'node_modules')
  const st = await git(['status', '--porcelain'], wtDir, 10_000)
  if (!st.ok) return { ok: false, merged: false, error: st.out }

  const lines = st.out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.endsWith(' node_modules') && !l.endsWith(' graphify-out'))
  if (!lines.length) {
    await cleanupWorktree(cwd, wtDir, branch)
    return { ok: true, merged: false }
  }

  // собираем чистый patch из worktree (работает даже если в основной папке есть незакоммиченные правки)
  await git(['add', '-A', '--', '.', ':!node_modules', ':!graphify-out'], wtDir, 15_000)
  const msg = `artel: ${title.replace(/[\r\n"]+/g, ' ').slice(0, 72)}`
  const committed = await git(['-c', 'user.name=Artel', '-c', 'user.email=artel@local', 'commit', '-m', msg, '--no-verify'], wtDir, 15_000)
  if (!committed.ok && !/nothing to commit/i.test(committed.out)) {
    return { ok: false, merged: false, error: committed.out }
  }

  // пробуем аккуратный merge в текущую ветку проекта
  const m = await git(['merge', '--no-edit', '--no-ff', branch], cwd, 25_000)
  if (m.ok) {
    await cleanupWorktree(cwd, wtDir, branch)
    return { ok: true, merged: true }
  }

  // если в основной папке конфликт — откатываем незавершённый merge, оставляем ветку для разбора
  await git(['merge', '--abort'], cwd, 10_000)
  if (existsSync(dstMods)) {
    try {
      rmSync(dstMods, { force: true, recursive: true })
    } catch {}
  }
  return { ok: false, merged: false, error: `Конфликт при слиянии ветки ${branch}: ${m.out.slice(0, 260)}` }
}

/** Удалить временный worktree и ветку */
export async function cleanupWorktree(cwd: string, wtDir?: string, branch?: string) {
  if (wtDir) {
    const dstMods = path.join(wtDir, 'node_modules')
    if (existsSync(dstMods)) {
      try {
        rmSync(dstMods, { force: true, recursive: true })
      } catch {}
    }
    await git(['worktree', 'remove', '--force', wtDir], cwd, 15_000)
    try {
      rmSync(wtDir, { force: true, recursive: true })
    } catch {}
  }
  if (branch) await git(['branch', '-D', branch], cwd, 10_000)
}
