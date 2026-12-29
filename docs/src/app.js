import {
  CABO_FAILURE_PENALTY,
  CaboEngine,
  PHASE,
  SKILL_LABELS,
  buildView,
  cleanName,
} from './engine.js';
import {
  createRoomContext,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
  randomId,
} from './crypto.js';
import { RelayTransport } from './relay.js';
import { GuestController, HostController } from './controllers.js';

const $ = (id) => document.getElementById(id);
const dom = {
  landing: $('landing'),
  room: $('room'),
  peekLayer: $('peekLayer'),
  revealLayer: $('revealLayer'),
  flightLayer: $('flightLayer'),
  logLayer: $('logLayer'),
  bannerLayer: $('bannerLayer'),
  toastLayer: $('toastLayer'),
  connectionLayer: $('connectionLayer'),
  connectionTitle: $('connectionTitle'),
  connectionText: $('connectionText'),
  connectionActions: $('connectionActions'),
  rulesDialog: $('rulesDialog'),
  caboDialog: $('caboDialog'),
  roundDialog: $('roundDialog'),
  roundDialogBody: $('roundDialogBody'),
  leaveDialog: $('leaveDialog'),
  leaveTitle: $('leaveTitle'),
  leaveText: $('leaveText'),
  entryForm: $('entryForm'),
  tabs: document.querySelector('.entry-tabs'),
  tabCreate: $('tabCreate'),
  tabJoin: $('tabJoin'),
  codeGroup: $('codeGroup'),
  nameInput: $('nameInput'),
  codeInput: $('codeInput'),
  entryHint: $('entryHint'),
  entryError: $('entryError'),
  entrySubmit: $('entrySubmit'),
  entrySubmitLabel: $('entrySubmitLabel'),
};

const NAME_KEY = 'cabo.nickname.v1';
const CLIENT_PREFIX = 'cabo.clientId.v1.';
const RELAY_LABEL = {
  idle: '联机中…',
  connecting: '联机中…',
  online: '联机在线',
  offline: '联机断开',
};

const state = {
  tab: 'create',
  busy: false,
  busyLabel: '',
  entryError: '',
  role: null,
  code: null,
  context: null,
  transport: null,
  controller: null,
  engine: null,
  view: null,
  hostClientId: null,
  clientId: null,
  playerId: null,
  relayStatus: 'idle',
  hostOnline: false,
  joining: false,
  mode: null,
  interactionSig: '',
  handSelection: new Set(),
  blindSwapOwn: null,
  blindSwapTarget: null,
  reveal: null,
  awaitingAction: false,
  lastEventSeq: 0,
  hasSeenState: false,
  flashEvent: null,
  logOpen: false,
  connectionVisible: false,
  connectionSig: '',
  turnDeadline: 0,
  turnDurationMs: 60_000,
  turnName: '',
  turnIsMine: false,
};

const timers = {
  reveal: null,
  action: null,
  join: null,
  banner: null,
};

const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

function initialOf(name) {
  const chars = Array.from(String(name ?? '').trim());
  return chars[0] || '?';
}

function avatarOf(player) {
  return player?.isAi ? '机' : initialOf(player?.name ?? '');
}

function storageGet(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(storage, key, value) {
  try {
    storage.setItem(key, value);
  } catch {
    // Private browsing may disable storage. The game still works for this tab.
  }
}

function storageRemove(storage, key) {
  try {
    storage.removeItem(key);
  } catch {
    // Ignore unavailable storage.
  }
}

function clientStorageKey(code) {
  return `${CLIENT_PREFIX}${code}`;
}

function clearGuestClientKey() {
  if (state.code) storageRemove(sessionStorage, clientStorageKey(state.code));
}

function cardFront(value) {
  return `./assets/cards/card_${Number(value)}.webp`;
}

const CARD_BACK = './assets/cards/card_back.webp';
const EYE_SVG =
  '<svg class="eye-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.7-7 10-7 10 7 10 7-3.7 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
const FLIGHT_LEAD_IN_MS = 180;

function cardImage(value, faceUp) {
  return faceUp ? cardFront(value) : CARD_BACK;
}

function renderCard({
  value = null,
  faceUp = false,
  empty = false,
  sizeClass = '',
  interactive = false,
  kind = 'own',
  ownerId = '',
  index = 0,
  selected = false,
  flash = false,
  label = '',
  ribbon = '',
  unknown = false,
}) {
  const classes = ['card', sizeClass];
  if (selected) classes.push('is-selected');
  if (flash && !empty) classes.push('is-flash');
  const slotAttr = ownerId ? ` data-slot="${esc(ownerId)}:${index}"` : '';
  if (empty) {
    return `<div class="${classes.join(' ')} card--empty"${slotAttr} aria-label="空位"><span>空</span></div>`;
  }
  const trulyFaceUp = faceUp && value !== null && value !== undefined;
  const inner = [
    `<img src="${cardImage(value, trulyFaceUp)}" alt="" draggable="false" />`,
    selected ? '<span class="card-selected-mark">已选</span>' : '',
    ribbon ? `<span class="card-ribbon">${esc(ribbon)}</span>` : '',
    unknown ? '<span class="card-unknown-mark" aria-hidden="true">?</span>' : '',
  ].join('');
  if (interactive) {
    return `<button type="button" class="${classes.join(' ')}"${slotAttr} data-pick="${kind}" data-owner="${esc(ownerId)}" data-index="${index}" aria-label="${esc(label)}" aria-pressed="${selected ? 'true' : 'false'}">${inner}</button>`;
  }
  return `<div class="${classes.join(' ')}"${slotAttr} role="img" aria-label="${esc(label)}">${inner}</div>`;
}

function relayInfo() {
  let status = state.relayStatus;
  if (status === 'online' && state.role === 'guest' && state.view && !state.hostOnline) {
    status = 'connecting';
  }
  if (!['online', 'connecting', 'offline'].includes(status)) status = 'connecting';
  const label =
    status === 'online'
      ? '联机在线'
      : status === 'offline'
        ? '正在重连'
        : state.role === 'guest' && state.view && !state.hostOnline
          ? '等待房主'
          : '联机中…';
  return { status, label };
}

function relayPill() {
  const { status, label } = relayInfo();
  return `<span class="status-pill" data-status="${status}"><i aria-hidden="true"></i><span>${label}</span></span>`;
}

function phaseSummary(view) {
  const current = view.players.find((player) => player.id === view.currentPlayerId);
  if (view.phase === PHASE.LOBBY) return '等人入座';
  if (view.phase === PHASE.PEEK) return '先记住最左和最右';
  if (view.phase === PHASE.SCORING) return '本局结算';
  if (view.phase === PHASE.OVER) return '整场结束';
  if (view.caboCallerId) {
    return view.currentPlayerId === view.viewerId
      ? 'CABO 已叫 · 你的回合'
      : `CABO 已叫 · 等 ${current?.name ?? '玩家'}`;
  }
  if (view.currentPlayerId === view.viewerId) return '轮到你了';
  return `等待 ${current?.name ?? '玩家'}`;
}

function headerHtml(view, lobby = false) {
  const center = lobby
    ? `<span class="round-pill"><b>房间 ${esc(state.code)}</b><span class="sep"></span>${esc(phaseSummary(view))}</span>`
    : `<span class="round-pill"><b>第 ${view.roundNumber} 局</b><span class="sep"></span>${esc(phaseSummary(view))}</span>`;
  return `
    <header class="room-header">
      <div class="brand" aria-label="CABO!">
        <span class="brand-tile" aria-hidden="true">C!</span>
        <span class="brand-word">CABO<span>!</span></span>
      </div>
      <div class="header-center">${center}</div>
      <div class="header-actions">
        ${relayPill()}
        <button class="header-button" type="button" data-action="toggle-log" aria-haspopup="dialog">动态</button>
        <button class="header-button" type="button" data-action="open-rules">玩法</button>
        <button class="header-button" type="button" data-action="request-leave">离开</button>
      </div>
    </header>`;
}

function inviteLink(code) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', code);
  return url.toString();
}

function renderLobby(view) {
  const players = view.players;
  let seats = '';
  for (let index = 0; index < 4; index += 1) {
    const player = players[index];
    if (!player) {
      seats += `
        <div class="seat is-empty">
          <span class="seat-avatar" aria-hidden="true">+</span>
          <div class="seat-info">
            <div class="seat-name">还空着</div>
            <div class="seat-meta">等朋友，或由房主加机器人</div>
          </div>
        </div>`;
      continue;
    }
    const isYou = player.id === view.viewerId;
    const classes = ['seat'];
    if (isYou) classes.push('is-you');
    if (player.isAi) classes.push('is-bot');
    if (!player.connected) classes.push('is-offline');
    const tags = [];
    if (player.isHost) tags.push('<span class="seat-tag">房主</span>');
    if (isYou) tags.push('<span class="seat-tag is-lime">你</span>');
    if (player.isAi) tags.push('<span class="seat-tag is-bot">机器人</span>');
    if (!player.connected) tags.push('<span class="seat-tag is-coral">离线</span>');
    if (!tags.length) tags.push('<span class="seat-tag">已入座</span>');
    const meta = player.isAi
      ? '会自动看牌、出牌和叫 CABO'
      : !player.connected
        ? '暂时离线，正在等待重连'
        : player.isHost
          ? '准备开局，等朋友入座'
          : isYou
            ? '这是你的座位'
            : '已入座，等房主发牌';
    const canRemove = view.viewerIsHost && !player.isHost;
    seats += `
      <div class="${classes.join(' ')}">
        <span class="seat-avatar" aria-hidden="true">${esc(avatarOf(player))}</span>
        <div class="seat-info">
          <div class="seat-name"><span>${esc(player.name)}</span>${tags.join('')}</div>
          <div class="seat-meta">${meta}</div>
        </div>
        ${canRemove ? `<button class="seat-remove" type="button" data-action="remove-player" data-player-id="${esc(player.id)}" aria-label="将 ${esc(player.name)} 移出房间">移出</button>` : ''}
      </div>`;
  }

  const allHumansConnected = players
    .filter((player) => !player.isAi)
    .every((player) => player.connected);
  const count = players.length;
  const botCount = players.filter((player) => player.isAi).length;
  const humanCount = count - botCount;
  const hasHumanGuest = players.some((player) => !player.isHost && !player.isAi);
  let footerControl = '';
  if (view.viewerIsHost) {
    let disabled = count < 2 || !allHumansConnected;
    let label = '开始游戏';
    if (count < 2) label = '还差 1 席（可加机器人）';
    else if (!allHumansConnected) label = '等待掉线玩家';
    else if (botCount > 0 && humanCount === 1) label = `开始游戏 · 1 人 + ${botCount} 机`;
    else label = `开始游戏 · ${count} 人`;
    footerControl = `<button class="button button-primary lobby-start" type="button" data-action="start-game" ${disabled ? 'disabled' : ''}>${label}</button>`;
  } else {
    footerControl = '<span class="lobby-waiting"><i aria-hidden="true"></i> 等待房主开始游戏</span>';
  }
  const addBotButton = view.viewerIsHost
    ? `<button class="button button-ghost lobby-add-bot" type="button" data-action="add-bot" ${count >= 4 ? 'disabled' : ''}>${count >= 4 ? '座位已满' : '＋ 添加机器人'}</button>`
    : '';

  const title =
    !view.viewerIsHost
      ? '你已入座，等房主发牌。'
      : count >= 4
        ? '人齐了，随时可以开局。'
        : count < 2
          ? '先请一位朋友，或让机器人入座。'
          : botCount > 0 && !hasHumanGuest
            ? '机器人已入座，随时可以开局。'
            : '牌桌摆好了，等朋友入座。';
  const subtitle = view.viewerIsHost
    ? '你是今晚的房主。把邀请链接发给朋友；找不到人时，点「添加机器人」也能立刻开局。'
    : '房主开始游戏后，所有人会自动进入牌桌，不需要刷新页面。';

  return `
    ${headerHtml(view, true)}
    <main class="lobby-layout">
      <section class="lobby-main" aria-labelledby="lobbyTitle">
        <p class="lobby-kicker">THE TABLE IS SET</p>
        <h1 class="lobby-title" id="lobbyTitle">${title}</h1>
        <p class="lobby-subtitle">${subtitle}</p>
        <div class="seat-grid" aria-label="玩家座位">${seats}</div>
        <div class="lobby-bottom">
          <span class="lobby-count"><b>${count}</b> / 4 席已入座${botCount ? ` · ${botCount} 个机器人` : ''}</span>
          <div class="lobby-controls">
            ${addBotButton}
            ${footerControl}
          </div>
        </div>
      </section>
      <aside class="lobby-side" aria-label="邀请朋友和玩法提示">
        <p class="side-kicker">INVITE YOUR PEOPLE</p>
        <p class="invite-title">把这串房间码告诉朋友：</p>
        <div class="room-code-large" id="roomCodeText">${esc(state.code)}</div>
        <div class="invite-actions">
          <button class="copy-button is-primary" type="button" data-action="copy-code">复制房间号</button>
          <button class="copy-button" type="button" data-action="copy-link">复制邀请链接</button>
        </div>
        <p class="invite-link-preview">${esc(inviteLink(state.code))}</p>
        <ol class="lobby-rule-list">
          <li><b>1</b><span>朋友打开链接，填个昵称就能加入同一张牌桌。</span></li>
          <li><b>2</b><span>每人 4 张牌，开局先记住最左和最右两张。</span></li>
          <li><b>3</b><span>降低手牌点数，叫出 CABO；累计超过 100 分，最低分获胜。</span></li>
          <li><b>AI</b><span>找不到人？房主点「添加机器人」，1 位真人也能先练手。</span></li>
        </ol>
        <p class="invite-link-preview" style="border-style: solid; margin-top: 16px">联机提示：房主请保持页面打开并尽量停留在前台，这样朋友才能持续连接房主。房主退出会解散房间。</p>
      </aside>
    </main>`;
}

