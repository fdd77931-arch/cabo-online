import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CaboEngine,
  PHASE,
  TURN_TIME_MS,
  buildView,
  calculateRoundScores,
  createDeck,
  skillFor,
} from '../docs/src/engine.js';

function seeded(seed = 42) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function makeTable(names = ['阿澈', '小满'], { ready = true } = {}) {
  const engine = new CaboEngine({ random: seeded(7), clock: () => 1_000 });
  for (const [index, name] of names.entries()) {
    const result = engine.addPlayer(name, { isHost: index === 0 });
    assert.equal(result.ok, true);
  }
  assert.equal(engine.startGame().ok, true);
  if (ready) {
    for (const player of engine.players) {
      assert.equal(engine.action(player.id, { type: 'peek-ready' }).ok, true);
    }
  }
  return engine;
}

function cards(values) {
  return values.map((value, index) => ({ id: `t${index}`, value }));
}

function setHand(engine, playerIndex, values, known = [], publicKnown = []) {
  const player = engine.players[playerIndex];
  player.hand = cards(values);
  player.known = values.map((_, index) => known.includes(index));
  player.publicKnown = values.map((_, index) => publicKnown.includes(index));
  return player;
}

function drawValue(engine, value) {
  engine.deck.push({ id: `draw-${value}-${engine.deck.length}`, value });
}

test('deck has 52 cards with the expected values and skill mapping', () => {
  const deck = createDeck();
  assert.equal(deck.length, 52);
  const counts = {};
  for (const card of deck) counts[card.value] = (counts[card.value] ?? 0) + 1;
  assert.equal(counts[0], 2);
  assert.equal(counts[13], 2);
  for (let value = 1; value <= 12; value += 1) assert.equal(counts[value], 4);
  assert.equal(skillFor(7), 'peek');
  assert.equal(skillFor(8), 'peek');
  assert.equal(skillFor(9), 'spy');
  assert.equal(skillFor(10), 'spy');
  assert.equal(skillFor(11), 'swap');
  assert.equal(skillFor(12), 'swap');
  assert.equal(skillFor(0), null);
  assert.equal(skillFor(13), null);
});

test('start deals four cards each, turns over one discard, remembers outer cards, and waits for everyone', () => {
  const engine = makeTable(['甲', '乙', '丙'], { ready: false });
  assert.equal(engine.phase, PHASE.PEEK);
  assert.equal(engine.players.length, 3);
  for (const player of engine.players) {
    assert.equal(player.hand.length, 4);
    assert.deepEqual(player.known, [true, false, false, true]);
  }
  assert.equal(engine.deck.length, 52 - 12 - 1);
  assert.equal(engine.discard.length, 1);
  assert.equal(engine.discard[0].value, 8);
  assert.deepEqual(engine.availableActions(engine.currentPlayer.id), []);

  engine.action(engine.players[0].id, { type: 'peek-ready' });
  engine.action(engine.players[1].id, { type: 'peek-ready' });
  assert.equal(engine.phase, PHASE.PEEK);
  engine.action(engine.players[2].id, { type: 'peek-ready' });
  assert.equal(engine.phase, PHASE.PLAYING);
  assert.equal(engine.currentPlayer.id, engine.players[0].id);
  assert.deepEqual(engine.availableActions(engine.players[0].id), [
    'draw',
    'take-discard',
    'call-cabo',
  ]);
});

test('initial view keeps opponents hidden but shows the viewer their own known cards', () => {
  const engine = makeTable(['甲', '乙'], { ready: false });
  setHand(engine, 0, [13, 7, 9, 11], [0, 3]);
  setHand(engine, 1, [12, 8, 6, 10], [0, 3]);
  const own = buildView(engine, engine.players[0].id);
  const other = buildView(engine, engine.players[1].id);
  assert.equal(own.players[0].cards[0].value, 13);
  assert.equal(own.players[0].cards[1].known, false);
  assert.equal('value' in own.players[0].cards[1], false);
  assert.equal(own.players[1].cards.some((card) => 'value' in card), false);
  assert.equal(other.players[0].cards.some((card) => 'value' in card), false);
  assert.equal(other.players[1].cards[0].value, 12);
  assert.equal(other.players[1].cards[3].value, 10);
  assert.equal(own.viewerIsHost, true);
  assert.equal(other.viewerIsHost, false);
});

