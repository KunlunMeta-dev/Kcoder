import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';

const [cli, plan] = process.argv.slice(2);
const input = openSync(plan, 'r');
const child = spawn(cli, ['--internal-storage-operation-v1', 'handoff'], {
  stdio: [input, 'inherit', 'inherit'],
});
closeSync(input);
child.once('error', error => {
  console.error(error.message);
  process.exit(1);
});
child.once('exit', code => process.exit(code ?? 1));
// The test closes the launcher's pipe after the Native child has captured its actual parent.
process.stdin.once('end', () => process.exit(0));
process.stdin.resume();
