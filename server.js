const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

// ─── Card & Deck ─────────────────────────────────────────────────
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

// ─── Hand Evaluation ─────────────────────────────────────────────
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

function evaluate(cards) {
  if (cards.length < 5) return {rank:0,name:'不足',val:[0]};
  let best = null;
  for (const c of getCombinations(cards, 5)) {
    const r = evalFive(c);
    if (!best || compareHands(r, best) > 0) best = r;
  }
  return best;
}

function compareHands(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  for (let i = 0; i < Math.min(a.val.length, b.val.length); i++) {
    if (a.val[i] !== b.val[i]) return a.val[i] - b.val[i];
  }
  return 0;
}

// ─── AI Decision ─────────────────────────────────────────────────
function aiDecision(player, community, currentBet, pot, bigBlind) {
  const toCall = currentBet - player.bet;
  const potOdds = toCall > 0 ? toCall / (pot + toCall) : 0;

  if (community.length === 0) {
    const [c1, c2] = player.cards;
    const v1 = RANK_VAL[c1.rank], v2 = RANK_VAL[c2.rank];
    let str = Math.max(v1,v2)/14;
    if (v1===v2) str += 0.3;
    if (c1.suit===c2.suit) str += 0.1;
    if (Math.abs(v1-v2)<=2 && v1!==v2) str += 0.05;
    if (str > 0.85) return {action:'raise',amount:Math.min(currentBet+bigBlind*3, player.chips+player.bet)};
    if (str > 0.55 || toCall===0) return toCall===0 ? {action:'check'} : {action:'call'};
    if (toCall <= player.chips*0.05) return {action:'call'};
    return {action:'fold'};
  }

  const ev = evaluate([...player.cards,...community]);
  const hr = ev ? ev.rank : 0;
  const bluff = Math.random();
  if (hr >= 5) return {action:'raise',amount:Math.min(currentBet+Math.floor(pot*0.75),player.chips+player.bet)};
  if (hr >= 3) return {action:'raise',amount:Math.min(currentBet+bigBlind*2,player.chips+player.bet)};
  if (hr >= 1) {
    if (toCall===0) return bluff>0.6 ? {action:'raise',amount:Math.min(currentBet+bigBlind,player.chips+player.bet)} : {action:'check'};
    return potOdds<0.35 ? {action:'call'} : (bluff>0.7 ? {action:'call'} : {action:'fold'});
  }
  if (toCall===0) return bluff>0.85 ? {action:'raise',amount:Math.min(currentBet+bigBlind,player.chips+player.bet)} : {action:'check'};
  if (toCall<=player.chips*0.03 && bluff>0.5) return {action:'call'};
  return {action:'fold'};
}

// ─── Room Management ─────────────────────────────────────────────
const rooms = {};

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random()*chars.length)];
  return rooms[code] ? genRoomCode() : code;
}

function createRoom(hostSocket, hostName, settings) {
  const code = genRoomCode();
  rooms[code] = {
    code,
    host: hostSocket.id,
    settings: {
      startChips: settings.startChips || 1000,
      bigBlind: settings.bigBlind || 20,
      aiCount: settings.aiCount || 0,
    },
    players: [{
      id: hostSocket.id,
      name: hostName,
      isAI: false,
      chips: 0, cards: [], bet: 0, totalBet: 0,
      folded: false, allIn: false, active: false, seatIndex: 0,
    }],
    state: 'waiting', // waiting | playing
    game: null,
  };
  hostSocket.join(code);
  return code;
}

function joinRoom(socket, code, name) {
  const room = rooms[code];
  if (!room) return { ok: false, msg: '房间不存在' };
  if (room.state !== 'waiting') return { ok: false, msg: '游戏已经开始' };
  if (room.players.length >= 8) return { ok: false, msg: '房间已满(最多8人)' };
  if (room.players.some(p => p.id === socket.id)) return { ok: false, msg: '你已在房间中' };

  room.players.push({
    id: socket.id, name, isAI: false,
    chips: 0, cards: [], bet: 0, totalBet: 0,
    folded: false, allIn: false, active: false,
    seatIndex: room.players.length,
  });
  socket.join(code);
  return { ok: true };
}

