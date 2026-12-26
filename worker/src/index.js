// twobak-games-room — 윤우·윤아 게임 공용 실시간 멀티플레이 방 서버
// Cloudflare Workers + SQLite-backed Durable Object (WebSocket Hibernation API)
//
// 프로토콜 요약은 README.md 참고.
// - GET /health                         → { ok: true, service: "twobak-games-room" }
// - GET /ws/:game/:room?max=4           → WebSocket (방 하나 = Durable Object 하나)
//
// Hibernation 규격을 지키기 위해 setInterval 같은 상주 타이머를 쓰지 않는다.
// 접속자별 상태(peerId, slot, name, meta, isHost, seq)는 ws.serializeAttachment()에 두어
// Durable Object가 잠들었다 깨어난 뒤에도 그대로 복원된다.

const SERVICE_NAME = "twobak-games-room";
const DEFAULT_MAX_PLAYERS = 8;
const MIN_MAX_PLAYERS = 2;
const MAX_MAX_PLAYERS = 8;
const MAX_NAME_LENGTH = 32;
const MAX_META_BYTES = 2048;
const ROOM_FULL_CLOSE_CODE = 4001;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

// :game — 영문/숫자/하이픈/언더스코어 (예: yuna-village-market, yunu-harry-maze)
export function isValidGame(game) {
  return typeof game === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(game);
}

// :room — 1~16자 영문/숫자/하이픈. 대소문자는 구분하지 않는다(대문자로 통일).
export function isValidRoom(room) {
  return typeof room === "string" && /^[A-Z0-9-]{1,16}$/.test(room);
}

export function normalizeRoom(room) {
  return typeof room === "string" ? room.toUpperCase() : "";
}

// ?max= → 2~8 정수로 보정. 없거나 이상하면 기본 8.
export function parseMaxPlayers(raw) {
  if (raw === null || raw === undefined || raw === "") return DEFAULT_MAX_PLAYERS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_PLAYERS;
  return Math.max(MIN_MAX_PLAYERS, Math.min(MAX_MAX_PLAYERS, Math.floor(n)));
}

function safeAttachment(ws) {
  try {
    return ws.deserializeAttachment() || null;
  } catch {
    return null;
  }
}

function sendJson(ws, payload) {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    /* 이미 닫힌 소켓은 무시 */
  }
}

function publicPeer(att) {
  return {
    peerId: att.peerId,
    slot: att.slot,
    name: att.name,
    meta: att.meta,
    isHost: !!att.isHost,
  };
}

