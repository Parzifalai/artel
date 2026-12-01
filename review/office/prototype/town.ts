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
export interface TownAgent { id: string; h: Harness; name: string; model: string; status: Status; doing: string; live?: string; lead?: boolean; watch?: boolean; color: string }
export interface TownRoom { id: string; title: string; phase: string; paused?: boolean; agents: TownAgent[]; host?: string; plan?: { done: number; total: number }; color: string; updated: number }
export interface TownEvents {
  onAgent?: (roomId: string, agentId: string) => void
  onRoom?: (roomId: string | null) => void
  onOpenRoom?: (roomId: string) => void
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

/* ---------- текстуры на canvas: брусчатка, штукатурка, вывеска ---------- */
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

/* ---------- город ---------- */
interface AgentRig { seatFace: number; a: TownAgent; g: THREE.Group; hands: THREE.Mesh[]; seat: THREE.Vector3; out: THREE.Vector3; pos: THREE.Vector3; face: number; t: number; screen?: THREE.MeshStandardMaterial }
interface HouseRig {
  r: TownRoom; g: THREE.Group; w: number; base: THREE.Vector3
  winMats: THREE.MeshStandardMaterial[]; shopMat: THREE.MeshStandardMaterial; light?: THREE.PointLight
  agents: Map<string, AgentRig>; label: HTMLElement; heat: number; pick: THREE.Mesh
}

export function createTown(el: HTMLElement, ev: TownEvents = {}) {
  const W = () => el.clientWidth || 1200
  const H = () => el.clientHeight || 800
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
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
    monitor: new THREE.MeshStandardMaterial({ color: '#15171b', roughness: 0.4 })
  }
  const plasters = P.plaster.map((c) => new THREE.MeshStandardMaterial({ map: plasterTex(c), roughness: 0.92 }))
  const disposables: { dispose(): void }[] = []

  const world = new THREE.Group()
  scene.add(world)
  const houses = new Map<string, HouseRig>()
  const pickables: THREE.Object3D[] = []
  let layoutKey = ''