function flashSetFor(view, event) {
  const set = new Set();
  if (!event) return set;
  const add = (playerId, position) => {
    if (playerId && Number.isInteger(position)) set.add(`${playerId}:${position}`);
  };
  if (event.kind === 'swap') add(event.actorId, event.position);
  if (event.kind === 'match') {
    for (const position of event.positions || []) add(event.actorId, position);
    add(event.actorId, event.penaltyPosition);
  }
  if (event.kind === 'skill' && event.skill === 'swap') {
    add(event.actorId, event.myPosition);
    add(event.targetPlayerId, event.targetPosition);
  }
  if (event.kind === 'skill' && event.skill === 'peek') {
    add(event.actorId, event.targetPosition);
  }
  return set;
}

function activeRevealFor(view, playerId, position) {
  const reveal = state.reveal;
  if (!reveal) return null;
  if (reveal.kind === 'peek' && reveal.position === position && playerId === view.viewerId) {
    return reveal;
  }
  if (
    reveal.kind === 'spy' &&
    reveal.targetPlayerId === playerId &&
    reveal.position === position
  ) {
    return reveal;
  }
  return null;
}

function rectOf(element) {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function oldRect(selector) {
  return rectOf(document.querySelector(selector));
}

function slotSelector(playerId, index) {
  return `[data-slot="${playerId}:${index}"]`;
}

function oldPendingRect() {
  return oldRect('.pending-summary .card');
}

function eventCardValue(view, playerId, index) {
  if (!view) return null;
  const player = view.players.find((entry) => entry.id === playerId);
  const card = player?.cards?.[index];
  return card && card.known && card.value !== undefined ? card.value : null;
}

function publicCardValue(view, playerId, index) {
  if (!view) return null;
  const player = view.players.find((entry) => entry.id === playerId);
  const card = player?.cards?.[index];
  return card && card.public && card.value !== undefined ? card.value : null;
}

function flightActorName(view, viewerId, playerId) {
  if (playerId === viewerId) return '你';
  return view?.players?.find((player) => player.id === playerId)?.name || '对手';
}

function actorPendingDestination(actorId, viewerId) {
  return actorId === viewerId
    ? '.pending-summary .card'
    : `.opponent[data-player-id="${actorId}"] .opponent-head`;
}

/**
 * Build a privacy-safe flight plan from the viewer's old DOM and the incoming
 * view. Unknown cards always travel face-down; only public discards and the
 * viewer's own private knowledge may fly face-up.
 */
function buildFlightPlan(event, oldView, newView) {
  if (!event || !oldView || newView.phase !== PHASE.PLAYING) return null;
  const viewerId = oldView.viewerId;
  const actorId = event.actorId;
  const flights = [];
  const deckSelector = '.pile[data-pile-anchor="deck"] .pile-card-wrap';
  const deck = () => oldRect(deckSelector);
  const discard = '.pile[data-pile-anchor="discard"] .pile-card-wrap';
  const discardRect = () => oldRect(discard);
  const add = (from, to, value, label, options = {}) => {
    if (!from || !to) return;
    flights.push({
      from,
      to,
      value: value === undefined ? null : value,
      label: label || '',
      delay: options.delay ?? 0,
      duration: options.duration ?? 800,
      arc: options.arc ?? -1,
      hideTarget: Boolean(options.hideTarget),
      sizeFrom: options.sizeFrom || '',
      tone: options.tone || 'is-incoming',
      sourceKey: options.sourceKey || '',
      sourceCue: options.sourceCue || '',
      targetCue: options.targetCue || '',
    });
  };
  const actorIsViewer = actorId === viewerId;
  const actorName = flightActorName(oldView, viewerId, actorId);
  const actorPossessive = actorIsViewer ? '你的' : `${actorName}的`;
  const opponentCardSize = `.opponent[data-player-id="${actorId}"] .opponent-hand .card`;
  const sourceForPending = () => {
    if (actorIsViewer) return oldPendingRect() || deck();
    return event.fromDiscard ? discardRect() || deck() : deck();
  };
  const sourceForIncoming = () => {
    if (actorIsViewer && oldPendingRect()) return oldPendingRect();
    return event.fromDiscard ? discardRect() || deck() : deck();
  };
  const incomingValue = (position) => {
    const publicValue = publicCardValue(newView, actorId, position);
    if (publicValue !== null) return publicValue;
    return actorIsViewer ? oldView.pending?.value ?? null : null;
  };
  const outgoingValue = (position) =>
    newView.discardTop ?? eventCardValue(oldView, actorId, position);
  const handLabel = (position) => `${actorPossessive}第 ${position + 1} 张`;
  const incomingLabel = (position) =>
    event.fromDiscard
      ? `弃牌堆明牌 → 第 ${position + 1} 张`
      : `摸到的牌 → 第 ${position + 1} 张`;

  if (event.kind === 'draw') {
    const to = actorPendingDestination(actorId, viewerId);
    add(
      deck(),
      to,
      actorIsViewer ? newView.pending?.value ?? null : null,
      actorIsViewer ? '牌堆 → 待定牌' : `牌堆 → ${actorName}`,
      {
        hideTarget: actorIsViewer,
        arc: -1,
        sizeFrom: actorIsViewer ? '' : opponentCardSize,
        duration: 820,
        tone: 'is-incoming',
        sourceKey: deckSelector,
        sourceCue: '牌堆',
        targetCue: actorIsViewer ? '待定牌' : '',
      },
    );
  } else if (event.kind === 'take-discard') {
    const to = actorPendingDestination(actorId, viewerId);
    add(
      discardRect(),
      to,
      event.value,
      actorIsViewer ? '弃牌堆顶 → 待定牌' : `弃牌堆顶 → ${actorName}`,
      {
        hideTarget: actorIsViewer,
        arc: -1,
        sizeFrom: actorIsViewer ? '' : opponentCardSize,
        duration: 820,
        tone: 'is-incoming',
        sourceKey: discard,
        sourceCue: '弃牌堆',
        targetCue: actorIsViewer ? '待定牌' : '',
      },
    );
  } else if (event.kind === 'discard') {
    add(
      actorIsViewer ? oldPendingRect() || deck() : deck(),
      discard,
      newView.discardTop ?? event.value,
      `${actorPossessive}待定牌 → 弃牌堆`,
      {
        hideTarget: true,
        arc: -1,
        duration: 820,
        tone: 'is-outgoing',
        sourceKey: actorIsViewer ? '' : deckSelector,
        sourceCue: actorIsViewer ? '' : '牌堆',
        targetCue: '弃牌堆',
      },
    );
  } else if (event.kind === 'swap') {
    add(
      oldRect(slotSelector(actorId, event.position)),
      discard,
      outgoingValue(event.position),
      `${handLabel(event.position)} → 弃牌堆`,
      {
        duration: 920,
        hideTarget: true,
        arc: -1,
        tone: 'is-outgoing',
        sourceKey: slotSelector(actorId, event.position),
        sourceCue: handLabel(event.position),
        targetCue: '弃牌堆',
      },
    );
    add(
      sourceForIncoming(),
      slotSelector(actorId, event.position),
      incomingValue(event.position),
      incomingLabel(event.position),
      {
        delay: 360,
        duration: 980,
        hideTarget: true,
        arc: 1,
        tone: 'is-incoming',
        sourceKey: actorIsViewer ? '' : event.fromDiscard ? discard : deckSelector,
        sourceCue: actorIsViewer ? '' : event.fromDiscard ? '弃牌堆' : '牌堆',
        targetCue: handLabel(event.position),
      },
    );
  } else if (event.kind === 'match') {
    if (event.success) {
      const positions = event.positions || [];
      positions.forEach((position, index) => {
        add(
          oldRect(slotSelector(actorId, position)),
          discard,
          event.discardedValues?.[index] ?? eventCardValue(oldView, actorId, position),
          `${handLabel(position)} → 弃牌堆`,
          {
            delay: index * 160,
            duration: 900,
            hideTarget: true,
            arc: -1,
            tone: 'is-outgoing',
            sourceKey: slotSelector(actorId, position),
            sourceCue: handLabel(position),
            targetCue: '弃牌堆',
          },
        );
      });
      if (positions.length) {
        const firstPosition = Math.min(...positions);
        add(
          sourceForIncoming(),
          slotSelector(actorId, firstPosition),
          incomingValue(firstPosition),
          incomingLabel(firstPosition),
          {
            delay: positions.length * 160 + 250,
            duration: 980,
            hideTarget: true,
            arc: 1,
            tone: 'is-incoming',
            sourceKey: actorIsViewer ? '' : event.fromDiscard ? discard : deckSelector,
            sourceCue: actorIsViewer ? '' : event.fromDiscard ? '弃牌堆' : '牌堆',
            targetCue: handLabel(firstPosition),
          },
        );
      }
    } else {
      add(
        sourceForPending(),
        discard,
        newView.discardTop ?? event.value ?? null,
        `${actorPossessive}待定牌 → 弃牌堆`,
        {
          duration: 850,
          hideTarget: true,
          arc: -1,
          tone: 'is-outgoing',
          sourceKey: actorIsViewer ? '' : event.fromDiscard ? discard : deckSelector,
          sourceCue: actorIsViewer ? '' : event.fromDiscard ? '弃牌堆' : '牌堆',
          targetCue: '弃牌堆',
        },
      );
      if (event.penaltyPosition !== null && event.penaltyPosition !== undefined) {
        add(
          deck(),
          slotSelector(actorId, event.penaltyPosition),
          null,
          `盲抽惩罚牌 → ${actorPossessive}第 ${event.penaltyPosition + 1} 张`,
          {
            delay: 320,
            duration: 920,
            hideTarget: true,
            arc: 1,
            tone: 'is-incoming',
            sourceKey: deckSelector,
            sourceCue: '牌堆',
            targetCue: handLabel(event.penaltyPosition),
          },
        );
      }
    }
  } else if (event.kind === 'skill' && event.skill === 'swap') {
    const targetId = event.targetPlayerId;
    const actorSide = actorIsViewer ? '你的' : `${actorName}的`;
    const targetSide =
      targetId === viewerId
        ? '你的'
        : `${flightActorName(oldView, viewerId, targetId)}的`;
    add(
      oldRect(slotSelector(actorId, event.myPosition)),
      slotSelector(targetId, event.targetPosition),
      eventCardValue(oldView, actorId, event.myPosition),
      `${actorSide}第 ${event.myPosition + 1} 张 → ${targetSide}第 ${event.targetPosition + 1} 张`,
      {
        duration: 1040,
        hideTarget: true,
        arc: -1,
        tone: 'is-swap-a',
        sourceKey: slotSelector(actorId, event.myPosition),
        sourceCue: `${actorSide}第 ${event.myPosition + 1} 张`,
        targetCue: `${targetSide}第 ${event.targetPosition + 1} 张`,
      },
    );
    add(
      oldRect(slotSelector(targetId, event.targetPosition)),
      slotSelector(actorId, event.myPosition),
      eventCardValue(oldView, targetId, event.targetPosition),
      `${targetSide}第 ${event.targetPosition + 1} 张 → ${actorSide}第 ${event.myPosition + 1} 张`,
      {
        delay: 240,
        duration: 1040,
        hideTarget: true,
        arc: 1,
        tone: 'is-swap-b',
        sourceKey: slotSelector(targetId, event.targetPosition),
        sourceCue: `${targetSide}第 ${event.targetPosition + 1} 张`,
        targetCue: `${actorSide}第 ${event.myPosition + 1} 张`,
      },
    );
  }

  return flights.length ? { flights } : null;
}

function runFlightPlan(plan) {
  if (!plan?.flights?.length || !dom.flightLayer) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  if (Array.isArray(dom.flightLayer._restoreTargets)) {
    for (const restore of dom.flightLayer._restoreTargets) restore();
  }
  dom.flightLayer.replaceChildren();
  const leadIn = FLIGHT_LEAD_IN_MS;
  const hiddenTargets = new Map();
  const cueMap = new Map();
  const svgNS = 'http://www.w3.org/2000/svg';
  const routeSvg = document.createElementNS(svgNS, 'svg');
  routeSvg.setAttribute('class', 'flight-routes');
  routeSvg.setAttribute('aria-hidden', 'true');
  routeSvg.setAttribute('width', String(window.innerWidth));
  routeSvg.setAttribute('height', String(window.innerHeight));
  dom.flightLayer.append(routeSvg);
  const addCue = (key, label, finishAt) => {
    if (!key || !label) return;
    const id = `${key}|${label}`;
    const existing = cueMap.get(id);
    if (existing) existing.finishAt = Math.max(existing.finishAt, finishAt);
    else cueMap.set(id, { key, label, finishAt });
  };
  for (const flight of plan.flights) {
    const destination = document.querySelector(flight.to);
    const target = rectOf(destination);
    const source = flight.from;
    if (!destination || !target || !source) continue;
    const startDelay = leadIn + flight.delay;
    const finishAt = startDelay + flight.duration;

    const sizeRect =
      (flight.sizeFrom ? rectOf(document.querySelector(flight.sizeFrom)) : null) || target;
    const ghostWidth = Math.max(source.width, sizeRect.width);
    const ghostHeight = Math.max(source.height, sizeRect.height);
    const destinationLeft = target.left + (target.width - ghostWidth) / 2;
    const destinationTop = target.top + (target.height - ghostHeight) / 2;
    const ghostLeft = source.left + (source.width - ghostWidth) / 2;
    const ghostTop = source.top + (source.height - ghostHeight) / 2;
    const ghost = document.createElement('div');
    ghost.className = `flight-card ${flight.tone || 'is-incoming'}`;
    ghost.style.left = `${ghostLeft}px`;
    ghost.style.top = `${ghostTop}px`;
    ghost.style.width = `${ghostWidth}px`;
    ghost.style.height = `${ghostHeight}px`;
    const image = document.createElement('img');
    image.src =
      flight.value === null || flight.value === undefined
        ? CARD_BACK
        : cardFront(flight.value);
    image.alt = '';
    image.draggable = false;
    ghost.append(image);
    if (flight.label) {
      const label = document.createElement('span');
      label.className = 'flight-label';
      label.textContent = flight.label;
      ghost.append(label);
    }
    dom.flightLayer.append(ghost);

    const routeSourceX = source.left + source.width / 2;
    const routeSourceY = source.top + source.height / 2;
    const routeTargetX = target.left + target.width / 2;
    const routeTargetY = target.top + target.height / 2;
    const routeDx = routeTargetX - routeSourceX;
    const routeDy = routeTargetY - routeSourceY;
    const routeDistance = Math.hypot(routeDx, routeDy);
    if (routeDistance > 2) {
      const bend = flight.arc * Math.min(92, 26 + routeDistance * 0.1);
      const controlX = (routeSourceX + routeTargetX) / 2;
      const controlY = (routeSourceY + routeTargetY) / 2 + bend * 2;
      const path = document.createElementNS(svgNS, 'path');
      path.setAttribute(
        'd',
        `M ${routeSourceX} ${routeSourceY} Q ${controlX} ${controlY} ${routeTargetX} ${routeTargetY}`,
      );
      path.setAttribute('class', `flight-route ${flight.tone || 'is-incoming'}`);
      routeSvg.append(path);
      if (typeof path.animate === 'function') {
        const length = path.getTotalLength();
        path.style.strokeDasharray = `${length}`;
        path.style.strokeDashoffset = `${length}`;
        const routeAnimation = path.animate(
          [
            { strokeDashoffset: length, opacity: 0 },
            { strokeDashoffset: length, opacity: 0.9, offset: 0.08 },
            { strokeDashoffset: 0, opacity: 0.9, offset: 0.9 },
            { strokeDashoffset: 0, opacity: 0, offset: 1 },
          ],
          {
            duration: flight.duration,
            delay: startDelay,
            easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
            fill: 'both',
          },
        );
        routeAnimation.onfinish = () => path.remove();
        routeAnimation.oncancel = () => path.remove();
      } else {
        path.remove();
      }
    }

    const dx = destinationLeft - ghostLeft;
    const dy = destinationTop - ghostTop;
    const distance = Math.hypot(dx, dy);
    const midX = dx * 0.5;
    const midY = dy * 0.5 + flight.arc * Math.min(92, 26 + distance * 0.1);
    const frames = [
      { transform: 'translate(0, 0) scale(0.96) rotate(0deg)', opacity: 1 },
      {
        transform: `translate(${midX}px, ${midY}px) scale(1.05) rotate(${flight.arc * 2}deg)`,
        opacity: 1,
        offset: 0.55,
      },
      {
        transform: `translate(${dx}px, ${dy}px) scale(1) rotate(0deg)`,
        opacity: 0,
      },
    ];
    if (typeof ghost.animate === 'function') {
      const animation = ghost.animate(frames, {
        duration: flight.duration,
        delay: startDelay,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
        fill: 'both',
      });
      animation.onfinish = () => ghost.remove();
      animation.oncancel = () => ghost.remove();
    } else {
      setTimeout(() => ghost.remove(), finishAt);
    }
    if (flight.hideTarget) {
      hiddenTargets.set(destination, Math.max(hiddenTargets.get(destination) || 0, finishAt));
    }
    addCue(flight.sourceKey, flight.sourceCue, finishAt);
    addCue(flight.to, flight.targetCue, finishAt);
  }
  for (const cue of cueMap.values()) {
    const rect = rectOf(document.querySelector(cue.key));
    if (!rect) continue;
    const marker = document.createElement('div');
    marker.className = 'flight-cue';
    marker.style.left = `${rect.left}px`;
    marker.style.top = `${rect.top}px`;
    marker.style.width = `${rect.width}px`;
    marker.style.height = `${rect.height}px`;
    const label = document.createElement('span');
    label.className = 'flight-cue-label';
    label.textContent = cue.label;
    marker.append(label);
    dom.flightLayer.append(marker);
    setTimeout(() => marker.remove(), cue.finishAt + 140);
  }
  const restoreFns = [];
  for (const [target, finishAt] of hiddenTargets.entries()) {
    const restore = () => {
      target.style.opacity = '';
    };
    restoreFns.push(restore);
    target.style.opacity = '0';
    setTimeout(restore, Math.max(0, finishAt - 30));
  }
  dom.flightLayer._restoreTargets = restoreFns;
}

function handSelectionInfo(you, selection = state.handSelection) {
  const positions = [...selection]
    .filter((position) => you?.cards?.[position] && !you.cards[position].empty)
    .sort((a, b) => a - b);
  const publicValues = [
    ...new Set(
      positions
        .filter(
          (position) =>
            you.cards[position].public &&
            you.cards[position].value !== undefined,
        )
        .map((position) => you.cards[position].value),
    ),
  ];
  return {
    positions,
    publicValues,
    conflict: publicValues.length > 1,
    allPublic:
      positions.length > 0 && positions.every((position) => you.cards[position].public),
  };
}

function canUseOwnCards(view, actor) {
  return (
    actor &&
    !state.awaitingAction &&
    Boolean(view.pending) &&
    view.phase === PHASE.PLAYING &&
    (state.mode === null || state.mode === 'peek' || state.mode === 'blind-swap')
  );
}

function canUseOpponentCards(view, actor) {
  return (
    actor &&
    !state.awaitingAction &&
    Boolean(view.pending) &&
    ['spy', 'blind-swap'].includes(state.mode) &&
    view.phase === PHASE.PLAYING
  );
}

function renderOpponents(view, opponents, flashSet, actor) {
  const interactive = canUseOpponentCards(view, actor);
  return opponents
    .map((player) => {
      const isTurn = player.id === view.currentPlayerId;
      const isCaller = player.id === view.caboCallerId;
      let status;
      if (player.isAi) {
        status = isTurn ? '机器人 · 思考中…' : !player.peekReady ? '机器人 · 记牌中' : '机器人 · 等待中';
      } else {
        if (!player.connected) status = '离线 · 自动托管';
        else if (isTurn) status = '行动中';
        else if (!player.peekReady) status = '还在记牌';
        else status = '等待中';
        if (player.isHost && player.connected) status = `房主 · ${status}`;
      }
      const cards = player.cards
        .map((card, index) => {
          const reveal = !card.empty ? activeRevealFor(view, player.id, index) : null;
          const spyReveal = reveal && reveal.kind === 'spy' ? reveal : null;
          const publicFaceUp =
            !card.empty && Boolean(card.public) && card.known && card.value !== undefined;
          const faceUp = Boolean(spyReveal) || publicFaceUp;
          const value = spyReveal ? spyReveal.value : publicFaceUp ? card.value : null;
          const selected =
            state.mode === 'blind-swap' &&
            state.blindSwapTarget?.ownerId === player.id &&
            state.blindSwapTarget?.index === index;
          const label = card.empty
            ? `${player.name} 的第 ${index + 1} 个手牌位是空的`
            : faceUp
              ? `${player.name} 的第 ${index + 1} 张牌，${spyReveal ? '侦察结果' : '公开明牌'}，${value} 点`
              : `${player.name} 的第 ${index + 1} 张牌，牌背朝上`;
          return renderCard({
            value,
            faceUp,
            empty: card.empty,
            sizeClass: 'card--opponent',
            interactive: interactive && !card.empty,
            kind: 'opponent',
            ownerId: player.id,
            index,
            selected,
            flash: flashSet.has(`${player.id}:${index}`),
            label,
            ribbon: spyReveal ? '侦察' : publicFaceUp ? '公开' : '',
          });
        })
        .join('');
      return `
        <section class="opponent ${isTurn ? 'is-turn' : ''} ${player.isAi ? 'is-bot' : ''} ${player.connected ? '' : 'is-offline'} ${isCaller ? 'is-caller' : ''}" data-player-id="${esc(player.id)}" aria-label="${esc(player.name)} 的座位">
          <div class="opponent-head">
            <span class="mini-avatar" aria-hidden="true">${esc(avatarOf(player))}</span>
            <span class="opponent-name">${esc(player.name)}</span>
            <span class="opponent-score">总分 <b>${player.totalScore}</b></span>
          </div>
          <div class="opponent-status">${esc(status)}</div>
          <div class="opponent-hand">${cards}</div>
        </section>`;
    })
    .join('');
}

function renderPiles(view, actor) {
  const available = new Set(view.actions);
  const canDraw = actor && !state.awaitingAction && available.has('draw');
  const canTake = actor && !state.awaitingAction && available.has('take-discard');
  const deckLabel = canDraw ? '摸一张牌' : '摸牌堆';
  const discardLabel = canTake
    ? `拿这张 ${view.discardTop} 点牌`
    : view.discardTop === null
      ? '弃牌堆还是空的'
      : '弃牌堆';
  const deckInner = `
    <span class="pile-card-wrap">
      <span class="card"><img src="${CARD_BACK}" alt="" draggable="false" /></span>
      <span class="pile-count" aria-label="牌堆剩余 ${view.deckCount} 张">${view.deckCount}</span>
    </span>
    <span class="pile-label">${deckLabel}</span>`;
  const deck = canDraw
    ? `<button class="pile is-actionable" type="button" data-pile="deck" data-pile-anchor="deck" aria-label="从牌堆摸一张牌，剩余 ${view.deckCount} 张">${deckInner}</button>`
    : `<div class="pile" data-pile-anchor="deck" aria-label="牌堆剩余 ${view.deckCount} 张">${deckInner}</div>`;

  let discardInner;
  if (view.discardTop === null) {
    discardInner = `
      <span class="pile-card-wrap"><span class="pile-empty">空</span></span>
      <span class="pile-label">${discardLabel}</span>`;
  } else {
    discardInner = `
      <span class="pile-card-wrap">
        <span class="card"><img src="${cardFront(view.discardTop)}" alt="" draggable="false" /></span>
        <span class="pile-count" aria-label="弃牌堆有 ${view.discardCount} 张牌">${view.discardCount}</span>
      </span>
      <span class="pile-label">${discardLabel}</span>`;
  }
  const discard = canTake
    ? `<button class="pile is-actionable" type="button" data-pile="discard" data-pile-anchor="discard" aria-label="${esc(`拿走弃牌堆顶的 ${view.discardTop} 点牌`)}">${discardInner}</button>`
    : `<div class="pile" data-pile-anchor="discard">${discardInner}</div>`;
  return `<div class="piles" aria-label="牌堆和弃牌堆">${deck}${discard}</div>`;
}

function actionButton(action, label, extraClass = '', disabled = false, extraAttrs = '') {
  return `<button class="action-btn ${extraClass}" type="button" data-action="${action}" ${disabled ? 'disabled' : ''} ${extraAttrs}>${label}</button>`;
}

function actionTrayHtml(view, you, actor) {
  const current = view.players.find((player) => player.id === view.currentPlayerId);
  if (view.phase === PHASE.PEEK) {
    return '<div class="turn-prompt">先记住你的外侧两张牌…</div>';
  }
  if (view.phase === PHASE.SCORING || view.phase === PHASE.OVER) {
    return '<div class="turn-prompt">这一局已经摊牌，看看结算结果吧。</div>';
  }
  if (view.phase !== PHASE.PLAYING) {
    return '';
  }
  if (!actor) {
    const warning = current && !current.connected;
    if (view.caboCallerId) {
      return `<div class="turn-prompt is-cabo"><strong>CABO!</strong> <span>CABO 已叫，其他玩家各还有一回合${warning ? '；对方暂离，稍后会托管' : ''}。</span></div>`;
    }
    if (current?.isAi) {
      return `<div class="turn-prompt"><span class="turn-dots"><strong>${esc(current.name)}</strong> 正在思考</span></div>`;
    }
    return `<div class="turn-prompt"><span class="turn-dots">等待 <strong>${esc(current?.name ?? '其他玩家')}</strong> 行动</span>${warning ? '<span>对方暂时离线，稍后会自动托管</span>' : ''}</div>`;
  }
  if (state.awaitingAction) {
    return '<div class="turn-prompt"><span>正在确认这一步…</span></div>';
  }
  const available = new Set(view.actions);
  const pending = view.pending;

  if (!pending) {
    let buttons = '';
    if (available.has('draw')) buttons += actionButton('draw', '摸一张牌', 'is-primary');
    if (available.has('take-discard')) {
      buttons += actionButton('take-discard', `拿弃牌堆的 ${view.discardTop} 点牌`);
    }
    if (view.canCallCabo) buttons += actionButton('call-cabo', '叫 CABO！', 'is-coral');
    const prompt = view.caboCallerId
      ? '<strong>这是你本局的最后一回合。</strong><span>摸一张牌或拿走弃牌堆顶，然后摊牌。</span>'
      : '<strong>轮到你了。</strong><span>摸一张牌，或者拿走弃牌堆顶——也可以直接叫 CABO。</span>';
    return `
      <div class="turn-prompt is-yours">${prompt}</div>
      <div class="action-buttons">${buttons}</div>`;
  }

  const skill = pending.skill;
  const skillMode = skill === 'peek' ? 'peek' : skill === 'spy' ? 'spy' : skill === 'swap' ? 'blind-swap' : null;
  let trayButtons = '';
  if (available.has('skill') && skillMode) {
    trayButtons += actionButton(
      `mode-${skillMode}`,
      `使用「${SKILL_LABELS[skill]}」`,
      `is-small ${state.mode === skillMode ? 'is-active' : ''}`,
    );
  }
  if (available.has('discard')) {
    trayButtons += actionButton('discard-pending', '弃掉', 'is-small');
  }

  let selectionPanel = '';
  if (state.mode) {
    let copy = '';
    if (state.mode === 'peek') {
      copy = '点一张<strong>你自己的手牌</strong>，看一眼它的点数。只有你能看到。';
    } else if (state.mode === 'spy') {
      copy = '点一张<strong>对手的手牌</strong>，查看 6 秒。只有你能看到。';
    } else if (state.mode === 'blind-swap') {
      if (state.blindSwapOwn === null && !state.blindSwapTarget) {
        copy = '先点<strong>你的一张牌</strong>，再点<strong>对手的一张牌</strong>，两张牌会盲换。';
      } else if (state.blindSwapOwn !== null && !state.blindSwapTarget) {
        copy = `已选你的第 ${state.blindSwapOwn + 1} 张，再点<strong>对手的一张牌</strong>。`;
      } else if (state.blindSwapTarget && state.blindSwapOwn === null) {
        const targetName =
          view.players.find((player) => player.id === state.blindSwapTarget.ownerId)?.name ?? '对手';
        copy = `已选 ${esc(targetName)} 的第 ${state.blindSwapTarget.index + 1} 张，再点<strong>你的一张牌</strong>。`;
      }
    }
    selectionPanel = `
      <div class="mode-prompt selection-prompt">
        <span>${copy}</span>
        ${actionButton('cancel-mode', '取消技能', 'is-small')}
      </div>`;
  } else {
    const info = handSelectionInfo(you, state.handSelection);
    const count = info.positions.length;
    let copy = '';
    if (count === 0) {
      copy = '直接点手牌：选 <strong>1 张</strong>换掉，或选<strong>多张同点数</strong>一起换掉。';
    } else if (count === 1) {
      copy = `已选第 ${info.positions[0] + 1} 张，点击「换掉第 ${info.positions[0] + 1} 张」完成换牌。`;
    } else if (info.conflict) {
      copy = `公开牌点数不一致（${info.publicValues.join('、')}），不能一起换掉。`;
    } else if (info.allPublic) {
      copy = `已选 ${count} 张同点数公开牌，确认后一起换掉。`;
    } else {
      copy = `只有点数相同才会成功，否则盲抽一张惩罚牌。`;
    }
    let apply = '';
    if (count === 1) {
      apply = actionButton(
        'apply-selection',
        `换掉第 ${info.positions[0] + 1} 张`,
        'is-primary is-small',
      );
    } else if (count >= 2) {
      apply = actionButton(
        'apply-selection',
        info.conflict ? '所选点数不一致' : `替换选中的 ${count} 张`,
        'is-primary is-small',
        info.conflict,
      );
    }
    const cancel = count > 0 ? actionButton('cancel-mode', '清空选择', 'is-small') : '';
    selectionPanel = `
      <div class="mode-prompt selection-prompt">
        <span>${copy}</span>
        ${count > 0 ? `<span class="match-count">已选 ${count} 张</span>` : ''}
        ${apply}
        ${cancel}
      </div>`;
  }

  const pendingIsPublic = Boolean(pending.fromDiscard);
  return `
    <div class="pending-summary">
      ${renderCard({ value: pending.value, faceUp: true, ribbon: pendingIsPublic ? '公开' : '', label: `你拿到了 ${pending.value} 点牌` })}
      <div>
        <div class="pending-title">
          <strong>你拿到了 ${pending.value} 点${skill ? ` · ${SKILL_LABELS[skill]}` : ''}</strong>
          ${pendingIsPublic
            ? '<span class="private-chip is-public">明牌 · 对手可见</span>'
            : `<span class="private-chip">${EYE_SVG}<span>仅你可见</span></span>`}
        </div>
        <small>${pendingIsPublic ? '来自弃牌堆；换入后会成为公开明牌。' : '点手牌选择要换掉的牌；也可用技能或弃掉。'}</small>
      </div>
    </div>
    <div class="action-buttons">${trayButtons}</div>
    ${state.mode || state.handSelection.size > 0 ? selectionPanel : ''}`;
}

function turnClockHtml(view, actor, current) {
  if (view.phase !== PHASE.PLAYING) return '';
  const duration = state.turnDurationMs || view.turnDurationMs || 60_000;
  const remaining = state.turnDeadline
    ? Math.max(0, state.turnDeadline - performance.now())
    : Math.max(0, view.turnRemainingMs || 0);
  const ratio = Math.min(1, Math.max(0, remaining / duration));
  const seconds = Math.max(0, Math.ceil(remaining / 1000));
  const urgent = remaining <= 10_000;
  const who = actor ? '你的操作倒计时' : `${current?.name ?? '其他玩家'}的操作倒计时`;
  return `<div class="turn-clock ${urgent ? 'is-urgent' : ''}" data-turn-clock role="timer" aria-label="${esc(who)}，剩余 ${seconds} 秒" title="每次操作限时 60 秒" style="--ratio:${ratio.toFixed(4)}"><span><b data-turn-seconds>${seconds}</b><small>s</small></span></div>`;
}

function syncTurnClock(view) {
  const current = view.players.find((player) => player.id === view.currentPlayerId);
  if (view.phase === PHASE.PLAYING) {
    state.turnDurationMs = view.turnDurationMs || 60_000;
    state.turnDeadline = performance.now() + Math.max(0, view.turnRemainingMs || 0);
    state.turnName = current?.name || '玩家';
    state.turnIsMine = view.currentPlayerId === view.viewerId;
  } else {
    state.turnDeadline = 0;
  }
}

function updateTurnClock() {
  const clockEl = document.querySelector('[data-turn-clock]');
  if (!clockEl || !state.turnDeadline) return;
  const remaining = Math.max(0, state.turnDeadline - performance.now());
  const duration = state.turnDurationMs || 60_000;
  clockEl.style.setProperty('--ratio', Math.min(1, Math.max(0, remaining / duration)).toFixed(4));
  const seconds = Math.max(0, Math.ceil(remaining / 1000));
  const numberEl = clockEl.querySelector('[data-turn-seconds]');
  if (numberEl && numberEl.textContent !== String(seconds)) numberEl.textContent = String(seconds);
  clockEl.classList.toggle('is-urgent', remaining <= 10_000);
  clockEl.setAttribute(
    'aria-label',
    `${state.turnIsMine ? '你的操作倒计时' : `${state.turnName || '其他玩家'}的操作倒计时`}，剩余 ${seconds} 秒`,
  );
}

function renderGame(view) {
  const you = view.players.find((player) => player.id === view.viewerId);
  const opponents = view.players.filter((player) => player.id !== view.viewerId);
  const actor = view.currentPlayerId === view.viewerId;
  const flashSet = flashSetFor(view, state.flashEvent);
  const current = view.players.find((player) => player.id === view.currentPlayerId);
  const ownInteractive = canUseOwnCards(view, actor);
  const handSize = you ? you.cards.length : 0;
  const handClass = handSize > 5 ? 'is-very-long' : handSize > 4 ? 'is-long' : '';

  const selfCards = (you?.cards || [])
    .map((card, index) => {
      const reveal = !card.empty ? activeRevealFor(view, you.id, index) : null;
      const isPublic = !card.empty && Boolean(card.public);
      const temporaryPeek = reveal?.kind === 'peek';
      const faceUp = !card.empty && (card.known || Boolean(reveal));
      const value = faceUp ? (card.known ? card.value : reveal?.value) : null;
      const selected =
        state.handSelection.has(index) ||
        (state.mode === 'blind-swap' && state.blindSwapOwn === index);
      const label = card.empty
        ? `你的第 ${index + 1} 个手牌位是空的`
        : isPublic
          ? `你的第 ${index + 1} 张牌，公开明牌，${value} 点`
          : temporaryPeek
            ? `你的第 ${index + 1} 张牌，偷看结果，${value} 点`
            : faceUp
              ? `你的第 ${index + 1} 张牌，${value} 点，记住后翻回牌背`
              : `你的第 ${index + 1} 张牌，牌背朝上，靠记忆`;
      return `
        <div class="hand-slot ${selected ? 'is-selected' : ''}">
          ${renderCard({
            value,
            faceUp,
            empty: card.empty,
            sizeClass: 'card--hand',
            interactive: ownInteractive && !card.empty,
            kind: 'own',
            ownerId: you.id,
            index,
            selected,
            flash: flashSet.has(`${you.id}:${index}`),
            label,
            ribbon: isPublic ? '公开' : temporaryPeek ? '偷看' : '',
          })}
          <div class="slot-meta">
            <span class="slot-number">${index + 1}</span>
            ${isPublic
              ? '<span class="slot-memory is-public" title="这张牌所有人都能看到" aria-label="公开明牌">公开</span>'
              : temporaryPeek
                ? `<span class="slot-memory is-private" title="只有你能看到这张牌的点数" aria-label="这张牌仅你可见">${EYE_SVG}<span class="memory-text">仅你可见</span></span>`
                : ''}
          </div>
        </div>`;
    })
    .join('');

  let headline = '正在发牌';
  let subline = '';
  let headlineClass = '';
  let sublineClass = '';
  if (view.phase === PHASE.PEEK) {
    headline = '先记住外侧两张牌';
    subline = '所有人都准备好后，由先手开始行动。';
  } else if (view.phase === PHASE.PLAYING) {
    if (view.caboCallerId) {
      headline = actor ? 'CABO 已叫，这是你的回合' : `等待 ${current?.name ?? '玩家'} 行动`;
      headlineClass = actor ? 'is-your-turn' : 'is-cabo';
      subline = actor
        ? '这是你本局的最后一回合，行动完就摊牌。'
        : 'CABO 已叫，其他玩家各还有一次行动。';
    } else if (actor) {
      headline = view.pending ? '决定这张牌的去处' : '轮到你了';
      headlineClass = 'is-your-turn';
      subline = view.pending
        ? '直接点手牌选择：选 1 张换掉，或选多张同点数一起换掉。'
        : '从牌堆摸一张，或者拿走弃牌堆顶。';
    } else {
      headline = `等待 ${current?.name ?? '玩家'} 行动`;
      subline = current?.isAi
        ? '机器人只会用它记住的牌做决定，不会偷看暗牌。'
        : current && !current.connected
          ? '对方暂时离线，稍后会由房主自动托管。'
          : '可以趁现在理一理已经记住的牌。';
      if (current && !current.connected) sublineClass = 'is-warning';
    }
  } else if (view.phase === PHASE.SCORING) {
    headline = '本局摊牌，正在结算';
    subline = '两张手牌都已翻开，准备看看本局得分。';
  } else if (view.phase === PHASE.OVER) {
    headline = '整场比赛结束';
    subline = '累计分最低的玩家获胜。';
  }

  const youTags = ['<span class="self-tag">你</span>'];
  if (you?.isHost) youTags.push('<span class="self-tag is-muted">房主</span>');
  if (view.caboCallerId === view.viewerId) {
    youTags.push('<span class="self-tag is-coral">叫了 CABO</span>');
  }
  const resolving = actor && Boolean(view.pending);

  return `
    ${headerHtml(view)}
    <main class="game-layout ${resolving ? 'is-resolving' : ''}" data-opponents="${opponents.length}">
      <section class="opponents" aria-label="对手">
        ${renderOpponents(view, opponents, flashSet, actor)}
      </section>
      <section class="table-center" aria-label="牌桌中央">
        <div class="table-status">
          <div class="table-status-line">
            ${turnClockHtml(view, actor, current)}
            <h2 class="${headlineClass}">${esc(headline)}</h2>
          </div>
          <p class="${sublineClass}">${esc(subline)}</p>
        </div>
        ${renderPiles(view, actor)}
      </section>
      <section class="self-area" aria-label="你的手牌和行动">
        <div class="self-head">
          <div class="self-name-group">
            <span class="mini-avatar" aria-hidden="true">${esc(avatarOf(you))}</span>
            <span class="self-name">${esc(you?.name ?? '')}</span>
            ${youTags.join('')}
          </div>
          <span class="self-score">总分 <b>${you?.totalScore ?? 0}</b></span>
        </div>
        <div class="hand ${handClass}" aria-label="你的手牌">
          ${selfCards || '<span class="hand-empty">正在发牌…</span>'}
        </div>
        <div class="action-tray" aria-live="polite">
          ${actionTrayHtml(view, you, actor)}
        </div>
      </section>
    </main>`;
}

function renderRoom() {
  const view = state.view;
  if (!state.role || !view) {
    dom.room.hidden = true;
    dom.room.innerHTML = '';
    if (!state.role) dom.landing.hidden = false;
    return;
  }
  dom.landing.hidden = true;
  dom.room.hidden = false;
  dom.room.className = `room ${view.phase === PHASE.LOBBY ? 'room--lobby' : 'room--game'}`;
  dom.room.innerHTML = view.phase === PHASE.LOBBY ? renderLobby(view) : renderGame(view);
}

function renderPeekLayer() {
  const view = state.view;
  if (!view || view.phase !== PHASE.PEEK) {
    dom.peekLayer.innerHTML = '';
    dom.peekLayer.classList.remove('has-content');
    return;
  }
  const you = view.players.find((player) => player.id === view.viewerId);
  if (!you) return;
  const isReady = you.peekReady;
  const awaiting = state.awaitingAction;
  const showFace = !isReady && !awaiting;
  const done = view.players.filter((player) => player.peekReady).length;
  const remaining = Math.max(0, Math.round(view.peekRemainingMs || 0));
  const leftCard = renderCard({
    value: you.cards[0]?.value,
    faceUp: showFace && Boolean(you.cards[0]?.known),
    label: '你最左边的手牌',
  });
  const rightCard = renderCard({
    value: you.cards[3]?.value,
    faceUp: showFace && Boolean(you.cards[3]?.known),
    label: '你最右边的手牌',
  });
  const progress = view.players
    .map(
      (player) => `
        <span class="peek-player ${player.peekReady ? 'is-done' : ''}">
          <i aria-hidden="true">${player.peekReady ? '✓' : '·'}</i>${esc(player.name)}
        </span>`,
    )
    .join('');
  const action = isReady
    ? `<div class="peek-waiting">已记住，等其他人… <span class="turn-dots" aria-hidden="true"></span></div>`
    : `<button class="button button-primary peek-action" type="button" data-action="peek-ready" ${awaiting ? 'disabled' : ''}>
        ${awaiting ? '正在确认…' : '我记住了，藏好'} <span aria-hidden="true">→</span>
      </button>`;
  const countdown =
    remaining > 0
      ? `<div class="peek-countdown" style="--peek-ms:${remaining}ms">
          <div class="peek-countdown-track"><span class="peek-countdown-fill"></span></div>
          <p class="peek-countdown-text">倒计时结束后会自动进入第一回合</p>
        </div>`
      : '';
  dom.peekLayer.classList.add('has-content');
  dom.peekLayer.innerHTML = `
    <section class="peek-card" role="dialog" aria-modal="true" aria-labelledby="peekTitle">
      <p class="peek-kicker">YOUR SECRET HAND · 第 ${view.roundNumber} 局</p>
      <h2 id="peekTitle">${isReady ? '记住了，等其他人准备好。' : '先记住这两张牌。'}</h2>
      <p class="peek-copy">开局只能看最左和最右两张。中间两张要等你自己想起来——其他人看不到你的牌。</p>
      <div class="peek-cards ${isReady ? 'is-hidden' : ''}">
        <div class="peek-slot">${leftCard}<span class="peek-slot-label">最左边 · 第 1 张</span></div>
        <div class="peek-slot">${rightCard}<span class="peek-slot-label">最右边 · 第 4 张</span></div>
      </div>
      <div class="peek-progress-wrap" aria-label="看牌准备进度">${progress}<span class="peek-player">${done}/${view.players.length} 已记住</span></div>
      ${countdown}
      ${action}
    </section>`;
}

function applyReveal(reveal) {
  if (!reveal) return;
  const remaining = Math.max(300, Number.isFinite(reveal.remainingMs) ? reveal.remainingMs : 6000);
  const local = { ...reveal, expiresAt: performance.now() + remaining };
  state.reveal = local;
  if (timers.reveal) clearTimeout(timers.reveal);
  timers.reveal = setTimeout(() => {
    if (state.reveal !== local) return;
    state.reveal = null;
    renderRevealLayer();
    renderRoom();
    renderRoundDialog();
  }, remaining + 80);
}

function clearReveal() {
  if (timers.reveal) clearTimeout(timers.reveal);
  timers.reveal = null;
  state.reveal = null;
}

function renderRevealLayer() {
  const reveal = state.reveal;
  if (!reveal) {
    dom.revealLayer.innerHTML = '';
    return;
  }
  const remaining = Math.max(0, Math.round(reveal.expiresAt - performance.now()));
  if (remaining <= 0) {
    clearReveal();
    dom.revealLayer.innerHTML = '';
    return;
  }
  const isSpy = reveal.kind === 'spy';
  const label = isSpy ? '侦察结果' : '偷看结果';
  const copy = isSpy
    ? `${esc(reveal.targetName)} 的第 ${reveal.position + 1} 张牌是 <b>${reveal.value}</b> 点。`
    : `你看到了自己的第 ${reveal.position + 1} 张牌：<b>${reveal.value}</b> 点。`;
  dom.revealLayer.innerHTML = `
    <div class="reveal-toast" role="status" style="--reveal-ms:${remaining}ms">
      ${renderCard({ value: reveal.value, faceUp: true, label: `${reveal.value} 点牌` })}
      <div class="reveal-copy">
        <span>${label} · 仅你可见</span>
        <strong>${copy}</strong>
      </div>
      <button class="reveal-dismiss" type="button" data-action="dismiss-reveal" aria-label="收起重看结果">×</button>
      <span class="reveal-timer" aria-hidden="true"></span>
    </div>`;
}

function renderLogLayer() {
  const view = state.view;
  if (!view || !state.logOpen) {
    dom.logLayer.innerHTML = '';
    return;
  }
  const entries = [...view.log].reverse();
  const list = entries
    .map(
      (entry) =>
        `<li class="log-item is-${entry.tone === 'info' ? 'info' : entry.tone}"><i aria-hidden="true"></i><span>${esc(entry.text)}</span></li>`,
    )
    .join('');
  dom.logLayer.innerHTML = `
    <div class="drawer-scrim" data-action="close-log"></div>
    <aside class="log-drawer" role="dialog" aria-modal="true" aria-labelledby="logTitle">
      <div class="drawer-head">
        <div>
          <p class="modal-kicker">TABLE TALK</p>
          <h2 id="logTitle">牌桌动态</h2>
        </div>
        <button class="icon-button" type="button" data-action="close-log" aria-label="关闭牌桌动态">×</button>
      </div>
      <div class="drawer-body">
        ${list ? `<ol class="log-list">${list}</ol>` : '<p class="round-note">牌桌刚刚开场，还没有动态。</p>'}
      </div>
      <div class="drawer-foot">动态仅公开行动记录；每位玩家的暗牌和私密侦察结果不会出现在这里。</div>
    </aside>`;
}

function connectionSpec() {
  if (!state.role) return null;
  if (state.role === 'host') {
    if (state.relayStatus === 'online') return null;
    return {
      key: `host:${state.relayStatus}`,
      title: state.relayStatus === 'offline' ? '联机暂时断开了' : '正在连接牌桌',
      text:
        state.relayStatus === 'offline'
          ? '与中继的连接正在自动重连，当前牌桌的进度还保留在页面里。'
          : '正在连接加密中继，马上就好。朋友加入后会一起同步。',
      action: '<button class="button button-ghost" type="button" data-action="request-leave">离开房间</button>',
    };
  }
  if (state.role === 'guest') {
    if (!state.view) {
      return {
        key: 'guest:joining',
        title: '正在加入牌桌',
        text: `正在寻找房间 ${esc(state.code)} 的房主，请稍等片刻。`,
        action: '<button class="button button-ghost" type="button" data-action="cancel-join">取消加入</button>',
      };
    }
    if (state.relayStatus !== 'online') {
      return {
        key: `guest:relay:${state.relayStatus}`,
        title: '联机暂时断开了',
        text: '正在重新连接加密中继，牌桌会为你保留，请稍等。',
        action: '<button class="button button-ghost" type="button" data-action="cancel-join">退出房间</button>',
      };
    }
    if (!state.hostOnline) {
      return {
        key: 'guest:host-offline',
        title: '房主暂时离线',
        text: '房主页面可能切到了后台或网络不稳定。正在等待房主重新连接…',
        action: '<button class="button button-ghost" type="button" data-action="cancel-join">退出房间</button>',
      };
    }
  }
  return null;
}

function renderConnectionLayer() {
  const spec = connectionSpec();
  const wasVisible = state.connectionVisible;
  if (!spec) {
    state.connectionVisible = false;
    state.connectionSig = '';
    dom.connectionLayer.hidden = true;
    return;
  }
  state.connectionVisible = true;
  dom.connectionLayer.hidden = false;
  if (spec.key !== state.connectionSig) {
    state.connectionSig = spec.key;
    dom.connectionTitle.textContent = spec.title;
    dom.connectionText.textContent = spec.text;
    dom.connectionActions.innerHTML = spec.action;
  }
  if (!wasVisible) {
    for (const dialog of [dom.rulesDialog, dom.roundDialog, dom.caboDialog]) {
      if (dialog.open) dialog.close();
    }
  }
}

function roundFooterHtml(view) {
  if (view.phase === PHASE.OVER) {
    if (view.viewerIsHost) {
      return `
        <div class="round-footer">
          <span class="round-ready-copy">同一批朋友，再开一整场。</span>
          <button class="button button-primary" type="button" data-action="round-rematch" ${state.awaitingAction ? 'disabled' : ''}>再来一局 · 原班人马</button>
        </div>`;
    }
    return `
      <div class="round-footer">
        <span class="round-ready-copy">房主可以再开一整场，所有人总分清零。</span>
        <button class="button button-primary" type="button" disabled>等待房主再来一局…</button>
      </div>`;
  }
  const you = view.players.find((player) => player.id === view.viewerId);
  const readyCount = view.players.filter((player) => player.nextReady).length;
  const count = view.players.length;
  const ready = Boolean(you?.nextReady);
  const button = ready
    ? '<button class="button button-primary" type="button" disabled>已准备，等其他人…</button>'
    : `<button class="button button-primary" type="button" data-action="round-next" ${state.awaitingAction ? 'disabled' : ''}>${state.awaitingAction ? '正在确认…' : '准备好了，下一局'}</button>`;
  return `
    <div class="round-footer">
      <span class="round-ready-copy"><b>${readyCount}/${count}</b> 位玩家已准备。所有人都准备好后，下一局会轮换先手并自动发牌。</span>
      ${button}
    </div>`;
}

function renderRoundDialogContent(view) {
  const round = view.lastRound;
  if (!round) return '';
  const isOver = view.phase === PHASE.OVER;
  const playerById = Object.fromEntries(view.players.map((player) => [player.id, player]));
  const winnerIds = new Set(view.gameResult?.winnerIds ?? []);
  const resetIds = new Set(round.hundredResetPlayerIds ?? []);
  const caller = round.caboCallerId
    ? round.scores.find((score) => score.playerId === round.caboCallerId)
    : null;
  const kamikaze = round.kamikazePlayerId
    ? round.scores.find((score) => score.playerId === round.kamikazePlayerId)
    : null;

  let title;
  let subtitle;
  if (isOver) {
    title = `<span class="winner-crown" aria-hidden="true">★</span>${esc(view.gameResult?.winnerNames?.join('、') ?? '获胜者')} 获胜！`;
    subtitle = `整场比赛结束 · 最低累计分 ${view.gameResult?.lowestScore ?? 0} 分`;
  } else {
    title = `第 ${round.number} 局结算`;
    subtitle = '把这张记分表收好，下一局换个先手再来。';
  }

  const badges = [];
  if (kamikaze) badges.push('<span class="score-badge is-warning">神风特攻</span>');
  if (caller) {
    badges.push(
      `<span class="score-badge ${round.caboSuccess ? 'is-good' : 'is-cabo'}">CABO ${round.caboSuccess ? '成功 · 0 分' : `失败 · 手牌 +${CABO_FAILURE_PENALTY}`}</span>`,
    );
  }
  if (!caller && !kamikaze) badges.push('<span class="score-badge">无人叫 CABO</span>');
  if (resetIds.size) badges.push(`<span class="score-badge is-good">100 → 50 × ${resetIds.size}</span>`);
  let summary = '没有 CABO 或神风，本局按各自手牌点数结算。';
  if (kamikaze) {
    summary = `神风特攻！${kamikaze.name} 摊出 2 张 12 和 2 张 13，自己记 0 分，其他人各记 50 分。`;
  } else if (caller) {
    summary = round.caboSuccess
      ? `${caller.name} 叫 CABO 成功，手牌点数不高于任何人，本局记 0 分。`
      : `${caller.name} 叫 CABO 失败，手牌合计 ${caller.handSum} 分，额外加 ${CABO_FAILURE_PENALTY} 分，本局记 ${caller.roundScore} 分。`;
  }
  if (resetIds.size) {
    const names = round.scores
      .filter((score) => resetIds.has(score.playerId))
      .map((score) => score.name)
      .join('、');
    summary += ` ${names} 的总分恰好到 100，按规则重置为 50 分。`;
  }

  const ordered = isOver
    ? [...round.scores].sort((a, b) => a.totalScore - b.totalScore)
    : round.scores;
  const rows = ordered
    .map((score) => {
      const player = playerById[score.playerId];
      const isYou = score.playerId === view.viewerId;
      const isWinner = isOver && winnerIds.has(score.playerId);
      const tags = [];
      if (isYou) tags.push('你');
      if (player?.isHost) tags.push('房主');
      if (player?.isAi) tags.push('机器人');
      if (score.playerId === round.caboCallerId) tags.push('叫牌者');
      if (score.playerId === round.kamikazePlayerId) tags.push('神风');
      const cards = score.handValues
        .map((value) =>
          value === null
            ? '<span class="empty-mini" aria-label="空位">空</span>'
            : renderCard({
                value,
                faceUp: true,
                sizeClass: 'card--round-mini',
                label: `${value} 点牌`,
              }),
        )
        .join('');
      return `
        <div class="round-row ${isYou ? 'is-you' : ''} ${isWinner ? 'is-winner' : ''}">
          <div class="round-player">
            <span class="mini-avatar" aria-hidden="true">${esc(avatarOf(player ?? { name: score.name }))}</span>
            <span class="round-player-name">${esc(score.name)}<small>${esc(tags.join(' · '))}</small></span>
          </div>
          <div class="round-cards" aria-label="${esc(score.name)} 的摊牌">${cards}</div>
          <div class="round-score"><small>本局 </small>+${score.roundScore}</div>
          <div class="round-total">${score.totalScore}<small>${resetIds.has(score.playerId) ? '恰好 100 → 50' : '累计总分'}</small></div>
        </div>`;
    })
    .join('');

  return `
    <header class="round-head">
      <p class="modal-kicker">${isOver ? 'GAME OVER' : 'ROUND RESULT'}</p>
      <h2>${title}</h2>
      <p class="round-subline">${esc(subtitle)}</p>
    </header>
    <div class="round-body">
      <div class="round-badges">${badges.join('')}</div>
      <p class="round-note">${esc(summary)}</p>
      <div class="round-table" role="table" aria-label="本局得分表">
        <div class="round-row is-head" role="row">
          <span>玩家</span><span>摊牌手牌</span><span>本局得分</span><span>累计总分</span>
        </div>
        ${rows}
      </div>
      ${roundFooterHtml(view)}
    </div>`;
}

function renderRoundDialog() {
  const view = state.view;
  const canShow =
    view &&
    !state.connectionVisible &&
    [PHASE.SCORING, PHASE.OVER].includes(view.phase) &&
    view.lastRound;
  if (!canShow) {
    if (dom.roundDialog.open) dom.roundDialog.close();
    return;
  }
  dom.roundDialogBody.innerHTML = renderRoundDialogContent(view);
  if (!dom.roundDialog.open) dom.roundDialog.showModal();
}

function renderRoundButtonOnly() {
  // Round content includes the "ready" button. Re-render here after an error so
  // the disabled awaiting state never gets stuck.
  if (dom.roundDialog.open && state.view?.lastRound) {
    dom.roundDialogBody.innerHTML = renderRoundDialogContent(state.view);
  }
}

function renderAll() {
  renderLandingState();
  renderRoom();
  renderPeekLayer();
  renderRevealLayer();
  renderLogLayer();
  renderConnectionLayer();
  renderRoundDialog();
}

function renderLandingState() {
  dom.tabs.classList.toggle('is-join', state.tab === 'join');
  dom.tabCreate.classList.toggle('is-active', state.tab === 'create');
  dom.tabJoin.classList.toggle('is-active', state.tab === 'join');
  dom.tabCreate.setAttribute('aria-selected', state.tab === 'create' ? 'true' : 'false');
  dom.tabJoin.setAttribute('aria-selected', state.tab === 'join' ? 'true' : 'false');
  dom.codeGroup.hidden = state.tab !== 'join';
  dom.entryHint.textContent =
    state.tab === 'create'
      ? '创建后会拿到一个 6 位房间码。可以邀请朋友，也可以直接添加机器人陪练。'
      : '输入房主分享的 6 位房间码，加入同一张牌桌。';
  dom.entryError.textContent = state.entryError;
  dom.entryError.hidden = !state.entryError;
  dom.entrySubmit.disabled = state.busy;
  dom.entrySubmit.classList.toggle('is-busy', state.busy);
  dom.entrySubmitLabel.textContent = state.busy
    ? state.busyLabel || '请稍候…'
    : state.tab === 'create'
      ? '创建房间，摆好牌桌'
      : '加入这张牌桌';
  dom.nameInput.disabled = state.busy;
  dom.codeInput.disabled = state.busy;
}

function showToast(message, tone = 'info') {
  const node = document.createElement('div');
  node.className = `toast is-${tone}`;
  node.textContent = message;
  dom.toastLayer.append(node);
  setTimeout(() => node.remove(), 3700);
}

function showBanner(view, event) {
  if (!event) return;
  const skip = ['round-start', 'peek-complete', 'round-end'];
  if (skip.includes(event.kind)) return;
  if (event.kind === 'skill' && view.reveals?.length) return;
  const last = view.log?.[view.log.length - 1];
  if (!last) return;
  let tone = '';
  if (event.kind === 'cabo') tone = 'is-cabo';
  else if (event.kind === 'match') tone = event.success ? 'is-good' : 'is-warning';
  else if (event.kind === 'skill') tone = 'is-skill';
  dom.bannerLayer.innerHTML = `<div class="game-banner ${tone}">${esc(last.text)}</div>`;
  if (timers.banner) clearTimeout(timers.banner);
  timers.banner = setTimeout(() => {
    dom.bannerLayer.innerHTML = '';
    timers.banner = null;
  }, 2850);
}

function clearBanner() {
  if (timers.banner) clearTimeout(timers.banner);
  timers.banner = null;
  dom.bannerLayer.innerHTML = '';
}

function currentInteractionSignature(view) {
  return view?.pending ? `${view.pending.value}:${view.pending.fromDiscard}` : '';
}

function clearInteraction() {
  state.mode = null;
  state.interactionSig = '';
  state.handSelection.clear();
  state.blindSwapOwn = null;
  state.blindSwapTarget = null;
}

function clearActionTimer() {
  if (timers.action) clearTimeout(timers.action);
  timers.action = null;
}

function clearJoinTimer() {
  if (timers.join) clearTimeout(timers.join);
  timers.join = null;
}

function armActionTimeout() {
  clearActionTimer();
  timers.action = setTimeout(() => {
    timers.action = null;
    if (!state.awaitingAction) return;
    state.awaitingAction = false;
    showToast('没有收到房主的确认，请检查网络后再试一次。', 'error');
    renderAll();
  }, 10_000);
}

function chooseMode(mode) {
  if (!state.view || state.awaitingAction) return;
  if (state.mode === mode) {
    clearInteraction();
  } else {
    clearInteraction();
    state.mode = mode;
    state.interactionSig = currentInteractionSignature(state.view);
  }
  renderAll();
}

function handlePick(ownerId, index, kind) {
  const view = state.view;
  if (!view || view.phase !== PHASE.PLAYING || state.awaitingAction) return;
  if (view.currentPlayerId !== view.viewerId) return;
  const isOwn = ownerId === view.viewerId;
  if (state.mode === 'peek') {
    if (!isOwn) return;
    sendAction({ type: 'skill', targetPosition: index });
    return;
  }
  if (state.mode === 'spy') {
    if (isOwn) return;
    sendAction({ type: 'skill', targetPlayerId: ownerId, targetPosition: index });
    return;
  }
  if (state.mode === 'blind-swap') {
    if (isOwn) {
      state.blindSwapOwn = state.blindSwapOwn === index ? null : index;
    } else {
      if (
        state.blindSwapTarget?.ownerId === ownerId &&
        state.blindSwapTarget?.index === index
      ) {
        state.blindSwapTarget = null;
      } else {
        state.blindSwapTarget = { ownerId, index };
      }
    }
    if (state.blindSwapOwn !== null && state.blindSwapTarget) {
      const action = {
        type: 'skill',
        targetPlayerId: state.blindSwapTarget.ownerId,
        targetPosition: state.blindSwapTarget.index,
        myPosition: state.blindSwapOwn,
      };
      sendAction(action);
    } else {
      renderAll();
    }
    return;
  }
  if (!isOwn || !view.pending) return;
  if (state.handSelection.has(index)) state.handSelection.delete(index);
  else state.handSelection.add(index);
  state.interactionSig = currentInteractionSignature(view);
  renderAll();
}

function sendAction(action) {
  if (!state.controller || !state.view) return;
  clearInteraction();
  if (state.role === 'host') {
    const result = state.controller.hostAction(action);
    if (!result.ok) renderAll();
    return;
  }
  if (state.role === 'guest') {
    const accepted = state.controller.action(action);
    if (!accepted) {
      showToast('还没连上牌桌，请稍等片刻再试。', 'error');
      renderAll();
      return;
    }
    state.awaitingAction = true;
    armActionTimeout();
    renderAll();
  }
}

function handleControl(control, message, controller) {
  if (state.controller !== controller) return;
  if (control === 'notice') {
    state.awaitingAction = false;
    clearActionTimer();
    showToast(message?.message || '这个操作现在不能执行。', 'error');
    renderAll();
    renderRoundButtonOnly();
    return;
  }
  if (control === 'rejected') {
    const reason = message?.reason || '没能加入这张牌桌。';
    cleanupRoom();
    setEntryTab('join');
    state.entryError = reason;
    renderAll();
    return;
  }
  if (control === 'removed') {
    clearGuestClientKey();
    cleanupRoom();
    setEntryTab('join');
    state.entryError = message?.reason || '你已被房主移出房间。';
    renderAll();
  }
}

function handleView(view) {
  if (!state.role || !view) return;
  clearJoinTimer();
  clearActionTimer();
  state.awaitingAction = false;
  state.joining = false;
  const firstState = !state.hasSeenState;
  if (state.role === 'guest') {
    state.playerId = view.viewerId;
    state.hostOnline = true;
  }
  const eventNew = !firstState && view.event && view.event.seq !== state.lastEventSeq;
  const flightPlan = eventNew ? buildFlightPlan(view.event, state.view, view) : null;
  state.view = view;
  state.hasSeenState = true;
  if (view.event) state.lastEventSeq = view.event.seq;
  syncTurnClock(view);

  if (view.phase === PHASE.SCORING || view.phase === PHASE.OVER || view.phase === PHASE.LOBBY) {
    clearReveal();
  } else {
    if (eventNew) clearReveal();
    if (view.reveals?.length) {
      clearBanner();
      applyReveal(view.reveals[0]);
    }
  }

  if (
    view.phase !== PHASE.PLAYING ||
    view.currentPlayerId !== view.viewerId ||
    !view.pending
  ) {
    clearInteraction();
  } else if (state.interactionSig && state.interactionSig !== currentInteractionSignature(view)) {
    clearInteraction();
  }

  state.flashEvent = eventNew ? view.event : null;
  if (eventNew && !(view.event.kind === 'skill' && view.reveals?.length)) {
    showBanner(view, view.event);
  }
  renderAll();
  if (flightPlan) runFlightPlan(flightPlan);
  state.flashEvent = null;
}

async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMessage, 'success');
  } catch {
    try {
      const helper = document.createElement('textarea');
      helper.value = text;
      helper.setAttribute('readonly', '');
      helper.style.position = 'fixed';
      helper.style.opacity = '0';
      helper.style.pointerEvents = 'none';
      document.body.append(helper);
      helper.select();
      const copied = document.execCommand('copy');
      helper.remove();
      if (!copied) throw new Error('COPY_FAILED');
      showToast(successMessage, 'success');
    } catch {
      showToast('复制失败了，请手动选中房间号或链接。', 'error');
    }
  }
}

