import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRoomContext,
  decryptMessage,
  encryptMessage,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
} from '../docs/src/crypto.js';

test('room codes are six unambiguous characters and normalize predictably', () => {
  for (let i = 0; i < 20; i += 1) {
    const code = generateRoomCode();
    assert.equal(code.length, 6);
    assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(isValidRoomCode(code), true);
  }
  assert.equal(normalizeRoomCode(' ab-c234 '), 'ABC234');
  assert.equal(isValidRoomCode('O0I1OO'), false);
  assert.equal(isValidRoomCode('ABC23'), false);
});

test('encrypted envelopes decrypt only with the same room key', async () => {
  const a = await createRoomContext('ABC234');
  const b = await createRoomContext('ABC234');
  const c = await createRoomContext('ABC235');
  const envelope = await encryptMessage(a.key, { kind: 'test', hidden: [1, 7, 13] });
  assert.equal(JSON.stringify(envelope).includes('hidden'), false);
  const decoded = await decryptMessage(b.key, envelope);
  assert.deepEqual(decoded, { kind: 'test', hidden: [1, 7, 13] });
  assert.equal(await decryptMessage(c.key, envelope), null);
  assert.equal(await decryptMessage(a.key, { v: 1, iv: 'bad', data: 'bad' }), null);
  assert.equal(a.topic, b.topic);
  assert.notEqual(a.topic, c.topic);
});
