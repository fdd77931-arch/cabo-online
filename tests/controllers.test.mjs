import test from 'node:test';
import assert from 'node:assert/strict';

import { CaboEngine, PHASE } from '../docs/src/engine.js';
import { GuestController, HostController } from '../docs/src/controllers.js';
import {
  AUTOPLAY_GRACE_MS,
  GUEST_OFFLINE_AFTER_MS,
} from '../docs/src/config.js';

class FakeTransport {
  constructor(bus) {
    this.bus = bus;
    this.onMessage = null;
    this.onStatus = null;
    this.connected = false;
    this.closed = false;
  }

  async connect() {
    this.connected = true;
    this.closed = false;
    this.onStatus?.('online');
    return true;
  }

  publish(payload) {
    if (!this.connected || this.closed) return Promise.resolve(false);
    this.bus.deliver(payload);
    return Promise.resolve(true);
  }

  goOffline() {
    this.connected = false;
    this.onStatus?.('offline');
  }

  goOnline() {
    this.connected = true;
    this.closed = false;
    this.onStatus?.('online');
  }

  close() {
    this.closed = true;
    this.connected = false;
  }
}

class FakeBus {
  constructor() {
    this.transports = [];
  }

  create() {
    const transport = new FakeTransport(this);
    this.transports.push(transport);
    return transport;
  }

  deliver(payload) {
    for (const transport of this.transports) {
      const copy = structuredClone(payload);
      queueMicrotask(() => {
        if (transport.connected && !transport.closed) transport.onMessage?.(copy);
      });
    }
  }
}

async function flush(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function seeded(seed = 9) {
  let value = seed;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 2 ** 32;
  };
}

async function makeHost(clock) {
  const engine = new CaboEngine({ random: seeded(3), clock: () => clock.now });
  const added = engine.addPlayer('房主', { isHost: true });
  assert.equal(added.ok, true);
  const bus = new FakeBus();
  const transport = bus.create();
  const notices = [];
  const statuses = [];
  let latest = null;
  const host = new HostController({
    engine,
    transport,
    hostClientId: 'host_client_fixed',
    clock: () => clock.now,
    callbacks: {
      onState(view) {
        latest = view;
      },
      onNotice(message) {
        notices.push(message);
      },
      onStatus(status) {
        statuses.push(status);
      },
    },
  });
  await host.start();
  await flush();
  return { host, engine, bus, notices, statuses, getView: () => latest };
}

async function addGuest(bus, clock, name, suffix = 'a') {
  const transport = bus.create();
  let latest = null;
  const notices = [];
  const rejections = [];
  let hostOnline = false;
  const guest = new GuestController({
    transport,
    clientId: `guest_${suffix}_client`,
    name,
    clock: () => clock.now,
    callbacks: {
      onState(view) {
        latest = view;
      },
      onHostStatus(online) {
        hostOnline = online;
      },
      onControl(control, message) {
        if (control === 'notice') notices.push(message.message);
        if (control === 'rejected') rejections.push(message.reason);
      },
    },
  });
  await guest.start();
  await flush();
  return {
    guest,
    transport,
    notices,
    rejections,
    getView: () => latest,
    isHostOnline: () => hostOnline,
  };
}

function drawValue(engine, value) {
  engine.deck.push({ id: `test-${value}-${engine.deck.length}`, value });
}

test('host admits guests up to four seats and rejects a fifth', async () => {
  const clock = { now: 1_000 };
  const { host, engine, bus, getView } = await makeHost(clock);
  const guests = [];
  for (const [index, name] of ['甲', '乙', '丙'].entries()) {
    guests.push(await addGuest(bus, clock, name, String(index)));
  }
  await flush();
  assert.equal(engine.players.length, 4);
  assert.equal(engine.players.filter((player) => !player.isHost).every((p) => p.connected), true);
  assert.equal(getView().players.length, 4);
  assert.deepEqual(getView().players.map((player) => player.name), ['房主', '甲', '乙', '丙']);

  const extra = await addGuest(bus, clock, '第五人', 'x');
  await flush();
  assert.equal(engine.players.length, 4);
  assert.ok(extra.rejections.length >= 1);
  assert.match(extra.rejections[0], /房间已满/);
  assert.equal(extra.getView(), null);

  for (const entry of guests) entry.guest.leave();
  extra.guest.leave();
  host.dispose();
  await flush(4);
});

