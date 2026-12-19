import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { registerGroupAttention } from './group-attention-controller.mjs';

test('delivers only a fixed background notice from its trusted main frame', () => {
  const origin = 'http://127.0.0.1:4567';
  const contents = { mainFrame: { url: `${origin}/` } };
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isFocused: () => true, isVisible: () => visible, isMinimized: () => false,
  });
  const handlers = new Map();
  const notices = [];
  let visible = true;
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; notices.push(this); }
    show() { this.shown = true; }
    close() { this.closed = true; this.emit('close'); }
  }
  const dispose = registerGroupAttention({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler),
      removeHandler: channel => handlers.delete(channel) },
    Notification, getWindow: sender => sender === contents ? window : undefined,
    getGatewayOrigin: () => origin,
  });
  const invoke = handlers.get('kcoder:group-attention');
  const event = { sender: contents, senderFrame: contents.mainFrame };
  assert.throws(() => invoke({ ...event, senderFrame: { url: contents.mainFrame.url } }, 'confirm', 'en'), /restricted/);
  assert.throws(() => invoke({ ...event, sender: {} }, 'confirm', 'en'), /restricted/);
  assert.throws(() => invoke(event, 'model supplied content', 'en'), /Invalid/);
  assert.equal(invoke(event, 'confirm', 'en'), false);
  assert.equal(notices.length, 0);
  visible = false;
  assert.equal(invoke(event, 'resolve', 'en'), true);
  assert.equal(invoke(event, 'resolve', 'en'), false);
  assert.deepEqual(notices.map(notice => notice.options), [{
    title: 'KCoder Studio',
    body: 'A group chat needs you to resolve a decision.',
  }]);
  assert.equal(notices[0].shown, true);
  window.emit('closed');
  assert.equal(notices[0].closed, true);
  dispose();
  assert.equal(handlers.size, 0);
});
