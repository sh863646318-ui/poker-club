const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Hand } = require("pokersolver");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static("public"));

const rooms = new Map();
const MAX_PLAYERS = 9;
const STARTING_CHIPS = 1000;
const SMALL_BLIND = 10;
const BIG_BLIND = 20;

const id = () => crypto.randomBytes(3).toString("hex").toUpperCase();
const deck = () => {
  const suits = ["s", "h", "d", "c"], ranks = "23456789TJQKA";
  const cards = [];
  for (const r of ranks) for (const s of suits) cards.push(r + s);
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
};
const publicRoom = room => ({
  code: room.code, owner: room.owner, phase: room.phase, community: room.community,
  pot: room.pot, currentBet: room.currentBet, turn: room.turn,
  players: room.players.map(p => ({
    id: p.id, name: p.name, chips: p.chips, bet: p.bet, folded: p.folded,
    isOwner: p.id === room.owner, team: p.team, connected: p.connected
  }))
});
const emitRoom = room => io.to(room.code).emit("room:update", publicRoom(room));
const current = room => room.players[room.turn];

function nextActive(room, from) {
  for (let n = 1; n <= room.players.length; n++) {
    const i = (from + n) % room.players.length;
    const p = room.players[i];
    if (!p.folded && p.chips > 0) return i;
  }
  return from;
}
function livePlayers(room) { return room.players.filter(p => !p.folded); }
function finishRound(room) {
  const contenders = livePlayers(room);
  if (contenders.length === 1) {
    contenders[0].chips += room.pot;
    room.lastResult = `${contenders[0].name} 赢得 ${room.pot} 筹码（其他玩家弃牌）`;
    resetHand(room); return;
  }
  if (room.phase === "river") return showdown(room);
  const stages = ["preflop", "flop", "turn", "river"];
  room.phase = stages[stages.indexOf(room.phase) + 1];
  if (room.phase === "flop") room.community.push(room.deck.pop(), room.deck.pop(), room.deck.pop());
  if (room.phase === "turn" || room.phase === "river") room.community.push(room.deck.pop());
  room.players.forEach(p => { p.bet = 0; p.acted = false; });
  room.currentBet = 0;
  room.turn = nextActive(room, room.dealer);
  emitRoom(room);
}
function showdown(room) {
  const alive = livePlayers(room);
  const scored = alive.map(p => ({ p, hand: Hand.solve([...p.cards, ...room.community]) }));
  const winners = Hand.winners(scored.map(x => x.hand));
  const winning = scored.filter(x => winners.includes(x.hand));
  const share = Math.floor(room.pot / winning.length);
  winning.forEach(x => x.p.chips += share);
  room.lastResult = `摊牌：${winning.map(x => x.p.name).join("、")} 获胜，各得 ${share} 筹码`;
  resetHand(room);
}
function resetHand(room) {
  room.phase = "waiting"; room.turn = -1; room.pot = 0; room.currentBet = 0;
  room.community = []; room.players.forEach(p => { p.bet = 0; p.folded = false; p.cards = []; p.acted = false; });
  emitRoom(room);
  io.to(room.code).emit("game:result", room.lastResult || "本局结束");
}
function startHand(room) {
  if (room.players.length < 2) throw new Error("至少需要 2 名玩家");
  room.deck = deck(); room.community = []; room.pot = 0; room.currentBet = BIG_BLIND;
  room.phase = "preflop"; room.lastResult = "";
  room.players.forEach(p => { p.folded = false; p.bet = 0; p.acted = false; p.cards = [room.deck.pop(), room.deck.pop()]; });
  room.dealer = (room.dealer + 1) % room.players.length;
  const sb = room.players[(room.dealer + 1) % room.players.length];
  const bb = room.players[(room.dealer + 2) % room.players.length];
  const post = (p, amount) => { const v = Math.min(p.chips, amount); p.chips -= v; p.bet += v; room.pot += v; };
  post(sb, SMALL_BLIND); post(bb, BIG_BLIND);
  room.turn = nextActive(room, (room.dealer + 2) % room.players.length);
  emitRoom(room);
  room.players.forEach(p => io.to(p.id).emit("game:cards", p.cards));
}
function takeAction(room, player, action, amount) {
  if (room.phase === "waiting" || current(room)?.id !== player.id) throw new Error("还没轮到你");
  const toCall = Math.max(0, room.currentBet - player.bet);
  if (action === "fold") player.folded = true;
  else if (action === "check" && toCall === 0) player.acted = true;
  else if (action === "call") {
    const paid = Math.min(player.chips, toCall);
    player.chips -= paid; player.bet += paid; room.pot += paid; player.acted = true;
  } else if (action === "raise") {
    const target = Number(amount);
    if (!Number.isFinite(target) || target < room.currentBet + BIG_BLIND) throw new Error("加注额至少要比当前下注多一个大盲注");
    const needed = target - player.bet;
    if (needed > player.chips) throw new Error("筹码不足");
    player.chips -= needed; player.bet = target; room.pot += needed;
    room.currentBet = target;
    room.players.forEach(p => { if (p.id !== player.id) p.acted = false; });
    player.acted = true;
  } else throw new Error("无效操作");
  const alive = livePlayers(room);
  if (alive.length === 1) return finishRound(room);
  const allMatched = alive.every(p => p.acted || p.chips === 0) &&
    alive.every(p => p.bet === room.currentBet || p.chips === 0);
  if (allMatched) return finishRound(room);
  room.turn = nextActive(room, room.turn);
  emitRoom(room);
}
function viewFor(room, socketId) {
  const state = publicRoom(room);
  const me = room.players.find(p => p.id === socketId);
  state.myCards = me?.cards || [];
  state.myId = socketId;
  return state;
}

