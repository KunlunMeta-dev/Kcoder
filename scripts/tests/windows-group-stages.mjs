import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const matrixIds = ['01-fmt', '02-clippy', '03-config', '04-tools', '05-types',
  '06-state', '07-engine', '08-engine-lib', '09-cli', '10-contracts', '11-typecheck', '12-vitest'];
const crateSteps = { kcoder_config: ['03-config'], kcoder_tools: ['04-tools'],
  kcoder_types: ['05-types'], kcoder_state: ['06-state'],
  kcoder_engine: ['07-engine', '08-engine-lib'], kcoder_cli: ['09-cli'] };
const states = new Set(['PASS', 'FAIL', 'NOT_RUN', 'SKIPPED']);
const sha = /^[a-f0-9]{40}$/;
const cleanText = text => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();

export function partitionSteps(changedPaths, initial = false) {
  const changed = new Set(changedPaths.map(file => file.replaceAll('\\', '/').split('/').slice(0, 2).join('/')));
  const rust = Object.entries(crateSteps).filter(([crate]) => initial || changed.has('crates/' + crate)).flatMap(([, ids]) => ids);
  const frontend = initial || changedPaths.some(file => /^(apps\/kcoder-studio\/(renderer|shared)\/)/.test(file.replaceAll('\\', '/')));
  const fast = ['01-fmt', ...rust, '10-contracts', ...(frontend ? ['11-typecheck', '12-vitest'] : [])];
  // Clippy retains the full original scope and runs after the uncovered matrix.
  const slow = matrixIds.filter(id => id !== '02-clippy' && !fast.includes(id)).concat('02-clippy');
  return { fast, slow };
}

export function selectLatestSource(commits, ownedFixes = []) {
  const sources = commits.filter(commit => !ownedFixes.includes(commit.sha) &&
    !(commit.empty && commit.title.startsWith('test(windows):')));
  if (!sources.length) throw new Error('No source commit in fetched history');
  return sources[0];
}

export function createPlan(repository, branch, previousCommit, ownedFixes = []) {
  if (!/^[\w/-]+$/.test(branch) || (previousCommit && !sha.test(previousCommit))) throw new Error('Invalid source identity');
  // This is an explicit event/round boundary, never a recurring Git check.
  git(repository, '-c', 'credential.helper=', 'fetch', 'origin', branch);
  const history = git(repository, 'log', '-1000', '--format=%H%x09%T%x09%s', `origin/${branch}`)
    .split('\n').filter(Boolean).map(line => {
      const [commit, tree, ...title] = line.split('\t');
      const subject = title.join('\t');
      const empty = subject.startsWith('test(windows):') && !git(repository, 'diff-tree', '--no-commit-id', '--name-only', '-r', commit);
      return { sha: commit, tree, title: subject, empty };
    });
  const latest = selectLatestSource(history, ownedFixes);
  if (previousCommit) git(repository, 'merge-base', '--is-ancestor', previousCommit, latest.sha);
  const changedPaths = previousCommit
    ? git(repository, 'diff', '--name-only', previousCommit, latest.sha).split('\n').filter(Boolean)
    : git(repository, 'ls-tree', '-r', '--name-only', latest.sha).split('\n').filter(Boolean);
  const previousIndex = history.findIndex(commit => commit.sha === previousCommit);
  const skippedCommits = history.slice(0, previousIndex < 0 ? history.length : previousIndex)
    .filter(commit => commit.sha !== latest.sha && !commit.empty && !ownedFixes.includes(commit.sha))
    .map(commit => commit.sha.slice(0, 9));
  return { planVersion: 1, testedCommit: latest.sha, testedTree: latest.tree, previousCommit: previousCommit || null,
    skippedCommits, changedPaths, ...partitionSteps(changedPaths, !previousCommit), githubActions: 'DISABLED_BY_USER' };
}

export function parseFailure(stdout, stderr) {
  stdout = cleanText(stdout);
  stderr = cleanText(stderr);
  const compiler = stderr.match(/(?:^|\n)(error(?:\[E\d+\])?: [^\n]+)\n(?:[^\n]*\n){0,3}?\s*-->\s*([^\n]+)/);
  if (compiler) return { failedTests: [], firstError: Array.from(`${compiler[2].trim()}: ${compiler[1]}`).slice(0, 300).join('') };
  const failedTests = [...stdout.matchAll(/^test (.+) \.\.\. FAILED\s*$/gm)].map(match => match[1]);
  const panic = stderr.match(/panicked at ([^\n]+):\n([^\n]+)/);
  const runtimeError = stderr.match(/^Error: [^\n]+/m);
  const first = runtimeError && (!panic || runtimeError.index < panic.index) ? runtimeError[0] : panic ? `${panic[1]}: ${panic[2]}` :
    stderr.match(/^error[^\n]*/m)?.[0] || stdout.match(/^.*(?:FAIL|failed).*/m)?.[0] || 'Command failed; inspect retained logs';
  return { failedTests, firstError: Array.from(first).slice(0, 300).join('') };
}

export function diagnosticKeys(log) {
  const keys = new Set();
  let header;
  for (const line of cleanText(log).split(/\r?\n/)) {
    if (/^error(?:\[.*?\])?: /.test(line)) header = line;
    const location = line.match(/^\s*-->\s*(crates[\\/].*?):\d+:\d+/);
    if (header && location) {
      keys.add(header + ' --> ' + location[1].replaceAll('\\', '/').toLowerCase());
      header = null;
    }
  }
  return keys;
}

