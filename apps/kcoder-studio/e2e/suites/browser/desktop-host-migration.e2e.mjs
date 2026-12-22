import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, access, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOwnedDisplay } from '../../harness/ai-verify-gateway.mjs';
import { assertChromiumSingletonSocketPathBudget } from '../../harness/short-chromium-temp.mjs';
import { runE2E, waitFor } from '../../harness/run-context.mjs';
import { startApprovalModelFixture } from '../../harness/approval-model.mjs';
import { startGateway } from '../../harness/gateway.mjs';
import { assertRendererBuildFresh } from '../../harness/renderer-build.mjs';

process.umask(0o077);
const electron = process.env.KCODER_E2E_ELECTRON_BIN;
assert.ok(electron?.startsWith('/'), 'Explicit Electron binary required');
assert.equal(process.platform, 'linux');
const workbenchPreview = process.env.KCODER_E2E_VARIANT_ID === 'windows-file-workbench-preview';
const renderedPreview = workbenchPreview || process.env.KCODER_E2E_VARIANT_ID === 'windows-file-rendered-preview';
const noSandbox = process.env.KCODER_E2E_CHROMIUM_NO_SANDBOX === '1';
if (renderedPreview) {
  assert.equal(process.env.KCODER_E2E_REQUIRE_CHROMIUM_SANDBOX, '1', 'Rendered file-open fixture requires sandboxed Electron');
  assert.equal(noSandbox, false);
} else assert.equal(noSandbox, true, 'Explicit owned-host sandbox opt-in required');
const rendererRoot = fileURLToPath(new URL('../../../renderer/', import.meta.url));
const requireRenderer = createRequire(join(rendererRoot, 'package.json'));
const { build } = await import(requireRenderer.resolve('vite'));
const directPreview = renderedPreview || process.env.KCODER_E2E_VARIANT_ID === 'windows-file-open';
await runE2E(import.meta.url, { testId: 'desktop-host-migration', tier: 'manual-live', retainSuccessEvidence: true,
  modelPolicy: renderedPreview
    ? 'real Linux Electron, production preview components and Windows-form file-open controller with owned synthetic read-only files and draft'
    : directPreview
    ? 'Model-independent real Linux Electron preload and single-instance IPC with Windows file arguments and an owned file fixture; no Gateway or workspace registration'
    : 'model-independent real Electron preload/controllers, paint fault injection, renderer crash and two OS processes; no Gateway/model/backend task or shared configuration' }, async context => {
  const fixtureEntry = renderedPreview ? 'rendered-file-preview.ts' : 'renderer.ts';
  const alias = { '@': join(rendererRoot, 'src'), ...(renderedPreview ? {
    react: join(rendererRoot, 'node_modules/react'), 'react-dom': join(rendererRoot, 'node_modules/react-dom'),
  } : {}) };
  let origin, model;
  if (workbenchPreview) {
    await assertRendererBuildFresh();
    const workspace = context.pathInState('owned-workbench');
    const profile = context.pathInState('native-profile');
    await mkdir(workspace, { mode: 0o700 });
    await mkdir(profile, { mode: 0o700 });
    await context.writeStateJson('native-profile/settings.json', {});
    await context.writeStateJson('native-profile/credentials.json', {});
    model = await startApprovalModelFixture(context, { textOnly: true, textOnlyResponse: () => 'OWNED_WORKBENCH_REPLY' });
    const settingsFile = await context.writeStateJson('native-settings.json', {
      active_provider: 'owned-workbench', providers: { 'owned-workbench': {
        api_format: 'openai_chat_completions', endpoint: model.baseUrl, default_model: 'owned-workbench',
        context_window_tokens: 128_000, max_output_tokens: 8192, output_headroom_tokens: 8192,
        discover_models: false, authentication: { mode: 'none' }, no_proxy: true, max_retries: 0,
      } },
    });
    const kcoderBin = process.env.KCODER_E2E_KCODER_BIN;
    assert.ok(kcoderBin?.startsWith('/'), 'Workbench fixture requires an explicit Native binary');
    const serversFile = await context.writeStateJson('servers.json', [
      { id: 'local', label: 'Owned external file workspace', transport: 'local', runtime: 'kcoder', command: kcoderBin, workspace, settingsFile },
    ]);
    origin = (await startGateway(context, { workspace, serversFile, kcoderBin,
      env: { KCODER_STUDIO_DESKTOP_HOST: '1', KCODER_CONFIG_DIR: profile },
    })).baseUrl;
  } else {
    const bundle = await build({ configFile: false, root: rendererRoot, logLevel: 'error', resolve: { alias },
      build: { write: false, minify: false, rollupOptions: { input: fileURLToPath(new URL(`../../fixtures/desktop-host-migration/${fixtureEntry}`, import.meta.url)), output: { codeSplitting: false } } } });
    const script = bundle.output.find(value => value.type === 'chunk').code;
    const server = createServer((request, response) => {
      if (request.url === '/entry.js') response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
      else response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src &#39;self&#39;; script-src &#39;self&#39;"><title>Owned desktop migration</title>${renderedPreview ? '<div id="fixture"></div>' : '<textarea></textarea>'}<script type="module" src="/entry.js"></script>`);
    });
    context.addCleanup('close owned desktop migration server', async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    context.registerPort('desktop-migration-server', server.address().port);
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  const display = await startOwnedDisplay(context);
  const sockets = await context.createOwnedScratchDirectory('host-migration-sockets', { baseDirectory: '/tmp' });
  assertChromiumSingletonSocketPathBudget(sockets.path);
  const directories = Object.fromEntries(['home', 'tmp', 'cache', 'config', 'data', 'runtime', 'first project', 'second project'].map(name => [name, context.pathInState(name)]));
  for (const directory of Object.values(directories)) await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(context.pathInState('electron-profile'), { mode: 0o700 });
  const directFiles = renderedPreview ? [
    { path: 'C:\\选择的 文件\\冷启动.HTML', kind: 'text', source: context.pathInState('cold.HTML'), marker: 'OWNED_COLD_HTML_RENDERED',
      content: Buffer.from('<h1>OWNED_COLD_HTML_RENDERED</h1><script>document.body.dataset.untrustedScript = "executed"</script>') },
    { path: 'C:\\其他 目录\\再次打开.htm', kind: 'text', source: context.pathInState('hot.htm'), marker: 'OWNED_HOT_HTML_RENDERED',
      content: Buffer.from('<h1>OWNED_HOT_HTML_RENDERED</h1>') },
    { path: 'C:\\其他 目录\\普通文档.md', kind: 'text', source: context.pathInState('hot.md'), marker: 'OWNED_MARKDOWN_RENDERED',
      content: Buffer.from('# OWNED_MARKDOWN_RENDERED\n') },
    { path: 'C:\\其他 目录\\源文件.py', kind: 'text', source: context.pathInState('hot.py'), marker: 'OWNED_CODE_RENDERED',
      content: Buffer.from('# OWNED_CODE_RENDERED\n') },
    { path: 'C:\\其他 目录\\看似网页的目录.html', kind: 'text', source: context.pathInState('directory.html'), directory: true },
  ] : directPreview ? [
    { path: 'C:\\未登记 文件\\冷启动 文档.md', kind: 'text', source: context.pathInState('cold-preview.md'),
      content: Buffer.from('# 冷启动 Windows 文件\n'), edited: '## 安全保存所选文件\n' },
    { path: 'C:\\其他 目录\\热启动 表格.csv', kind: 'binary', source: context.pathInState('hot-preview.csv'),
      content: Buffer.from('name,result\n测试,成功\n') },
  ] : undefined;
  for (const file of directFiles ?? []) {
    if (file.directory) await mkdir(file.source, { mode: 0o700 });
    else await writeFile(file.source, file.content, { flag: 'wx', mode: 0o600 });
  }
  const reportPath = context.pathInState('electron-report.json'), readyPath = context.pathInState('ready.json');
  const config = await context.writeStateJson('electron-config.json', { origin, reportPath, readyPath,
    profile: context.pathInState('electron-profile'), firstWorkspace: directories['first project'], secondWorkspace: directories['second project'],
    ...(directFiles ? { directFiles: directFiles.map(({ content: _content, ...file }) => file) } : {}), renderedPreview, workbenchPreview,
    ...(renderedPreview ? { previewSnapshots: Object.fromEntries(['cold-html', 'hot-html', 'hot-markdown', 'hot-code', 'rejected-directory', 'preview-failure'].map(name => [name, context.pathInArtifacts(`${name}.png`)])) } : {}) });
  const fixture = fileURLToPath(new URL('../../fixtures/desktop-host-migration/electron.mjs', import.meta.url));
  const busAddress = `unix:path=${sockets.path}/bus`;
  const env = context.isolatedEnvironment({ DISPLAY: display.display, XAUTHORITY: display.authority, HOME: directories.home, USERPROFILE: directories.home,
    TMPDIR: sockets.path, TMP: sockets.path, TEMP: sockets.path, XDG_CACHE_HOME: directories.cache, XDG_CONFIG_HOME: directories.config,
    XDG_DATA_HOME: directories.data, XDG_RUNTIME_DIR: sockets.path, DBUS_SESSION_BUS_ADDRESS: busAddress });
  const bus = context.spawnOwned('desktop-migration-bus', '/usr/bin/dbus-daemon', ['--session', '--nofork', '--nopidfile', '--print-address=1', '--address=' + busAddress], { env });
  let busOutput = ''; bus.stdout.on('data', chunk => { busOutput += String(chunk); });
  await waitFor(() => busOutput.includes(busAddress), 5_000, 'owned D-Bus ready');
  const args = [...(noSandbox ? ['--no-sandbox', '--disable-setuid-sandbox'] : []), '--disable-gpu', '--ozone-platform=x11', '--disable-background-networking', '--disable-component-update',
    '--no-proxy-server', fixture, `--owned-config=${config}`];
  let primaryExit = null;
  const primary = context.spawnOwned('desktop-migration-primary', electron, [
    ...args, ...(workbenchPreview ? [] : directFiles
      ? ['--open-file', directFiles[0].path]
      : ['--open-workspace', directories['first project'], '--open-file', join(directories['first project'], 'cold start.md')]),
  ], { env });
  let primaryOutput = ''; primary.stdout.on('data', chunk => { primaryOutput += String(chunk); });
  primary.once('exit', (code, signal) => { primaryExit = { code, signal }; });
  await waitFor(async () => {
    if (primary.exitCode !== null || primary.signalCode !== null) {
      const early = { code: primary.exitCode, signal: primary.signalCode, report: await readFile(reportPath, 'utf8').then(JSON.parse, () => null) };
      if (renderedPreview) await context.writeArtifactJson('desktop-early-preview-failure.json', early);
      throw new Error('Primary exited before second-instance delivery: ' + JSON.stringify(early));
    }
    return access(readyPath).then(() => true, () => false);
  }, 35_000, 'owned primary ready');
  const laterFileArguments = renderedPreview ? [
    ...directFiles.slice(1).flatMap(file => ['--open-file', file.path]),
    '--open-file', 'file:///C:/not-a-native-file-argument.html',
  ] : [];
  const secondary = context.spawnOwned('desktop-migration-secondary', electron, [
    ...args, ...(workbenchPreview ? ['--open-file', directFiles[0].path] : renderedPreview ? laterFileArguments : directFiles
      ? ['--open-file', directFiles[1].path, '--open-file', 'C:\\其他 目录\\unsupported.exe']
      : ['--open-workspace', directories['second project'], '--workspace-label', 'Second project',
        '--open-file', join(directories['second project'], 'second instance.drawio'),
        '--open-file', join(directories['second project'], 'unsupported.exe')]),
  ], { env });
  await waitFor(() => secondary.exitCode !== null, 10_000, 'owned second instance exits'); assert.equal(secondary.exitCode, 0);
  try {
    if (workbenchPreview) {
      await waitFor(() => access(`${readyPath}.next`).then(() => true, () => false), 15_000, 'workbench restored after the first open');
      const tertiary = context.spawnOwned('desktop-migration-tertiary', electron, [...args, ...laterFileArguments], { env });
      await waitFor(() => tertiary.exitCode !== null, 10_000, 'owned third instance exits');
      assert.equal(tertiary.exitCode, 0);
    }
    await waitFor(() => primaryExit !== null || primary.exitCode !== null || primary.signalCode !== null, 35_000, 'owned recovery and workspace acceptance');
  } finally {
    const report = await readFile(reportPath, 'utf8').then(JSON.parse, () => null);
    await context.writeArtifactJson('desktop-native-exit.json', { primaryExit, report, output: primaryOutput });
  }
  const report = JSON.parse(await readFile(reportPath, 'utf8')); await context.writeArtifactJson('desktop-host-migration.json', report);
  assert.equal(report.error, null, report.phase); assert.equal(primary.exitCode, 0);
  if (model) assert.equal(model.requests.length, 0, 'External files must not cause a model request');
  for (const file of directFiles ?? []) {
    if (!file.directory) assert.deepEqual(await readFile(file.source), file.edited ? Buffer.from(file.edited) : file.content);
  }
  return report.result;
});
