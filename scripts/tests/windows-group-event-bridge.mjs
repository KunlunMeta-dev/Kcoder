import { spawn } from 'node:child_process';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { callAppTool } from './windows-group-app-mcp.mjs';

const sha = /^[a-f0-9]{40}$/;
export function validateEvent(event, config) {
  if (event.eventVersion !== 1 || event.kind !== 'claude-push' || !sha.test(event.eventId) ||
      event.eventId !== event.commit || !sha.test(event.tree) || event.branch !== config.branch ||
      event.repository !== config.remoteRepository) throw new Error('Unrecognized push event');
  return event;
}

export function eventPrompt(event, config) {
  validateEvent(event, config);
  return `收到用户已授权的 Claude 成功推送事件（事件驱动，不是定时检查）。
eventId=${event.eventId}; pushedCommit=${event.commit}; pushedTree=${event.tree}
入口配置：${config.configPath}; 本机仓库：${config.repository}; 状态：${config.stateRoot}。
先将本事件标为已收到，再继续当前 Windows 测试交接。已有活动轮次则保留其源码和锁，将新事件合并到下一轮；不得重复启动重任务。
空闲时 fetch 一次，只测 origin/${config.branch} 最新的源码提交，跳过 test(windows) 空回执，中间提交合并跳过并记录。进行中收到新推送，本轮跑完再选最新。
采用用户最新快慢段规则：fast=fmt、改动 crate 的既有群聊命令、契约、前端有改动时的 typecheck/Vitest。fast 完成立刻发严格 test(windows): <完整被测SHA> 空提交，正文首段 fenced JSON（receiptVersion1/stage/testedCommit/testedTree/skippedCommits/steps/clippyNewDiagnostics/host/windowsFixCommits/notRun）。然后 slow 补全矩阵、完整 Clippy 对基线新增数、真实 Electron 专门冷启动后各隔离功能用例。fast 失败照实回执，slow 可跳过并注明。忽略、跳过不算通过。不放宽断言时限，不盲目重试，只修已确认 Windows 问题；其余交 Claude。
第五条 GitHub Actions 已由用户取消：不新增、触发或查询 CI 作为门槛，不依据 CI 跳过 Windows 检查。定时 automation 必须保持 PAUSED，不启动 Watch 或 Git 轮询。其他开发目录、配置、已安装版本不动；无强推，不改写已推历史。若重任务异步结束，用完成事件续接本聊天，不能依赖定时唤醒。`;
}

async function readOptional(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function atomicWrite(file, value) {
  const temporary = `${file}.${process.pid}.new`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, file);
}

export async function deliverEvent(event, config, submit = callAppTool) {
  validateEvent(event, config);
  const file = path.join(config.stateRoot, 'events', `${event.eventId}.json`);
  const prior = await readOptional(file);
  if (prior?.status === 'DELIVERED' || prior?.status === 'RECEIVED') return { duplicate: true };
  if (prior) throw new Error(`Event ${event.eventId} has an uncertain prior delivery; reconcile before retrying`);
  const record = { event, status: 'DELIVERY_STARTED', startedAt: new Date().toISOString() };
  await atomicWrite(file, record);
  // A crash after submission must not silently enqueue a second user message.
  const result = await submit({ node: config.node, server: config.appMcpServer, threadId: config.threadId,
    name: 'send_message_to_thread', arguments: { threadId: config.threadId, prompt: eventPrompt(event, config) },
    callId: `kwt-push-${event.eventId}` });
  await atomicWrite(file, { ...record, status: 'DELIVERED', deliveredAt: new Date().toISOString(), receipt: result });
  return { duplicate: false };
}

