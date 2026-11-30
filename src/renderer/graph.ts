// Интерактивный полноэкранный просмотрщик графа знаний Graphify (Canvas 2D: zoom, pan, drag, поиск, инспектор).
import type { GraphData, GraphNode } from '../shared/types'

const PALETTE = ['#7eb8ff', '#e9a462', '#bda4f3', '#5fc493', '#5cc8d6', '#f0cf6b', '#e79ad6', '#8f9cf5', '#e8837a', '#9fd0f5']

interface SimNode extends GraphNode {
  x: number
  y: number
  vx: number
  vy: number
  r: number
  color: string
}

export class GraphViewer {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D
  private data: GraphData
  private nodes: SimNode[] = []
  private nodeById = new Map<string, SimNode>()
  private adj = new Map<string, Set<string>>()
  private cam = { x: 0, y: 0, z: 1 }
  private raf = 0
  private ticks = 0
  private hover: SimNode | null = null
  private selected: SimNode | null = null
  private dragging: SimNode | null = null
  private panning = false
  private lastPtr = { x: 0, y: 0 }
  private query = ''
  private ro: ResizeObserver
  private onSelect?: (n: GraphNode | null, neighbors: GraphNode[]) => void

  constructor(canvas: HTMLCanvasElement, data: GraphData, onSelect?: (n: GraphNode | null, neighbors: GraphNode[]) => void) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')!
    this.data = data
    this.onSelect = onSelect
    this.initGraph()
    this.bindEvents()
    this.ro = new ResizeObserver(() => this.resize())
    this.ro.observe(canvas.parentElement || canvas)
    this.resize()
    this.fit()
    this.loop()
  }

  private initGraph() {
    const comms = [...new Set(this.data.nodes.map((n) => n.community))]
    const commPos = new Map<number, { x: number; y: number }>()
    const ringR = Math.max(180, Math.sqrt(this.data.nodes.length) * 34)
    comms.forEach((c, i) => {
      const a = (i / Math.max(1, comms.length)) * Math.PI * 2
      commPos.set(c, { x: Math.cos(a) * ringR, y: Math.sin(a) * ringR })
    })

    const maxDeg = Math.max(1, ...this.data.nodes.map((n) => n.degree))
    this.nodes = this.data.nodes.map((n, i) => {
      const cp = commPos.get(n.community) || { x: 0, y: 0 }
      const ang = (i * 2.399963) % (Math.PI * 2)
      const rad = 24 + (i % 9) * 14
      const r = 4.5 + Math.sqrt(n.degree / maxDeg) * 13
      const sn: SimNode = {
        ...n,
        x: cp.x + Math.cos(ang) * rad,
        y: cp.y + Math.sin(ang) * rad,
        vx: 0,
        vy: 0,
        r,
        color: PALETTE[Math.abs(n.community) % PALETTE.length]
      }
      this.nodeById.set(n.id, sn)
      this.adj.set(n.id, new Set())
      return sn
    })

    for (const l of this.data.links) {
      if (this.nodeById.has(l.source) && this.nodeById.has(l.target)) {
        this.adj.get(l.source)!.add(l.target)
        this.adj.get(l.target)!.add(l.source)
      }
    }
  }

  setQuery(q: string) {
    this.query = q.trim().toLowerCase()
  }

  selectById(id: string) {
    const n = this.nodeById.get(id) || null
    this.selected = n
    if (n) {
      this.cam.x = -n.x * this.cam.z
      this.cam.y = -n.y * this.cam.z
    }
    this.notifySelect()
  }

  zoomBy(factor: number) {
    this.cam.z = Math.max(0.18, Math.min(4.5, this.cam.z * factor))
  }

  fit() {
    if (!this.nodes.length) return
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const n of this.nodes) {
      if (n.x < minX) minX = n.x
      if (n.x > maxX) maxX = n.x
      if (n.y < minY) minY = n.y
      if (n.y > maxY) maxY = n.y
    }
    const w = this.canvas.clientWidth || 900
    const h = this.canvas.clientHeight || 600
    const gw = Math.max(200, maxX - minX + 140)
    const gh = Math.max(200, maxY - minY + 140)
    this.cam.z = Math.max(0.22, Math.min(1.35, Math.min(w / gw, h / gh)))
    this.cam.x = -((minX + maxX) / 2) * this.cam.z
    this.cam.y = -((minY + maxY) / 2) * this.cam.z
  }

  private resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = this.canvas.clientWidth || 800
    const h = this.canvas.clientHeight || 500
    this.canvas.width = Math.round(w * dpr)
    this.canvas.height = Math.round(h * dpr)
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  private toWorld(sx: number, sy: number) {
    const w = this.canvas.clientWidth
    const h = this.canvas.clientHeight
    return { x: (sx - w / 2 - this.cam.x) / this.cam.z, y: (sy - h / 2 - this.cam.y) / this.cam.z }
  }

  private hitTest(sx: number, sy: number): SimNode | null {
    const p = this.toWorld(sx, sy)
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i]
      const hitR = Math.max(n.r + 5, 11 / this.cam.z)
      if (Math.hypot(n.x - p.x, n.y - p.y) <= hitR) return n
    }
    return null
  }

  private notifySelect() {
    if (!this.onSelect) return
    if (!this.selected) return this.onSelect(null, [])
    const ns = [...(this.adj.get(this.selected.id) || [])].map((id) => this.nodeById.get(id)!).filter(Boolean)
    this.onSelect(this.selected, ns)
  }

  private onDown = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect()
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    this.lastPtr = { x: sx, y: sy }
    const hit = this.hitTest(sx, sy)
    if (hit) {
      this.dragging = hit
      this.selected = hit
      this.notifySelect()
    } else {
      this.panning = true
      if (this.selected) {
        this.selected = null
        this.notifySelect()
      }
    }
    this.canvas.setPointerCapture(e.pointerId)
  }

  private onMove = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect()
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    if (this.dragging) {
      const p = this.toWorld(sx, sy)
      this.dragging.x = p.x
      this.dragging.y = p.y
      this.dragging.vx = 0
      this.dragging.vy = 0
      this.ticks = Math.min(this.ticks, 90)
      return
    }
    if (this.panning) {
      this.cam.x += sx - this.lastPtr.x
      this.cam.y += sy - this.lastPtr.y
      this.lastPtr = { x: sx, y: sy }
      return
    }
    this.hover = this.hitTest(sx, sy)
    this.canvas.style.cursor = this.hover ? 'pointer' : 'grab'
  }

  private onUp = () => {
    this.dragging = null
    this.panning = false
  }

  private onWheel = (e: WheelEvent) => {
    e.preventDefault()
    const rect = this.canvas.getBoundingClientRect()
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    const before = this.toWorld(sx, sy)
    const f = e.deltaY < 0 ? 1.14 : 0.88
    this.cam.z = Math.max(0.18, Math.min(4.5, this.cam.z * f))
    const w = this.canvas.clientWidth
    const h = this.canvas.clientHeight
    this.cam.x = sx - w / 2 - before.x * this.cam.z
    this.cam.y = sy - h / 2 - before.y * this.cam.z
  }

  private bindEvents() {
    this.canvas.addEventListener('pointerdown', this.onDown)
    this.canvas.addEventListener('pointermove', this.onMove)
    this.canvas.addEventListener('pointerup', this.onUp)
    this.canvas.addEventListener('pointercancel', this.onUp)
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false })
  }

  private stepPhysics() {
    if (this.ticks > 160) return
    this.ticks++
    const alpha = Math.max(0.06, 1 - this.ticks / 170)
    const ns = this.nodes
    const repulse = ns.length > 200 ? 1200 : 2100

    for (let i = 0; i < ns.length; i++) {
      const a = ns[i]
      // мягкое притяжение к центру
      a.vx -= a.x * 0.0024 * alpha
      a.vy -= a.y * 0.0024 * alpha
      for (let j = i + 1; j < ns.length; j++) {
        const b = ns[j]
        const dx = a.x - b.x || 0.1
        const dy = a.y - b.y || 0.1
        const d2 = dx * dx + dy * dy + 80
        if (d2 > 140_000) continue
        const f = (repulse / d2) * alpha
        const fx = dx * f
        const fy = dy * f
        a.vx += fx
        a.vy += fy
        b.vx -= fx
        b.vy -= fy
      }
    }

    for (const l of this.data.links) {
      const a = this.nodeById.get(l.source)
      const b = this.nodeById.get(l.target)
      if (!a || !b) continue
      const dx = b.x - a.x
      const dy = b.y - a.y
      const dist = Math.hypot(dx, dy) || 1
      const target = a.community === b.community ? 68 : 135
      const f = ((dist - target) / dist) * 0.035 * alpha
      a.vx += dx * f
      a.vy += dy * f
      b.vx -= dx * f
      b.vy -= dy * f
    }

    for (const n of ns) {
      if (n === this.dragging) continue
      n.vx *= 0.82
      n.vy *= 0.82
      n.x += Math.max(-18, Math.min(18, n.vx))
      n.y += Math.max(-18, Math.min(18, n.vy))
    }
  }

  private draw() {
    const ctx = this.ctx
    const w = this.canvas.clientWidth
    const h = this.canvas.clientHeight
    ctx.clearRect(0, 0, w, h)

    ctx.save()
    ctx.translate(w / 2 + this.cam.x, h / 2 + this.cam.y)
    ctx.scale(this.cam.z, this.cam.z)

    const focus = this.selected || this.hover
    const focusAdj = focus ? this.adj.get(focus.id) : null
    const q = this.query
    const matches = (n: SimNode) => !q || n.label.toLowerCase().includes(q) || (n.file || '').toLowerCase().includes(q)

    // рёбра
    for (const l of this.data.links) {
      const a = this.nodeById.get(l.source)
      const b = this.nodeById.get(l.target)
      if (!a || !b) continue
      const hi = focus ? a === focus || b === focus : q ? matches(a) && matches(b) : false
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.strokeStyle = hi ? 'rgba(185, 206, 255, 0.58)' : focus || q ? 'rgba(160, 172, 200, 0.06)' : 'rgba(160, 175, 205, 0.16)'
      ctx.lineWidth = hi ? 1.5 / this.cam.z : 0.85 / this.cam.z
      ctx.stroke()
    }

    // узлы
    for (const n of this.nodes) {
      const isFocus = n === focus
      const isNeighbor = !!focusAdj?.has(n.id)
      const isMatch = matches(n)
      const dimmed = (focus && !isFocus && !isNeighbor) || (!!q && !isMatch)

      // свечение для хабов и выбранного узла
      if ((n.r > 10 || isFocus) && !dimmed) {
        const g = ctx.createRadialGradient(n.x, n.y, n.r * 0.4, n.x, n.y, n.r * 2.8)
        g.addColorStop(0, n.color + '44')
        g.addColorStop(1, n.color + '00')
        ctx.fillStyle = g
        ctx.beginPath()
        ctx.arc(n.x, n.y, n.r * 2.8, 0, Math.PI * 2)
        ctx.fill()
      }

      ctx.beginPath()
      ctx.arc(n.x, n.y, isFocus ? n.r * 1.2 : n.r, 0, Math.PI * 2)
      ctx.fillStyle = dimmed ? 'rgba(120, 130, 155, 0.22)' : n.color
      ctx.fill()

      if (isFocus || isNeighbor) {
        ctx.strokeStyle = isFocus ? '#ffffff' : 'rgba(238,240,245,0.65)'
        ctx.lineWidth = (isFocus ? 2 : 1.1) / this.cam.z
        ctx.stroke()
      }

      // подписи: для хабов всегда, для остальных при приближении, поиске или наведении
      const showLabel = isFocus || isNeighbor || (q && isMatch) || n.r >= 9.5 || this.cam.z >= 1.05
      if (showLabel && !dimmed) {
        const fs = Math.max(9, Math.min(13, 11 / Math.sqrt(this.cam.z)))
        ctx.font = `${isFocus || n.r >= 10 ? '500' : '400'} ${fs}px "Artel Sans", system-ui, sans-serif`
        ctx.fillStyle = isFocus ? '#ffffff' : 'rgba(232, 236, 245, 0.86)'
        ctx.textAlign = 'center'
        ctx.fillText(n.label, n.x, n.y + n.r + fs + 2)
      }
    }

    ctx.restore()
  }

  private loop = () => {
    this.stepPhysics()
    this.draw()
    this.raf = requestAnimationFrame(this.loop)
  }

  destroy() {
    cancelAnimationFrame(this.raf)
    this.ro.disconnect()
    this.canvas.removeEventListener('pointerdown', this.onDown)
    this.canvas.removeEventListener('pointermove', this.onMove)
    this.canvas.removeEventListener('pointerup', this.onUp)
    this.canvas.removeEventListener('pointercancel', this.onUp)
    this.canvas.removeEventListener('wheel', this.onWheel)
  }
}
