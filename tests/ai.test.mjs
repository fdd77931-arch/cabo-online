import test from 'node:test';
import assert from 'node:assert/strict';

import { CaboEngine, PHASE, buildView } from '../docs/src/engine.js';
import {
  chooseBotAction,
  estimateHand,
  pickBotName,
  shouldCallCabo,
} from '../docs/src/ai.js';
import { HostController } from '../docs/src/controllers.js';

function seeded(seed = 17) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function setHand(player, values, known = []) {
  player.hand = values.map((value, index) => ({ id: `t${index}`, value }));
  player.known = values.map((_, index) => known.includes(index));
}

function makeBotTable({ ready = true } = {}) {
  const clock = { now: 10_000 };
  const engine = new CaboEngine({ random: seeded(5), clock: () => clock.now });
  const host = engine.addPlayer('房主', { isHost: true }).player;
  const bot = engine.addPlayer('小算盘', { isAi: true }).player;
  assert.equal(engine.startGame().ok, true);
  if (ready) assert.equal(engine.action(host.id, { type: 'peek-ready' }).ok, true);
  return { engine, host, bot, clock };
}

function giveBotTurn(engine, { pending = null } = {}) {
  engine.phase = PHASE.PLAYING;
  engine.caboCallerId = null;
  engine.currentIndex = engine.players.findIndex((player) => player.isAi);
  engine.pending = pending;
}

test('bot names fill free seats without colliding with human names', () => {
  assert.equal(pickBotName([{ name: '房主' }]), '小算盘');
  assert.equal(pickBotName([{ name: '小算盘' }, { name: '铁蛋' }]), '阿记');
  assert.equal(
    pickBotName([{ name: '小算盘' }, { name: '铁蛋' }, { name: '阿记' }]),
    '老K',
  );
  assert.equal(
    pickBotName([{ name: '小算盘' }, { name: '铁蛋' }, { name: '阿记' }, { name: '老K' }]),
    '机器人2',
  );
});

test('bots take a seat, look instantly, and never need a network peer', () => {
  const { engine, host, bot } = makeBotTable({ ready: false });
  assert.equal(bot.isAi, true);
  assert.equal(bot.connected, true);
  assert.equal(engine.phase, PHASE.PEEK);
  assert.equal(engine.readyForTurn.has(bot.id), true);
  assert.equal(engine.readyForTurn.has(host.id), false);
  assert.equal(engine.action(host.id, { type: 'peek-ready' }).ok, true);
  assert.equal(engine.phase, PHASE.PLAYING);
  const view = buildView(engine, host.id);
  assert.equal(view.players.find((player) => player.id === bot.id).isAi, true);
  assert.equal('aiMemory' in view.players.find((player) => player.id === bot.id), false);
});

test('a four-seat lobby accepts bots as seats and can remove a bot again', () => {
  const engine = new CaboEngine({ random: seeded(6), clock: () => 1_000 });
  const host = engine.addPlayer('房主', { isHost: true }).player;
  const bots = ['小算盘', '铁蛋', '阿记'].map((name) =>
    engine.addPlayer(name, { isAi: true }),
  );
  assert.ok(bots.every((entry) => entry.ok));
  assert.equal(engine.players.length, 4);
  assert.equal(engine.addPlayer('老K', { isAi: true }).ok, false);
  assert.equal(engine.removePlayer(host.id).ok, false);
  assert.equal(engine.removePlayer(bots[0].player.id).ok, true);
  assert.equal(engine.players.length, 3);
});

test('hand estimates count only remembered cards and use 6.5 for hidden cards', () => {
  const player = {
    hand: [12, 0, 13, 2].map((value) => ({ value })),
    known: [true, false, false, true],
  };
  const before = estimateHand(player);
  assert.equal(before.score, 27);
  assert.equal(before.known, 2);
  assert.equal(before.cards, 4);
  player.hand[1].value = 1;
  player.hand[2].value = 5;
  assert.equal(estimateHand(player).score, before.score);
});

