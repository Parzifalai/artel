// Анимированные фоны из символов — темы Artel (в духе ASCII-обоев Antigravity, но свои сцены).
// Каждая тема — функция яркости L(x, y, t) от 0 до 1 для клетки сетки; яркость выбирает символ.

type RGB = [number, number, number]
export interface Theme {
  id: string
  name: string
  note: string
  full?: boolean // сцена на весь экран (пейзаж), а не рисунок сбоку
  sky?: [string, string, string] // небо: верх, середина, низ
  ink?: [RGB, RGB, RGB] // символы: в тени, на свету, акцент (фонарики, светлячки, луна)
  stars?: number // насколько видны звёзды, 0..1
  accent: string // акцент интерфейса в этой теме (берётся из света сцены)
  bg?: string // фон окна под сценой
}
export const THEMES: Theme[] = [
  { id: 'cosmos', name: 'Космос', note: 'Галактика, планета или знак Artel — каждый раз случайно. Мерцают звёзды, пролетают падающие', accent: '#c4b2ff', bg: '#08081a' },
  { id: 'ocean', name: 'Океан', note: 'Акулы и рыбы из символов в ночной воде. Сцена: ascii-sharks (drewdi, MIT)', full: true, sky: ['#03080d', '#061018', '#081620'], stars: 0, accent: '#5cc8d6', bg: '#04090e' },
  { id: 'lanterns', name: 'Небесные фонарики', note: 'Тёплые фонарики поднимаются над тихой водой', full: true, sky: ['#0b0a1d', '#1d1838', '#3a2a45'], ink: [[90, 80, 140], [190, 170, 220], [255, 176, 92]], stars: 0.8, accent: '#f0a95b' },
  { id: 'aurora', name: 'Северное сияние', note: 'Зелёные ленты сияния над заснеженными горами', full: true, sky: ['#04101a', '#0a1d2a', '#122636'], ink: [[60, 110, 120], [150, 255, 200], [120, 220, 255]], stars: 0.9, accent: '#5fd3a8' },
  { id: 'fireflies', name: 'Светлячки', note: 'Светлячки кружат над тёмным лесом', full: true, sky: ['#050b0b', '#0b1714', '#101f1a'], ink: [[40, 80, 60], [120, 170, 130], [220, 255, 120]], stars: 0.5, accent: '#b8d96c' },
  { id: 'dunes', name: 'Лунные барханы', note: 'Луна над пустыней, ветер гонит песок', full: true, sky: ['#120c1c', '#2a1830', '#4a2a2c'], ink: [[120, 70, 70], [240, 170, 120], [255, 230, 190]], stars: 0.6, accent: '#e8b27a' },
  { id: 'snow', name: 'Снегопад', note: 'Медленный снег над ночным городом', full: true, sky: ['#0b1020', '#141c33', '#1c2540'], ink: [[90, 110, 150], [230, 238, 255], [255, 214, 140]], stars: 0.3, accent: '#9cc7f0' },
  { id: 'rain', name: 'Дождь кода', note: 'Редкие символы кода падают сверху', full: true, accent: '#7fd1a0' },
  { id: 'calm', name: 'Тихое небо', note: 'Только звёзды, без анимации', accent: '#d6d8e0' }
]
/** Цвет первой строки неба: под него красим полоску с кнопками окна */
export const themeTop = (t: Theme) => t.sky?.[0] || t.bg || '#0b0d14'
/** Сцены темы «Космос»: при выборе темы открывается случайная */
export const COSMOS = ['nebula', 'orbit', 'artel']
/** Старые темы, ставшие вариантами «Космоса» */
export const migrateTheme = (id: string) => (COSMOS.includes(id) ? 'cosmos' : id)
const hash = (n: number) => {
  const x = Math.sin(n * 127.1) * 43758.5453
  return x - Math.floor(x)
}
/** Мягкое пятно света вокруг точки (учёт вытянутости экрана) */
const glow = (u: number, v: number, x: number, y: number, r: number, asp: number) => Math.max(0, 1 - Math.hypot((u - x) * asp, v - y) / r)

const CHARS = ' .:-=+*xs%S#'
type Shade = (u: number, v: number, t: number, aspect: number) => [number, number] // яркость, оттенок 0..1

