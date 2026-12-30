// Run with Bun against an isolated archive of Agent Swarm. Only the
// authenticated user MCP handler is mounted. No worker or channel is started.
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { strict as assert } from 'node:assert';

// Keep the private control pipe independent of schema migration diagnostics.
console.log = console.info = console.debug = console.error;
const root = process.argv[2];
const source = (name: string) =>
  import(pathToFileURL(resolve(root, 'src', name)).href);
const db = await source('be/db.ts');
const users = await source('be/users.ts');
const { handleMcpUser } = await source('http/mcp-user.ts');
const transports = Object.create(null);
const sessions = Object.create(null);
const actor = { kind: 'operator', id: 'local-fixture' };

async function main() {
  db.initDb(resolve('owned.sqlite'));
  const lead = await db.createAgent({
    name: 'Isolated Lead',
    isLead: true,
    status: 'idle',
  });
  const primary = await db.createUser({ name: 'Local operator' });
  const other = await db.createUser({ name: 'Other operator' });
  const token = await users.mintToken(primary.id, 'local-tests', actor);
  const peer = await users.mintToken(other.id, 'other-tests', actor);
  const server = createServer(async (req, res) => {
    if (!(await handleMcpUser(req, res, transports, sessions))) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => done());
  });
  // Only pipe the disposable fixture identity to the parent test. Neither
  // headers nor client-provided task content are printed to a test log.
  const output = (data: object) =>
    process.stdout.write('kcoder-fixture ' + JSON.stringify(data) + '\n');
  output({
    port: (server.address() as { port: number }).port,
    owner: token.plaintext,
    peer: peer.plaintext,
  });
  const reader = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of reader) {
      if (line === 'close') break;
      const tasks = await db.getDbClient().query('SELECT id FROM agent_tasks');
      assert.equal(tasks.length, 1);
      const task = await db.getTaskById(tasks[0].id);
      assert.equal(task.agentId, lead.id);
      assert.equal(task.requestedByUserId, primary.id);
      if (line === 'complete') {
        assert.equal(task.status, 'pending');
        assert.equal((await db.startTask(task.id))?.status, 'in_progress');
        await db.completeTask(task.id, 'LOCAL_FIXTURE_VERIFIED');
      } else if (line === 'revoke') {
        assert.equal(task.status, 'completed');
        await users.revokeToken(token.tokenId, actor);
      } else if (line !== 'count') throw Error('invalid_control');
      output({ step: line, tasks: tasks.length });
    }
  } finally {
    reader.close();
    for (const transport of Object.values(transports))
      await (transport as { close(): Promise<void> }).close();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await db.closeDb();
  }
}

try {
  await main();
  process.exit(0);
} catch {
  process.stderr.write('Swarm user fixture failed\n');
  process.exit(1);
}
