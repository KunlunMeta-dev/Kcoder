import { chmod, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { repoRoot, runIntegration } from '../../e2e/harness/run-context.mjs';
import { materializeWorkspace } from '../../e2e/harness/workspace-fixture.mjs';
import { startGateway, waitForGatewayRpcToken } from '../../e2e/harness/gateway.mjs';
import { startSshFixture } from '../../e2e/harness/ssh-fixture.mjs';
import { startWidgetModelFixture, widgetSettings, exerciseWidgetTarget } from '../../e2e/harness/kworker-widget-targets.mjs';

await runIntegration(import.meta.url, { testId: 'kworker-widget-local-http-loopback-ssh-target-contract', tier: 'full-integration',
  modelPolicy: 'model-independent real SSE, local HTTP Gateway, owned real loopback SSH and Rust app-server; no model-quality claim' }, async context => {
  const binary = process.env.KCODER_E2E_KCODER_BIN || resolve(repoRoot, 'target/debug/kcoder');
  const { path: workspace } = await materializeWorkspace(context, 'minimal', { instanceId: 'widget-targets' });
  const fixture = await startWidgetModelFixture(context); const ssh = await startSshFixture(context);
  const localProfile = context.pathInState('local', 'config');
  const localSettings = await context.writeStateJson('local/config/settings.json', widgetSettings(fixture.baseUrl));
  const sshProfile = context.pathInState('ssh-target', 'config');
  const sshSettings = await context.writeStateJson('ssh-target/config/settings.json', widgetSettings(fixture.baseUrl));
  const sshCommand = context.pathInState('ssh-target', 'kcoder');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const sshScript = [
    '#!/bin/sh',
    'export KCODER_CONFIG_DIR=' + quote(sshProfile),
    'export XDG_CONFIG_HOME=' + quote(sshProfile),
    'exec ' + quote(binary) + ' --settings-file ' + quote(sshSettings) + ' "$@"',
    '',
  ].join('\n');
  await writeFile(sshCommand, sshScript, { mode: 0o700 });
  await chmod(sshCommand, 0o700);
  const targets = [
    { id: 'local', label: 'Owned widget local', transport: 'local', command: binary, settingsFile: localSettings, workspace },
    { id: 'ssh', label: 'Owned widget ssh', transport: 'ssh', command: sshCommand, workspace,
      host: '127.0.0.1', user: ssh.user, port: ssh.port },
  ];
  const serversFile = await context.writeStateJson('servers.json', targets);
  // Publish the same local configuration root to the Gateway before its Native
  // child receives a frozen storage context. The SSH target owns its remote profile.
  const gateway = await startGateway(context, {
    workspace,
    serversFile,
    kcoderBin: binary,
    env: { ...ssh.gatewayEnv, KCODER_CONFIG_DIR: localProfile },
  });
  const token = await waitForGatewayRpcToken(context, gateway);
  const results = [];
  for (const target of targets) results.push(await exerciseWidgetTarget(context, gateway, target.id, token, workspace));
  if (fixture.requests.length !== 4) throw new Error(`expected exactly four deterministic Provider requests; received ${fixture.requests.length}`);
  await context.writeArtifactJson('widget-target-results.json', { results, actualLoopbackSsh: true, httpGateway: true, deterministicProviderRequests: fixture.requests.length, platformScope: 'managed widget RPC only, no native JS isolation inference' });
  return { passed: true, results };
});
