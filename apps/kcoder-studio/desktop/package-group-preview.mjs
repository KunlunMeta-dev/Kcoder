import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageNativeWindowsComponentImage } from './native-component-image.mjs';

const repository = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const deniedNames = new Set(['agents.md', '.git', '.codex', '.kcoder', 'credentials.json', '.env']);
const privateName = name => deniedNames.has(name.toLowerCase()) || /^\.env\./i.test(name);
const buildOnlyNames = new Set(['package-group-preview.mjs', 'build-windows.mjs', 'build-macos.mjs',
  'stage-desktop-resources.mjs', 'release-artifact-hook.mjs', 'mac-artifact-layout.mjs']);

async function copyTree(source, destination, { sourceCode = false } = {}) {
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new Error(`Preview input is a link: ${source}`);
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (privateName(entry.name)) continue;
      if (sourceCode && buildOnlyNames.has(entry.name)) continue;
      if (sourceCode && (entry.name === '__tests__' || entry.name === '__fixtures__'
        || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name))) continue;
      await copyTree(join(source, entry.name), join(destination, entry.name), { sourceCode });
    }
  } else {
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Preview input must be a single-link file: ${source}`);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

/** Stage public application files; Native is added only after its own build checks finish. */
export async function stageGroupPreview({ destination, renderer, electron, gatewayDependencies }) {
  const root = resolve(destination);
  await mkdir(root, { recursive: false });
  await writeFile(join(root, 'preview-build.json'), JSON.stringify({ status: 'STAGING', kind: 'windows-group-chat-preview-portable' }));
  const studio = join(root, 'apps', 'kcoder-studio');
  for (const name of ['desktop', 'src', 'shared']) {
    await copyTree(join(repository, 'apps/kcoder-studio', name), join(studio, name), { sourceCode: true });
  }
  for (const name of ['dev-server.mjs', 'package.json']) {
    await copyTree(join(repository, 'apps/kcoder-studio', name), join(studio, name));
  }
  await copyTree(renderer, join(studio, 'renderer', 'dist'));
  await copyTree(join(repository, 'apps/kcoder-studio/renderer/src-tauri/icons'), join(studio, 'renderer', 'src-tauri', 'icons'));
  await copyTree(gatewayDependencies, join(studio, 'node_modules'));
  await copyTree(electron, join(root, 'electron'));
  await copyTree(join(repository, 'skills'), join(root, 'skills'));
  await copyTree(join(repository, 'apps/kcoder-relay/src/client-identity.mjs'), join(root, 'apps/kcoder-relay/src/client-identity.mjs'));
  // Gateway imports these shared validators even without the standalone Channel runtime.
  for (const name of ['errors', 'private-peer', 'wire', 'validation', 'settings', 'native-results']) {
    const path = `apps/kcoder-channel-host/src/${name}.mjs`;
    await copyTree(join(repository, path), join(root, path));
  }
  await copyTree(join(repository, 'LICENSE'), join(root, 'LICENSE'));
  for (const name of ['LICENSE.upstream', 'UPSTREAM.md', 'KCODER_CHANGES.md']) {
    await copyTree(join(repository, 'apps/kcoder-studio/renderer', name), join(root, 'licenses', name));
  }
  await copyTree(join(repository, 'crates/kcoder_knowledge/prompts/llm_wiki/LICENSE'), join(root, 'licenses/llm_wiki-GPL-3.0.txt'));
  await copyTree(join(repository, 'crates/kcoder_knowledge/prompts/llm_wiki/NOTICE.md'), join(root, 'licenses/llm_wiki-NOTICE.md'));
  await copyTree(join(repository, 'apps/kcoder-studio/desktop/group-preview-launcher.cjs'), join(root, 'launcher/start.cjs'));
  await writeFile(join(root, '启动KCoder.cmd'), '@echo off\r\nsetlocal\r\nset ELECTRON_RUN_AS_NODE=\r\nstart "" "%~dp0electron\\electron.exe" "%~dp0launcher\\start.cjs"\r\nendlocal\r\n');
  return root;
}

/** Finalize the exact source/build combination without including any user profile. */
export async function finalizeGroupPreview({ destination, nativeBundle, nativeReceipt, checksReceipt, rendererReceipt, packagingSource }) {
  const root = resolve(destination);
  const state = JSON.parse(await readFile(join(root, 'preview-build.json'), 'utf8'));
  if (state.status !== 'STAGING' || state.kind !== 'windows-group-chat-preview-portable') throw new Error('Preview stage ownership mismatch');
  const checksPassed = ['PASSED', 'REGRESSIONS_PASSED_STATIC_ANALYSIS_FAILED'].includes(checksReceipt.status)
    && ['group-policy', 'group-requests', 'credential-rotation', 'fmt'].every(name => checksReceipt.checks.some(check => check.name === name && check.exitCode === 0));
  if (nativeReceipt.status !== 'BUILD_COMPLETE' || !nativeReceipt.sourceStillMatched
    || nativeReceipt.normalizedTreeSha256 !== checksReceipt.sourceTree || !checksPassed) throw new Error('Latest Native build or regression receipt is incomplete');
  for (const name of ['kcoder.exe', 'kcoder-process-supervisor.exe', 'kcoder_process_supervisor.dll']) {
    const pin = nativeReceipt.bundle.find(row => row.name === name);
    if (!pin || await sha256(join(nativeBundle, name)) !== pin.sha256.toLowerCase()) throw new Error(`Native input changed: ${name}`);
    await copyTree(join(nativeBundle, name), join(root, 'bin', name));
  }
  const nativeWindowsComponentImage = await stageNativeWindowsComponentImage({
    library: join(root, 'bin/kcoder_process_supervisor.dll'), destination: join(root, 'bin'),
  });
  const build = {
    schemaVersion: 1, status: 'PACKAGED_PREVIEW', kind: state.kind, platform: 'windows-x64',
    createdAt: new Date().toISOString(), packagingSource, nativeWindowsComponentImage,
    nativeRuntimeBuild: { commit: nativeReceipt.commit, dirty: nativeReceipt.dirty,
      sourceTree: nativeReceipt.normalizedTreeSha256, profile: nativeReceipt.profile,
      buildTimeUnix: nativeReceipt.buildTimeUnix, sha256: nativeWindowsComponentImage.programSha256 },
    validation: { nativeChecks: checksReceipt.checks, testCounts: checksReceipt.testCounts,
      strictClippyPassed: checksReceipt.strictClippyPassed !== false,
      rendererChecks: rendererReceipt.checks, rendererBuiltAt: rendererReceipt.endedAtUtc,
      uiBaselineZipSha256: rendererReceipt.uiBaselineZipSha256, fullR6Acceptance: false },
    userDataIncluded: false,
    limitations: ['Preview package, not an NSIS installer or the full standard resource bundle.',
      'R6 acceptance is incomplete: meeting timing and ordinary-task handoff have outstanding failures.',
      'Full Chrome, PDF, Channel, SearXNG and Computer Use resource bundles are not included.'],
  };
  await writeFile(join(root, 'preview-build.json'), JSON.stringify(build, null, 2) + '\n');
  await writeFile(join(root, '使用说明.txt'), [
    'KCoder Windows x64 群聊预览版', '',
    '1. 将整个 ZIP 解压到一个新目录，不要只提取其中的 exe。',
    '2. 退出正在运行的旧群聊预览版，再双击“启动KCoder.cmd”。',
    '3. 默认沿用本机原群聊预览版的数据目录；本包不包含账号、API key 或会话。',
    '   数据位置：%LOCALAPPDATA%\\KCoder Studio Group Chat Preview',
    '4. 包含最新 Windows Native、Gateway 和按 2026-11-12 ZIP 基准迁移的界面。', '',
    '这是群聊开发预览包，不是完整标准安装器。Chrome、PDF、Channel、SearXNG 和 Computer Use 的独立资源包未包含。',
    'R6 尚未通过完整验收：会议推进时限和普通任务交接仍有已知失败；此包不宣称这些问题已全部解决。',
    ...(checksReceipt.strictClippyPassed === false ? ['Windows 严格 Clippy 检查未通过；原始失败回执保留。新增回归、凭证轮换/撤销和格式检查已通过。'] : []),
    '具体构建身份和已跑检查见 preview-build.json，文件校验见 files.sha256.json。', '',
  ].join('\r\n'));
  const files = [];
  async function inventory(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error('Preview stage contains a link');
      if (info.isDirectory()) await inventory(path);
      else {
        if (!info.isFile() || info.nlink !== 1) throw new Error('Preview stage contains a non-regular file');
        const name = relative(root, path).replaceAll('\\', '/');
        if (privateName(entry.name)) throw new Error('Preview stage contains private or internal material');
        files.push({ path: name, bytes: info.size, sha256: await sha256(path) });
      }
    }
  }
  await inventory(root);
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  await writeFile(join(root, 'files.sha256.json'), JSON.stringify({ schemaVersion: 1, files }, null, 2) + '\n');
  return { root, files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0), build };
}

/** An explicit archive/load boundary check, never a polling or RPC operation. */
export async function verifyGroupPreview(root, expectedManifestSha256) {
  if (!/^[a-f0-9]{64}$/.test(expectedManifestSha256)) throw new Error('Expected preview manifest hash is required');
  const manifestPath = join(root, 'files.sha256.json');
  if (await sha256(manifestPath) !== expectedManifestSha256) throw new Error('Preview manifest changed');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files)) throw new Error('Invalid preview inventory');
  const rows = new Map();
  const folded = new Set();
  for (const row of manifest.files) {
    if (typeof row.path !== 'string' || !row.path || /[\\:\0]/.test(row.path)
      || row.path.startsWith('/') || row.path.split('/').some(part => !part || part === '.' || part === '..' || privateName(part))
      || !/^[a-f0-9]{64}$/.test(row.sha256) || !Number.isSafeInteger(row.bytes) || row.bytes < 0
      || folded.has(row.path.toLowerCase())) throw new Error('Unsafe preview inventory path or identity');
    folded.add(row.path.toLowerCase());
    rows.set(row.path, row);
  }
  let files = 0;
  async function verify(directory) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Preview directory changed');
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error('Preview contains a link');
      if (info.isDirectory()) await verify(path);
      else {
        if (!info.isFile() || info.nlink !== 1) throw new Error('Preview file identity changed');
        const name = relative(root, path).replaceAll('\\', '/');
        if (name === 'files.sha256.json') continue;
        const row = rows.get(name);
        if (!row || row.bytes !== info.size || await sha256(path) !== row.sha256) throw new Error(`Preview file changed: ${name}`);
        files++;
      }
    }
  }
  await verify(root);
  if (files !== rows.size) throw new Error('Preview files are missing');
  for (const name of ['bin/kcoder.exe', 'bin/kcoder-process-supervisor.exe', 'bin/kcoder_process_supervisor.dll',
    'bin/kcoder-native-image.node', 'electron/electron.exe', 'launcher/start.cjs',
    'apps/kcoder-studio/desktop/main.mjs', 'apps/kcoder-studio/dev-server.mjs',
    'apps/kcoder-studio/renderer/dist/index.html', '启动KCoder.cmd', 'preview-build.json']) {
    if (!rows.has(name)) throw new Error(`Required preview resource missing: ${name}`);
  }
  const build = JSON.parse(await readFile(join(root, 'preview-build.json'), 'utf8'));
  if (build.status !== 'PACKAGED_PREVIEW' || build.kind !== 'windows-group-chat-preview-portable'
    || build.nativeWindowsComponentImage?.programSha256 !== rows.get('bin/kcoder.exe').sha256
    || build.nativeWindowsComponentImage?.addonSha256 !== rows.get('bin/kcoder-native-image.node').sha256) throw new Error('Preview build identity mismatch');
  return { files, manifestSha256: expectedManifestSha256, build };
}