test('bot calls CABO when its remembered hand is low, otherwise draws', () => {
  const { engine, bot } = makeBotTable();
  giveBotTurn(engine);
  engine.discard = [];
  setHand(bot, [0, 1, 2, 3], [0, 1, 2, 3]);
  assert.equal(shouldCallCabo(engine, bot), true);
  assert.deepEqual(chooseBotAction(engine, bot), { type: 'call-cabo' });

  setHand(bot, [10, 11, 12, 13], [0, 1, 2, 3]);
  assert.equal(shouldCallCabo(engine, bot), false);
  assert.deepEqual(chooseBotAction(engine, bot), { type: 'draw' });
});

test('bot takes a low discard, peeks unknown own cards, and spies without peeking', () => {
  const { engine, host, bot } = makeBotTable();
  giveBotTurn(engine);
  setHand(bot, [10, 11, 12, 13], [0, 1, 2, 3]);
  engine.discard = [{ id: 'd', value: 2 }];
  assert.deepEqual(chooseBotAction(engine, bot), { type: 'take-discard' });

  engine.discard = [];
  setHand(bot, [1, 2, 3, 4], [0, 3]);
  giveBotTurn(engine, { pending: { id: 'peek', value: 7, fromDiscard: false } });
  assert.deepEqual(chooseBotAction(engine, bot), { type: 'skill', targetPosition: 1 });

  setHand(bot, [1, 2, 3, 4], [0, 1, 2, 3]);
  setHand(host, [13, 6, 0, 9], []);
  bot.aiMemory = {};
  giveBotTurn(engine, { pending: { id: 'spy', value: 9, fromDiscard: false } });
  const spy = chooseBotAction(engine, bot);
  assert.deepEqual(spy, {
    type: 'skill',
    targetPlayerId: host.id,
    targetPosition: 0,
  });
  assert.equal(engine.action(bot.id, spy).ok, true);
  assert.equal(bot.aiMemory[host.id][0], 13);
  assert.equal(bot.aiMemory[host.id][2], undefined);
});

test('bot matches only pairs it knows and only when the hand improves', () => {
  const { engine, bot } = makeBotTable();
  giveBotTurn(engine, { pending: { id: 'draw', value: 5, fromDiscard: false } });
  setHand(bot, [3, 3, 6, 8], [0, 1, 2, 3]);
  assert.deepEqual(chooseBotAction(engine, bot), {
    type: 'match',
    positions: [0, 1],
  });

  setHand(bot, [3, 3, 6, 8], [0, 2, 3]); // Only one of the 3s is remembered.
  const action = chooseBotAction(engine, bot);
  assert.notEqual(action.type, 'match');

  setHand(bot, [3, 3, 9, 10], [0, 1, 2, 3]);
  giveBotTurn(engine, { pending: { id: 'draw', value: 7, fromDiscard: false } });
  assert.deepEqual(chooseBotAction(engine, bot), { type: 'swap', position: 3 });
});

test('bot swaps away a worse known card, or discards when nothing helps', () => {
  const { engine, bot } = makeBotTable();
  setHand(bot, [10, 2, 3, 4], [0, 1, 2, 3]);
  giveBotTurn(engine, { pending: { id: 'draw', value: 5, fromDiscard: false } });
  assert.deepEqual(chooseBotAction(engine, bot), { type: 'swap', position: 0 });

  setHand(bot, [1, 2, 4, 5], [0, 1, 2, 3]);
  giveBotTurn(engine, { pending: { id: 'draw', value: 6, fromDiscard: false } });
  assert.deepEqual(chooseBotAction(engine, bot), { type: 'discard' });
});

test('bot blind-swaps using spy memory and forgets positions changed by the swap', () => {
  const { engine, host, bot } = makeBotTable();
  setHand(bot, [4, 10, 2, 3], [0, 1, 2, 3]);
  setHand(host, [0, 13, 5, 7], []);
  bot.aiMemory = { [host.id]: { 0: 0, 2: 5, 3: 7 } };
  giveBotTurn(engine, { pending: { id: 'swap', value: 11, fromDiscard: false } });
  const action = chooseBotAction(engine, bot);
  assert.deepEqual(action, {
    type: 'skill',
    targetPlayerId: host.id,
    targetPosition: 0,
    myPosition: 1,
  });
  assert.equal(engine.action(bot.id, action).ok, true);
  assert.equal(bot.aiMemory[host.id][0], undefined);
  assert.equal(bot.known[1], false);
});

