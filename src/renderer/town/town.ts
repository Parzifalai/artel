// «Город артели»: ночной макет улицы мастерских. Каждый чат — мастерская с витриной, агенты — маскоты за столами.
// Яркое место одно — тёплый свет работающих мастерских (окна, витрины, отражения в канале). Всё остальное спокойное.
// Модуль самодостаточен: createTown(контейнер, колбэки) → { set(комнаты), focus(id), fitAll(), destroy() }.
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { Reflector } from 'three/examples/jsm/objects/Reflector.js'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'

export type Harness = 'claude' | 'codex' | 'ag' | 'ds'
export type Status = 'idle' | 'work' | 'wait' | 'stopped' | 'error'
export interface TownAgent {
  id: string
  h: Harness
  name: string
  model: string
  status: Status
  doing: string
  live?: string
  lead?: boolean
  watch?: boolean
  owner?: string
  isFriend?: boolean
  color: string
}
export interface TownRoom {
  id: string
  title: string
  phase: string
  paused?: boolean
  agents: TownAgent[]
  host?: string
  plan?: { done: number; total: number }
  color: string
  updated: number
}
export interface TownEvents {
  onAgent?: (roomId: string, agentId: string) => void
  onRoom?: (roomId: string | null) => void
  onOpenRoom?: (roomId: string) => void
  onHQ?: () => void
}
export interface TownInstance {
  set(rooms: TownRoom[]): void
  focus(id: string, instant?: boolean): void
  focusHQ(instant?: boolean): void
  fitAll(): void
  destroy(): void
}

/* ---------- палитра: тонированные нейтрали + один акцент (янтарь) ---------- */
const P = {
  sky0: '#07080b', sky1: '#12151c', fog: '#0b0d12',
  plinth: '#17191e', plinthEdge: '#22252c',
  street: '#2a2c31', curb: '#3b3d43', walk: '#34363b',
  plaster: ['#a39d93', '#9298a0', '#aaa398', '#868b92', '#a0978b'],
  roof: '#2b2e34', roofEdge: '#3a3d44', frame: '#1c1e22', wood: '#6b5442', woodDark: '#4a3a2e', floor: '#5a4a3c',
  amber: '#ffb45c', screen: '#6fe3d6', leaf: '#2d4438', leaf2: '#36503f', trunk: '#3d3129', water: '#5d6b78', stone: '#4a4c52'
}
const MASCOT: Record<Harness, string> = { claude: '#e0805a', codex: '#e9ecef', ag: '#4f8cff', ds: '#4d6bfe' }

const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const damp = (a: number, b: number, k: number, dt: number) => lerp(a, b, 1 - Math.exp(-k * dt))
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

/* ---------- текстуры на canvas: брусчатка, штукатурка, вывеска, латунная бирка ---------- */
function canvasTex(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, repeat?: [number, number]) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  draw(c.getContext('2d')!)
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = 8
  if (repeat) (t.wrapS = t.wrapT = THREE.RepeatWrapping), t.repeat.set(...repeat)
  return t
}
function cobbles() {
  return canvasTex(512, 512, (g) => {
    g.fillStyle = '#1f2125'
    g.fillRect(0, 0, 512, 512)
    let s = 7
    const r = () => ((s = (s * 16807) % 2147483647) / 2147483647)
    for (let y = 0; y < 512; y += 32) {
      const off = (y / 32) % 2 ? 22 : 0
      for (let x = -44; x < 556; x += 44) {
        const v = 38 + r() * 14
        g.fillStyle = `rgb(${v},${v + 1},${v + 4})`
        g.beginPath()
        g.roundRect(x + off + 2, y + 2, 40, 28, 9)
        g.fill()
      }
    }
  }, [6, 6])
}
function plasterTex(base: string) {
  return canvasTex(256, 256, (g) => {
    g.fillStyle = base
    g.fillRect(0, 0, 256, 256)
    for (let i = 0; i < 2600; i++) {
      g.fillStyle = `rgba(${Math.random() > 0.5 ? '255,255,255' : '0,0,0'},${Math.random() * 0.045})`
      g.fillRect(Math.random() * 256, Math.random() * 256, 2, 2)
    }
  }, [1, 1])
}
function shingles() {
  return canvasTex(256, 256, (g) => {
    g.fillStyle = '#2e3138'
    g.fillRect(0, 0, 256, 256)
    for (let y = 0; y < 256; y += 16) {
      const off = (y / 16) % 2 ? 16 : 0
      for (let x = -32; x < 288; x += 32) {
        const v = 50 + Math.random() * 14
        g.fillStyle = `rgb(${v},${v + 2},${v + 8})`
        g.beginPath()
        g.roundRect(x + off + 1, y + 1, 30, 15, [0, 0, 6, 6])
        g.fill()
      }
    }
  }, [3, 2])
}
function signTex(title: string, color: string) {
  return canvasTex(512, 128, (g) => {
    g.fillStyle = color
    g.fillRect(0, 0, 512, 128)
    g.fillStyle = 'rgba(0,0,0,.28)'
    g.fillRect(0, 0, 512, 128)
    g.strokeStyle = 'rgba(255,240,215,.55)'
    g.lineWidth = 4
    g.strokeRect(10, 10, 492, 108)
    g.fillStyle = '#f3ead9'
    g.font = '500 54px Onest, "Segoe UI", sans-serif'
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    const t = title.length > 18 ? title.slice(0, 17) + '…' : title
    g.fillText(t, 256, 68)
  })
}
function brassPlateTex(label: string) {
  return canvasTex(256, 72, (g) => {
    g.fillStyle = '#b9934c'
    g.fillRect(0, 0, 256, 72)
    g.strokeStyle = '#5e451e'
    g.lineWidth = 5
    g.strokeRect(4, 4, 248, 64)
    g.fillStyle = '#1d160b'
    g.font = '600 34px Onest, "Segoe UI", sans-serif'
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    const t = label.length > 12 ? label.slice(0, 11) + '…' : label
    g.fillText(t, 128, 38)
  })
}

/* ---------- маскоты: свои персонажи, только намёк на программу ---------- */
function vinyl(color: string) {
  return new THREE.MeshPhysicalMaterial({ color, roughness: 0.42, clearcoat: 0.7, clearcoatRoughness: 0.35, sheen: 0.3 })
}
function eyes(group: THREE.Object3D, y: number, z: number, gap: number, color = '#16181d', glow = false) {
  const m = glow ? new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.6 }) : new THREE.MeshStandardMaterial({ color, roughness: 0.2 })
  for (const s of [-1, 1]) {
    const e = new THREE.Mesh(new THREE.SphereGeometry(0.032, 16, 12), m)
    e.position.set(s * gap, y, z)
    e.scale.set(1, 1.25, 0.6)
    group.add(e)
  }
}
/** Возвращает группу маскота и «ручки», которые печатают */
function makeMascot(h: Harness, a: { lead?: boolean; watch?: boolean }) {
  const g = new THREE.Group()
  const hands: THREE.Mesh[] = []
  const body = vinyl(MASCOT[h])
  if (h === 'claude') {
    // «Лучик»: круглое тельце, венчик из восьми закруглённых лучей
    const core = new THREE.Mesh(new THREE.SphereGeometry(0.2, 32, 24), body)
    core.position.y = 0.26
    core.scale.set(1, 1.05, 0.92)
    g.add(core)
    const petals = new THREE.Group()
    petals.position.set(0, 0.3, -0.02)
    for (let i = 0; i < 8; i++) {
      const p = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.12, 6, 12), body)
      const ang = (i / 8) * Math.PI * 2
      p.position.set(Math.cos(ang) * 0.24, Math.sin(ang) * 0.24, -0.04)
      p.rotation.z = ang - Math.PI / 2
      petals.add(p)
    }
    petals.name = 'petals'
    g.add(petals)
    eyes(g, 0.3, 0.18, 0.06)
  } else if (h === 'codex') {
    // «Галька»: скруглённый камешек с тёмным визором и петлёй-антенной
    const core = new THREE.Mesh(new RoundedBoxGeometry(0.38, 0.42, 0.34, 6, 0.13), body)
    core.position.y = 0.25
    g.add(core)
    const visor = new THREE.Mesh(new RoundedBoxGeometry(0.3, 0.1, 0.06, 4, 0.04), new THREE.MeshPhysicalMaterial({ color: '#1d2230', roughness: 0.15, clearcoat: 1 }))
    visor.position.set(0, 0.3, 0.16)
    g.add(visor)
    eyes(g, 0.3, 0.195, 0.06, P.screen, true)
    const stalk = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.08), body)
    stalk.position.y = 0.5
    g.add(stalk)
    const loop = new THREE.Mesh(new THREE.TorusGeometry(0.045, 0.012, 10, 28), body)
    loop.position.y = 0.58
    loop.name = 'antenna'
    g.add(loop)
  } else if (h === 'ag') {
    // «Арка»: дуга с переходом синий → зелёный → жёлтый, всегда парит
    const geo = new THREE.TorusGeometry(0.17, 0.075, 18, 48, Math.PI)
    const col: number[] = []
    const c = new THREE.Color()
    const pos = geo.attributes.position
    for (let i = 0; i < pos.count; i++) {
      const t = (pos.getX(i) + 0.25) / 0.5
      c.set('#4f8cff').lerp(new THREE.Color('#3fd08a'), Math.min(1, t * 2)).lerp(new THREE.Color('#ffc94a'), Math.max(0, t * 2 - 1))
      col.push(c.r, c.g, c.b)
    }
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
    const arch = new THREE.Mesh(geo, new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.4, clearcoat: 0.8 }))
    arch.position.y = 0.12
    g.add(arch)
    eyes(g, 0.26, 0.07, 0.05)
    g.userData.floats = true
  } else {
    // «Китёнок»: обтекаемое тельце и раздвоенный хвост
    const core = new THREE.Mesh(new THREE.SphereGeometry(0.2, 32, 24), body)
    core.scale.set(1.25, 0.85, 0.9)
    core.position.y = 0.2
    g.add(core)
    for (const s of [-1, 1]) {
      const fin = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.16, 12), body)
      fin.position.set(-0.3, 0.27, s * 0.05)
      fin.rotation.set(s * 0.5, 0, Math.PI / 2 + 0.5)
      fin.scale.set(1, 1, 0.4)
      g.add(fin)
    }
    const belly = new THREE.Mesh(new THREE.SphereGeometry(0.15, 24, 16), vinyl('#c9d4ff'))
    belly.scale.set(1.2, 0.5, 0.8)
    belly.position.set(0.04, 0.11, 0.06)
    g.add(belly)
    eyes(g, 0.24, 0.17, 0.07)
  }
  // ручки-кнопочки: ими маскот печатает
  if (h !== 'ag') for (const s of [-1, 1]) {
    const hnd = new THREE.Mesh(new THREE.SphereGeometry(0.045, 16, 12), body)
    hnd.position.set(s * 0.14, 0.12, 0.16)
    g.add(hnd)
    hands.push(hnd)
  }
  // староста — латунный значок, дозорный — бинокль
  if (a.lead) {
    const pin = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.015, 24), new THREE.MeshStandardMaterial({ color: '#c9a25a', metalness: 0.9, roughness: 0.3 }))
    pin.rotation.x = Math.PI / 2
    pin.position.set(0.09, 0.17, 0.19)
    g.add(pin)
  }
  if (a.watch) {
    const m = new THREE.MeshStandardMaterial({ color: '#202227', roughness: 0.4 })
    for (const s of [-1, 1]) {
      const b = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.032, 0.09, 16), m)
      b.rotation.x = Math.PI / 2
      b.position.set(s * 0.04, 0.3, 0.23)
      g.add(b)
    }
    g.scale.setScalar(0.85)
  }
  g.traverse((o) => ((o as THREE.Mesh).isMesh && ((o.castShadow = true), (o.receiveShadow = true))))
  return { g, hands }
}