/* u, v — координаты внутри области рисунка от -1 до 1 */
const scenes: Record<string, Shade> = {
  nebula(u, v, t) {
    // наклонённый диск: поворот на ~-18° и сжатие по вертикали
    const cs = Math.cos(-0.32)
    const sn = Math.sin(-0.32)
    const x = u * cs - v * sn
    const y = (u * sn + v * cs) * 1.9
    const r = Math.hypot(x, y)
    if (r > 1.1) return [0, 0]
    const a = Math.atan2(y, x)
    const arms = Math.cos(2 * (a - Math.log(r + 0.04) * 2.4 + t * 0.1))
    const core = Math.exp(-r * r * 26)
    const arm = Math.max(0, arms) ** 2.4 * Math.exp(-r * 1.9) * 0.95
    const dust = (Math.sin(x * 31 + t * 0.25) * Math.sin(y * 23 - t * 0.18) * 0.5 + 0.5) * 0.16 * Math.exp(-r * 2.6)
    // оттенок: 0 — ядро (золото), 1 — внешние рукава (голубые)
    return [Math.min(1, core * 1.35 + arm + dust), Math.min(1, r * 1.5)]
  },
  orbit(u, v, t) {
    const sx = u * 1.15
    const sy = v * 1.15
    const r = Math.hypot(sx, sy)
    // кольцо: наклонённый эллипс
    const ry = sy - sx * 0.22
    const ring = Math.abs(Math.hypot(sx, ry * 3.2) - 0.82)
    const ringL = ring < 0.07 ? (1 - ring / 0.07) * 0.75 : 0
    const behind = ry < 0 && r < 0.5
    if (r < 0.5) {
      const nz = Math.sqrt(0.25 - r * r) / 0.5
      const lx = Math.cos(t * 0.25)
      const ly = -0.35
      const lz = Math.sin(t * 0.25) * 0.6 + 0.7
      const ll = Math.hypot(lx, ly, lz)
      const light = Math.max(0, (sx / 0.5) * (lx / ll) + (sy / 0.5) * (ly / ll) + nz * (lz / ll))
      const bands = 0.12 * Math.sin(sy * 26 + Math.sin(sx * 6 + t * 0.4))
      const body = Math.min(1, 0.08 + light * 0.95 + bands)
      return [behind ? body : Math.max(body, ringL), 0.35 + light * 0.4]
    }
    return [ringL, 0.85]
  },
  artel(u, v, t) {
    const R = 0.72
    const r = Math.hypot(u, v)
    const a = (Math.atan2(v, u) * 180) / Math.PI
    const deg = (a + 360) % 360
    let L = 0
    // кольцо с разрывом сверху (270°)
    const gap = Math.abs(((deg - 270 + 540) % 360) - 180) < 30
    if (!gap) L = Math.max(L, Math.max(0, 1 - Math.abs(r - R) / 0.05) * 0.8)
    const dot = (cx: number, cy: number, rad: number, k: number) => Math.max(0, 1 - Math.hypot(u - cx, v - cy) / rad) * k
    const pulse = 0.85 + 0.15 * Math.sin(t * 0.8)
    L = Math.max(L, dot(0, 0, 0.3, 1.25 * pulse))
    const seat = (d: number, k: number) => {
      const rr = (d * Math.PI) / 180
      return dot(R * Math.cos(rr), R * Math.sin(rr), 0.17, k)
    }
    L = Math.max(L, seat(345, 1.1), seat(90, 1.1), seat(195, 1.1), seat(270, 0.55 + 0.35 * Math.sin(t * 1.3)))
    return [Math.min(1, L), r < 0.3 ? 0.1 : 0.6]
  },
  rain(u, v, t) {
    const col = Math.floor((u + 1) * 40)
    const speed = 0.25 + ((col * 37) % 11) / 30
    const head = ((t * speed + ((col * 53) % 17) / 6) % 2.6) - 1.3
    const d = head - v
    const on = (col * 7) % 3 === 0
    if (!on || d < 0 || d > 0.6) return [0, 0]
    return [Math.max(0, 1 - d / 0.6) * 0.8, 0.5]
  },
  calm() {
    return [0, 0]
  },
  /* ---- пейзажи на весь экран: u от -1 (слева) до 1, v от -1 (верх) до 1 (низ); второе число — доля акцентного цвета ---- */
  lanterns(u, v, t, asp) {
    const hz = 0.42 + 0.03 * Math.sin(u * 2.3)
    if (v > hz) {
      // вода: отражения фонариков дрожат полосками
      let L = 0.1 + 0.06 * Math.sin(u * 40 + v * 30 + t * 1.5)
      for (let i = 0; i < 6; i++) {
        const x = hash(i) * 2 - 1
        const w = Math.max(0, 1 - Math.abs((u - x) * asp) / 0.05) * Math.max(0, 1 - (v - hz) / 0.5)
        L = Math.max(L, w * (0.5 + 0.3 * Math.sin(v * 60 - t * 2)))
      }
      return [L, L > 0.3 ? 0.9 : 0]
    }
    let L = 0
    for (let i = 0; i < 18; i++) {
      const sp = 0.03 + hash(i + 9) * 0.045
      const y = 0.4 - ((t * sp + hash(i + 3) * 1.6) % 1.6)
      const x = hash(i) * 2 - 1 + 0.04 * Math.sin(t * 0.3 + i)
      // фонарик чуть вытянут вверх, ближние крупнее
      const r = 0.05 + hash(i + 5) * 0.07
      L = Math.max(L, glow(u, (v - y) * 0.75 + y, x, y, r, asp) * 1.25)
    }
    if (L > 0.05) return [Math.min(1, L), 1]
    // тёплое зарево у горизонта и холмы, усыпанные точками
    const halo = Math.exp(-(((v - hz) / 0.09) ** 2)) * 0.42
    const hill = v > hz - 0.07 - 0.05 * Math.sin(u * 3.1 + 1) ? 0.14 + 0.08 * (Math.sin(u * 47) * Math.sin(v * 53) > 0.3 ? 1 : 0) : 0
    return [Math.max(hill, halo), halo > hill ? 0.55 : 0]
  },
  aurora(u, v, t, asp) {
    // горы с белыми вершинами
    const ridge = 0.38 + 0.18 * Math.abs(Math.sin(u * 2.2 + 0.6)) * (0.6 + 0.4 * Math.sin(u * 7)) - 0.08 * Math.cos(u * 1.3)
    // снег на гребнях — неровная кромка, а не сплошная строка символов
    if (v > ridge) return [v < ridge + 0.03 ? 0.26 + 0.18 * Math.max(0, Math.sin(u * 37 + 1.3) * Math.sin(u * 11)) : 0.1 + (Math.sin(u * 53 + v * 41) > 0.7 ? 0.08 : 0), 0]
    // ленты сияния колышутся
    const c = -0.45 + 0.16 * Math.sin(u * 2.4 + t * 0.18) + 0.06 * Math.sin(u * 7 - t * 0.35)
    const band = Math.exp(-((v - c) ** 2) / 0.018) * (0.55 + 0.45 * Math.sin(u * 14 + t * 0.9)) * (0.6 + 0.4 * Math.sin(u * 3 - t * 0.2))
    const band2 = Math.exp(-((v - c - 0.22) ** 2) / 0.01) * 0.5 * (0.5 + 0.5 * Math.sin(u * 9 + t * 0.6))
    const rays = Math.max(0, band) * (v < c ? Math.max(0, 1 - (c - v) / 0.35) : 1)
    void asp
    return [Math.min(1, rays + band2 * 0.6), band2 > rays ? 0.8 : 0.2]
  },
  fireflies(u, v, t, asp) {
    // силуэты елей по низу
    const tree = 0.5 - Math.abs(((u * 9 + 50) % 1) - 0.5) * 0.6 - 0.12 * hash(Math.floor(u * 9 + 50))
    let L = 0
    for (let i = 0; i < 30; i++) {
      const x = hash(i) * 2 - 1 + 0.12 * Math.sin(t * (0.2 + hash(i + 2) * 0.3) + i)
      const y = -0.25 + hash(i + 7) * 0.95 + 0.08 * Math.cos(t * (0.25 + hash(i + 4) * 0.2) + i * 2)
      const blink = 0.45 + 0.55 * Math.sin(t * (0.8 + hash(i + 1)) + i * 3)
      L = Math.max(L, glow(u, v, x, y, 0.045 + hash(i + 6) * 0.03, asp) * blink * 1.5)
    }
    if (L > 0.1) return [Math.min(1, L), 1]
    // ели: плотный тёмный узор, земля с травой
    if (v > tree) return [0.2 + (Math.sin(u * 61 + v * 37) > 0.4 ? 0.1 : 0), 0]
    return [Math.min(1, L), 1]
  },
  dunes(u, v, t, asp) {
    const moon = glow(u, v, 0.55, -0.45, 0.14, asp)
    if (moon > 0) return [Math.min(1, 0.55 + moon), 1]
    const d1 = 0.25 + 0.1 * Math.sin(u * 2.1 + 0.5)
    const d2 = 0.5 + 0.08 * Math.sin(u * 3.3 + 2)
    if (v > d2) return [0.32 + 0.12 * Math.sin(u * 30 + v * 12 + t * 0.6), 0]
    if (v > d1) return [0.18 + 0.1 * Math.sin(u * 26 - v * 9 + t * 0.4) + (v < d1 + 0.03 ? 0.4 : 0), 0]
    // песок, сдуваемый с гребня
    const sand = Math.max(0, 1 - Math.abs(v - d1 + 0.04) / 0.05) * (0.5 + 0.5 * Math.sin(u * 50 - t * 3))
    return [sand * 0.35, 0]
  },
  snow(u, v, t, asp) {
    // крыши и окна города
    const col = Math.floor((u + 1) * 14)
    const roof = 0.42 + hash(col) * 0.25
    if (v > roof) {
      const win = Math.floor((u + 1) * 70) % 3 === 1 && Math.floor((v + 1) * 40) % 3 === 1 && hash(col * 31 + Math.floor((v + 1) * 40)) > 0.55
      return win ? [0.85, 1] : [0.12, 0]
    }
    // две снежинки на колонку, разной скорости
    let L = 0
    const cx = Math.floor((u + 1) * 40)
    for (let k = 0; k < 2; k++) {
      const sp = 0.05 + hash(cx + k * 91) * 0.06
      const y = ((t * sp + hash(cx + 1 + k * 13) * 2) % 1.7) - 1.05
      const x = (cx + 0.5) / 40 - 1 + 0.012 * Math.sin(t + cx + k)
      L = Math.max(L, glow(u, v, x, y, 0.035, asp) * 1.25)
    }
    return [Math.min(1, L), 0]
  }
}

