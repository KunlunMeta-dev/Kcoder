import { join } from 'node:path';

const storageReasons = 'network_storage|reparse_point|owner_mismatch|unsafe_file|identity_unavailable|validation_failed|powershell_unavailable|execution_failed|output_limit|timeout|invalid_identity|store_busy';
const validStorageReason = new RegExp(`^(?:${storageReasons})$`);
const loginIoReasons = new Set(['space_exhausted', 'access_denied', 'read_only', 'resource_limit', 'io_unavailable']);

export function storageStartupFailureMessage(error, locale) {
  const chinese = String(locale).toLowerCase().startsWith('zh');
  if (error?.code === 'STORAGE_FIRST_LAUNCH_UNCONFIRMED' || error?.code === 'STORAGE_INSTALL_DIALOG_INVALID') {
    const reason = error.childStartupCode ?? error.childProcessError;
    const explain = (zh, en) => chinese ? zh : en;
    let detail;
    switch (reason) {
      case 'WINDOWS_ACCOUNT_IDENTITY_UNAVAILABLE':
        detail = error.childStartupReason === 'timeout'
          ? explain('读取 Windows 账户信息超时。', 'Reading the Windows account information timed out.')
          : explain('无法确认当前 Windows 账户，请检查系统 PowerShell 是否可用。', 'Studio could not identify the Windows account. Check that Windows PowerShell is available.');
        break;
      case 'STORAGE_BROWSER_PROFILE_PATH_TOO_LONG':
        detail = explain('数据目录路径过长，请改用较短的本地路径。', 'The data folder path is too long. Choose a shorter local path.');
        break;
      case 'STORAGE_MIGRATION_BUSY':
      case 'STORAGE_INITIAL_SELECTION_HAS_OPERATION':
        detail = explain('请等待其他存储操作完成后再打开 Studio。', 'Wait for the other storage operation to finish before reopening Studio.');
        break;
      case 'STORAGE_ROOTS_OVERLAP':
      case 'STORAGE_SOURCE_TARGET_OVERLAP':
        detail = explain('所选目录重叠，请选择互不包含的独立目录。', 'Choose separate folders that do not overlap.');
        break;
      case 'STORAGE_INITIAL_SELECTION_HAS_DATA':
      case 'STORAGE_TARGET_NOT_EMPTY':
        detail = explain('所选目录已有数据，请检查原存储位置。', 'The selected folder contains data. Check the original storage location.');
        break;
      case 'STORAGE_INSUFFICIENT_SPACE':
      case 'ENOSPC':
        detail = explain('磁盘空间不足，请检查数据盘和系统临时目录的可用空间。', 'Check free space on the data drive and the system temporary drive.');
        break;
      case 'STORAGE_PATH_INVALID':
      case 'STORAGE_TARGET_NOT_DIRECTORY':
      case 'WINDOWS_PROFILE_PATH_INVALID':
      case 'NATIVE_STORAGE_UNAVAILABLE':
      case 'NATIVE_STORAGE_PERMISSION_DENIED':
      case 'EPERM':
      case 'EACCES':
        detail = explain('请确认所选路径是当前账户可读写的本地目录。', 'Check that the selected local folders are readable and writable by your account.');
        break;
      default:
        detail = explain('目录选择窗口未返回有效的完成结果。', 'The folder selection window did not return a confirmed result.');
    }
    const exit = Number.isInteger(error.childExitCode)
      ? explain('，退出码 ', ', exit code ') + error.childExitCode : '';
    return explain('无法确认首次启动的存储目录。', 'Studio could not confirm the first-launch storage folders.') +
      '\n' + detail + '\n' + explain('请保留现有数据，重新打开 Studio。若仍失败，请将此提示发给支持人员。',
        'Keep your existing data and reopen Studio. If the problem persists, share this message with support.') +
      '\n\n' + error.code + exit;
  }
  if (['NATIVE_STORAGE_UNAVAILABLE', 'NATIVE_STORAGE_PERMISSION_DENIED', 'STORAGE_PATH_INVALID',
    'STORAGE_TARGET_NOT_DIRECTORY'].includes(error?.code)) {
    return chinese
      ? '无法安全打开存储目录。请检查 KCODER_HOME 等目录设置，使用不含符号链接的实际绝对路径，确认当前账户可以读写后再启动。'
      : 'Studio could not safely open its storage folder. Check KCODER_HOME and other storage settings. Use an absolute path without symbolic links and verify that your account can read and write there before restarting.';
  }
  if (error?.code !== 'STORAGE_MIGRATION_BUSY') return null;
  return chinese
    ? '配置与数据操作正在进行。请等待当前操作完成后再打开 KCoder Studio，不要重复发起迁移。'
    : 'A configuration and data operation is in progress. Wait for it to finish before reopening KCoder Studio. Do not start another migration.';
}

/** Electron emits ready after the main module settles. Returning the ready
 * promise to top-level await would leave startup waiting for itself. */