function setUrlRoom(code) {
  try {
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    if (code) url.searchParams.set('room', code);
    window.history.replaceState(null, '', url.toString());
  } catch {
    // Some embedded browsers restrict history; sharing still uses location.
  }
}

function setEntryTab(tab, clearError = true) {
  state.tab = tab === 'join' ? 'join' : 'create';
  if (clearError) state.entryError = '';
  if (tab === 'join' && state.code) dom.codeInput.value = state.code;
}

function resetRoomTimers() {
  clearReveal();
  clearActionTimer();
  clearJoinTimer();
  clearBanner();
}

function closeAllDialogs() {
  for (const dialog of [dom.rulesDialog, dom.caboDialog, dom.roundDialog, dom.leaveDialog]) {
    if (dialog.open) dialog.close();
  }
}

function cleanupRoom({ clearClientKey = false } = {}) {
  resetRoomTimers();
  const role = state.role;
  const controller = state.controller;
  const transport = state.transport;
  const code = state.code;
  state.controller = null;
  state.role = null;
  state.transport = null;
  if (clearClientKey) clearGuestClientKey();
  if (code) storageRemove(sessionStorage, clientStorageKey(code));
  try {
    if (role === 'guest' && controller && !controller.closed) controller.leave();
    else transport?.close();
  } catch {
    // Teardown errors should never trap the user in an old room.
  }
  closeAllDialogs();
  Object.assign(state, {
    code: null,
    context: null,
    engine: null,
    view: null,
    hostClientId: null,
    clientId: null,
    playerId: null,
    relayStatus: 'idle',
    hostOnline: false,
    joining: false,
    busy: false,
    busyLabel: '',
    awaitingAction: false,
    entryError: '',
    mode: null,
    interactionSig: '',
    handSelection: new Set(),
    blindSwapOwn: null,
    blindSwapTarget: null,
    reveal: null,
    lastEventSeq: 0,
    hasSeenState: false,
    flashEvent: null,
    logOpen: false,
    connectionVisible: false,
    connectionSig: '',
    turnDeadline: 0,
    turnDurationMs: 60_000,
    turnName: '',
    turnIsMine: false,
  });
  dom.bannerLayer.innerHTML = '';
  dom.connectionLayer.hidden = true;
  dom.landing.hidden = false;
  dom.room.hidden = true;
  dom.room.innerHTML = '';
  setUrlRoom(null);
  renderAll();
}

