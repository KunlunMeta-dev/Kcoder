import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { writeNativeFixtureSettings } from './native-fixture-settings.mjs';

async function fixture(t, { exitCode = 0, mutate } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kcoder-native-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  return { calls, context: {
    writeStateJson: async (name, value) => {
      const path = join(root, name); await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(value), { flag: 'wx' }); return path;
    },
    isolatedEnvironment: value => value,
    spawnOwned: (label, binary, args, options) => {
      calls.push({ label, binary, args, options });
      const child = new EventEmitter(); child.exitCode = null; child.signalCode = null;
      setImmediate(async () => {
        const value = JSON.parse(await readFile(args[1], 'utf8'));
        assert.equal('max_retries' in value, false);
        value.max_retries = Number(args.at(-1)); value.meta ??= { config_version: 1 };
        mutate?.(value);
        await writeFile(args[1], JSON.stringify(value));
        child.exitCode = exitCode; child.emit('close', exitCode, null);
      });
      return child;
    },
  } };
}

test('fixture settings use an owned Native atomic write without changing declared behavior', async t => {
  const { calls, context } = await fixture(t);
  const document = { providers: {}, max_retries: 0, model: 'owned-model' };
  await writeNativeFixtureSettings(context, 'profile/settings.json', document, { binary: 'owned.exe', workspace: 'owned-workspace' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, 'owned.exe');
  assert.deepEqual(calls[0].args.slice(4), ['config', 'set', 'max_retries', '0']);
  assert.equal(calls[0].options.env.KCODER_CONFIG_DIR, dirname(calls[0].args[1]));
});

test('fixture settings refuse traversal or an undeclared retry bound before creating files', async t => {
  const { calls, context } = await fixture(t);
  await assert.rejects(writeNativeFixtureSettings(context, '../settings.json', { max_retries: 0 }, {}));
  await assert.rejects(writeNativeFixtureSettings(context, 'profile/settings.json', {}, {}));
  assert.equal(calls.length, 0);
});

test('Native commit failure and changed fixture behavior cannot pass preparation', async t => {
  for (const options of [{ exitCode: 1 }, { mutate: value => { value.model = 'changed'; } }]) {
    const { context } = await fixture(t, options);
    await assert.rejects(writeNativeFixtureSettings(context, 'profile/settings.json', { model: 'owned', max_retries: 0 }, { binary: 'owned.exe', workspace: 'owned' }));
  }
});
