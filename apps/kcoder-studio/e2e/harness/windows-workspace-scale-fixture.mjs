import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const readRepeats = 20;
const writeRepeats = 3;
const seedText = 'OWNED_WINDOWS_SCALE_SOURCE\n';
const fileBytes = 4096;
const shapes = [
  { name: 'small', directories: 2, filesPerDirectory: 8 },
  { name: 'large', directories: 96, filesPerDirectory: 64 },
];

function powershell(command) {
  return { tool: 'powershell', args: { command, timeout: 15000, description: 'Owned Windows workspace latency observation' } };
}

function writeCase(name, index) {
  const file = `owned-change-${index}.txt`;
  const witness = `OWNED_WINDOWS_SCALE_WRITE_${index}`;
  return {
    id: `${name}-write-${index}`, workspaceSize: name, action: 'write', decision: 'accept',
    calls: [powershell(`Set-Content -LiteralPath '${file}' -Value '${witness}' -Encoding Ascii`)],
    written: { [file]: witness },
  };
}

export function untracedWindowsWorkspaceWrite(name) {
  return { ...writeCase(name, writeRepeats + 1), traceExpected: false };
}

function casesFor(workspace, name) {
  const tools = [
    { ...powershell("Get-Content -LiteralPath 'source.txt'"), witness: 'OWNED_WINDOWS_SCALE_SOURCE' },
    { tool: 'read', args: { file_path: join(workspace, 'source.txt') }, witness: 'OWNED_WINDOWS_SCALE_SOURCE' },
    { tool: 'skill', args: { skill: 'owned-workspace-scale' } },
  ];
  const reads = Array.from({ length: readRepeats }, (_, index) => tools.map(call => ({
    id: `${name}-${call.tool}-${String(index + 1).padStart(2, '0')}`, workspaceSize: name,
    action: call.tool === 'skill' ? 'skill-load' : 'read-only', calls: [call],
    ...(call.tool === 'powershell' ? { decision: 'accept' } : {}),
  }))).flat();
  const writes = Array.from({ length: writeRepeats }, (_, index) => writeCase(name, index + 1));
  return [...reads, ...writes];
}

/** Seed comparable tracked Git workspaces on the real Windows fixture volume. */
export async function makeWindowsWorkspaceScale({ state, git, env, profile }) {
  assert.equal(process.platform, 'win32');
  const resolved = await realpath(state);
  assert.match(resolved, /^D:\\kcoder-installer-[a-f0-9-]{36}\\fixture\\state$/i);
  assert.equal(win32.dirname(await realpath(profile)).toLowerCase(), resolved.toLowerCase());
  const skill = join(profile, 'skills', 'owned-workspace-scale');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), [
    '---', 'name: owned-workspace-scale', 'description: A synthetic workspace timing fixture', '---',
    '', 'OWNED_WINDOWS_SCALE_SKILL. This fixture requests no side effects.', '',
  ].join('\n'), { flag: 'wx' });
  const result = [];
  for (const shape of shapes) {
    const started = performance.now();
    const workspace = join(resolved, `workspace-${shape.name}`);
    const repo = args => runFile(git, args, { cwd: workspace, env, windowsHide: true, timeout: 60000, maxBuffer: 512 * 1024 });
    await mkdir(workspace);
    await writeFile(join(workspace, 'source.txt'), seedText, { flag: 'wx' });
    for (let dir = 0; dir < shape.directories; dir++) {
      const folder = join(workspace, `fixture-${String(dir).padStart(3, '0')}`);
      await mkdir(folder);
      const body = Buffer.alloc(fileBytes, 97 + dir % 26);
      body.write(`OWNED_SYNTHETIC_WORKSPACE_${dir.toString().padStart(4,'0')}\n`);
      for (let start = 0; start < shape.filesPerDirectory; start += 16) {
        await Promise.all(Array.from({ length: Math.min(16, shape.filesPerDirectory - start) }, (_, offset) =>
          writeFile(join(folder, `file-${start + offset}.txt`), body, { flag: 'wx' })));
      }
    }
    await repo(['init', '--quiet']);
    await repo(['add', '--all']);
    await repo(['-c', 'user.name=Owned workspace fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--no-verify', '-m', 'Synthetic baseline']);
    const status = await repo(['status', '--porcelain']);
    assert.equal(status.stdout, '');
    const tracked = (await repo(['ls-files', '-z'])).stdout.split('\0').filter(Boolean).length;
    assert.equal(tracked, 1 + shape.directories * shape.filesPerDirectory);
    result.push({ name: shape.name, workspace, tracked, bytes: (tracked - 1) * fileBytes + Buffer.byteLength(seedText),
      preparationMs: Number((performance.now() - started).toFixed(3)), cases: casesFor(workspace, shape.name) });
  }
  return result;
}

export async function verifyWindowsWorkspaceScaleEffects({ workspace, cases }) {
  assert.equal(await readFile(join(workspace, 'source.txt'), 'utf8'), seedText);
  let writes = 0;
  for (const sample of cases) {
    for (const [file, expected] of Object.entries(sample.written ?? {})) {
      assert.equal((await readFile(join(workspace, file), 'utf8')).trim(), expected);
      writes++;
    }
  }
  return { sourceUnchanged: true, writeWitnesses: writes };
}
