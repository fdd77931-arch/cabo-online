/**
 * CABO rules engine, shared by the host browser and the tests.
 *
 * The engine is intentionally transport-agnostic. It owns every hidden card,
 * validates every action, and only exposes a filtered "view" for each player.
 */

export const PHASE = Object.freeze({
  LOBBY: 'lobby',
  PEEK: 'peek',
  PLAYING: 'playing',
  SCORING: 'scoring',
  OVER: 'over',
});

export const SKILL_LABELS = Object.freeze({
  peek: '偷看',
  spy: '侦察',
  swap: '盲换',
});

export const MAX_PLAYERS = 4;
export const MIN_PLAYERS = 2;
export const PEEK_MS = 12_000;
export const TURN_TIME_MS = 60_000;
export const SPY_REVEAL_MS = 6_000;
export const PEEK_REVEAL_MS = 4_500;
export const CABO_FAILURE_PENALTY = 10;

const VALUE_COUNTS = Object.freeze({
  0: 2,
  1: 4,
  2: 4,
  3: 4,
  4: 4,
  5: 4,
  6: 4,
  7: 4,
  8: 4,
  9: 4,
  10: 4,
  11: 4,
  12: 4,
  13: 2,
});

export function skillFor(value) {
  if (value === 7 || value === 8) return 'peek';
  if (value === 9 || value === 10) return 'spy';
  if (value === 11 || value === 12) return 'swap';
  return null;
}

export function cardLabel(value) {
  if (value === 0) return '0';
  if (value === 13) return '13';
  return String(value);
}

