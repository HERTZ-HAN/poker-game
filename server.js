const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

// ─── 历史分数持久化存储 ───
const SCORES_FILE = path.join(__dirname, 'scores.json');
let globalScores = {};
if (fs.existsSync(SCORES_FILE)) {
  try { globalScores = JSON.parse(fs.readFileSync(SCORES_FILE, 'utf8')); } 
  catch (e) { console.error('读取分数文件失败', e); }
}
function saveScores() { fs.writeFileSync(SCORES_FILE, JSON.stringify(globalScores, null, 2)); }

// ─── 扑克牌与牌型评估逻辑 ───
const SUITS = ['♠','♥','♦','♣'];
const RANKS = ['2','3','4','5','6','7','8','9','10','J','Q','K','A'];
const RANK_VAL = {2:2,3:3,4:4,5:5,6:6,7:7,8:8,9:9,10:10,J:11,Q:12,K:13,A:14};

function makeDeck() {
  const d = [];
  for (const s of SUITS) for (const r of RANKS) d.push({ rank: r, suit: s });
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function getCombinations(arr, k) {
  if (k === 0) return [[]];
  if (!arr.length) return [];
  const [first, ...rest] = arr;
  return [...getCombinations(rest, k-1).map(c => [first,...c]), ...getCombinations(rest, k)];
}

function evalFive(cards) {
  const vals = cards.map(c => RANK_VAL[c.rank]).sort((a,b) => b-a);
  const suits = cards.map(c => c.suit);
  const isFlush = suits.every(s => s === suits[0]);
  const unique = [...new Set(vals)].sort((a,b) => b-a);
  let isStraight = false, straightHigh = 0;
  if (unique.length === 5) {
    if (unique[0] - unique[4] === 4) { isStraight = true; straightHigh = unique[0]; }
    if (unique[0]===14 && unique[1]===5 && unique[4]===2) { isStraight = true; straightHigh = 5; }
  }
  const counts = {};
  vals.forEach(v => counts[v] = (counts[v]||0)+1);
  const groups = Object.entries(counts).map(([v,c]) => ({val:+v,count:c}));
  groups.sort((a,b) => b.count-a.count || b.val-a.val);

  if (isFlush && isStraight && straightHigh===14) return {rank:9,name:'皇家同花顺',val:[14]};
  if (isFlush && isStraight) return {rank:8,name:'同花顺',val:[straightHigh]};
  if (groups[0].count===4) return {rank:7,name:'四条',val:[groups[0].val,groups[1].val]};
  if (groups[0].count===3 && groups[1].count===2) return {rank:6,name:'葫芦',val:[groups[0].val,groups[1].val]};
  if (isFlush) return {rank:5,name:'同花',val:vals};
  if (isStraight) return {rank:4,name:'顺子',val:[straightHigh]};
  if (groups[0].count===3) return {rank:3,name:'三条',val:[groups[0].val,...groups.slice(1).map(g=>g.val)]};
  if (groups[0].count===2 && groups[1].count===2) return {rank:2,name:'两对',val:[Math.max(groups[0].val,groups[1].val),Math.min(groups[0].val,groups[1].val),groups[2].val]};
  if (groups[0].count===2) return {rank:1,name:'一对',val:[groups[0].val,...groups.slice(1).map(g=>g.val)]};
  return {rank:0,name:'高牌',val:vals};
}

// ！！！修复点：找出确切的 5 张赢牌 ！！！
function evaluate(cards) {
  if (cards.length < 5) return {rank:0,name:'不足',val:[0], cards:[]};
  let best = null;
  let bestCards = [];
  for (const c of getCombinations(cards, 5)) {
    const r = evalFive(c);
    if (!best || compareHands(r, best) > 0) {
      best = r;
      bestCards = c; // 记录到底是哪5张牌凑成了最大牌型
    }
  }
  best.cards = bestCards; 
  return best;
}

function compareHands(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  for (let i = 0; i < Math.min(a.val.length, b.val.length); i++) {
    if (a.val[i] !== b.val[i]) return a.val[i] - b.val[i];
  }
  return 0;
}

// ─── AI 逻辑 ───
function aiDecision(player, community, currentBet, pot, bigBlind) {
  const toCall = currentBet - player.bet;
  const potOdds = toCall > 0 ? toCall / (pot + toCall) : 0;
  const bluff = Math.random();
  const bbMulti = currentBet / bigBlind; 

  if (community.length === 0) {
    const [c1, c2] = player.cards;
    const v1 = RANK_VAL[c1.rank], v2 = RANK_VAL[c2.rank];
    let str = Math.max(v1,v2)/14; 
    if (v1===v2) str += 0.4; 
    if (c1.suit===c2.suit) str += 0.1; 
    if (Math.abs(v1-v2)<=2 && v1!==v2) str += 0.1; 

    if (str > 1.0) {
      if (bbMulti > 15) return bluff > 0.5 ? {action:'allin'} : {action:'call'};
      if (bbMulti > 5) return bluff > 0.4 ? {action:'raise', amount: Math.min(currentBet+pot, player.chips+player.bet)} : {action:'call'};
      return {action:'raise',amount:Math.min(currentBet+bigBlind*3, player.chips+player.bet)};
    }
    if (toCall > 0) {
      if (str < 0.5) return {action:'fold'}; 
      if (bbMulti >= 3 && str < 0.7) return {action:'fold'}; 
      if (bbMulti >= 8 && str < 0.9) return {action:'fold'}; 
      return {action:'call'};
    }
    return bluff > 0.8 ? {action:'raise', amount: Math.min(currentBet+bigBlind*2, player.chips+player.bet)} : {action:'check'};
  }

  const ev = evaluate([...player.cards,...community]);
  const hr = ev ? ev.rank : 0;

  if (hr >= 3 || (hr === 2 && bluff > 0.3)) {
    if (bbMulti > 20 && hr < 4) return {action: 'call'}; 
    if (bluff > 0.5 && toCall < player.chips * 0.5) return {action:'raise',amount:Math.min(currentBet+pot,player.chips+player.bet)};
    return {action:'call'};
  }

  if (hr >= 1) {
    if (toCall === 0) return bluff > 0.8 ? {action:'raise',amount:Math.min(currentBet+bigBlind*2,player.chips+player.bet)} : {action:'check'};
    if (potOdds < 0.25 || bluff > 0.8) return {action:'call'}; 
    return {action:'fold'}; 
  }

  if (toCall === 0) return bluff > 0.85 ? {action:'raise',amount:Math.min(currentBet+bigBlind,player.chips+player.bet)} : {action:'check'};
  if (toCall <= player.chips * 0.05 && bluff > 0.8) return {action:'call'}; 
  return {action:'fold'}; 
}

const rooms = {};
function genRoomCode() { let code = Math.floor(100 + Math.random() * 900).toString(); return rooms[code] ? genRoomCode() : code; }

function createRoom(hostSocket, hostName, settings) {
  const code = genRoomCode();
  rooms[code] = {
    code, host: hostSocket.id, settings: { startChips: settings.startChips || 1000, bigBlind: settings.bigBlind || 20, aiCount: settings.aiCount || 0 },
    teachingMode: false,
    players: [{ id: hostSocket.id, name: hostName, isAI: false, chips: 0, cards: [], bet: 0, totalBet: 0, folded: false, allIn: false, active: false, seatIndex: 0 }],
    state: 'waiting', game: null,
  };
  hostSocket.join(code); return code;
}

function joinRoom(socket, code, name) {
  const room = rooms[code];
  if (!room) return { ok: false, msg: '房间不存在' };
  if (room.state !== 'waiting') return { ok: false, msg: '游戏已经开始' };
  if (room.players.length >= 8) return { ok: false, msg: '房间已满' };
  if (room.players.some(p => p.id === socket.id)) return { ok: false, msg: '你已在房间中' };

  room.players.push({ id: socket.id, name, isAI: false, chips: 0, cards: [], bet: 0, totalBet: 0, folded: false, allIn: false, active: false, seatIndex: room.players.length });
  socket.join(code); return { ok: true };
}

function startTurnTimer(roomCode) {
  const room = rooms[roomCode]; if (!room || !room.game) return;
  const g = room.game; const ps = room.players;
  if (g.turnTimer) { clearTimeout(g.turnTimer); g.turnTimer = null; }
  g.turnEndTime = 0;
  if (g.activePlayer < 0 || g.showdown) return;
  const p = ps.find(pp => pp.seatIndex === g.activePlayer);

  if (p && !p.isAI) {
    g.turnEndTime = Date.now() + 20000;
    g.turnTimer = setTimeout(() => {
      if (!rooms[roomCode] || rooms[roomCode].game !== g) return;
      const toCall = g.currentBet - p.bet;
      processAction(roomCode, p.id, toCall === 0 ? 'check' : 'fold', 0);
    }, 20000);
  }
}
function clearTurnTimer(g) { if (g && g.turnTimer) { clearTimeout(g.turnTimer); g.turnTimer = null; } if (g) g.turnEndTime = 0; }

function startGame(roomCode) {
  const room = rooms[roomCode]; if (!room) return;
  const aiNames = ['AI-Alice','AI-Bob','AI-Carol','AI-Dave','AI-Eve','AI-Frank','AI-Grace'];
  for (let i = 0; i < room.settings.aiCount && room.players.length < 8; i++) {
    room.players.push({ id: `ai_${i}_${roomCode}`, name: aiNames[i] || `AI-${i}`, isAI: true, chips: 0, cards: [], bet: 0, totalBet: 0, folded: false, allIn: false, active: false, seatIndex: room.players.length });
  }
  room.players.forEach(p => { p.chips = room.settings.startChips; p.active = true; });
  room.state = 'playing';
  room.game = { deck: [], community: [], pot: 0, currentBet: 0, phase: 'preflop', dealer: -1, activePlayer: -1, roundNum: 0, showdown: false, winners: [], acted: new Set(), lastRaiser: -1, log: [], fastForward: false, turnTimer: null, turnEndTime: 0 };
  startRound(roomCode);
}

function startRound(roomCode) {
  const room = rooms[roomCode]; if (!room || !room.game) return;
  const g = room.game; const ps = room.players; const bb = room.settings.bigBlind; const sb = bb / 2;

  const alive = ps.filter(p => p.active);
  if (alive.length < 2) { endGame(roomCode, alive[0] ? `${alive[0].name} 赢得了全部筹码！` : '游戏结束'); return; }
  if (!alive.some(p => !p.isAI)) { endGame(roomCode, '所有真人玩家已出局，游戏结束！'); return; }

  const deck = makeDeck(); clearTurnTimer(g);
  g.deck = deck; g.community = []; g.pot = 0; g.currentBet = bb; g.phase = 'preflop'; g.showdown = false;
  g.winners = []; g.acted = new Set(); g.lastRaiser = -1; g.log = []; g.roundNum++; g.fastForward = false;

  ps.forEach(p => { p.cards = []; p.bet = 0; p.totalBet = 0; p.folded = !p.active; p.allIn = false; });

  let d = g.dealer; do { d = (d + 1) % ps.length; } while (!ps[d].active);
  if (g.roundNum === 1) d = alive[0].seatIndex; g.dealer = d;

  let di = 0;
  for (let r = 0; r < 2; r++) for (const p of ps) if (p.active) p.cards.push(deck[di++]);
  g.deck = deck.slice(di);

  const aliveIds = alive.map(p => p.seatIndex);
  const dIdx = aliveIds.indexOf(d);
  const sbSeat = aliveIds[(dIdx + 1) % aliveIds.length];
  const bbSeat = aliveIds[(dIdx + 2) % aliveIds.length];

  const sbPlayer = ps[sbSeat]; const sbAmt = Math.min(sb, sbPlayer.chips);
  sbPlayer.chips -= sbAmt; sbPlayer.bet = sbAmt; sbPlayer.totalBet = sbAmt;
  if (sbPlayer.chips === 0) sbPlayer.allIn = true; g.pot += sbAmt;

  const bbPlayer = ps[bbSeat]; const bbAmt = Math.min(bb, bbPlayer.chips);
  bbPlayer.chips -= bbAmt; bbPlayer.bet = bbAmt; bbPlayer.totalBet = bbAmt;
  if (bbPlayer.chips === 0) bbPlayer.allIn = true; g.pot += bbAmt;

  g.lastRaiser = bbSeat; g.activePlayer = aliveIds[(dIdx + 3) % aliveIds.length];
  g.log.push(`── 第 ${g.roundNum} 局 ──`); g.log.push(`${sbPlayer.name} 小盲 ${sbAmt}`); g.log.push(`${bbPlayer.name} 大盲 ${bbAmt}`);

  startTurnTimer(roomCode); broadcastState(roomCode); scheduleAI(roomCode);
}

function broadcastState(roomCode) {
  const room = rooms[roomCode]; if (!room) return;
  const g = room.game; const ps = room.players;
  for (const p of ps) {
    if (p.isAI) continue;
    const state = {
      isHost: room.host === p.id,
      players: ps.map(pp => ({
        id: pp.id, name: pp.name, isAI: pp.isAI, chips: pp.chips, bet: pp.bet, folded: pp.folded, allIn: pp.allIn, active: pp.active, seatIndex: pp.seatIndex,
        cards: (pp.id === p.id || (g && g.showdown && !pp.folded)) ? pp.cards : (pp.cards.length > 0 ? [{},{}] : []), isMe: pp.id === p.id,
      })),
      community: g ? g.community : [], pot: g ? g.pot + ps.reduce((s, pp) => s + pp.bet, 0) : 0, currentBet: g ? g.currentBet : 0, phase: g ? g.phase : 'waiting', dealer: g ? g.dealer : -1, activePlayer: g ? g.activePlayer : -1, showdown: g ? g.showdown : false,
      winners: g ? g.winners.map(w => ({ id: w.id, name: w.name, handName: w.handName, winAmount: w.winAmount, winningCards: w.winningCards })) : [],
      roundNum: g ? g.roundNum : 0, log: g ? g.log.slice(-20) : [], myId: p.id, bigBlind: room.settings.bigBlind, turnEndTime: g ? g.turnEndTime : 0, teachingMode: room.teachingMode, startChips: room.settings.startChips
    };
    io.to(p.id).emit('gameState', state); 
  }
}

function scheduleAI(roomCode) {
  const room = rooms[roomCode]; if (!room || !room.game) return;
  const g = room.game; const ps = room.players;
  if (g.activePlayer < 0 || g.showdown) return;
  const p = ps.find(pp => pp.seatIndex === g.activePlayer); if (!p || !p.isAI) return;
  const humansActing = ps.filter(pp => !pp.isAI && pp.active && !pp.folded && !pp.allIn);
  if (humansActing.length === 0) g.fastForward = true;
  const delay = g.fastForward ? 50 : (1000 + Math.random() * 1500);
  setTimeout(() => {
    if (!rooms[roomCode] || rooms[roomCode].game !== g) return;
    const decision = aiDecision(p, g.community, g.currentBet, g.pot, room.settings.bigBlind);
    processAction(roomCode, p.id, decision.action, decision.amount || 0);
  }, delay);
}

function processAction(roomCode, playerId, action, amount) {
  const room = rooms[roomCode]; if (!room || !room.game) return;
  const g = room.game; const ps = room.players;
  const pIdx = ps.findIndex(p => p.id === playerId);
  if (pIdx < 0 || g.activePlayer !== ps[pIdx].seatIndex) return;

  clearTurnTimer(g); const cp = ps[pIdx];

  switch (action) {
    case 'fold': cp.folded = true; g.log.push(`${cp.name} 弃牌`); break;
    case 'check': g.log.push(`${cp.name} 过牌`); break;
    case 'call': { const tc = Math.min(g.currentBet - cp.bet, cp.chips); cp.chips -= tc; g.pot += tc; cp.bet += tc; cp.totalBet += tc; if (cp.chips === 0) cp.allIn = true; g.log.push(`${cp.name} ${cp.allIn ? '全下' : `跟注 ${tc}`}`); break; }
    case 'raise': { const rt = Math.min(amount, cp.chips + cp.bet); const cost = rt - cp.bet; cp.chips -= cost; g.pot += cost; cp.bet = rt; cp.totalBet += cost; g.currentBet = rt; if (cp.chips === 0) cp.allIn = true; g.lastRaiser = pIdx; g.acted = new Set([pIdx]); g.log.push(`${cp.name} ${cp.allIn ? '全下' : `加注到 ${rt}`}`); break; }
    case 'allin': { const a = cp.chips; g.pot += a; cp.totalBet += a; cp.bet += a; cp.chips = 0; cp.allIn = true; if (cp.bet > g.currentBet) { g.currentBet = cp.bet; g.lastRaiser = pIdx; g.acted = new Set([pIdx]); } g.log.push(`${cp.name} 全下 ${cp.bet}`); break; }
  }

  if (action !== 'raise') g.acted.add(pIdx); if (action === 'allin') g.acted.add(pIdx);
  if (!g.fastForward) io.to(roomCode).emit('actionSound', action);

  const alive = ps.filter(p => p.active && !p.folded);
  if (alive.length <= 1) { g.activePlayer = -1; broadcastState(roomCode); setTimeout(() => { if (rooms[roomCode] && rooms[roomCode].game === g) resolveShowdown(roomCode); }, g.fastForward ? 50 : 600); return; }

  const canAct = ps.filter(p => p.active && !p.folded && !p.allIn);
  const bettingDone = canAct.length === 0 || canAct.every(p => g.acted.has(p.seatIndex) && p.bet === g.currentBet);

  if (bettingDone) { g.activePlayer = -1; broadcastState(roomCode); setTimeout(() => { if (rooms[roomCode] && rooms[roomCode].game === g) advancePhase(roomCode); }, g.fastForward ? 50 : 800); return; }

  let next = pIdx;
  for (let i = 0; i < ps.length; i++) { next = (next + 1) % ps.length; if (ps[next].active && !ps[next].folded && !ps[next].allIn) break; }
  g.activePlayer = ps[next].seatIndex; startTurnTimer(roomCode); broadcastState(roomCode); scheduleAI(roomCode);
}

function advancePhase(roomCode) {
  const room = rooms[roomCode]; if (!room || !room.game) return;
  const g = room.game; const ps = room.players;
  const alive = ps.filter(p => p.active && !p.folded);
  if (alive.length <= 1) { resolveShowdown(roomCode); return; }

  ps.forEach(p => { p.bet = 0; }); g.currentBet = 0; g.acted = new Set(); g.lastRaiser = -1;
  const PHASE_NAMES = { preflop:'翻牌前', flop:'翻牌', turn:'转牌', river:'河牌' };

  if (g.phase === 'preflop') { g.community.push(g.deck.shift(), g.deck.shift(), g.deck.shift()); g.phase = 'flop'; }
  else if (g.phase === 'flop') { g.community.push(g.deck.shift()); g.phase = 'turn'; }
  else if (g.phase === 'turn') { g.community.push(g.deck.shift()); g.phase = 'river'; }
  else { resolveShowdown(roomCode); return; }

  g.log.push(`── ${PHASE_NAMES[g.phase]} ──`);
  let first = -1;
  for (let i = 1; i <= ps.length; i++) { const idx = (g.dealer + i) % ps.length; if (ps[idx].active && !ps[idx].folded && !ps[idx].allIn) { first = ps[idx].seatIndex; break; } }
  g.activePlayer = first;
  if (!g.fastForward) io.to(roomCode).emit('actionSound', 'cardFlip');

  startTurnTimer(roomCode); broadcastState(roomCode);
  if (first === -1) { setTimeout(() => { if(rooms[roomCode] && rooms[roomCode].game === g) resolveShowdown(roomCode); }, g.fastForward ? 50 : 1000); } 
  else { scheduleAI(roomCode); }
}

function resolveShowdown(roomCode) {
  const room = rooms[roomCode]; if (!room || !room.game) return;
  const g = room.game; const ps = room.players;
  clearTurnTimer(g);
  while (g.community.length < 5) g.community.push(g.deck.shift());
  const alive = ps.filter(p => p.active && !p.folded);
  const totalPot = ps.reduce((s, p) => s + p.totalBet, 0);
  g.showdown = true; g.phase = 'showdown'; g.activePlayer = -1;

  if (alive.length === 1) {
    const w = alive[0]; w.chips += totalPot; g.pot = 0;
    // 不战而胜无需高亮牌
    g.winners = [{ id: w.id, name: w.name, handName: '其他人弃牌', winAmount: totalPot, winningCards: [] }];
    g.log.push(`${w.name} 赢得 ${totalPot} (其他人弃牌)`);
  } else {
    const evals = alive.map(p => ({ ...p, eval: evaluate([...p.cards, ...g.community]) }));
    evals.sort((a, b) => -compareHands(a.eval, b.eval));
    const best = evals[0].eval;
    const wGroup = evals.filter(e => compareHands(e.eval, best) === 0);
    const share = Math.floor(totalPot / wGroup.length);

    g.winners = [];
    wGroup.forEach((w, i) => {
      const amt = i === 0 ? totalPot - share * (wGroup.length - 1) : share;
      const pp = ps.find(p => p.id === w.id); if (pp) pp.chips += amt;
      // ！！！下发构成最大牌型的 5 张牌！！！
      g.winners.push({ id: w.id, name: w.name, handName: w.eval.name, winAmount: amt, winningCards: w.eval.cards });
      g.log.push(`${w.name} 赢得 ${amt} (${w.eval.name})`);
    });
    g.pot = 0;
  }

  ps.forEach(p => { if (p.chips <= 0) p.active = false; }); ps.forEach(p => { p.bet = 0; });
  io.to(roomCode).emit('actionSound', 'win');
  const aliveAfter = ps.filter(p => p.active); const humansAlive = aliveAfter.filter(p => !p.isAI);
  if (aliveAfter.length < 2 || humansAlive.length === 0) {
    const msg = humansAlive.length === 0 ? '所有真人玩家已出局，游戏结束！' : (aliveAfter[0] ? `${aliveAfter[0].name} 赢得了全部筹码！` : '游戏结束');
    broadcastState(roomCode);
    setTimeout(() => { if(rooms[roomCode] && rooms[roomCode].game === g) endGame(roomCode, msg); }, 2000);
    return;
  }
  broadcastState(roomCode);
}

function endGame(roomCode, msg) {
  const room = rooms[roomCode]; if (!room) return;
  room.players.forEach(p => {
    if (!globalScores[p.name]) globalScores[p.name] = { score: 0, isAI: p.isAI };
    const netProfit = p.chips - room.settings.startChips;
    globalScores[p.name].score += netProfit; globalScores[p.name].isAI = p.isAI;
  });
  saveScores();
  const scoreboard = room.players.sort((a, b) => b.chips - a.chips).map(p => ({ name: p.name, chips: p.chips, isAI: p.isAI }));
  io.to(roomCode).emit('gameOver', { message: msg, scoreboard });
}

io.on('connection', (socket) => {
  let currentRoom = null;
  socket.on('getLeaderboard', () => {
    const sorted = Object.entries(globalScores).map(([name, data]) => ({ name, score: data.score || data, isAI: data.isAI || false })).sort((a, b) => b.score - a.score);
    socket.emit('leaderboardData', sorted);
  });
  socket.on('createRoom', ({ name, settings }, cb) => { const code = createRoom(socket, name, settings); currentRoom = code; cb({ ok: true, code, players: rooms[code].players.map(p => ({ name: p.name, isAI: p.isAI, id: p.id })) }); });
  socket.on('joinRoom', ({ code, name }, cb) => { const res = joinRoom(socket, code, name); if (res.ok) { currentRoom = code; const room = rooms[code]; const playerList = room.players.map(p => ({ name: p.name, isAI: p.isAI, id: p.id })); cb({ ok: true, players: playerList }); io.to(code).emit('playerJoined', { players: playerList }); } else cb(res); });
  socket.on('startGame', () => { if (!currentRoom || !rooms[currentRoom]) return; if (rooms[currentRoom].host !== socket.id) { socket.emit('gameError', '只有房主可以开始游戏'); return; } const room = rooms[currentRoom]; if (room.players.filter(p => !p.isAI).length + room.settings.aiCount < 2) { socket.emit('gameError', '至少需要 2 名玩家（含 AI）才能开始游戏！'); return; } startGame(currentRoom); });
  socket.on('action', ({ action, amount }) => { if (!currentRoom || !rooms[currentRoom]) return; processAction(currentRoom, socket.id, action, amount); });
  socket.on('nextRound', () => { if (!currentRoom || !rooms[currentRoom]) return; const room = rooms[currentRoom]; if (room.game && room.game.showdown) startRound(currentRoom); });
  socket.on('toggleTeachingMode', () => {
    if (!currentRoom || !rooms[currentRoom]) return;
    const room = rooms[currentRoom];
    if (room.host !== socket.id) return;
    room.teachingMode = !room.teachingMode;
    if (room.state === 'playing') broadcastState(currentRoom);
    else io.to(currentRoom).emit('teachingModeChanged', room.teachingMode);
  });
  socket.on('forceEndGame', () => { if (!currentRoom || !rooms[currentRoom]) return; const room = rooms[currentRoom]; const humanCount = room.players.filter(p => !p.isAI && p.active).length; if (humanCount <= 1 || room.host === socket.id) { clearTurnTimer(room.game); room.game = null; room.state = 'waiting'; endGame(currentRoom, '对局已手动结束'); } });
  socket.on('leaveRoom', () => handleLeave(socket));
  socket.on('disconnect', () => handleLeave(socket));
  function handleLeave(sock) {
    if (!currentRoom || !rooms[currentRoom]) return; const room = rooms[currentRoom]; const pIdx = room.players.findIndex(p => p.id === sock.id); if (pIdx < 0) return;
    room.players[pIdx].active = false; room.players[pIdx].folded = true;
    if (room.host === sock.id) { const nextHuman = room.players.find(p => !p.isAI && p.id !== sock.id && p.active !== false); if (nextHuman) { room.host = nextHuman.id; } else { io.to(currentRoom).emit('roomClosed'); delete rooms[currentRoom]; currentRoom = null; return; } }
    if (room.state === 'waiting') room.players.splice(pIdx, 1); sock.leave(currentRoom); io.to(currentRoom).emit('playerLeft', { playerId: sock.id });
    if (room.game) { const aliveHumans = room.players.filter(p => !p.isAI && p.active); if (aliveHumans.length === 0) endGame(currentRoom, '所有真人玩家已离开，游戏结束！'); else if (room.game.activePlayer === room.players[pIdx].seatIndex) processAction(currentRoom, sock.id, 'fold', 0); else broadcastState(currentRoom); }
    currentRoom = null;
  }
});
const PORT = process.env.PORT || 3000; server.listen(PORT, '0.0.0.0', () => { console.log(`\n  ♠ 德州扑克服务器已启动\n  ♥ 地址: http://localhost:${PORT}\n`); });