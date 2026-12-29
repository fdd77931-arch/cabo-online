/**
 * Real-browser test: one human adds one bot and lets the host controller run
 * the bot's turns and between-round readiness automatically.
 *
 * Requires the local docs/ server from README (localhost only for its debug handle).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const BASE_URL = process.env.CABO_URL || 'http://127.0.0.1:4173/';
const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
]
  .filter(Boolean)
  .find((candidate) => fs.existsSync(candidate));
if (!chrome) throw new Error('找不到 Chrome/Edge，请设置 CHROME_PATH。');
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(BASE_URL)) {
  throw new Error('E2E 仅用于本地预览地址（localhost / 127.0.0.1）。');
}

const browser = await chromium.launch({
  executablePath: chrome,
  headless: process.env.HEADED !== '1',
  args: ['--no-proxy-server'],
});
let failed = false;
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  if (process.env.CABO_RELAY_URL) {
    await context.addInitScript((url) => {
      globalThis.__CABO_RELAY_URL__ = url;
    }, process.env.CABO_RELAY_URL);
  }
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  const wait = (fn, arg, label, timeout = 30_000) =>
    page.waitForFunction(fn, arg, { timeout }).catch((error) => {
      throw new Error(`${label}: ${error.message.split('\n')[0]}`);
    });
  const state = (fn, arg) => page.evaluate(fn, arg);

  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.locator('#nameInput').fill('阿澈');
  await page.locator('#entrySubmit').click();
  await page.waitForSelector('.lobby-main', { timeout: 35_000 });
  await wait(
    () => !document.querySelector('#connectionLayer') || document.querySelector('#connectionLayer').hidden,
    null,
    '房主连接中继',
    35_000,
  );
  assert.match(await page.locator('.lobby-title').innerText(), /机器人/);

  await page.locator('[data-action="add-bot"]').click();
  await wait(() => document.querySelectorAll('.seat:not(.is-empty)').length === 2, null, '机器人入座');
  const seats = await page.locator('.seat:not(.is-empty) .seat-name').allInnerTexts();
  assert.match(seats[1], /小算盘/);
  assert.match(seats[1], /机器人/);
  const start = page.locator('[data-action="start-game"]');
  assert.equal(await start.isDisabled(), false);
  assert.match(await start.innerText(), /1 人 \+ 1 机/);
  console.log('✓ 大厅：点一次「添加机器人」，1 位真人也能开始');

  await start.click();
  await page.waitForSelector('.peek-card', { timeout: 20_000 });
  assert.match(await page.locator('.peek-player.is-done').innerText(), /小算盘/);
  await page.locator('[data-action="peek-ready"]').click();
  await wait(() => !document.querySelector('.peek-card'), null, '看牌结束');

  await state(() => {
    const { engine, controller } = window.__CABO_DEBUG__.state;
    engine.players[0].hand = [8, 9, 10, 11].map((value, i) => ({ id: `h${i}`, value }));
    engine.players[0].known = [true, true, true, true];
    engine.players[1].hand = [0, 1, 2, 3].map((value, i) => ({ id: `b${i}`, value }));
    engine.players[1].known = [true, true, true, true];
    engine.deck.push({ id: 'host-low', value: 2 });
    controller.broadcast();
  });
  await page.waitForTimeout(200);
  await page.locator('[data-action="draw"]').click();
  await page.waitForSelector('.pending-summary');
  await page.locator('[data-action="discard-pending"]').click();
  await wait(
    () => window.__CABO_DEBUG__.state.engine.currentPlayer?.isAi,
    null,
    '轮到机器人',
  );
  await page.waitForSelector('.opponent.is-bot.is-turn', { timeout: 10_000 });
  await wait(
    () => {
      const engine = window.__CABO_DEBUG__.state.engine;
      return Boolean(engine.caboCallerId) && engine.currentPlayer?.isHost;
    },
    null,
    '机器人叫 CABO 并把最后一回合交回真人',
    25_000,
  );
  console.log('✓ 机器人自动思考、用低手牌叫 CABO，并把最后一回合交回真人');
  await page.locator('[data-action="toggle-log"]').click();
  await page.waitForSelector('.log-drawer');
  assert.match(await page.locator('.log-drawer').innerText(), /小算盘 叫了 CABO/);
  await page.locator('.log-drawer [data-action="close-log"]').first().click();
  console.log('✓ 牌桌动态能查看机器人的行动记录');

  await page.locator('[data-action="draw"]').click();
  await page.waitForSelector('.pending-summary');
  await page.locator('[data-action="discard-pending"]').click();
  await page.waitForSelector('#roundDialog[open]', { timeout: 30_000 });
  await wait(
    () => {
      const engine = window.__CABO_DEBUG__.state.engine;
      return engine.phase === 'scoring' && engine.readyForNext.has(engine.players[1].id);
    },
    null,
    '机器人自动准备下一局',
  );
  assert.match(await page.locator('#roundDialogBody').innerText(), /机器人/);
  console.log('✓ 摊牌：机器人自动标记「已准备」，结算表标出机器人');

  await page.locator('[data-action="round-next"]').click();
  await page.waitForSelector('.peek-card', { timeout: 20_000 });
  assert.match(await page.locator('.round-pill').innerText(), /第 2 局/);
  await page.locator('[data-action="peek-ready"]').click();
  await wait(() => !document.querySelector('.peek-card'), null, '第二局看牌结束');
  await wait(
    () => window.__CABO_DEBUG__.state.engine.currentPlayer?.isAi,
    null,
    '第二局机器人先手',
  );
  await wait(
    () => window.__CABO_DEBUG__.state.engine.currentPlayer?.isHost,
    null,
    '第二局机器人自动完成回合',
    30_000,
  );
  console.log('✓ 下一局先手轮换给机器人后，机器人自动完成整个回合');

  assert.deepEqual(problems, [], `浏览器控制台出现错误：\n${problems.join('\n')}`);
  console.log('机器人 E2E 全部通过。');
} catch (error) {
  failed = true;
  console.error('机器人 E2E 失败：', error);
} finally {
  await browser.close();
}
if (failed) process.exitCode = 1;
