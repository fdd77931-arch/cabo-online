import { PEEK_MS, TURN_TIME_MS, buildView, cleanName } from './engine.js';
import { chooseBotAction, fallbackBotAction, pickBotName } from './ai.js';
import {
  AI_ROUND_READY_MS,
  AI_THINK_MS,
  AUTOPLAY_GRACE_MS,
  GUEST_OFFLINE_AFTER_MS,
  HEARTBEAT_MS,
  HOST_OFFLINE_AFTER_MS,
  LOBBY_REMOVE_AFTER_MS,
} from './config.js';

/**
 * The host browser owns the authoritative engine. It admits guests, sends each
 * player an individually filtered snapshot, and keeps the game moving if a
 * guest drops out for too long.
 */
export class HostController {
  constructor({ engine, transport, hostClientId, callbacks = {}, clock = () => Date.now() }) {
    this.engine = engine;
    this.transport = transport;
    this.hostClientId = hostClientId;
    this.callbacks = callbacks;
    this.clock = clock;
    this.hostPlayerId = engine.players.find((player) => player.isHost)?.id ?? null;
    this.peers = new Map();
    this.blocked = new Set();
    this.revision = 0;
    this.started = false;
    this.stopped = false;
    this.status = 'idle';
    this.lastPresenceAt = 0;
    this.aiNextAt = 0;
    this.tickTimer = null;
    this.heartbeatTimer = null;
  }

  async start() {
    if (!this.hostPlayerId) throw new Error('找不到房主玩家');
    this.started = true;
    this.transport.onMessage = (message) => this.handleMessage(message);
    this.transport.onStatus = (status) => this.handleStatus(status);
    await this.transport.connect();
    this.startTimers();
    this.broadcast();
    return this;
  }

