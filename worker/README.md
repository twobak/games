# twobak-games-room — 윤우·윤아 게임 공용 실시간 방 서버

윤우(`해리포터 3D 마법 미로`)와 윤아(`수박감자 마을 마켓`)가 함께 쓰는 무료 멀티플레이 방 서버입니다.
Cloudflare Workers + SQLite Durable Object(WebSocket Hibernation API)로 돌아가고, 무료 플랜 한도 안에서 동작합니다.

- 배포 주소: `https://twobak-games-room.re-since1987.workers.dev`
- WebSocket 주소: `wss://twobak-games-room.re-since1987.workers.dev/ws/<game>/<room>?max=<2~8>`

## 게임별 접속 주소 (예)

| 게임 | game 이름 | 예시 방 주소 |
|---|---|---|
| 윤아 `수박감자 마을 마켓` | `yuna-village-market` | `wss://twobak-games-room.re-since1987.workers.dev/ws/yuna-village-market/1234?max=4` |
| 윤우 `해리포터 3D 마법 미로` | `yunu-harry-maze` | `wss://twobak-games-room.re-since1987.workers.dev/ws/yunu-harry-maze/1234?max=4` |

- `game`: 영문/숫자/하이픈/언더스코어 1~40자
- `room`: 영문/숫자/하이픈 1~16자. **대소문자 구분 없음** — `room1`로 들어와도 서버가 `ROOM1`로 통일합니다.
- `?max=`: 2~8 (벗어나면 2 또는 8로 보정, 없으면 8).
  방 정원은 **방이 비어 있을 때 들어온 첫 접속자의 `?max=`**로 정해지고, 사람이 있는 동안에는 바뀌지 않습니다.
  (같은 방에 나중에 들어오는 사람이 다른 `max`를 보내도 무시됩니다.)

## HTTP 엔드포인트

- `GET /health` → `200 {"ok":true,"service":"twobak-games-room"}` (CORS `*`)
- `GET /ws/:game/:room?max=4` → WebSocket 업그레이드 (아니면 `426`, 잘못된 이름은 `400`)
- 그 외 → `404`

## 접속하면 서버가 보내는 것

### 1) `welcome` — 새로 들어온 본인에게

```json
{
  "type": "welcome",
  "game": "yuna-village-market",
  "room": "1234",
  "peerId": "0b0f3c8e-…",
  "slot": 0,
  "isHost": true,
  "maxPlayers": 4,
  "peers": [
    { "peerId": "0b0f3c8e-…", "slot": 0, "name": "", "meta": null, "isHost": true }
  ]
}
```

- `slot`: 0 ~ maxPlayers-1 중 빈 번호의 가장 작은 값. 슬롯은 색·자리 배정용이며 방장과는 무관합니다.
- `isHost`: 방의 첫 접속자가 `true`. 방장이 나가면 승계됩니다.
- `peers`: 방 전체 접속자 목록(입장 순, 본인 포함). 각 항목 `{ peerId, slot, name, meta, isHost }`.

### 2) `peer_joined` — 기존 접속자들에게

```json
{ "type": "peer_joined", "peer": { "peerId": "…", "slot": 1, "name": "", "meta": null, "isHost": false }, "peers": [ …방 전체… ] }
```

### 3) 정원이 꽉 차면 — 거절

세 번째 접속자는 `{"type":"error","code":"room_full","maxPlayers":2}`를 받은 뒤
close code **4001**, reason `room_full` 으로 끊깁니다. (기존 접속자들에게는 아무 알림도 가지 않습니다.)

## 클라이언트 → 서버 메시지 (JSON)

보내는 쪽은 `type`만 정하면 됩니다. 모든 메시지는 JSON 문자열로 보냅니다.

| 보내는 메시지 | 결과 |
|---|---|
| `{"type":"ping"}` | 본인에게만 `{"type":"pong","t":<서버 시각 ms>}` |
| `{"type":"update_profile","name":"윤아","meta":{"hat":"cat"}}` | 이름·`meta` 저장 후 **모두에게** `{"type":"peers_updated","peers":[…]}` |
| `{"type":"sync","to":"<상대 peerId>","state":{…}}` | **`to`로 지목한 한 명에게만** `{"type":"sync","to":"…","state":{…},"from":"<보낸 peerId>","fromSlot":<슬롯>}` |
| `{"type":"move","x":10,"y":20}` 등 모든 타입 | 같은 방의 **다른** 접속자 전원에게 `{"type":"move","x":10,"y":20,"from":"<보낸 peerId>","fromSlot":<슬롯>}` |
| 위 메시지에 `"includeSelf": true`를 같이 보내면 | 브로드캐스트에 보낸 본인도 포함 |