  /* --- постройка одной мастерской --- */
  function buildHouse(r: TownRoom, x: number, z: number, y0: number, w: number, k: number): HouseRig {
    const g = new THREE.Group()
    g.position.set(x, y0, z)
    const D = 4.2
    const H1 = 3.0
    const H2 = 2.0
    const wall = plasters[k % plasters.length]
    // пол мастерской и задняя/боковые стены первого этажа
    const fl = new THREE.Mesh(new THREE.BoxGeometry(w, 0.18, D), mat.floor)
    fl.position.y = 0.09
    fl.receiveShadow = true
    g.add(fl)
    const back = new THREE.Mesh(new THREE.BoxGeometry(w, H1, 0.22), wall)
    back.position.set(0, H1 / 2, -D / 2 + 0.11)
    const sideL = new THREE.Mesh(new THREE.BoxGeometry(0.22, H1, D), wall)
    sideL.position.set(-w / 2 + 0.11, H1 / 2, 0)
    const sideR = sideL.clone()
    sideR.position.x = w / 2 - 0.11
    g.add(back, sideL, sideR)
    // второй этаж — сплошной объём с окнами
    const up = new THREE.Mesh(new THREE.BoxGeometry(w + 0.1, H2, D + 0.1), wall)
    up.position.set(0, H1 + H2 / 2, 0)
    g.add(up)
    // карниз между этажами
    const cornice = new THREE.Mesh(new THREE.BoxGeometry(w + 0.3, 0.14, D + 0.3), mat.roofEdge)
    cornice.position.y = H1 + 0.02
    g.add(cornice)
    // двускатная крыша со свесами
    const roofH = 1.5
    const shape = new THREE.Shape()
    shape.moveTo(-D / 2 - 0.35, 0)
    shape.lineTo(D / 2 + 0.35, 0)
    shape.lineTo(0, roofH)
    shape.closePath()
    const roofGeo = new THREE.ExtrudeGeometry(shape, { depth: w + 0.5, bevelEnabled: false })
    roofGeo.translate(0, 0, -(w + 0.5) / 2)
    const roof = new THREE.Mesh(roofGeo, mat.roof)
    roof.rotation.y = Math.PI / 2
    roof.position.y = H1 + H2
    g.add(roof)
    const chim = new THREE.Mesh(new THREE.BoxGeometry(0.42, 1.2, 0.42), wall)
    chim.position.set(w * 0.28, H1 + H2 + 1.0, -0.6)
    g.add(chim)
    // окна второго этажа: рама + стекло со свечением
    const winMats: THREE.MeshStandardMaterial[] = []
    const n = Math.max(2, Math.round(w / 1.5))
    for (let i = 0; i < n; i++) {
      const wm = new THREE.MeshStandardMaterial({ color: '#15161a', emissive: P.amber, emissiveIntensity: 0, roughness: 0.3 })
      winMats.push(wm)
      const wx = -w / 2 + (w / n) * (i + 0.5)
      const frame = new THREE.Mesh(new THREE.BoxGeometry(0.82, 1.1, 0.08), mat.frame)
      frame.position.set(wx, H1 + H2 * 0.52, D / 2 + 0.07)
      const pane = new THREE.Mesh(new THREE.PlaneGeometry(0.66, 0.94), wm)
      pane.position.set(wx, H1 + H2 * 0.52, D / 2 + 0.115)
      const sill = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.06, 0.18), mat.roofEdge)
      sill.position.set(wx, H1 + H2 * 0.52 - 0.58, D / 2 + 0.12)
      g.add(frame, pane, sill)
    }
    // витрина первого этажа: тонкие стойки и стекло — видно мастерскую
    const posts = Math.max(2, Math.round(w / 1.6))
    for (let i = 0; i <= posts; i++) {
      const p = new THREE.Mesh(new THREE.BoxGeometry(0.09, H1 - 0.2, 0.09), mat.frame)
      p.position.set(-w / 2 + 0.2 + ((w - 0.4) / posts) * i, H1 / 2, D / 2 - 0.05)
      g.add(p)
    }
    const transom = new THREE.Mesh(new THREE.BoxGeometry(w, 0.12, 0.12), mat.frame)
    transom.position.set(0, H1 - 0.16, D / 2 - 0.05)
    g.add(transom)
    const glass = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.3, H1 - 0.3), mat.glass)
    glass.position.set(0, H1 / 2, D / 2 - 0.06)
    g.add(glass)
    // вывеска мастерской: название чата на эмалевой табличке
    const st = signTex(r.title, r.color)
    disposables.push(st)
    const sign = new THREE.Mesh(new THREE.BoxGeometry(Math.min(w - 0.6, 3.4), 0.5, 0.08), [mat.frame, mat.frame, mat.frame, mat.frame, new THREE.MeshStandardMaterial({ map: st, roughness: 0.5 }), mat.frame])
    sign.position.set(0, H1 + H2 * 0.08, D / 2 + 0.2)
    g.add(sign)
    // внутренний тёплый свет витрины
    const shopMat = new THREE.MeshStandardMaterial({ color: '#d8c7aa', emissive: P.amber, emissiveIntensity: 0, roughness: 0.9 })
    const backLit = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.5, H1 - 0.4), shopMat)
    backLit.position.set(0, H1 / 2, -D / 2 + 0.23)
    g.add(backLit)
    // скамейка у витрины
    const bench = new THREE.Group()
    const seatB = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.08, 0.42), mat.wood)
    seatB.position.y = 0.42
    const backB = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.36, 0.06), mat.wood)
    backB.position.set(0, 0.64, -0.18)
    bench.add(seatB, backB)
    for (const bx of [-0.78, 0.78]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.42, 0.36), mat.frame)
      leg.position.set(bx, 0.21, 0)
      bench.add(leg)
    }
    bench.position.set(-w / 2 + 1.3, 0.16, D / 2 + 0.95)
    g.add(bench)
    // порог и ступенька
    const step = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.12, 0.5), mat.stone)
    step.position.set(w / 2 - 0.9, 0.06, D / 2 + 0.25)
    g.add(step)
    g.traverse((o) => ((o as THREE.Mesh).isMesh && ((o.castShadow = true), (o.receiveShadow = true))))
    glass.castShadow = false
    // невидимый объём для наведения и клика по дому
    const pick = new THREE.Mesh(new THREE.BoxGeometry(w, H1 + H2 + roofH, D), new THREE.MeshBasicMaterial({ visible: false }))
    pick.position.y = (H1 + H2 + roofH) / 2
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
    const rig: HouseRig = { r, g, w, base: new THREE.Vector3(x, y0, z), winMats, shopMat, agents: new Map(), label, heat: -1, pick }
    placeAgents(rig)
    return rig
  }

  /* --- столы и маскоты внутри мастерской (масштаб чуть игрушечный, чтобы маскотов было видно с улицы) --- */
  const K = 1.55
  function placeAgents(h: HouseRig) {
    for (const ar of h.agents.values()) h.g.remove(ar.g)
    h.agents.clear()
    const list = [...h.r.agents].sort((a, b) => Number(!!b.lead) - Number(!!a.lead))
    const D = 4.2
    const n = list.length
    list.forEach((a, i) => {
      // староста — у задней стены по центру, исполнители — вдоль витрины лицом друг к другу
      const lead = !!a.lead
      const cols = Math.max(1, n - (list[0]?.lead ? 1 : 0))
      const j = lead ? 0 : i - (list[0]?.lead ? 1 : 0)
      const x = lead ? 0 : -h.w / 2 + 1.0 + ((h.w - 2.0) / Math.max(1, cols - 1 || 1)) * (cols === 1 ? 0.5 : j)
      const z = lead ? -0.35 : 1.35
      const desk = new THREE.Group()
      const top = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.06, 0.55), mat.wood)
      top.position.y = 0.6
      desk.add(top)
      for (const [lx, lz] of [[-0.4, -0.22], [0.4, -0.22], [-0.4, 0.22], [0.4, 0.22]]) {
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
      // столы боком к витрине: маскот в профиль, видно и его, и экран
      const side = i % 2 ? -1 : 1
      desk.rotation.y = (side * Math.PI) / 2
      desk.traverse((o) => ((o as THREE.Mesh).isMesh && ((o.castShadow = true), (o.receiveShadow = true))))
      h.g.add(desk)
      const { g, hands } = makeMascot(a.h, a)
      g.scale.multiplyScalar(K)
      const seat = new THREE.Vector3(x + side * 0.5 * K, 0.18 + 0.34 * K, z)
      // табурет под маскотом
      const stool = new THREE.Mesh(new THREE.CylinderGeometry(0.17 * K, 0.14 * K, 0.34 * K, 18), mat.woodDark)
      stool.position.set(x + side * 0.5 * K, 0.18 + 0.17 * K, z)
      stool.castShadow = stool.receiveShadow = true
      h.g.add(stool)
      const out = i < 3 ? new THREE.Vector3(-h.w / 2 + 0.75 + i * 0.6, 0.58, D / 2 + 0.95) : new THREE.Vector3(-h.w / 2 + 2.6 + i * 0.55, 0.16, D / 2 + 1.5) // на скамейке у мастерской
      g.position.copy(seat)
      g.rotation.y = (-side * Math.PI) / 2
      g.userData = { room: h.r.id, agent: a.id }
      g.traverse((o) => (o.userData = { room: h.r.id, agent: a.id }))
      pickables.push(g)
      h.g.add(g)
      h.agents.set(a.id, { seatFace: g.rotation.y, a, g, hands, seat, out, pos: seat.clone(), face: g.rotation.y, t: Math.random() * 10, screen })
    })
  }

  /* --- улица, канал, мост, фонари, деревья, подиум макета --- */
  const lampLights: THREE.PointLight[] = []
  function buildStreet(span: number, friendX: number | null) {
    const len = span + 12
    const plinth = new THREE.Mesh(new RoundedBoxGeometry(len + 8, 2.4, 30, 4, 0.6), mat.plinth)
    plinth.position.set(len / 2 - 6, -1.2, -1)
    plinth.receiveShadow = true
    world.add(plinth)
    // латунная табличка на торце макета — деталь мира «модель на столе»
    const plate = new THREE.Mesh(new THREE.BoxGeometry(5, 0.7, 0.06), new THREE.MeshStandardMaterial({ color: '#8f7446', metalness: 0.85, roughness: 0.35 }))
    plate.position.set(len / 2 - 6, -1.2, 14.05)
    world.add(plate)
    // мостовая и тротуары
    const st = new THREE.Mesh(new THREE.PlaneGeometry(len, 5), mat.street)
    st.rotation.x = -Math.PI / 2
    st.position.set(len / 2 - 6, 0.01, 6.2)
    st.receiveShadow = true
    world.add(st)
    for (const zz of [3.25, 9.15]) {
      const walk = new THREE.Mesh(new THREE.BoxGeometry(len, 0.16, 0.9), mat.walk)
      walk.position.set(len / 2 - 6, 0.08, zz)
      walk.receiveShadow = true
      const curb = new THREE.Mesh(new THREE.BoxGeometry(len, 0.18, 0.08), mat.curb)
      curb.position.set(len / 2 - 6, 0.09, zz + (zz < 6 ? 0.45 : -0.45))
      world.add(walk, curb)
    }
    // задний уступ: второй ряд мастерских стоит выше
    const terrace = new THREE.Mesh(new THREE.BoxGeometry(len, 2.2, 9), mat.stone)
    terrace.position.set(len / 2 - 6, 1.1, -9.6)
    terrace.receiveShadow = true
    world.add(terrace)
    for (let hx = -4; hx < len - 6; hx += 3.2) {
      const hedge = new THREE.Mesh(new RoundedBoxGeometry(2.6, 0.7, 0.7, 2, 0.25), mat.leaf)
      hedge.position.set(hx, 2.55, -13.6)
      hedge.castShadow = true
      world.add(hedge)
    }
    for (let tx = 0; tx < len - 6; tx += 7.5) {
      for (const [cx, cy, cz, cr] of [[0, 3.7, 0, 0.8], [0.4, 3.3, 0.2, 0.55]]) {
        const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(cr, 1), mat.leaf2)
        crown.position.set(tx + 2 + cx, cy, -12.6 + cz)
        crown.castShadow = true
        world.add(crown)
      }
    }
    // канал перед макетом: отражает тёплые окна
    const water = new Reflector(new THREE.PlaneGeometry(len, 3.2), { color: new THREE.Color(P.water), textureWidth: Math.round(W() * 0.6), textureHeight: Math.round(H() * 0.6), clipBias: 0.003 })
    water.rotation.x = -Math.PI / 2
    water.position.set(len / 2 - 6, 0.04, 11.4)
    world.add(water)
    disposables.push(water as unknown as { dispose(): void })
    for (const zz of [9.75, 13.05]) {
      const wallW = new THREE.Mesh(new THREE.BoxGeometry(len, 0.6, 0.3), mat.stone)
      wallW.position.set(len / 2 - 6, 0.3, zz)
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
    for (let lx = -2; lx < len - 6; lx += 9) {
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
    for (let tx = 2; tx < len - 6; tx += 11) {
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

  /* --- раскладка: свежие чаты ближе к началу улицы, второй ряд выше, район друга за мостом --- */
  function layout(rooms: TownRoom[]) {
    for (const h of houses.values()) (world.remove(h.g), h.label.remove())
    houses.clear()
    pickables.length = 0
    while (world.children.length) world.remove(world.children[0])
    lampLights.length = 0
    const mine = rooms.filter((r) => !r.host).sort((a, b) => b.updated - a.updated)
    const friends = rooms.filter((r) => r.host).sort((a, b) => b.updated - a.updated)
    let fx = 0
    let bx = 3.2
    const width = (r: TownRoom) => Math.max(4.2, Math.min(7.2, 2.4 + r.agents.length * 1.25))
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
    buildStreet(span, friendX)
    moon.target.position.set(span / 2, 0, 0)
    moon.shadow.camera.left = -span / 2 - 10
    moon.shadow.camera.right = span / 2 + 10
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
    fitAll(false)
  }

  /* --- состояние из данных: тепло окон, позы агентов --- */
  function apply(r: TownRoom) {
    const h = houses.get(r.id)
    if (!h) return
    const prev = h.r
    h.r = r
    const sameAgents = prev.agents.map((a) => a.id).join() === r.agents.map((a) => a.id).join()
    if (!sameAgents) placeAgents(h)
    for (const a of r.agents) {
      const ar = h.agents.get(a.id)
      if (ar) ar.a = a
    }
    const working = r.agents.filter((a) => a.status === 'work').length
    const waiting = r.agents.filter((a) => a.status === 'wait').length
    const state = r.paused ? 'на паузе' : waiting ? 'ждёт тебя' : working ? `работают ${working}` : r.phase === 'done' ? 'готово' : 'свободны'
    const plan = r.plan && r.plan.total ? `<span class="town-plate-m">план ${r.plan.done} из ${r.plan.total}</span>` : ''
    h.label.innerHTML = `<span class="town-plate-t">${esc(r.title)}</span><span class="town-plate-s ${waiting ? 'wait' : working ? 'work' : ''}">${state}</span>${plan}`
  }

  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

  /* --- камера: плавные перелёты к дому и ко всему городу --- */
  const camGoal = { pos: new THREE.Vector3(), target: new THREE.Vector3(), active: false }
  function flyTo(target: THREE.Vector3, dist: number, instant: boolean) {
    const dir = new THREE.Vector3(0.38, 0.8, 1).normalize()
    camGoal.target.copy(target)
    camGoal.pos.copy(target).addScaledVector(dir, dist)
    camGoal.active = !instant && !reduced()
    if (!camGoal.active) (camera.position.copy(camGoal.pos), controls.target.copy(target), controls.update())
  }
  function fitAll(animate = true) {
    const box = new THREE.Box3()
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
      return { house: h || null, agent: h?.agents.get(agentHit.object.userData.agent) || null }
    }
    const houseHit = hits.find((x) => x.object.userData.room)
    return { house: houseHit ? houses.get(houseHit.object.userData.room) || null : null, agent: null }
  }
  let downAt = { x: 0, y: 0 }
  const onMove = (e: PointerEvent) => {
    const r = hit(e)
    hoverAgent = r.agent
    hoverHouse = r.house
    renderer.domElement.style.cursor = r.agent || r.house ? 'pointer' : 'grab'
    for (const h of houses.values()) h.label.classList.toggle('hover', h === hoverHouse)
  }
  const onDown = (e: PointerEvent) => (downAt = { x: e.clientX, y: e.clientY })
  const onClick = (e: MouseEvent) => {
    if (Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return // это было перетаскивание
    const r = hit(e)
    if (r.agent && r.house) {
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
  renderer.domElement.addEventListener('pointermove', onMove)
  renderer.domElement.addEventListener('pointerdown', onDown)
  renderer.domElement.addEventListener('click', onClick)
  renderer.domElement.addEventListener('dblclick', onDbl)
  addEventListener('keydown', onKey)
  controls.addEventListener('start', () => (camGoal.active = false))

  /* --- кадр --- */
  const clock = new THREE.Clock()
  const v = new THREE.Vector3()
  let raf = 0
  function frame() {
    raf = requestAnimationFrame(frame)
    const dt = Math.min(0.05, clock.getDelta())
    const t = clock.elapsedTime
    const still = reduced()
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
    // фокус тилт-шифта — там, куда смотрит камера
    v.copy(controls.target).project(camera)
    tilt.uniforms.focus.value = damp(tilt.uniforms.focus.value, v.y * 0.5 + 0.5, 4, dt)

    for (const h of houses.values()) {
      const r = h.r
      const working = r.agents.filter((a) => a.status === 'work').length
      const waiting = r.agents.some((a) => a.status === 'wait')
      // тепло мастерской: работает — горит, ждёт — дышит медленно (это и есть сигнал «зайди»), свободна — почти темно
      const goal = r.paused ? 0.15 : working ? Math.min(1, 0.55 + working * 0.15) : waiting ? 0.55 : r.phase === 'done' ? 0.25 : 0.08
      h.heat = h.heat < 0 ? goal : damp(h.heat, goal, 1.6, dt)
      const breathe = waiting && !still ? 0.75 + 0.25 * Math.sin(t * 2.2) : 1
      h.winMats.forEach((m, i) => {
        // окна второго этажа загораются не все сразу — как в настоящем доме
        const on = h.heat > 0.3 ? (i + Math.floor(h.heat * 5)) % 3 !== 2 || h.heat > 0.8 : i === 0 && h.heat > 0.05
        const want = on ? 1.6 * h.heat * breathe + 0.25 : 0.02
        m.emissiveIntensity = m.userData.init ? damp(m.emissiveIntensity, want, 3, dt) : ((m.userData.init = 1), want)
      })
      h.shopMat.emissiveIntensity = 0.18 + h.heat * 1.1 * breathe
      if (h.light) h.light.intensity = h.heat * 16 * breathe

      for (const ar of h.agents.values()) {
        const a = ar.a
        ar.t += dt
        const atDesk = a.status === 'work' || a.status === 'error' || a.status === 'stopped' || r.paused
        const goalPos = a.status === 'idle' && !r.paused ? ar.out : a.status === 'wait' ? ar.seat.clone().add(new THREE.Vector3(0.7, -0.34 * K, 0.25)) : ar.seat
        // переход шагом, без телепортации
        const before = ar.pos.clone()
        ar.pos.x = damp(ar.pos.x, goalPos.x, still ? 99 : 2.2, dt)
        ar.pos.y = damp(ar.pos.y, goalPos.y, still ? 99 : 4, dt)
        ar.pos.z = damp(ar.pos.z, goalPos.z, still ? 99 : 2.2, dt)
        const moving = before.distanceTo(ar.pos) > 0.004
        const bob = moving && !still ? Math.abs(Math.sin(ar.t * 11)) * 0.05 : 0
        const floatY = ar.g.userData.floats && !still ? 0.12 + Math.sin(ar.t * 1.6) * 0.035 : 0
        ar.g.position.set(ar.pos.x, ar.pos.y + bob + floatY, ar.pos.z)
        if (moving) ar.face = Math.atan2(goalPos.x - before.x, goalPos.z - before.z)
        else ar.face = a.status === 'idle' || a.status === 'wait' ? 0 : ar.seatFace
        ar.g.rotation.y = damp(ar.g.rotation.y, ar.face, 6, dt)
        // печатает: ручки быстро, голова чуть наклонена; читает — медленно покачивается
        const typing = a.status === 'work' && /прав|пиш|созда|edit/i.test(a.doing) && !still
        ar.hands.forEach((hn, i) => (hn.position.y = 0.12 + (typing ? Math.max(0, Math.sin(ar.t * 18 + i * 2.1)) * 0.035 : 0)))
        ar.g.rotation.x = damp(ar.g.rotation.x, a.status === 'work' ? 0.12 : a.status === 'error' ? 0.3 : 0, 4, dt)
        const petals = ar.g.getObjectByName('petals')
        if (petals && a.status === 'work' && !still) petals.rotation.z += dt * 0.6
        if (ar.screen) ar.screen.emissiveIntensity = damp(ar.screen.emissiveIntensity, atDesk && a.status === 'work' ? 1.4 : 0.05, 3, dt)
        void atDesk
      }
    }
    composer.render()
    placeLabels()
  }

  /* --- подписи поверх 3D: таблички домов, «?», подсказка по агенту, файл над монитором --- */
  const chips = new Map<string, HTMLElement>()
  function placeLabels() {
    const w = renderer.domElement.clientWidth
    const hgt = renderer.domElement.clientHeight
    const seen = new Set<string>()
    for (const h of houses.values()) {
      v.copy(h.g.position).add(new THREE.Vector3(0, 6.1, 0.9)).project(camera)
      const vis = v.z < 1
      h.label.style.opacity = vis ? '1' : '0'
      h.label.style.transform = `translate(-50%,-50%) translate(${((v.x + 1) / 2) * w}px,${((1 - v.y) / 2) * hgt}px)`
      for (const ar of h.agents.values()) {
        const a = ar.a
        // «?» — агент ждёт тебя; файл над монитором — в выбранной мастерской
        const wantFile = selected === h.r.id && a.status === 'work' && a.doing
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
        c.textContent = a.status === 'wait' ? '?' : a.doing.replace(/^(правит|читает|ищет|запускает)\s+/i, '')
        ar.g.getWorldPosition(v)
        v.y += a.status === 'wait' ? 0.95 : 0.85
        v.project(camera)
        c.style.transform = `translate(-50%,-100%) translate(${((v.x + 1) / 2) * w}px,${((1 - v.y) / 2) * hgt}px)`
      }
    }
    for (const [k, c] of chips) if (!seen.has(k)) (c.remove(), chips.delete(k))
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

  const ro = new ResizeObserver(() => {
    camera.aspect = W() / H()
    camera.updateProjectionMatrix()
    renderer.setSize(W(), H())
    composer.setSize(W(), H())
    tilt.uniforms.res.value.set(W(), H())
  })
  ro.observe(el)
  tilt.uniforms.res.value.set(W(), H())
  frame()

  return {
    /** Новые данные: перестраиваем город только если поменялся состав домов, иначе — лишь состояния */
    set(rooms: TownRoom[]) {
      const key = rooms.map((r) => `${r.id}:${r.agents.map((a) => a.id).join('.')}:${r.host || ''}`).sort().join('|')
      if (key !== layoutKey) ((layoutKey = key), layout(rooms))
      for (const r of rooms) apply(r)
    },
    focus: (id: string, instant = false) => {
      select(id, !instant)
      const h = houses.get(id)
      if (h && instant) flyTo(h.g.position.clone().add(new THREE.Vector3(0, 1.6, 1.6)), 15 + h.w * 1.6, true)
    },
    fitAll: () => (select(null, false), fitAll()),
    destroy() {
      cancelAnimationFrame(raf)
      ro.disconnect()
      removeEventListener('keydown', onKey)
      controls.dispose()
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
    }
  }
}
