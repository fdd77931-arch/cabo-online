/**
 * A deliberately fair, memory-only bot for CABO.
 *
 * The bot never reads a face-down card it has not seen. It estimates unseen
 * cards by the deck average and only targets opponent cards using:
 *   - public information (hand sizes, empty slots, discard top), and
 *   - face-up cards placed from the discard pile, and
 *   - its own spy memories (engine player.aiMemory).
 */

export const UNKNOWN_CARD_ESTIMATE = 6.5;
export const BOT_NAMES = Object.freeze(['小算盘', '铁蛋', '阿记', '老K']);

export function pickBotName(players) {
  const used = new Set(players.map((player) => player.name));
  const named = BOT_NAMES.find((name) => !used.has(name));
  if (named) return named;
  let index = 2;
  while (used.has(`机器人${index}`)) index += 1;
  return `机器人${index}`;
}

/**
 * Expected hand total using only cards the player actually knows.
 * Unknown slots use the deck average (52-card deck average is 6.5).
 */
export function estimateHand(player) {
  let score = 0;
  let known = 0;
  let cards = 0;
  for (let index = 0; index < player.hand.length; index += 1) {
    const card = player.hand[index];
    if (!card) continue;
    cards += 1;
    if (player.known[index]) {
      score += card.value;
      known += 1;
    } else {
      score += UNKNOWN_CARD_ESTIMATE;
    }
  }
  return { score, known, cards };
}

export function shouldCallCabo(engine, player) {
  const estimate = estimateHand(player);
  if (estimate.cards === 0) return false;
  // More opponents means someone is more likely to already have a low hand.
  const base = engine.players.length >= 3 ? 12 : 14;
  let threshold;
  if (estimate.cards <= 2) threshold = base + 3;
  else if (estimate.cards === 3) threshold = base + 1;
  else threshold = base - 2;
  return estimate.score <= threshold;
}

function shouldTakeDiscard(engine, player) {
  if (engine.discard.length === 0) return false;
  const top = engine.discard[engine.discard.length - 1].value;
  if (top > 3) return false;
  let hasUnknown = false;
  let hasWorseKnown = false;
  for (let index = 0; index < player.hand.length; index += 1) {
    const card = player.hand[index];
    if (!card) continue;
    if (!player.known[index]) hasUnknown = true;
    else if (card.value > top) hasWorseKnown = true;
  }
  return hasUnknown || hasWorseKnown;
}

function chooseSwapPosition(player, pendingValue) {
  let bestIndex = null;
  let worstKnown = -1;
  let firstUnknown = null;
  for (let index = 0; index < player.hand.length; index += 1) {
    const card = player.hand[index];
    if (!card) continue;
    if (player.known[index]) {
      if (card.value > worstKnown) {
        worstKnown = card.value;
        bestIndex = index;
      }
    } else if (firstUnknown === null) {
      firstUnknown = index;
    }
  }
  if (bestIndex !== null && worstKnown > pendingValue) return bestIndex;
  if (firstUnknown !== null && pendingValue <= 6) return firstUnknown;
  return null;
}

function chooseMatch(player, pendingValue) {
  const groups = new Map();
  for (let index = 0; index < player.hand.length; index += 1) {
    const card = player.hand[index];
    if (!card || !player.known[index]) continue;
    if (!groups.has(card.value)) groups.set(card.value, []);
    groups.get(card.value).push(index);
  }
  let best = null;
  for (const [value, positions] of groups.entries()) {
    if (positions.length < 2) continue;
    // After matching, the drawn card replaces one of the selected cards.
    // Only do it when the known part of the hand does not get worse.
    const benefit = value * positions.length - pendingValue;
    if (benefit <= 0) continue;
    if (!best || benefit > best.benefit) {
      best = { positions: [...positions], benefit };
    }
  }
  return best ? best.positions.sort((a, b) => a - b) : null;
}

function opponentChoices(engine, player) {
  return engine.players
    .filter((candidate) => candidate.id !== player.id)
    .map((target) => ({
      target,
      positions: target.hand
        .map((card, index) => (card ? index : null))
        .filter((index) => index !== null),
    }))
    .filter((entry) => entry.positions.length > 0);
}

function opponentKnownValue(player, target, position) {
  if (target.publicKnown?.[position]) return target.hand[position]?.value;
  return player.aiMemory?.[target.id]?.[position];
}