export function stopAfterStorageFailure({ app, dialog, error, smoke = !!process.env.KCODER_STUDIO_DESKTOP_SMOKE_MS }) {
  if (error?.code === 'STORAGE_FIRST_LAUNCH_CANCELLED') { app.exit(0); return; }
  console.error('DESKTOP_STORAGE_STARTUP_FAILED', error);
  void app.whenReady().then(() => {
    const message = storageStartupFailureMessage(error, app.getLocale())
      ?? (error instanceof Error ? error.message : String(error));
    if (smoke) console.error(message);
    else dialog.showErrorBox('KCoder Studio', message);
  }).catch(() => console.error('DESKTOP_STORAGE_PROMPT_FAILED')).finally(() => app.exit(1));
}

export function gatewayLoginStorageError(reason, dataDirectory) {
  if (typeof reason !== 'string' || (!validStorageReason.test(reason) && !loginIoReasons.has(reason))) return null;
  return Object.assign(new Error(`KCoder Studio sign-in data is unavailable (${reason})`), {
    code: loginIoReasons.has(reason) ? 'DESKTOP_LOGIN_STORAGE_IO' : 'MOBILE_DEVICE_STORAGE_UNAVAILABLE',
    reason, storageDataDirectory: dataDirectory,
  });
}
const storageFailure = new RegExp(
  `^(?:Error: )?(?:(?:Private )?Windows mobile device storage unavailable \\((${storageReasons})\\)(?=\\.|\\r?$)|KCODER_MOBILE_STORAGE_ERROR:(${storageReasons})\\r?$)`,
  'm',
);
const invalidLedgerContents = /^Error: Invalid mobile authorization store\r?$/m;
const channelReasons = new Set([
  'CHANNEL_STORAGE_VERSION_UNSUPPORTED', 'CHANNEL_STORAGE_INITIALIZATION_UNCONFIRMED',
  'CHANNEL_STORAGE_METADATA_INVALID', 'CHANNEL_STORAGE_INTEGRITY_FAILED',
  'CHANNEL_STORAGE_BACKUP_INVALID', 'CHANNEL_STORAGE_BACKUP_TOO_LARGE',
  'CHANNEL_STORAGE_FILE_INVALID', 'CHANNEL_STORAGE_FILE_CHANGED',
  'CHANNEL_STORAGE_DIRECTORY_INVALID', 'CHANNEL_STORAGE_DIRECTORY_CHANGED',
  'CHANNEL_STORAGE_UPGRADE_SIDECAR_PRESENT', 'CHANNEL_STORAGE_UPGRADE_VERIFICATION_FAILED',
  'CHANNEL_STORAGE_UPGRADE_ROLLBACK_UNCONFIRMED', 'CHANNEL_STORAGE_UPGRADE_FAILED',
]);

/** Recognize only the bounded storage diagnostic, never expose its raw stderr. */
export function gatewayStartupExitError({ code, signal, stderr, dataDirectory }) {
  const channel = /^(?:Error|AggregateError): (CHANNEL_STORAGE_[A-Z_]{1,64})\r?$/m.exec(stderr)?.[1];
  if (channelReasons.has(channel)) {
    return Object.assign(new Error(channel), { code: 'CHANNEL_STORAGE_UNAVAILABLE',
      reason: channel, storageDataDirectory: dataDirectory });
  }
  const match = storageFailure.exec(stderr);
  if (match) {
    const reason = match[1] || match[2];
    return gatewayLoginStorageError(reason, dataDirectory);
  }
  if (invalidLedgerContents.test(stderr)) {
    return Object.assign(gatewayLoginStorageError('validation_failed', dataDirectory), { ledgerContentsInvalid: true });
  }
  return new Error(`KCoder Studio gateway exited before startup (code=${String(code)}, signal=${String(signal)}): ${stderr}`);
}

