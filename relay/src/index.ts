// Сервер-посредник Artel: пересылает сообщения между Artel хозяина чата и Artel друзей.
// Сам ничего не хранит, кроме ключа хозяина: код приглашения → одна «комната» (Durable Object) с WebSocket-соединениями.
// Код и ход работы проходят через него только в пути; код проекта лежит в приватном репозитории GitHub.

export interface Env {
  ROOMS: DurableObjectNamespace
}

const CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/
const MAX_PEERS = 6

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/') return new Response('Artel relay: ok', { headers: { 'content-type': 'text/plain; charset=utf-8' } })
    if (url.pathname !== '/ws') return new Response('not found', { status: 404 })
    const code = (url.searchParams.get('code') || '').toUpperCase()
    if (!CODE_RE.test(code)) return new Response('bad code', { status: 400 })
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 })
    return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req)
  }
}

interface Peer {
  role: 'host' | 'guest'
  nick: string
  id: string
}

export class RelayRoom {
  constructor(private state: DurableObjectState) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest'
    const nick = (url.searchParams.get('nick') || 'гость').slice(0, 40)
    const key = url.searchParams.get('key') || ''
    // хозяин один: первый, кто пришёл с ключом, закрепляет его за кодом
    if (role === 'host') {
      const saved = await this.state.storage.get<string>('hostKey')
      if (!key || key.length < 16) return new Response('no key', { status: 403 })
      if (saved && saved !== key) return new Response('wrong key', { status: 403 })
      if (!saved) await this.state.storage.put('hostKey', key)
    } else if (!(await this.state.storage.get('hostKey'))) return new Response('no such invite', { status: 404 })
    // место хозяина всегда свободно: гости не могут заполнить комнату так, что хозяин не вернётся после обрыва
    const guests = this.peers().filter((p) => p.role === 'guest').length
    if (role === 'guest' && guests >= MAX_PEERS - 1) return new Response('room full', { status: 429 })
    if (role === 'host') for (const ws of this.state.getWebSockets()) if ((ws.deserializeAttachment() as Peer).role === 'host') try { ws.close(4000, 'host reconnected') } catch {}

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    const peer: Peer = { role, nick, id: crypto.randomUUID().slice(0, 8) }
    this.state.acceptWebSocket(server, [peer.id])
    server.serializeAttachment(peer)
    this.broadcastPeers()
    return new Response(null, { status: 101, webSocket: client })
  }

  private peers(): Peer[] {
    return this.state.getWebSockets().map((ws) => ws.deserializeAttachment() as Peer)
  }

  private broadcastPeers() {
    const list = JSON.stringify({ type: 'peers', peers: this.peers() })
    for (const ws of this.state.getWebSockets()) try { ws.send(list) } catch {}
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const from = ws.deserializeAttachment() as Peer
    if (typeof data !== 'string' || data.length > 1_000_000) return
    let msg: any
    try {
      msg = JSON.parse(data)
    } catch {
      return
    }
    if (msg?.type === 'ping') return ws.send('{"type":"pong"}')
    // адресат: конкретный участник (to) или все остальные
    const out = JSON.stringify({ ...msg, from: from.id, fromNick: from.nick, fromRole: from.role })
    for (const other of this.state.getWebSockets()) {
      if (other === ws) continue
      const p = other.deserializeAttachment() as Peer
      if (msg.to && msg.to !== p.id && !(msg.to === 'host' && p.role === 'host')) continue
      try { other.send(out) } catch {}
    }
  }

  async webSocketClose(ws: WebSocket) {
    try { ws.close() } catch {}
    this.broadcastPeers()
  }
  async webSocketError() {
    this.broadcastPeers()
  }
}