test('once play starts remembered cards flip back in the view, even for their owner', () => {
  const engine = makeTable(['甲', '乙'], { ready: false });
  setHand(engine, 0, [13, 7, 9, 11], [0, 3]);
  setHand(engine, 1, [12, 8, 6, 10], [0, 3]);
  for (const player of engine.players) {
    assert.equal(engine.action(player.id, { type: 'peek-ready' }).ok, true);
  }
  assert.equal(engine.phase, PHASE.PLAYING);

  for (const player of engine.players) {
    const view = buildView(engine, player.id);
    for (const seat of view.players) {
      for (const card of seat.cards) {
        assert.equal(card.known, false);
        assert.equal(card.public, false);
        assert.equal('value' in card, false);
      }
    }
  }
  assert.equal(JSON.stringify(buildView(engine, engine.players[0].id)).includes('"value":13'), false);
});

test('a card taken from the discard pile becomes a public face-up hand card for everyone', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4], []);
  setHand(engine, 1, [5, 6, 7, 8], []);
  engine.discard = cards([9]);

  const before = buildView(engine, engine.players[1].id);
  assert.equal(before.discardTop, 9);
  assert.equal(engine.action(actor.id, { type: 'take-discard' }).ok, true);
  assert.equal(engine.pending.fromDiscard, true);
  assert.equal(engine.action(actor.id, { type: 'swap', position: 1 }).ok, true);
  assert.deepEqual(actor.hand.map((card) => card.value), [1, 9, 3, 4]);
  assert.deepEqual(actor.publicKnown, [false, true, false, false]);
  assert.equal(actor.known[1], true);
  assert.equal(engine.discard.at(-1).value, 2);
  assert.equal(engine.event.kind, 'swap');
  assert.equal(engine.event.fromDiscard, true);

  for (const viewer of engine.players) {
    const view = buildView(engine, viewer.id);
    const cardsView = view.players[0].cards;
    assert.equal(cardsView[1].public, true);
    assert.equal(cardsView[1].known, true);
    assert.equal(cardsView[1].value, 9);
    for (const position of [0, 2, 3]) {
      assert.equal(cardsView[position].public, false);
      assert.equal('value' in cardsView[position], false);
    }
  }
  const replayed = buildView(engine, actor.id);
  assert.equal(JSON.stringify(replayed.players[1]).includes('"value":5'), false);
});

test('a private card swapped in from the deck flips back down, replacing public status', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4], [], [1]);
  setHand(engine, 1, [5, 6, 7, 8], []);
  const otherViewBefore = buildView(engine, engine.players[1].id);
  assert.equal(otherViewBefore.players[0].cards[1].value, 2);

  drawValue(engine, 7);
  engine.action(actor.id, { type: 'draw' });
  assert.equal(engine.event.fromDiscard, false);
  assert.equal(engine.action(actor.id, { type: 'swap', position: 1 }).ok, true);
  assert.equal(actor.hand[1].value, 7);
  assert.equal(actor.known[1], true);
  assert.equal(actor.publicKnown[1], false);
  assert.equal(engine.event.fromDiscard, false);
  assert.equal(engine.discard.at(-1).value, 2);

  for (const viewer of engine.players) {
    const cardsView = buildView(engine, viewer.id).players[0].cards;
    assert.equal(cardsView[1].public, false);
    assert.equal(cardsView[1].known, false);
    assert.equal('value' in cardsView[1], false);
    assert.equal('value' in cardsView[0], false);
  }
});