function chooseSkill(engine, player, skill) {
  if (skill === 'peek') {
    for (let index = 0; index < player.hand.length; index += 1) {
      if (player.hand[index] && !player.known[index]) {
        return { type: 'skill', targetPosition: index };
      }
    }
    return null;
  }

  const opponents = opponentChoices(engine, player);
  if (opponents.length === 0) return null;

  if (skill === 'spy') {
    const memory = player.aiMemory || {};
    for (const { target, positions } of opponents) {
      for (const position of positions) {
        if (
          !target.publicKnown?.[position] &&
          memory[target.id]?.[position] === undefined
        ) {
          return {
            type: 'skill',
            targetPlayerId: target.id,
            targetPosition: position,
          };
        }
      }
    }
    return null;
  }

  // Blind swap: prefer a remembered low opponent card, otherwise risk a
  // high known card against an unremembered slot. Never inspect hidden values.
  let bestTrade = null;
  let highestOwn = null;
  for (let ownPosition = 0; ownPosition < player.hand.length; ownPosition += 1) {
    const ownCard = player.hand[ownPosition];
    if (!ownCard || !player.known[ownPosition]) continue;
    if (!highestOwn || ownCard.value > highestOwn.value) {
      highestOwn = { position: ownPosition, value: ownCard.value };
    }
    for (const { target, positions } of opponents) {
      for (const targetPosition of positions) {
        const remembered = opponentKnownValue(player, target, targetPosition);
        if (remembered === undefined) continue;
        const gain = ownCard.value - remembered;
        if (gain < 3) continue;
        if (!bestTrade || gain > bestTrade.gain) {
          bestTrade = {
            gain,
            action: {
              type: 'skill',
              targetPlayerId: target.id,
              targetPosition,
              myPosition: ownPosition,
            },
          };
        }
      }
    }
  }
  if (bestTrade) return bestTrade.action;
  if (highestOwn && highestOwn.value >= 11) {
    for (const { target, positions } of opponents) {
      for (const targetPosition of positions) {
        if (opponentKnownValue(player, target, targetPosition) === undefined) {
          return {
            type: 'skill',
            targetPlayerId: target.id,
            targetPosition,
            myPosition: highestOwn.position,
          };
        }
      }
    }
  }
  return null;
}

export function fallbackBotAction(engine, player) {
  const actions = engine.availableActions(player.id);
  if (!actions.length) return null;
  if (engine.pending) {
    if (actions.includes('discard')) return { type: 'discard' };
    if (actions.includes('swap')) {
      const position = player.hand.findIndex(Boolean);
      if (position >= 0) return { type: 'swap', position };
    }
    return null;
  }
  if (actions.includes('draw')) return { type: 'draw' };
  return null;
}

/**
 * Return exactly one legal next action for a bot, or null when it has no move.
 */
export function chooseBotAction(engine, player) {
  if (!player || engine.phase !== 'playing' || engine.currentPlayer?.id !== player.id) {
    return null;
  }
  const actions = new Set(engine.availableActions(player.id));
  if (!actions.size) return null;

  if (engine.pending) {
    const pending = engine.pending;
    const skill = pending.value === 7 || pending.value === 8
      ? 'peek'
      : pending.value === 9 || pending.value === 10
        ? 'spy'
        : pending.value === 11 || pending.value === 12
          ? 'swap'
          : null;

    if (!pending.fromDiscard && skill && actions.has('skill')) {
      const skillAction = chooseSkill(engine, player, skill);
      if (skillAction) return skillAction;
    }

    if (actions.has('match')) {
      const positions = chooseMatch(player, pending.value);
      if (positions) return { type: 'match', positions };
    }

    if (actions.has('swap')) {
      const position = chooseSwapPosition(player, pending.value);
      if (position !== null) return { type: 'swap', position };
    }

    if (actions.has('discard')) return { type: 'discard' };

    if (actions.has('swap')) {
      const position = player.hand.findIndex(Boolean);
      if (position >= 0) return { type: 'swap', position };
    }
    return null;
  }

  if (actions.has('call-cabo') && shouldCallCabo(engine, player)) {
    return { type: 'call-cabo' };
  }
  if (actions.has('take-discard') && shouldTakeDiscard(engine, player)) {
    return { type: 'take-discard' };
  }
  if (actions.has('draw')) return { type: 'draw' };
  return null;
}
