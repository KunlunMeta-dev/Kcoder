import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareWindowsDesktopStore } from './windows-desktop-store.mjs';

function fixture() {
  const state = 'C:\\owned\\state', base = state + '\\desktop-profile';
  const directories = new Set([state]);
  const context = { stateDir: state, registerPort: () => {}, writeArtifactJson: async () => {} };
  const dependencies = {
    inspect: async path => {
      assert.ok(directories.has(path), 'inspect only created directories');
      return { isDirectory: () => true, isSymbolicLink: () => false };
    },
    create: async path => {
      if (directories.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      directories.add(path);
    },
    secure: async (path, parent) => {
      assert.equal(path, parent+'\\state');
      assert.ok(directories.has(path));
      return { ownerSid: 'S-1-5-21-1001', currentSid: 'S-1-5-21-1001', protected: true };
    },
    move: async (from, to) => {
      assert.ok(directories.has(from));
      assert.ok(!directories.has(to));
      directories.delete(from); directories.add(to);
    },
    remove: async path => {
      assert.ok(directories.has(path));
      assert.ok(![...directories].some(item => item.startsWith(path+'\\')));
      directories.delete(path);
    },
  };
  return { context, dependencies, directories, base };
}

test('reserved ports select another newly owned empty store before any host starts', async () => {
  const f = fixture(), candidates = [];
  const selected = await prepareWindowsDesktopStore(f.context, f.base, { ...f.dependencies,
    probe: async (_context, candidate) => {
      candidates.push(candidate);
      return candidates.length === 1 ? { predictedLockPort: 53766, bindAvailable: false, bindError: 'EACCES' }
        : { predictedLockPort: 54000, bindAvailable: true, bindError: null };
    } });
  assert.equal(selected, f.base + '.store-1');
  assert.deepEqual(candidates, [f.base, selected]);
  assert.ok(f.directories.has(f.base));
});

test('existing state remains at its original path without probing or moving it', async () => {
  const f = fixture(); f.directories.add(f.base);
  assert.equal(await prepareWindowsDesktopStore(f.context, f.base, { ...f.dependencies,
    probe: async () => assert.fail('existing state must not be replaced to bypass its mutex'),
    secure: async () => assert.fail('existing state must not be re-owned') }), f.base);
  assert.equal(f.directories.size, 2);
});

test('fresh stores receive current-user ownership before their first mutex probe', async () => {
  const f = fixture(); let secured = false;
  await prepareWindowsDesktopStore(f.context, f.base, { ...f.dependencies,
    secure: async (...args) => { secured = true; return f.dependencies.secure(...args); },
    probe: async () => {
      assert.ok(secured);
      assert.ok(f.directories.has(f.base+'\\mobile-device-auth'));
      assert.ok(!f.directories.has(f.base+'\\store-preparation'));
      return { predictedLockPort: 54000, bindAvailable: true, bindError: null };
    },
  });
});

test('a failed ownership proof never moves, probes or accepts the fixture store', async () => {
  const f = fixture();
  await assert.rejects(prepareWindowsDesktopStore(f.context, f.base, { ...f.dependencies,
    secure: async () => ({ ownerSid: 'S-1-5-32-544', currentSid: 'S-1-5-21-1001', protected: true }),
    move: async () => assert.fail('unverified store must not be published'),
    probe: async () => assert.fail('unverified store must not be probed'),
  }), /current user/);
});

test('unsafe roots and unexpected binding failures fail before launch', async () => {
  const f = fixture();
  await assert.rejects(prepareWindowsDesktopStore(f.context, 'C:\\personal', f.dependencies), /inside its run/);
  await assert.rejects(prepareWindowsDesktopStore(f.context, f.base, { ...f.dependencies,
    probe: async () => ({ bindAvailable: false, bindError: 'EPERM' }) }), /cannot be probed/);
});

test('preflight rejects a reparse parent before creating any fixture state', async () => {
  const f = fixture();
  await assert.rejects(prepareWindowsDesktopStore(f.context, f.base, { ...f.dependencies,
    inspect: async () => ({ isDirectory: () => true, isSymbolicLink: () => true }),
    create: async () => assert.fail('an unsafe parent cannot own new state'),
  }), /Unsafe fixture/);
});
