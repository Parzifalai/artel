// Мобильный веб-пульт (PWA) для управления Artel со смартфона (iPhone Safari / Android Chrome) по QR-коду без App Store.
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import type { MobileStatus, Pending, Room } from '../shared/types'
import { makeQrSvg } from './qr'

export interface MobileDeps {
  getRooms: () => Room[]
  getPending: () => Pending[]
  send: (roomId: string, text: string, interrupt: boolean) => void
  perm: (roomId: string, msgId: string, yes: boolean) => void
  answer: (roomId: string, msgId: string, text: string) => void
  pause: (roomId: string) => void
  resume: (roomId: string) => void
  stopAgent: (roomId: string, agentId: string) => void
}

function lanIp(): string {
  const nets = os.networkInterfaces()
  const cands: string[] = []
  for (const [name, list] of Object.entries(nets)) {
    if (/virtual|vmware|vbox|docker|veth|loopback|tailscale|wsl/i.test(name)) continue
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) cands.push(n.address)
    }
  }
  return cands.find((ip) => ip.startsWith('192.168.') || ip.startsWith('10.')) || cands[0] || '127.0.0.1'
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > 200_000) req.destroy()
    })
    req.on('end', () => {
      try {
        res(JSON.parse(raw || '{}'))
      } catch {
        res({})
      }
    })
    req.on('error', () => res({}))
  })
}

const MANIFEST = JSON.stringify({
  name: 'Artel Remote',
  short_name: 'Artel',
  display: 'standalone',
  background_color: '#0b0d14',
  theme_color: '#0b0d14'
})

function mobileHtml(token: string) {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.json?t=${token}">
<title>Artel · Пульт</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
:root{--bg:#0b0d14;--card:#131724;--line:rgba(238,240,245,.1);--t1:#eef0f5;--t2:#a3a9b8;--t3:#7f879a;--pos:#5fc493;--wait:#e3bd6a;--neg:#e7666a;--acc:#7eb8ff}
html,body{height:100%;background:var(--bg);color:var(--t1);font:15px/21px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;overscroll-behavior:none}
.app{display:flex;flex-direction:column;height:100%;max-width:640px;margin:0 auto}
header{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--line);background:rgba(11,13,20,.92);backdrop-filter:blur(12px)}
header select{flex:1;min-width:0;height:36px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--t1);padding:0 10px;font-size:14px}
.btn{height:36px;padding:0 12px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--t1);font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap}
.btn.pri{background:var(--t1);color:var(--bg);border-color:var(--t1)}
.btn.warn{color:var(--wait);border-color:rgba(227,189,106,.35);background:rgba(227,189,106,.1)}
.btn.neg{color:var(--neg);border-color:rgba(231,102,106,.35);background:rgba(231,102,106,.1)}
.btn.sm{height:30px;padding:0 10px;font-size:12px}
.bar{display:flex;gap:6px;padding:8px 14px;overflow-x:auto;border-bottom:1px solid var(--line)}
.chip{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:99px;background:var(--card);border:1px solid var(--line);font-size:12px;color:var(--t2);flex:none}
.dot{width:7px;height:7px;border-radius:50%;background:var(--t3)}
.dot.work{background:var(--pos)}.dot.paused{background:var(--wait)}
.feed{flex:1;overflow-y:auto;padding:12px 14px;display:flex;flex-direction:column;gap:12px}
.m{padding:10px 12px;border-radius:14px;background:var(--card);border:1px solid var(--line)}
.m.mine{align-self:flex-end;max-width:86%;background:#1b2234;border-color:rgba(126,184,255,.22)}
.m.ev{background:transparent;border:0;padding:2px 4px;font-size:12.5px;color:var(--t3)}
.mh{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--t3);margin-bottom:4px}
.mh b{color:var(--t1);font-weight:600}
.mh time{margin-left:auto}
.mt{white-space:pre-wrap;word-break:break-word;font-size:14.5px;line-height:21px}
.card{margin-top:8px;padding:10px;border-radius:11px;background:rgba(7,8,13,.65);border:1px solid rgba(227,189,106,.3)}
.card pre{font:12px/18px ui-monospace,monospace;white-space:pre-wrap;word-break:break-all;color:var(--t1);margin-bottom:8px}
.acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
footer{display:flex;gap:8px;padding:10px 14px calc(10px + env(safe-area-inset-bottom));border-top:1px solid var(--line);background:rgba(11,13,20,.95)}
footer textarea{flex:1;min-height:40px;max-height:110px;border-radius:12px;border:1px solid var(--line);background:var(--card);color:var(--t1);padding:9px 12px;font:inherit;resize:none;outline:0}
footer button{width:42px;height:42px;border-radius:50%;border:0;background:var(--t1);color:var(--bg);font-size:18px;font-weight:700;cursor:pointer;flex:none}
.st{font-size:11.5px;color:var(--pos);padding:0 14px 4px}
</style>
</head>
<body>
<div class="app">
  <header>
    <select id="roomSel"></select>
    <button class="btn" id="pauseBtn"></button>
  </header>
  <div class="bar" id="agBar"></div>
  <div class="feed" id="feed"></div>
  <footer>
    <textarea id="inp" rows="1" placeholder="Написать команде… (@codex, @ds)"></textarea>
    <button id="sendBtn" aria-label="Отправить">↑</button>
  </footer>