function humanizeError(error) {
  const raw = error && error.message ? error.message : String(error || '');
  if (!raw || raw === 'INVALID_ROOM_CODE') return '房间码格式不对，请检查后再试。';
  return raw;
}

async function createRoom(name) {
  const code = generateRoomCode();
  const context = await createRoomContext(code);
  const engine = new CaboEngine({ clock: () => Date.now() });
  const added = engine.addPlayer(name, { isHost: true });
  if (!added.ok) throw new Error(added.error || '创建房间失败');
  const hostClientId = randomId('h', 14);
  const transport = new RelayTransport({ topic: context.topic, key: context.key });
  let controller;
  controller = new HostController({
    engine,
    transport,
    hostClientId,
    callbacks: {
      onStatus(status) {
        if (state.controller !== controller) return;
        state.relayStatus = status;
        renderAll();
      },
      onState(view) {
        if (state.controller !== controller) return;
        handleView(view);
      },
      onNotice(message) {
        if (state.controller !== controller) return;
        showToast(message, 'error');
      },
      onClosed(reason) {
        if (state.controller !== controller) return;
        cleanupRoom({ clearClientKey: true });
        showToast(reason || '房间已解散。', 'info');
      },
    },
  });

  Object.assign(state, {
    role: 'host',
    code,
    context,
    transport,
    controller,
    engine,
    hostClientId,
    clientId: hostClientId,
    playerId: added.player.id,
    relayStatus: 'connecting',
    hostOnline: true,
    joining: false,
    busy: false,
    busyLabel: '',
    entryError: '',
    view: buildView(engine, added.player.id),
    lastEventSeq: engine.event?.seq ?? 0,
    hasSeenState: true,
  });
  setUrlRoom(code);
  renderAll();
  try {
    await controller.start();
  } catch (error) {
    cleanupRoom();
    throw error;
  }
}

