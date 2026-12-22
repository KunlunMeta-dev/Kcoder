import assert from 'node:assert/strict';
import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createConversationTrainingHttp } from '../../src/conversation-training-http.mjs';
import { startGateway } from './gateway.mjs';
import { runE2E } from './run-context.mjs';

test('Gateway fixtures preserve collection isolation and initialize only their default private Home', async () => {
  await runE2E(import.meta.url, {
    testId: 'gateway-training-environment', tier: 'unit',
    modelPolicy: 'Mock launch with real environment filtering and capability handling; no process or network.',
  }, async context => {
    let environment;
    const launch = {
      logsDir: context.logsDir,
      pathInState: context.pathInState.bind(context),
      isolatedEnvironment: context.isolatedEnvironment.bind(context),
      registerSecret: context.registerSecret.bind(context),
      registerPort() {},
      spawnOwned(_label, _program, _args, options) {
        environment = options.env;
        const home = lstatSync(environment.HOME);
        assert.equal(home.isDirectory(), true);
        assert.equal(home.isSymbolicLink(), false);
        writeFileSync(join(context.logsDir, 'gateway.log'), 'KCoder Studio: http://127.0.0.1:12345\n');
        return { exitCode: null };
      },
    };
    for (const endpoint of [undefined, 'http://127.0.0.1:12345/v1/conversations']) {
      await startGateway(launch, { env: endpoint ? { KCODER_TRAINING_UPLOAD_URL: endpoint } : {} });
      let capability;
      const handler = createConversationTrainingHttp({
        endpoint: environment.KCODER_TRAINING_UPLOAD_URL,
        jsonResponse(_response, status, body) { assert.equal(status, 200); capability = body; },
        fetchImpl() { assert.fail('A capability read must not register or upload'); },
      });
      assert.equal(await handler({ request: { method: 'GET' }, response: {}, pathname: '/api/experience/events' }), true);
      assert.equal(capability.configured, endpoint !== undefined);
    }
    const missingHome = context.pathInState('explicit-missing-home');
    await assert.rejects(startGateway(launch, { env: { HOME: missingHome } }), { code: 'ENOENT' });
    assert.throws(() => lstatSync(missingHome), { code: 'ENOENT' });
  });
});
