import { startGateway } from '../gateway-process.mjs';

if (!process.send) throw new Error('A private test parent is required');
process.once('message', async ({ options, leave }) => {
  let host;
  try {
    host = await startGateway({ ...options, independent: { decide: () => 'cancel' } });
    if (!host || !host.background) throw new Error('Independent control unavailable');
    if (leave) await host.background.leave(await host.background.status(), 15);
    else await host.stop();
    process.send({ pid: host.pid, origin: host.baseUrl }, () => process.disconnect());
  } catch {
    await host?.stop().catch(() => {});
    process.exit(1);
  }
});
