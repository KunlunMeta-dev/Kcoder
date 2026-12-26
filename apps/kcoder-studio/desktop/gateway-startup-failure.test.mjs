import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { gatewayStartupExitError, showGatewayStorageRecovery, storageStartupFailureMessage,
  stopAfterStorageFailure } from './gateway-startup-failure.mjs';

test('incompatible channel stores report only the selected database and a bounded reason', async () => {
  const dataDirectory = join('fixture', 'gateway');
  for (const reason of ['VERSION_UNSUPPORTED', 'UPGRADE_SIDECAR_PRESENT', 'BACKUP_INVALID']) {
    const diagnostic = `Error: CHANNEL_STORAGE_${reason}`;
    const error = gatewayStartupExitError({ code: 1, stderr: `private details\r\n${diagnostic}\r\n    at private stack`, dataDirectory });
    assert.equal(error.code, 'CHANNEL_STORAGE_UNAVAILABLE');
    assert.doesNotMatch(error.message, /private/);
    for (const locale of ['zh-CN', 'en-US']) {
      let opened;
      const dialog = { showMessageBox: async options => {
        assert.ok(options.detail.includes(join(dataDirectory, 'channels', 'channels.sqlite3')));
        assert.ok(options.detail.includes(`CHANNEL_STORAGE_${reason}`));
        assert.match(options.message, locale === 'zh-CN' ? /连接器/ : /channel/i);
        assert.doesNotMatch(options.detail, /private|devices\.json/);
        return { response: 0 };
      } };
      assert.equal(await showGatewayStorageRecovery({ error, locale, dialog,
        shell: { openPath: async path => { opened = path; } } }), true);
      assert.equal(opened, join(dataDirectory, 'channels'));
    }
  }
  for (const stderr of ['Error: CHANNEL_STORAGE_UNKNOWN_DETAIL', 'prefix Error: CHANNEL_STORAGE_VERSION_UNSUPPORTED',
    'Error: CHANNEL_STORAGE_VERSION_UNSUPPORTED extra']) {
    assert.equal(gatewayStartupExitError({ code: 1, stderr, dataDirectory }).code, undefined);
  }
});

test('migration contention explains waiting in both locales without suggesting a new operation', () => {
  const busy = { code: 'STORAGE_MIGRATION_BUSY', message: 'private diagnostic' };
  const zh = storageStartupFailureMessage(busy, 'zh-CN');
  const en = storageStartupFailureMessage(busy, 'en-US');
  assert.match(zh, /等待当前操作完成/);
  assert.match(zh, /不要重复发起迁移/);
  assert.match(en, /Wait for it to finish/);
  assert.match(en, /Do not start another migration/);
  assert.doesNotMatch(zh + en, /private diagnostic|STORAGE_HELPER_FAILED/);
  assert.equal(storageStartupFailureMessage(new Error('unrelated'), 'zh-CN'), null);
});

test('a rejected storage root explains how to use a real directory without exposing the raw error', () => {
  for (const code of ['NATIVE_STORAGE_UNAVAILABLE', 'STORAGE_PATH_INVALID']) {
    const error = { code, message: 'private diagnostic' };
    const zh = storageStartupFailureMessage(error, 'zh-CN');
    const en = storageStartupFailureMessage(error, 'en-US');
    assert.match(zh, /KCODER_HOME.*符号链接/);
    assert.match(en, /KCODER_HOME.*symbolic links/i);
    assert.doesNotMatch(zh + en, /private diagnostic/);
  }
});

test('the storage failure path releases module initialization before Electron ready, then prompts and exits', async t => {
  const ready = Promise.withResolvers();
  const events = [];
  const app = { whenReady: () => ready.promise, getLocale: () => 'zh-CN', exit: code => events.push(code) };
  const dialog = { showErrorBox: (_title, message) => events.push(message) };
  t.mock.method(console, 'error', () => {});
  const error = { code: 'NATIVE_STORAGE_UNAVAILABLE', message: 'private diagnostic' };
  assert.equal(stopAfterStorageFailure({ app, dialog, error, smoke: false }), undefined);
  assert.deepEqual(events, []);
  ready.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 2);
  assert.match(events[0], /KCODER_HOME/);
  assert.doesNotMatch(events[0], /private diagnostic/);
  assert.equal(events[1], 1);
});

