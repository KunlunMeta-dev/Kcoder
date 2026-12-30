// Only synthetic data and the selected programs are copied into a one-use
// Linux root disk. No host directory, token, agent or network is shared.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, open, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { requireExecutable, waitFor } from './run-context.mjs';
import { reservePort } from './ssh-fixture.mjs';

const exec = promisify(execFile);
const local = '127.0.0.1';
const env = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C', LC_ALL: 'C' };
const systemBins = ['/bin/busybox', '/usr/bin/git', '/usr/bin/sha256sum', '/usr/sbin/sshd'];
const safePath = (p) =>
  typeof p === 'string' && /^\/[a-zA-Z0-9_.+/-]+$/.test(p) && !p.split('/').includes('..');
const uid = 1000;

async function prepareDisk(root, disk, clientKey, hostKey, binary, work, extras, allowance) {
  const create = async (path, content, mode = 0o644) => {
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o755 });
    await writeFile(join(root, path), content, { mode, flag: 'wx' });
  };
  const copy = async (src, dest = src, mode = 0o755) => {
    assert.ok(safePath(dest));
    const out = join(root, dest);
    await mkdir(dirname(out), { recursive: true, mode: 0o755 });
    await copyFile(src, out);
    await chmod(out, mode);
  };
  for (const dir of [
    'etc/ssh',
    'var/empty',
    'var/log',
    'run',
    'dev',
    'proc',
    'sys',
    'tmp',
    'home/pilot/profile',
    'home/pilot/.ssh',
    'opt',
    'lib',
    'lib64',
    'usr/lib',
    'usr/lib64',
    'etc/ssl/certs',
    work,
  ]) {
    await mkdir(join(root, dir), { recursive: true, mode: 0o755 });
  }
  // Use the system loader for these trusted OS binaries and the KCoder build,
  // never for a foreign program selected for an isolated probe.
  const libraries = new Set();
  for (const file of [
    ...systemBins.filter((p) => p !== '/bin/busybox'),
    binary,
    ...(extras.bwrap ? [process.execPath] : []),
  ]) {
    const result = await exec('/usr/bin/ldd', [file], { env, timeout: 10000 });
    for (const row of result.stdout.split('\n')) {
      const match = row.match(/\s(\/[^\s]+)\s+\(0x/);
      if (match && /^\/(usr\/)?lib(64)?\//.test(match[1])) libraries.add(match[1]);
    }
  }
  for (const lib of libraries) await copy(lib);
  for (const file of systemBins) await copy(file);
  if (extras.bwrap) {
    const client = async (name) =>
      copy(fileURLToPath(new URL('./' + name, import.meta.url)), '/usr/bin/' + name, 0o644);
    await client('team-guest-work-client.mjs');
    await copy(process.execPath, '/usr/bin/node');
    if (allowance) {
      await client('team-guest-live-client.mjs');
      await create('home/pilot/allowance.json', JSON.stringify(allowance), 0o600);
      await create('etc/ssl/certs/guest-ca.pem', allowance.anchor);
    } else {
      await client('team-guest-agent-probe.mjs');
      await client('team-guest-native-agent.mjs');
    }
    for (const lib of ['librt.so.1', 'libresolv.so.2', 'libnss_dns.so.2', 'libnss_files.so.2'])
      await copy('/lib/x86_64-linux-gnu/' + lib);
  }
  await copy(binary, '/usr/bin/kcoder');
  await copy(hostKey, '/etc/ssh/ssh_host_ed25519_key', 0o600);
  await copy(clientKey + '.pub', '/home/pilot/.ssh/authorized_keys', 0o600);
  for (const tool of [
    'sh',
    'ash',
    'ls',
    'cat',
    'chmod',
    'mkdir',
    'mount',
    'echo',
    'grep',
    'sleep',
    'ip',
    'id',
    'uname',
    'date',
    'touch',
    'sync',
    'wc',
    'test',
    'dd',
    'head',
    'true',
    'mv',
    'env',
    'readlink',
    'stat',
    'timeout',
    'ps',
    'cut',
    'tr',
    'base64',
    'tail',
    'pwd',
    'cmp',
    'sort',
    'kill',
    'chown',
    'sed',
    'find',
    'awk',
  ]) {
    await symlink('busybox', join(root, 'bin', tool));
  }
  for (const [name, source] of Object.entries(extras)) {
    assert.ok(['codex', 'claude', 'bwrap'].includes(name));
    await copy(source, name === 'bwrap' ? '/usr/bin/bwrap' : '/opt/' + name);
  }
  await create(
    'etc/passwd',
    [
      'root:*:0:0:root:/root:/bin/sh',
      'sshd:*:104:104:sshd:/var/empty:/bin/sh',
      'pilot:*:1000:1000:Guest:/home/pilot:/bin/sh',
      '',
    ].join('\n')
  );
  await create('etc/group', 'root:x:0:\nsshd:x:104:\npilot:x:1000:\n');
  await create('etc/hosts', '127.0.0.1 localhost kcoder-guest\n');
  await create('etc/nsswitch.conf', 'passwd: files\ngroup: files\nhosts: files\n');
  await create(
    'etc/ssh/sshd_config',
    [
      'Port 22',
      'ListenAddress 10.0.2.15',
      'HostKey /etc/ssh/ssh_host_ed25519_key',
      'AuthorizedKeysFile .ssh/authorized_keys',
      'PasswordAuthentication no',
      'PermitRootLogin no',
      'PubkeyAuthentication yes',
      'AuthenticationMethods publickey',
      'KbdInteractiveAuthentication no',
      'UsePAM no',
      'StrictModes yes',
      'AllowUsers pilot',
      'AllowAgentForwarding no',
      ...(allowance
        ? [
            'AllowTcpForwarding remote',
            'GatewayPorts no',
            'PermitListen 127.0.0.1:8123',
            'AllowStreamLocalForwarding no',
            'X11Forwarding no',
          ]
        : ['AllowTcpForwarding no', 'DisableForwarding yes']),
      'PermitUserEnvironment no',
      'PermitTTY no',
      'UseDNS no',
      'LogLevel ERROR',
      'SetEnv KCODER_CONFIG_DIR=/home/pilot/profile',
      '',
    ].join('\n')
  );
  await create(
    'sbin/init',
    `#!/bin/sh
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t tmpfs tmpfs /run
mkdir -p /dev/pts /dev/shm /run/sshd
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /dev/shm
/bin/busybox hostname kcoder-guest
chown -R 0:0 /etc /usr /bin /sbin /lib /lib64 /var /opt
chown 0:0 / /run/sshd /home
chmod 755 / /home /run/sshd
chmod 1777 /tmp /dev/shm
chown -R ${uid}:${uid} /home/pilot '${work}'
chmod 700 /home/pilot /home/pilot/.ssh /home/pilot/profile '${work}'
ip link set lo up
ip addr add 10.0.2.15/24 dev eth0
ip link set eth0 up
/usr/sbin/sshd -e
echo KCODER_GUEST_READY
while ! test -f /home/pilot/done; do sleep 1; done
/bin/busybox rm -f /home/pilot/done
sync
/bin/busybox poweroff -f
`,
    0o755
  );
  const image = await open(disk, 'wx', 0o600);
  try {
    await image.truncate(3 * 1024 ** 3);
  } finally {
    await image.close();
  }
  await exec('/usr/sbin/mkfs.ext4', ['-q', '-F', '-d', root, '-E', 'root_owner=0:0', disk], {
    env,
    timeout: 90000,
  });
}

export async function teamLinuxGuest(context, binary, extras = {}, live) {
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  const tools = await realpath(process.env.KCODER_E2E_GUEST_TOOLS);
  const kernel = await realpath(process.env.KCODER_E2E_GUEST_KERNEL);
  const qemu = await requireExecutable(join(tools, 'usr/bin/qemu-system-x86_64'), 'Linux x86-64 guest');
  const scratch = await context.createOwnedScratchDirectory('team-guest', {
    baseDirectory: '/tmp',
    requiredBytes: 6 * 1024 ** 3,
  });
  const file = (name) => context.pathInScratch(scratch, name);
  const root = file('root'),
    disk = file('guest.ext4'),
    clientKey = file('client'),
    hostKey = file('host');
  const known = file('known_hosts'),
    bin = file('bin'),
    work = file('shared-name');
  assert.ok([root, disk, work, bin, known, clientKey].every(safePath));
  for (const key of [hostKey, clientKey]) {
    await exec('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-C', 'fixture', '-N', '', '-f', key], {
      env,
      timeout: 8000,
    });
    context.registerSecret((await readFile(key, 'utf8')).trim());
  }
  const reservation = await reservePort(local);
  context.addCleanup('release virtual Linux listener reservation', () => reservation.release());
  const port = reservation.port;
  context.registerPort('guest-sshd', port);
  await writeFile(
    known,
    '[' + local + ']:' + port + ' ' + (await readFile(hostKey + '.pub', 'utf8')).trim() + '\n',
    { mode: 0o600, flag: 'wx' }
  );
  await mkdir(bin, { mode: 0o700 });
  const ssh = join(bin, 'ssh');
  await writeFile(
    ssh,
    [
      '#!/bin/sh',
      "exec /usr/bin/ssh -F /dev/null -i '" +
        clientKey +
        "' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile='" +
        known +
        '\' -o UpdateHostKeys=no "$@"',
      '',
    ].join('\n'),
    { mode: 0o700, flag: 'wx' }
  );
  if (live) {
    assert.equal(process.env.KCODER_E2E_REAL_MODEL, '1');
    assert.ok(live.allowance && Number.isInteger(live.port) && live.port > 1023 && live.port < 65536);
  }
  await prepareDisk(root, disk, clientKey, hostKey, binary, work, extras, live?.allowance);

  const remote = async (script, timeout = 20000) => {
    const result = await exec(ssh, ['-T', '-p', String(port), 'pilot@' + local, script], {
      env,
      timeout,
      maxBuffer: 1024 * 1024,
      signal: context.abortSignal,
    });
    return result.stdout.trim();
  };
  let machine,
    boots = 0;
  const boot = async () => {
    assert.ok(!machine || machine.exitCode === 0);
    const name = 'guest-boot-' + ++boots;
    if (boots === 1) await reservation.release();
    machine = context.spawnOwned(
      name,
      qemu,
      [
        '-no-user-config',
        '-nodefaults',
        '-no-reboot',
        '-machine',
        'pc,accel=tcg',
        '-sandbox',
        'on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny',
        '-cpu',
        'max',
        '-smp',
        '2',
        '-m',
        '3072',
        '-display',
        'none',
        '-monitor',
        'none',
        '-serial',
        'stdio',
        '-L',
        join(tools, 'usr/share/qemu'),
        '-bios',
        join(tools, 'usr/share/seabios/bios-256k.bin'),
        '-kernel',
        kernel,
        '-append',
        'console=ttyS0 loglevel=3 panic=-1 net.ifnames=0 root=/dev/vda rootwait rw init=/sbin/init',
        '-drive',
        'file=' + disk + ',format=raw,if=virtio',
        '-netdev',
        'user,id=test,restrict=on,hostfwd=tcp:127.0.0.1:' + port + '-10.0.2.15:22',
        '-device',
        'virtio-net-pci,netdev=test,romfile=',
      ],
      {
        env: context.isolatedEnvironment({
          ...env,
          LD_LIBRARY_PATH: join(tools, 'usr/lib/x86_64-linux-gnu'),
          QEMU_MODULE_DIR: join(tools, 'usr/lib/x86_64-linux-gnu/qemu'),
        }),
      }
    );
    await waitFor(
      async () => {
        if (machine.exitCode !== null || machine.signalCode !== null)
          throw Error('Guest exited before SSH handshake');
        return remote('true', 2500).then(
          () => true,
          () => false
        );
      },
      80000,
      'isolated Linux startup',
      250,
      context.abortSignal
    );
    const identity = await remote(
      'id -u; cat /proc/sys/kernel/random/boot_id; cat /proc/sys/kernel/hostname'
    );
    const [user, guestId, host] = identity.split('\n');
    assert.equal(Number(user), uid);
    assert.match(guestId, /^[0-9a-f-]{36}$/);
    assert.equal(host, 'kcoder-guest');
    assert.notEqual(guestId, (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim());
    return guestId;
  };
  const shutdown = async () => {
    await remote('sync && touch /home/pilot/done');
    await waitFor(
      () => machine.exitCode !== null || machine.signalCode !== null,
      30000,
      'owned guest shutdown',
      150,
      context.abortSignal
    );
    assert.equal(machine.exitCode, 0);
  };
  // Long-running clients belong to the normal RunContext process group.
  // Forward only this run's authenticated TLS link for the live suite.
  const probe = async (agent, variant) => {
    assert.ok(['codex', 'claude'].includes(agent));
    if (!live) assert.ok(['success', 'rejected', 'tool', 'cut', 'cancel', 'unmetered'].includes(variant));
    const forwarding = live
      ? ['-o', 'ExitOnForwardFailure=yes', '-R', '127.0.0.1:8123:127.0.0.1:' + live.port]
      : [];
    const program = live
      ? '/usr/bin/team-guest-live-client.mjs ' + agent
      : '/usr/bin/team-guest-agent-probe.mjs ' + agent + ' ' + variant;
    const child = context.spawnOwned(
      'guest-program-' + agent,
      ssh,
      [
        '-T',
        '-p',
        String(port),
        ...forwarding,
        'pilot@' + local,
        '/usr/bin/node --no-warnings --jitless ' + program,
      ],
      { env }
    );
    const parts = [];
    let size = 0;
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size <= 65536) parts.push(chunk);
    });
    await waitFor(
      () => child.stdout.readableEnded && (child.signalCode !== null || child.exitCode !== null),
      240000,
      'supervised guest program',
      100,
      context.abortSignal
    );
    assert.equal(child.exitCode, 0, 'guest client exited without evidence');
    assert.ok(size <= 65536);
    try {
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch {
      throw Error('Invalid guest report');
    }
  };
  return {
    remote,
    probe,
    boot,
    shutdown,
    work,
    port,
    host: local,
    user: 'pilot',
    gatewayEnv: { PATH: bin + ':' + env.PATH },
  };
}