test('a successful match from the discard pile is public and reports every discarded card value', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [4, 8, 4, 9], [0, 1, 2, 3]);
  setHand(engine, 1, [6, 6, 2, 3]);
  engine.discard = cards([9]);
  assert.equal(engine.action(actor.id, { type: 'take-discard' }).ok, true);
  assert.equal(engine.action(actor.id, { type: 'match', positions: [0, 2] }).ok, true);

  assert.equal(engine.event.kind, 'match');
  assert.equal(engine.event.fromDiscard, true);
  assert.deepEqual(engine.event.discardedValues, [4, 4]);
  assert.deepEqual(actor.hand.map((card) => card?.value ?? null), [9, 8, null, 9]);
  assert.equal(actor.publicKnown[0], true);
  assert.equal(actor.publicKnown[1], false);
  for (const viewer of engine.players) {
    const cardsView = buildView(engine, viewer.id).players[0].cards;
    assert.equal(cardsView[0].public, true);
    assert.equal(cardsView[0].value, 9);
    assert.equal('value' in cardsView[1], false);
    assert.equal('value' in cardsView[3], false);
  }
});

test('a public card stays public when a blind swap moves it across the table', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4], [], [1]);
  const target = setHand(engine, 1, [5, 6, 7, 8], [], [2]);
  drawValue(engine, 11);
  engine.action(actor.id, { type: 'draw' });
  assert.equal(
    engine.action(actor.id, {
      type: 'skill',
      targetPlayerId: target.id,
      myPosition: 1,
      targetPosition: 2,
    }).ok,
    true,
  );

  assert.deepEqual(actor.hand.map((card) => card.value), [1, 7, 3, 4]);
  assert.deepEqual(target.hand.map((card) => card.value), [5, 6, 2, 8]);
  assert.equal(actor.publicKnown[1], true);
  assert.equal(target.publicKnown[2], true);
  assert.equal(actor.known[1], true);
  assert.equal(target.known[2], true);
  for (const viewer of engine.players) {
    const view = buildView(engine, viewer.id);
    assert.equal(view.players[0].cards[1].value, 7);
    assert.equal(view.players[1].cards[2].value, 2);
  }
});

test('the 60-second decision clock is shown to everyone and resets after a draw', () => {
  const clock = { now: 1_000 };
  const engine = new CaboEngine({ random: seeded(11), clock: () => clock.now });
  engine.addPlayer('甲', { isHost: true });
  engine.addPlayer('乙');
  assert.equal(engine.startGame().ok, true);
  engine.action(engine.players[0].id, { type: 'peek-ready' });
  engine.action(engine.players[1].id, { type: 'peek-ready' });
  assert.equal(engine.phase, PHASE.PLAYING);
  clock.now = 31_000;
  let view = buildView(engine, engine.players[1].id);
  assert.equal(view.turnDurationMs, TURN_TIME_MS);
  assert.equal(view.turnRemainingMs, 30_000);

  clock.now = 40_000;
  drawValue(engine, 5);
  assert.equal(engine.action(engine.currentPlayer.id, { type: 'draw' }).ok, true);
  view = buildView(engine, engine.players[1].id);
  assert.equal(view.turnRemainingMs, 60_000);
  clock.now = 70_001;
  view = buildView(engine, engine.players[1].id);
  assert.equal(view.turnRemainingMs, 29_999);
});