// ─── Game Logic ──────────────────────────────────────────────────
function startGame(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;

  // Add AI players
  const aiNames = ['AI-Alice','AI-Bob','AI-Carol','AI-Dave','AI-Eve','AI-Frank','AI-Grace'];
  for (let i = 0; i < room.settings.aiCount && room.players.length < 8; i++) {
    room.players.push({
      id: `ai_${i}_${roomCode}`,
      name: aiNames[i] || `AI-${i}`,
      isAI: true,
      chips: 0, cards: [], bet: 0, totalBet: 0,
      folded: false, allIn: false, active: false,
      seatIndex: room.players.length,
    });
  }

  // Init chips
  room.players.forEach(p => {
    p.chips = room.settings.startChips;
    p.active = true;
  });

  room.state = 'playing';
  room.game = {
    deck: [], community: [], pot: 0, currentBet: 0,
    phase: 'preflop', dealer: -1, activePlayer: -1,
    roundNum: 0, showdown: false, winners: [],
    acted: new Set(), lastRaiser: -1, log: [],
  };

  startRound(roomCode);
}

function startRound(roomCode) {
  const room = rooms[roomCode];
  if (!room || !room.game) return;
  const g = room.game;
  const ps = room.players;
  const bb = room.settings.bigBlind;
  const sb = bb / 2;

  const alive = ps.filter(p => p.active);
  if (alive.length < 2) {
    endGame(roomCode, alive[0] ? `${alive[0].name} 赢得了全部筹码！` : '游戏结束');
    return;
  }
  // Check if all humans out
  if (!alive.some(p => !p.isAI)) {
    endGame(roomCode, '所有真人玩家已出局，游戏结束！');
    return;
  }

  // Reset
  const deck = makeDeck();
  g.deck = deck;
  g.community = [];
  g.pot = 0;
  g.currentBet = bb;
  g.phase = 'preflop';
  g.showdown = false;
  g.winners = [];
  g.acted = new Set();
  g.lastRaiser = -1;
  g.log = [];
  g.roundNum++;

  ps.forEach(p => {
    p.cards = [];
    p.bet = 0;
    p.totalBet = 0;
    p.folded = !p.active;
    p.allIn = false;
  });

  // Advance dealer
  let d = g.dealer;
  do { d = (d + 1) % ps.length; } while (!ps[d].active);
  if (g.roundNum === 1) d = alive[0].seatIndex;
  g.dealer = d;

  // Deal
  let di = 0;
  for (let r = 0; r < 2; r++) {
    for (const p of ps) {
      if (p.active) p.cards.push(deck[di++]);
    }
  }
  g.deck = deck.slice(di);

  // Blinds
  const aliveIds = alive.map(p => p.seatIndex);
  const dIdx = aliveIds.indexOf(d);
  const sbSeat = aliveIds[(dIdx + 1) % aliveIds.length];
  const bbSeat = aliveIds[(dIdx + 2) % aliveIds.length];

  const sbPlayer = ps[sbSeat];
  const sbAmt = Math.min(sb, sbPlayer.chips);
  sbPlayer.chips -= sbAmt; sbPlayer.bet = sbAmt; sbPlayer.totalBet = sbAmt;
  if (sbPlayer.chips === 0) sbPlayer.allIn = true;
  g.pot += sbAmt;

  const bbPlayer = ps[bbSeat];
  const bbAmt = Math.min(bb, bbPlayer.chips);
  bbPlayer.chips -= bbAmt; bbPlayer.bet = bbAmt; bbPlayer.totalBet = bbAmt;
  if (bbPlayer.chips === 0) bbPlayer.allIn = true;
  g.pot += bbAmt;

  g.lastRaiser = bbSeat;
  g.activePlayer = aliveIds[(dIdx + 3) % aliveIds.length];

  g.log.push(`── 第 ${g.roundNum} 局 ──`);
  g.log.push(`${sbPlayer.name} 小盲 ${sbAmt}`);
  g.log.push(`${bbPlayer.name} 大盲 ${bbAmt}`);

  broadcastState(roomCode);
  scheduleAI(roomCode);
}