/** Цвет символа: смесь тени и света темы, с долей акцентного цвета */
function color(L: number, hue: number, alpha: number, ink?: [RGB, RGB, RGB]) {
  if (!ink) {
    // ядро и самые яркие клетки — тёплое золото, середина — почти белая, рукава — голубые
    const warm = Math.max(0, L - 0.55) / 0.45 * (1 - hue)
    const cool = hue * (1 - L * 0.5)
    const r = Math.round(150 + 95 * L + 10 * warm - 40 * cool)
    const g = Math.round(160 + 80 * L - 25 * warm - 10 * cool)
    const b = Math.round(235 - 60 * warm + 20 * cool)
    return `rgba(${Math.min(255, r)},${Math.min(255, g)},${Math.max(120, Math.min(255, b))},${alpha})`
  }
  const m = (i: number) => Math.round((ink[0][i] + (ink[1][i] - ink[0][i]) * L) * (1 - hue) + ink[2][i] * hue)
  return `rgba(${m(0)},${m(1)},${m(2)},${alpha})`
}

/** Неподвижный кадр темы для превью в галерее */
export function drawThumb(canvas: HTMLCanvasElement, id: string) {
  const b = new Backdrop(canvas, true)
  b.t = 23
  b.set(id, { cx: 0.5, cy: 0.5, size: 0.62 }, 1, -1)
}