test('each guest gets a private view and only valid room actions reach the engine', async () => {
  const clock = { now: 2_000 };
  const { host, engine, bus, getView } = await makeHost(clock);
  const guest = await addGuest(bus, clock, '小满', 'a');
  host.startGame();
  // Consent on the first peek screen.
  guest.guest.action({ type: 'peek-ready' });
  await flush();
  host.hostAction({ type: 'peek-ready' });
  await flush();
  assert.equal(engine.phase, PHASE.PLAYING);
  assert.equal(guest.getView().phase, PHASE.PLAYING);
  assert.equal(guest.getView().currentPlayerId, engine.players[0].id);

  const hostPlayer = engine.players[0];
  hostPlayer.hand = [1, 2, 3, 4].map((value, index) => ({ id: `h${index}`, value }));
  hostPlayer.known = [true, false, false, true];
  assert.equal(host.hostAction({ type: 'draw' }).ok, true);
  await flush();
  // The active player receives their own card, but the guest never does.
  assert.ok(getView().pending);
  assert.equal(guest.getView().pending, null);
  assert.equal(guest.getView().players[0].cards.some((card) => 'value' in card), false);
  // An action sent on the host's turn is rejected without mutating the table.
  guest.guest.action({ type: 'draw' });
  await flush();
  assert.equal(guest.getView().pending, null);
  assert.ok(engine.pending);
  assert.equal(engine.currentPlayer.id, hostPlayer.id);
  assert.ok(guest.notices.length >= 1);

  host.hostAction({ type: 'discard' });
  await flush();
  assert.equal(engine.currentPlayer.id, guest.getView().viewerId);
  // A decision action used at the wrong stage is also rejected cleanly.
  guest.guest.action({ type: 'swap', position: 0 });
  await flush();
  assert.ok(guest.notices.length >= 2);
  assert.equal(guest.getView().pending, null);

  // The guest can draw on their turn and sees the private card value.
  drawValue(engine, 7);
  guest.guest.action({ type: 'draw' });
  await flush();
  assert.equal(guest.getView().pending.value, 7);
  assert.equal(getView().pending, null);
  guest.guest.action({ type: 'discard' });
  await flush();
  assert.equal(engine.currentPlayer.id, hostPlayer.id);

  guest.guest.leave();
  host.dispose();
  await flush(4);
});

test('a disconnected guest is marked offline, auto-played, and can rejoin the same seat', async () => {
  const clock = { now: 3_000 };
  const { host, engine, bus } = await makeHost(clock);
  const guest = await addGuest(bus, clock, '小满', 'a');
  host.startGame();
  guest.guest.action({ type: 'peek-ready' });
  host.hostAction({ type: 'peek-ready' });
  await flush();
  // Move the turn to the guest so autoplay has something to do.
  host.hostAction({ type: 'draw' });
  host.hostAction({ type: 'discard' });
  await flush();
  const guestPlayer = engine.players[1];
  assert.equal(engine.currentPlayer.id, guestPlayer.id);

  guest.transport.goOffline();
  await flush();
  clock.now += GUEST_OFFLINE_AFTER_MS + 100;
  host.tick();
  assert.equal(guestPlayer.connected, false);
  clock.now += AUTOPLAY_GRACE_MS + 100;
  host.tick();
  assert.equal(engine.currentPlayer.id, guestPlayer.id);
  assert.ok(engine.pending);
  clock.now += 1_000;
  host.tick();
  assert.equal(engine.pending, null);
  assert.equal(engine.currentPlayer.id, engine.players[0].id);

  guest.transport.goOnline();
  await flush();
  clock.now += 100;
  host.tick();
  guest.guest.tick();
  await flush();
  assert.equal(guestPlayer.connected, true);
  assert.equal(guest.isHostOnline(), true);
  assert.ok(guest.getView());
  assert.equal(guest.getView().viewerId, guestPlayer.id);

  guest.guest.leave();
  host.dispose();
  await flush(4);
});