function broadcastState(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;
  const g = room.game;
  const ps = room.players;

  // Send personalized state to each human player
  for (const p of ps) {
    if (p.isAI) continue;
    const socket = io.sockets.sockets.get(p.id);
    if (!socket) continue;

    const state = {
      players: ps.map(pp => ({
        id: pp.id,
        name: pp.name,
        isAI: pp.isAI,
        chips: pp.chips,
        bet: pp.bet,
        folded: pp.folded,
        allIn: pp.allIn,
        active: pp.active,
        seatIndex: pp.seatIndex,
        // Only send cards if: it's yourself, or it's showdown & not folded
        cards: (pp.id === p.id || (g.showdown && !pp.folded)) ? pp.cards : (pp.cards.length > 0 ? [{},{} ] : []),
        isMe: pp.id === p.id,
      })),
      community: g.community,
      pot: g.pot + ps.reduce((s, pp) => s + pp.bet, 0),
      currentBet: g.currentBet,
      phase: g.phase,
      dealer: g.dealer,
      activePlayer: g.activePlayer,
      showdown: g.showdown,
      winners: g.winners.map(w => ({ id: w.id, name: w.name, handName: w.handName, winAmount: w.winAmount })),
      roundNum: g.roundNum,
      log: g.log.slice(-20),
      myId: p.id,
      bigBlind: room.settings.bigBlind,
    };
    socket.emit('gameState', state);
  }
}

function scheduleAI(roomCode) {
  const room = rooms[roomCode];
  if (!room || !room.game) return;
  const g = room.game;
  const ps = room.players;

  if (g.activePlayer < 0 || g.showdown) return;
  const p = ps[g.activePlayer];
  if (!p || !p.isAI) return;

  setTimeout(() => {
    if (!rooms[roomCode] || rooms[roomCode].game !== g) return;
    const decision = aiDecision(p, g.community, g.currentBet, g.pot, room.settings.bigBlind);
    processAction(roomCode, p.id, decision.action, decision.amount || 0);
  }, 1000 + Math.random() * 1500);
}

function processAction(roomCode, playerId, action, amount) {
  const room = rooms[roomCode];
  if (!room || !room.game) return;
  const g = room.game;
  const ps = room.players;
  const bb = room.settings.bigBlind;

  const pIdx = ps.findIndex(p => p.id === playerId);
  if (pIdx < 0) return;
  // Verify it's this player's turn (or allow if it's AI being scheduled)
  if (g.activePlayer !== pIdx && !ps[pIdx].isAI) return;
  if (g.activePlayer !== pIdx) return;

  const cp = ps[pIdx];

  switch (action) {
    case 'fold':
      cp.folded = true;
      g.log.push(`${cp.name} 弃牌`);
      break;
    case 'check':
      g.log.push(`${cp.name} 过牌`);
      break;
    case 'call': {
      const tc = Math.min(g.currentBet - cp.bet, cp.chips);
      cp.chips -= tc; g.pot += tc; cp.bet += tc; cp.totalBet += tc;
      if (cp.chips === 0) cp.allIn = true;
      g.log.push(`${cp.name} ${cp.allIn ? '全下' : `跟注 ${tc}`}`);
      break;
    }
    case 'raise': {
      const rt = Math.min(amount, cp.chips + cp.bet);
      const cost = rt - cp.bet;
      cp.chips -= cost; g.pot += cost; cp.bet = rt; cp.totalBet += cost;
      g.currentBet = rt;
      if (cp.chips === 0) cp.allIn = true;
      g.lastRaiser = pIdx;
      g.acted = new Set([pIdx]);
      g.log.push(`${cp.name} ${cp.allIn ? '全下' : `加注到 ${rt}`}`);
      break;
    }
    case 'allin': {
      const a = cp.chips;
      g.pot += a; cp.totalBet += a; cp.bet += a; cp.chips = 0; cp.allIn = true;
      if (cp.bet > g.currentBet) {
        g.currentBet = cp.bet;
        g.lastRaiser = pIdx;
        g.acted = new Set([pIdx]);
      }
      g.log.push(`${cp.name} 全下 ${cp.bet}`);
      break;
    }
    default: return;
  }

  if (action !== 'raise') g.acted.add(pIdx);
  if (action === 'allin') g.acted.add(pIdx);

  // Emit action sound event
  io.to(roomCode).emit('actionSound', action);

  // Check if only one player left
  const alive = ps.filter(p => p.active && !p.folded);
  if (alive.length <= 1) {
    g.activePlayer = -1;
    broadcastState(roomCode);
    setTimeout(() => resolveShowdown(roomCode), 600);
    return;
  }

  // Check betting complete
  const canAct = ps.filter(p => p.active && !p.folded && !p.allIn);
  const bettingDone = canAct.length === 0 || canAct.every(p => g.acted.has(p.seatIndex) && p.bet === g.currentBet);

  if (bettingDone) {
    g.activePlayer = -1;
    broadcastState(roomCode);
    setTimeout(() => advancePhase(roomCode), 800);
    return;
  }

  // Next player
  let next = pIdx;
  for (let i = 0; i < ps.length; i++) {
    next = (next + 1) % ps.length;
    if (ps[next].active && !ps[next].folded && !ps[next].allIn) break;
  }
  g.activePlayer = next;

  broadcastState(roomCode);
  scheduleAI(roomCode);
}