test('bot treats a discard-derived card as public and does not spend a spy on it', () => {
  const { engine, host, bot } = makeBotTable();
  setHand(bot, [4, 10, 2, 3], [0, 1, 2, 3]);
  setHand(host, [13, 6, 0, 9], []);
  host.publicKnown = [true, false, false, false];
  bot.aiMemory = {};
  giveBotTurn(engine, { pending: { id: 'spy', value: 9, fromDiscard: false } });
  const spy = chooseBotAction(engine, bot);
  assert.deepEqual(spy, {
    type: 'skill',
    targetPlayerId: host.id,
    targetPosition: 1,
  });

  // The public card is worth 0, lower than every card the bot remembers.
  setHand(host, [5, 0, 13, 7], []);
  host.publicKnown = [false, true, false, false];
  bot.aiMemory = { [host.id]: { 0: 5, 2: 13, 3: 7 } };
  giveBotTurn(engine, { pending: { id: 'swap', value: 11, fromDiscard: false } });
  assert.deepEqual(chooseBotAction(engine, bot), {
    type: 'skill',
    targetPlayerId: host.id,
    targetPosition: 1,
    myPosition: 1,
  });
});

test('bot memories are forgotten when a spied card is replaced, and reset next round', () => {
  const { engine, host, bot } = makeBotTable();
  setHand(host, [1, 2, 3, 4], [0, 1, 2, 3]);
  bot.aiMemory = { [host.id]: { 0: 7, 2: 3 } };
  giveBotTurn(engine, { pending: { id: 'swap', value: 9, fromDiscard: false } });
  engine.currentIndex = 0;
  assert.equal(engine.action(host.id, { type: 'swap', position: 0 }).ok, true);
  assert.equal(bot.aiMemory[host.id][0], undefined);
  assert.equal(bot.aiMemory[host.id][2], 3);

  bot.aiMemory = { [host.id]: { 2: 3 } };
  engine.phase = PHASE.PLAYING;
  engine._endRound();
  bot.aiMemory = { [host.id]: { 2: 3 } };
  engine.action(host.id, { type: 'next-ready' });
  engine.action(bot.id, { type: 'next-ready' });
  assert.equal(engine.phase, PHASE.PEEK);
  assert.deepEqual(bot.aiMemory, {});
  assert.equal(engine.readyForTurn.has(bot.id), true);
});

class FakeTransport {
  constructor() {
    this.connected = false;
    this.closed = false;
    this.onMessage = null;
    this.onStatus = null;
    this.published = [];
  }

  async connect() {
    this.connected = true;
    this.onStatus?.('online');
    return true;
  }

  publish(payload) {
    this.published.push(payload);
    return Promise.resolve(this.connected);
  }

  close() {
    this.connected = false;
    this.closed = true;
  }
}