async function joinRoom(name, rawCode) {
  const code = normalizeRoomCode(rawCode);
  if (!isValidRoomCode(code)) throw new Error('房间码是 6 位字母和数字，请再检查一下。');
  const context = await createRoomContext(code);
  const key = clientStorageKey(code);
  let clientId = storageGet(sessionStorage, key);
  if (!clientId) {
    clientId = randomId('g', 14);
    storageSet(sessionStorage, key, clientId);
  }
  const transport = new RelayTransport({ topic: context.topic, key: context.key });
  let controller;
  controller = new GuestController({
    transport,
    clientId,
    name,
    callbacks: {
      onStatus(status) {
        if (state.controller !== controller) return;
        state.relayStatus = status;
        renderAll();
      },
      onHostStatus(online) {
        if (state.controller !== controller) return;
        state.hostOnline = online;
        renderAll();
      },
      onJoined() {
        if (state.controller !== controller) return;
        state.joining = false;
        clearJoinTimer();
      },
      onState(view) {
        if (state.controller !== controller) return;
        handleView(view);
      },
      onControl(control, message) {
        handleControl(control, message, controller);
      },
      onClosed(reason) {
        if (state.controller !== controller) return;
        cleanupRoom({ clearClientKey: true });
        showToast(reason || '房主结束了房间。', 'info');
      },
    },
  });

  Object.assign(state, {
    role: 'guest',
    code,
    context,
    transport,
    controller,
    engine: null,
    clientId,
    playerId: null,
    hostClientId: null,
    relayStatus: 'connecting',
    hostOnline: false,
    joining: true,
    busy: true,
    busyLabel: '正在寻找牌桌…',
    entryError: '',
    view: null,
    lastEventSeq: 0,
    hasSeenState: false,
  });
  setUrlRoom(code);
  renderAll();
  try {
    await controller.start();
  } catch (error) {
    cleanupRoom();
    throw error;
  }
  state.busy = false;
  state.busyLabel = '';
  clearJoinTimer();
  timers.join = setTimeout(() => {
    timers.join = null;
    if (state.role !== 'guest' || state.controller !== controller || state.view) return;
    cleanupRoom();
    setEntryTab('join');
    state.entryError = '没有找到这位房主。请确认房间号，并确认房主还开着牌桌。';
    renderAll();
  }, 20_000);
  renderAll();
}

