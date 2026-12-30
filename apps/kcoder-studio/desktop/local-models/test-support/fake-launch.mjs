// Test helpers that run test-support/fake-llama-server.mjs through the production launch
// builder: the real argv/env allowlist is kept and only the command is swapped for
// `process.execPath <fake script>` so the same spawn path works on every OS.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLlamaServerLaunch } from '../launch-args.mjs';

export const FAKE_LLAMA_SERVER = join(dirname(fileURLToPath(import.meta.url)), 'fake-llama-server.mjs');

export function fakeBuildLaunch(options) {
  const launch = buildLlamaServerLaunch(options);
  return { ...launch, command: process.execPath, args: [FAKE_LLAMA_SERVER, ...launch.args], cwd: dirname(process.execPath) };
}

/** Creates an owned temp root with a dummy model file and optional control file. */
export async function createFakeModel({ modelId = 'fake-model', control = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-local-models-'));
  const modelPath = join(root, `${modelId}.gguf`);
  await writeFile(modelPath, 'GGUF-fake');
  if (control) await writeFile(`${modelPath}.control.json`, JSON.stringify(control));
  return {
    root,
    modelPath,
    logsDir: join(root, 'logs'),
    runDir: join(root, 'run'),
    statusDir: join(root, 'status'),
    setControl: value => writeFile(`${modelPath}.control.json`, JSON.stringify(value)),
    launch: {
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
      binaryPath: process.execPath,
      runtimeDirectory: dirname(process.execPath),
      modelId,
      modelPath,
      mmprojPath: null,
      contextTokens: 8192,
      parallel: 1,
      gpuLayers: 'auto',
      fit: 'on',
      flashAttn: 'auto',
      baseEnv: process.env,
    },
  };
}

/** Spawn options for tests: Windows uses the explicit development-only unsupervised path. */
export function testSpawnOptions(statusDir) {
  return process.platform === 'win32'
    ? { platform: 'win32', supervisorBin: null, statusDir, allowUnsupervisedForDevelopment: true }
    : { platform: process.platform };
}