  startTimers() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.tick(), 700);
    this.heartbeatTimer = setInterval(() => this.sendPresence(), HEARTBEAT_MS);
  }

  handleStatus(status) {
    this.status = status;
    this.callbacks.onStatus?.(status);
    if (status === 'online' && this.started) {
      this.broadcast();
    }
  }

  sendPresence() {
    if (this.stopped || this.status !== 'online') return;
    const now = this.clock();
    if (now - this.lastPresenceAt < HEARTBEAT_MS * 0.7) return;
    this.lastPresenceAt = now;
    this.transport.publish({ kind: 'presence', from: 'host', ts: now });
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object' || this.stopped) return;
    const from = message.from;
    if (typeof from !== 'string' || from === this.hostClientId || from === 'host') return;
    if (message.kind === 'join') return this.guestJoin(from, message);
    if (message.kind === 'leave') return this.guestLeave(from);
    if (message.kind === 'action') {
      const peer = this.peers.get(from);
      if (!peer) {
        this.sendControl(from, 'notice', {
          message: '还没成功加入房间，请先返回首页重新加入。',
        });
        return;
      }
      peer.lastSeen = this.clock();
      const result = this.engine.action(peer.playerId, message.action || {});
      if (!result.ok) {
        this.sendControl(from, 'notice', { message: result.error || '这个操作现在不能执行' });
        return;
      }
      this.broadcast();
    }
  }

  guestJoin(clientId, message) {
    if (clientId.length < 6 || clientId.length > 80) return;
    if (this.blocked.has(clientId)) {
      this.sendControl(clientId, 'removed', { reason: '你已被房主移出房间' });
      return;
    }
    const now = this.clock();
    const existing = this.peers.get(clientId);
    if (existing) {
      existing.lastSeen = now;
      if (!existing.connected) {
        existing.connected = true;
        const changed = this.engine.setConnected(existing.playerId, true);
        if (changed) this.broadcast();
        else this.sendCurrentStateTo(clientId);
        return;
      }
      const ackRevision = Number.isFinite(message.ackRevision) ? message.ackRevision : -1;
      if (existing.lastSentRevision == null || ackRevision < existing.lastSentRevision) {
        this.sendCurrentStateTo(clientId);
      }
      return;
    }

    if (this.engine.phase !== 'lobby') {
      this.sendControl(clientId, 'rejected', {
        reason: '这局游戏已经开始了，请等房主开下一局后再加入。',
      });
      return;
    }
    const name = cleanName(message.name);
    const added = this.engine.addPlayer(name, { isHost: false, clientId });
    if (!added.ok) {
      this.sendControl(clientId, 'rejected', { reason: added.error });
      return;
    }
    this.peers.set(clientId, {
      clientId,
      playerId: added.player.id,
      lastSeen: now,
      connected: true,
      lastSentRevision: null,
    });
    this.broadcast();
  }

  guestLeave(clientId) {
    const peer = this.peers.get(clientId);
    if (!peer) return;
    const player = this.engine.getPlayer(peer.playerId);
    if (!player) {
      this.peers.delete(clientId);
      return;
    }
    if (this.engine.phase === 'lobby') {
      this.peers.delete(clientId);
      if (!player.isHost) {
        this.engine.removePlayer(peer.playerId);
        this.broadcast();
      }
    } else {
      peer.lastSeen = this.clock() - GUEST_OFFLINE_AFTER_MS;
      peer.connected = false;
      if (this.engine.setConnected(peer.playerId, false)) this.broadcast();
    }
  }

  hostAction(input) {
    const result = this.engine.action(this.hostPlayerId, input || {});
    if (!result.ok) {
      this.callbacks.onNotice?.(result.error || '这个操作现在不能执行');
      return result;
    }
    this.broadcast();
    return result;
  }

  startGame() {
    const result = this.engine.startGame();
    if (!result.ok) {
      this.callbacks.onNotice?.(result.error || '现在还不能开始');
      return result;
    }
    this.broadcast();
    return result;
  }

  addBot() {
    if (this.engine.phase !== 'lobby') {
      const result = { ok: false, error: '对局开始后不能再添加机器人' };
      this.callbacks.onNotice?.(result.error);
      return result;
    }
    const result = this.engine.addPlayer(pickBotName(this.engine.players), { isAi: true });
    if (!result.ok) {
      this.callbacks.onNotice?.(result.error || '现在不能添加机器人');
      return result;
    }
    this.broadcast();
    return result;
  }

  rematch() {
    const result = this.engine.rematch();
    if (!result.ok) {
      this.callbacks.onNotice?.(result.error || '现在还不能再来一局');
      return result;
    }
    this.broadcast();
    return result;
  }

  removeGuest(playerId) {
    const player = this.engine.getPlayer(playerId);
    if (player?.isAi) {
      const result = this.engine.removePlayer(playerId);
      if (!result.ok) {
        this.callbacks.onNotice?.(result.error || '现在不能移除机器人');
        return result;
      }
      this.broadcast();
      return result;
    }
    const entry = [...this.peers.values()].find((peer) => peer.playerId === playerId);
    if (!entry) return { ok: false, error: '找不到这名访客' };
    const result = this.engine.removePlayer(playerId);
    if (!result.ok) {
      this.callbacks.onNotice?.(result.error || '现在不能移除玩家');
      return result;
    }
    this.peers.delete(entry.clientId);
    this.blocked.add(entry.clientId);
    this.sendControl(entry.clientId, 'removed', { reason: '你已被房主移出房间' });
    this.broadcast();
    return result;
  }

  sendControl(clientId, control, extra = {}) {
    if (this.stopped) return Promise.resolve(false);
    return this.transport.publish({
      kind: 'control',
      from: 'host',
      ...(clientId ? { to: clientId } : {}),
      control,
      ...extra,
    });
  }

  broadcast() {
    if (this.stopped) return;
    if (this.engine.phase !== 'playing' || !this.engine.currentPlayer?.isAi) {
      this.aiNextAt = 0;
    }
    this.revision += 1;
    const rev = this.revision;
    const hostView = buildView(this.engine, this.hostPlayerId, { revision: rev });
    const outgoing = [];
    for (const peer of this.peers.values()) {
      if (!peer.connected) continue;
      const view = buildView(this.engine, peer.playerId, { revision: rev });
      outgoing.push({ peer, view });
    }
    // Reveals are one-shot payloads and must only be sent in this broadcast.
    this.engine.reveals = {};
    for (const { peer, view } of outgoing) {
      peer.lastSentRevision = rev;
      this.transport.publish({
        kind: 'state',
        from: 'host',
        to: peer.clientId,
        view,
      });
    }
    this.callbacks.onState?.(hostView);
  }

  sendCurrentStateTo(clientId) {
    if (this.stopped) return;
    const peer = this.peers.get(clientId);
    if (!peer || !peer.connected) return;
    this.revision += 1;
    const rev = this.revision;
    const view = buildView(this.engine, peer.playerId, { revision: rev });
    this.engine.reveals = {};
    peer.lastSentRevision = rev;
    this.transport.publish({ kind: 'state', from: 'host', to: clientId, view });
  }

  autoActionFor(player) {
    if (this.engine.pending) {
      if (this.engine.pending.fromDiscard) {
        const position = player.hand.findIndex(Boolean);
        return position >= 0 ? { type: 'swap', position } : null;
      }
      return { type: 'discard' };
    }
    return { type: 'draw' };
  }

  tick() {
    if (this.stopped || this.status !== 'online') return;
    const now = this.clock();
    let changed = false;

    for (const peer of this.peers.values()) {
      const player = this.engine.getPlayer(peer.playerId);
      if (!player) continue;
      if (peer.connected && now - peer.lastSeen > GUEST_OFFLINE_AFTER_MS) {
        peer.connected = false;
        if (this.engine.setConnected(peer.playerId, false)) changed = true;
      }
    }

    if (this.engine.phase === 'lobby') {
      for (const peer of [...this.peers.values()]) {
        if (!peer.connected && now - peer.lastSeen > LOBBY_REMOVE_AFTER_MS) {
          this.peers.delete(peer.clientId);
          if (this.engine.removePlayer(peer.playerId).ok) changed = true;
        }
      }
    }

    if (this.engine.phase === 'peek') {
      if (now - this.engine.peekStartedAt >= PEEK_MS) {
        for (const player of this.engine.players) {
          if (!this.engine.readyForTurn.has(player.id)) {
            this.engine.forcePeekReady(player.id);
            changed = true;
          }
        }
      }
    }

    if (this.engine.phase === 'scoring') {
      if (now - this.engine.turnChangedAt >= AI_ROUND_READY_MS) {
        for (const player of this.engine.players) {
          if (
            player.isAi &&
            !this.engine.readyForNext.has(player.id) &&
            this.engine.action(player.id, { type: 'next-ready' }).ok
          ) {
            changed = true;
          }
        }
      }
      for (const peer of this.peers.values()) {
        if (
          !peer.connected &&
          now - peer.lastSeen > GUEST_OFFLINE_AFTER_MS + AUTOPLAY_GRACE_MS &&
          !this.engine.readyForNext.has(peer.playerId)
        ) {
          if (this.engine.action(peer.playerId, { type: 'next-ready' }).ok) changed = true;
        }
      }
    }

    if (this.engine.phase === 'playing') {
      const current = this.engine.currentPlayer;
      const peer = current
        ? [...this.peers.values()].find((entry) => entry.playerId === current.id)
        : null;
      const offlineExpired =
        current &&
        peer &&
        !peer.connected &&
        now - peer.lastSeen > GUEST_OFFLINE_AFTER_MS + AUTOPLAY_GRACE_MS;
      const clockExpired =
        current &&
        !current.isAi &&
        now - this.engine.turnChangedAt >= TURN_TIME_MS;
      if (
        current &&
        !current.isAi &&
        (offlineExpired || clockExpired)
      ) {
        const action = this.autoActionFor(current);
        if (action && this.engine.action(current.id, action).ok) {
          changed = true;
          if (!offlineExpired) {
            const label =
              action.type === 'draw'
                ? '摸了一张牌'
                : action.type === 'discard'
                  ? '弃掉了摸到的牌'
                  : '换入了一张手牌';
            this.engine.note(`${current.name} 操作超过 60 秒，系统已自动${label}`, 'warning');
          }
        }
      }
      if (current?.isAi) {
        if (this.aiNextAt === 0) this.aiNextAt = now + AI_THINK_MS;
        if (now >= this.aiNextAt) {
          let action = chooseBotAction(this.engine, current);
          let result = action
            ? this.engine.action(current.id, action)
            : { ok: false };
          if (!result.ok) {
            const fallback = fallbackBotAction(this.engine, current);
            if (fallback) result = this.engine.action(current.id, fallback);
          }
          if (result.ok) changed = true;
          this.aiNextAt = result.ok ? now + AI_THINK_MS : now + 2_500;
        }
      } else {
        this.aiNextAt = 0;
      }
    }

    if (changed) this.broadcast();
  }

  async dissolve() {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    await this.transport.publish({
      kind: 'control',
      from: 'host',
      control: 'closed',
      reason: '房主已经解散房间',
    });
    // Give the serialized MQTT queue a brief moment to flush before teardown.
    await new Promise((resolve) => setTimeout(resolve, 180));
    this.transport.close();
    this.callbacks.onClosed?.('房间已解散');
  }

  clearTimers() {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.tickTimer = null;
    this.heartbeatTimer = null;
  }

  dispose() {
    this.stopped = true;
    this.clearTimers();
    this.transport.close();
  }
}

