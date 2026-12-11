import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { callAppTool } from './windows-group-app-mcp.mjs';

export async function notifyStage(config, plan, runDirectory, stage, submit = callAppTool) {
  if (!['fast', 'slow', 'host-prepare'].includes(stage) || !/^[a-f0-9]{40}$/.test(plan.testedCommit) ||
      !/^[a-f0-9]{40}$/.test(plan.testedTree)) throw new Error('Invalid continuation identity');
  const file = path.join(runDirectory, 'continuation.json');
  let prior;
  try { prior = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (prior && (prior.testedCommit !== plan.testedCommit || prior.testedTree !== plan.testedTree || prior.stage !== stage)) throw new Error('Prior continuation source/stage mismatch');
  if (prior?.status === 'DELIVERED') return prior;
  if (prior) throw new Error('Prior continuation outcome is uncertain; reconcile before retrying');
  let worker = null;
  try { worker = JSON.parse(await readFile(path.join(runDirectory, stage === 'host-prepare' ? 'host-result.json' : 'status.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (worker && (worker.commit !== plan.testedCommit || worker.tree !== plan.testedTree)) throw new Error('Worker continuation source mismatch');
  const runId = path.basename(runDirectory);
  const record = { status: 'DELIVERY_STARTED', runId, stage, testedCommit: plan.testedCommit,
    testedTree: plan.testedTree, at: new Date().toISOString() };
  await writeFile(file, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 });
  const results = worker?.results?.map(({ id, status, seconds }) => ({ id, status, seconds })) || [];
  const prompt = `继续用户授权、由 Claude 推送启动的同一 Windows 轮次。此消息来自本轮 stage runner 退出后的单次完成事件，不是定时 Git 检查。
run=${runId}; stage=${stage}; testedCommit=${plan.testedCommit}; testedTree=${plan.testedTree}; runDirectory=${runDirectory}
workerState=${worker?.state || worker?.status || 'UNKNOWN'}; results=${JSON.stringify(results)}
先核对实际 status.json、日志、controller.lock 及 worker 子进程；UNKNOWN、running 或 transport 中断不能当作工作已完成，必须对账，不能盲目重跑。
若 fast 完成，立即生成并推送 strict test(windows): <完整被测 SHA> 的 JSON-first fast 回执，再继续固定源码的 slow。
若 slow 矩阵完成，先核对 Config 与完整 Clippy 基线新增数；按既有用户授权，仅有旧 Clippy/已确认基线失败时继续实际 Electron 验收。先单独跑新 Native 的 startup suite，记录 group-startup-entry.json.visibleAfterMs，再用同一二进制各自隔离地跑 create/flow/close/auto-adopt、来源会话、agent 交接与 R5 核对。全部如实写入同一个 SHA 的 slow JSON 回执。缺失、忽略、跳过都不算通过。
若 stage=host-prepare，这是内部构建完成续接，Git 回执仍只用 fast/slow。核对 host-result.json 为 PREPARED、源码匹配、构建子进程和锁已释放；UNKNOWN、RUNNING 或失败不能当成构建成功。随后导出并核对本轮构建的 Native、renderer、supervisor/addon 与源码证据，安装进本轮独立候选目录。不要先运行 Native 的 help 或其他探针：第一次执行必须是 startup suite。然后各功能用例使用同一已启动过的二进制及独立 Electron/目录/端口，保留失败现场，将实机结果并入本轮完整 slow 回执。
只修确定 Windows 平台问题，其余交 Claude，不改产品语义、权限或格式，不放宽时限，不盲目重试。快失败可明确跳过 slow。第五条 GitHub Actions 已取消，定时 automation 保持 PAUSED，不启动 Watch。新源码事件等当前轮次完成后合并选最新，不并行另开重任务。`;
  const receipt = await submit({ node: config.node, server: config.appMcpServer, threadId: config.threadId,
    name: 'send_message_to_thread', arguments: { threadId: config.threadId, prompt }, callId: `kwt-stage-${runId}` });
  const delivered = { ...record, status: 'DELIVERED', receipt };
  await writeFile(file + '.new', JSON.stringify(delivered, null, 2));
  await rename(file + '.new', file);
  return delivered;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [configFile, planFile, runDirectory, stage] = process.argv.slice(2);
  Promise.all([readFile(configFile, 'utf8'), readFile(planFile, 'utf8')])
    .then(([config, plan]) => notifyStage(JSON.parse(config), JSON.parse(plan), runDirectory, stage))
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
