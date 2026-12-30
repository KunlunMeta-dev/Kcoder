import { isTrustedGatewayUrl } from './security-policy.mjs';

// Bound the source before the composer resizes it. Composer and Native still validate
// and decode attachments through the standard file path.
const MAX_BYTES = 50 * 1024 * 1024;
const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

export function registerWindowsImagePaste({ ipcMain, clipboard, getWindow, getGatewayOrigin }) {
  const channel = 'kcoder:paste:windows-png';
  let closed = false;
  ipcMain.handle(channel, (event, ...args) => {
    if (args.length || closed) return null;
    const sender = event.sender;
    const frame = event.senderFrame;
    const owner = getWindow(sender);
    const origin = getGatewayOrigin();
    const allowed = () => !closed && owner && !owner.isDestroyed() && getWindow(sender) === owner &&
      owner.webContents === sender && !sender.isDestroyed() && owner.isFocused() && sender.isFocused() &&
      frame && frame === sender.mainFrame && getGatewayOrigin() === origin &&
      isTrustedGatewayUrl(frame.url, origin) && isTrustedGatewayUrl(sender.getURL(), origin);
    try {
      if (!allowed()) return null;
      // Only the registered Windows PNG format. Never accept a format or
      // path from the renderer, and do not inspect clipboard history.
      const bytes = clipboard.readBuffer('PNG');
      if (!Buffer.isBuffer(bytes) || bytes.length < 33 ||
          !bytes.subarray(0, pngHeader.length).equals(pngHeader)) return null;
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      if (!width || !height) return null;
      if (bytes.length > MAX_BYTES || width > 65535 || height > 65535 || width * height > 64 * 1024 * 1024) {
        return allowed() ? { tooLarge: true, bytes: bytes.length, width, height } : null;
      }
      return allowed() ? bytes : null;
    } catch {
      return null;
    }
  });
  return () => {
    closed = true;
    ipcMain.removeHandler(channel);
  };
}