/** A native recovery prompt has no Gateway, credentials, renderer or RPC access. */
export async function showGatewayStorageRecovery({ error, dialog, shell, locale, dataDirectory }) {
  if (error?.code === 'CHANNEL_STORAGE_UNAVAILABLE' && channelReasons.has(error.reason)) {
    const chinese = String(locale).toLowerCase().startsWith('zh');
    const root = join(error.storageDataDirectory || dataDirectory, 'channels');
    const file = join(root, 'channels.sqlite3');
    const unsupported = error.reason === 'CHANNEL_STORAGE_VERSION_UNSUPPORTED';
    const recovery = unsupported
      ? (chinese ? '请使用支持此数据库版本的 KCoder Studio 打开。若刚切换版本，请联系管理员核对安装版本。'
        : 'Open the database with a compatible KCoder Studio version. If you switched versions, ask your administrator to verify the installation.')
      : (chinese ? '请先退出使用该目录的其他 KCoder 进程，再重新打开。若仍失败，请联系管理员核对原件和备份。'
        : 'Close other KCoder processes using this folder and reopen Studio. If the issue persists, ask your administrator to check the originals and backups.');
    const result = await dialog.showMessageBox({ type: 'error', title: 'KCoder Studio',
      message: chinese ? (unsupported ? '当前版本不支持此连接器数据库' : '无法安全准备连接器数据库')
        : (unsupported ? 'Unsupported channel database version' : 'The channel database could not be prepared safely'),
      detail: chinese ? `${recovery}请保留数据库、配套文件和备份，不要删除或改写。\n\n文件：${file}\n原因：${error.reason}`
        : `${recovery} Keep the database, companion files and backups intact.\n\nFile: ${file}\nReason: ${error.reason}`,
      buttons: chinese ? ['打开数据目录', '退出'] : ['Open data folder', 'Quit'],
      defaultId: 1, cancelId: 1, noLink: true });
    if (result.response === 0) await shell.openPath(root);
    return true;
  }
  if (error?.code === 'DESKTOP_LOGIN_STORAGE_IO' && loginIoReasons.has(error.reason)) {
    const chinese = String(locale).toLowerCase().startsWith('zh');
    const space = error.reason === 'space_exhausted';
    await dialog.showMessageBox({ type: 'error', noLink: true,
      title: chinese ? 'KCoder Studio 无法保存登录状态' : 'KCoder Studio cannot save sign-in data',
      message: space ? (chinese ? '存储空间不足' : 'Storage space is exhausted')
        : (chinese ? '登录数据暂时无法读写' : 'Sign-in data is unavailable'),
      detail: chinese ? 'KCoder 没有主动删除现有数据。请恢复存储后重新启动。'
        : 'KCoder did not intentionally delete existing data. Restore storage access and restart.',
      buttons: [chinese ? '退出' : 'Quit'], defaultId: 0, cancelId: 0 });
    return true;
  }
  if (error?.code !== 'MOBILE_DEVICE_STORAGE_UNAVAILABLE') return false;
  dataDirectory = error.storageDataDirectory || dataDirectory;
  const chinese = String(locale).toLowerCase().startsWith('zh');
  const directory = join(dataDirectory, 'mobile-device-auth');
  const reason = validStorageReason.test(error.reason) ? error.reason : 'validation_failed';
  const busy = reason === 'store_busy';
  let message = chinese ? '登录数据未通过安全检查' : 'Sign-in data did not pass its safety checks';
  let recovery = chinese ? '请检查原登录数据是否可用，并根据下方原因排查。需要恢复时使用可信备份。'
    : 'Check that the original sign-in data is available and investigate the reason below. Use a trusted backup if recovery is needed.';
  if (reason === 'owner_mismatch') {
    recovery = chinese ? '登录数据的所有者与运行账户不符。请使用原 Gateway 账户启动，或请管理员核对该目录和文件的所有者。'
      : 'The sign-in data owner does not match the Gateway account. Use the original account or ask the administrator to review ownership of this directory and its files.';
  } else if (reason === 'unsafe_file') {
    recovery = chinese ? '请核对下方目录是否有额外文件或子目录。其中的 .key、devices.json 和合法的 devices.json.<UUIDv4>.tmp 应是硬链接计数为 1 的普通文件。若有 kcoder-gateway-ledger.lock，它也须是 0 字节的单链接普通文件。需要恢复时使用可信备份。'
      : 'Check the directory below for extra files or subdirectories. The .key, devices.json and valid devices.json.<UUIDv4>.tmp entries must be regular files with a link count of one. If present, kcoder-gateway-ledger.lock must also be an empty, single-link regular file. Use a trusted backup if recovery is needed.';
  } else if (reason === 'validation_failed' && error.ledgerContentsInvalid === true) {
    message = chinese ? '登录数据内容未通过校验' : 'The sign-in data contents did not pass validation';
    recovery = chinese ? '请保留现有文件并核对 devices.json 的内容和格式。需要从可信备份恢复时，先核对其中的设备授权和撤销记录。'
      : 'Keep the existing files and review the contents and format of devices.json. Check the device authorizations and revocation records before restoring a trusted backup.';
  }
  const result = await dialog.showMessageBox({
    type: 'error',
    title: chinese ? 'KCoder Studio 登录数据需要恢复' : 'KCoder Studio sign-in data needs attention',
    message: busy ? (chinese ? '登录数据锁暂不可用' : 'The sign-in data lock is unavailable') : message,
    detail: busy
      ? (chinese ? `未修改登录数据。请等待其他 KCoder 进程完成保存后重新启动；持续失败时检查本机端口占用。\n\n目录：${directory}\n原因：store_busy`
        : `Sign-in data was not changed. Wait for other KCoder processes to finish saving, then restart. If this persists, check local port conflicts.\n\nDirectory: ${directory}\nReason: store_busy`)
      : chinese
      ? `KCoder 已停止启动，现有登录数据未被修改。${recovery}处理后重新启动。\n\n目录：${directory}\n原因：${reason}\n\n不要删除目录中的密钥和设备记录，否则已有登录和配对可能失效。`
      : `KCoder stopped startup without changing existing sign-in data. ${recovery} Restart after addressing the issue.\n\nDirectory: ${directory}\nReason: ${reason}\n\nKeep the keys and device records; deleting them may invalidate existing sign-ins and pairings.`,
    buttons: chinese ? ['打开数据目录', '退出'] : ['Open data folder', 'Quit'],
    defaultId: 1, cancelId: 1, noLink: true,
  });
  if (result.response === 0) await shell.openPath(dataDirectory);
  return true;
}