- `update_profile`: `name`은 앞뒤 공백을 빼고 32자까지, `meta`는 아무 JSON 값(직렬화 2KB까지). 보낸 필드만 바뀝니다.
- `to` 대상이 없으면 보낸 사람에게 `{"type":"error","code":"peer_not_found","to":"…"}`.
- `from`·`fromSlot`은 서버가 항상 붙이며 사칭할 수 없습니다. `type:"ping"`과 `update_profile`은 다른 사람에게 전달되지 않습니다.
- 깨진 JSON은 `{"type":"error","code":"invalid_json"}` (연결은 유지).

### 방장이 중도 입장자에게 상태 넘기기 (`sync`)

1. 새로 들어온 사람이 기존 접속자에게 `peer_joined`로 알려집니다.
2. 방장은 `{"type":"sync","to":<새 사람 peerId>,"state":{…방 상태…}}`를 보냅니다.
3. 새 사람은 `type === "sync"` 메시지의 `state`로 화면을 맞춥니다.

## 접속이 끊기면 — `peer_left`

남은 사람 모두에게:

```json
{ "type": "peer_left", "peerId": "<나간 peerId>", "newHostId": "<지금 방장 peerId 또는 null>", "peers": [ …남은 사람… ] }
```

- 방장이 나갔으면 **남은 사람 중 가장 먼저 들어온 사람**이 방장이 됩니다. `newHostId === 내 peerId`이면 내가 새 방장입니다.
- 방장 여부는 `peer_left`·`peer_joined`·`peers_updated`의 최신 `peers`에서 내 항목의 `isHost`로 판단하면 됩니다.
- 방이 비면 `newHostId`는 `null`. 다음에 들어온 사람이 다시 방장(`isHost:true`, `slot:0`)이 됩니다.
- 빈 슬롯은 다음 접속자가 재사용합니다(가장 작은 번호부터).

## 브라우저 예시

```js
const ws = new WebSocket("wss://twobak-games-room.re-since1987.workers.dev/ws/yuna-village-market/1234?max=4");
let myId = null, mySlot = null, isHost = false;

ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.type === "welcome") {
    myId = m.peerId; mySlot = m.slot; isHost = m.isHost;
    drawPeers(m.peers);
    ws.send(JSON.stringify({ type: "update_profile", name: "윤아" }));
  } else if (m.type === "peer_joined" || m.type === "peer_left" || m.type === "peers_updated") {
    drawPeers(m.peers);
    if (m.type === "peer_left" && m.newHostId === myId) isHost = true;
  } else if (m.type === "sync") {
    applyState(m.state);                 // 방장이 보내준 상태로 맞추기
  } else if (m.type === "state" && m.from !== myId) {
    applyRemoteState(m);                 // 다른 사람의 상태
  }
};
ws.onclose = (ev) => {
  if (ev.code === 4001) alert("방이 꽉 찼어요! 다른 방 코드로 들어가 주세요.");
};
// 움직임 보내기 (10~20Hz 정도로 묶어서)
ws.send(JSON.stringify({ type: "move", x: 100, y: 200 }));
```

- 브라우저 WebSocket은 문자열만 주고받습니다. `JSON.stringify` / `JSON.parse`로 주고받습니다.
- 메시지는 1MB 이하로 작게 유지하세요.

## 구조

- `src/index.js` — Worker 라우팅(`/health`, `/ws/:game/:room`) + `GameRoom` Durable Object
  (Hibernation API `acceptWebSocket` / `webSocketMessage` / `webSocketClose` / `webSocketError`,
  `serializeAttachment`로 `peerId`·`slot`·`name`·`meta`·`isHost` 유지, 상주 타이머 없음)
- `wrangler.toml` — `new_sqlite_classes = ["GameRoom"]` (Workers Free 플랜 필수)
- `test/protocol.test.mjs` — 단위 테스트
- `test/e2e.mjs` — 실제 배포된 서버 대상 E2E 19개 시나리오

## 개발 · 테스트 · 배포

```bash
npm install
npm test                                    # 단위 테스트
node test/e2e.mjs https://twobak-games-room.re-since1987.workers.dev   # 실서버 E2E (약 20초)
npx wrangler dev                            # 로컬 (http://127.0.0.1:8787)

# 배포 — 토큰은 vault의 CLOUDFLARE_MUSE_API_TOKEN을 환경변수로 읽어 쓴다
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_MUSE_API_TOKEN" \
CLOUDFLARE_ACCOUNT_ID="af411140901bb85bf2433cafd2e5ad74" npx wrangler deploy
```

> `games.twobak.com`은 GitHub Pages가 쓰는 주소이므로 건드리지 않습니다. 방 서버는 `workers.dev` 주소 하나로 동작합니다.
