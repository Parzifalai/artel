// 3D-граф кода в стиле космоса: файлы и символы — звёзды, крупные узлы — планеты, модули — галактики-туманности.
// Файлы, с которыми сейчас работают агенты, загораются жёлтым (чтение — мягко, правка — ярко) и остывают за ~15 секунд.
// Всё рисуется локально (three.js + 3d-force-graph), без ИИ и без токенов.
import ForceGraph3D, { type ForceGraph3DInstance } from '3d-force-graph'
import * as THREE from 'three'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import type { GraphData, GraphNode } from '../shared/types'
import { GraphViewer2D } from './graph2d'

/** Цвета галактик-модулей: холодные и тёплые, но не жёлтые — жёлтый занят под работу агентов */
const PALETTE = ['#7eb8ff', '#bda4f3', '#5cc8d6', '#e79ad6', '#8f9cf5', '#5fc493', '#e8837a', '#9fd0f5', '#c59cff', '#6fd6c0']
const HOT = new THREE.Color('#ffd24a') // подсветка работы агента
const HOT_CORE = new THREE.Color('#fff4c8')
const HEAT_SEC = 15 // за сколько секунд остывает подсветка

type Kind = 'read' | 'edit'
interface N extends GraphNode {
  x?: number
  y?: number
  z?: number
  size: number
  planet: boolean
  base: THREE.Color
  heat: number // 0…1 на момент касания
  heatAt: number // когда коснулись, мс
  heatKind: Kind
  tw: number // фаза мерцания
}
interface L {
  source: string | N
  target: string | N
  same: boolean
}
interface Look {
  halo: THREE.SpriteMaterial
  core?: THREE.SpriteMaterial
  planet?: THREE.MeshStandardMaterial
  ring?: THREE.MeshBasicMaterial
  group: THREE.Object3D
}

const webgl = (() => {
  try {
    const c = document.createElement('canvas')
    return !!(c.getContext('webgl2') || c.getContext('webgl'))
  } catch {
    return false
  }
})()

/** Мягкое круглое свечение: белое ядро и прозрачный край (одна текстура на все звёзды) */
function glowTexture(size = 128, core = 0.14) {
  const c = document.createElement('canvas')
  c.width = c.height = size
  const g = c.getContext('2d')!
  const r = size / 2
  const gr = g.createRadialGradient(r, r, 0, r, r, r)
  gr.addColorStop(0, 'rgba(255,255,255,1)')
  gr.addColorStop(core, 'rgba(255,255,255,0.85)')
  gr.addColorStop(0.32, 'rgba(255,255,255,0.22)')
  gr.addColorStop(0.62, 'rgba(255,255,255,0.05)')
  gr.addColorStop(1, 'rgba(255,255,255,0)')
  g.fillStyle = gr
  g.fillRect(0, 0, size, size)
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  return t
}

/** Лучи звезды: четыре тонких луча, как у ярких звёзд на снимках */
function sparkTexture(size = 128) {
  const c = document.createElement('canvas')
  c.width = c.height = size
  const g = c.getContext('2d')!
  const r = size / 2
  for (const [w, h] of [[size, 3], [3, size]]) {
    const gr = w > h ? g.createLinearGradient(0, r, size, r) : g.createLinearGradient(r, 0, r, size)
    gr.addColorStop(0, 'rgba(255,255,255,0)')
    gr.addColorStop(0.5, 'rgba(255,255,255,0.9)')
    gr.addColorStop(1, 'rgba(255,255,255,0)')
    g.fillStyle = gr
    g.fillRect(r - w / 2, r - h / 2, w, h)
  }
  return new THREE.CanvasTexture(c)
}