test('draw is private, swap replaces a slot and advances the turn', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4], []);
  setHand(engine, 1, [5, 6, 7, 8], []);
  drawValue(engine, 7);

  assert.equal(engine.action(actor.id, { type: 'draw' }).ok, true);
  assert.equal(engine.pending.value, 7);
  assert.deepEqual(engine.availableActions(actor.id), [
    'swap',
    'match',
    'discard',
    'skill',
  ]);
  const actorView = buildView(engine, actor.id);
  const otherView = buildView(engine, engine.players[1].id);
  assert.equal(actorView.pending.value, 7);
  assert.equal(actorView.pending.skill, 'peek');
  assert.equal(otherView.pending, null);
  assert.equal(JSON.stringify(otherView).includes('"skill":"peek"'), false);

  assert.equal(engine.action(actor.id, { type: 'swap', position: 1 }).ok, true);
  assert.deepEqual(actor.hand.map((card) => card.value), [1, 7, 3, 4]);
  assert.equal(actor.known[1], true);
  assert.equal(engine.pending, null);
  assert.equal(engine.discard.at(-1).value, 2);
  assert.equal(engine.currentPlayer.id, engine.players[1].id);
});

test('taking the discard pile blocks discarding or using skills from it', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4]);
  engine.discard = cards([5]);
  assert.equal(engine.action(actor.id, { type: 'take-discard' }).ok, true);
  assert.equal(engine.pending.fromDiscard, true);
  assert.deepEqual(engine.availableActions(actor.id), ['swap', 'match']);
  assert.equal(engine.action(actor.id, { type: 'discard' }).ok, false);
  assert.equal(engine.action(actor.id, { type: 'skill' }).ok, false);
  assert.equal(engine.phase, PHASE.PLAYING);
  assert.equal(engine.action(actor.id, { type: 'swap', position: 0 }).ok, true);
  assert.deepEqual(actor.hand.map((card) => card.value), [5, 2, 3, 4]);
});

test('discarding a drawn card leaves it on the discard pile', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4]);
  engine.deck = [];
  drawValue(engine, 9);
  engine.action(actor.id, { type: 'draw' });
  assert.equal(engine.action(actor.id, { type: 'discard' }).ok, true);
  assert.equal(engine.deck.length, 0);
  assert.equal(engine.discard.at(-1).value, 9);
  assert.equal(engine.pending, null);
  assert.equal(engine.currentPlayer.id, engine.players[1].id);
});

test('a successful match discards matching cards and keeps the drawn card', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [4, 8, 4, 9], [0, 1, 2, 3]);
  setHand(engine, 1, [6, 6, 2, 3]);
  drawValue(engine, 7);
  engine.action(actor.id, { type: 'draw' });
  assert.equal(engine.action(actor.id, { type: 'match', positions: [0, 2] }).ok, true);
  assert.deepEqual(actor.hand.map((card) => card?.value ?? null), [7, 8, null, 9]);
  assert.equal(actor.known[0], true);
  assert.deepEqual(engine.discard.slice(-2).map((card) => card.value), [4, 4]);
  assert.equal(engine.pending, null);
  assert.equal(engine.currentPlayer.id, engine.players[1].id);
});

test('a failed match draws a truly blind penalty card and never leaks it in a view', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4], [0, 1, 2, 3]);
  drawValue(engine, 5);
  drawValue(engine, 7);
  engine.action(actor.id, { type: 'draw' });
  assert.equal(engine.action(actor.id, { type: 'match', positions: [0, 1] }).ok, true);
  assert.deepEqual(actor.hand.map((card) => card.value), [1, 2, 3, 4, 5]);
  assert.equal(actor.known[4], false);
  assert.equal(engine.pending, null);
  assert.equal(engine.discard.at(-1).value, 7);

  for (const player of engine.players) {
    const view = buildView(engine, player.id);
    assert.equal(view.players[0].cards[4].known, false);
    assert.equal('value' in view.players[0].cards[4], false);
    assert.equal('penaltyValue' in view.event, false);
    assert.equal(view.log.some((entry) => entry.text.includes('5 点惩罚')), false);
  }
});

