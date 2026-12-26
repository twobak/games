// 실제 배포된 서버(https/wss) 대상 E2E 검증.
// 사용법: node test/e2e.mjs https://twobak-games-room.<subdomain>.workers.dev
// Node 22 내장 WebSocket/fetch 사용.
import assert from "node:assert/strict";

const BASE = (process.argv[2] || process.env.BASE_URL || "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(BASE)) {
  console.error("usage: node test/e2e.mjs <https://twobak-games-room.xxx.workers.dev>");
  process.exit(2);
}
const WS_BASE = BASE.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(label) {
    this.label = label;
    this.inbox = [];
    this.ws = null;
    this.closeInfo = null;
  }

  connect(path) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${WS_BASE}${path}`);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error(`[${this.label}] connect timeout ${path}`)), 8000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(this);
      };
      ws.onmessage = (ev) => {
        try {
          this.inbox.push(JSON.parse(ev.data));
        } catch {
          this.inbox.push({ type: "__unparsed__", raw: String(ev.data) });
        }
      };
      ws.onerror = () => {};
      ws.onclose = (ev) => {
        this.closeInfo = { code: ev.code, reason: ev.reason, wasClean: ev.wasClean };
      };
    });
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  raw(text) {
    this.ws.send(text);
  }

  async waitFor(pred, label, timeout = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const i = this.inbox.findIndex(pred);
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      await sleep(20);
    }
    throw new Error(`[${this.label}] timeout: ${label} / inbox=${JSON.stringify(this.inbox)}`);
  }

  async expectNone(pred, label, waitMs = 500) {
    const start = Date.now();
    while (Date.now() - start < waitMs) {
      if (this.inbox.some(pred)) {
        throw new Error(`[${this.label}] unexpected message for ${label}: ${JSON.stringify(this.inbox.find(pred))}`);
      }
      await sleep(20);
    }
  }

  async waitClosed(timeout = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (this.closeInfo) return this.closeInfo;
      await sleep(20);
    }
    throw new Error(`[${this.label}] timeout waiting for close`);
  }

  drain() {
    this.inbox.length = 0;
  }

  close() {
    try {
      this.ws.close(1000, "bye");
    } catch {}
  }
}

const run = Date.now().toString(36).toUpperCase().slice(-7);
const GAME = "test-game";
const ROOM1 = `R1-${run}`;
const ROOM2 = `R2-${run}`;
const ROOM3 = `R3-${run}`;
const FULLROOM = `F-${run}`;
const CLAMPROOM = `C-${run}`;
const IDLE_ROOM = `I-${run}`;

const passed = [];
async function step(name, fn) {
  await fn();
  passed.push(name);
  console.log(`  ✅ ${name}`);
}

const main = async () => {
  console.log(`\n=== twobak-games-room E2E ===\nBASE: ${BASE}\nrun: ${run}\n`);

  // ---------- 1. HTTP ----------
  await step("GET /health → { ok:true, service:'twobak-games-room' } + CORS *", async () => {
    const res = await fetch(`${BASE}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    const body = await res.json();
    assert.deepEqual(body, { ok: true, service: "twobak-games-room" });
  });

  await step("GET /ws/:game/:room (업그레이드 없음) → 426, 잘못된 이름 → 400", async () => {
    const res = await fetch(`${BASE}/ws/${GAME}/${ROOM1}`);
    assert.equal(res.status, 426);
    const bad = await fetch(`${BASE}/ws/bad%20game/${ROOM1}`);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, "invalid_game");
    const badRoom = await fetch(`${BASE}/ws/${GAME}/${"a".repeat(17)}`);
    assert.equal(badRoom.status, 400);
    assert.equal((await badRoom.json()).error, "invalid_room");
  });

  const A = new Client("A");
  const B = new Client("B");
  const C = new Client("C");
  const G = new Client("G");
  let wA, wB, wC;

  // ---------- 2. 입장 · welcome · 슬롯 · 방장 ----------
  await step("방장(first)=A: 소문자 방 이름이 대문자로 통일되어 welcome(slot 0, isHost true, max 4)", async () => {
    await A.connect(`/ws/${GAME}/${ROOM1.toLowerCase()}?max=4`);
    wA = await A.waitFor((m) => m.type === "welcome", "A welcome");
    assert.equal(wA.game, GAME);
    assert.equal(wA.room, ROOM1);
    assert.equal(wA.slot, 0);
    assert.equal(wA.isHost, true);
    assert.equal(wA.maxPlayers, 4);
    assert.equal(typeof wA.peerId, "string");
    assert.ok(wA.peerId.length >= 8);
    assert.equal(wA.peers.length, 1);
    assert.deepEqual(wA.peers[0], {
      peerId: wA.peerId,
      slot: 0,
      name: "",
      meta: null,
      isHost: true,
    });
  });

  await step("B 입장(대문자 방 이름): welcome(slot 1, isHost false, peers 2), A에게 peer_joined", async () => {
    await B.connect(`/ws/${GAME}/${ROOM1}?max=4`);
    wB = await B.waitFor((m) => m.type === "welcome", "B welcome");
    assert.equal(wB.slot, 1);
    assert.equal(wB.isHost, false);
    assert.equal(wB.room, ROOM1);
    assert.equal(wB.maxPlayers, 4);
    assert.equal(wB.peers.length, 2);
    assert.equal(wB.peers[0].peerId, wA.peerId);
    assert.equal(wB.peers[0].isHost, true);
    assert.equal(wB.peers[1].peerId, wB.peerId);

    const joined = await A.waitFor((m) => m.type === "peer_joined", "A peer_joined B");
    assert.equal(joined.peer.peerId, wB.peerId);
    assert.equal(joined.peer.slot, 1);
    assert.equal(joined.peer.isHost, false);
    assert.equal(joined.peers.length, 2);
  });

  await step("C 입장: welcome(slot 2), A·B 각각 peer_joined 수신", async () => {
    await C.connect(`/ws/${GAME}/${ROOM1}?max=4`);
    wC = await C.waitFor((m) => m.type === "welcome", "C welcome");
    assert.equal(wC.slot, 2);
    assert.equal(wC.isHost, false);
    assert.equal(wC.peers.length, 3);

    const jA = await A.waitFor((m) => m.type === "peer_joined" && m.peer.peerId === wC.peerId, "A peer_joined C");
    assert.equal(jA.peers.length, 3);
    const jB = await B.waitFor((m) => m.type === "peer_joined" && m.peer.peerId === wC.peerId, "B peer_joined C");
    assert.equal(jB.peers.length, 3);
  });

  // ---------- 3. ping/pong ----------
  await step("ping → 본인에게만 pong { t: number }", async () => {
    const before = Date.now();
    A.send({ type: "ping" });
    const pong = await A.waitFor((m) => m.type === "pong", "A pong");
    assert.equal(typeof pong.t, "number");
    assert.ok(pong.t >= before && pong.t <= Date.now() + 1000);
    await B.expectNone((m) => m.type === "pong", "B는 pong을 받지 않음", 300);
  });

  // ---------- 4. update_profile ----------
  await step("update_profile → 모두에게 peers_updated (이름·meta 반영)", async () => {
    B.send({ type: "update_profile", name: "윤아", meta: { hat: "cat", coins: 120 } });
    for (const [client, label] of [[A, "A"], [B, "B"], [C, "C"]]) {
      const up = await client.waitFor((m) => m.type === "peers_updated", `${label} peers_updated`);
      const b = up.peers.find((p) => p.peerId === wB.peerId);
      assert.equal(b.name, "윤아");
      assert.deepEqual(b.meta, { hat: "cat", coins: 120 });
      assert.equal(b.slot, 1);
    }
  });

  // ---------- 5. 브로드캐스트 ----------
  await step("일반 메시지 브로드캐스트: from/fromSlot 붙어 다른 접속자에게만(state/move 등)", async () => {
    A.send({ type: "move", x: 10, y: 20 });
    const toB = await B.waitFor((m) => m.type === "move", "B move");
    assert.equal(toB.x, 10);
    assert.equal(toB.y, 20);
    assert.equal(toB.from, wA.peerId);
    assert.equal(toB.fromSlot, 0);
    const toC = await C.waitFor((m) => m.type === "move", "C move");
    assert.equal(toC.from, wA.peerId);
    assert.equal(toC.fromSlot, 0);
    await A.expectNone((m) => m.type === "move", "A는 includeSelf 없으면 본인 메시지 안 받음");
  });

  await step("includeSelf: true → 본인 포함 모두에게 전달", async () => {
    B.send({ type: "state", v: 3, includeSelf: true });
    for (const [client, label] of [[A, "A"], [B, "B"], [C, "C"]]) {
      const st = await client.waitFor((m) => m.type === "state", `${label} state`);
      assert.equal(st.v, 3);
      assert.equal(st.from, wB.peerId);
      assert.equal(st.fromSlot, 1);
    }
  });

  // ---------- 6. to 지정 1:1 ----------
  await step("to 지정 → 해당 peerId 한 명에게만 (from/fromSlot 포함)", async () => {
    A.send({ type: "sync", to: wC.peerId, state: { hello: 1 } });
    const sync = await C.waitFor((m) => m.type === "sync", "C sync");
    assert.deepEqual(sync.state, { hello: 1 });
    assert.equal(sync.from, wA.peerId);
    assert.equal(sync.fromSlot, 0);
    await B.expectNone((m) => m.type === "sync", "B는 to 대상이 아니라 받지 않음");
    await A.expectNone((m) => m.type === "sync", "발신자 A는 받지 않음");
  });

  await step("to 대상이 없으면 발신자에게 error(peer_not_found)", async () => {
    A.send({ type: "sync", to: "no-such-peer", state: {} });
    const err = await A.waitFor((m) => m.type === "error", "A peer_not_found");
    assert.equal(err.code, "peer_not_found");
    assert.equal(err.to, "no-such-peer");
  });

  await step("깨진 JSON → 발신자에게 error(invalid_json), 연결 유지", async () => {
    A.raw("not-json{");
    const err = await A.waitFor((m) => m.type === "error", "A invalid_json");
    assert.equal(err.code, "invalid_json");
    A.send({ type: "ping" });
    await A.waitFor((m) => m.type === "pong", "A pong after invalid json");
  });

  // ---------- 7. 방장 퇴장 · 승계 · 슬롯 재사용 ----------
  let gWelcome;
  await step("방장 A 퇴장 → B·C에 peer_left(newHostId=B.peerId, B가 isHost true)", async () => {
    A.close();
    const pk = await B.waitFor((m) => m.type === "peer_left", "B peer_left A");
    assert.equal(pk.peerId, wA.peerId);
    assert.equal(pk.newHostId, wB.peerId);
    assert.equal(pk.peers.length, 2);
    assert.equal(pk.peers.find((p) => p.peerId === wB.peerId).isHost, true);
    assert.equal(pk.peers.find((p) => p.peerId === wC.peerId).isHost, false);

    const pkC = await C.waitFor((m) => m.type === "peer_left", "C peer_left A");
    assert.equal(pkC.peerId, wA.peerId);
    assert.equal(pkC.newHostId, wB.peerId);
    assert.equal(pkC.peers.length, 2);
    assert.equal(pkC.peers.find((p) => p.peerId === wB.peerId).isHost, true);
  });

  await step("새 방장 B가 받은 메시지는 fromSlot 1, 빈 슬롯 0은 새 접속자 G가 재사용", async () => {
    C.send({ type: "move", x: 7, y: 8 });
    const mv = await B.waitFor((m) => m.type === "move", "B move from C");
    assert.equal(mv.from, wC.peerId);
    assert.equal(mv.fromSlot, 2);

    await G.connect(`/ws/${GAME}/${ROOM1}?max=4`);
    gWelcome = await G.waitFor((m) => m.type === "welcome", "G welcome");
    assert.equal(gWelcome.slot, 0, "A가 비운 슬롯 0 재사용");
    assert.equal(gWelcome.isHost, false, "G는 방장이 아님");
    assert.equal(gWelcome.peers.length, 3);
    assert.equal(gWelcome.peers.find((p) => p.peerId === wB.peerId).isHost, true);
    assert.equal(gWelcome.peers.find((p) => p.peerId === wB.peerId).name, "윤아");

    const jG = await C.waitFor((m) => m.type === "peer_joined" && m.peer.peerId === gWelcome.peerId, "C peer_joined G");
    assert.equal(jG.peers.length, 3);
  });

  await step("방장 B 퇴장 → C 승계, C 퇴장 → G 승계, G 퇴장 후 방 비움", async () => {
    B.close();
    const pk1 = await C.waitFor((m) => m.type === "peer_left" && m.peerId === wB.peerId, "C peer_left B");
    assert.equal(pk1.newHostId, wC.peerId);
    const pk1g = await G.waitFor((m) => m.type === "peer_left" && m.peerId === wB.peerId, "G peer_left B");
    assert.equal(pk1g.newHostId, wC.peerId);
    assert.equal(pk1g.peers.find((p) => p.peerId === wC.peerId).isHost, true);
    assert.equal(pk1g.peers.find((p) => p.peerId === gWelcome.peerId).isHost, false);

    C.close();
    const pk2 = await G.waitFor((m) => m.type === "peer_left" && m.peerId === wC.peerId, "G peer_left C");
    assert.equal(pk2.newHostId, gWelcome.peerId);
    assert.equal(pk2.peers.length, 1);
    assert.equal(pk2.peers[0].isHost, true);
    G.close();
  });

  // ---------- 8. 정원 초과 (max=2) ----------
  await step("정원 max=2 방: 3번째 접속은 close code 4001('room_full')로 거부, D·E에는 peer_joined 없음", async () => {
    const D = new Client("D");
    const E = new Client("E");
    const F = new Client("F");
    await D.connect(`/ws/${GAME}/${FULLROOM}?max=2`);
    const wD = await D.waitFor((m) => m.type === "welcome", "D welcome");
    assert.equal(wD.maxPlayers, 2);
    assert.equal(wD.slot, 0);
    assert.equal(wD.isHost, true);

    await E.connect(`/ws/${GAME}/${FULLROOM}?max=2`);
    const wE = await E.waitFor((m) => m.type === "welcome", "E welcome");
    assert.equal(wE.slot, 1);
    assert.equal(wE.isHost, false);
    await D.waitFor((m) => m.type === "peer_joined" && m.peer.peerId === wE.peerId, "D peer_joined E");

    await F.connect(`/ws/${GAME}/${FULLROOM}?max=2`);
    const closed = await F.waitClosed();
    assert.equal(closed.code, 4001, `close code ${closed.code} (${closed.reason})`);
    assert.equal(closed.reason, "room_full");

    await D.expectNone((m) => m.type === "peer_joined", "D는 정원 초과 F의 peer_joined를 받지 않음", 600);
    await E.expectNone((m) => m.type === "peer_joined", "E는 정원 초과 F의 peer_joined를 받지 않음", 100);

    // D·E 연결은 계속 정상
    E.send({ type: "move", x: 1, y: 1 });
    const mv = await D.waitFor((m) => m.type === "move", "D move from E");
    assert.equal(mv.from, wE.peerId);

    // D 퇴장 → E가 방장
    D.close();
    const pk = await E.waitFor((m) => m.type === "peer_left", "E peer_left D");
    assert.equal(pk.newHostId, wE.peerId);
    E.close();
  });

  // ---------- 9. 방 격리 ----------
  await step("같은 게임의 다른 방(ROOM2/ROOM3)은 완전히 격리", async () => {
    const P = new Client("P");
    const Q = new Client("Q");
    await P.connect(`/ws/${GAME}/${ROOM2}?max=4`);
    const wP = await P.waitFor((m) => m.type === "welcome", "P welcome");
    assert.equal(wP.room, ROOM2);
    assert.equal(wP.slot, 0);
    assert.equal(wP.isHost, true);
    assert.equal(wP.peers.length, 1);

    await Q.connect(`/ws/${GAME}/${ROOM3}?max=4`);
    const wQ = await Q.waitFor((m) => m.type === "welcome", "Q welcome");
    assert.equal(wQ.room, ROOM3);
    assert.equal(wQ.slot, 0);
    assert.equal(wQ.isHost, true);
    assert.equal(wQ.peers.length, 1);

    P.send({ type: "move", x: 5, y: 5 });
    await Q.expectNone((m) => m.type === "move", "Q는 다른 방의 메시지를 받지 않음", 500);
    await P.expectNone((m) => m.type === "peer_joined", "P도 Q 입장을 모름", 10);
    P.close();
    Q.close();
  });

  // ---------- 10. max 보정 ----------
  await step("?max=1 → 2로 보정, 빈 방에서 ?max=99 → 8로 보정", async () => {
    const X = new Client("X");
    await X.connect(`/ws/${GAME}/${CLAMPROOM}?max=1`);
    const wX = await X.waitFor((m) => m.type === "welcome", "X welcome");
    assert.equal(wX.maxPlayers, 2);
    X.close();
    await sleep(300);

    const Y = new Client("Y");
    await Y.connect(`/ws/${GAME}/${CLAMPROOM}?max=99`);
    const wY = await Y.waitFor((m) => m.type === "welcome", "Y welcome");
    assert.equal(wY.maxPlayers, 8);
    assert.equal(wY.isHost, true);
    Y.close();
  });

  // ---------- 11. 유휴 후 재개(하이버네이션 복원) ----------
  await step("12초 유휴 후에도 attachment(peerId·slot·name·meta·isHost) 유지, 메시지 정상", async () => {
    const H1 = new Client("H1");
    const H2 = new Client("H2");
    const H3 = new Client("H3");
    await H1.connect(`/ws/${GAME}/${IDLE_ROOM}?max=4`);
    const w1 = await H1.waitFor((m) => m.type === "welcome", "H1 welcome");
    await H2.connect(`/ws/${GAME}/${IDLE_ROOM}?max=4`);
    const w2 = await H2.waitFor((m) => m.type === "welcome", "H2 welcome");

    H1.send({ type: "update_profile", name: "윤우", meta: { hp: 3 } });
    const up1 = await H2.waitFor((m) => m.type === "peers_updated", "H2 peers_updated H1");
    assert.equal(up1.peers.find((p) => p.peerId === w1.peerId).name, "윤우");
    H2.send({ type: "update_profile", name: "윤아", meta: { coins: 5 } });
    const up2 = await H1.waitFor(
      (m) => m.type === "peers_updated" && m.peers.some((p) => p.peerId === w2.peerId && p.name === "윤아"),
      "H1 peers_updated H2",
    );
    assert.equal(up2.peers.find((p) => p.peerId === w2.peerId).name, "윤아");
    H1.drain();
    H2.drain();

    await sleep(12000);

    H1.send({ type: "ping" });
    await H1.waitFor((m) => m.type === "pong", "H1 pong after idle");

    H2.send({ type: "action", act: "jump" });
    const act = await H1.waitFor((m) => m.type === "action", "H1 action after idle");
    assert.equal(act.from, w2.peerId);
    assert.equal(act.fromSlot, 1);

    // 유휴 뒤 새로 들어온 H3의 welcome에 두 사람의 이름·meta가 그대로 보임
    await H3.connect(`/ws/${GAME}/${IDLE_ROOM}?max=4`);
    const w3 = await H3.waitFor((m) => m.type === "welcome", "H3 welcome after idle");
    assert.equal(w3.slot, 2);
    const p1 = w3.peers.find((p) => p.peerId === w1.peerId);
    const p2 = w3.peers.find((p) => p.peerId === w2.peerId);
    assert.equal(p1.name, "윤우");
    assert.deepEqual(p1.meta, { hp: 3 });
    assert.equal(p1.isHost, true);
    assert.equal(p1.slot, 0);
    assert.equal(p2.name, "윤아");
    assert.deepEqual(p2.meta, { coins: 5 });
    assert.equal(p2.isHost, false);
    assert.equal(p2.slot, 1);

    // 방장 H1 퇴장 → H2 승계, 남은 사람들의 attachment가 그대로 복원됐는지
    H1.close();
    const pk = await H2.waitFor((m) => m.type === "peer_left", "H2 peer_left after idle");
    assert.equal(pk.peerId, w1.peerId);
    assert.equal(pk.newHostId, w2.peerId);
    assert.equal(pk.peers.length, 2);
    const h2 = pk.peers.find((p) => p.peerId === w2.peerId);
    assert.equal(h2.name, "윤아");
    assert.deepEqual(h2.meta, { coins: 5 });
    assert.equal(h2.isHost, true);
    H2.close();
    H3.close();
  });

  console.log(`\n🎉 라이브 E2E 전체 통과: ${passed.length}개 시나리오\n`);
};

main().then(
  () => process.exit(0),
  (err) => {
    console.error("\n❌ FAILED:", err && err.stack ? err.stack : err);
    process.exit(1);
  },
);