export function countNewDiagnostics(log, baselineIndex) {
  const old = new Set(baselineIndex.split(/\r?\n/).filter(Boolean).map(line =>
    line.replace(/:\d+:\d+$/, '').replaceAll('\\', '/').replace(/( --> )(.*)/, (_, arrow, file) => arrow + file.toLowerCase())));
  return [...diagnosticKeys(log)].filter(key => !old.has(key)).length;
}

export function receiptMessage(summary, details = '') {
  if (summary.receiptVersion !== 1 || !['fast', 'slow'].includes(summary.stage) ||
      !sha.test(summary.testedCommit) || !sha.test(summary.testedTree)) throw new Error('Invalid receipt identity');
  if (!summary.steps.every(step => states.has(step.status) && (!step.firstError || Array.from(step.firstError).length <= 300)) ||
      !states.has(summary.host.status) || !Object.values(summary.host.suites).every(status => states.has(status))) throw new Error('Invalid receipt status');
  if ((summary.stage === 'fast' && summary.clippyNewDiagnostics !== null) ||
      !Array.isArray(summary.notRun) || !Array.isArray(summary.windowsFixCommits) || !Array.isArray(summary.skippedCommits)) throw new Error('Invalid stage summary');
  return `test(windows): ${summary.testedCommit}\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n\n${details}\n`;
}

async function optionalText(file) {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

export async function summarizeStage(plan, stage, runDirectory, baselineIndex, host = null) {
  if (!['fast', 'slow'].includes(stage)) throw new Error('Invalid stage');
  const status = JSON.parse(await readFile(path.join(runDirectory, 'status.json'), 'utf8'));
  if (status.commit !== plan.testedCommit || status.tree !== plan.testedTree) throw new Error('Worker evidence/source mismatch');
  const notRun = [];
  const steps = [];
  const details = [`Worker run ${status.runId}, commit ${status.commit}, tree ${status.tree}.`,
    `Environment: ${JSON.stringify(status.environment)}.`, 'GitHub Actions disabled by user; Windows checks are not skipped based on CI.'];
  let clippyNewDiagnostics = null;
  for (const id of plan[stage]) {
    const entry = status.results.find(result => result.id === id);
    if (!entry) {
      steps.push({ id, status: 'NOT_RUN', seconds: 0 });
      notRun.push(`${id}: no completed worker evidence`);
      continue;
    }
    const stdout = await optionalText(path.join(runDirectory, id + '.stdout.log'));
    const stderr = await optionalText(path.join(runDirectory, id + '.stderr.log'));
    const step = { id, status: entry.status, seconds: entry.seconds };
    if (entry.status === 'FAIL') Object.assign(step, parseFailure(stdout, stderr));
    steps.push(step);
    details.push(`\n${entry.status}: ${entry.command} [exit=${entry.exitCode}; seconds=${entry.seconds}]`);
    if (entry.status === 'FAIL') {
      for (const [name, log] of [['stdout', stdout], ['stderr', stderr]]) {
        const lines = cleanText(log).split(/\r?\n/);
        details.push(`${name}:`, ...lines.slice(0, 12), '[...]', ...lines.slice(-45));
      }
    } else {
      details.push(...cleanText(stdout).split(/\r?\n/).filter(line => /test result:|Test Files|Tests\s+\d+/.test(line)));
    }
    const omissions = cleanText(stdout + '\n' + stderr).split(/\r?\n/).filter(line =>
      /[1-9]\d* ignored|[1-9]\d* filtered out|\bskip(?:ped|ping)?\b|developer mode|symlink.*privilege/i.test(line));
    notRun.push(...omissions.map(line => `${id}: ${line.trim()}`));
    if (id === '02-clippy') {
      if (!baselineIndex) notRun.push('Clippy baseline unavailable; new diagnostic count is unknown');
      else clippyNewDiagnostics = countNewDiagnostics(stderr, baselineIndex);
    }
  }
  const missingHost = { status: 'NOT_RUN', startupVisibleAfterMs: null,
    suites: { create: 'NOT_RUN', flow: 'NOT_RUN', close: 'NOT_RUN', autoAdopt: 'NOT_RUN', fromConversation: 'NOT_RUN', agentHandoff: 'NOT_RUN', r5Ui: 'NOT_RUN' } };
  if (host && (host.testedCommit !== plan.testedCommit || host.testedTree !== plan.testedTree)) throw new Error('Host evidence/source mismatch');
  if (!host) notRun.push(stage === 'fast' ? 'Host is deferred to slow stage' : 'Host: no source-matching acceptance evidence provided');
  const summary = { receiptVersion: 1, stage, testedCommit: plan.testedCommit, testedTree: plan.testedTree,
    skippedCommits: plan.skippedCommits, steps, clippyNewDiagnostics, host: host?.host || missingHost,
    windowsFixCommits: [], notRun };
  return { summary, message: receiptMessage(summary, details.join('\n')) };
}

async function main() {
  const [mode, repository, input, output, extra, stage] = process.argv.slice(2);
  if (mode === 'plan') {
    const plan = createPlan(repository, input, extra || null);
    await writeFile(output, JSON.stringify(plan, null, 2) + '\n');
    console.log(JSON.stringify(plan));
  } else if (mode === 'summary') {
    const plan = JSON.parse(await readFile(input, 'utf8'));
    const result = await summarizeStage(plan, stage, repository, await optionalText(extra));
    await writeFile(output, result.message);
    console.log(JSON.stringify(result.summary));
  } else throw new Error('Use plan <repo> <branch> <output> [previous SHA], or summary <run-dir> <plan> <message> <baseline-index> <fast|slow>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
