// 프로토콜 보조 함수 단위 테스트 (실서버 검증은 test/e2e.mjs)
import test from "node:test";
import assert from "node:assert/strict";
import worker, {
  isValidGame,
  isValidRoom,
  normalizeRoom,
  parseMaxPlayers,
  jsonResponse,
} from "../src/index.js";

test("game 이름 검증", () => {
  assert.equal(isValidGame("yuna-village-market"), true);
  assert.equal(isValidGame("yunu-harry-maze"), true);
  assert.equal(isValidGame("test_game-1"), true);
  assert.equal(isValidGame(""), false);
  assert.equal(isValidGame("has space"), false);
  assert.equal(isValidGame("한글"), false);
  assert.equal(isValidGame("a".repeat(41)), false);
});

test("room 이름 검증과 대문자 통일", () => {
  assert.equal(normalizeRoom("room1"), "ROOM1");
  assert.equal(normalizeRoom("abcd"), "ABCD");
  assert.equal(isValidRoom(normalizeRoom("room1")), true);
  assert.equal(isValidRoom(normalizeRoom("1234")), true);
  assert.equal(isValidRoom(normalizeRoom("a".repeat(16))), true);
  assert.equal(isValidRoom(normalizeRoom("a".repeat(17))), false);
  assert.equal(isValidRoom(normalizeRoom("bad room")), false);
  assert.equal(isValidRoom(normalizeRoom("방")), false);
});

test("?max= 보정 (2~8, 기본 8)", () => {
  assert.equal(parseMaxPlayers(null), 8);
  assert.equal(parseMaxPlayers(""), 8);
  assert.equal(parseMaxPlayers("abc"), 8);
  assert.equal(parseMaxPlayers("1"), 2);
  assert.equal(parseMaxPlayers("0"), 2);
  assert.equal(parseMaxPlayers("2"), 2);
  assert.equal(parseMaxPlayers("4"), 4);
  assert.equal(parseMaxPlayers("8"), 8);
  assert.equal(parseMaxPlayers("99"), 8);
  assert.equal(parseMaxPlayers("4.9"), 4);
});

test("jsonResponse 는 CORS * 와 JSON 헤더를 붙인다", () => {
  const res = jsonResponse({ ok: true });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
});

test("라우팅: /health, OPTIONS, 잘못된 경로/이름/업그레이드", async () => {
  const env = {};
  const call = (path, init) => worker.fetch(new Request(`https://example.test${path}`, init), env);

  const health = await call("/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: "twobak-games-room" });
  assert.equal(health.headers.get("access-control-allow-origin"), "*");

  const options = await call("/health", { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");

  const badGame = await call("/ws/bad%20game/ROOM1");
  assert.equal(badGame.status, 400);
  assert.equal((await badGame.json()).error, "invalid_game");

  const badRoom = await call(`/ws/test-game/${"a".repeat(17)}`);
  assert.equal(badRoom.status, 400);
  assert.equal((await badRoom.json()).error, "invalid_room");

  const noUpgrade = await call("/ws/test-game/ROOM1");
  assert.equal(noUpgrade.status, 426);
  assert.equal((await noUpgrade.json()).error, "expected_websocket_upgrade");

  const notFound = await call("/nope");
  assert.equal(notFound.status, 404);
});
