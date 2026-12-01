import { accessSync, constants } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

const registered = new WeakMap();
const operatorProfiles = new WeakMap();
// Password auth is opt-in for an explicitly authorized physical Windows host.
// Keep secrets in child environment only; never in argv, files, or manifests.
export function windowsSshInvocation(context, command, args, target, password = process.env.KCODER_E2E_WINDOWS_SSH_PASSWORD) {
  if (!password) {
    const options = {};
    if (process.platform === 'win32' && ['ssh', 'scp'].includes(command)) {
      const root = process.env.SystemRoot;
      if (!root || !isAbsolute(root)) throw new Error('UNMET_PREREQUISITE: explicit Windows system directory required');
      command = resolve(root, 'System32', 'OpenSSH', command + '.exe');
      accessSync(command, constants.X_OK);
      if (!operatorProfiles.has(context)) {
        // Windows OpenSSH exits before diagnostics without its system-wide config root.
        const overrides = { ProgramData: process.env.ProgramData };
        // Explicit transport-only opt-in; remote application/test profiles stay isolated.
        if (process.env.KCODER_E2E_WINDOWS_SSH_OPERATOR_PROFILE === '1') {
          const profile = process.env.KCODER_E2E_WINDOWS_SSH_OPERATOR_PROFILE_PATH || process.env.USERPROFILE;
          if (!profile || !isAbsolute(profile)) throw new Error('Authorized SSH profile is unavailable');
          Object.assign(overrides, { HOME: profile, USERPROFILE: profile });
        }
        operatorProfiles.set(context, context.isolatedEnvironment(overrides));
      }
      options.env = operatorProfiles.get(context);
    }
    return { command, args, options };
  }
  if (!['ssh', 'scp'].includes(command) || !/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9.-]+$/.test(target || ''))
    throw new Error('Invalid password-authenticated Windows transport');
  if (!args.some(value => value === target || value.startsWith(`${target}:`)))
    throw new Error('Windows password transport requires its explicit target');
  let known = registered.get(context);
  if (!known) { known = new Map(); registered.set(context, known); }
  if (!known.has(password)) {
    context.registerSecret(password);
    known.set(password, context.isolatedEnvironment({ SSHPASS: password }));
  }
  return {
    command: 'sshpass',
    args: ['-e', command, ...args.map(value => value === 'BatchMode=yes' ? 'BatchMode=no' : value)],
    options: { env: { ...known.get(password) } },
  };
}
