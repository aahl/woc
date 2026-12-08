import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signMediaId, verifyMediaId } from '../src/media-handle.js';

const TOKEN = 'test-token';

test('media handle round-trips and expires', () => {
  const id = signMediaId(TOKEN, {
    chat: '123@chatroom',
    local_id: 118,
    file_md5: 'a'.repeat(32),
    kind: 'image',
    create_time: 1796614862,
  });
  assert.ok(id, '应当签出句柄');
  const payload = verifyMediaId(TOKEN, id!);
  assert.ok(payload);
  assert.equal(payload!.chat, '123@chatroom');
  assert.equal(payload!.local_id, 118);
  assert.ok(!id!.includes('123@chatroom'), 'URL 里不能有明文会话名');
});

test('media handle rejects tampering, wrong key, expiry and junk', () => {
  const id = signMediaId(TOKEN, {
    chat: '123@chatroom',
    local_id: 1,
    file_md5: 'b'.repeat(32),
    kind: 'video',
    create_time: 1,
  })!;

  // 篡改一个字符
  const flipped = (id[0] === 'A' ? 'B' : 'A') + id.slice(1);
  assert.equal(verifyMediaId(TOKEN, flipped), null);

  // 错密钥
  assert.equal(verifyMediaId('other-token', id), null);

  // 过期
  const expired = signMediaId(TOKEN, {
    chat: 'x',
    local_id: 1,
    file_md5: 'c'.repeat(32),
    kind: 'image',
    create_time: 1,
  }, -1);
  assert.equal(verifyMediaId(TOKEN, expired!), null);

  // 垃圾输入
  assert.equal(verifyMediaId(TOKEN, 'not-a-handle'), null);
  assert.equal(verifyMediaId('', id), null);
});