test('peek timeout starts the game once heartbeats keep the guest marked online', async () => {
  const clock = { now: 4_000 };
  const { host, engine, bus, getView } = await makeHost(clock);
  const guest = await addGuest(bus, clock, '小满', 'a');
  host.startGame();
  await flush();
  assert.equal(engine.phase, PHASE.PEEK);
  clock.now += 13_000;
  guest.guest.tick();
  await flush();
  host.tick();
  await flush();
  assert.equal(engine.phase, PHASE.PLAYING);
  assert.equal(getView().phase, PHASE.PLAYING);
  assert.equal(guest.getView().phase, PHASE.PLAYING);
  guest.guest.leave();
  host.dispose();
  await flush(4);
});

test('an idle human gets a 60-second clock and is auto-played at expiry', async () => {
  const clock = { now: 6_000 };
  const { host, engine } = await makeHost(clock);
  const added = host.addBot();
  assert.equal(added.ok, true);
  host.startGame();
  host.hostAction({ type: 'peek-ready' });
  assert.equal(engine.phase, PHASE.PLAYING);
  assert.equal(engine.currentPlayer.id, engine.players.find((p) => p.isHost).id);

  clock.now += 59_000;
  host.tick();
  assert.equal(engine.pending, null, '59 seconds is not yet the deadline');

  clock.now += 2_000;
  host.tick();
  assert.ok(engine.pending, 'expired clock auto-draws');
  assert.match(engine.log.at(-1).text, /操作超过 60 秒/);
  assert.equal(engine.currentPlayer.id, engine.players.find((p) => p.isHost).id);

  clock.now += 60_000;
  host.tick();
  assert.equal(engine.pending, null, 'expired decision auto-discards the drawn card');
  assert.equal(engine.currentPlayer.isAi, true);
  assert.match(engine.log.at(-1).text, /操作超过 60 秒/);
  host.dispose();
  await flush(4);
});

test('host actions during scoring fan out and rematch resets the table', async () => {
  const clock = { now: 5_000 };
  const { host, engine, bus } = await makeHost(clock);
  const guest = await addGuest(bus, clock, '小满', 'a');
  host.startGame();
  guest.guest.action({ type: 'peek-ready' });
  host.hostAction({ type: 'peek-ready' });
  await flush();
  engine.phase = PHASE.PLAYING;
  engine._endRound();
  host.broadcast();
  await flush();
  assert.equal(guest.getView().phase, PHASE.SCORING);
  assert.ok(guest.getView().lastRound);
  assert.ok(guest.getView().players.every((player) => player.cards.every((card) => card.empty || card.known)));

  guest.guest.action({ type: 'next-ready' });
  await flush();
  assert.equal(engine.phase, PHASE.SCORING);
  host.hostAction({ type: 'next-ready' });
  await flush();
  assert.equal(engine.phase, PHASE.PEEK);
  assert.equal(engine.roundNumber, 2);
  assert.equal(engine.currentPlayer.id, engine.players[1].id);

  engine.phase = PHASE.OVER;
  engine.gameResult = { winnerIds: [engine.players[0].id], winnerNames: ['房主'], lowestScore: 10 };
  engine.lastRound = engine.lastRound ?? {
    number: 2,
    scores: engine.players.map((p) => ({
      playerId: p.id,
      name: p.name,
      handValues: p.hand.map((card) => card?.value ?? null),
      handSum: 0,
      roundScore: 0,
      totalScore: p.totalScore,
      resetUsed: p.resetUsed,
    })),
    caboCallerId: null,
    caboSuccess: null,
    kamikazePlayerId: null,
    hundredResetPlayerIds: [],
  };
  host.broadcast();
  await flush();
  assert.equal(guest.getView().phase, PHASE.OVER);
  host.rematch();
  await flush();
  assert.equal(engine.phase, PHASE.PEEK);
  assert.equal(engine.players[0].totalScore, 0);
  assert.equal(guest.getView().phase, PHASE.PEEK);

  guest.guest.leave();
  host.dispose();
  await flush(4);
});