function advancePhase(roomCode) {
  const room = rooms[roomCode];
  if (!room || !room.game) return;
  const g = room.game;
  const ps = room.players;
  const bb = room.settings.bigBlind;

  const alive = ps.filter(p => p.active && !p.folded);
  if (alive.length <= 1) { resolveShowdown(roomCode); return; }

  // Reset bets
  ps.forEach(p => { p.bet = 0; });
  g.currentBet = 0;
  g.acted = new Set();
  g.lastRaiser = -1;

  const PHASE_NAMES = { preflop:'翻牌前', flop:'翻牌', turn:'转牌', river:'河牌' };

  if (g.phase === 'preflop') {
    g.community.push(g.deck.shift(), g.deck.shift(), g.deck.shift());
    g.phase = 'flop';
  } else if (g.phase === 'flop') {
    g.community.push(g.deck.shift());
    g.phase = 'turn';
  } else if (g.phase === 'turn') {
    g.community.push(g.deck.shift());
    g.phase = 'river';
  } else {
    resolveShowdown(roomCode);
    return;
  }

  g.log.push(`── ${PHASE_NAMES[g.phase]} ──`);

  // Find first active player after dealer
  let first = -1;
  for (let i = 1; i <= ps.length; i++) {
    const idx = (g.dealer + i) % ps.length;
    if (ps[idx].active && !ps[idx].folded && !ps[idx].allIn) { first = idx; break; }
  }

  g.activePlayer = first;
  io.to(roomCode).emit('actionSound', 'cardFlip');
  broadcastState(roomCode);

  if (first === -1) {
    setTimeout(() => resolveShowdown(roomCode), 1000);
  } else {
    scheduleAI(roomCode);
  }
}

function resolveShowdown(roomCode) {
  const room = rooms[roomCode];
  if (!room || !room.game) return;
  const g = room.game;
  const ps = room.players;

  // Fill community to 5
  while (g.community.length < 5) g.community.push(g.deck.shift());

  const alive = ps.filter(p => p.active && !p.folded);
  const totalPot = ps.reduce((s, p) => s + p.totalBet, 0);

  g.showdown = true;
  g.phase = 'showdown';
  g.activePlayer = -1;

  if (alive.length === 1) {
    const w = alive[0];
    w.chips += totalPot;
    g.pot = 0;
    g.winners = [{ id: w.id, name: w.name, handName: '其他人弃牌', winAmount: totalPot }];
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
      const pp = ps.find(p => p.id === w.id);
      if (pp) pp.chips += amt;
      g.winners.push({ id: w.id, name: w.name, handName: w.eval.name, winAmount: amt });
      g.log.push(`${w.name} 赢得 ${amt} (${w.eval.name})`);
    });
    g.pot = 0;
  }

  // Eliminate busted players
  ps.forEach(p => { if (p.chips <= 0) p.active = false; });
  // Reset bets for display
  ps.forEach(p => { p.bet = 0; });

  io.to(roomCode).emit('actionSound', 'win');

  // Check game end
  const aliveAfter = ps.filter(p => p.active);
  const humansAlive = aliveAfter.filter(p => !p.isAI);

  if (aliveAfter.length < 2 || humansAlive.length === 0) {
    const msg = humansAlive.length === 0
      ? '所有真人玩家已出局，游戏结束！'
      : (aliveAfter[0] ? `${aliveAfter[0].name} 赢得了全部筹码！` : '游戏结束');
    broadcastState(roomCode);
    setTimeout(() => endGame(roomCode, msg), 2000);
    return;
  }

  broadcastState(roomCode);
}