/** Туманность для галактики-модуля: несколько размытых пятен со случайным сдвигом */
function nebulaTexture(seed: number, size = 256) {
  const c = document.createElement('canvas')
  c.width = c.height = size
  const g = c.getContext('2d')!
  let s = seed * 9301 + 49297
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647)
  const r = size / 2
  for (let i = 0; i < 9; i++) {
    const x = r + (rnd() - 0.5) * size * 0.45
    const y = r + (rnd() - 0.5) * size * 0.45
    const rr = size * (0.18 + rnd() * 0.28)
    const gr = g.createRadialGradient(x, y, 0, x, y, rr)
    gr.addColorStop(0, `rgba(255,255,255,${0.18 + rnd() * 0.16})`)
    gr.addColorStop(1, 'rgba(255,255,255,0)')
    g.fillStyle = gr
    g.fillRect(0, 0, size, size)
  }
  // мягко гасим к краю, чтобы не было видно квадрата
  g.globalCompositeOperation = 'destination-in'
  const edge = g.createRadialGradient(r, r, r * 0.3, r, r, r)
  edge.addColorStop(0, 'rgba(0,0,0,1)')
  edge.addColorStop(1, 'rgba(0,0,0,0)')
  g.fillStyle = edge
  g.fillRect(0, 0, size, size)
  return new THREE.CanvasTexture(c)
}

/** Далёкая спиральная галактика для фона */
function spiralTexture(seed: number, size = 256) {
  const c = document.createElement('canvas')
  c.width = c.height = size
  const g = c.getContext('2d')!
  let s = seed * 7919 + 17
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647)
  const r = size / 2
  const core = g.createRadialGradient(r, r, 0, r, r, r * 0.35)
  core.addColorStop(0, 'rgba(255,240,220,0.9)')
  core.addColorStop(1, 'rgba(255,240,220,0)')
  g.fillStyle = core
  g.fillRect(0, 0, size, size)
  const arms = 2 + Math.floor(rnd() * 2)
  for (let i = 0; i < 1400; i++) {
    const arm = i % arms
    const t = rnd()
    const ang = t * 5.2 + (arm / arms) * Math.PI * 2 + (rnd() - 0.5) * 0.5
    const rad = t * r * 0.92
    const x = r + Math.cos(ang) * rad
    const y = r + Math.sin(ang) * rad * 0.55
    const a = (1 - t) * 0.5 * rnd()
    g.fillStyle = `rgba(${200 + rnd() * 55},${200 + rnd() * 40},255,${a})`
    g.fillRect(x, y, 1.4, 1.4)
  }
  return new THREE.CanvasTexture(c)
}

/** Нормализуем путь: прямые слеши, без «./», в нижнем регистре */
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase()

export class GraphViewer {
  private fg: ForceGraph3DInstance | null = null
  private flat: GraphViewer2D | null = null
  private host: HTMLElement
  private labels: HTMLElement
  private legend: HTMLElement
  private nodes: N[] = []
  private links: L[] = []
  private byId = new Map<string, N>()
  private adj = new Map<string, Set<string>>()
  private linksOf = new Map<string, L[]>()
  private byFile = new Map<string, N[]>()
  private looks = new Map<string, Look>()
  private nebulae = new Map<number, THREE.Sprite>()
  private hover: N | null = null
  private selected: N | null = null
  private query = ''
  private raf = 0
  private ro: ResizeObserver
  private idleAt = 0
  private textures: THREE.Texture[] = []
  private feed: { text: string; kind: Kind; at: number }[] = []
  private lastEmit = new Map<string, number>()
  private labelEls = new Map<string, HTMLElement>()
  private hubs: Set<string>
  private primary = new Map<string, N>() // главный узел файла: узел с именем файла или самый связанный
  private who = new Map<string, string>() // кто последним тронул узел (для подписи)
  private fitted = false

