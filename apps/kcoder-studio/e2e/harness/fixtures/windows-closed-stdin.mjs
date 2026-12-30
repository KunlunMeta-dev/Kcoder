import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';

const closeAndWait = 'import os,time; os.close(0); print("stdin-closed",flush=True); time.sleep(120)';
const controller = `
import json,os,sys,time
print(json.dumps({'ready': True}),flush=True)
for line in sys.stdin:
    request=json.loads(line)
    fault=request.get('settings',{}).get('transportFault')
    if request['action']=='verify_binary':
        result={'sha256':request['sha256'],'bytes':16}
    elif fault=='closed-stdin':
        os.close(0)
        result={'armed':True}
    else:
        result={'configured':True}
    print(json.dumps({'id':request['id'],'result':result}),flush=True)
    if fault=='closed-stdin':
        time.sleep(120)
        break
`;

export function windowsClosedStdinCommand(mode = 'closed-stdin') {
  assert.equal(process.platform, 'win32');
  const where = join(process.env.SystemRoot, 'System32', 'where.exe');
  const command = execFileSync(where, ['python.exe'], { encoding: 'utf8', timeout: 3000, windowsHide: true })
    .split(/\r?\n/).map(path => path.trim()).find(path => isAbsolute(path) && !/\\WindowsApps\\/i.test(path));
  assert.ok(command, 'A native Windows Python 3 executable is required to close the actual inherited stdin handle');
  return { command, args: ['-u', '-c', mode === 'transport-controller' ? controller : closeAndWait] };
}