/* ---------- тилт-шифт + виньетка: город читается как миниатюра ---------- */
const TiltShift = {
  uniforms: { tDiffuse: { value: null }, res: { value: new THREE.Vector2(1, 1) }, focus: { value: 0.52 }, range: { value: 0.16 }, amount: { value: 2.6 } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
  fragmentShader: `uniform sampler2D tDiffuse; uniform vec2 res; uniform float focus; uniform float range; uniform float amount; varying vec2 vUv;
    void main(){
      float d = clamp((abs(vUv.y-focus)-range)/(0.5-range),0.0,1.0);
      float r = d*d*amount;
      vec4 c = vec4(0.0); float t = 0.0;
      for(int i=-3;i<=3;i++){ for(int j=-3;j<=3;j++){
        vec2 o = vec2(float(i),float(j));
        float w = 1.0 - length(o)/4.6; if(w<=0.0) continue;
        c += texture2D(tDiffuse, vUv + o*r/res) * w; t += w; } }
      c /= t;
      float v = smoothstep(0.45, 1.05, length((vUv-0.5)*vec2(1.25,1.0)));
      c.rgb *= 1.0 - v*0.42;
      gl_FragColor = c;
    }`
}

/* ---------- резервный вид без WebGL ---------- */
function createFallbackTown(el: HTMLElement, ev: TownEvents): TownInstance {
  const wrap = document.createElement('div')
  wrap.className = 'town-fallback'
  el.append(wrap)
  let currentRooms: TownRoom[] = []
  const render = () => {
    const body = currentRooms
      .map(
        (r) => `<div class="town-fb-room" data-r="${esc(r.id)}">
          <button type="button" class="town-fb-head"><b>${esc(r.title)}</b>${r.host ? `<span>мастерская ${esc(r.host)}</span>` : ''}</button>
          <div class="town-fb-ags">${r.agents
            .map(
              (a) => `<button type="button" class="town-fb-ag" data-a="${esc(a.id)}"><i class="town-dot ${a.status === 'wait' ? 'wait' : a.status === 'work' ? 'work' : ''}"></i><b>${esc(a.name)}</b><span>${esc(a.doing || 'свободен')}</span></button>`
            )
            .join('')}</div>
        </div>`
      )
      .join('')
    wrap.innerHTML = `<div class="town-fb-msg">Городу нужна 3D-графика. Включи аппаратное ускорение</div><div class="town-fb-list">${body}</div>`
  }
  const onClick = (e: MouseEvent) => {
    const ag = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')
    const rm = (e.target as HTMLElement).closest<HTMLElement>('[data-r]')
    if (!rm) return
    const rid = rm.dataset.r!
    if (ag) ev.onAgent?.(rid, ag.dataset.a!)
    else ev.onRoom?.(rid)
  }
  const onDbl = (e: MouseEvent) => {
    const rm = (e.target as HTMLElement).closest<HTMLElement>('[data-r]')
    if (rm) ev.onOpenRoom?.(rm.dataset.r!)
  }
  wrap.addEventListener('click', onClick)
  wrap.addEventListener('dblclick', onDbl)
  render()
  return {
    set(rooms) {
      currentRooms = rooms
      render()
    },
    focus(id) {
      ev.onRoom?.(id)
    },
    focusHQ() {
      ev.onHQ?.()
    },
    fitAll() {
      ev.onRoom?.(null)
    },
    destroy() {
      wrap.removeEventListener('click', onClick)
      wrap.removeEventListener('dblclick', onDbl)
      wrap.remove()
    }
  }
}

/* ---------- город ---------- */
interface SmokePuff { mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial; phase: number }
interface AgentRig {
  seatFace: number
  a: TownAgent
  g: THREE.Group
  hands: THREE.Mesh[]
  seat: THREE.Vector3
  out: THREE.Vector3
  pos: THREE.Vector3
  face: number
  t: number
  screen?: THREE.MeshStandardMaterial
  smoke?: SmokePuff[]
}
interface WinSlot {
  agentId: string
  mat: THREE.MeshStandardMaterial
}
interface HouseRig {
  r: TownRoom
  g: THREE.Group
  w: number
  topY: number
  base: THREE.Vector3
  winSlots: WinSlot[]
  shopMat: THREE.MeshStandardMaterial
  lanternMat: THREE.MeshStandardMaterial
  signMat: THREE.MeshStandardMaterial
  signTitle: string
  light?: THREE.PointLight
  agents: Map<string, AgentRig>
  agentNodes: THREE.Object3D[]
  mullions: THREE.Object3D[]
  label: HTMLElement
  heat: number
  doneAt: number
  pick: THREE.Mesh
}

export function createTown(el: HTMLElement, ev: TownEvents = {}): TownInstance {
  const W = () => el.clientWidth || 1200
  const H = () => el.clientHeight || 800

  let renderer: THREE.WebGLRenderer
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
  } catch {
    return createFallbackTown(el, ev)
  }

  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2))
  renderer.setSize(W(), H())
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFSoftShadowMap
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.3
  renderer.domElement.className = 'town-canvas'
  el.append(renderer.domElement)

  const overlay = document.createElement('div')
  overlay.className = 'town-labels'
  el.append(overlay)

  // скрытый список-зеркало для клавиатуры и скринридеров (доступность)
  const srMirror = document.createElement('nav')
  srMirror.className = 'town-sr'
  srMirror.setAttribute('aria-label', 'Мастерские и агенты города')
  el.append(srMirror)

  const scene = new THREE.Scene()
  scene.background = canvasTex(4, 256, (g) => {
    const gr = g.createLinearGradient(0, 0, 0, 256)
    gr.addColorStop(0, P.sky0)
    gr.addColorStop(1, P.sky1)
    g.fillStyle = gr
    g.fillRect(0, 0, 4, 256)
  })
  scene.fog = new THREE.FogExp2(P.fog, 0.0062)

  // камера: узкий угол — как фотография макета с длиннофокусным объективом
  const camera = new THREE.PerspectiveCamera(20, W() / H(), 1, 600)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.07
  controls.minPolarAngle = 0.62
  controls.maxPolarAngle = 1.12
  controls.minAzimuthAngle = -0.95
  controls.maxAzimuthAngle = 0.75
  controls.minDistance = 22
  controls.maxDistance = 150
  controls.screenSpacePanning = false

  // свет: холодная луна, мягкий небосвод, тёплое — только от мастерских и фонарей
  scene.add(new THREE.HemisphereLight('#5a6688', '#14151a', 1.15))
  const moon = new THREE.DirectionalLight('#b4c2ff', 1.5)
  moon.position.set(-30, 45, 22)
  moon.castShadow = true
  moon.shadow.mapSize.set(2048, 2048)
  moon.shadow.bias = -0.0004
  moon.shadow.normalBias = 0.02
  scene.add(moon, moon.target)

  // постобработка
  const composer = new EffectComposer(renderer)
  composer.addPass(new RenderPass(scene, camera))
  const bloom = new UnrealBloomPass(new THREE.Vector2(W(), H()), 0.55, 0.6, 0.82)
  composer.addPass(bloom)
  const tilt = new ShaderPass(TiltShift)
  composer.addPass(tilt)
  composer.addPass(new OutputPass())

  // общие материалы
  const mat = {
    street: new THREE.MeshStandardMaterial({ map: cobbles(), roughness: 0.95 }),
    walk: new THREE.MeshStandardMaterial({ color: P.walk, roughness: 0.9 }),
    curb: new THREE.MeshStandardMaterial({ color: P.curb, roughness: 0.8 }),
    plinth: new THREE.MeshStandardMaterial({ color: P.plinth, roughness: 0.85 }),
    roof: new THREE.MeshStandardMaterial({ map: shingles(), roughness: 0.8 }),
    roofEdge: new THREE.MeshStandardMaterial({ color: P.roofEdge, roughness: 0.7 }),
    frame: new THREE.MeshStandardMaterial({ color: P.frame, roughness: 0.5, metalness: 0.3 }),
    wood: new THREE.MeshStandardMaterial({ color: P.wood, roughness: 0.7 }),
    woodDark: new THREE.MeshStandardMaterial({ color: P.woodDark, roughness: 0.7 }),
    floor: new THREE.MeshStandardMaterial({ color: P.floor, roughness: 0.8 }),
    stone: new THREE.MeshStandardMaterial({ color: P.stone, roughness: 0.9 }),
    leaf: new THREE.MeshStandardMaterial({ color: P.leaf, roughness: 0.9, flatShading: true }),
    leaf2: new THREE.MeshStandardMaterial({ color: P.leaf2, roughness: 0.9, flatShading: true }),
    trunk: new THREE.MeshStandardMaterial({ color: P.trunk, roughness: 0.9 }),
    glass: new THREE.MeshPhysicalMaterial({ color: '#9fb4c8', roughness: 0.08, transparent: true, opacity: 0.16, metalness: 0.1 }),
    lamp: new THREE.MeshStandardMaterial({ color: '#2a2622', emissive: P.amber, emissiveIntensity: 1.4 }),
    brass: new THREE.MeshStandardMaterial({ color: '#b9934c', metalness: 0.85, roughness: 0.32 }),
    monitor: new THREE.MeshStandardMaterial({ color: '#15171b', roughness: 0.4 }),
    flatWater: new THREE.MeshStandardMaterial({ color: P.water, roughness: 0.2, metalness: 0.35 })
  }
  const plasters = P.plaster.map((c) => new THREE.MeshStandardMaterial({ map: plasterTex(c), roughness: 0.92 }))
  const disposables: { dispose(): void }[] = []

  const world = new THREE.Group()
  scene.add(world)
  const houses = new Map<string, HouseRig>()
  const pickables: THREE.Object3D[] = []
  let layoutKey = ''
  let waterMesh: THREE.Object3D | null = null
  let waterLen = 12
  let waterCenterX = 0
  let waterReflective = false
  let disableReflector = false

  function disposeObj(root: THREE.Object3D) {
    root.traverse((o) => {
      const m = o as THREE.Mesh
      if (m.geometry && !(m.geometry as any)._shared) m.geometry.dispose()
    })
  }

  /* --- постройка одной современной мастерской (растёт в ширину и вверх от числа агентов) --- */
  function buildHouse(r: TownRoom, x: number, z: number, y0: number, w: number, k: number): HouseRig {
    const g = new THREE.Group()
    g.position.set(x, y0, z)
    const D = 4.2
    const H1 = 3.0
    const floorH = 1.85
    const agCount = r.agents.length
    const upperFloors = Math.max(1, Math.min(4, agCount - 1))
    const upperH = upperFloors * floorH
    const topY = H1 + upperH
    const wall = plasters[k % plasters.length]
    const trim = mat.frame

    // первый этаж: открытая панорамная студия
    const fl = new THREE.Mesh(new THREE.BoxGeometry(w, 0.18, D), mat.floor)
    fl.position.y = 0.09
    fl.receiveShadow = true
    g.add(fl)
    const back = new THREE.Mesh(new THREE.BoxGeometry(w, H1, 0.22), wall)
    back.position.set(0, H1 / 2, -D / 2 + 0.11)
    const sideL = new THREE.Mesh(new THREE.BoxGeometry(0.24, H1, D), wall)
    sideL.position.set(-w / 2 + 0.12, H1 / 2, 0)
    const sideR = sideL.clone()
    sideR.position.x = w / 2 - 0.12
    g.add(back, sideL, sideR)

    // консольный козырёк над витриной с деревянной подшивкой
    const canopy = new THREE.Mesh(new THREE.BoxGeometry(w + 0.26, 0.16, D + 0.65), mat.roofEdge)
    canopy.position.set(0, H1 + 0.04, 0.24)
    const soffit = new THREE.Mesh(new THREE.BoxGeometry(w + 0.06, 0.04, 0.56), mat.wood)
    soffit.position.set(0, H1 - 0.05, D / 2 + 0.24)
    g.add(canopy, soffit)

    // верхние этажи: современная архитектура с межэтажными поясами, панорамными окнами и террасой наверху
    // окна привязаны 1-к-1 к агентам: сколько агентов — столько окон, каждое с мягким оттенком цвета агента
    const winSlots: WinSlot[] = []
    let agCursor = 0
    for (let f = 0; f < upperFloors; f++) {
      const isPenthouse = upperFloors >= 3 && f === upperFloors - 1
      const fw = isPenthouse ? w * 0.78 : w + 0.06
      const fd = isPenthouse ? D * 0.8 : D + 0.06
      const fz = isPenthouse ? -0.35 : 0
      const fx = isPenthouse ? -w * 0.06 : 0
      const fy = H1 + f * floorH

      const box = new THREE.Mesh(new THREE.BoxGeometry(fw, floorH, fd), wall)
      box.position.set(fx, fy + floorH / 2, fz)
      g.add(box)

      // межэтажное перекрытие / парапет
      const slab = new THREE.Mesh(new THREE.BoxGeometry(fw + 0.22, 0.12, fd + 0.24), mat.roofEdge)
      slab.position.set(fx, fy + floorH + 0.02, fz + 0.04)
      g.add(slab)

      // терраса перед верхним отступным этажом
      if (isPenthouse) {
        const rail = new THREE.Mesh(new THREE.BoxGeometry(w - 0.1, 0.34, 0.05), mat.glass)
        rail.position.set(0, fy + 0.22, D / 2 + 0.02)
        const railTop = new THREE.Mesh(new THREE.BoxGeometry(w - 0.06, 0.04, 0.07), trim)
        railTop.position.set(0, fy + 0.4, D / 2 + 0.02)
        const planter = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.28, 0.34), mat.stone)
        planter.position.set(w / 2 - 0.85, fy + 0.18, D / 2 - 0.28)
        const bush = new THREE.Mesh(new RoundedBoxGeometry(0.95, 0.28, 0.26, 2, 0.1), mat.leaf2)
        bush.position.set(w / 2 - 0.85, fy + 0.4, D / 2 - 0.28)
        g.add(rail, railTop, planter, bush)
      }

      // вертикальные деревянные ламели на боковом акценте фасада
      if (!isPenthouse && w >= 5.2) {
        const slatSide = k % 2 === 0 ? 1 : -1
        for (let si = 0; si < 3; si++) {
          const slat = new THREE.Mesh(new THREE.BoxGeometry(0.06, floorH - 0.14, 0.12), mat.wood)
          slat.position.set(slatSide * (fw / 2 - 0.22 - si * 0.16), fy + floorH / 2, fd / 2 + 0.06)
          g.add(slat)
        }
      }

      // распределяем окна агентов по этажам: ровно столько окон, сколько агентов в команде
      const remAgents = Math.max(0, agCount - agCursor)
      const remFloors = upperFloors - f
      const panes = remAgents > 0 ? Math.max(1, Math.ceil(remAgents / remFloors)) : 0
      const marginX = !isPenthouse && w >= 5.2 ? 0.55 : 0.36
      const spanW = fw - marginX * 2
      const winW = panes ? Math.min(2.2, Math.max(0.75, spanW / panes - 0.18)) : 0
      for (let i = 0; i < panes && agCursor < agCount; i++) {
        const ag = r.agents[agCursor++]
        // тёплый янтарь, мягко подкрашенный цветом программы агента
        const tint = new THREE.Color(P.amber).lerp(new THREE.Color(MASCOT[ag.h]), 0.34)
        const darkTint = new THREE.Color('#14161b').lerp(new THREE.Color(MASCOT[ag.h]), 0.14)
        const wm = new THREE.MeshStandardMaterial({ color: darkTint, emissive: tint, emissiveIntensity: 0, roughness: 0.25 })
        winSlots.push({ agentId: ag.id, mat: wm })
        const wx = fx - spanW / 2 + (spanW / panes) * (i + 0.5)
        const wz = fz + fd / 2
        const frame = new THREE.Mesh(new THREE.BoxGeometry(winW + 0.1, floorH - 0.34, 0.08), trim)
        frame.position.set(wx, fy + floorH * 0.52, wz + 0.04)
        const pane = new THREE.Mesh(new THREE.PlaneGeometry(winW, floorH - 0.46), wm)
        pane.position.set(wx, fy + floorH * 0.52, wz + 0.085)
        g.add(frame, pane)
      }
    }

    // плоская архитектурная кровля с парапетом и световым фонарём
    const roofW = upperFloors >= 3 ? w * 0.78 : w + 0.06
    const roofD = upperFloors >= 3 ? D * 0.8 : D + 0.06
    const roofX = upperFloors >= 3 ? -w * 0.06 : 0
    const roofZ = upperFloors >= 3 ? -0.35 : 0
    const parapet = new THREE.Mesh(new THREE.BoxGeometry(roofW + 0.14, 0.24, roofD + 0.14), mat.roof)
    parapet.position.set(roofX, topY + 0.14, roofZ)
    const skylight = new THREE.Mesh(new THREE.BoxGeometry(Math.min(roofW * 0.42, 2.1), 0.22, 1.0), mat.roofEdge)
    skylight.position.set(roofX + roofW * 0.14, topY + 0.34, roofZ - 0.3)
    g.add(parapet, skylight)

    // витрина первого этажа: перекладина и стекло
    const transom = new THREE.Mesh(new THREE.BoxGeometry(w, 0.1, 0.1), trim)
    transom.position.set(0, H1 - 0.14, D / 2 - 0.05)
    g.add(transom)
    const glass = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.3, H1 - 0.26), mat.glass)
    glass.position.set(0, H1 / 2, D / 2 - 0.06)
    g.add(glass)
    // вывеска мастерской на фризе козырька
    const st = signTex(r.title, r.color)
    disposables.push(st)
    const signMat = new THREE.MeshStandardMaterial({ map: st, roughness: 0.45 })
    const sign = new THREE.Mesh(new THREE.BoxGeometry(Math.min(w - 0.5, 3.6), 0.48, 0.08), [trim, trim, trim, trim, signMat, trim])
    sign.position.set(0, H1 + 0.18, D / 2 + 0.58)
    g.add(sign)
    // минималистичный латунный светильник у входа (загорается, когда phase === 'done')
    const lanternMat = new THREE.MeshStandardMaterial({ color: '#3b3327', emissive: P.amber, emissiveIntensity: r.phase === 'done' ? 1.5 : 0.04, roughness: 0.3 })
    const sconce = new THREE.Group()
    const sBack = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.34, 0.06), mat.brass)
    const sLens = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.22, 0.08), lanternMat)
    sLens.position.z = 0.05
    sconce.add(sBack, sLens)
    sconce.position.set(w / 2 - 0.48, H1 - 0.42, D / 2 + 0.06)
    g.add(sconce)
    // внутренний тёплый свет витрины
    const shopMat = new THREE.MeshStandardMaterial({ color: '#d8c7aa', emissive: P.amber, emissiveIntensity: 0, roughness: 0.9 })
    const backLit = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.5, H1 - 0.4), shopMat)
    backLit.position.set(0, H1 / 2, -D / 2 + 0.23)
    g.add(backLit)
    // минималистичная скамейка у витрины
    const bench = new THREE.Group()
    const seatB = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.08, 0.44), mat.wood)
    seatB.position.y = 0.42
    bench.add(seatB)
    for (const bx of [-0.76, 0.76]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.42, 0.38), trim)
      leg.position.set(bx, 0.21, 0)
      bench.add(leg)
    }
    bench.position.set(-w / 2 + 1.3, 0.16, D / 2 + 0.95)
    g.add(bench)
    // порог
    const step = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.1, 0.52), mat.stone)
    step.position.set(w / 2 - 0.9, 0.05, D / 2 + 0.25)
    g.add(step)
    g.traverse((o) => ((o as THREE.Mesh).isMesh && ((o.castShadow = true), (o.receiveShadow = true))))
    glass.castShadow = false
    // невидимый объём для наведения и клика по дому
    const pick = new THREE.Mesh(new THREE.BoxGeometry(w, topY + 0.5, D), new THREE.MeshBasicMaterial({ visible: false }))
    pick.position.y = (topY + 0.5) / 2
    pick.userData = { room: r.id }
    g.add(pick)
    pickables.push(pick)
    world.add(g)

    const label = document.createElement('button')
    label.className = 'town-plate'
    label.type = 'button'
    label.addEventListener('click', () => select(r.id, true))
    label.addEventListener('dblclick', () => ev.onOpenRoom?.(r.id))
    overlay.append(label)
    const rig: HouseRig = {
      r, g, w, topY, base: new THREE.Vector3(x, y0, z),
      winSlots, shopMat, lanternMat, signMat, signTitle: r.title,
      agents: new Map(), agentNodes: [], mullions: [],
      label, heat: -1, doneAt: r.phase === 'done' ? -10 : -1, pick
    }
    placeAgents(rig)
    return rig
  }

  /* --- столы, маскоты и стойки витрины: ни один маскот не прячется за стенами или стойками --- */
  const K = 1.55
  function placeAgents(h: HouseRig) {
    for (const node of h.agentNodes) {
      h.g.remove(node)
      disposeObj(node)
    }
    h.agentNodes.length = 0
    for (const m of h.mullions) {
      h.g.remove(m)
      disposeObj(m)
    }
    h.mullions.length = 0
    for (let i = pickables.length - 1; i >= 0; i--) {
      if (pickables[i].userData?.room === h.r.id && pickables[i].userData?.agent) pickables.splice(i, 1)
    }
    h.agents.clear()

    const D = 4.2
    const H1 = 3.0
    const leadAgent = h.r.agents.find((a) => a.lead)
    // свои агенты — слева, агенты друга в общем чате — в правой части мастерской
    const front = h.r.agents
      .filter((a) => !a.lead)
      .sort((a, b) => Number(!!a.isFriend) - Number(!!b.isFriend))
    const list = leadAgent ? [leadAgent, ...front] : front
    const cols = Math.max(1, front.length)
    const margin = 0.95
    const usable = Math.max(0.6, h.w - margin * 2)
    const frontXs: number[] = []

    list.forEach((a, i) => {
      const lead = !!a.lead
      const j = lead ? 0 : i - (leadAgent ? 1 : 0)
      let x = lead ? 0 : cols === 1 ? 0 : -h.w / 2 + margin + (usable / (cols - 1)) * j
      // отступ от боковых стен >= 0.95, и маскот сидит со стороны центра, чтобы крайние никогда не уходили за стену
      const side = lead ? 1 : x < -0.15 ? 1 : x > 0.15 ? -1 : j % 2 ? -1 : 1
      const seatOffset = side * 0.48 * K
      // сдвигаем стол чуть к центру, если стол + табурет подходят близко к стене
      const minX = -h.w / 2 + margin
      const maxX = h.w / 2 - margin
      x = Math.max(minX, Math.min(maxX, x))
      const seatX = Math.max(minX, Math.min(maxX, x + seatOffset))
      if (!lead) frontXs.push((x + seatX) / 2)
      const z = lead ? -0.35 : 1.32

      const desk = new THREE.Group()
      const top = new THREE.Mesh(new THREE.BoxGeometry(0.88, 0.06, 0.54), mat.wood)
      top.position.y = 0.6
      desk.add(top)
      for (const [lx, lz] of [[-0.38, -0.21], [0.38, -0.21], [-0.38, 0.21], [0.38, 0.21]]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.6, 0.05), mat.woodDark)
        leg.position.set(lx, 0.3, lz)
        desk.add(leg)
      }
      const mon = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.3, 0.04), mat.monitor)
      mon.position.set(0, 0.84, -0.17)
      const screen = new THREE.MeshStandardMaterial({ color: '#0d1a1c', emissive: P.screen, emissiveIntensity: 0 })
      const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.24), screen)
      scr.position.set(0, 0.84, -0.148)
      const stand = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.16, 0.05), mat.monitor)
      stand.position.set(0, 0.68, -0.17)
      desk.add(mon, scr, stand)
      desk.position.set(x, 0.18, z)
      desk.scale.setScalar(K)
      desk.rotation.y = (side * Math.PI) / 2
      desk.traverse((o) => ((o as THREE.Mesh).isMesh && ((o.castShadow = true), (o.receiveShadow = true))))
      h.g.add(desk)
      h.agentNodes.push(desk)

      // агенты друга в твоей мастерской — маленькая латунная табличка с ником над столом
      if (a.isFriend && a.owner) {
        const bTex = brassPlateTex(a.owner)
        disposables.push(bTex)
        const bMat = new THREE.MeshStandardMaterial({ map: bTex, metalness: 0.72, roughness: 0.34 })
        const plaque = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.21, 0.04), [mat.brass, mat.brass, mat.brass, mat.brass, bMat, mat.brass])
        plaque.position.set(x, 2.08, z - 0.18)
        h.g.add(plaque)
        h.agentNodes.push(plaque)
      }

      const { g, hands } = makeMascot(a.h, a)
      g.scale.multiplyScalar(K)
      const seat = new THREE.Vector3(seatX, 0.18 + 0.34 * K, z)
      // табурет под маскотом
      const stool = new THREE.Mesh(new THREE.CylinderGeometry(0.17 * K, 0.14 * K, 0.34 * K, 18), mat.woodDark)
      stool.position.set(seatX, 0.18 + 0.17 * K, z)
      stool.castShadow = stool.receiveShadow = true
      h.g.add(stool)
      h.agentNodes.push(stool)

      // облачко дыма при ошибке (status === 'error'): 3 полупрозрачные серые сферы
      const smoke: SmokePuff[] = []
      const smokeGeo = new THREE.SphereGeometry(0.08, 12, 10)
      for (let si = 0; si < 3; si++) {
        const sm = new THREE.MeshStandardMaterial({ color: '#9aa0ac', roughness: 1, transparent: true, opacity: 0, depthWrite: false })
        const puff = new THREE.Mesh(smokeGeo, sm)
        puff.visible = false
        puff.position.set(0, 0.65, 0)
        g.add(puff)
        smoke.push({ mesh: puff, mat: sm, phase: si / 3 })
      }

      const out = i < 3 ? new THREE.Vector3(-h.w / 2 + 0.75 + i * 0.6, 0.58, D / 2 + 0.95) : new THREE.Vector3(-h.w / 2 + 2.6 + i * 0.55, 0.16, D / 2 + 1.5)
      g.position.copy(seat)
      g.rotation.y = (-side * Math.PI) / 2
      g.userData = { room: h.r.id, agent: a.id }
      g.traverse((o) => (o.userData = { room: h.r.id, agent: a.id }))
      pickables.push(g)
      h.g.add(g)
      h.agentNodes.push(g)
      h.agents.set(a.id, { seatFace: g.rotation.y, a, g, hands, seat, out, pos: seat.clone(), face: g.rotation.y, t: Math.random() * 10, screen, smoke })
    })

    // стойки витрины ставим по краям и строго в промежутках между маскотами — ни одна не перекрывает агента
    const mullionXs: number[] = [-h.w / 2 + 0.2, h.w / 2 - 0.2]
    const sortedX = [...frontXs].sort((a, b) => a - b)
    for (let i = 0; i < sortedX.length - 1; i++) {
      const mid = (sortedX[i] + sortedX[i + 1]) / 2
      if (sortedX.every((ax) => Math.abs(mid - ax) > 0.55) && Math.abs(mid) < h.w / 2 - 0.55) {
        mullionXs.push(mid)
      }
    }
    for (const mx of mullionXs) {
      const p = new THREE.Mesh(new THREE.BoxGeometry(0.08, H1 - 0.2, 0.08), mat.frame)
      p.position.set(mx, H1 / 2, D / 2 - 0.05)
      p.castShadow = p.receiveShadow = true
      h.g.add(p)
      h.mullions.push(p)
    }
  }

  /* --- канал-зеркало или простая тёмная вода --- */
  function mountWater(len: number, useReflector: boolean, centerX = waterCenterX) {
    if (waterMesh) {
      world.remove(waterMesh)
      if (waterReflective) (waterMesh as unknown as { dispose?: () => void }).dispose?.()
      else disposeObj(waterMesh)
      waterMesh = null
    }
    waterLen = len
    waterCenterX = centerX
    const geo = new THREE.PlaneGeometry(len, 3.2)
    if (useReflector && !disableReflector) {
      const refl = new Reflector(geo, {
        color: new THREE.Color(P.water),
        textureWidth: Math.round(W() * 0.6),
        textureHeight: Math.round(H() * 0.6),
        clipBias: 0.003
      })
      refl.rotation.x = -Math.PI / 2
      refl.position.set(centerX, 0.04, 11.4)
      world.add(refl)
      waterMesh = refl
      waterReflective = true
    } else {
      const flat = new THREE.Mesh(geo, mat.flatWater)
      flat.rotation.x = -Math.PI / 2
      flat.position.set(centerX, 0.04, 11.4)
      flat.receiveShadow = true
      world.add(flat)
      waterMesh = flat
      waterReflective = false
    }
  }

  /* --- Главный офис (штаб артели): современное 4-этажное здание со стеклянным павильоном на крыше --- */
  let hqGroup: THREE.Group | null = null
  let hqLabel: HTMLButtonElement | null = null
  const HQ_TOP = 9.4
  function buildHQ() {
    if (hqLabel) hqLabel.remove()
    const g = new THREE.Group()
    const w = 5.8
    const D = 4.6
    const H1 = 3.2
    const floorH = 1.85
    const floors = 3
    g.position.set(-5.8, 0, 0.4)
    const wall = new THREE.MeshStandardMaterial({ map: plasterTex('#838891'), roughness: 0.88 })
    const hqWinMat = new THREE.MeshStandardMaterial({ color: '#18181c', emissive: P.amber, emissiveIntensity: 1.0, roughness: 0.25 })

    // подиум и первый этаж с панорамным вестибюлем
    const base = new THREE.Mesh(new THREE.BoxGeometry(w + 0.35, 0.24, D + 0.35), mat.stone)
    base.position.y = 0.12
    const lobby = new THREE.Mesh(new THREE.BoxGeometry(w, H1, D), wall)
    lobby.position.y = H1 / 2
    const canopy = new THREE.Mesh(new THREE.BoxGeometry(w + 0.5, 0.18, D + 0.9), mat.roofEdge)
    canopy.position.set(0, H1 + 0.06, 0.35)
    g.add(base, lobby, canopy)

    // верхние 3 этажа с горизонтальными поясами и ленточными окнами
    for (let f = 0; f < floors; f++) {
      const fy = H1 + f * floorH
      const b = new THREE.Mesh(new THREE.BoxGeometry(w + 0.08, floorH, D + 0.08), wall)
      b.position.y = fy + floorH / 2
      const slab = new THREE.Mesh(new THREE.BoxGeometry(w + 0.32, 0.13, D + 0.32), mat.roofEdge)
      slab.position.set(0, fy + floorH + 0.02, 0.06)
      g.add(b, slab)
      for (const wx of [-1.95, -0.65, 0.65, 1.95]) {
        const fr = new THREE.Mesh(new THREE.BoxGeometry(1.12, floorH - 0.36, 0.08), mat.frame)
        fr.position.set(wx, fy + floorH * 0.52, D / 2 + 0.08)
        const pn = new THREE.Mesh(new THREE.PlaneGeometry(1.0, floorH - 0.48), hqWinMat)
        pn.position.set(wx, fy + floorH * 0.52, D / 2 + 0.125)
        g.add(fr, pn)
      }
    }

    // павильон на плоской крыше с тёплым светом и латунным карнизом
    const roofY = H1 + floors * floorH
    const pav = new THREE.Mesh(new THREE.BoxGeometry(w * 0.62, 1.15, D * 0.62), mat.frame)
    pav.position.set(0, roofY + 0.6, -0.2)
    const pavGlass = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.54, 0.8), hqWinMat)
    pavGlass.position.set(0, roofY + 0.6, -0.2 + (D * 0.62) / 2 + 0.02)
    const pavCap = new THREE.Mesh(new THREE.BoxGeometry(w * 0.68, 0.1, D * 0.68), mat.brass)
    pavCap.position.set(0, roofY + 1.22, -0.2)
    g.add(pav, pavGlass, pavCap)

    // витрины и вход первого этажа с латунными колоннами
    for (const wx of [-1.85, 1.85]) {
      const f1 = new THREE.Mesh(new THREE.BoxGeometry(1.25, 1.9, 0.09), mat.frame)
      f1.position.set(wx, 1.45, D / 2 + 0.04)
      const p1 = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 1.75), hqWinMat)
      p1.position.set(wx, 1.45, D / 2 + 0.09)
      g.add(f1, p1)
    }
    const door = new THREE.Mesh(new THREE.BoxGeometry(1.25, 2.35, 0.1), mat.frame)
    door.position.set(0, 1.3, D / 2 + 0.04)
    const doorGlass = new THREE.Mesh(new THREE.PlaneGeometry(1.05, 2.15), hqWinMat)
    doorGlass.position.set(0, 1.3, D / 2 + 0.095)
    for (const px of [-0.88, 0.88]) {
      const col = new THREE.Mesh(new THREE.BoxGeometry(0.11, H1 - 0.1, 0.11), mat.brass)
      col.position.set(px, H1 / 2, D / 2 + 0.68)
      g.add(col)
    }
    g.add(door, doorGlass)

    // вывеска «Главный офис» на козырьке
    const hqSignT = signTex('Главный офис', '#23262c')
    disposables.push(hqSignT)
    const hqSign = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.52, 0.08), [mat.brass, mat.brass, mat.brass, mat.brass, new THREE.MeshStandardMaterial({ map: hqSignT, roughness: 0.4 }), mat.brass])
    hqSign.position.set(0, H1 + 0.24, D / 2 + 0.8)
    g.add(hqSign)
    g.traverse((o) => ((o as THREE.Mesh).isMesh && ((o.castShadow = true), (o.receiveShadow = true))))
    const pick = new THREE.Mesh(new THREE.BoxGeometry(w, HQ_TOP + 0.8, D), new THREE.MeshBasicMaterial({ visible: false }))
    pick.position.y = (HQ_TOP + 0.8) / 2
    pick.userData = { hq: true }
    g.add(pick)
    pickables.push(pick)
    world.add(g)
    hqGroup = g

    hqLabel = document.createElement('button')
    hqLabel.className = 'town-plate town-plate-hq'
    hqLabel.type = 'button'
    hqLabel.innerHTML = `<span class="town-plate-t">Главный офис</span>`
    hqLabel.addEventListener('click', () => {
      flyTo(g.position.clone().add(new THREE.Vector3(0, 3.0, 1.6)), 26, false)
      ev.onHQ?.()
    })
    overlay.append(hqLabel)
  }

  /* --- улица, канал, мост, фонари, деревья, подиум макета --- */
  const lampLights: THREE.PointLight[] = []
  function buildStreet(span: number, friendX: number | null, houseCount: number) {
    const startX = -10.5
    const len = span - startX + 8
    const centerX = startX + len / 2
    const plinth = new THREE.Mesh(new RoundedBoxGeometry(len + 8, 2.4, 30, 4, 0.6), mat.plinth)
    plinth.position.set(centerX, -1.2, -1)
    plinth.receiveShadow = true
    world.add(plinth)
    // латунная табличка на торце макета — деталь мира «модель на столе»
    const plate = new THREE.Mesh(new THREE.BoxGeometry(5, 0.7, 0.06), new THREE.MeshStandardMaterial({ color: '#8f7446', metalness: 0.85, roughness: 0.35 }))
    plate.position.set(centerX, -1.2, 14.05)
    world.add(plate)
    // мостовая и тротуары
    const st = new THREE.Mesh(new THREE.PlaneGeometry(len, 5), mat.street)
    st.rotation.x = -Math.PI / 2
    st.position.set(centerX, 0.01, 6.2)
    st.receiveShadow = true
    world.add(st)
    for (const zz of [3.25, 9.15]) {
      const walk = new THREE.Mesh(new THREE.BoxGeometry(len, 0.16, 0.9), mat.walk)
      walk.position.set(centerX, 0.08, zz)
      walk.receiveShadow = true
      const curb = new THREE.Mesh(new THREE.BoxGeometry(len, 0.18, 0.08), mat.curb)
      curb.position.set(centerX, 0.09, zz + (zz < 6 ? 0.45 : -0.45))
      world.add(walk, curb)
    }
    // задний уступ: второй ряд мастерских стоит выше
    const terrace = new THREE.Mesh(new THREE.BoxGeometry(len, 2.2, 9), mat.stone)
    terrace.position.set(centerX, 1.1, -9.6)
    terrace.receiveShadow = true
    world.add(terrace)
    for (let hx = startX + 1.5; hx < startX + len - 2; hx += 3.2) {
      const hedge = new THREE.Mesh(new RoundedBoxGeometry(2.6, 0.7, 0.7, 2, 0.25), mat.leaf)
      hedge.position.set(hx, 2.55, -13.6)
      hedge.castShadow = true
      world.add(hedge)
    }
    for (let tx = startX + 3; tx < startX + len - 2; tx += 7.5) {
      for (const [cx, cy, cz, cr] of [[0, 3.7, 0, 0.8], [0.4, 3.3, 0.2, 0.55]]) {
        const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(cr, 1), mat.leaf2)
        crown.position.set(tx + 2 + cx, cy, -12.6 + cz)
        crown.castShadow = true
        world.add(crown)
      }
    }
    // канал перед макетом: Reflector при <= 12 мастерских и быстром кадре, иначе спокойная тёмная вода
    mountWater(len, houseCount <= 12 && !disableReflector, centerX)
    for (const zz of [9.75, 13.05]) {
      const wallW = new THREE.Mesh(new THREE.BoxGeometry(len, 0.6, 0.3), mat.stone)
      wallW.position.set(centerX, 0.3, zz)
      wallW.receiveShadow = true
      world.add(wallW)
    }
    // мост в район друга (если он есть) — арка через канал
    if (friendX !== null) {
      const arch = new THREE.Mesh(new THREE.TorusGeometry(1.5, 0.2, 10, 32, Math.PI), mat.stone)
      arch.position.set(friendX, 0.04, 11.4)
      arch.rotation.y = Math.PI / 2
      const deck = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.18, 4.2), mat.walk)
      deck.position.set(friendX, 1.62, 11.4)
      world.add(arch, deck)
    }
    // фонари вдоль улицы: тёплые лужицы света на брусчатке
    for (let lx = startX + 2; lx < startX + len - 2; lx += 9) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.07, 2.6, 10), mat.frame)
      post.position.set(lx, 1.3, 9.0)
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.34, 0.26), mat.lamp)
      head.position.set(lx, 2.7, 9.0)
      const cap = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.18, 4), mat.frame)
      cap.position.set(lx, 2.95, 9.0)
      cap.rotation.y = Math.PI / 4
      post.castShadow = true
      world.add(post, head, cap)
      if (lampLights.length < 6) {
        const l = new THREE.PointLight(P.amber, 7, 8, 2)
        l.position.set(lx, 2.5, 9.0)
        world.add(l)
        lampLights.push(l)
      }
    }
    // деревья: низкополигональные кроны
    for (let tx = startX + 4; tx < startX + len - 4; tx += 11) {
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.12, 1.1, 8), mat.trunk)
      trunk.position.set(tx + 4.5, 0.55, 9.1)
      trunk.castShadow = true
      world.add(trunk)
      for (const [cx, cy, cz, cr] of [[0, 1.55, 0, 0.62], [0.32, 1.25, 0.15, 0.45], [-0.3, 1.3, -0.1, 0.42]]) {
        const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(cr, 1), cr > 0.5 ? mat.leaf : mat.leaf2)
        crown.position.set(tx + 4.5 + cx, cy, 9.1 + cz)
        crown.castShadow = true
        world.add(crown)
      }
    }
  }

  /* --- скрытый HTML-список для клавиатуры и скринридеров --- */
  function syncMirror() {
    srMirror.innerHTML = [...houses.values()]
      .map((h) => {
        const r = h.r
        const ags = r.agents
          .map(
            (a) => `<li><button type="button" data-sr-room="${esc(r.id)}" data-sr-agent="${esc(a.id)}" aria-label="${esc(a.name)} (${esc(a.model)}): ${esc(a.doing || 'свободен')}">${esc(a.name)}</button></li>`
          )
          .join('')
        return `<div class="town-sr-room"><button type="button" data-sr-room="${esc(r.id)}" aria-label="Мастерская ${esc(r.title)}">${esc(r.title)}</button><ul>${ags}</ul></div>`
      })
      .join('')
  }
  const onMirrorClick = (e: MouseEvent) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('button[data-sr-room]')
    if (!b) return
    const rid = b.dataset.srRoom!
    const aid = b.dataset.srAgent
    if (aid) {
      select(rid, false)
      ev.onAgent?.(rid, aid)
    } else {
      select(rid, true)
    }
  }
  srMirror.addEventListener('click', onMirrorClick)

  /* --- раскладка: свежие чаты ближе к началу улицы, второй ряд выше, район друга за мостом --- */
  function layout(rooms: TownRoom[]) {
    for (const h of houses.values()) (world.remove(h.g), h.label.remove())
    houses.clear()
    pickables.length = 0
    if (waterMesh && waterReflective) (waterMesh as unknown as { dispose?: () => void }).dispose?.()
    waterMesh = null
    waterReflective = false
    while (world.children.length) world.remove(world.children[0])
    lampLights.length = 0
    const mine = rooms.filter((r) => !r.host).sort((a, b) => b.updated - a.updated)
    const friends = rooms.filter((r) => r.host).sort((a, b) => b.updated - a.updated)
    let fx = 0
    let bx = 3.2
    const width = (r: TownRoom) => {
      const frontCount = Math.max(1, r.agents.filter((a) => !a.lead).length)
      return Math.max(4.6, Math.min(9.0, 2.4 + frontCount * 1.65))
    }
    mine.forEach((r, i) => {
      const w = width(r)
      if (i % 2 === 0) (houses.set(r.id, buildHouse(r, fx + w / 2, 0.6, 0, w, i)), (fx += w + 1.6))
      else (houses.set(r.id, buildHouse(r, bx + w / 2, -8.6, 2.2, w, i)), (bx += w + 1.6))
    })
    let span = Math.max(fx, bx)
    let friendX: number | null = null
    if (friends.length) {
      friendX = span + 1.2
      span += 4
      friends.forEach((r, i) => {
        const w = width(r)
        houses.set(r.id, buildHouse(r, span + w / 2, 0.6, 0, w, i + 3))
        span += w + 1.6
      })
    }
    buildHQ()
    buildStreet(span, friendX, rooms.length)
    moon.target.position.set(span / 2 - 2, 0, 0)
    moon.shadow.camera.left = -span / 2 - 16
    moon.shadow.camera.right = span / 2 + 12
    moon.shadow.camera.top = 22
    moon.shadow.camera.bottom = -22
    moon.shadow.camera.updateProjectionMatrix()
    // тёплый свет внутри — только у самых активных мастерских (не больше шести источников)
    const busy = [...houses.values()].filter((h) => h.r.agents.some((a) => a.status === 'work' || a.status === 'wait')).slice(0, 6)
    for (const h of busy) {
      const l = new THREE.PointLight(P.amber, 0, 9, 2)
      l.position.set(0, 2.4, 1.4)
      h.g.add(l)
      h.light = l
    }
    if (selected && !houses.has(selected)) {
      selected = null
      ev.onRoom?.(null)
    }
    syncMirror()
    fitAll(false)
  }

  /* --- состояние из данных: тепло окон, позы агентов --- */
  function apply(r: TownRoom) {
    const h = houses.get(r.id)
    if (!h) return
    const prev = h.r
    if (r.phase === 'done' && prev.phase !== 'done') h.doneAt = clock.elapsedTime
    else if (r.phase !== 'done') h.doneAt = -1
    h.r = r
    const sameAgents = prev.agents.map((a) => `${a.id}:${a.isFriend ? 1 : 0}:${a.owner || ''}`).join() === r.agents.map((a) => `${a.id}:${a.isFriend ? 1 : 0}:${a.owner || ''}`).join()
    if (!sameAgents) placeAgents(h)
    for (const a of r.agents) {
      const ar = h.agents.get(a.id)
      if (ar) ar.a = a
    }
    if (r.title !== h.signTitle) {
      h.signMat.map?.dispose()
      const nextSign = signTex(r.title, r.color)
      disposables.push(nextSign)
      h.signMat.map = nextSign
      h.signMat.needsUpdate = true
      h.signTitle = r.title
    }
    const working = r.agents.filter((a) => a.status === 'work').length
    const waiting = r.agents.filter((a) => a.status === 'wait').length
    const state = r.paused ? 'на паузе' : waiting ? 'ждёт тебя' : r.phase === 'discuss' ? 'совещание' : working ? `работают ${working}` : r.phase === 'done' ? 'готово' : 'свободны'
    const plan = r.plan && r.plan.total ? `<span class="town-plate-m">план ${r.plan.done} из ${r.plan.total}</span>` : ''
    h.label.innerHTML = `<span class="town-plate-t">${esc(r.title)}</span><span class="town-plate-s ${waiting ? 'wait' : working ? 'work' : ''}">${state}</span>${plan}`
    syncMirror()
    markActive()
  }

  /* --- камера: плавные перелёты к дому и ко всему городу --- */
  let lastCamActivity = performance.now()
  const markActive = () => {
    lastCamActivity = performance.now()
  }
  const camGoal = { pos: new THREE.Vector3(), target: new THREE.Vector3(), active: false }
  function flyTo(target: THREE.Vector3, dist: number, instant: boolean) {
    const dir = new THREE.Vector3(0.38, 0.8, 1).normalize()
    camGoal.target.copy(target)
    camGoal.pos.copy(target).addScaledVector(dir, dist)
    camGoal.active = !instant && !reduced()
    if (!camGoal.active) (camera.position.copy(camGoal.pos), controls.target.copy(target), controls.update())
    markActive()
  }
  function fitAll(animate = true) {
    const box = new THREE.Box3()
    if (hqGroup) box.expandByObject(hqGroup)
    for (const h of houses.values()) box.expandByObject(h.g)
    if (box.isEmpty()) box.set(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(5, 3, 5))
    const c = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3())
    const dist = Math.max(size.x / (2 * Math.tan((camera.fov * Math.PI) / 360) * camera.aspect), size.z * 1.6) * 1.05 + 14
    flyTo(c.setY(1.2), Math.min(140, dist), !animate)
    tilt.uniforms.focus.value = 0.5
  }

  /* --- выбор и наведение --- */
  let selected: string | null = null
  let hoverAgent: AgentRig | null = null
  let hoverHouse: HouseRig | null = null
  const tip = document.createElement('div')
  tip.className = 'town-tip'
  overlay.append(tip)
  function select(roomId: string | null, fly: boolean) {
    selected = roomId
    for (const h of houses.values()) h.label.classList.toggle('on', h.r.id === roomId)
    ev.onRoom?.(roomId)
    const h = roomId ? houses.get(roomId) : null
    if (h && fly) flyTo(h.g.position.clone().add(new THREE.Vector3(0, 1.6, 1.6)), 15 + h.w * 1.6, false)
    markActive()
  }
  const ray = new THREE.Raycaster()
  const ptr = new THREE.Vector2()
  function hit(e: PointerEvent | MouseEvent) {
    const b = renderer.domElement.getBoundingClientRect()
    ptr.set(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1)
    ray.setFromCamera(ptr, camera)
    const hits = ray.intersectObjects(pickables, true)
    const agentHit = hits.find((x) => x.object.userData.agent)
    if (agentHit) {
      const h = houses.get(agentHit.object.userData.room)
      return { house: h || null, agent: h?.agents.get(agentHit.object.userData.agent) || null, hq: false }
    }
    if (hits.find((x) => x.object.userData.hq)) return { house: null, agent: null, hq: true }
    const houseHit = hits.find((x) => x.object.userData.room)
    return { house: houseHit ? houses.get(houseHit.object.userData.room) || null : null, agent: null, hq: false }
  }
  let downAt = { x: 0, y: 0 }
  const onMove = (e: PointerEvent) => {
    const r = hit(e)
    hoverAgent = r.agent
    hoverHouse = r.house
    renderer.domElement.style.cursor = r.agent || r.house || r.hq ? 'pointer' : 'grab'
    for (const h of houses.values()) h.label.classList.toggle('hover', h === hoverHouse)
    hqLabel?.classList.toggle('hover', r.hq)
    markActive()
  }
  const onDown = (e: PointerEvent) => {
    downAt = { x: e.clientX, y: e.clientY }
    markActive()
  }
  const onClick = (e: MouseEvent) => {
    if (Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return
    const r = hit(e)
    if (r.hq && hqGroup) {
      select(null, false)
      flyTo(hqGroup.position.clone().add(new THREE.Vector3(0, 2.2, 1.6)), 23, false)
      ev.onHQ?.()
    } else if (r.agent && r.house) {
      select(r.house.r.id, false)
      const p = r.agent.g.getWorldPosition(new THREE.Vector3())
      flyTo(p.add(new THREE.Vector3(0, 0.6, 0)), 13, false)
      ev.onAgent?.(r.house.r.id, r.agent.a.id)
    } else if (r.house) select(r.house.r.id, true)
    else select(null, false)
  }
  const onDbl = (e: MouseEvent) => {
    const r = hit(e)
    if (r.house) ev.onOpenRoom?.(r.house.r.id)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') (select(null, false), fitAll())
  }
  const onCtrlChange = () => markActive()
  const onCtrlStart = () => {
    camGoal.active = false
    markActive()
  }
  renderer.domElement.addEventListener('pointermove', onMove)
  renderer.domElement.addEventListener('pointerdown', onDown)
  renderer.domElement.addEventListener('click', onClick)
  renderer.domElement.addEventListener('dblclick', onDbl)
  addEventListener('keydown', onKey)
  controls.addEventListener('start', onCtrlStart)
  controls.addEventListener('change', onCtrlChange)

  /* --- кадр (с экономией: пауза при скрытом окне, <= 20 к/с в покое, авто-отключение Reflector при >25 мс) --- */
  const clock = new THREE.Clock()
  const v = new THREE.Vector3()
  const tmpGoal = new THREE.Vector3()
  let raf = 0
  let destroyed = false
  let lastRenderAt = 0
  let slowFrames = 0

  function frame() {
    if (destroyed) return
    raf = requestAnimationFrame(frame)
    if (document.hidden) return
    const now = performance.now()
    const dt = Math.min(0.05, clock.getDelta())
    const t = clock.elapsedTime
    const still = reduced()

    // проверяем, есть ли движение; в покое рендерим не чаще ~20 к/с
    let anyMoving = camGoal.active || now - lastCamActivity < 600
    if (!still) {
      for (const h of houses.values()) {
        if (h.r.phase === 'done' && h.doneAt >= 0 && t - h.doneAt < 2.6) anyMoving = true
        for (const ar of h.agents.values()) {
          if (ar.a.status === 'work' || ar.a.status === 'wait' || ar.a.status === 'error') anyMoving = true
        }
      }
    }
    if (!anyMoving && now - lastRenderAt < 50) return
    lastRenderAt = now

    if (camGoal.active) {
      camera.position.x = damp(camera.position.x, camGoal.pos.x, 3, dt)
      camera.position.y = damp(camera.position.y, camGoal.pos.y, 3, dt)
      camera.position.z = damp(camera.position.z, camGoal.pos.z, 3, dt)
      controls.target.x = damp(controls.target.x, camGoal.target.x, 3, dt)
      controls.target.y = damp(controls.target.y, camGoal.target.y, 3, dt)
      controls.target.z = damp(controls.target.z, camGoal.target.z, 3, dt)
      if (camera.position.distanceTo(camGoal.pos) < 0.05) camGoal.active = false
    }
    controls.update()
    v.copy(controls.target).project(camera)
    tilt.uniforms.focus.value = damp(tilt.uniforms.focus.value, v.y * 0.5 + 0.5, 4, dt)

    for (const h of houses.values()) {
      const r = h.r
      const working = r.agents.filter((a) => a.status === 'work').length
      const waiting = r.agents.some((a) => a.status === 'wait')
      const isDone = r.phase === 'done'
      const isDiscuss = r.phase === 'discuss' && !r.paused
      const leadRig = [...h.agents.values()].find((ar) => ar.a.lead)
      const leadReviewing = !!(leadRig && !r.paused && /проверяет/i.test(leadRig.a.doing || ''))
      // кто именно подошёл к старосте на проверку
      let reviewWorkerId = ''
      if (leadReviewing) {
        const workers = [...h.agents.values()].filter((ar) => !ar.a.lead && !ar.a.watch)
        const byName = workers.find((ar) => (leadRig.a.doing || '').toLowerCase().includes(ar.a.name.toLowerCase()))
        const byWork = workers.find((ar) => ar.a.status === 'work')
        reviewWorkerId = (byName || byWork || workers[0])?.a.id || ''
      }

      // тепло мастерской
      const goal = r.paused ? 0.15 : working || isDiscuss ? Math.min(1, 0.55 + working * 0.15) : waiting ? 0.55 : isDone ? 0.12 : 0.08
      h.heat = h.heat < 0 ? goal : damp(h.heat, goal, 1.6, dt)
      const breathe = waiting && !still ? 0.75 + 0.25 * Math.sin(t * 2.2) : 1
      const doneElapsed = isDone && h.doneAt >= 0 ? t - h.doneAt : 99

      h.winSlots.forEach((slot, i) => {
        const m = slot.mat
        if (isDone) {
          // в «готово» окна гаснут по одному за ~2 с
          const offAt = (i / Math.max(1, h.winSlots.length)) * 1.8
          const want = doneElapsed < offAt ? 1.1 : 0.02
          m.emissiveIntensity = m.userData.init ? damp(m.emissiveIntensity, want, 4, dt) : ((m.userData.init = 1), want)
        } else {
          // горит ровно столько окон, сколько агентов сейчас работает (или ждёт ответа)
          const ag = r.agents.find((x) => x.id === slot.agentId)
          const want = r.paused ? 0.02 : ag?.status === 'work' ? 1.65 : ag?.status === 'wait' ? 1.3 * breathe : 0.02
          m.emissiveIntensity = m.userData.init ? damp(m.emissiveIntensity, want, 3.5, dt) : ((m.userData.init = 1), want)
        }
      })
      // латунный фонарь над дверью: горит, пока чат в done
      const wantLantern = isDone ? (doneElapsed > 0.6 || still ? 1.6 : 0.2) : 0.04
      h.lanternMat.emissiveIntensity = damp(h.lanternMat.emissiveIntensity, wantLantern, 3.5, dt)

      h.shopMat.emissiveIntensity = 0.18 + h.heat * 1.1 * breathe
      if (h.light) h.light.intensity = h.heat * 16 * breathe

      const nonLeads = [...h.agents.values()].filter((ar) => !ar.a.lead)
      for (const ar of h.agents.values()) {
        const a = ar.a
        ar.t += dt
        const atDesk = a.status === 'work' || a.status === 'error' || a.status === 'stopped' || r.paused
        let customFace: number | null = null
        if (isDiscuss && !a.lead && leadRig) {
          // совещание: исполнители подходят к столу старосты полукругом
          const idx = nonLeads.indexOf(ar)
          const total = Math.max(1, nonLeads.length)
          const spread = Math.min(Math.PI * 0.72, total * 0.48)
          const ang = total === 1 ? 0 : -spread / 2 + (spread / (total - 1)) * idx
          const rad = 1.25
          const gx = Math.max(-h.w / 2 + 0.85, Math.min(h.w / 2 - 0.85, leadRig.seat.x + Math.sin(ang) * rad))
          const gz = Math.min(1.25, leadRig.seat.z + Math.cos(ang) * rad)
          tmpGoal.set(gx, 0.18, gz)
          customFace = Math.atan2(leadRig.seat.x - gx, leadRig.seat.z - gz)
        } else if (leadReviewing && a.id === reviewWorkerId && leadRig) {
          // проверка задачи: исполнитель подходит к столу старосты и стоит рядом
          const gx = Math.max(-h.w / 2 + 0.9, leadRig.seat.x - 0.78)
          const gz = leadRig.seat.z + 0.62
          tmpGoal.set(gx, 0.18, gz)
          customFace = Math.atan2(leadRig.seat.x - gx, leadRig.seat.z - gz)
        } else if (a.status === 'idle' && !r.paused) {
          tmpGoal.copy(ar.out)
        } else if (a.status === 'wait') {
          const wx = Math.max(-h.w / 2 + 0.85, Math.min(h.w / 2 - 0.85, ar.seat.x + (ar.seat.x > 0 ? -0.55 : 0.55)))
          tmpGoal.set(wx, 0.18, ar.seat.z + 0.25)
        } else {
          tmpGoal.copy(ar.seat)
        }

        const before = ar.pos.clone()
        ar.pos.x = damp(ar.pos.x, tmpGoal.x, still ? 99 : 2.2, dt)
        ar.pos.y = damp(ar.pos.y, tmpGoal.y, still ? 99 : 4, dt)
        ar.pos.z = damp(ar.pos.z, tmpGoal.z, still ? 99 : 2.2, dt)
        const moving = before.distanceTo(ar.pos) > 0.004
        const bob = moving && !still ? Math.abs(Math.sin(ar.t * 11)) * 0.05 : 0
        const floatY = ar.g.userData.floats && !still ? 0.12 + Math.sin(ar.t * 1.6) * 0.035 : 0
        ar.g.position.set(ar.pos.x, ar.pos.y + bob + floatY, ar.pos.z)
        if (moving && !still) ar.face = Math.atan2(tmpGoal.x - before.x, tmpGoal.z - before.z)
        else if (customFace !== null) ar.face = customFace
        else ar.face = a.status === 'idle' || a.status === 'wait' ? 0 : ar.seatFace
        ar.g.rotation.y = still ? ar.face : damp(ar.g.rotation.y, ar.face, 6, dt)

        const typing = a.status === 'work' && !isDiscuss && !(leadReviewing && a.id === reviewWorkerId) && /прав|пиш|созда|edit/i.test(a.doing) && !still
        ar.hands.forEach((hn, i) => (hn.position.y = 0.12 + (typing ? Math.max(0, Math.sin(ar.t * 18 + i * 2.1)) * 0.035 : 0)))
        ar.g.rotation.x = still ? (a.status === 'error' ? 0.3 : 0) : damp(ar.g.rotation.x, a.status === 'work' ? 0.12 : a.status === 'error' ? 0.3 : 0, 4, dt)
        const petals = ar.g.getObjectByName('petals')
        if (petals && a.status === 'work' && !still) petals.rotation.z += dt * 0.6
        if (ar.screen) ar.screen.emissiveIntensity = damp(ar.screen.emissiveIntensity, atDesk && a.status === 'work' ? 1.4 : 0.05, 3, dt)

        // дымок над маскотом при ошибке
        if (ar.smoke) {
          const isErr = a.status === 'error'
          for (const puff of ar.smoke) {
            puff.mesh.visible = isErr
            if (!isErr) continue
            const p = still ? puff.phase : (ar.t * 0.42 + puff.phase) % 1
            puff.mesh.position.set(Math.sin(p * 6 + puff.phase * 6) * 0.06, 0.56 + p * 0.42, 0)
            const sc = 0.65 + p * 0.9
            puff.mesh.scale.setScalar(sc)
            puff.mat.opacity = Math.sin(p * Math.PI) * 0.36
          }
        }
      }
    }

    const rStart = performance.now()
    composer.render()
    const rMs = performance.now() - rStart
    // если кадр с Reflector стабильно дольше 25 мс — выключаем зеркало воды ради плавности
    if (waterReflective) {
      if (rMs > 25) slowFrames++
      else slowFrames = Math.max(0, slowFrames - 1)
      if (slowFrames >= 12) {
        disableReflector = true
        mountWater(waterLen, false)
      }
    }
    placeLabels()
  }

  /* --- подписи поверх 3D: таблички домов, «?», живой текст, подсказка по агенту, файл над монитором --- */
  const chips = new Map<string, HTMLElement>()
  const liveBubbles = new Map<string, HTMLElement>()
  function placeLabels() {
    const w = renderer.domElement.clientWidth
    const hgt = renderer.domElement.clientHeight
    const seen = new Set<string>()
    const seenLive = new Set<string>()
    if (hqGroup && hqLabel) {
      const hqDist = camera.position.distanceTo(hqGroup.position)
      v.copy(hqGroup.position).add(new THREE.Vector3(0, HQ_TOP + 1.0, 0.9)).project(camera)
      const hqVis = v.z < 1 && hqDist >= 26
      hqLabel.style.opacity = hqVis ? '1' : '0'
      hqLabel.style.pointerEvents = hqVis ? 'auto' : 'none'
      hqLabel.style.transform = `translate(-50%,-50%) translate(${((v.x + 1) / 2) * w}px,${((1 - v.y) / 2) * hgt}px)`
    }
    for (const h of houses.values()) {
      const dist = camera.position.distanceTo(h.g.position)
      v.copy(h.g.position).add(new THREE.Vector3(0, h.topY + 1.0, 0.9)).project(camera)
      // при сильном приближении (< 30) или у выбранной мастерской прячем табличку на крыше
      const hidePlate = selected === h.r.id || dist < 30
      const vis = v.z < 1 && !hidePlate
      h.label.style.opacity = vis ? '1' : '0'
      h.label.style.pointerEvents = vis ? 'auto' : 'none'
      h.label.style.transform = `translate(-50%,-50%) translate(${((v.x + 1) / 2) * w}px,${((1 - v.y) / 2) * hgt}px)`
      for (const ar of h.agents.values()) {
        const a = ar.a
        const isSel = selected === h.r.id
        const liveTxt = isSel && a.live ? a.live.trim() : ''
        if (liveTxt) {
          const lKey = h.r.id + ':' + a.id
          seenLive.add(lKey)
          let lb = liveBubbles.get(lKey)
          if (!lb) {
            lb = document.createElement('div')
            lb.className = 'town-tip town-live'
            overlay.append(lb)
            liveBubbles.set(lKey, lb)
          }
          const shortLive = liveTxt.length > 40 ? '…' + liveTxt.slice(-40) : liveTxt
          if (lb.textContent !== shortLive) lb.textContent = shortLive
          ar.g.getWorldPosition(v)
          v.y += 1.05
          v.project(camera)
          lb.style.opacity = v.z < 1 ? '1' : '0'
          lb.style.transform = `translate(-50%,-100%) translate(${((v.x + 1) / 2) * w}px,${((1 - v.y) / 2) * hgt}px)`
        }
        const wantFile = isSel && a.status === 'work' && a.doing && !liveTxt
        if (a.status !== 'wait' && !wantFile) continue
        const key = h.r.id + ':' + a.id
        seen.add(key)
        let c = chips.get(key)
        if (!c) {
          c = document.createElement('div')
          overlay.append(c)
          chips.set(key, c)
        }
        c.className = a.status === 'wait' ? 'town-ask' : 'town-file'
        const txt = a.status === 'wait' ? '?' : a.doing.replace(/^(правит|читает|ищет|запускает)\s+/i, '')
        if (c.textContent !== txt) c.textContent = txt
        ar.g.getWorldPosition(v)
        v.y += a.status === 'wait' ? 0.95 : 0.85
        v.project(camera)
        c.style.transform = `translate(-50%,-100%) translate(${((v.x + 1) / 2) * w}px,${((1 - v.y) / 2) * hgt}px)`
      }
    }
    for (const [k, c] of chips) if (!seen.has(k)) (c.remove(), chips.delete(k))
    for (const [k, lb] of liveBubbles) if (!seenLive.has(k)) (lb.remove(), liveBubbles.delete(k))
    // подсказка по наведённому агенту
    if (hoverAgent) {
      const a = hoverAgent.a
      tip.innerHTML = `<b>${esc(a.name)}</b><span>${esc(a.model)}</span><em>${esc(a.live || a.doing || 'свободен')}</em>`
      hoverAgent.g.getWorldPosition(v)
      v.y += 0.9
      v.project(camera)
      tip.style.opacity = '1'
      tip.style.transform = `translate(-50%,-100%) translate(${((v.x + 1) / 2) * w}px,${((1 - v.y) / 2) * hgt - 10}px)`
    } else tip.style.opacity = '0'
  }

  const onVis = () => {
    if (!document.hidden) {
      clock.getDelta()
      markActive()
    }
  }
  document.addEventListener('visibilitychange', onVis)

  const ro = new ResizeObserver(() => {
    camera.aspect = W() / H()
    camera.updateProjectionMatrix()
    renderer.setSize(W(), H())
    composer.setSize(W(), H())
    tilt.uniforms.res.value.set(W(), H())
    markActive()
  })
  ro.observe(el)
  tilt.uniforms.res.value.set(W(), H())
  frame()

  return {
    /** Новые данные: перестраиваем город только если поменялся состав домов, иначе — лишь состояния */
    set(rooms: TownRoom[]) {
      const key = rooms.map((r) => `${r.id}:${r.agents.map((a) => `${a.id}.${a.isFriend ? 1 : 0}`).join('.')}:${r.host || ''}`).sort().join('|')
      if (key !== layoutKey) ((layoutKey = key), layout(rooms))
      for (const r of rooms) apply(r)
    },
    focus: (id: string, instant = false) => {
      select(id, !instant)
      const h = houses.get(id)
      if (h && instant) flyTo(h.g.position.clone().add(new THREE.Vector3(0, 1.6, 1.6)), 15 + h.w * 1.6, true)
    },
    focusHQ: (instant = false) => {
      select(null, false)
      if (hqGroup) flyTo(hqGroup.position.clone().add(new THREE.Vector3(0, 2.2, 1.6)), 23, instant)
    },
    fitAll: () => (select(null, false), fitAll()),
    destroy() {
      destroyed = true
      cancelAnimationFrame(raf)
      ro.disconnect()
      removeEventListener('keydown', onKey)
      document.removeEventListener('visibilitychange', onVis)
      renderer.domElement.removeEventListener('pointermove', onMove)
      renderer.domElement.removeEventListener('pointerdown', onDown)
      renderer.domElement.removeEventListener('click', onClick)
      renderer.domElement.removeEventListener('dblclick', onDbl)
      controls.removeEventListener('start', onCtrlStart)
      controls.removeEventListener('change', onCtrlChange)
      srMirror.removeEventListener('click', onMirrorClick)
      controls.dispose()
      if (waterMesh && waterReflective) (waterMesh as unknown as { dispose?: () => void }).dispose?.()
      scene.traverse((o) => {
        const m = o as THREE.Mesh
        m.geometry?.dispose?.()
        const ms = Array.isArray(m.material) ? m.material : m.material ? [m.material] : []
        for (const x of ms) {
          for (const k of ['map', 'emissiveMap'] as const) (x as THREE.MeshStandardMaterial)[k]?.dispose?.()
          x.dispose()
        }
      })
      for (const d of disposables) d.dispose()
      composer.dispose()
      renderer.dispose()
      renderer.domElement.remove()
      overlay.remove()
      srMirror.remove()
    }
  }
}
