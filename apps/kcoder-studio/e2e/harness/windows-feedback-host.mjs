// Electron entry for windows-feedback. All paths belong to the parent RunContext.
import { app, BrowserWindow, session, WebContentsView } from 'electron';
import { createStartupWindow } from '../../desktop/startup-window.mjs';
import { execFile } from 'node:child_process';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { enableWindowsWorkbenchAccessibility } from '../../desktop/windows-profile-startup.mjs';

const profile = process.env.KCODER_FEEDBACK_PROFILE;
const output = process.env.KCODER_FEEDBACK_RESULT;
const url = new URL(process.env.KCODER_FEEDBACK_URL);
if (process.platform !== 'win32' || url.hostname !== '127.0.0.1' || !profile || !output) {
  throw new Error('Invalid isolated Windows host');
}
app.disableHardwareAcceleration();
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const report = { electron: process.versions.electron, automation: {}, crashes: 0 };
app.on('render-process-gone', () => { report.crashes++; });
app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'crashed' || details.reason === 'oom') report.crashes++;
});

async function automation(win) {
  const handle = win.getNativeWindowHandle().readBigUInt64LE().toString();
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $root=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][long]${handle})
    if($root.Current.ProcessId -ne ${process.pid}) { throw 'Unexpected window owner' }
    $list=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition)
    $counts=@{nodes=$list.Count;buttons=0;editable=0;documents=0;named=0;session=(Get-Process -Id $PID).SessionId}
    foreach($node in $list){
      try {
        $info=$node.Current
        if($info.Name) { $counts.named++ }
        if($info.ControlType -eq [System.Windows.Automation.ControlType]::Button) { $counts.buttons++ }
        if($info.ControlType -eq [System.Windows.Automation.ControlType]::Edit) { $counts.editable++ }
        if($info.ControlType -eq [System.Windows.Automation.ControlType]::Document) { $counts.documents++ }
      } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
    $counts | ConvertTo-Json -Compress`;
  const { stdout } = await promisify(execFile)(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15000, maxBuffer: 16384 });
  return JSON.parse(stdout.trim());
}

async function run() {
  await app.whenReady();
  enableWindowsWorkbenchAccessibility(app);
  report.accessibility = app.isAccessibilitySupportEnabled();
  const win = new BrowserWindow({ width: 1440, height: 900, show: false, title: 'KCoder Studio',
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#ffffff', symbolColor: '#1a1c1f', height: 40 },
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
  });
  const view = win.webContents;
  view.setWindowOpenHandler(() => ({ action: 'deny' }));
  view.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  view.session.webRequest.onBeforeRequest(({ url: address }, reply) => {
    const request = new URL(address);
    reply({ cancel: ['http:', 'https:', 'ws:', 'wss:'].includes(request.protocol) && request.host !== url.host });
  });
  const evaluate = script => view.executeJavaScript(script);
  const waitForHome = async () => {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (await evaluate('Boolean(document.querySelector(\'[data-testid="chat-message-input"]\'))')) return;
      await delay(125);
    }
    report.view = await evaluate(`({
      ids: [...document.querySelectorAll('[data-testid]')].slice(0, 24).map(node => node.dataset.testid),
      alerts: [...document.querySelectorAll('[role=alert]')].length,
    })`);
    throw new Error('Workbench composer unavailable');
  };
  const originalViews = win.contentView.children;
  const startup = createStartupWindow({ window: win, session, WebContentsView, locale: 'zh-CN' });
  try {
    await Promise.all([startup.ready, view.loadURL(url.href)]);
    await waitForHome();
  } finally {
    startup.dispose();
  }
  report.startupOverlayClosed = win.contentView.children.length === originalViews.length &&
    originalViews.every(item => win.contentView.children.includes(item));
  await delay(1100);
  report.automation.initial = await automation(win);
  win.minimize();
  await delay(600);
  report.minimized = win.isMinimized();
  win.restore();
  await delay(800);
  report.restored = !win.isMinimized() && win.isVisible();
  await waitForHome();
  report.automation.restored = await automation(win);
  const targets = ['experts', 'channels', 'task-workspace', 'automations', 'workflows', 'group-chat', 'knowledge', 'knowledge-hub', 'plugins'];
  for (const target of [...targets, 'runtime-search']) {
    const selector = '[data-testid="desktop-sidebar"] [data-testid="' + target + '-button"]';
    const clicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.getClientRects().length);
      if (!button || button.disabled) return false;
      button.focus(); button.click(); return true;
    })()`);
    if (!clicked) throw new Error('Navigation control unavailable: ' + target);
    await delay(650);
    if (target === 'runtime-search') {
      view.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      view.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    }
  }
  await evaluate(`history.pushState({}, '', '/'); window.dispatchEvent(new PopStateEvent('popstate')); true`);
  await waitForHome();
  await delay(1400);
  report.automation.afterNavigation = await automation(win);
  await evaluate(`document.querySelector('[data-testid="chat-message-input"]').focus()`);
  await view.insertText('WINDOWS_OWNED_PROMPT');
  const until = async (expression, label) => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return;
      await delay(100);
    }
    throw new Error(label);
  };
  await until(`document.querySelector('[data-testid="send-message-button"]')?.disabled === false`, 'Composer not ready');
  await evaluate(`document.querySelector('[data-testid="send-message-button"]').click()`);
  await until(`[...document.querySelectorAll('[data-testid="message-assistant"]')].some(node => node.innerText.includes('WINDOWS_FUNCTIONAL_REPLY'))`,
    'Missing owned reply');
  report.reply = true;
  report.automation.afterReply = await automation(win);
}
// Electron emits ready after entry module evaluation. Never hold module
// evaluation open awaiting that event.
void run().catch(error => {
  report.error = String(error.message).split('\n')[0].slice(0, 140);
}).finally(async () => {
  await writeFile(output + '.partial', JSON.stringify(report));
  await rename(output + '.partial', output);
  app.exit(report.error ? 1 : 0);
});
