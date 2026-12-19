import { writeFile } from 'node:fs/promises';
import { loadStorageContext, STORAGE_STARTUP_ENV } from '../../src/storage-paths.mjs';

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;

// Each target has its own profile. The Gateway's startup context describes
// its own HOME and cannot be reused after switching to a fixture account.
export async function writeMigrationLauncher(context, name, { binary, workspace, profile, home, claude, codex }) {
  const command = context.pathInState(name);
  const paths = { HOME: home, USERPROFILE: home, KCODER_CONFIG_DIR: profile, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex };
  const env = context.isolatedEnvironment(paths);
  const storage = await loadStorageContext({ env, home, cwd: workspace, consumer: 'cli' });
  await writeFile(command, [
    '#!/bin/sh',
    ...Object.entries(paths).map(([key, path]) => `export ${key}=${quote(path)}`),
    `export ${STORAGE_STARTUP_ENV}=${quote(JSON.stringify(storage.context))}`,
    `exec ${quote(binary)} "$@"`,
    '',
  ].join('\n'), { mode: 0o700, flag: 'wx' });
  return command;
}