export function cleanName(input) {
  let name = String(input ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  name = Array.from(name).slice(0, 12).join('');
  return name;
}

export function shuffleInPlace(items, random = Math.random) {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export function createDeck() {
  const cards = [];
  let id = 0;
  for (const [rawValue, count] of Object.entries(VALUE_COUNTS)) {
    const value = Number(rawValue);
    for (let i = 0; i < count; i += 1) {
      cards.push({ id: `c${id}`, value });
      id += 1;
    }
  }
  return cards;
}

export function handSum(cards) {
  return cards.reduce((sum, card) => sum + (card ? card.value : 0), 0);
}

/**
 * Score one round without mutating players.
 * Kamikaze (2 × 12 + 2 × 13) takes priority over CABO.
 */
export function calculateRoundScores(players, caboCallerId = null) {
  const sums = Object.fromEntries(players.map((p) => [p.id, handSum(p.hand)]));
  const kamikazePlayer = players.find((p) => {
    const values = p.hand.filter(Boolean).map((card) => card.value).sort((a, b) => a - b);
    return values.length === 4 && values.join(',') === '12,12,13,13';
  });
  const roundScores = {};
  let caboSuccess = null;

  if (kamikazePlayer) {
    for (const p of players) {
      roundScores[p.id] = p.id === kamikazePlayer.id ? 0 : 50;
    }
  } else if (caboCallerId) {
    const caller = players.find((p) => p.id === caboCallerId);
    const callerSum = sums[caboCallerId];
    const lowest = Math.min(...Object.values(sums));
    caboSuccess = callerSum <= lowest;
    for (const p of players) {
      roundScores[p.id] = sums[p.id];
    }
    roundScores[caboCallerId] = caboSuccess
      ? 0
      : callerSum + CABO_FAILURE_PENALTY;
    if (caller) {
      // Kept explicitly for readability: only the caller's score is replaced.
    }
  } else {
    for (const p of players) {
      roundScores[p.id] = sums[p.id];
    }
  }

  return {
    sums,
    roundScores,
    caboSuccess,
    kamikazePlayerId: kamikazePlayer ? kamikazePlayer.id : null,
  };
}

function fail(message) {
  return { ok: false, error: message };
}

function ok() {
  return { ok: true };
}

export class CaboEngine {
  constructor({ random = Math.random, clock = () => Date.now() } = {}) {
    this.random = random;
    this.clock = clock;
    this.players = [];
    this.phase = PHASE.LOBBY;
    this.deck = [];
    this.discard = [];
    this.roundNumber = 1;
    this.deckSerial = 0;
    this.nextStarterSeat = 0;
    this.currentIndex = 0;
    this.caboCallerId = null;
    this.extraQueue = [];
    this.pending = null;
    this.readyForTurn = new Set();
    this.readyForNext = new Set();
    this.peekStartedAt = 0;
    this.roundStartedAt = 0;
    this.turnChangedAt = 0;
    this.lastRound = null;
    this.gameResult = null;
    this.log = [];
    this.logSeq = 0;
    this.event = null;
    this.eventSeq = 0;
    this.revision = 0;
    this.reveals = {};
    this.peekReadyByPlayer = {};
  }

  // ── Lobby ────────────────────────────────────────────────────────────

  getPlayer(playerId) {
    return this.players.find((p) => p.id === playerId) ?? null;
  }

  get currentPlayer() {
    return this.players[this.currentIndex] ?? null;
  }

  setConnected(playerId, connected) {
    const player = this.getPlayer(playerId);
    if (!player || player.isHost || player.isAi) return false;
    if (player.connected === connected) return false;
    player.connected = connected;
    this._log(
      connected ? `${player.name} 重新连上了房间` : `${player.name} 暂时掉线，将由房主托管`,
      connected ? 'system' : 'warning',
    );
    this.revision += 1;
    return true;
  }

  addPlayer(rawName, { isHost = false, isAi = false, clientId = null } = {}) {
    if (this.phase !== PHASE.LOBBY) return fail('对局已经开始，暂时不能加入');
    if (this.players.length >= MAX_PLAYERS) return fail('房间已满（最多 4 人）');
    const name = cleanName(rawName);
    if (!name) return fail('请先填写玩家昵称');
    if (this.players.some((p) => p.name === name)) return fail('这个昵称已经被占用啦');
    const player = {
      id: `p${this.players.length + 1}_${this.random().toString(36).slice(2, 6)}`,
      name,
      seat: this.players.length,
      isHost,
      isAi,
      clientId,
      hand: [],
      known: [],
      publicKnown: [],
      totalScore: 0,
      resetUsed: false,
      connected: true,
      aiMemory: {},
    };
    this.players.push(player);
    this.revision += 1;
    this._log(isAi ? `机器人 ${name} 入座了` : `${name} 加入了房间`, 'system');
    return { ok: true, player };
  }

  removePlayer(playerId) {
    if (this.phase !== PHASE.LOBBY) return fail('对局开始后不能移除玩家');
    const index = this.players.findIndex((p) => p.id === playerId);
    if (index < 0) return fail('找不到该玩家');
    if (this.players[index].isHost) return fail('房主不能移除自己');
    const [removed] = this.players.splice(index, 1);
    this.players.forEach((p, i) => {
      p.seat = i;
    });
    this._log(`${removed.name} 离开了房间`, 'system');
    this.revision += 1;
    return ok();
  }

  startGame() {
    if (this.phase !== PHASE.LOBBY) return fail('现在不能开始游戏');
    if (this.players.length < MIN_PLAYERS || this.players.length > MAX_PLAYERS) {
      return fail('需要 2–4 名玩家才能开始');
    }
    for (const p of this.players) {
      p.totalScore = 0;
      p.resetUsed = false;
    }
    this.roundNumber = 1;
    this.nextStarterSeat = 0;
    this.gameResult = null;
    this.lastRound = null;
    this._startRound();
    return ok();
  }

  rematch() {
    if (this.phase !== PHASE.OVER) return fail('本局游戏还没有结束');
    for (const p of this.players) {
      p.totalScore = 0;
      p.resetUsed = false;
    }
    this.roundNumber = 1;
    this.nextStarterSeat = 0;
    this.gameResult = null;
    this._startRound();
    return ok();
  }

  // ── Round lifecycle ───────────────────────────────────────────────────

  _startRound() {
    this.deck = shuffleInPlace(createDeck(), this.random);
    this.deckSerial += 1;
    this.discard = [];
    this.caboCallerId = null;
    this.extraQueue = [];
    this.pending = null;
    this.readyForTurn = new Set();
    this.readyForNext = new Set();
    this.reveals = {};
    this.lastRound = null;
    this.peekReadyByPlayer = {};
    this.gameResult = null;

    for (const p of this.players) {
      p.hand = [];
      p.known = [];
      p.publicKnown = [];
      p.aiMemory = {};
      for (let i = 0; i < 4; i += 1) {
        p.hand.push(this.deck.pop());
        p.known.push(false);
        p.publicKnown.push(false);
      }
      // Everyone remembers their two outer cards at the start of a round.
      p.known[0] = true;
      p.known[3] = true;
      // Bots "look" instantly and never hold up the human peek screen.
      if (p.isAi) this.readyForTurn.add(p.id);
    }
    // CABO opens with one card face-up beside the draw pile.
    const openedCard = this.deck.pop();
    this.discard = openedCard ? [openedCard] : [];
    this.currentIndex = this.nextStarterSeat % this.players.length;
    this.nextStarterSeat = (this.nextStarterSeat + 1) % this.players.length;
    this.phase = PHASE.PEEK;
    const now = this.clock();
    this.peekStartedAt = now;
    this.roundStartedAt = now;
    this.turnChangedAt = now;
    this._log(`第 ${this.roundNumber} 局开始，${this.currentPlayer.name} 先手`, 'system');
    if (openedCard) {
      this._log(`弃牌堆翻开一张 ${openedCard.value} 点牌`, 'system');
    }
    this._event({ kind: 'round-start' });
    this.revision += 1;
  }

  _markPeekReady(player) {
    if (this.phase !== PHASE.PEEK) return fail('现在不是看牌阶段');
    if (this.readyForTurn.has(player.id)) return ok();
    this.readyForTurn.add(player.id);
    this.peekReadyByPlayer[player.id] = this.clock();
    if (this.players.every((p) => this.readyForTurn.has(p.id))) {
      this.phase = PHASE.PLAYING;
      this.turnChangedAt = this.clock();
      this._event({ kind: 'peek-complete' });
    }
    this.revision += 1;
    return ok();
  }

  forcePeekReady(playerId) {
    const player = this.getPlayer(playerId);
    if (!player) return fail('找不到该玩家');
    return this._markPeekReady(player);
  }

  _endRound() {
    this.phase = PHASE.SCORING;
    this.pending = null;
    this.readyForNext = new Set();
    const scored = calculateRoundScores(this.players, this.caboCallerId);
    const resetIds = [];
    const scores = [];

    for (const p of this.players) {
      p.totalScore += scored.roundScores[p.id];
      if (p.totalScore === 100 && !p.resetUsed) {
        p.totalScore = 50;
        p.resetUsed = true;
        resetIds.push(p.id);
      }
      scores.push({
        playerId: p.id,
        name: p.name,
        handValues: p.hand.map((card) => (card ? card.value : null)),
        handSum: scored.sums[p.id],
        roundScore: scored.roundScores[p.id],
        totalScore: p.totalScore,
        resetUsed: p.resetUsed,
      });
    }

    this.lastRound = {
      number: this.roundNumber,
      scores,
      caboCallerId: this.caboCallerId,
      caboSuccess: scored.caboSuccess,
      kamikazePlayerId: scored.kamikazePlayerId,
      hundredResetPlayerIds: resetIds,
    };
    const now = this.clock();
    this.roundStartedAt = now;
    this.turnChangedAt = now;

    if (this.players.some((p) => p.totalScore > 100)) {
      this.phase = PHASE.OVER;
      const lowest = Math.min(...this.players.map((p) => p.totalScore));
      const winners = this.players.filter((p) => p.totalScore === lowest);
      this.gameResult = {
        winnerIds: winners.map((p) => p.id),
        winnerNames: winners.map((p) => p.name),
        lowestScore: lowest,
        createdSeq: ++this.eventSeq,
      };
      this._log(
        `${winners.map((p) => p.name).join('、')} 赢得整场比赛！`,
        'win',
      );
    } else {
      this._log(`第 ${this.roundNumber} 局结束，准备结算`, 'system');
    }
    this._event({ kind: 'round-end' });
    this.revision += 1;
    return ok();
  }

  _readyNext(player) {
    if (this.phase !== PHASE.SCORING) return fail('现在不是结算阶段');
    if (this.readyForNext.has(player.id)) return ok();
    this.readyForNext.add(player.id);
    if (this.players.every((p) => this.readyForNext.has(p.id))) {
      this.roundNumber += 1;
      this._startRound();
    } else {
      this.revision += 1;
    }
    return ok();
  }

  // ── Actions ───────────────────────────────────────────────────────────

  action(playerId, input = {}) {
    const player = this.getPlayer(playerId);
    if (!player) return fail('你已不在这个房间中');
    const type = input && input.type;
    if (type === 'peek-ready') return this._markPeekReady(player);
    if (type === 'next-ready') return this._readyNext(player);

    if (this.phase !== PHASE.PLAYING) return fail('现在还不能行动');
    if (!this.currentPlayer || this.currentPlayer.id !== player.id) {
      return fail('还没轮到你，先看看牌桌上的局势吧');
    }

    switch (type) {
      case 'draw':
        return this._draw(player);
      case 'take-discard':
        return this._takeDiscard(player);
      case 'call-cabo':
        return this._callCabo(player);
      case 'discard':
        return this._discard(player);
      case 'swap':
        return this._swap(player, input);
      case 'match':
        return this._match(player, input);
      case 'skill':
        return this._skill(player, input);
      default:
        return fail('未知操作');
    }
  }

  _draw(player) {
    if (this.pending) return fail('请先处理已经拿到的牌');
    if (this._ensureDeck()) return ok();
    const card = this.deck.pop();
    this.pending = { ...card, fromDiscard: false };
    this.turnChangedAt = this.clock();
    this._log(`${player.name} 从牌堆摸了一张牌`, 'action');
    this._event({ kind: 'draw', actorId: player.id, fromDiscard: false });
    this.revision += 1;
    return ok();
  }

  _takeDiscard(player) {
    if (this.pending) return fail('请先处理已经拿到的牌');
    if (this.discard.length === 0) return fail('弃牌堆现在还是空的');
    const card = this.discard.pop();
    this.pending = { ...card, fromDiscard: true };
    this.turnChangedAt = this.clock();
    this._log(`${player.name} 拿走了弃牌堆顶的 ${card.value} 点牌`, 'action');
    this._event({
      kind: 'take-discard',
      actorId: player.id,
      value: card.value,
      fromDiscard: true,
    });
    this.revision += 1;
    return ok();
  }

  _callCabo(player) {
    if (this.pending) return fail('拿牌后不能再叫 CABO');
    if (this.caboCallerId) return fail('这一局已经有人叫过 CABO 了');
    this.caboCallerId = player.id;
    const n = this.players.length;
    this.extraQueue = [];
    for (let i = 1; i < n; i += 1) {
      this.extraQueue.push(this.players[(this.currentIndex + i) % n].id);
    }
    this._log(`${player.name} 叫了 CABO！其余玩家各有一回合`, 'cabo');
    this._event({ kind: 'cabo', actorId: player.id });
    if (this.extraQueue.length === 0) {
      this._endRound();
      return ok();
    }
    const nextId = this.extraQueue.shift();
    this.currentIndex = this.players.findIndex((p) => p.id === nextId);
    this.turnChangedAt = this.clock();
    this.revision += 1;
    return ok();
  }

  _discard(player) {
    if (!this.pending) return fail('还没有拿到牌');
    if (this.pending.fromDiscard) return fail('从弃牌堆拿的牌不能再直接丢掉');
    const value = this.pending.value;
    this.discard.push(this.pending);
    this.pending = null;
    this._log(`${player.name} 弃掉了摸到的牌（${value} 点）`, 'action');
    this._event({ kind: 'discard', actorId: player.id, value });
    this._advanceTurn();
    this.revision += 1;
    return ok();
  }

  _swap(player, input) {
    if (!this.pending) return fail('还没有拿到牌');
    const position = input.position;
    if (!Number.isInteger(position) || position < 0 || position >= player.hand.length) {
      return fail('请选择一张有效的手牌');
    }
    if (!player.hand[position]) return fail('这个位置已经空了');
    const oldCard = player.hand[position];
    const fromDiscard = Boolean(this.pending.fromDiscard);
    player.hand[position] = this.pending;
    player.known[position] = true;
    player.publicKnown[position] = fromDiscard;
    this._forgetPosition(player.id, position);
    this.discard.push(oldCard);
    this.pending = null;
    this._log(`${player.name} 把新牌放进了第 ${position + 1} 个位置`, 'action');
    this._event({ kind: 'swap', actorId: player.id, position, fromDiscard });
    this._advanceTurn();
    this.revision += 1;
    return ok();
  }

  _match(player, input) {
    if (!this.pending) return fail('还没有拿到牌');
    const rawPositions = Array.isArray(input.positions) ? input.positions : [];
    const positions = [...new Set(rawPositions)];
    if (positions.length < 2 || positions.length !== rawPositions.length) {
      return fail('请选择两张或更多不同的手牌来配对');
    }
    for (const position of positions) {
      if (
        !Number.isInteger(position) ||
        position < 0 ||
        position >= player.hand.length ||
        !player.hand[position]
      ) {
        return fail('选手牌中有无效的位置，请重新选择');
      }
    }
    const values = positions.map((position) => player.hand[position].value);
    const allSame = values.every((value) => value === values[0]);
    const drawnCard = this.pending;
    const drawnFromDiscard = Boolean(drawnCard.fromDiscard);

    if (allSame) {
      const discardedCards = [];
      for (const position of positions) {
        discardedCards.push(player.hand[position]);
        player.hand[position] = null;
        player.known[position] = false;
        player.publicKnown[position] = false;
        this._forgetPosition(player.id, position);
      }
      this.discard.push(...discardedCards);
      const firstPosition = Math.min(...positions);
      player.hand[firstPosition] = drawnCard;
      player.known[firstPosition] = true;
      player.publicKnown[firstPosition] = drawnFromDiscard;
      this.pending = null;
      this._log(`${player.name} 配对成功，手牌减少了 ${positions.length - 1} 张`, 'good');
      this._event({
        kind: 'match',
        actorId: player.id,
        success: true,
        positions,
        fromDiscard: drawnFromDiscard,
        // These cards are now public on the discard pile, so the client may
        // show each one face-up while it flies out of its exact hand slot.
        discardedValues: values,
      });
      this._advanceTurn();
    } else {
      this.pending = null;
      this.discard.push(drawnCard);
      this._log(`${player.name} 配对失败，盲抽一张惩罚牌`, 'warning');
      let penaltyPosition = null;
      if (!this._ensureDeck()) {
        const penalty = this.deck.pop();
        penaltyPosition = player.hand.findIndex((card) => !card);
        if (penaltyPosition < 0) {
          player.hand.push(penalty);
          player.known.push(false);
          player.publicKnown.push(false);
          penaltyPosition = player.hand.length - 1;
        } else {
          player.hand[penaltyPosition] = penalty;
          player.known[penaltyPosition] = false;
          player.publicKnown[penaltyPosition] = false;
        }
      }
      this._event({
        kind: 'match',
        actorId: player.id,
        success: false,
        positions,
        penaltyPosition,
        fromDiscard: drawnFromDiscard,
      });
      if (this.phase === PHASE.PLAYING) this._advanceTurn();
    }
    this.revision += 1;
    return ok();
  }

  _skill(player, input) {
    if (!this.pending) return fail('还没有拿到牌');
    if (this.pending.fromDiscard) return fail('只有从牌堆摸到的技能牌才能发动');
    const skill = skillFor(this.pending.value);
    if (!skill) return fail('这张牌没有技能');
    if (input.skill && input.skill !== skill) return fail('技能类型不匹配');

    let target = null;
    let targetPosition = null;
    if (skill === 'peek') {
      targetPosition = input.targetPosition;
      if (
        !Number.isInteger(targetPosition) ||
        targetPosition < 0 ||
        targetPosition >= player.hand.length ||
        !player.hand[targetPosition]
      ) {
        return fail('请选择一张自己的手牌来偷看');
      }
    } else if (skill === 'spy') {
      target = this.getPlayer(input.targetPlayerId);
      targetPosition = input.targetPosition;
      if (!target || target.id === player.id) return fail('请选择一名对手');
      if (
        !Number.isInteger(targetPosition) ||
        targetPosition < 0 ||
        targetPosition >= target.hand.length ||
        !target.hand[targetPosition]
      ) {
        return fail('请选择对手的一张有效手牌');
      }
    } else {
      target = this.getPlayer(input.targetPlayerId);
      targetPosition = input.targetPosition;
      const ownPosition = input.myPosition;
      if (!target || target.id === player.id) return fail('请选择一名对手');
      if (
        !Number.isInteger(ownPosition) ||
        ownPosition < 0 ||
        ownPosition >= player.hand.length ||
        !player.hand[ownPosition]
      ) {
        return fail('请选择自己的一张有效手牌');
      }
      if (
        !Number.isInteger(targetPosition) ||
        targetPosition < 0 ||
        targetPosition >= target.hand.length ||
        !target.hand[targetPosition]
      ) {
        return fail('请选择对手的一张有效手牌');
      }
      this._skillSwap(player, target, ownPosition, targetPosition);
    }

    this.discard.push(this.pending);
    this.pending = null;
    const now = this.clock();
    this.reveals = {};

    if (skill === 'peek') {
      player.known[targetPosition] = true;
      this.reveals[player.id] = {
        kind: 'peek',
        position: targetPosition,
        value: player.hand[targetPosition].value,
        expiresAt: now + PEEK_REVEAL_MS,
      };
      this._log(`${player.name} 偷看了自己的一张手牌`, 'skill');
      this._event({
        kind: 'skill',
        skill,
        actorId: player.id,
        targetPosition,
      });
    } else if (skill === 'spy') {
      if (player.isAi) {
        player.aiMemory ||= {};
        player.aiMemory[target.id] ||= {};
        player.aiMemory[target.id][targetPosition] = target.hand[targetPosition].value;
      }
      this.reveals[player.id] = {
        kind: 'spy',
        targetPlayerId: target.id,
        targetName: target.name,
        position: targetPosition,
        value: target.hand[targetPosition].value,
        expiresAt: now + SPY_REVEAL_MS,
      };
      this._log(`${player.name} 侦察了 ${target.name} 的一张手牌`, 'skill');
      this._event({
        kind: 'skill',
        skill,
        actorId: player.id,
        targetPlayerId: target.id,
        targetPosition,
      });
    } else {
      this._log(`${player.name} 与 ${target.name} 盲换了一张手牌`, 'skill');
      this._event({
        kind: 'skill',
        skill,
        actorId: player.id,
        targetPlayerId: target.id,
        myPosition: input.myPosition,
        targetPosition,
      });
    }

    if (this.phase === PHASE.PLAYING) this._advanceTurn();
    this.revision += 1;
    return ok();
  }

  _skillSwap(player, target, ownPosition, targetPosition) {
    // This helper is called before the pending card is discarded. It only swaps
    // the two selected hand cards; the caller handles the discard and turn.
    const ownCard = player.hand[ownPosition];
    const ownWasPublic = Boolean(player.publicKnown?.[ownPosition]);
    const targetWasPublic = Boolean(target.publicKnown?.[targetPosition]);
    player.hand[ownPosition] = target.hand[targetPosition];
    target.hand[targetPosition] = ownCard;
    // A face-up public card stays known to everyone when it changes hands;
    // a hidden card remains hidden after a blind swap.
    player.known[ownPosition] = targetWasPublic;
    target.known[targetPosition] = ownWasPublic;
    player.publicKnown[ownPosition] = targetWasPublic;
    target.publicKnown[targetPosition] = ownWasPublic;
    this._forgetPosition(player.id, ownPosition);
    this._forgetPosition(target.id, targetPosition);
  }

  _advanceTurn() {
    if (this.caboCallerId) {
      const nextId = this.extraQueue.shift();
      if (!nextId) {
        this._endRound();
        return;
      }
      this.currentIndex = this.players.findIndex((p) => p.id === nextId);
    } else {
      this.currentIndex = (this.currentIndex + 1) % this.players.length;
    }
    this.pending = null;
    this.turnChangedAt = this.clock();
  }

  _ensureDeck() {
    if (this.deck.length > 0) return false;
    if (this.discard.length < 2) {
      this._log('牌堆和弃牌堆都不够用了，本局提前结算', 'warning');
      this._endRound();
      return true;
    }
    const top = this.discard.pop();
    this.deck = shuffleInPlace(this.discard, this.random);
    this.discard = [top];
    this._log('牌堆用尽，弃牌堆重新洗入牌堆', 'system');
    return false;
  }

  // ── Private helpers ───────────────────────────────────────────────────

  /**
   * A hidden card changed at a position, so every bot's memory of that
   * position is stale. Third-party bots must not inherit the owner's memory.
   */
  _forgetPosition(playerId, position) {
    for (const player of this.players) {
      if (!player.isAi || !player.aiMemory) continue;
      const remembered = player.aiMemory[playerId];
      if (remembered) delete remembered[position];
    }
  }

  _log(text, tone = 'info') {
    this.logSeq += 1;
    this.log.push({ id: this.logSeq, text, tone });
    if (this.log.length > 60) this.log.shift();
  }

  /** Public helper for host-side announcements such as shot-clock expiry. */
  note(text, tone = 'system') {
    this._log(text, tone);
    this.revision += 1;
  }

  _event(event) {
    this.eventSeq += 1;
    this.event = { ...event, seq: this.eventSeq, at: this.clock() };
  }

  availableActions(playerId) {
    if (this.phase !== PHASE.PLAYING || !this.currentPlayer) return [];
    if (this.currentPlayer.id !== playerId) return [];
    const actions = [];
    if (this.pending) {
      actions.push('swap', 'match');
      if (!this.pending.fromDiscard) actions.push('discard');
      if (skillFor(this.pending.value)) actions.push('skill');
    } else {
      actions.push('draw');
      if (this.discard.length > 0) actions.push('take-discard');
      if (!this.caboCallerId) actions.push('call-cabo');
    }
    return actions;
  }

  canStart() {
    return (
      this.phase === PHASE.LOBBY &&
      this.players.length >= MIN_PLAYERS &&
      this.players.length <= MAX_PLAYERS
    );
  }
}

/**
 * Build the only game state that a browser is allowed to see.
 * Hidden opponents' cards and all other players' private draws are omitted.
 */
export function buildView(engine, viewerId, extra = {}) {
  const viewerIsPlayer = Boolean(engine.getPlayer(viewerId));
  const revealAll = engine.phase === PHASE.SCORING || engine.phase === PHASE.OVER;
  const current = engine.currentPlayer;
  const serverNow = engine.clock();
  const isMyTurn = Boolean(viewerIsPlayer && current && current.id === viewerId);
  const lastRound =
    revealAll && engine.lastRound
      ? {
          ...engine.lastRound,
          scores: engine.lastRound.scores.map((score) => ({
            ...score,
            handValues: [...score.handValues],
            roundScore: score.roundScore,
            totalScore: score.totalScore,
          })),
        }
      : null;

  return {
    revision: extra.revision ?? engine.revision,
    notice: extra.notice ?? null,
    phase: engine.phase,
    viewerId: viewerIsPlayer ? viewerId : null,
    viewerIsHost: Boolean(engine.getPlayer(viewerId)?.isHost),
    roundNumber: engine.roundNumber,
    serverNow,
    currentPlayerId: current ? current.id : null,
    turnDurationMs: TURN_TIME_MS,
    turnRemainingMs:
      engine.phase === PHASE.PLAYING
        ? Math.max(0, TURN_TIME_MS - (serverNow - engine.turnChangedAt))
        : 0,
    peekStartedAt: engine.peekStartedAt,
    peekDuration: PEEK_MS,
    peekRemainingMs:
      engine.phase === PHASE.PEEK
        ? Math.max(0, PEEK_MS - (serverNow - engine.peekStartedAt))
        : 0,
    caboCallerId: engine.caboCallerId,
    extraQueueIds: [...engine.extraQueue],
    deckCount: engine.deck.length,
    discardCount: engine.discard.length,
    discardTop: engine.discard.length ? engine.discard[engine.discard.length - 1].value : null,
    pending:
      isMyTurn && engine.pending
        ? {
            value: engine.pending.value,
            skill: skillFor(engine.pending.value),
            fromDiscard: engine.pending.fromDiscard,
          }
        : null,
    actions: isMyTurn ? engine.availableActions(viewerId) : [],
    canCallCabo:
      isMyTurn &&
      !engine.pending &&
      !engine.caboCallerId &&
      engine.phase === PHASE.PLAYING,
    players: engine.players.map((p) => {
      const showPeekValues = engine.phase === PHASE.PEEK && p.id === viewerId;
      const cards = (p.hand || []).map((card, index) => {
        if (!card) {
          return { empty: true, known: true, public: false };
        }
        const publicKnown = Boolean(p.publicKnown?.[index]);
        // A privately remembered card is not sent to the browser outside the
        // opening peek. Humans really have to remember it; only cards placed
        // from the discard pile stay face-up for everyone.
        const known =
          revealAll ||
          publicKnown ||
          (showPeekValues && Boolean(p.known[index]));
        return {
          empty: false,
          known,
          public: publicKnown,
          ...(known ? { value: card.value } : {}),
        };
      });
      return {
        id: p.id,
        name: p.name,
        seat: p.seat,
        isHost: p.isHost,
        isAi: p.isAi,
        connected: p.connected,
        totalScore: p.totalScore,
        cards,
        handCount: cards.filter((card) => !card.empty).length,
        peekReady:
          engine.phase === PHASE.PEEK ? engine.readyForTurn.has(p.id) : true,
        nextReady:
          engine.phase === PHASE.SCORING ? engine.readyForNext.has(p.id) : false,
        resetUsed: p.resetUsed,
      };
    }),
    lastRound,
    gameResult: engine.gameResult
      ? {
          winnerIds: [...engine.gameResult.winnerIds],
          winnerNames: [...engine.gameResult.winnerNames],
          lowestScore: engine.gameResult.lowestScore,
        }
      : null,
    event: engine.event,
    reveals: engine.reveals?.[viewerId]
      ? [
          {
            ...engine.reveals[viewerId],
            remainingMs: Math.max(0, engine.reveals[viewerId].expiresAt - serverNow),
            expiresAt: undefined,
          },
        ]
      : [],
    log: engine.log.map((entry) => ({ ...entry })),
  };
}
