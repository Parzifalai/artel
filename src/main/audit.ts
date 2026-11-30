// SEO-аудит сайтов проекта: seomator (seo-skills/seo-audit-skill, MIT) — 398 правил в 20 категориях.
// Artel запускает его сам (финальная проверка сайтов, команда /audit) и даёт агентам короткую выжимку, а не весь отчёт.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface AuditResult {
  ok: boolean
  url: string
  score: number
  uncapped?: number
  cap?: string
  cats: [string, number][] // категории ниже 90 баллов
  issues: { sev: 'fail' | 'warn'; cat: string; rule: string; msg: string }[]
  error?: string
}

const CAT: Record<string, string> = { core: 'основы SEO', technical: 'техническое', perf: 'скорость', links: 'ссылки', images: 'картинки', security: 'безопасность', crawl: 'обход роботом', schema: 'структурированные данные', a11y: 'доступность', content: 'текст', social: 'соцсети', eeat: 'доверие', url: 'адреса', mobile: 'мобильная версия', i18n: 'языки', legal: 'юридическое', js: 'JavaScript', redirect: 'переадресации', htmlval: 'валидность HTML', geo: 'готовность для ИИ-поиска' }
export const catName = (id: string) => CAT[id] || id

/** Правила, которые на локальном сайте не имеют смысла: их решает хостинг при публикации */
const LOCAL_ONLY = /^(security-(https|hsts|coop|coep|corp|csp|x-frame|x-content|referrer|permissions|ssl|tls|headers?)|core-canonical|redirect-https|technical-(robots|sitemap|www|404)|crawl-(robots|sitemap|canonical)|perf-(text-compression|brotli|cache-policy|http2)|social-og-url|geo-(markdown-response|well-known|agents-md))/

function findCli(): { cmd: string; pre: string[] } | null {
  const js = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@seomator', 'seo-audit', 'dist', 'cli.js')
  if (existsSync(js)) return { cmd: 'node', pre: [js] }
  return null
}
export const auditAvailable = () => !!findCli()

export function seoAudit(url: string, opts: { render?: boolean } = {}): Promise<AuditResult> {
  const cli = findCli()
  if (!cli) return Promise.resolve({ ok: false, url, score: 0, cats: [], issues: [], error: 'Аудитор не установлен: npm install -g @seomator/seo-audit' })
  const out = path.join(os.tmpdir(), `artel-seo-${process.pid}-${Date.now()}.json`)
  const args = [...cli.pre, 'audit', url, '--format', 'json', '--staging', '--no-save', '--timeout', '15000', '-o', out]
  if (opts.render) args.push('--render')
  return new Promise((resolve) => {
    // код выхода 1 — «оценка ниже порога»: отчёт при этом всё равно есть
    execFile(cli.cmd, args, { windowsHide: true, timeout: opts.render ? 240_000 : 120_000, maxBuffer: 8e6 }, (err) => {
      try {
        const j = JSON.parse(readFileSync(out, 'utf8'))
        rmSync(out, { force: true })
        const issues: AuditResult['issues'] = []
        const seen = new Set<string>()
        for (const c of j.categoryResults || [])
          for (const r of c.results || []) {
            if ((r.status !== 'fail' && r.status !== 'warn') || LOCAL_ONLY.test(r.ruleId)) continue
            // одно и то же сообщение от разных правил («нет h1») показываем один раз
            if (seen.has(r.message)) continue
            seen.add(r.message)
            issues.push({ sev: r.status, cat: c.categoryId, rule: r.ruleId, msg: String(r.message || '').slice(0, 220) })
          }
        issues.sort((a, b) => (a.sev === b.sev ? 0 : a.sev === 'fail' ? -1 : 1))
        resolve({
          ok: true,
          url,
          score: Math.round(j.overallScore ?? 0),
          uncapped: j.scoreCap?.uncappedScore,
          cap: j.scoreCap?.caps?.[0]?.reason,
          cats: (j.categoryResults || []).filter((c: any) => c.score < 90).map((c: any) => [c.categoryId, Math.round(c.score)] as [string, number]).sort((a: any, b: any) => a[1] - b[1]),
          issues
        })
      } catch {
        resolve({ ok: false, url, score: 0, cats: [], issues: [], error: err ? String(err.message).slice(0, 300) : 'Аудитор не вернул отчёт' })
      }
    })
  })
}

/** Короткая выжимка для агентов (~1,5 тыс. символов): что исправить в первую очередь */
export function auditBrief(r: AuditResult, max = 14) {
  if (!r.ok) return `SEO-аудит не удался: ${r.error}`
  const lines = r.issues.slice(0, max).map((i) => `- [${i.sev === 'fail' ? 'ошибка' : 'предупреждение'}, ${catName(i.cat)}] ${i.msg}`)
  return `SEO-аудит сайта (seomator, 398 правил): ${r.score}/100${r.uncapped && r.uncapped !== r.score ? ` (без штрафа было бы ${r.uncapped})` : ''}.${r.cap ? ` Главный штраф: ${r.cap}` : ''}
Слабые категории: ${r.cats.slice(0, 6).map(([c, s]) => `${catName(c)} ${s}`).join(', ') || 'нет'}.
Что исправить в первую очередь (HTTPS и заголовки сервера не в счёт — их решает хостинг):
${lines.join('\n') || '- серьёзных проблем нет'}`
}

/** Похоже ли, что проект — сайт, который можно открыть как статические файлы */
export function staticSite(cwd: string) {
  return existsSync(path.join(cwd, 'index.html'))
}
