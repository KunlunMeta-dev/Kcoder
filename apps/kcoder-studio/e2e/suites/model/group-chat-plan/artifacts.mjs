import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function writeText(context, name, text) {
  assert.equal(context.redactText(text), text, 'Artifact unexpectedly contains a protected value');
  const path = context.pathInArtifacts(name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, { flag: 'wx', mode: 0o600 });
  return path;
}