export class Backdrop {
  private ctx: CanvasRenderingContext2D
  private timer: any = null
  t = 0
  paused = false // «Пауза» в галерее тем: кадр замирает
  private stars: { x: number; y: number; s: number; a: number; tw: number; gold: boolean }[] = []
  private meteors: { x: number; y: number; vx: number; vy: number; life: number; len: number }[] = []
  private nextMeteor = 3
  private scene = document.createElement('canvas') // сцена из символов: перерисовывается 10 раз в секунду
  private sceneAt = -1
  private raf = 0
  private last = 0
  variant = 'nebula' // какая сцена «Космоса» сейчас
  theme = 'cosmos'
  /** где рисовать сцену: доля ширины от левого края до центра сцены и размер */
  area = { cx: 0.74, cy: 0.42, size: 0.46 }
  dim = 1
  /** с какой доли ширины окна рисунок проявляется в полную силу: левее он гаснет, чтобы не мешать тексту */
  fadeFrom = 0.7

  constructor(private canvas: HTMLCanvasElement, private still = false) {
    this.ctx = canvas.getContext('2d')!
    if (!still) {
      addEventListener('resize', () => this.resize())
      document.addEventListener('visibilitychange', () => this.loop())
    }
    this.resize()
  }

  resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2)
    const w = this.canvas.clientWidth
    const h = this.canvas.clientHeight
    this.canvas.width = w * dpr
    this.canvas.height = h * dpr
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    let seed = 11
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    this.stars = Array.from({ length: Math.round((w * h) / 4800) }, () => ({ x: rnd() * w, y: rnd() * h, s: rnd() > 0.93 ? 1.6 : 1, a: 0.12 + rnd() * 0.5, tw: rnd() * 6, gold: rnd() > 0.955 }))
    this.scene.width = this.canvas.width
    this.scene.height = this.canvas.height
    this.scene.getContext('2d')!.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.sceneAt = -1
    this.draw()
  }

  /** «Космос»: другая случайная сцена (не та же самая) */
  reroll() {
    const rest = COSMOS.filter((x) => x !== this.variant)
    this.variant = rest[Math.floor(Math.random() * rest.length)]
    this.sceneAt = -1
  }

  set(theme: string, area?: Partial<Backdrop['area']>, dim?: number, fadeFrom?: number) {
    // «Космос»: при каждом выборе темы — случайная сцена
    if (theme === 'cosmos' && (this.theme !== 'cosmos' || !COSMOS.includes(this.variant))) this.variant = COSMOS[Math.floor(Math.random() * COSMOS.length)]
    if (area || dim !== undefined || fadeFrom !== undefined || theme !== this.theme) this.sceneAt = -1
    this.theme = theme
    if (area) this.area = { ...this.area, ...area }
    if (dim !== undefined) this.dim = dim
    if (fadeFrom !== undefined) this.fadeFrom = fadeFrom
    this.loop()
    this.draw()
  }

  /** Перерисовка: звёзды и падающие звёзды плавно (кадр экрана), сцена из символов — 10 раз в секунду */
  private loop() {
    clearInterval(this.timer)
    cancelAnimationFrame(this.raf)
    const still = this.still || this.paused || this.theme === 'calm' || matchMedia('(prefers-reduced-motion: reduce)').matches || document.hidden
    if (still) return
    this.last = performance.now()
    const tick = (now: number) => {
      // не чаще ~30 кадров в секунду: плавно и бережно к процессору
      if (now - this.last < 30) return void (this.raf = requestAnimationFrame(tick))
      const dt = Math.min(0.1, (now - this.last) / 1000)
      this.last = now
      this.t += dt
      this.draw(dt)
      this.raf = requestAnimationFrame(tick)
    }
    this.raf = requestAnimationFrame(tick)
  }

  /** Падающие звёзды: редкие, наискосок сверху, с тающим хвостом */
  private meteorsStep(dt: number, W: number, H: number) {
    this.nextMeteor -= dt
    if (this.nextMeteor <= 0 && this.meteors.length < 2) {
      this.nextMeteor = 4 + Math.random() * 7
      const sp = 520 + Math.random() * 380
      const ang = (20 + Math.random() * 22) * (Math.PI / 180)
      this.meteors.push({ x: Math.random() * W * 0.8 + W * 0.1, y: Math.random() * H * 0.35, vx: Math.cos(ang) * sp * (Math.random() > 0.5 ? 1 : -1), vy: Math.sin(ang) * sp, life: 1, len: 90 + Math.random() * 110 })
    }
    const { ctx } = this
    for (const m of this.meteors) {
      m.x += m.vx * dt
      m.y += m.vy * dt
      m.life -= dt * 0.85
      const sp = Math.hypot(m.vx, m.vy)
      const tx = m.x - (m.vx / sp) * m.len
      const ty = m.y - (m.vy / sp) * m.len
      const g = ctx.createLinearGradient(m.x, m.y, tx, ty)
      const a = Math.max(0, Math.min(1, m.life * 1.4))
      g.addColorStop(0, `rgba(255,244,214,${0.95 * a})`)
      g.addColorStop(0.25, `rgba(196,178,255,${0.45 * a})`)
      g.addColorStop(1, 'rgba(196,178,255,0)')
      ctx.strokeStyle = g
      ctx.lineWidth = 1.4
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(m.x, m.y)
      ctx.lineTo(tx, ty)
      ctx.stroke()
      ctx.fillStyle = `rgba(255,248,230,${a})`
      ctx.fillRect(m.x - 1, m.y - 1, 2, 2)
    }
    this.meteors = this.meteors.filter((m) => m.life > 0 && m.y < H + 50 && m.x > -250 && m.x < W + 250)
  }

  draw(dt = 0) {
    const { ctx } = this
    const W = this.canvas.clientWidth
    const H = this.canvas.clientHeight
    ctx.clearRect(0, 0, W, H)
    const th = THEMES.find((x) => x.id === this.theme)
    const cosmos = this.theme === 'cosmos'
    // небо «Космоса»: глубокий индиго, к правому нижнему углу теплеет в фиолет
    if (cosmos) {
      const g = ctx.createLinearGradient(0, 0, W, H)
      g.addColorStop(0, '#06061a')
      g.addColorStop(0.55, '#0d0c2a')
      g.addColorStop(1, '#1c1546')
      ctx.fillStyle = g
      ctx.fillRect(0, 0, W, H)
      const glowG = ctx.createRadialGradient(W * 0.8, H * 0.45, 0, W * 0.8, H * 0.45, Math.max(W, H) * 0.55)
      glowG.addColorStop(0, 'rgba(110,80,200,0.16)')
      glowG.addColorStop(1, 'rgba(110,80,200,0)')
      ctx.fillStyle = glowG
      ctx.fillRect(0, 0, W, H)
    }
    // небо пейзажа: своя заливка поверх общего фона окна
    if (th?.sky) {
      const g = ctx.createLinearGradient(0, 0, 0, H)
      g.addColorStop(0, th.sky[0])
      g.addColorStop(0.55, th.sky[1])
      g.addColorStop(1, th.sky[2])
      ctx.fillStyle = g
      ctx.fillRect(0, 0, W, H)
    } else if (this.still) {
      ctx.fillStyle = '#100c1c'
      ctx.fillRect(0, 0, W, H)
    }
    // звёзды с лёгким мерцанием
    const starK = th?.stars ?? 1
    for (const s of this.stars) {
      if (th?.full && th.sky && s.y > H * 0.45) continue
      // золотые звёзды-искры (четыре луча) мерцают заметнее, как в Antigravity
      if (cosmos && s.gold) {
        const tw = 0.55 + 0.45 * Math.sin(this.t * 1.3 + s.tw * 3)
        const a = Math.min(1, 0.35 + s.a) * tw
        ctx.fillStyle = `rgba(255,214,140,${a})`
        const r = 2.2 + tw * 1.6
        ctx.fillRect(s.x - r, s.y - 0.5, r * 2, 1)
        ctx.fillRect(s.x - 0.5, s.y - r, 1, r * 2)
        ctx.fillStyle = `rgba(255,236,200,${a})`
        ctx.fillRect(s.x - 1, s.y - 1, 2, 2)
        continue
      }
      const a = s.a * starK * (0.75 + 0.25 * Math.sin(this.t * 0.6 + s.tw))
      ctx.fillStyle = `rgba(236,232,246,${a})`
      ctx.fillRect(s.x, s.y, s.s, s.s)
    }
    if (cosmos && !this.still) this.meteorsStep(dt, W, H)
    const sceneId = cosmos ? this.variant : this.theme
    const shade = scenes[sceneId]
    if (!shade || this.theme === 'calm') return
    // сцену из символов рисуем в запасной холст не чаще 10 раз в секунду, на экран — каждый кадр
    if (!this.still && this.sceneAt >= 0 && this.t - this.sceneAt < 0.1) return void ctx.drawImage(this.scene, 0, 0, W, H)
    this.sceneAt = this.t
    const out = this.still ? ctx : this.scene.getContext('2d')!
    if (!this.still) out.clearRect(0, 0, W, H)
    const cell = this.still ? 5 : 12
    const size = Math.min(W, H * 1.4) * this.area.size
    const cx = W * this.area.cx
    const cy = H * this.area.cy
    const full = !!th?.full
    const x0 = full ? 0 : Math.max(0, cx - size)
    const x1 = full ? W : Math.min(W, cx + size)
    const y0 = full ? 0 : Math.max(0, cy - size)
    const y1 = full ? H : Math.min(H, cy + size)
    out.font = `500 ${cell}px "Geist Mono", Consolas, monospace`
    out.textAlign = 'center'
    out.textBaseline = 'middle'
    for (let y = y0; y < y1; y += cell * 1.25) {
      for (let x = x0; x < x1; x += cell) {
        const u = full ? (x / W) * 2 - 1 : (x - cx) / size
        const v = full ? (y / H) * 2 - 1 : (y - cy) / size
        const [L, hue] = shade(u, v, this.t, W / H)
        void sceneId
        if (L < (this.still ? 0.05 : 0.08)) continue
        const k = Math.min(CHARS.length - 1, Math.floor(L * CHARS.length))
        const fade = full || this.fadeFrom < 0 ? 1 : Math.max(0.12, Math.min(1, (x / W - this.fadeFrom) / 0.12 + 1))
        const alpha = Math.min(1, (0.25 + L * 0.75) * this.dim * fade)
        // самые яркие клетки ядра подсвечены плашкой, как в галактике Antigravity
        if (cosmos && L > 0.9 && !this.still) {
          out.fillStyle = `rgba(255,214,150,${0.28 * alpha})`
          out.fillRect(x - cell / 2, y - cell * 0.62, cell, cell * 1.25)
        }
        out.fillStyle = color(L, hue, alpha, th?.ink)
        // в превью галереи — цветные «пиксели»: на маленькой картинке символы не читаются
        if (this.still) out.fillRect(x - cell / 2, y - cell * 0.62, cell, cell * 1.25)
        else out.fillText(CHARS[k], x, y)
      }
    }
    if (!this.still) ctx.drawImage(this.scene, 0, 0, W, H)
  }
}

