import { isTrustedGatewayUrl } from './security-policy.mjs';

const channel = 'kcoder:group-attention';
const messages = Object.freeze({
  en: Object.freeze({
    confirm: 'A group chat is ready for you to confirm its decisions.',
    resolve: 'A group chat needs you to resolve a decision.',
    finalize: 'A group chat has a plan for you to review and finalize.',
  }),
  'zh-CN': Object.freeze({
    confirm: '有群聊正在等待你确认决策项。',
    resolve: '有群聊正在等待你的裁决。',
    finalize: '有群聊的方案正在等待你审阅和定稿。',
  }),
});

export function registerGroupAttention({ ipcMain, Notification, getWindow, getGatewayOrigin }) {
  const active = new Map();
  const known = new WeakSet();
  const lastShown = new WeakMap();
  const close = window => {
    const notification = active.get(window);
    active.delete(window);
    notification?.close();
  };
  ipcMain.handle(channel, (event, kind, language) => {
    const window = getWindow(event.sender);
    if (!window || window.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        !isTrustedGatewayUrl(event.senderFrame?.url ?? '', getGatewayOrigin())) {
      throw new Error('Group attention is restricted to its Studio main frame');
    }
    if (typeof language !== 'string' || !Object.hasOwn(messages, language) ||
        typeof kind !== 'string' || !Object.hasOwn(messages[language], kind)) {
      throw new Error('Invalid group attention notice');
    }
    const foreground = window.isVisible() && !window.isMinimized() && window.isFocused();
    if (foreground || !Notification.isSupported()) return false;
    const now = performance.now();
    if (now - (lastShown.get(window) ?? -Infinity) < 2000) return false;
    lastShown.set(window, now);
    close(window);
    if (!known.has(window)) {
      known.add(window);
      window.once('closed', () => close(window));
    }
    const notification = new Notification({ title: 'KCoder Studio', body: messages[language][kind] });
    active.set(window, notification);
    const forget = () => {
      if (active.get(window) === notification) active.delete(window);
    };
    notification.once('close', forget);
    notification.once('failed', forget);
    notification.show();
    return true;
  });
  return () => {
    ipcMain.removeHandler(channel);
    for (const window of active.keys()) close(window);
  };
}
