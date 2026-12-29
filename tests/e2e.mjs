/**
 * Real-browser smoke test against a local copy of docs/.
 *
 *   1. Start a static server on 127.0.0.1:4173 (see README).
 *   2. npm run e2e
 *
 * It uses the real public MQTT-over-WebSocket relay and two isolated Chrome
 * contexts. The localhost-only debug handle lets the test stage deterministic
 * hands/cards so that spy, CABO, scoring, next-round and matching are covered
 * without relying on a lucky shuffle.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const BASE_URL = process.env.CABO_URL || 'http://127.0.0.1:4173/';
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const executablePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!executablePath) {
  throw new Error('找不到 Chrome/Edge。请设置 CHROME_PATH 环境变量后重试。');
}
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(BASE_URL)) {
  throw new Error('E2E 仅用于本地预览地址（localhost / 127.0.0.1）。');
}

const browser = await chromium.launch({
  executablePath,
  headless: process.env.HEADED !== '1',
  args: ['--no-proxy-server'],
});
const relayOverride = process.env.CABO_RELAY_URL || '';
const newContext = async (options) => {
  const context = await browser.newContext(options);
  if (relayOverride) {
    await context.addInitScript((url) => {
      globalThis.__CABO_RELAY_URL__ = url;
    }, relayOverride);
  }
  return context;
};

let failed = false;
try {
  const hostContext = await newContext({ viewport: { width: 1440, height: 1000 } });
  const guestContext = await newContext({ viewport: { width: 1366, height: 768 } });
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const problems = [];

  for (const [name, page] of [
    ['host', host],
    ['guest', guest],
  ]) {
    page.on('pageerror', (error) => problems.push(`${name} pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') problems.push(`${name} console: ${message.text()}`);
    });
  }

  const wait = (page, fn, arg, label, timeout = 25_000) =>
    page.waitForFunction(fn, arg, { timeout }).catch((error) => {
      throw new Error(`${label}: ${error.message.split('\n')[0]}`);
    });

  async function createTable() {
    await host.goto(BASE_URL, { waitUntil: 'networkidle' });
    await host.locator('#nameInput').fill('阿澈');
    await host.locator('#entrySubmit').click();
    await host.waitForSelector('.lobby-main', { timeout: 35_000 });
    return (await host.locator('#roomCodeText').innerText()).trim();
  }

  async function joinTable(code, name) {
    await guest.goto(`${BASE_URL}?room=${code}`, { waitUntil: 'networkidle' });
    await guest.locator('#nameInput').fill(name);
    await guest.locator('#entrySubmit').click();
    await guest.waitForSelector('.lobby-main', { timeout: 35_000 });
  }

  async function readyAfterPeek() {
    await host.waitForSelector('.peek-card', { timeout: 20_000 });
    await guest.waitForSelector('.peek-card', { timeout: 20_000 });
    await host.locator('[data-action="peek-ready"]').click();
    await guest.locator('[data-action="peek-ready"]').click();
    await wait(host, () => !document.querySelector('.peek-card'), null, 'host 看牌弹层关闭');
    await wait(guest, () => !document.querySelector('.peek-card'), null, 'guest 看牌弹层关闭');
  }

  const code = await createTable();
  await joinTable(code, '小满');
  console.log(`✓ 已创建房间 ${code}，两位玩家已入座`);
  await host.waitForFunction(() => {
    const button = document.querySelector('[data-action="start-game"]');
    return button && !button.disabled;
  });
  await host.locator('[data-action="start-game"]').click();
  await readyAfterPeek();
  console.log('✓ 两人都完成开局看牌');
  assert.equal(await host.locator('[data-turn-clock]').count(), 1);
  const initialClock = Number(await host.locator('[data-turn-seconds]').innerText());
  assert.ok(initialClock > 0 && initialClock <= 60, '60-second turn clock is visible');
  assert.equal(await host.locator('.slot-memory.is-private').count(), 0);
  assert.equal(await host.locator('.card-unknown-mark').count(), 0);
  const initialHandImages = await host
    .locator('.hand .card img')
    .evaluateAll((images) => images.map((image) => image.getAttribute('src') || ''));
  assert.equal(initialHandImages.length, 4);
  assert.ok(
    initialHandImages.every((src) => src.includes('card_back.webp')),
    'remembered cards are flipped back face down after the opening peek',
  );
  const initialDiscard = await host.locator('.pile[data-pile-anchor="discard"] .card img').getAttribute('src');
  assert.match(initialDiscard, /card_\d+\.webp/, 'the opening discard card is face up');
  assert.equal(
    Number(await host.locator('.pile[data-pile-anchor="discard"] .pile-count').innerText()),
    1,
  );
  assert.equal(
    await host.evaluate(() => window.__CABO_DEBUG__.state.engine.discard.length),
    1,
  );
  console.log('✓ 开局 60 秒倒计时、弃牌堆翻开 1 张明牌，记住的外侧两张牌已翻回牌背');

  // Deterministic table for the spy → CABO → scoring path.
  await host.evaluate(() => {
    const { engine, controller } = window.__CABO_DEBUG__.state;
    engine.players[0].hand = [1, 2, 3, 4].map((value, i) => ({ id: `h${i}`, value }));
    engine.players[0].known = [true, true, true, true];
    engine.players[1].hand = [5, 6, 7, 8].map((value, i) => ({ id: `g${i}`, value }));
    engine.players[1].known = [true, true, true, true];
    engine.deck.push({ id: 'spy-card', value: 9 });
    controller.broadcast();
  });
  await host.waitForTimeout(250);
  await host.locator('[data-action="draw"]').click();
  await host.waitForSelector('.pending-summary');
  await host.locator('[data-action="mode-spy"]').click();
  await host.locator('[data-pick="opponent"][data-index="2"]').click();
  await host.waitForSelector('.reveal-toast');
  assert.match(await host.locator('.reveal-toast').innerText(), /7/);
  assert.match(await host.locator('.reveal-toast').innerText(), /仅你可见/);
  console.log('✓ 侦察 9 点只向行动者显示对手第 3 张牌（7 点）');

  // The spy ends the host's turn; the guest takes one ordinary turn.
  await wait(
    guest,
    () => {
      const button = document.querySelector('[data-action="draw"]');
      return button && !button.disabled;
    },
    null,
    '轮到访客',
  );
  await guest.locator('[data-action="draw"]').click();
  await guest.waitForSelector('.pending-summary');
  await guest.locator('[data-action="discard-pending"]').click();

  await host.waitForSelector('[data-action="call-cabo"]', { timeout: 15_000 });
  await host.locator('[data-action="call-cabo"]').click();
  await host.waitForSelector('#caboDialog[open]');
  await host.locator('[data-action="confirm-cabo"]').click();
  await wait(
    guest,
    () => {
      const button = document.querySelector('[data-action="draw"]');
      return button && !button.disabled;
    },
    null,
    '访客收到 CABO 后的最后一回合',
  );
  await guest.locator('[data-action="draw"]').click();
  await guest.waitForSelector('.pending-summary');
  await guest.locator('[data-action="discard-pending"]').click();
  await host.waitForSelector('#roundDialog[open]', { timeout: 20_000 });
  await guest.waitForSelector('#roundDialog[open]', { timeout: 20_000 });
  const roundText = await host.locator('#roundDialogBody').innerText();
  assert.match(roundText, /第 1 局结算/);
  assert.match(roundText, /CABO 成功/);
  assert.match(roundText, /\b0\b/);
  assert.match(roundText, /\b26\b/);
  assert.equal(
    await host.evaluate(() => window.__CABO_DEBUG__.state.engine.players[0].totalScore),
    0,
  );
  console.log('✓ CABO 成功，摊牌记分 0 : 26 并弹出结算表');

  // Both click ready; the starter rotates from host to guest for round 2.
  await host.locator('[data-action="round-next"]').click();
  await guest.locator('[data-action="round-next"]').click();
  await host.waitForSelector('.peek-card', { timeout: 20_000 });
  await guest.waitForSelector('.peek-card', { timeout: 20_000 });
  assert.match(await host.locator('.round-pill').innerText(), /第 2 局/);
  await host.locator('[data-action="peek-ready"]').click();
  await guest.locator('[data-action="peek-ready"]').click();
  await wait(host, () => !document.querySelector('.peek-card'), null, '第二局看牌结束');
  await wait(guest, () => !document.querySelector('.peek-card'), null, '第二局看牌结束');
  await wait(
    guest,
    () => {
      const button = document.querySelector('[data-action="draw"]');
      return button && !button.disabled;
    },
    null,
    '第二局访客先手',
  );
  console.log('✓ 下一局自动发牌并把先手轮换给访客');

  // Round 2: guest matches a pair and the host's authoritative engine confirms.
  await host.evaluate(() => {
    const { engine, controller } = window.__CABO_DEBUG__.state;
    engine.players[0].hand = [1, 2, 3, 4].map((value, i) => ({ id: `h2${i}`, value }));
    engine.players[0].known = [true, true, true, true];
    engine.players[1].hand = [3, 3, 4, 5].map((value, i) => ({ id: `g2${i}`, value }));
    engine.players[1].known = [true, true, true, true];
    engine.deck.push({ id: 'match-card', value: 7 });
    controller.broadcast();
  });
  await guest.waitForTimeout(250);
  await guest.locator('[data-action="draw"]').click();
  await guest.waitForSelector('.pending-summary');
  await guest.locator('[data-pick="own"][data-index="0"]').click();
  await guest.locator('[data-pick="own"][data-index="1"]').click();
  assert.match(await guest.locator('.match-count').innerText(), /2/);
  assert.match(await guest.locator('[data-action="apply-selection"]').innerText(), /替换选中的 2 张/);
  const shortScreen = await guest.evaluate(() => {
    const layout = document.querySelector('.game-layout');
    const apply = document.querySelector('[data-action="apply-selection"]').getBoundingClientRect();
    return {
      applyVisible: apply.top >= 0 && apply.bottom <= window.innerHeight,
      needsScroll: layout.scrollHeight > layout.clientHeight + 1,
    };
  });
  assert.equal(shortScreen.applyVisible, true, 'apply button stays in the 1366x768 viewport');
  assert.equal(shortScreen.needsScroll, false, 'desktop table fits without scrolling after selection');
  console.log('✓ 1366×768 短屏：选中手牌后操作按钮仍在首屏，桌面牌桌无需滚动');
  await guest.locator('[data-action="apply-selection"]').click();
  await wait(
    guest,
    () => {
      const labels = [...document.querySelectorAll('.flight-label')].map((label) => label.textContent);
      return (
        labels.includes('你的第 1 张 → 弃牌堆') &&
        labels.includes('你的第 2 张 → 弃牌堆') &&
        labels.includes('摸到的牌 → 第 1 张')
      );
    },
    null,
    '配对动画标出每张旧牌和换入位置',
    8_000,
  );
  const matchFlightLabels = await guest.locator('.flight-label').allInnerTexts();
  assert.ok(matchFlightLabels.includes('你的第 1 张 → 弃牌堆'));
  assert.ok(matchFlightLabels.includes('你的第 2 张 → 弃牌堆'));
  assert.ok(matchFlightLabels.includes('摸到的牌 → 第 1 张'));
  const matchCues = await guest.locator('.flight-cue-label').allInnerTexts();
  assert.ok(matchCues.includes('你的第 1 张'));
  assert.ok(matchCues.includes('你的第 2 张'));
  assert.ok(matchCues.includes('弃牌堆'));
  assert.equal(await guest.locator('.flight-route').count(), 3);
  console.log('✓ 配对动画逐个高亮牌位并画出路线：第 1、2 张 → 弃牌堆，摸到的牌 → 第 1 张');
  await wait(
    host,
    () => {
      const hand = window.__CABO_DEBUG__.state.engine.players[1].hand;
      return hand[0]?.value === 7 && hand[1] === null;
    },
    null,
    '房主引擎确认配对成功',
  );
  await wait(guest, () => !window.__CABO_DEBUG__.state.awaitingAction, null, '访客收到配对结果');
  assert.deepEqual(
    await host.evaluate(() =>
      window.__CABO_DEBUG__.state.engine.players[1].hand.map((card) => card?.value ?? null),
    ),
    [7, null, 4, 5],
  );
  console.log('✓ 配对成功：保留摸到的 7，弃掉两张 3，手牌缩为 3 张');

  // Round 2, host's turn: single-card selection replaces it directly.
  await host.waitForSelector('[data-action="draw"]', { timeout: 20_000 });
  await host.evaluate(() => {
    const { engine, controller } = window.__CABO_DEBUG__.state;
    engine.deck.push({ id: 'swap-card', value: 2 });
    controller.broadcast();
  });
  await host.waitForTimeout(200);
  await host.locator('[data-action="draw"]').click();
  await host.waitForSelector('.pending-summary');
  await host.locator('[data-pick="own"][data-index="0"]').click();
  assert.match(await host.locator('[data-action="apply-selection"]').innerText(), /换掉第 1 张/);
  await host.locator('[data-action="apply-selection"]').click();
  await wait(
    host,
    () => {
      const labels = [...document.querySelectorAll('.flight-label')].map((label) => label.textContent);
      return (
        labels.includes('你的第 1 张 → 弃牌堆') &&
        labels.includes('摸到的牌 → 第 1 张')
      );
    },
    null,
    '单张换牌动画标出旧牌和新牌位置',
    8_000,
  );
  const swapFlightLabels = await host.locator('.flight-label').allInnerTexts();
  assert.ok(swapFlightLabels.includes('你的第 1 张 → 弃牌堆'));
  assert.ok(swapFlightLabels.includes('摸到的牌 → 第 1 张'));
  const swapCues = await host.locator('.flight-cue-label').allInnerTexts();
  assert.ok(swapCues.includes('你的第 1 张'));
  assert.ok(swapCues.includes('弃牌堆'));
  assert.equal(await host.locator('.flight-route').count(), 2);
  const swapTimings = await host.evaluate(() =>
    [...document.querySelectorAll('.flight-card')].map((ghost) => {
      const animation = ghost.getAnimations()[0];
      const timing = animation?.effect.getTiming();
      return { duration: timing?.duration ?? 0, delay: timing?.delay ?? 0 };
    }),
  );
  assert.ok(swapTimings.some((timing) => timing.duration >= 900));
  assert.ok(swapTimings.some((timing) => timing.delay >= 500));
  console.log('✓ 单张换牌动画放慢并停顿：高亮第 1 张和弃牌堆，路线分别飞向弃牌堆与第 1 张');
  await wait(
    host,
    () => window.__CABO_DEBUG__.state.engine.players[0].hand[0]?.value === 2,
    null,
    '房主引擎确认单张换牌成功',
  );
  console.log('✓ 单张换牌：直接点手牌选中，再按上下文按钮换掉，并有飞行动画');

  // Round 2, guest's turn: take the known discard card and place it in slot 2.
  await wait(
    guest,
    () => {
      const button = document.querySelector('[data-action="take-discard"]');
      return button && !button.disabled;
    },
    null,
    '轮到访客拿弃牌堆',
  );
  await host.evaluate(() => {
    const { engine, controller } = window.__CABO_DEBUG__.state;
    const guestPlayer = engine.players[1];
    guestPlayer.hand = [1, 2, 3, 4].map((value, i) => ({ id: `public${i}`, value }));
    guestPlayer.known = [true, true, true, true];
    guestPlayer.publicKnown = [false, false, false, false];
    engine.discard = [{ id: 'public-discard', value: 6 }];
    controller.broadcast();
  });
  await wait(
    guest,
    () => document.querySelector('[data-action="take-discard"]')?.textContent.includes('6 点'),
    null,
    '访客收到弃牌堆顶为 6 点的新状态',
  );
  assert.match(await guest.locator('[data-action="take-discard"]').innerText(), /6/);
  await guest.locator('[data-action="take-discard"]').click();
  await wait(
    host,
    () => {
      const labels = [...document.querySelectorAll('.flight-label')].map((label) => label.textContent);
      return labels.includes('弃牌堆顶 → 小满');
    },
    null,
    '对手看到访客拿走弃牌堆顶的动画',
    8_000,
  );
  const hostPendingFlightRatio = await host.evaluate(() => {
    const ghost = [...document.querySelectorAll('.flight-card')].find(
      (card) => card.querySelector('.flight-label')?.textContent === '弃牌堆顶 → 小满',
    );
    const rect = ghost.getBoundingClientRect();
    return rect.width / rect.height;
  });
  assert.ok(
    hostPendingFlightRatio > 0.65 && hostPendingFlightRatio < 0.76,
    'a draw animation seen by an opponent keeps the card aspect ratio',
  );
  await guest.waitForSelector('.pending-summary');
  assert.match(
    await guest.locator('.pending-summary .private-chip.is-public').innerText(),
    /明牌 · 对手可见/,
  );
  assert.equal(
    await guest.locator('.pending-summary .card .card-ribbon').innerText(),
    '公开',
  );
  await guest.locator('[data-pick="own"][data-index="1"]').click();
  await guest.locator('[data-action="apply-selection"]').click();
  const guestPublicFlight = wait(
    guest,
    () => {
      const labels = [...document.querySelectorAll('.flight-label')].map((label) => label.textContent);
      return (
        labels.includes('你的第 2 张 → 弃牌堆') &&
        labels.includes('弃牌堆明牌 → 第 2 张')
      );
    },
    null,
    '访客看到公开牌换入第 2 张的动画',
    8_000,
  );
  const hostPublicFlight = wait(
    host,
    () => {
      const labels = [...document.querySelectorAll('.flight-label')].map((label) => label.textContent);
      return labels.includes('弃牌堆明牌 → 第 2 张');
    },
    null,
    '对手看到访客换入公开牌的动画',
    8_000,
  );
  await hostPublicFlight;
  const publicHostLabels = await host.locator('.flight-label').allInnerTexts();
  assert.ok(publicHostLabels.includes('弃牌堆明牌 → 第 2 张'));
  const publicHostCues = await host.locator('.flight-cue-label').allInnerTexts();
  assert.ok(publicHostCues.includes('小满的第 2 张'));
  assert.ok(publicHostCues.includes('弃牌堆'));
  assert.equal(await host.locator('.flight-route').count(), 2);
  await guestPublicFlight;
  const publicGuestLabels = await guest.locator('.flight-label').allInnerTexts();
  assert.ok(publicGuestLabels.includes('你的第 2 张 → 弃牌堆'));
  assert.ok(publicGuestLabels.includes('弃牌堆明牌 → 第 2 张'));
  const publicGuestCues = await guest.locator('.flight-cue-label').allInnerTexts();
  assert.ok(publicGuestCues.includes('你的第 2 张'));
  assert.ok(publicGuestCues.includes('弃牌堆'));
  assert.equal(await guest.locator('.flight-route').count(), 2);
  const guestId = await host.evaluate(
    () => window.__CABO_DEBUG__.state.engine.players[1].id,
  );
  await wait(
    host,
    (id) => {
      const card = document.querySelector(
        `.opponent[data-player-id="${id}"] .card[data-slot="${id}:1"]`,
      );
      const image = card?.querySelector('img');
      return (
        image &&
        /card_6\.webp/.test(image.getAttribute('src') || '') &&
        card.querySelector('.card-ribbon')?.textContent === '公开'
      );
    },
    guestId,
    '对手看到访客换入的公开明牌 6 点',
  );
  const hostSeesPublic = await host.evaluate((id) => {
    const player = window.__CABO_DEBUG__.state.view.players.find((entry) => entry.id === id);
    return { public: player.cards[1].public, value: player.cards[1].value };
  }, guestId);
  assert.deepEqual(hostSeesPublic, { public: true, value: 6 });
  await wait(
    guest,
    (id) => {
      const card = document.querySelector(`.hand .card[data-slot="${id}:1"]`);
      return (
        card &&
        /card_6\.webp/.test(card.querySelector('img')?.getAttribute('src') || '') &&
        card.querySelector('.card-ribbon')?.textContent === '公开'
      );
    },
    guestId,
    '访客自己的换入牌显示为公开明牌',
  );
  assert.equal(await guest.locator('.slot-memory.is-public').count(), 1);
  assert.equal(await guest.locator('.slot-memory.is-private').count(), 0);
  assert.equal(await host.locator('.slot-memory.is-private').count(), 0);
  console.log('✓ 弃牌堆换入第 2 张：换入的 6 点正面朝上，访客和对手都看到「公开」');

  // Host blind-swaps its public 10 with the guest's public 5. Both sides must
  // see the exact two positions and two crossing routes.
  await wait(
    host,
    () => !document.querySelector('.flight-card') && !document.querySelector('.flight-cue'),
    null,
    '房主上一段动画结束',
    8_000,
  );
  await wait(
    guest,
    () => !document.querySelector('.flight-card') && !document.querySelector('.flight-cue'),
    null,
    '访客上一段动画结束',
    8_000,
  );
  await wait(
    host,
    () => {
      const button = document.querySelector('[data-action="draw"]');
      return button && !button.disabled;
    },
    null,
    '轮到房主进行盲换验证',
  );
  await host.evaluate(() => {
    const { engine, controller } = window.__CABO_DEBUG__.state;
    const hostPlayer = engine.players[0];
    const guestPlayer = engine.players[1];
    hostPlayer.hand = [4, 10, 2, 3].map((value, i) => ({ id: `blind-host-${i}`, value }));
    hostPlayer.known = [true, true, true, true];
    hostPlayer.publicKnown = [false, true, false, false];
    guestPlayer.hand = [1, 13, 5, 7].map((value, i) => ({ id: `blind-guest-${i}`, value }));
    guestPlayer.known = [true, true, true, true];
    guestPlayer.publicKnown = [false, false, true, false];
    engine.pending = { id: 'e2e-swap11', value: 11, fromDiscard: false };
    engine.currentIndex = 0;
    engine.turnChangedAt = engine.clock();
    controller.broadcast();
  });
  await host.waitForSelector('[data-action="mode-blind-swap"]', { timeout: 10_000 });
  await host.locator('[data-action="mode-blind-swap"]').click();
  await host.locator('[data-pick="own"][data-index="1"]').click();
  await host.locator('[data-pick="opponent"][data-index="2"]').click();
  const hostBlindFlight = wait(
    host,
    () => {
      const labels = [...document.querySelectorAll('.flight-label')].map((label) => label.textContent);
      const cues = [...document.querySelectorAll('.flight-cue-label')].map((label) => label.textContent);
      return (
        labels.includes('你的第 2 张 → 小满的第 3 张') &&
        labels.includes('小满的第 3 张 → 你的第 2 张') &&
        cues.includes('你的第 2 张') &&
        cues.includes('小满的第 3 张') &&
        document.querySelectorAll('.flight-route').length === 2
      );
    },
    null,
    '房主看到盲换双向牌位',
    8_000,
  );
  const guestBlindFlight = wait(
    guest,
    () => {
      const labels = [...document.querySelectorAll('.flight-label')].map((label) => label.textContent);
      const cues = [...document.querySelectorAll('.flight-cue-label')].map((label) => label.textContent);
      return (
        labels.includes('阿澈的第 2 张 → 你的第 3 张') &&
        labels.includes('你的第 3 张 → 阿澈的第 2 张') &&
        cues.includes('阿澈的第 2 张') &&
        cues.includes('你的第 3 张') &&
        document.querySelectorAll('.flight-route').length === 2
      );
    },
    null,
    '访客看到自己被换走的第 3 张和对手第 2 张',
    8_000,
  );
  await hostBlindFlight;
  const blindTimings = await host.evaluate(() =>
    [...document.querySelectorAll('.flight-card')].map((ghost) => {
      const animation = ghost.getAnimations()[0];
      const timing = animation?.effect.getTiming();
      return { duration: timing?.duration ?? 0, delay: timing?.delay ?? 0 };
    }),
  );
  assert.ok(blindTimings.length === 2 && blindTimings.every((timing) => timing.duration >= 1000));
  assert.ok(blindTimings.some((timing) => timing.delay >= 400));
  await guestBlindFlight;
  await wait(
    host,
    () => {
      const engine = window.__CABO_DEBUG__.state.engine;
      return (
        engine.players[0].hand[1]?.value === 5 &&
        engine.players[1].hand[2]?.value === 10
      );
    },
    null,
    '盲换把房主第 2 张和访客第 3 张互换',
  );
  console.log('✓ 盲换放慢并高亮双方牌位：交换你的第 2 张与小满的第 3 张，对方视角同样明确');

  assert.deepEqual(problems, [], `浏览器控制台出现错误：\n${problems.join('\n')}`);
  console.log('E2E 全部通过。');
} catch (error) {
  failed = true;
  console.error('E2E 失败：', error);
} finally {
  await browser.close();
}

if (failed) process.exitCode = 1;