  constructor(el: HTMLElement, data: GraphData, private onSelect?: (n: GraphNode | null, neighbors: GraphNode[]) => void) {
    // холст старого просмотрщика заменяем контейнером для WebGL
    this.host = document.createElement('div')
    this.host.className = 'gr-3d'
    this.host.id = el.id
    el.replaceWith(this.host)
    this.labels = document.createElement('div')
    this.labels.className = 'gr-labels'
    this.legend = document.createElement('div')
    this.legend.className = 'gr-legend'
    this.host.parentElement?.append(this.labels, this.legend)

    const maxDeg = Math.max(1, ...data.nodes.map((n) => n.degree))
    const sorted = [...data.nodes].sort((a, b) => b.degree - a.degree)
    const planetCut = sorted[Math.min(sorted.length - 1, Math.max(2, Math.round(sorted.length * 0.025)))]?.degree ?? Infinity
    this.hubs = new Set(sorted.slice(0, 10).map((n) => n.id))
    this.nodes = data.nodes.map((n, i) => {
      const k = Math.sqrt(n.degree / maxDeg)
      const planet = n.degree >= planetCut && n.degree > 2 && this.hubs.has(n.id)
      const node: N = { ...n, size: planet ? 7 + k * 9 : 2.2 + k * 7.5, planet, base: new THREE.Color(PALETTE[Math.abs(n.community) % PALETTE.length]), heat: 0, heatAt: 0, heatKind: 'read', tw: (i * 2.399) % 6.28 }
      this.byId.set(n.id, node)
      this.adj.set(n.id, new Set())
      this.linksOf.set(n.id, [])
      if (n.file) {
        const f = norm(n.file)
        if (!this.byFile.has(f)) this.byFile.set(f, [])
        this.byFile.get(f)!.push(node)
      }
      return node
    })
    for (const l of data.links) {
      const a = this.byId.get(l.source)
      const b = this.byId.get(l.target)
      if (!a || !b || a === b) continue
      const link: L = { source: l.source, target: l.target, same: a.community === b.community }
      this.links.push(link)
      this.adj.get(a.id)!.add(b.id)
      this.adj.get(b.id)!.add(a.id)
      this.linksOf.get(a.id)!.push(link)
      this.linksOf.get(b.id)!.push(link)
    }

    if (!webgl) {
      // нет 3D — показываем прежний плоский граф
      const cv = document.createElement('canvas')
      cv.id = this.host.id
      this.host.replaceWith(cv)
      this.flat = new GraphViewer2D(cv, data, onSelect)
      this.ro = new ResizeObserver(() => {})
      return
    }

    this.build()
    this.ro = new ResizeObserver(() => this.resize())
    this.ro.observe(this.host)
    this.resize()
    this.renderLegend()
    this.loop()
  }