test('host controller adds a bot, runs its turns automatically, and readies it between rounds', async (t) => {
  const clock = { now: 20_000 };
  const engine = new CaboEngine({ random: seeded(9), clock: () => clock.now });
  const host = engine.addPlayer('房主', { isHost: true }).player;
  const transport = new FakeTransport();
  let latest = null;
  const notices = [];
  const controller = new HostController({
    engine,
    transport,
    hostClientId: 'host_test_fixed',
    clock: () => clock.now,
    callbacks: {
      onState(view) {
        latest = view;
      },
      onNotice(message) {
        notices.push(message);
      },
    },
  });
  t.after(() => controller.dispose());
  await controller.start();

  const added = controller.addBot();
  assert.equal(added.ok, true);
  const bot = added.player;
  assert.equal(bot.isAi, true);
  assert.equal(latest.players.find((player) => player.id === bot.id).name, '小算盘');

  controller.startGame();
  assert.equal(engine.phase, PHASE.PEEK);
  assert.equal(latest.players.find((player) => player.id === bot.id).peekReady, true);
  controller.hostAction({ type: 'peek-ready' });
  assert.equal(engine.phase, PHASE.PLAYING);
  assert.equal(engine.currentPlayer.id, host.id);

  setHand(host, [1, 2, 3, 4], [0, 1, 2, 3]);
  setHand(bot, [10, 11, 12, 13], [0, 1, 2, 3]);
  engine.deck.push({ id: 'host-draw', value: 12 });
  controller.hostAction({ type: 'draw' });
  controller.hostAction({ type: 'discard' });
  assert.equal(engine.currentPlayer.id, bot.id);
  engine.deck.push({ id: 'bot-draw', value: 6 });

  clock.now += 50;
  controller.tick();
  assert.equal(engine.currentPlayer.id, bot.id, 'bot thinks briefly before acting');
  clock.now += 1_000;
  controller.tick();
  assert.equal(engine.pending.value, 6);
  clock.now += 1_000;
  controller.tick();
  assert.equal(engine.currentPlayer.id, host.id);
  assert.equal(bot.hand[3].value, 6);
  assert.equal(engine.reveals && Object.keys(engine.reveals).length, 0);

  // A bot is ready for the next round without the human having to prompt it.
  engine.phase = PHASE.PLAYING;
  engine._endRound();
  controller.broadcast();
  assert.equal(engine.phase, PHASE.SCORING);
  clock.now += 600;
  controller.tick();
  assert.equal(engine.readyForNext.has(bot.id), true);
  controller.hostAction({ type: 'next-ready' });
  assert.equal(engine.phase, PHASE.PEEK);
  assert.equal(engine.roundNumber, 2);
  assert.equal(latest.phase, PHASE.PEEK);
  assert.equal(notices.length, 0);
});

test('host controller can fill all four seats with bots and remove one before starting', async (t) => {
  const clock = { now: 30_000 };
  const engine = new CaboEngine({ random: seeded(3), clock: () => clock.now });
  engine.addPlayer('房主', { isHost: true });
  const controller = new HostController({
    engine,
    transport: new FakeTransport(),
    hostClientId: 'host_test_fixed',
    clock: () => clock.now,
  });
  t.after(() => controller.dispose());
  await controller.start();
  const names = [];
  for (let i = 0; i < 3; i += 1) {
    const added = controller.addBot();
    assert.equal(added.ok, true);
    names.push(added.player.name);
  }
  assert.deepEqual(names, ['小算盘', '铁蛋', '阿记']);
  assert.equal(controller.addBot().ok, false);
  const botId = engine.players.find((player) => player.isAi).id;
  assert.equal(controller.removeGuest(botId).ok, true);
  assert.equal(engine.players.length, 3);
  assert.equal(engine.phase, PHASE.LOBBY);
});

test('a four-seat table driven by the bot policy finishes a whole game without stalling', () => {
  const engine = new CaboEngine({ random: seeded(3), clock: () => 1_000 });
  const host = engine.addPlayer('房主', { isHost: true }).player;
  for (const name of ['小算盘', '铁蛋', '阿记']) {
    engine.addPlayer(name, { isAi: true });
  }
  engine.startGame();
  let guard = 0;
  while (engine.phase !== PHASE.OVER && guard < 5_000) {
    guard += 1;
    if (engine.phase === PHASE.PEEK) {
      engine.action(host.id, { type: 'peek-ready' });
    } else if (engine.phase === PHASE.PLAYING) {
      const player = engine.currentPlayer;
      const action = chooseBotAction(engine, player);
      assert.ok(action, `bot ${player.name} should have a legal action`);
      assert.equal(engine.action(player.id, action).ok, true);
    } else if (engine.phase === PHASE.SCORING) {
      for (const player of engine.players) {
        if (!engine.readyForNext.has(player.id)) {
          engine.action(player.id, { type: 'next-ready' });
        }
      }
    } else {
      assert.fail(`unexpected phase ${engine.phase}`);
    }
  }
  assert.equal(engine.phase, PHASE.OVER);
  assert.ok(guard < 5_000);
  assert.ok(engine.roundNumber >= 3 && engine.roundNumber <= 15);
  assert.equal(engine.gameResult.winnerIds.length >= 1, true);
  const lowest = Math.min(...engine.players.map((player) => player.totalScore));
  assert.equal(
    engine.gameResult.winnerIds.every(
      (id) => engine.getPlayer(id).totalScore === lowest,
    ),
    true,
  );
});