// SSH can retain a live local process after its remote command has disappeared.
// Application frames, rather than process existence or TCP keepalive, prove that
// the outbox receiver is still running. These deadlines never inspect Git.
export async function receiveStream(child, config, {
  deliver = deliverEvent, onStatus = () => {},
  readyTimeoutMs = 20000, idleTimeoutMs = 45000,
} = {}) {
  const lines = createInterface({ input: child.stdout });
  let ready = false;
  let streamId;
  let timer;
  let finished = false;
  let transportError;
  let deliveryError;
  let pending = Promise.resolve();
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const finish = error => {
    if (finished) return;
    finished = true;
    transportError = error;
    clearTimeout(timer);
    lines.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
    resolveClosed();
  };
  const arm = milliseconds => {
    clearTimeout(timer);
    timer = setTimeout(() => finish(new Error(ready ?
      'SSH receiver stopped sending application heartbeats' :
      'SSH command never confirmed an active outbox receiver')), milliseconds);
  };
  arm(readyTimeoutMs);
  child.once('error', finish);
  child.once('close', (code, signal) => finish(new Error(`SSH stream closed (${code ?? signal})`)));
  child.stdin.on('error', finish);
  lines.on('error', finish);
  lines.on('line', line => {
    if (finished) return;
    try {
      if (line.length > 8192) throw new Error('Oversized stream frame');
      const frame = JSON.parse(line);
      if (frame.streamVersion === 1) {
        if (!['stream-ready', 'stream-heartbeat'].includes(frame.kind) ||
            !/^[a-f0-9]{32}$/.test(frame.streamId) || frame.branch !== config.branch ||
            frame.repository !== config.remoteRepository ||
            (!ready && frame.kind !== 'stream-ready') || (ready && frame.streamId !== streamId)) {
          throw new Error('Unrecognized receiver control frame');
        }
        ready = true;
        streamId = frame.streamId;
        arm(idleTimeoutMs);
        onStatus({ status: frame.kind === 'stream-ready' ? 'STREAM_READY' : 'STREAM_HEARTBEAT',
          pid: child.pid, streamId, remotePid: frame.pid, at: new Date().toISOString() });
        return;
      }
      if (!ready) throw new Error('Push event arrived before receiver readiness');
      const event = validateEvent(frame, config);
      arm(idleTimeoutMs);
      pending = pending.then(async () => {
        if (deliveryError) return;
        try {
          const result = await deliver(event, config);
          onStatus({ status: 'EVENT_DELIVERED', eventId: event.eventId, ...result,
            at: new Date().toISOString() });
          if (!finished && child.stdin.writable) {
            child.stdin.write(JSON.stringify({ ack: event.eventId }) + '\n');
          }
        } catch (error) {
          deliveryError = error;
          finish(error);
        }
      });
    } catch (error) { finish(Object.assign(error, { fatalProtocol: true })); }
  });
  await closed;
  // A transport loss must not race an in-flight app submission. Its retained
  // delivery receipt decides whether reconnect may acknowledge or must stop.
  await pending;
  if (deliveryError) throw Object.assign(deliveryError, { fatalDelivery: true });
  throw transportError;
}

export async function runBridge(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.configPath = path.resolve(configPath);
  if (!/^[\w.@-]+$/.test(config.sshHost) || !/^\/[\w/.-]+$/.test(config.remoteProgram) ||
      !/^\/[\w/.-]+$/.test(config.remoteConfig)) throw new Error('Unsafe SSH configuration');
  if (!process.env.CODEX_APP_TOOLS_PIPE_PATH) throw new Error('Start from the desktop app MCP environment');
  await mkdir(path.join(config.stateRoot, 'events'), { recursive: true });
  const guard = createServer(socket => socket.end());
  const identity = createHash('sha256').update(path.resolve(config.stateRoot)).digest('hex').slice(0, 24);
  await new Promise((resolve, reject) => {
    guard.once('error', reject);
    guard.listen(`\\\\.\\pipe\\kwt-events-${identity}`, resolve);
  });
  let child;
  let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; child?.kill(); guard.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    let backoff = 1000;
    while (!stopping) {
      child = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', config.sshHost,
        'python3', config.remoteProgram, 'stream', '--config', config.remoteConfig],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
      console.log(JSON.stringify({ status: 'TRANSPORT_STARTED', pid: child.pid, at: new Date().toISOString() }));
      try {
        await receiveStream(child, config, { onStatus: status => {
          console.log(JSON.stringify(status));
          if (status.status === 'STREAM_READY') backoff = 1000;
        } });
      } catch (error) {
        if (error.fatalDelivery || error.fatalProtocol) throw error;
        console.error(JSON.stringify({ status: 'TRANSPORT_LOST', error: error.message,
          pid: child.pid, at: new Date().toISOString() }));
      } finally { child.kill(); }
      if (!stopping) {
        // This reconnects only a broken authenticated event transport. It never
        // fetches/checks Git or wakes a model without an actual outbox event.
        console.error('SSH event transport closed; reconnecting without checking Git');
        await new Promise(resolve => setTimeout(resolve, backoff));
        backoff = Math.min(backoff * 2, 30000);
      }
    }
  } finally { stop(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runBridge(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