  /* ---------- сцена ---------- */
  private build() {
    const glow = glowTexture()
    const spark = sparkTexture()
    this.textures.push(glow, spark)
    const fg = new ForceGraph3D(this.host, { controlType: 'orbit', rendererConfig: { antialias: true, powerPreference: 'high-performance' } })
    this.fg = fg
    fg.backgroundColor('#02030a')
      .showNavInfo(false)
      .nodeLabel(() => '')
      .nodeThreeObject((o: object) => this.makeNode(o as N, glow, spark))
      .linkColor((o: object) => ((o as L).same ? 'rgba(150,170,230,0.9)' : 'rgba(170,150,230,0.9)'))
      .linkOpacity(0.13)
      .linkWidth(0)
      .linkDirectionalParticles(0)
      .linkDirectionalParticleWidth(1.9)
      .linkDirectionalParticleSpeed(0.012)
      .linkDirectionalParticleColor(() => '#ffd96b')
      .warmupTicks(60)
      .cooldownTicks(260)
      .onNodeHover((n) => {
        this.hover = (n as N) || null
        this.host.style.cursor = n ? 'pointer' : 'grab'
      })
      .onNodeClick((n) => this.select(n as N, true))
      .onBackgroundClick(() => this.select(null, false))
      .onEngineTick(() => this.placeNebulae())
      .onEngineStop(() => {
        if (!this.fitted) (this.fitted = true), this.fit(1100)
      })
      .graphData({ nodes: this.nodes as object[], links: this.links as object[] } as never)

    // силы: модули держатся кучками-галактиками, между ними простор
    const link = fg.d3Force('link') as unknown as { distance: (f: (l: L) => number) => unknown } | undefined
    link?.distance((l: L) => (l.same ? 34 : 120))
    const charge = fg.d3Force('charge') as unknown as { strength: (v: number) => unknown } | undefined
    charge?.strength(this.nodes.length > 600 ? -38 : -70)

    const scene = fg.scene()
    scene.add(new THREE.AmbientLight('#8890c0', 0.55))
    const sun = new THREE.DirectionalLight('#fff2dd', 1.6)
    sun.position.set(400, 300, 500)
    scene.add(sun)
    this.addStarfield(scene)
    this.addGalaxies(scene)
    for (const c of new Set(this.nodes.map((n) => n.community))) {
      const tex = nebulaTexture(c + 3)
      this.textures.push(tex)
      const m = new THREE.SpriteMaterial({ map: tex, color: PALETTE[Math.abs(c) % PALETTE.length], transparent: true, opacity: 0.075, depthWrite: false, blending: THREE.AdditiveBlending })
      const sp = new THREE.Sprite(m)
      sp.renderOrder = -1
      scene.add(sp)
      this.nebulae.set(c, sp)
    }

    // свечение: яркие звёзды и подсвеченные файлы «светятся» в камеру
    const r = fg.renderer()
    r.toneMapping = THREE.ACESFilmicToneMapping
    r.toneMappingExposure = 1.05
    const bloom = new UnrealBloomPass(new THREE.Vector2(this.host.clientWidth || 800, this.host.clientHeight || 600), 0.85, 0.55, 0.32)
    fg.postProcessingComposer().addPass(bloom)

    // камера медленно облетает граф, пока пользователь не трогает мышь
    const ctr = fg.controls() as { autoRotate: boolean; autoRotateSpeed: number; enableDamping: boolean; dampingFactor: number }
    ctr.autoRotate = true
    ctr.autoRotateSpeed = 0.35
    ctr.enableDamping = true
    ctr.dampingFactor = 0.08
    const pause = () => ((this.idleAt = performance.now()), (ctr.autoRotate = false))
    this.host.addEventListener('pointerdown', pause)
    this.host.addEventListener('wheel', pause, { passive: true })
    setTimeout(() => !this.fitted && this.fit(900), 2500)
  }

