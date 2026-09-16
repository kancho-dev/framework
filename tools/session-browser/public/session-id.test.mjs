import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { bindCopySessionId, copyableSessionId, copySessionId, sessionIdControl } from './session-id.js';

test('copyableSessionId returns only the trimmed native session id', () => {
  assert.equal(copyableSessionId({ id: '  session-123  ', path: '/sessions/session-123.jsonl' }), 'session-123');
  assert.equal(copyableSessionId({ id: 123 }), '');
  assert.equal(copyableSessionId(null), '');
});

test('sessionIdControl makes Copy ID available only for a non-empty string ID', () => {
  assert.deepEqual(sessionIdControl({ id: ' session-123 ' }), { id: 'session-123', hidden: false, title: 'Copy session ID: session-123' });
  assert.deepEqual(sessionIdControl({ id: '  ' }), { id: '', hidden: true, title: '' });
  assert.deepEqual(sessionIdControl({ id: 123 }), { id: '', hidden: true, title: '' });
});

test('copySessionId sends only the trimmed native ID to the clipboard path', async () => {
  const copied = [];
  assert.equal(await copySessionId({ id: ' session-123 ', path: '/sessions/session-123.jsonl' }, async (value) => copied.push(value)), true);
  assert.equal(await copySessionId({ id: '' }, async (value) => copied.push(value)), false);
  assert.deepEqual(copied, ['session-123']);
});

test('bindCopySessionId wires the current detail to the clipboard path', async () => {
  let click;
  const copied = [];
  bindCopySessionId({
    button: { addEventListener: (type, handler) => { assert.equal(type, 'click'); click = handler; } },
    getDetail: () => ({ id: ' current-id ' }),
    copy: async (value) => copied.push(value),
  });
  await click();
  assert.deepEqual(copied, ['current-id']);
});

test('reader exposes compact accessible actions in the intended order', async () => {
  const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  assert.match(html, /<div class="reader-heading">[\s\S]*>☆ Bookmark<[\s\S]*title="Copy only this session ID">Copy ID<[\s\S]*>Copy restore cmd</);
});