test('peek marks the chosen own card as known and reveals it only to the actor', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4], []);
  setHand(engine, 1, [5, 6, 7, 8]);
  drawValue(engine, 7);
  engine.action(actor.id, { type: 'draw' });
  assert.equal(
    engine.action(actor.id, { type: 'skill', targetPosition: 2 }).ok,
    true,
  );
  assert.equal(actor.known[2], true);
  assert.equal(engine.discard.at(-1).value, 7);
  const actorView = buildView(engine, actor.id);
  const otherView = buildView(engine, engine.players[1].id);
  assert.equal(actorView.reveals[0].kind, 'peek');
  assert.equal(actorView.reveals[0].value, 3);
  assert.equal(otherView.reveals.length, 0);
  assert.equal(JSON.stringify(otherView).includes('"kind":"peek"'), false);
});

test('spy reveals an opponent card only to the actor and does not teach the target', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4]);
  const target = setHand(engine, 1, [5, 6, 7, 8], []);
  drawValue(engine, 9);
  engine.action(actor.id, { type: 'draw' });
  assert.equal(
    engine.action(actor.id, {
      type: 'skill',
      targetPlayerId: target.id,
      targetPosition: 2,
    }).ok,
    true,
  );
  assert.equal(target.known[2], false);
  const actorView = buildView(engine, actor.id);
  const targetView = buildView(engine, target.id);
  const otherView = buildView(engine, target.id);
  assert.equal(actorView.reveals[0].kind, 'spy');
  assert.equal(actorView.reveals[0].value, 7);
  assert.equal(actorView.reveals[0].targetPlayerId, target.id);
  assert.equal(targetView.reveals.length, 0);
  assert.equal(otherView.reveals.length, 0);
  assert.equal(JSON.stringify(targetView).includes('"kind":"spy"'), false);
});

test('blind swap exchanges two cards and forgets both positions', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4], [1]);
  const target = setHand(engine, 1, [5, 6, 7, 8], [2]);
  drawValue(engine, 11);
  engine.action(actor.id, { type: 'draw' });
  assert.equal(
    engine.action(actor.id, {
      type: 'skill',
      targetPlayerId: target.id,
      myPosition: 1,
      targetPosition: 2,
    }).ok,
    true,
  );
  assert.deepEqual(actor.hand.map((card) => card.value), [1, 7, 3, 4]);
  assert.deepEqual(target.hand.map((card) => card.value), [5, 6, 2, 8]);
  assert.equal(actor.known[1], false);
  assert.equal(target.known[2], false);
  assert.equal(engine.discard.at(-1).value, 11);
});

test('invalid and out-of-turn actions are rejected without changing the table', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4]);
  const other = setHand(engine, 1, [5, 6, 7, 8]);
  drawValue(engine, 7);
  assert.equal(engine.action(other.id, { type: 'draw' }).ok, false);
  assert.equal(engine.action(actor.id, { type: 'call-cabo' }).ok, true);
  // Now it is the other player's extra turn; the original caller cannot act.
  assert.equal(engine.action(actor.id, { type: 'draw' }).ok, false);
  assert.equal(engine.action(other.id, { type: 'call-cabo' }).ok, false);
  engine.action(other.id, { type: 'draw' });
  assert.equal(engine.action(other.id, { type: 'swap', position: 99 }).ok, false);
  assert.equal(engine.action(other.id, { type: 'match', positions: [1, 1] }).ok, false);
  assert.equal(engine.action(other.id, { type: 'match', positions: [0] }).ok, false);
  assert.equal(engine.action(other.id, { type: 'skill' }).ok, false);
  assert.equal(engine.action(other.id, { type: 'skill', targetPosition: 0 }).ok, true);
  assert.equal(engine.phase, PHASE.SCORING);
});

