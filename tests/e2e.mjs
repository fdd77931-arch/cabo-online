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

let failed = false;
try {
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const guestContext = await browser.newContext({ viewport: { width: 1366, height: 768 } });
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
  assert.equal(await host.locator('.slot-memory.is-private').count(), 2);
  assert.match(await host.locator('.slot-memory.is-private').first().innerText(), /仅你可见/);
  console.log('✓ 开局显示 60 秒倒计时，记住的外侧两张牌标有「仅你可见」');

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
  await guest.waitForSelector('.flight-card', { timeout: 3_000 });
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
  await host.waitForSelector('.flight-card', { timeout: 3_000 });
  await wait(
    host,
    () => window.__CABO_DEBUG__.state.engine.players[0].hand[0]?.value === 2,
    null,
    '房主引擎确认单张换牌成功',
  );
  console.log('✓ 单张换牌：直接点手牌选中，再按上下文按钮换掉，并有飞行动画');

  assert.deepEqual(problems, [], `浏览器控制台出现错误：\n${problems.join('\n')}`);
  console.log('E2E 全部通过。');
} catch (error) {
  failed = true;
  console.error('E2E 失败：', error);
} finally {
  await browser.close();
}

if (failed) process.exitCode = 1;