</div>
<script>
const T = ${JSON.stringify(token)};
let state = { rooms: [] };
let curId = '';
const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const post = (p, body) => fetch(p + '?t=' + T, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function render() {
  const sel = document.getElementById('roomSel');
  if (!state.rooms.length) {
    sel.innerHTML = '<option>Нет активных чатов</option>';
    document.getElementById('feed').innerHTML = '<div class="m ev">Открой чат в Artel на ПК — он сразу появится здесь.</div>';
    return;
  }
  if (!curId || !state.rooms.some((r) => r.id === curId)) curId = state.rooms[0].id;
  sel.innerHTML = state.rooms.map((r) => '<option value="' + esc(r.id) + '"' + (r.id === curId ? ' selected' : '') + '>' + esc(r.title) + '</option>').join('');
  const r = state.rooms.find((x) => x.id === curId);
  const pb = document.getElementById('pauseBtn');
  pb.textContent = r.paused ? '▶ Продолжить' : '⏸ Пауза';
  pb.className = 'btn ' + (r.paused ? 'warn' : '');
  pb.onclick = () => post('/api/' + (r.paused ? 'resume' : 'pause'), { roomId: r.id });

  document.getElementById('agBar').innerHTML = r.agents.map((a) =>
    '<span class="chip"><span class="dot ' + (a.status === 'work' && !r.paused ? 'work' : r.paused ? 'paused' : '') + '"></span>' + esc(a.name) +
    (a.status === 'work' && !r.paused ? ' <button class="btn neg sm" style="height:20px;padding:0 6px;font-size:11px" onclick="stopAg(\\'' + esc(a.id) + '\\')">Стоп</button>' : '') +
    '</span>'
  ).join('');

  const feed = document.getElementById('feed');
  const near = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
  feed.innerHTML = r.msgs.map((m) => {
    if (m.t === 'ev') return '<div class="m ev">' + esc(m.h) + '</div>';
    let extra = '';
    if (m.t === 'perm' && m.permState === 'ask') {
      extra = '<div class="card"><pre>$ ' + esc(m.cmd || '') + '</pre><div class="acts"><button class="btn pri sm" onclick="perm(\\'' + m.id + '\\',true)">Разрешить</button><button class="btn neg sm" onclick="perm(\\'' + m.id + '\\',false)">Отклонить</button></div></div>';
    } else if (m.t === 'ask' && m.askState === 'open') {
      const opts = (m.options || []).map((o) => '<button class="btn sm" onclick="ans(\\'' + m.id + '\\',' + esc(JSON.stringify(o)) + ')">' + esc(o) + '</button>').join('');
      extra = '<div class="card"><div class="acts">' + opts + '<button class="btn pri sm" onclick="ansPrompt(\\'' + m.id + '\\')">Ответить текстом…</button></div></div>';
    }
    return '<div class="m ' + (m.t === 'me' ? 'mine' : '') + '"><div class="mh"><b>' + esc(m.who) + '</b><time>' + esc(m.time) + '</time></div><div class="mt">' + esc(m.h) + '</div>' + extra + '</div>';
  }).join('');
  if (near) feed.scrollTop = feed.scrollHeight;
}

window.stopAg = (agentId) => post('/api/stop', { roomId: curId, agentId });
window.perm = (msgId, yes) => post('/api/perm', { roomId: curId, msgId, yes });
window.ans = (msgId, text) => post('/api/answer', { roomId: curId, msgId, text });
window.ansPrompt = (msgId) => { const t = prompt('Ответ агенту:'); if (t && t.trim()) post('/api/answer', { roomId: curId, msgId, text: t.trim() }); };

document.getElementById('roomSel').onchange = (e) => { curId = e.target.value; render(); };
const send = () => {
  const i = document.getElementById('inp');
  const v = i.value.trim();
  if (!v || !curId) return;
  i.value = '';
  post('/api/send', { roomId: curId, text: v });
};
document.getElementById('sendBtn').onclick = send;
document.getElementById('inp').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } };

const es = new EventSource('/events?t=' + T);
es.onmessage = (e) => { state = JSON.parse(e.data); render(); };
</script>
</body>
</html>`
}

export class MobileServer {
  private server: http.Server | null = null
  private clients = new Set<http.ServerResponse>()
  private token = randomBytes(8).toString('hex')
  private port = 0
  private pushTimer: NodeJS.Timeout | null = null
  private onStatus?: () => void

  constructor(private deps: MobileDeps, onStatus?: () => void) {
    this.onStatus = onStatus
  }

  private snapshot() {
    const rooms = this.deps
      .getRooms()
      .filter((r) => !r.archived)
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 12)
      .map((r) => ({
        id: r.id,
        title: r.title,
        paused: r.paused,
        phase: r.phase,
        agents: r.members
          .map((id) => r.agents[id])
          .filter(Boolean)
          .map((a) => ({ id: a.id, name: a.lead ? 'Староста' : a.watch ? 'Дозорный' : a.id, status: a.status, doing: a.doing })),
        msgs: r.msgs.slice(-45).map((m) => ({
          id: m.id,
          t: m.t,
          time: m.time,
          who: m.t === 'me' ? m.by || 'Ты' : m.a && r.agents[m.a] ? (r.agents[m.a].lead ? 'Староста' : r.agents[m.a].id) : '',
          h: m.h,
          cmd: m.cmd,
          permState: m.permState,
          askState: m.askState,
          options: m.options
        }))
      }))
    return JSON.stringify({ rooms })
  }

  broadcast() {
    if (!this.clients.size) return
    if (this.pushTimer) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      const payload = `data: ${this.snapshot()}\n\n`
      for (const res of this.clients) {
        try {
          res.write(payload)
        } catch {
          this.clients.delete(res)
        }
      }
    }, 180)
  }

  status(): MobileStatus {
    const on = !!this.server && this.port > 0
    const url = on ? `http://${lanIp()}:${this.port}/?t=${this.token}` : ''
    return { on, url, qrSvg: on ? makeQrSvg(url, 200) : '', clients: this.clients.size, port: this.port }
  }

  start(): Promise<MobileStatus> {
    if (this.server) return Promise.resolve(this.status())
    this.token = randomBytes(8).toString('hex')
    return new Promise((resolve) => {
      const srv = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1')
        if (u.searchParams.get('t') !== this.token) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
          return res.end('Неверный токен доступа')
        }
        if (u.pathname === '/' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          return res.end(mobileHtml(this.token))
        }
        if (u.pathname === '/manifest.json') {
          res.writeHead(200, { 'content-type': 'application/manifest+json' })
          return res.end(MANIFEST)
        }
        if (u.pathname === '/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
          this.clients.add(res)
          this.onStatus?.()
          res.write(`data: ${this.snapshot()}\n\n`)
          req.on('close', () => {
            this.clients.delete(res)
            this.onStatus?.()
          })
          return
        }
        if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
          const b = await readBody(req)
          const rid = String(b.roomId || '')
          if (u.pathname === '/api/send') this.deps.send(rid, String(b.text || ''), false)
          else if (u.pathname === '/api/perm') this.deps.perm(rid, String(b.msgId || ''), !!b.yes)
          else if (u.pathname === '/api/answer') this.deps.answer(rid, String(b.msgId || ''), String(b.text || ''))
          else if (u.pathname === '/api/pause') this.deps.pause(rid)
          else if (u.pathname === '/api/resume') this.deps.resume(rid)
          else if (u.pathname === '/api/stop') this.deps.stopAgent(rid, String(b.agentId || ''))
          res.writeHead(200, { 'content-type': 'application/json' })
          return res.end('{"ok":true}')
        }
        res.writeHead(404)
        res.end()
      })
      srv.listen(0, '0.0.0.0', () => {
        const addr = srv.address()
        this.port = typeof addr === 'object' && addr ? addr.port : 0
        this.server = srv
        this.onStatus?.()
        resolve(this.status())
      })
      srv.on('error', () => resolve(this.status()))
    })
  }

  stop(): MobileStatus {
    for (const c of this.clients) {
      try {
        c.end()
      } catch {}
    }
    this.clients.clear()
    if (this.server) {
      try {
        this.server.close()
      } catch {}
      this.server = null
    }
    this.port = 0
    this.onStatus?.()
    return this.status()
  }
}