export class GuestController {
  constructor({ transport, clientId, name, callbacks = {}, clock = () => Date.now() }) {
    this.transport = transport;
    this.clientId = clientId;
    this.name = cleanName(name);
    this.callbacks = callbacks;
    this.clock = clock;
    this.revision = -1;
    this.lastJoinAt = 0;
    this.lastHostContact = 0;
    this.hostOnline = false;
    this.status = 'idle';
    this.joined = false;
    this.closed = false;
    this.tickTimer = null;
  }

  async start() {
    this.transport.onMessage = (message) => this.handleMessage(message);
    this.transport.onStatus = (status) => this.handleStatus(status);
    await this.transport.connect();
    this.sendJoin(true);
    this.tickTimer = setInterval(() => this.tick(), 700);
    return this;
  }

  handleStatus(status) {
    this.status = status;
    this.callbacks.onStatus?.(status);
    if (status === 'online') {
      this.sendJoin(true);
    } else if (this.hostOnline) {
      this.setHostOnline(false);
    }
  }

  sendJoin(force = false) {
    if (this.closed || this.status !== 'online') return;
    const now = this.clock();
    if (!force && now - this.lastJoinAt < HEARTBEAT_MS) return;
    this.lastJoinAt = now;
    this.transport.publish({
      kind: 'join',
      from: this.clientId,
      name: this.name,
      ackRevision: this.revision,
    });
  }