test('CABO gives every other player exactly one extra turn, then scores', () => {
  const engine = makeTable(['甲', '乙', '丙']);
  const [a, b, c] = engine.players;
  setHand(engine, 0, [1, 1, 1, 1], [0, 1, 2, 3]);
  setHand(engine, 1, [5, 6, 7, 8], [0, 1, 2, 3]);
  setHand(engine, 2, [2, 3, 4, 5], [0, 1, 2, 3]);
  assert.equal(engine.action(a.id, { type: 'call-cabo' }).ok, true);
  assert.equal(engine.currentPlayer.id, b.id);
  assert.deepEqual(engine.extraQueue, [c.id]);
  assert.equal(engine.availableActions(b.id).includes('call-cabo'), false);
  drawValue(engine, 0);
  engine.action(b.id, { type: 'draw' });
  engine.action(b.id, { type: 'swap', position: 0 });
  assert.equal(engine.currentPlayer.id, c.id);
  drawValue(engine, 0);
  engine.action(c.id, { type: 'draw' });
  engine.action(c.id, { type: 'swap', position: 0 });
  assert.equal(engine.phase, PHASE.SCORING);
  assert.equal(engine.lastRound.caboCallerId, a.id);
  assert.equal(engine.lastRound.caboSuccess, true);
  assert.deepEqual(
    engine.lastRound.scores.map((score) => score.roundScore),
    [0, 21, 12],
  );
});

test('score sheet: CABO failure adds 10 to the caller hand and success zeroes them', () => {
  const players = (sums) => sums.map((values, index) => ({
    id: `p${index}`,
    hand: cards(values),
  }));
  // Caller has 14 points against 6 and 6: the new penalty is 14 + 10 = 24,
  // not the old 14 × 2 = 28.
  const failed = calculateRoundScores(players([[9, 5], [4, 2], [3, 3]]), 'p0');
  assert.equal(failed.caboSuccess, false);
  assert.deepEqual(Object.values(failed.roundScores), [24, 6, 6]);
  const succeeded = calculateRoundScores(players([[5], [5], [9]]), 'p0');
  assert.equal(succeeded.caboSuccess, true);
  assert.deepEqual(Object.values(succeeded.roundScores), [0, 5, 9]);
});

test('a failed CABO posts hand sum plus 10 to the caller total', () => {
  const engine = makeTable();
  setHand(engine, 0, [9, 5]); // 14 points, so the new penalty is 24, not 28.
  setHand(engine, 1, [4, 2]); // 6 points.
  assert.equal(engine.action(engine.players[0].id, { type: 'call-cabo' }).ok, true);
  assert.equal(engine.currentPlayer.id, engine.players[1].id);
  drawValue(engine, 8);
  assert.equal(engine.action(engine.players[1].id, { type: 'draw' }).ok, true);
  assert.equal(engine.action(engine.players[1].id, { type: 'discard' }).ok, true);
  assert.equal(engine.phase, PHASE.SCORING);
  assert.equal(engine.lastRound.caboSuccess, false);
  assert.equal(engine.players[0].totalScore, 24);
  assert.equal(engine.players[1].totalScore, 6);
});

test('kamikaze overrides CABO: holder scores zero and everyone else scores fifty', () => {
  const players = [
    { id: 'p0', hand: cards([12, 13, 12, 13]) },
    { id: 'p1', hand: cards([1, 2, 3, 4]) },
  ];
  const result = calculateRoundScores(players, 'p1');
  assert.equal(result.kamikazePlayerId, 'p0');
  assert.equal(result.caboSuccess, null);
  assert.deepEqual(result.roundScores, { p0: 0, p1: 50 });
});

test('exactly 100 resets to 50 once; above 100 ends the game', () => {
  const engine = makeTable();
  const [a, b] = engine.players;
  setHand(engine, 0, [1, 2, 3, 4]);
  setHand(engine, 1, [1, 2, 3, 4]);
  a.totalScore = 90;
  b.totalScore = 85;
  engine.phase = PHASE.PLAYING;
  engine._endRound();
  assert.equal(a.totalScore, 50);
  assert.equal(a.resetUsed, true);
  assert.equal(b.totalScore, 95);
  assert.equal(b.resetUsed, false);
  assert.equal(engine.phase, PHASE.SCORING);
  assert.deepEqual(engine.lastRound.hundredResetPlayerIds, [a.id]);
});

