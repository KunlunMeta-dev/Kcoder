const { isAbsolute, join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

function createPreviewEnvironment(install, inherited) {
  if (!isAbsolute(install)) throw new Error('Preview application directory must be absolute');
  const override = inherited.KCODER_GROUP_PREVIEW_DATA_DIR;
  if (override && !isAbsolute(override)) throw new Error('Preview data directory must be absolute');
  if (!override && !inherited.LOCALAPPDATA) throw new Error('Windows local application data is unavailable');
  const data = override || join(inherited.LOCALAPPDATA, 'KCoder Studio Group Chat Preview');
  const studio = join(install, 'apps', 'kcoder-studio');
  const env = { ...inherited };
  // A portable launch must not inherit another development host's runtime or credentials.
  for (const name of Object.keys(env)) {
    if (/^KCODER_/i.test(name) || name === 'ELECTRON_RUN_AS_NODE') delete env[name];
  }
  return Object.assign(env, {
    KCODER_CONFIG_DIR: join(data, 'profile'),
    KCODER_STUDIO_DESKTOP_USER_DATA_DIR: join(data, 'studio'),
    KCODER_STUDIO_WORKSPACE: join(data, 'workspace'),
    KCODER_STUDIO_WEB_ROOT: join(studio, 'renderer', 'dist'),
    KCODER_STUDIO_KCODER_BIN: join(install, 'bin', 'kcoder.exe'),
    KCODER_E2E_PROCESS_SUPERVISOR_BIN: join(install, 'bin', 'kcoder-process-supervisor.exe'),
    KCODER_STUDIO_HOST: '127.0.0.1',
  });
}

async function launchPreview(install = resolve(__dirname, '..')) {
  const environment = createPreviewEnvironment(install, process.env);
  for (const name of Object.keys(process.env)) {
    if (/^KCODER_/i.test(name) || name === 'ELECTRON_RUN_AS_NODE') delete process.env[name];
  }
  Object.assign(process.env, environment);
  await import(pathToFileURL(join(install, 'apps', 'kcoder-studio', 'desktop', 'main.mjs')).href);
}

module.exports = { createPreviewEnvironment, launchPreview };
if (require.main === module) {
  launchPreview().catch(error => {
    require('electron').dialog.showErrorBox('KCoder 群聊预览启动失败', error.message);
    process.exit(1);
  });
}
