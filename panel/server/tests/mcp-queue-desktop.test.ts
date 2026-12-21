import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { queueDialogCancelPoint, queueEditorEmpty } from '../src/mcp-queue-desktop.js';
import type { OcrLine } from '../src/open-chat.js';

const cancel: OcrLine = { text: '取消', score: .99, box: [86, 115, 112, 135] };

test('dialog cleanup only targets one high-confidence, fully visible Cancel action', () => {
  const confirm: OcrLine = { text: '退出', score: .99, box: [184, 115, 210, 135] };
  assert.deepEqual(queueDialogCancelPoint([confirm, cancel], 282, 170), { x: 99, y: 125 });
  assert.equal(queueDialogCancelPoint([confirm], 282, 170), null);
  assert.equal(queueDialogCancelPoint([cancel, { ...cancel, text: 'Cancel' }], 282, 170), null);
  assert.equal(queueDialogCancelPoint([{ ...cancel, score: .94 }], 282, 170), null);
  assert.equal(queueDialogCancelPoint([{ ...cancel, box: [86, 20, 112, 40] }], 282, 170), null);
  assert.equal(queueDialogCancelPoint([{ ...cancel, box: [86, 155, 112, 171] }], 282, 170), null);
});

test('compositor border and caret do not look like an unsent draft', () => {
  const width = 788, height = 82;
  const editorGray = Buffer.alloc(width * height, 250);
  const fp = { editorGray, editorRegion: { x: 512, y: 742, width, height } };
  editorGray.fill(222, width + 15, 3 * width);
  for (let y = 3; y < height; y++) editorGray[y * width + (y < 7 ? 14 - y : 8)] = 220;
  for (let y = 12; y <= 33; y++) editorGray.fill(40, y * width + 20, y * width + 22);
  assert.equal(queueEditorEmpty(fp), true);
  editorGray[30 * width + 29] = 30; // A small punctuation mark is still a draft.
  assert.equal(queueEditorEmpty(fp), false);
});
