import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Use the installed app's MCP server, retaining its normal host checks. Do not
// access Codex databases, synthesize desktop input, or create another chat.
export async function callAppTool({ node, server, threadId, name, arguments: args, callId }) {
  if (!['read_thread', 'send_message_to_thread'].includes(name)) throw new Error('Unsupported app operation');
  if (!process.env.CODEX_APP_TOOLS_PIPE_PATH) throw new Error('App MCP IPC environment is unavailable');
  const child = spawn(node, [server], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 0;
  let diagnostics = '';
  const lines = createInterface({ input: child.stdout });
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-2000); });
  const rejectPending = error => { for (const entry of pending.values()) entry.reject(error); pending.clear(); };
  child.on('error', rejectPending);
  child.on('exit', code => rejectPending(new Error(`App MCP ended (${code}); reconcile any submitted call before retrying. ${diagnostics}`)));
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    } catch (error) { rejectPending(error); }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const timer = setTimeout(() => {
    rejectPending(new Error('App MCP timed out; the delivery outcome may be unknown. Do not blindly replay.'));
    child.kill();
  }, 45000);
  try {
    await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'kwt-push-events', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const catalog = await request('tools/list', {});
    if (!catalog.tools.some(tool => tool.name === name)) throw new Error('App does not expose the requested operation');
    const result = await request('tools/call', {
      name, arguments: args,
      _meta: { 'openai/threadId': threadId, 'openai/toolCallId': callId },
    });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result;
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}