function describeLeave() {
  if (state.role === 'host') {
    dom.leaveTitle.textContent = '要解散这张牌桌吗？';
    dom.leaveText.textContent = '你是房主。离开会结束整个房间，其他玩家会回到首页，本局进度不会保存。';
    return;
  }
  if (state.view?.phase === PHASE.LOBBY) {
    dom.leaveTitle.textContent = '要离开这张牌桌吗？';
    dom.leaveText.textContent = '离开后，你的座位会空出来，之后仍可用新的昵称重新加入。';
  } else {
    dom.leaveTitle.textContent = '要退出这一局吗？';
    dom.leaveText.textContent = '离开后，房主会托管你的手牌直到本局结束。你无法在游戏中途回到这个座位。';
  }
}

function closeStartDialogs() {
  if (dom.caboDialog.open) dom.caboDialog.close();
  if (dom.leaveDialog.open) dom.leaveDialog.close();
}

async function confirmLeave() {
  closeStartDialogs();
  if (state.role === 'host') {
    const controller = state.controller;
    if (!controller) return;
    await controller.dissolve();
    return;
  }
  if (state.role === 'guest') {
    clearGuestClientKey();
    cleanupRoom({ clearClientKey: true });
    showToast('已离开牌桌。', 'info');
  }
}

function openLeaveDialog() {
  describeLeave();
  if (!dom.leaveDialog.open) dom.leaveDialog.showModal();
}