/** Волна «команда закончила»: кольцо из символов расходится от поля ввода. Свой прозрачный холст поверх любой темы (и «Океана») */
export class FinishWave {
  static SEC = 2.4
  private ctx: CanvasRenderingContext2D
  private wave: { x: number; y: number; t0: number } | null = null
  private raf = 0
  constructor(private canvas: HTMLCanvasElement, private theme: () => string) {
    this.ctx = canvas.getContext("2d")!
    addEventListener("resize", () => this.resize())
    this.resize()
  }
  private resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2)
    this.canvas.width = this.canvas.clientWidth * dpr
    this.canvas.height = this.canvas.clientHeight * dpr
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }
  /** Запустить из точки окна; при «меньше движения» в системе — не запускается */
  pulse(x: number, y: number) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return
    this.wave = { x, y, t0: performance.now() }
    cancelAnimationFrame(this.raf)
    let last = 0
    const tick = (now: number) => {
      if (!this.wave) return
      // ~30 кадров в секунду, как у фона
      if (now - last >= 30) {
        last = now
        const W = this.canvas.clientWidth
        const H = this.canvas.clientHeight
        this.ctx.clearRect(0, 0, W, H)
        this.step(W, H)
      }
      if (this.wave) this.raf = requestAnimationFrame(tick)
    }
    this.raf = requestAnimationFrame(tick)
  }

  /** Кольцо из символов: на гребне плотные знаки, за ним — тонкий контур из / \ - |, следом второе, бледное кольцо */
  private step(W: number, H: number) {
    const w = this.wave
    if (!w) return
    const p = (performance.now() - w.t0) / 1000 / FinishWave.SEC
    if (p >= 1) return void ((this.wave = null), this.ctx.clearRect(0, 0, W, H))
    const th = THEMES.find((x) => x.id === this.theme())
    const ease = 1 - Math.pow(1 - p, 2.2)
    const far = Math.max(Math.hypot(w.x, w.y), Math.hypot(W - w.x, w.y), Math.hypot(w.x, H - w.y), Math.hypot(W - w.x, H - w.y))
    const R = 24 + (far + 60) * ease
    const R2 = R * 0.62 // второе кольцо отстаёт
    const fadeAll = Math.pow(1 - p, 1.3) * Math.min(1, p * 8) // быстро проявилась, плавно гаснет
    const cell = 12
    const rowH = cell * 1.25
    const band = cell * (2.2 + 3 * (1 - p)) // гребень шире в начале, тоньше к краям экрана
    const { ctx } = this
    ctx.font = `500 ${cell}px "Geist Mono", Consolas, monospace`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    const lineChar = (dx: number, dy: number) => {
      // касательная к окружности: перпендикуляр к направлению от центра (ось y смотрит вниз)
      let a = (Math.atan2(dy, dx) * 180) / Math.PI + 90
      a = ((a % 180) + 180) % 180
      return a < 22.5 || a >= 157.5 ? '-' : a < 67.5 ? '\\' : a < 112.5 ? '|' : '/'
    }
    // перебираем только строки и клетки рядом с кольцами, а не всю сетку
    const yMin = Math.max(0, w.y - R - band)
    const yMax = Math.min(H, w.y + R + band)
    const r0 = Math.floor(yMin / rowH)
    for (let row = r0; row * rowH <= yMax; row++) {
      const y = row * rowH + rowH / 2
      const dy = y - w.y
      for (const RR of [R, R2]) {
        const outer = RR + band
        if (Math.abs(dy) > outer) continue
        const inner = Math.max(0, RR - band * 2.4)
        const xo = Math.sqrt(outer * outer - dy * dy)
        const xi = Math.abs(dy) < inner ? Math.sqrt(inner * inner - dy * dy) : 0
        // две дуги строки: слева и справа от центра
        for (const [s, e] of [[w.x - xo, w.x - xi], [w.x + xi, w.x + xo]]) {
          for (let c = Math.max(0, Math.floor(s / cell)); c * cell <= Math.min(W, e); c++) {
            const x = c * cell + cell / 2
            const dx = x - w.x
            const d = Math.hypot(dx, dy)
            const off = d - RR // >0 — перед гребнем, <0 — за ним
            const h = hash(c * 7919 + row * 104729 + Math.floor(R / 40) * 31)
            let ch: string
            let L: number
            if (RR === R && off > -band * 0.5 && off < band * 0.5) {
              // гребень: плотные символы, рваный край
              if (h < 0.18 + 0.3 * p) continue
              L = 0.95 - Math.abs(off) / band
              ch = CHARS[Math.max(5, Math.min(CHARS.length - 1, Math.floor(L * CHARS.length)))]
            } else if (off <= -band * 0.5 && off > -band * 2.4) {
              // тонкий контур за гребнем — пунктиром
              if (h < 0.45) continue
              L = 0.55 * (1 + off / (band * 2.4))
              ch = lineChar(dx, dy)
            } else if (RR === R2 && Math.abs(off) < band * 0.35) {
              if (h < 0.55) continue
              L = 0.35
              ch = lineChar(dx, dy)
            } else continue
            const alpha = Math.min(1, (0.3 + L * 0.7) * fadeAll * (RR === R2 ? 0.55 : 1))
            if (alpha < 0.03) continue
            ctx.fillStyle = color(Math.min(1, L + 0.05), 0.35, alpha, th?.ink)
            ctx.fillText(ch, x, y)
          }
        }
      }
    }
  }
}
