import { isAbsolute } from 'node:path';
import { isTrustedGatewayUrl } from './security-policy.mjs';

const CHANNEL = 'kcoder:directories:pick';

export function registerDirectoryDialog({ ipcMain, dialog, window, getGatewayOrigin,
  getServers, getHomeDirectory, workspaceTrust, channelScope = '' }) {
  const channel = channelScope ? `${CHANNEL}:${channelScope}` : CHANNEL;
  const contents = window.webContents;
  let pending = false;
  let disposed = false;
  const authorize = event => {
    if (disposed || window.isDestroyed() || event.sender !== contents ||
        event.senderFrame !== contents.mainFrame ||
        !isTrustedGatewayUrl(event.senderFrame?.url ?? '', getGatewayOrigin())) {
      throw new Error('Directory picker is restricted to the main application frame');
    }
  };
  const requireLocalTarget = async serverId => {
    const servers = await getServers();
    if (!Array.isArray(servers) || !servers.some(server => server.id === serverId && server.transport === 'local')) {
      throw new Error('Native directory selection requires a local target on this computer');
    }
  };
  ipcMain.handle(channel, async (event, params) => {
    authorize(event);
    if (!params || typeof params !== 'object' || Array.isArray(params) ||
        Object.keys(params).some(key => !['serverId', 'initialDirectory', 'multiple'].includes(key)) ||
        typeof params.serverId !== 'string' || !params.serverId.trim() || params.serverId.length > 512 || params.serverId.includes('\0') ||
        typeof params.multiple !== 'boolean' ||
        (params.initialDirectory != null && (typeof params.initialDirectory !== 'string' ||
          params.initialDirectory.length > 32767 || params.initialDirectory.includes('\0') || !isAbsolute(params.initialDirectory)))) {
      throw new Error('Invalid directory picker request');
    }
    if (pending) throw new Error('A directory picker is already open');
    pending = true;
    try {
      await requireLocalTarget(params.serverId);
      authorize(event);
      const result = await dialog.showOpenDialog(window, {
        defaultPath: params.initialDirectory || getHomeDirectory(),
        properties: params.multiple ? ['openDirectory', 'multiSelections'] : ['openDirectory'],
      });
      authorize(event);
      if (result.canceled) return [];
      // A target can be edited while an OS dialog is open; never return PC paths for SSH.
      await requireLocalTarget(params.serverId);
      authorize(event);
      if (!Array.isArray(result.filePaths) || result.filePaths.length > 64 || (!params.multiple && result.filePaths.length > 1) ||
          result.filePaths.some(path => typeof path !== 'string' || path.length > 32767 || path.includes('\0') || !isAbsolute(path))) {
        throw new Error('Native directory selection returned invalid paths');
      }
      return [...new Set(result.filePaths)];
    } finally {
      pending = false;
    }
  });
  const trustChannel = 'kcoder:directories:group-trust' + (channelScope ? ':' + channelScope : '');
  ipcMain.handle(trustChannel, async (event, params) => {
    authorize(event);
    if (!workspaceTrust) return 'unsupported';
    if (pending || typeof params?.serverId !== 'string' || typeof params.path !== 'string' ||
        params.path.length > 32767 || /[\u0000-\u001f\u007f]/u.test(params.path) || !isAbsolute(params.path))
      throw new Error('Invalid workspace trust request');
    pending = true;
    try {
      await requireLocalTarget(params.serverId);
      authorize(event);
      const request = { serverId: params.serverId, path: params.path };
      const inspection = await workspaceTrust('inspect', request);
      authorize(event);
      if (!inspection || inspection.status === 'unsupported' || inspection.status === 'never')
        return inspection?.status ?? 'unsupported';
      if (inspection.status === 'unknown') {
        const en = params.language?.startsWith('en');
        const result = await dialog.showMessageBox(window, {
          type: 'question', noLink: true, defaultId: 0, cancelId: 0,
          title: en ? 'Trust this workspace?' : '信任当前工作区？',
          message: en ? 'This workspace needs your trust before you can start a group.' : '当前目录尚未受信任，确认后可继续创建群聊。',
          detail: inspection.path + '\n\n' + (en ? 'Project settings and tools can take effect in this directory and its subdirectories.' : '此目录和子目录中的项目配置与工具将按受信任规则生效。'),
          buttons: en ? ['Cancel', 'Trust and continue'] : ['取消', '信任并继续'],
        });
        authorize(event);
        if (result.response !== 1) return 'cancelled';
      } else if (inspection.status !== 'trusted') return 'unsupported';
      await requireLocalTarget(params.serverId);
      authorize(event);
      return await workspaceTrust(inspection.status === 'trusted' ? 'refresh' : 'grant',
        { ...request, binding: inspection.binding });
    } finally {
      pending = false;
    }
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    ipcMain.removeHandler(channel);
    ipcMain.removeHandler(trustChannel);
  };
  window.once('closed', dispose);
  return dispose;
}