test('cancelling first launch exits quietly and storage failure still exits if the dialog is unavailable', async t => {
  const events = [];
  const app = { whenReady: () => Promise.resolve(), getLocale: () => 'en', exit: code => events.push(code) };
  const dialog = { showErrorBox() { events.push('prompt'); throw new Error('unavailable'); } };
  t.mock.method(console, 'error', () => {});
  stopAfterStorageFailure({ app, dialog, error: { code: 'STORAGE_FIRST_LAUNCH_CANCELLED' }, smoke: false });
  assert.deepEqual(events, [0]);
  stopAfterStorageFailure({ app, dialog, error: { code: 'STORAGE_MIGRATION_BUSY' }, smoke: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [0, 'prompt', 1]);
  stopAfterStorageFailure({ app, dialog, error: { code: 'NATIVE_STORAGE_UNAVAILABLE' }, smoke: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [0, 'prompt', 1, 1]);
});

test('storage startup failures preserve a bounded reason without leaking stderr', () => {
  const error = gatewayStartupExitError({ code: 1, signal: null,
    stderr: "sensitive-value\nError: Private Windows mobile device storage unavailable (reparse_point)\nraw stack" });
  assert.equal(error.code, 'MOBILE_DEVICE_STORAGE_UNAVAILABLE');
  assert.equal(error.reason, 'reparse_point');
  assert.doesNotMatch(error.message, /sensitive-value|raw stack/);
});

test('current Windows worker diagnostics select the unsafe-file recovery dialog', async () => {
  const dataDirectory = join('fixture', 'gateway');
  const error = gatewayStartupExitError({ code: 1, signal: null, dataDirectory,
    stderr: 'private gateway log\r\nError: Windows mobile device storage unavailable (unsafe_file). Check that the original local device store is available and contains ordinary files.\r\nraw stack' });
  assert.equal(error.code, 'MOBILE_DEVICE_STORAGE_UNAVAILABLE');
  assert.equal(error.reason, 'unsafe_file');
  assert.doesNotMatch(error.message, /private gateway log|raw stack/);
  for (const [locale, diagnostic] of [['zh-CN', /额外文件或子目录.*硬链接计数为 1/],
    ['en-US', /extra files or subdirectories.*link count of one/]]) {
    let opened;
    const dialog = { showMessageBox: async options => {
      assert.match(options.detail, diagnostic);
      assert.ok(options.detail.includes(join(dataDirectory, 'mobile-device-auth')));
      assert.ok(options.detail.includes('.key') && options.detail.includes('devices.json'));
      assert.doesNotMatch(options.detail, /private gateway log|raw stack/);
      return { response: 0 };
    } };
    const shell = { openPath: async path => { opened = path; } };
    assert.equal(await showGatewayStorageRecovery({ error, dialog, shell, locale }), true);
    assert.equal(opened, dataDirectory);
  }
});

test('invalid ledger contents show a sign-in data format error in both locales', async () => {
  const dataDirectory = join('fixture', 'gateway');
  const error = gatewayStartupExitError({ code: 1, signal: null, dataDirectory,
    stderr: 'private gateway log\r\nError: Invalid mobile authorization store\r\nraw stack' });
  assert.equal(error.code, 'MOBILE_DEVICE_STORAGE_UNAVAILABLE');
  assert.equal(error.reason, 'validation_failed');
  assert.doesNotMatch(error.message, /private gateway log|raw stack/);
  for (const [locale, title, detail] of [['zh-CN', /内容未通过校验/, /devices\.json.*内容和格式.*可信备份.*撤销记录/],
    ['en-US', /contents did not pass validation/, /contents and format of devices\.json.*revocation records.*trusted backup/]]) {
    const dialog = { showMessageBox: async options => {
      assert.match(options.message, title);
      assert.match(options.detail, detail);
      assert.ok(options.detail.includes(join(dataDirectory, 'mobile-device-auth')));
      assert.doesNotMatch(options.detail, /private gateway log|raw stack|extra files|额外文件/);
      return { response: 1 };
    } };
    assert.equal(await showGatewayStorageRecovery({ error, dialog, locale }), true);
  }
});

test('only recognized storage diagnostics use the recovery path', () => {
  const error = gatewayStartupExitError({ code: 1, signal: null, stderr: 'unrelated failure' });
  assert.equal(error.code, undefined);
  assert.match(error.message, /exited before startup.*unrelated failure/);
  assert.equal(gatewayStartupExitError({ code: 1, signal: null,
    stderr: 'KCODER_MOBILE_STORAGE_ERROR:owner_mismatch' }).reason, 'owner_mismatch');
  for (const stderr of ['Error: Windows mobile device storage unavailable (unrecognized).',
    'Error: Invalid mobile authorization store: unknown detail',
    '{"message":"Error: Invalid mobile authorization store"}',
    'KCODER_MOBILE_STORAGE_ERROR:unsafe_file-external',
    '{"message":"Error: Windows mobile device storage unavailable (unsafe_file)."}']) {
    assert.equal(gatewayStartupExitError({ code: 1, signal: null, stderr }).code, undefined);
  }
});

for (const locale of ['zh-CN', 'en-US']) {
  test(`storage recovery explains the owned directory and opens it only on request (${locale})`, async () => {
    const dataDirectory = join('fixture', 'studio');
    const error = gatewayStartupExitError({ code: 1, signal: null,
      stderr: 'Private Windows mobile device storage unavailable (owner_mismatch)' });
    let opened;
    let displayed;
    const shell = { openPath: async path => { opened = path; } };
    for (const response of [1, 0]) {
      opened = undefined;
      const dialog = { showMessageBox: async options => { displayed = options; return { response }; } };
      assert.equal(await showGatewayStorageRecovery({ error, dialog, shell, locale, dataDirectory }), true);
      assert.ok(displayed.detail.includes(join(dataDirectory, 'mobile-device-auth')));
      assert.ok(displayed.detail.includes('owner_mismatch'));
      assert.equal(displayed.cancelId, 1);
      assert.equal(opened, response === 0 ? dataDirectory : undefined);
      assert.equal(displayed.buttons[0], locale === 'zh-CN' ? '打开数据目录' : 'Open data folder');
    }
  });
}

test('ordinary startup failures do not show the storage recovery dialog', async () => {
  assert.equal(await showGatewayStorageRecovery({ error: new Error('unrelated') }), false);
});

test('space exhaustion is explained without claiming an uncertain write was rolled back', async () => {
  const error = { code: 'DESKTOP_LOGIN_STORAGE_IO', reason: 'space_exhausted' };
  let shown;
  assert.equal(await showGatewayStorageRecovery({ error, locale: 'zh-CN',
    dialog: { showMessageBox: async options => { shown = options; return { response: 0 }; } } }), true);
  assert.match(shown.message, /空间不足/);
  assert.doesNotMatch(shown.detail, /一定没有修改|完全未写入/);
});

test('store contention is explained without asking the user to change permissions', async () => {
  const error = gatewayStartupExitError({ code: 1, signal: null,
    stderr: 'Private Windows mobile device storage unavailable (store_busy)' });
  await showGatewayStorageRecovery({ error, locale: 'en', dataDirectory: 'fixture',
    dialog: { showMessageBox: async options => {
      assert.match(options.message, /lock is unavailable/);
      assert.doesNotMatch(options.detail, /restore a trusted backup|permissions/);
      return { response: 1 };
    } } });
});

test('storage recovery uses the directory resolved by the actual Gateway child', async () => {
  const error = gatewayStartupExitError({ code: 1, signal: null,
    stderr: 'Private Windows mobile device storage unavailable (reparse_point)',
    dataDirectory: join('actual', 'child-store') });
  let opened;
  await showGatewayStorageRecovery({ error, locale: 'en', dataDirectory: 'wrong-default',
    dialog: { showMessageBox: async options => {
      assert.ok(options.detail.includes(join('actual', 'child-store', 'mobile-device-auth')));
      return { response: 0 };
    } }, shell: { openPath: async path => { opened = path; } } });
  assert.equal(opened, join('actual', 'child-store'));
});

test('first launch errors show actionable bounded diagnostics and preserve privacy', () => {
  for (const [childStartupCode, hint] of [
    ['STORAGE_BROWSER_PROFILE_PATH_TOO_LONG', '路径过长'],
    ['WINDOWS_ACCOUNT_IDENTITY_UNAVAILABLE', 'PowerShell'],
    ['STORAGE_ROOTS_OVERLAP', '目录重叠'],
    ['STORAGE_INSUFFICIENT_SPACE', '空间不足'],
    ['private unknown reason', '未返回有效'],
  ]) {
    const error = { code: 'STORAGE_FIRST_LAUNCH_UNCONFIRMED', childStartupCode, childExitCode: 1, message: 'private' };
    const zh = storageStartupFailureMessage(error, 'zh-CN');
    const en = storageStartupFailureMessage(error, 'en');
    assert.ok(zh.includes(hint));
    assert.match(zh, /保留现有数据.*\n\nSTORAGE_FIRST_LAUNCH_UNCONFIRMED，退出码 1/);
    assert.match(en, /exit code 1/);
    assert.doesNotMatch(zh + en, /private/);
  }
});