  /** Звезда (маленький узел) или планета (крупный узел-хаб с кольцом) */
  private makeNode(n: N, glow: THREE.Texture, spark: THREE.Texture) {
    const group = new THREE.Group()
    const halo = new THREE.SpriteMaterial({ map: glow, color: n.base.clone(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })
    const hs = new THREE.Sprite(halo)
    group.add(hs)
    const look: Look = { halo, group }
    if (n.planet) {
      hs.scale.setScalar(n.size * 5.2)
      halo.opacity = 0.55
      const mat = new THREE.MeshStandardMaterial({ color: n.base.clone().multiplyScalar(0.9), emissive: n.base.clone().multiplyScalar(0.22), roughness: 0.75, metalness: 0.1 })
      const ball = new THREE.Mesh(new THREE.SphereGeometry(n.size, 32, 24), mat)
      group.add(ball)
      look.planet = mat
      // у самых крупных — кольцо, как у Сатурна
      if (n.size > 11) {
        const rm = new THREE.MeshBasicMaterial({ color: n.base.clone().lerp(new THREE.Color('#ffffff'), 0.4), transparent: true, opacity: 0.38, side: THREE.DoubleSide, depthWrite: false })
        const ring = new THREE.Mesh(new THREE.RingGeometry(n.size * 1.45, n.size * 2.1, 64), rm)
        ring.rotation.set(Math.PI / 2.4, 0.3, n.tw)
        group.add(ring)
        look.ring = rm
      }
    } else {
      hs.scale.setScalar(n.size * 4.2)
      halo.opacity = 0.7
      const core = new THREE.SpriteMaterial({ map: glow, color: n.base.clone().lerp(new THREE.Color('#ffffff'), 0.6), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })
      const cs = new THREE.Sprite(core)
      cs.scale.setScalar(n.size * 1.25)
      group.add(cs)
      look.core = core
      // у ярких звёзд — тонкие лучи
      if (n.size > 6.5) {
        const sm = new THREE.SpriteMaterial({ map: spark, color: n.base.clone().lerp(new THREE.Color('#ffffff'), 0.5), transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending })
        const ss = new THREE.Sprite(sm)
        ss.scale.setScalar(n.size * 6)
        group.add(ss)
      }
    }
    this.looks.set(n.id, look)
    return group
  }

  /** Далёкие звёзды разного размера и цвета: точки на большой сфере, медленно мерцают */
  private addStarfield(scene: THREE.Scene) {
    const count = 5200
    const pos = new Float32Array(count * 3)
    const col = new Float32Array(count * 3)
    const size = new Float32Array(count)
    const tints = [new THREE.Color('#ffffff'), new THREE.Color('#cfe0ff'), new THREE.Color('#ffe9c4'), new THREE.Color('#d9ccff'), new THREE.Color('#ffd0c0')]
    for (let i = 0; i < count; i++) {
      const u = Math.random() * 2 - 1
      const th = Math.random() * Math.PI * 2
      const rad = 2200 + Math.random() * 2600
      const s = Math.sqrt(1 - u * u)
      pos.set([Math.cos(th) * s * rad, u * rad, Math.sin(th) * s * rad], i * 3)
      const c = tints[Math.floor(Math.random() * tints.length)]
      col.set([c.r, c.g, c.b], i * 3)
      const big = Math.random()
      size[i] = big > 0.985 ? 9 + Math.random() * 7 : big > 0.9 ? 4 + Math.random() * 3 : 1.4 + Math.random() * 2
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3))
    geo.setAttribute('size', new THREE.BufferAttribute(size, 1))
    const mat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uScale: { value: devicePixelRatio || 1 } },
      vertexShader: `attribute float size; attribute vec3 color; varying vec3 vColor; varying float vTw; uniform float uTime; uniform float uScale;
        void main(){ vColor=color; vTw=0.65+0.35*sin(uTime*1.3+position.x*0.013+position.y*0.007);
          gl_PointSize=size*uScale; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
      fragmentShader: `varying vec3 vColor; varying float vTw;
        void main(){ vec2 d=gl_PointCoord-0.5; float r=length(d); if(r>0.5) discard;
          float a=smoothstep(0.5,0.0,r); a=a*a; gl_FragColor=vec4(vColor*vTw, a); }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    })
    const pts = new THREE.Points(geo, mat)
    pts.name = 'starfield'
    pts.renderOrder = -2
    scene.add(pts)
  }

  /** Несколько далёких спиральных галактик и туманностей на фоне */
  private addGalaxies(scene: THREE.Scene) {
    const hues = ['#b9a8ff', '#9fc4ff', '#ffc9a8', '#e6a8ff']
    for (let i = 0; i < 5; i++) {
      const tex = spiralTexture(i + 1)
      this.textures.push(tex)
      const m = new THREE.SpriteMaterial({ map: tex, color: hues[i % hues.length], transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending, rotation: i * 1.3 })
      const sp = new THREE.Sprite(m)
      const u = Math.random() * 1.4 - 0.7
      const th = (i / 5) * Math.PI * 2 + Math.random()
      const rad = 1900 + Math.random() * 600
      sp.position.set(Math.cos(th) * rad, u * rad, Math.sin(th) * rad)
      sp.scale.setScalar(260 + Math.random() * 260)
      sp.renderOrder = -2
      scene.add(sp)
    }
    for (let i = 0; i < 4; i++) {
      const tex = nebulaTexture(40 + i)
      this.textures.push(tex)
      const m = new THREE.SpriteMaterial({ map: tex, color: ['#3b2a8a', '#173f7a', '#5a1f6e', '#1d5a63'][i], transparent: true, opacity: 0.3, depthWrite: false, blending: THREE.AdditiveBlending })
      const sp = new THREE.Sprite(m)
      const th = Math.random() * Math.PI * 2
      sp.position.set(Math.cos(th) * 1700, (Math.random() - 0.5) * 1400, Math.sin(th) * 1700)
      sp.scale.setScalar(1400 + Math.random() * 900)
      sp.renderOrder = -3
      scene.add(sp)
    }
  }

  /** Туманность каждого модуля — вокруг его узлов, размером с его разброс */
  private placeNebulae() {
    const acc = new Map<number, { x: number; y: number; z: number; n: number; r: number }>()
    for (const n of this.nodes) {
      if (n.x === undefined) continue
      const a = acc.get(n.community) || { x: 0, y: 0, z: 0, n: 0, r: 0 }
      a.x += n.x
      a.y += n.y!
      a.z += n.z!
      a.n++
      acc.set(n.community, a)
    }
    for (const n of this.nodes) {
      const a = acc.get(n.community)
      if (!a || n.x === undefined) continue
      a.r = Math.max(a.r, Math.hypot(n.x - a.x / a.n, n.y! - a.y / a.n, n.z! - a.z / a.n))
    }
    for (const [c, a] of acc) {
      const sp = this.nebulae.get(c)
      if (!sp) continue
      sp.position.set(a.x / a.n, a.y / a.n, a.z / a.n)
      sp.scale.setScalar(Math.max(60, Math.min(900, a.r * 2.6)))
      sp.visible = a.n > 2
    }
  }

  /* ---------- подсветка работы агентов ---------- */
  /** Агент коснулся файла: path — путь от корня проекта, who — кто (для подписи) */
  touch(path: string, kind: Kind, who = '') {
    if (!path) return
    const p = norm(path)
    const hit: N[] = []
    let file = ''
    for (const [f, list] of this.byFile) if (f === p || f.endsWith('/' + p) || p.endsWith('/' + f)) (hit.push(...list), (file = f))
    if (!hit.length) return
    const now = performance.now()
    const name = path.split('/').pop() || path
    const main = this.primaryOf(file, hit, name)
    if (who) this.who.set(main.id, who)
    for (const n of hit) {
      // сам файл горит ярко, его функции и классы — слабее; правка не гасит более сильную подсветку
      const lvl = (kind === 'edit' ? 1 : 0.6) * (n === main ? 1 : 0.45)
      if (this.heatOf(n, now) <= lvl) (n.heat = lvl), (n.heatAt = now), (n.heatKind = kind)
    }
    if (kind === 'edit') this.sparks(main, now)
    this.feed.unshift({ text: `${who ? who + ' ' : ''}${kind === 'edit' ? 'правит' : 'читает'} ${name}`, kind, at: now })
    this.feed = this.feed.slice(0, 4)
    this.renderLegend()
  }

  private primaryOf(file: string, list: N[], name: string) {
    let m = this.primary.get(file)
    if (!m) {
      const low = name.toLowerCase()
      m = list.find((n) => n.kind === 'file' || n.label.toLowerCase() === low) || [...list].sort((a, b) => b.degree - a.degree)[0]
      this.primary.set(file, m)
    }
    return m
  }

  private heatOf(n: N, now: number) {
    if (!n.heat) return 0
    const age = (now - n.heatAt) / 1000
    if (age >= HEAT_SEC) return (n.heat = 0)
    return n.heat * Math.pow(1 - age / HEAT_SEC, 1.4)
  }

  /** Искры бегут от правленого файла по его связям */
  private sparks(n: N, now: number) {
    if (!this.fg) return
    if (now - (this.lastEmit.get(n.id) || 0) < 1200) return
    this.lastEmit.set(n.id, now)
    for (const l of (this.linksOf.get(n.id) || []).slice(0, 24)) this.fg.emitParticle(l as object)
  }

  private renderLegend() {
    const now = performance.now()
    const live = this.feed.filter((f) => now - f.at < HEAT_SEC * 1000)
    this.legend.innerHTML = `<div class="gr-lg-k"><span class="gr-dot read"></span>читает<span class="gr-dot edit"></span>правит<span class="gr-lg-n">подсветка остывает за ${HEAT_SEC} с</span></div>${live.map((f) => `<div class="gr-lg-row ${f.kind}">${f.text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)}</div>`).join('')}`
  }

  /* ---------- кадр: мерцание, остывание, затемнение лишнего, подписи ---------- */
  private loop = () => {
    this.raf = requestAnimationFrame(this.loop)
    if (!this.fg) return
    const now = performance.now()
    const t = now / 1000
    const star = this.fg.scene().getObjectByName('starfield') as THREE.Points | undefined
    if (star) (star.material as THREE.ShaderMaterial).uniforms.uTime.value = t
    const ctr = this.fg.controls() as { autoRotate: boolean }
    if (!ctr.autoRotate && !this.selected && now - this.idleAt > 9000) ctr.autoRotate = true

    const focus = this.selected || this.hover
    const near = focus ? this.adj.get(focus.id) : null
    const q = this.query
    const tmp = new THREE.Color()
    for (const n of this.nodes) {
      const lk = this.looks.get(n.id)
      if (!lk) continue
      const h = this.heatOf(n, now)
      const match = !q || n.label.toLowerCase().includes(q) || (n.file || '').toLowerCase().includes(q)
      const dim = (focus && n !== focus && !near?.has(n.id)) || !match ? 0.14 : 1
      const tw = n.planet ? 1 : 0.82 + 0.18 * Math.sin(t * 1.7 + n.tw)
      // правка пульсирует, чтение ровно светится
      const pulse = h > 0 && n.heatKind === 'edit' ? 1 + 0.35 * h * (0.5 + 0.5 * Math.sin(t * 7)) : 1
      // любое касание сразу уводит цвет в жёлтый, сила касания — в яркость и размер
      const hk = h > 0.02 ? Math.min(1, 0.55 + h) : 0
      tmp.copy(n.base).lerp(HOT, hk)
      lk.halo.color.copy(tmp)
      lk.halo.opacity = (n.planet ? 0.42 : 0.4) * dim * tw + h * 0.75
      if (lk.core) {
        lk.core.color.copy(n.base).lerp(new THREE.Color('#ffffff'), 0.6).lerp(HOT_CORE, hk)
        lk.core.opacity = Math.min(1, dim * tw + h)
      }
      if (lk.planet) {
        lk.planet.color.copy(n.base).multiplyScalar(0.9).lerp(HOT, hk)
        lk.planet.emissive.copy(n.base).multiplyScalar(0.22).lerp(HOT, hk * 0.8)
        lk.planet.opacity = dim
        lk.planet.transparent = dim < 1
      }
      if (lk.ring) lk.ring.opacity = 0.38 * dim
      lk.group.scale.setScalar((n === this.selected ? 1.35 : n === this.hover ? 1.15 : 1) * pulse * (1 + h * (n.planet ? 0.6 : 1.6)))
      if (h > 0.5 && n.heatKind === 'edit') this.sparks(n, now)
    }
    if (this.feed.length && now - this.feed[0].at < HEAT_SEC * 1000 + 100 && Math.floor(t * 2) !== Math.floor((t - 0.016) * 2)) this.renderLegend()
    this.renderLabels(now, focus, near)
  }

  /** Подписи (HTML поверх 3D): хабы, наведённый и выбранный узел, его соседи, подсвеченные файлы */
  private renderLabels(now: number, focus: N | null, near: Set<string> | null | undefined) {
    if (!this.fg) return
    const want = new Map<string, { n: N; strong: boolean }>()
    for (const id of this.hubs) if (!focus) want.set(id, { n: this.byId.get(id)!, strong: false })
    if (focus) {
      want.set(focus.id, { n: focus, strong: true })
      for (const id of [...(near || [])].slice(0, 14)) want.set(id, { n: this.byId.get(id)!, strong: false })
    }
    for (const n of this.primary.values()) if (n.heat && this.heatOf(n, now) > 0.06) want.set(n.id, { n, strong: true })
    if (this.query) for (const n of this.nodes.filter((x) => x.label.toLowerCase().includes(this.query)).slice(0, 20)) want.set(n.id, { n, strong: true })

    const cam = this.fg.camera()
    const dir = new THREE.Vector3()
    cam.getWorldDirection(dir)
    const v = new THREE.Vector3()
    for (const [id, el] of this.labelEls) if (!want.has(id)) (el.remove(), this.labelEls.delete(id))
    for (const [id, { n, strong }] of want) {
      if (n.x === undefined) continue
      v.set(n.x, n.y!, n.z!).sub(cam.position)
      let el = this.labelEls.get(id)
      if (v.dot(dir) <= 0) {
        if (el) el.style.opacity = '0'
        continue
      }
      if (!el) {
        el = document.createElement('div')
        el.className = 'gr-lbl'
        el.textContent = n.label
        el.dataset.base = n.label
        this.labels.append(el)
        this.labelEls.set(id, el)
      }
      const p = this.fg.graph2ScreenCoords(n.x, n.y!, n.z!)
      const h = this.heatOf(n, now)
      el.classList.toggle('strong', strong)
      const isMain = this.primary.get(norm(n.file || '')) === n
      el.classList.toggle('hot', h > 0.06 && isMain)
      const tag = h > 0.06 && isMain && this.who.get(n.id) ? `${el.dataset.base} · ${this.who.get(n.id)}` : el.dataset.base!
      if (el.textContent !== tag) el.textContent = tag
      el.style.opacity = '1'
      el.style.transform = `translate(-50%, 0) translate(${p.x.toFixed(1)}px, ${(p.y + 10).toFixed(1)}px)`
    }
  }

  /* ---------- управление (как у прежнего просмотрщика) ---------- */
  private select(n: N | null, fly: boolean) {
    this.selected = n
    const ctr = this.fg?.controls() as { autoRotate: boolean } | undefined
    if (ctr) ctr.autoRotate = !n
    this.idleAt = performance.now()
    if (n && fly && this.fg && n.x !== undefined) {
      const d = 120 + n.size * 6
      const len = Math.hypot(n.x, n.y!, n.z!) || 1
      const k = 1 + d / len
      this.fg.cameraPosition({ x: n.x * k, y: n.y! * k, z: n.z! * k }, { x: n.x, y: n.y!, z: n.z! }, 900)
    }
    if (!this.onSelect) return
    if (!n) return this.onSelect(null, [])
    this.onSelect(n, [...(this.adj.get(n.id) || [])].map((id) => this.byId.get(id)!).filter(Boolean))
  }

  setQuery(q: string) {
    if (this.flat) return this.flat.setQuery(q)
    this.query = q.trim().toLowerCase()
  }

  selectById(id: string) {
    if (this.flat) return this.flat.selectById(id)
    this.select(this.byId.get(id) || null, true)
  }

  zoomBy(factor: number) {
    if (this.flat) return this.flat.zoomBy(factor)
    if (!this.fg) return
    const ctr = this.fg.controls() as { target: THREE.Vector3 }
    const cam = this.fg.camera()
    const off = cam.position.clone().sub(ctr.target).multiplyScalar(1 / factor)
    const p = ctr.target.clone().add(off)
    this.fg.cameraPosition({ x: p.x, y: p.y, z: p.z }, { x: ctr.target.x, y: ctr.target.y, z: ctr.target.z }, 350)
  }

  fit(ms = 700) {
    if (this.flat) return this.flat.fit()
    this.fg?.zoomToFit(ms, 40)
  }

  private resize() {
    if (!this.fg) return
    const w = this.host.clientWidth
    const h = this.host.clientHeight
    if (!w || !h) return
    this.fg.width(w).height(h)
    this.fg.postProcessingComposer().setSize(w, h)
  }

  destroy() {
    cancelAnimationFrame(this.raf)
    this.ro.disconnect()
    this.flat?.destroy()
    if (this.fg) {
      this.fg.pauseAnimation()
      const scene = this.fg.scene()
      scene.traverse((o) => {
        const m = o as THREE.Mesh
        m.geometry?.dispose?.()
        const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : []
        for (const x of mats) x.dispose()
      })
      for (const t of this.textures) t.dispose()
      this.fg._destructor()
      this.fg.renderer().dispose()
      this.fg = null
    }
    this.labels.remove()
    this.legend.remove()
  }
}