test('a total above 100 transitions to game over and picks the lowest score', () => {
  const engine = makeTable(['甲', '乙']);
  const [a, b] = engine.players;
  setHand(engine, 0, [1, 2, 3, 4]);
  setHand(engine, 1, [5, 6, 7, 8]);
  a.totalScore = 97;
  b.totalScore = 30;
  engine.phase = PHASE.PLAYING;
  engine._endRound();
  assert.equal(engine.phase, PHASE.OVER);
  assert.equal(engine.gameResult.winnerNames[0], '乙');
  assert.equal(a.totalScore, 107);
  assert.equal(b.totalScore, 56);
  const view = buildView(engine, a.id);
  assert.equal(view.players.every((p) => p.cards.every((c) => c.empty || c.known)), true);
  assert.equal(view.phase, PHASE.OVER);
});

test('next-round readiness rotates the starter, and rematch resets totals', () => {
  const engine = makeTable(['甲', '乙']);
  const [, b] = engine.players;
  setHand(engine, 0, [1, 2, 3, 4]);
  setHand(engine, 1, [1, 2, 3, 4]);
  engine.phase = PHASE.PLAYING;
  engine._endRound();
  engine.action(engine.players[0].id, { type: 'next-ready' });
  assert.equal(engine.phase, PHASE.SCORING);
  engine.action(b.id, { type: 'next-ready' });
  assert.equal(engine.phase, PHASE.PEEK);
  assert.equal(engine.roundNumber, 2);
  assert.equal(engine.currentPlayer.id, engine.players[1].id);
  assert.equal(engine.players[0].totalScore, 10);

  engine.phase = PHASE.OVER;
  engine.players[0].totalScore = 80;
  engine.players[1].totalScore = 90;
  assert.equal(engine.rematch().ok, true);
  assert.equal(engine.phase, PHASE.PEEK);
  assert.equal(engine.roundNumber, 1);
  assert.equal(engine.currentPlayer.id, engine.players[0].id);
  assert.equal(engine.players[0].totalScore, 0);
  assert.equal(engine.players[1].resetUsed, false);
});

test('empty deck reshuffles discards but keeps the current discard top', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4]);
  engine.deck = [];
  engine.discard = cards([6, 2]);
  assert.equal(engine.action(actor.id, { type: 'draw' }).ok, true);
  assert.equal(engine.discard.length, 1);
  assert.equal(engine.discard[0].value, 2);
  assert.equal(engine.pending.value, 6);
  assert.equal(engine.deck.length, 0);
});

test('an exhausted deck with too few discards ends the round safely', () => {
  const engine = makeTable();
  const actor = setHand(engine, 0, [1, 2, 3, 4]);
  engine.deck = [];
  engine.discard = cards([6]);
  assert.equal(engine.action(actor.id, { type: 'draw' }).ok, true);
  assert.equal(engine.phase, PHASE.SCORING);
  assert.equal(engine.pending, null);
  assert.equal(engine.deck.length, 0);
});

test('lobby validation: 2–4 players, no duplicates, no adding mid-game', () => {
  const engine = new CaboEngine({ random: seeded() });
  assert.equal(engine.startGame().ok, false);
  assert.equal(engine.addPlayer('甲', { isHost: true }).ok, true);
  assert.equal(engine.addPlayer('甲').ok, false);
  assert.equal(engine.addPlayer('乙').ok, true);
  assert.equal(engine.addPlayer('丙').ok, true);
  assert.equal(engine.addPlayer('丁').ok, true);
  assert.equal(engine.addPlayer('戊').ok, false);
  assert.equal(engine.startGame().ok, true);
  assert.equal(engine.addPlayer('新人').ok, false);
  assert.equal(engine.removePlayer(engine.players[1].id).ok, false);
  const view = buildView(engine, engine.players[0].id);
  assert.equal(view.players.length, 4);
  assert.ok(view.players.every((p) => p.cards.length === 4));
});