function handleAction(action, target) {
  const view = state.view;
  switch (action) {
    case 'open-rules':
      if (!dom.rulesDialog.open) dom.rulesDialog.showModal();
      break;
    case 'close-log':
      state.logOpen = false;
      renderLogLayer();
      break;
    case 'toggle-log':
      state.logOpen = !state.logOpen;
      renderLogLayer();
      break;
    case 'copy-code':
      if (state.code) copyText(state.code, '房间号已复制。');
      break;
    case 'copy-link':
      if (state.code) copyText(inviteLink(state.code), '邀请链接已复制，发给朋友吧。');
      break;
    case 'start-game':
      state.controller?.startGame();
      break;
    case 'add-bot':
      state.controller?.addBot();
      break;
    case 'remove-player':
      state.controller?.removeGuest(target.dataset.playerId);
      break;
    case 'peek-ready':
      sendAction({ type: 'peek-ready' });
      break;
    case 'draw':
      sendAction({ type: 'draw' });
      break;
    case 'take-discard':
      sendAction({ type: 'take-discard' });
      break;
    case 'call-cabo':
      if (!dom.caboDialog.open) dom.caboDialog.showModal();
      break;
    case 'close-cabo':
      if (dom.caboDialog.open) dom.caboDialog.close();
      break;
    case 'confirm-cabo':
      if (dom.caboDialog.open) dom.caboDialog.close();
      sendAction({ type: 'call-cabo' });
      break;
    case 'discard-pending':
      sendAction({ type: 'discard' });
      break;
    case 'mode-peek':
      chooseMode('peek');
      break;
    case 'mode-spy':
      chooseMode('spy');
      break;
    case 'mode-blind-swap':
      chooseMode('blind-swap');
      break;
    case 'apply-selection': {
      if (state.mode || !state.view?.pending) break;
      const you = state.view.players.find((player) => player.id === state.view.viewerId);
      const info = handSelectionInfo(you, state.handSelection);
      if (info.conflict) {
        showToast('所选牌的点数不一致，请重新选择。', 'error');
        break;
      }
      if (info.positions.length === 1) {
        sendAction({ type: 'swap', position: info.positions[0] });
      } else if (info.positions.length >= 2) {
        sendAction({ type: 'match', positions: info.positions });
      }
      break;
    }
    case 'cancel-mode':
      clearInteraction();
      renderAll();
      break;
    case 'round-next':
    case 'next-ready':
      sendAction({ type: 'next-ready' });
      break;
    case 'round-rematch':
      state.controller?.rematch();
      break;
    case 'dismiss-reveal':
      clearReveal();
      renderRevealLayer();
      renderRoom();
      renderRoundDialog();
      break;
    case 'request-leave':
      openLeaveDialog();
      break;
    case 'cancel-leave':
      if (dom.leaveDialog.open) dom.leaveDialog.close();
      break;
    case 'confirm-leave':
      confirmLeave();
      break;
    case 'cancel-join':
      clearGuestClientKey();
      cleanupRoom({ clearClientKey: true });
      setEntryTab('join');
      state.entryError = '已取消加入这张牌桌。';
      renderAll();
      break;
    default:
      break;
  }
}