function endGame(roomCode, msg) {
  const room = rooms[roomCode];
  if (!room) return;
  const scoreboard = room.players
    .sort((a, b) => b.chips - a.chips)
    .map(p => ({ name: p.name, chips: p.chips, isAI: p.isAI }));
  io.to(roomCode).emit('gameOver', { message: msg, scoreboard });
}

// ─── Socket Events ───────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`连接: ${socket.id}`);
  let currentRoom = null;

  socket.on('createRoom', ({ name, settings }, cb) => {
    const code = createRoom(socket, name, settings);
    currentRoom = code;
    cb({ ok: true, code, players: rooms[code].players.map(p => ({ name: p.name, isAI: p.isAI, id: p.id })) });
    console.log(`${name} 创建房间 ${code}`);
  });

  socket.on('joinRoom', ({ code, name }, cb) => {
    const upper = (code || '').toUpperCase().trim();
    const res = joinRoom(socket, upper, name);
    if (res.ok) {
      currentRoom = upper;
      const room = rooms[upper];
      const playerList = room.players.map(p => ({ name: p.name, isAI: p.isAI, id: p.id }));
      cb({ ok: true, players: playerList });
      io.to(upper).emit('playerJoined', { players: playerList });
      console.log(`${name} 加入房间 ${upper}`);
    } else {
      cb(res);
    }
  });

  socket.on('startGame', () => {
    if (!currentRoom || !rooms[currentRoom]) return;
    if (rooms[currentRoom].host !== socket.id) return;
    const room = rooms[currentRoom];
    if (room.players.filter(p => !p.isAI).length + room.settings.aiCount < 2) return;
    startGame(currentRoom);
  });

  socket.on('action', ({ action, amount }) => {
    if (!currentRoom || !rooms[currentRoom]) return;
    processAction(currentRoom, socket.id, action, amount);
  });

  socket.on('nextRound', () => {
    if (!currentRoom || !rooms[currentRoom]) return;
    const room = rooms[currentRoom];
    if (room.game && room.game.showdown) {
      startRound(currentRoom);
    }
  });

  socket.on('leaveRoom', () => {
    handleLeave(socket);
  });

  socket.on('disconnect', () => {
    console.log(`断开: ${socket.id}`);
    handleLeave(socket);
  });

  function handleLeave(sock) {
    if (!currentRoom || !rooms[currentRoom]) return;
    const room = rooms[currentRoom];
    const pIdx = room.players.findIndex(p => p.id === sock.id);
    if (pIdx < 0) return;

    room.players[pIdx].active = false;
    room.players[pIdx].folded = true;

    if (room.state === 'waiting') {
      room.players.splice(pIdx, 1);
    }

    // If host left, transfer or close
    if (room.host === sock.id) {
      const nextHuman = room.players.find(p => !p.isAI && p.id !== sock.id);
      if (nextHuman) {
        room.host = nextHuman.id;
      } else {
        // No humans left, close room
        io.to(currentRoom).emit('roomClosed');
        delete rooms[currentRoom];
        currentRoom = null;
        return;
      }
    }

    sock.leave(currentRoom);
    io.to(currentRoom).emit('playerLeft', { playerId: sock.id });

    // If game is playing, check state
    if (room.game) {
      const aliveHumans = room.players.filter(p => !p.isAI && p.active);
      if (aliveHumans.length === 0) {
        endGame(currentRoom, '所有真人玩家已离开，游戏结束！');
      } else if (room.game.activePlayer === pIdx) {
        // It was their turn, treat as fold
        processAction(currentRoom, sock.id, 'fold', 0);
      } else {
        broadcastState(currentRoom);
      }
    }

    currentRoom = null;
  }
});

// ─── Start Server ────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  ♠ 德州扑克服务器已启动`);
  console.log(`  ♥ 地址: http://localhost:${PORT}`);
  console.log(`  ♦ 把你的 IP:${PORT} 分享给朋友即可加入\n`);
});