export class GameRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.meta = null; // { game, room, maxPlayers, nextSeq } — storage에 보관
    this.goneSockets = new WeakSet(); // 같은 소켓의 close/error 중복 처리 방지
    this.loaded = ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get("meta")) || null;
    });
  }

  // 현재 살아 있는 접속자 (입장 순)
  activePeers() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = safeAttachment(ws);
      if (!att || att._gone) continue;
      out.push({ ws, att });
    }
    out.sort((a, b) => a.att.seq - b.att.seq);
    return out;
  }

  listPeers() {
    return this.activePeers().map((p) => publicPeer(p.att));
  }

  async fetch(request) {
    await this.loaded;
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // ["ws", game, room]
    const game = decodeURIComponent(parts[1] || "");
    const room = normalizeRoom(decodeURIComponent(parts[2] || ""));
    const maxParam = parseMaxPlayers(url.searchParams.get("max"));

    const existing = this.activePeers();

    // 방 정원: 방이 비어 있을 때 들어온 첫 접속자의 ?max= 로 정해진다(없으면 8).
    // 사람이 있는 동안에는 바뀌지 않는다.
    let meta = this.meta;
    if (!meta) {
      meta = { game, room, maxPlayers: maxParam, nextSeq: 1 };
      await this.ctx.storage.put("meta", meta);
      this.meta = meta;
    } else if (existing.length === 0 && meta.maxPlayers !== maxParam) {
      meta = { ...meta, maxPlayers: maxParam };
      await this.ctx.storage.put("meta", meta);
      this.meta = meta;
    }
    const maxPlayers = meta.maxPlayers;

    const usedSlots = new Set(existing.map((p) => p.att.slot));
    let slot = -1;
    for (let i = 0; i < maxPlayers; i++) {
      if (!usedSlots.has(i)) {
        slot = i;
        break;
      }
    }

    // 정원 초과 → 업그레이드 후 close code 4001("room_full")로 거절
    if (existing.length >= maxPlayers || slot < 0) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      sendJson(server, { type: "error", code: "room_full", maxPlayers });
      server.close(ROOM_FULL_CLOSE_CODE, "room_full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const seq = meta.nextSeq;
    meta = { ...meta, nextSeq: seq + 1 };
    await this.ctx.storage.put("meta", meta);
    this.meta = meta;

    const isHost = !existing.some((p) => p.att.isHost);
    const att = {
      peerId: crypto.randomUUID(),
      slot,
      name: "",
      meta: null,
      isHost,
      seq,
      joinedAt: Date.now(),
      _gone: false,
    };

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(att);

    // peers에는 본인 포함 방 전체 접속자(입장 순)
    const peersAll = [...existing.map((p) => publicPeer(p.att)), publicPeer(att)];

    // 본인에게 welcome
    sendJson(server, {
      type: "welcome",
      game: meta.game,
      room: meta.room,
      peerId: att.peerId,
      slot: att.slot,
      isHost: att.isHost,
      maxPlayers,
      peers: peersAll,
    });

    // 기존 접속자들에게 peer_joined
    for (const p of existing) {
      sendJson(p.ws, { type: "peer_joined", peer: publicPeer(att), peers: peersAll });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const att = safeAttachment(ws);
    if (!att || att._gone) return;

    let text = raw;
    if (typeof text !== "string") {
      try {
        text = new TextDecoder().decode(text);
      } catch {
        sendJson(ws, { type: "error", code: "invalid_message" });
        return;
      }
    }

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      sendJson(ws, { type: "error", code: "invalid_json" });
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.type !== "string" || !msg.type) {
      sendJson(ws, { type: "error", code: "invalid_message" });
      return;
    }

    // 1) ping → 본인에게 pong
    if (msg.type === "ping") {
      sendJson(ws, { type: "pong", t: Date.now() });
      return;
    }

    // 2) update_profile → attachment 갱신 + peers_updated 브로드캐스트
    if (msg.type === "update_profile") {
      let changed = false;
      const next = { ...att };
      if (typeof msg.name === "string") {
        next.name = msg.name.trim().slice(0, MAX_NAME_LENGTH);
        changed = true;
      }
      if (Object.prototype.hasOwnProperty.call(msg, "meta")) {
        const metaValue = msg.meta === undefined ? null : msg.meta;
        let size = Infinity;
        try {
          size = new TextEncoder().encode(JSON.stringify(metaValue) ?? "null").length;
        } catch {
          size = Infinity;
        }
        if (size <= MAX_META_BYTES) {
          next.meta = metaValue;
          changed = true;
        } else {
          sendJson(ws, { type: "error", code: "meta_too_large", maxBytes: MAX_META_BYTES });
        }
      }
      if (changed) {
        ws.serializeAttachment(next);
        this.broadcastAll({ type: "peers_updated", peers: this.listPeers() });
      }
      return;
    }

    // 3) to 지정 → 해당 peerId 한 명에게만
    if (typeof msg.to === "string" && msg.to.length > 0) {
      const targetId = msg.to;
      let delivered = false;
      for (const w of this.ctx.getWebSockets()) {
        const a = safeAttachment(w);
        if (!a || a._gone) continue;
        if (a.peerId === targetId) {
          sendJson(w, { ...msg, from: att.peerId, fromSlot: att.slot });
          delivered = true;
          break;
        }
      }
      if (!delivered) {
        sendJson(ws, { type: "error", code: "peer_not_found", to: targetId });
      }
      return;
    }

    // 4) 그 외 일반 메시지 → 같은 방의 다른 접속자들에게 브로드캐스트 (includeSelf: true면 본인 포함)
    const out = { ...msg, from: att.peerId, fromSlot: att.slot };
    const includeSelf = msg.includeSelf === true;
    for (const w of this.ctx.getWebSockets()) {
      if (w === ws && !includeSelf) continue;
      const a = safeAttachment(w);
      if (!a || a._gone) continue;
      sendJson(w, out);
    }
  }

  broadcastAll(payload, exceptWs = null) {
    for (const w of this.ctx.getWebSockets()) {
      if (w === exceptWs) continue;
      const a = safeAttachment(w);
      if (!a || a._gone) continue;
      sendJson(w, payload);
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    this.handleLeave(ws);
    try {
      ws.close(code, "Durable Object is closing WebSocket");
    } catch {
      /* 이미 닫힌 경우 무시 */
    }
  }

  async webSocketError(ws, error) {
    this.handleLeave(ws);
  }

  handleLeave(ws) {
    if (this.goneSockets.has(ws)) return;
    this.goneSockets.add(ws);
    const att = safeAttachment(ws);
    if (!att || att._gone) return;

    try {
      ws.serializeAttachment({ ...att, _gone: true });
    } catch {
      /* 닫히는 중 직렬화 실패 무시 */
    }

    const remaining = [];
    for (const w of this.ctx.getWebSockets()) {
      if (w === ws) continue;
      const a = safeAttachment(w);
      if (!a || a._gone) continue;
      remaining.push({ ws: w, att: a });
    }
    remaining.sort((a, b) => a.att.seq - b.att.seq);

    let newHostId = null;
    if (remaining.length > 0) {
      let host = remaining.find((r) => r.att.isHost);
      if (!host) {
        // 방장이 나갔으면 가장 먼저 들어온 남은 접속자에게 승계
        host = remaining[0];
        host.att = { ...host.att, isHost: true };
        try {
          host.ws.serializeAttachment(host.att);
        } catch {
          /* 무시 */
        }
      }
      newHostId = host.att.peerId;
    }

    const peers = remaining.map((r) => publicPeer(r.att));
    for (const r of remaining) {
      sendJson(r.ws, { type: "peer_left", peerId: att.peerId, newHostId, peers });
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/health" && request.method === "GET") {
      return jsonResponse({ ok: true, service: SERVICE_NAME });
    }

    if (path === "/" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        service: SERVICE_NAME,
        endpoint: "/ws/:game/:room?max=8",
      });
    }

    const match = /^\/ws\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (match) {
      if (request.method !== "GET") {
        return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
      }
      const game = decodeURIComponent(match[1]);
      const room = normalizeRoom(decodeURIComponent(match[2]));
      if (!isValidGame(game)) return jsonResponse({ ok: false, error: "invalid_game" }, 400);
      if (!isValidRoom(room)) return jsonResponse({ ok: false, error: "invalid_room" }, 400);
      const upgrade = (request.headers.get("Upgrade") || "").toLowerCase();
      if (upgrade !== "websocket") {
        return jsonResponse({ ok: false, error: "expected_websocket_upgrade" }, 426);
      }
      const id = env.GAME_ROOM.idFromName(`${game}:${room}`);
      const stub = env.GAME_ROOM.get(id);
      return stub.fetch(request);
    }

    return jsonResponse({ ok: false, error: "not_found" }, 404);
  },
};