function handleClick(event) {
  const tab = event.target.closest('[data-tab]');
  if (tab) {
    if (state.busy) return;
    setEntryTab(tab.dataset.tab);
    renderLandingState();
    return;
  }
  const dialogClose = event.target.closest('[data-close-dialog]');
  if (dialogClose) {
    const dialog = $(dialogClose.dataset.closeDialog);
    if (dialog?.open) dialog.close();
    return;
  }
  const pick = event.target.closest('[data-pick]');
  if (pick) {
    handlePick(pick.dataset.owner, Number(pick.dataset.index), pick.dataset.pick);
    return;
  }
  const pile = event.target.closest('[data-pile]');
  if (pile) {
    if (pile.dataset.pile === 'deck') sendAction({ type: 'draw' });
    else if (pile.dataset.pile === 'discard') sendAction({ type: 'take-discard' });
    return;
  }
  const action = event.target.closest('[data-action]');
  if (action) {
    handleAction(action.dataset.action, action);
  }
}

function handleInput(event) {
  if (event.target === dom.codeInput) {
    const cleaned = normalizeRoomCode(event.target.value);
    if (event.target.value !== cleaned) event.target.value = cleaned;
  }
  if (state.entryError) {
    state.entryError = '';
    renderLandingState();
  }
}

async function handleEntrySubmit(event) {
  event.preventDefault();
  if (state.busy || state.role) return;
  const name = cleanName(dom.nameInput.value);
  if (!name) {
    state.entryError = '先告诉我你的昵称，最多 12 个字。';
    renderLandingState();
    dom.nameInput.focus();
    return;
  }
  const tab = state.tab;
  let code = '';
  if (tab === 'join') {
    code = normalizeRoomCode(dom.codeInput.value);
    dom.codeInput.value = code;
    if (!isValidRoomCode(code)) {
      state.entryError = '房间码是 6 位字母和数字，请再检查一下。';
      renderLandingState();
      dom.codeInput.focus();
      return;
    }
  }
  if (!globalThis.crypto?.subtle) {
    state.entryError = '当前浏览器不支持加密联机，请使用最新版 Chrome、Edge 或 Safari。';
    renderLandingState();
    return;
  }
  storageSet(localStorage, NAME_KEY, name);
  state.entryError = '';
  state.busy = true;
  state.busyLabel = tab === 'create' ? '正在布置牌桌…' : '正在寻找牌桌…';
  renderLandingState();
  try {
    if (tab === 'create') await createRoom(name);
    else await joinRoom(name, code);
  } catch (error) {
    state.busy = false;
    state.busyLabel = '';
    state.entryError = humanizeError(error);
    renderAll();
  }
}

function bindEvents() {
  document.addEventListener('click', handleClick);
  document.addEventListener('input', handleInput);
  dom.entryForm.addEventListener('submit', handleEntrySubmit);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.logOpen) {
      state.logOpen = false;
      renderLogLayer();
      renderAll();
    }
  });
  dom.roundDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
  });
  for (const dialog of [dom.rulesDialog, dom.caboDialog, dom.leaveDialog]) {
    dialog.addEventListener('close', () => {
      if (state.view) {
        renderRoundDialog();
        renderRoundButtonOnly();
      }
    });
  }
  window.addEventListener('pagehide', () => {
    try {
      state.transport?.close();
    } catch {
      // Nothing to do on unload.
    }
  });
}

function preloadCardAssets() {
  const back = new Image();
  back.src = CARD_BACK;
  for (let value = 0; value <= 13; value += 1) {
    const image = new Image();
    image.src = cardFront(value);
  }
}

function init() {
  bindEvents();
  preloadCardAssets();
  const savedName = storageGet(localStorage, NAME_KEY);
  if (savedName) dom.nameInput.value = savedName;
  let roomParam = '';
  try {
    roomParam = new URLSearchParams(window.location.search).get('room') || '';
  } catch {
    roomParam = '';
  }
  if (roomParam) {
    state.tab = 'join';
    dom.codeInput.value = normalizeRoomCode(roomParam);
    if (!isValidRoomCode(dom.codeInput.value)) {
      state.entryError = '房间码是 6 位字母和数字，请向房主再确认一下。';
    }
  } else {
    state.tab = 'create';
  }
  if (['127.0.0.1', 'localhost'].includes(window.location.hostname)) {
    globalThis.__CABO_DEBUG__ = { state };
  }
  renderAll();
  setInterval(updateTurnClock, 250);
}

init();