  setHostOnline(online) {
    if (this.hostOnline === online) return;
    this.hostOnline = online;
    this.callbacks.onHostStatus?.(online);
    if (online) this.callbacks.onStatus?.(this.status);
  }

  touchHost() {
    this.lastHostContact = this.clock();
    this.setHostOnline(true);
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object' || this.closed) return;
    if (message.from !== 'host') return;
    if (message.to && message.to !== this.clientId) return;
    if (message.kind === 'presence') {
      this.touchHost();
      return;
    }
    if (message.kind === 'control') {
      const handler = this.callbacks.onControl;
      if (message.control === 'closed') {
        this.closed = true;
        this.clearTimers();
        handler?.(message.control, message);
        this.callbacks.onClosed?.(message.reason || '房主结束了房间');
        this.transport.close();
        return;
      }
      handler?.(message.control, message);
      return;
    }
    if (message.kind !== 'state' || !message.view) return;
    const view = message.view;
    if (typeof view.revision === 'number' && view.revision < this.revision) return;
    this.revision = view.revision;
    this.touchHost();
    if (!this.joined) {
      this.joined = true;
      this.callbacks.onJoined?.(view);
    }
    this.callbacks.onState?.(view);
  }

  tick() {
    if (this.closed) return;
    this.sendJoin(false);
    if (this.hostOnline && this.clock() - this.lastHostContact > HOST_OFFLINE_AFTER_MS) {
      this.setHostOnline(false);
    }
  }

  action(action) {
    if (this.closed || this.status !== 'online') return false;
    this.transport.publish({
      kind: 'action',
      from: this.clientId,
      action,
    });
    return true;
  }

  leave() {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    if (this.status === 'online') {
      this.transport.publish({ kind: 'leave', from: this.clientId });
    }
    // Allow the leave packet to enter the outbound queue before closing.
    setTimeout(() => this.transport.close(), 100);
  }

  clearTimers() {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
  }
}
