import { globSync, lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pairingFile = 'e2e/harness/mobile-pair-bootstrap.test.mjs';

export function studioHarnessFiles(cwd) {
  const manifest = JSON.parse(readFileSync(resolve(cwd, 'package.json'), 'utf8'));
  const [node, testFlag, ...patterns] = (manifest.scripts?.['test:e2e:harness'] ?? '').trim().split(/\s+/u);
  if (node !== 'node' || testFlag !== '--test' || patterns.length === 0 || patterns.some(
    pattern => !/^(?:[\w-]+\/)+[\w.*-]+\.test\.mjs$/u.test(pattern),
  )) {
    throw new Error('Expected test:e2e:harness to register relative Node test file patterns');
  }

  const registered = new Map();
  for (const pattern of patterns) {
    const matches = globSync(pattern, { cwd, exclude: name => name === 'node_modules' });
    if (matches.length === 0) throw new Error(`No Studio harness files match ${pattern}`);
    for (const match of matches) {
      const file = match.replaceAll('\\', '/');
      if (!/^(?:[\w-]+\/)+[\w.-]+\.test\.mjs$/u.test(file) || !lstatSync(resolve(cwd, file)).isFile()) {
        throw new Error('Expected a relative regular Studio harness test file');
      }
      const identity = file.toLowerCase();
      if (registered.has(identity)) throw new Error(`Duplicate Studio harness file ${file}`);
      registered.set(identity, file);
    }
  }

  const files = [...registered.values()].sort();
  if (!files.includes(pairingFile) || files.length < 2) {
    throw new Error('The Studio harness must register the Mobile pairing file and other test files');
  }
  return { parallel: files.filter(file => file !== pairingFile), pairing: [pairingFile] };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [group] = process.argv.slice(2);
  if (group !== 'parallel' && group !== 'pairing') throw new Error('Expected Studio harness group parallel or pairing');
  const files = studioHarnessFiles(process.cwd())[group];
  // PowerShell invokes node.exe directly. Leave headroom below CreateProcessW's argv limit.
  if (files.join(' ').length > 30_000) throw new Error('Studio harness arguments exceed the Windows command line budget');
  console.log(files.join('\n'));
}