io.on("connection", socket => {
  socket.on("room:create", ({ name, teamMode }, cb) => {
    const code = id();
    const room = { code, owner: socket.id, players: [], phase: "waiting", community: [],
      pot: 0, currentBet: 0, turn: -1, dealer: -1, teamMode: !!teamMode };
    rooms.set(code, room);
    joinRoom(socket, room, name, cb);
  });
  socket.on("room:join", ({ code, name }, cb) => {
    const room = rooms.get(String(code || "").toUpperCase());
    if (!room) return cb?.({ error: "房间不存在" });
    joinRoom(socket, room, name, cb);
  });
  socket.on("game:start", cb => {
    const room = [...rooms.values()].find(r => r.players.some(p => p.id === socket.id));
    try {
      if (!room || room.owner !== socket.id) throw new Error("只有房主可以开始");
      if (room.phase !== "waiting") throw new Error("当前牌局尚未结束");
      startHand(room); cb?.({ ok: true });
    } catch (e) { cb?.({ error: e.message }); }
  });
  socket.on("game:action", ({ action, amount }, cb) => {
    const room = [...rooms.values()].find(r => r.players.some(p => p.id === socket.id));
    try {
      if (!room) throw new Error("你不在房间中");
      takeAction(room, room.players.find(p => p.id === socket.id), action, amount);
      cb?.({ ok: true });
    } catch (e) { cb?.({ error: e.message }); }
  });
  socket.on("disconnect", () => {
    for (const room of rooms.values()) {
      const p = room.players.find(x => x.id === socket.id);
      if (p) { p.connected = false; emitRoom(room); }
    }
  });
});
function joinRoom(socket, room, name, cb) {
  if (room.players.length >= MAX_PLAYERS) return cb?.({ error: "房间已满（最多 9 人）" });
  if (room.phase !== "waiting") return cb?.({ error: "牌局进行中，暂时不能加入" });
  const player = { id: socket.id, name: String(name || "玩家").slice(0, 16),
    chips: STARTING_CHIPS, bet: 0, folded: false, cards: [], acted: false,
    team: room.teamMode ? room.players.length % 2 : null, connected: true };
  room.players.push(player); socket.join(room.code);
  cb?.({ ok: true, code: room.code });
  socket.emit("room:state", viewFor(room, socket.id));
  emitRoom(room);
}
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Texas Team Poker running on http://localhost:${PORT}`));
