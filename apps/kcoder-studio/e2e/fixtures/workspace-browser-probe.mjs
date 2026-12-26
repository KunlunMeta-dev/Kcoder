import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow, WebContentsView, Menu, ipcMain, session, clipboard } from 'electron';
import { registerWorkspaceBrowser } from '../../desktop/workspace-browser.mjs';

const { origin, page, profile, result } = JSON.parse(
  await readFile(process.argv.find((arg) => arg.startsWith('--owned-config=')).slice(15), 'utf8'),
);
app.setPath('userData', profile);
app
  .whenReady()
  .then(async () => {
    const window = new BrowserWindow({
      width: 900,
      height: 640,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: fileURLToPath(new URL('../../desktop/menu-preload.cjs', import.meta.url)),
        additionalArguments: ['--kcoder-workspace-browser'],
      },
    });
    const stop = registerWorkspaceBrowser({
      window,
      ipcMain,
      session,
      WebContentsView,
      Menu,
      clipboard,
      getOrigin: () => origin,
    });
    const owner = (code) => window.webContents.executeJavaScript(code);
    const request = (data) =>
      owner(
        'window.kcoderDesktopHost.workspaceBrowser.command(' + JSON.stringify({ id: 'owned', ...data }) + ')',
      );
    const until = async (fn) => {
      for (let i = 0; i < 160; i++) {
        if (await fn()) return;
        await delay(40);
      }
      throw new Error('timed out');
    };
    const report = { electron: process.versions.electron };
    try {
      report.step = 'open';
      await window.loadURL(origin);
      await owner('window.kcoderDesktopHost.workspaceBrowser.subscribe(s=>window.latest=s);true');
      await assert.rejects(request({ action: 'open', url: origin }));
      await request({ action: 'open', url: page + '/' });
      const bounds = { action: 'bounds', x: 350, y: 100, width: 480, height: 420 };
      await request(bounds);
      const contents = () => window.contentView.children[0]?.webContents;
      await until(() => contents()?.getTitle() === 'Owned page');
      const first = contents();
      assert.equal(await first.executeJavaScript('typeof window.kcoderDesktopHost'), 'undefined');
      assert.notEqual(first.session, window.webContents.session);
      const firstId = await owner('window.latest.selected');
      report.step = 'input';
      const keys = (...args) => execFileSync('xdotool', args, { timeout: 3000 });
      const visible = () => keys('search', '--onlyvisible', '--name', '.').toString().trim().split('\n');
      const choosePath = async (previous, path) => {
        // This is the run's isolated X11 display. No window manager is present
        // to focus GTK's modal file picker or activate its default button.
        const chooser = () => visible().find(id => !previous.has(id));
        await until(chooser);
        const pickerId = chooser();
        keys('windowfocus', '--sync', pickerId);
        await delay(250);
        keys('key', 'ctrl+l');
        await delay(150);
        keys('key', 'ctrl+a');
        keys('type', '--delay', '2', path);
        await delay(300);
        const geometry = keys('getwindowgeometry', '--shell', pickerId).toString();
        const width = Number(/WIDTH=(\d+)/.exec(geometry)[1]), height = Number(/HEIGHT=(\d+)/.exec(geometry)[1]);
        keys('mousemove', '--window', pickerId, String(width - 46), String(height - 24), 'click', '1');
        await until(() => !visible().includes(pickerId));
        keys('windowfocus', '--sync', String(window.getNativeWindowHandle().readUInt32LE(0)));
      };
      keys('windowfocus', '--sync', String(window.getNativeWindowHandle().readUInt32LE(0)));
      first.focus();
      await first.executeJavaScript('document.querySelector("input").focus()');
      await first.insertText('输入测试');
      assert.equal(await first.executeJavaScript('draft.value'), '输入测试');
      report.step = 'copy';
      await until(() => first.executeJavaScript('document.hasFocus() && document.activeElement===draft'));
      await first.executeJavaScript('draft.select()');
      await until(() => first.executeJavaScript('draft.selectionStart===0 && draft.selectionEnd===4'));
      keys('key', 'ctrl+c');
      await until(() => clipboard.readText() === '输入测试');
      report.step = 'paste';
      await first.executeJavaScript('draft.value=""');
      keys('key', 'ctrl+v');
      await until(() => first.executeJavaScript('draft.value==="输入测试"'));
      report.step = 'copy-link';
      const originPosition = window.getContentBounds();
      const rect = await first.executeJavaScript('next.getBoundingClientRect().toJSON()');
      keys('mousemove', String(originPosition.x + bounds.x + Math.round(rect.x) + 4),
        String(originPosition.y + bounds.y + Math.round(rect.y) + 4), 'click', '3');
      await delay(200);
      keys('key', 'Down', 'Down', 'Return');
      await until(() => clipboard.readText() === page + '/second');
      report.step = 'popup';
      await first.executeJavaScript('document.querySelector("#next").click()', true);
      await until(() => contents() !== first && contents()?.getURL() === page + '/second');
      const second = contents();
      assert.equal(second.session, first.session);
      assert.equal(await second.executeJavaScript('document.referrer'), page + '/');
      assert.equal(await second.executeJavaScript('window.opener===null'), true);
      report.step = 'tab-shortcuts';
      second.focus();
      keys('key', 'ctrl+Tab');
      await until(() => contents() === first);
      keys('key', 'ctrl+9');
      await until(() => contents() === second);
      keys('key', 'ctrl+1');
      await until(() => contents() === first);
      assert.equal(contents(), first);
      assert.equal(await first.executeJavaScript('draft.value'), '输入测试');
      report.step = 'zoom';
      keys('key', 'ctrl+equal');
      await until(() => Math.round(first.getZoomFactor() * 100) === 110);
      keys('key', 'ctrl+0');
      await until(() => Math.round(first.getZoomFactor() * 100) === 100);
      report.step = 'post';
      await first.executeJavaScript('submitInfo.requestSubmit()', true);
      await until(() => first.getURL() === page + '/submitted' && !first.isLoading());
      assert.equal(await first.executeJavaScript('document.querySelector("output")?.textContent'), 'Accepted');
      await request({ action: 'back', tab: firstId });
      await until(() => first.getURL() === page + '/' && !first.isLoading());
      report.step = 'history';
      await request({ action: 'navigate', tab: firstId, url: page + '/history' });
      await until(() => first.getURL() === page + '/history' && !first.isLoading());
      first.focus();
      keys('key', 'alt+Left');
      await until(() => first.getURL() === page + '/' && !first.isLoading());
      keys('key', 'alt+Right');
      await until(() => first.getURL() === page + '/history' && !first.isLoading());
      await request({ action: 'back', tab: firstId });
      await until(() => first.getURL() === page + '/' && !first.isLoading());
      report.step = 'download';
      window.focus();
      const file = join(profile, 'sample.txt');
      first.session.once('will-download', (_event, item) => item.setSavePath(file));
      await first.executeJavaScript('document.querySelector("#save").click()', true);
      await until(async () => (await readFile(file, 'utf8').catch(() => '')) === 'sample download');
      report.step = 'native-file-picker';
      first.focus();
      assert.equal(await first.executeJavaScript('choose.files.length'), 0);
      const existing = new Set(visible());
      await first.executeJavaScript('choose.click()', true);
      await choosePath(existing, file);
      await until(() => first.executeJavaScript('choose.files.length===1'));
      assert.equal(await first.executeJavaScript('choose.files[0].text()'), 'sample download');
      report.step = 'print-dialog';
      const beforePrint = new Set(visible());
      first.focus();
      keys('key', 'ctrl+p');
      await delay(250);
      keys('key', 'Down', 'Down', 'Return');
      const pdfPath = join(profile, 'page.pdf');
      await choosePath(beforePrint, pdfPath);
      await until(async () => (await readFile(pdfPath).catch(() => null))?.subarray(0, 5).toString() === '%PDF-');
      report.step = 'hide';
      await request({ action: 'hide' });
      assert.equal(window.contentView.children.length, 0);
      await request({ action: 'clear' });
      await until(() => owner('window.latest.command==="cleared" && !window.latest.tabs.length'));
      await until(() => first.isDestroyed() && second.isDestroyed());
      report.step = 'document';
      await request({
        action: 'document',
        html: `<title>Local</title><button onclick="this.innerText=42">Go</button><script>window.ready=true</script>
          <form id="inline" onsubmit="event.preventDefault();this.dataset.answer=this.elements.q.value">
            <input name="q" required value="表单交互">
          </form>
          <form id="outbound" method="post" action="${page}/blocked"></form>
          <button id="exportJson" onclick="save('example.json')">Export</button>
          <script>
          function save(name) {
            const link = document.createElement('a');
            link.href = URL.createObjectURL(new Blob(['{"sample":1}'], {type:'application/json'}));
            link.download = name;
            link.click();
          }
          </script>`,
      });
      await request(bounds);
      await until(() => contents()?.getTitle() === 'Local');
      assert.equal(await contents().executeJavaScript('window.ready'), true);
      assert.equal(
        await contents().executeJavaScript(
          'document.querySelector("button").click();document.querySelector("button").innerText',
        ),
        '42',
      );
      assert.equal(
        await contents().executeJavaScript('fetch(' + JSON.stringify(page) + ').then(()=>true,()=>false)'),
        false,
      );
      report.step = 'local-form';
      const local = contents();
      const initial = local.getURL();
      assert.equal(await local.executeJavaScript('inline.requestSubmit();inline.dataset.answer'), '表单交互');
      const blocked = await local.executeJavaScript(`new Promise(resolve => {
        document.addEventListener('securitypolicyviolation', e => resolve(e.effectiveDirective), { once:true });
        outbound.requestSubmit();
        setTimeout(() => resolve(null), 1000);
      })`);
      assert.equal(blocked, 'form-action');
      assert.equal(local.getURL(), initial);
      report.step = 'local-export';
      const saves = [];
      local.session.on('will-download', (event, item) => {
        saves.push({ blocked: event.defaultPrevented, gesture: item.hasUserGesture(), type: item.getMimeType(),
          size: item.getTotalBytes(), name: item.getFilename(), chain: item.getURLChain().length,
          dialog: item.getSaveDialogOptions().defaultPath });
        report.exports = saves;
      });
      await local.executeJavaScript('save("auto.json")');
      await until(() => saves.length === 1);
      assert.equal(saves[0].blocked, true);
      assert.equal(saves[0].gesture, false);
      await local.executeJavaScript('save("unsafe.cmd")', true);
      await until(() => saves.length === 2);
      assert.equal(saves[1].blocked, true);
      report.step = 'export-click';
      const exportButton = await local.executeJavaScript('exportJson.getBoundingClientRect().toJSON()');
      const at = window.getContentBounds();
      const beforeSave = new Set(visible());
      keys('mousemove', String(at.x + bounds.x + Math.round(exportButton.x) + 8),
        String(at.y + bounds.y + Math.round(exportButton.y) + 8), 'click', '1');
      await until(() => saves.length === 3);
      assert.equal(saves[2].gesture, true);
      assert.equal(saves[2].blocked, false);
      assert.equal(saves[2].dialog, 'example.json');
      report.step = 'export-dialog';
      await choosePath(beforeSave, join(profile, 'example.json'));
      await until(async () => (await readFile(join(profile, 'example.json'), 'utf8').catch(() => '')) === '{"sample":1}');
      await request({ action: 'dispose' });
      report.step = 'keyboard-game';
      // Send real keys to the owned X11 window so a test cannot accidentally
      // bypass focus routing by dispatching synthetic DOM events to the game.
      window.webContents.focus();
      const game = `<!doctype html><title>蛇形棋盘</title>
        <canvas id="board" width="160" height="120"></canvas><p>word and word</p>
        <script>
        const ctx = document.querySelector('canvas').getContext('2d');
        let snake = [[3,3],[2,3],[1,3]];
        let paused = false;
        function draw(){
          ctx.clearRect(0,0,160,120);
          for (const [x,y] of snake) ctx.fillRect(x*10,y*10,9,9);
        }
        const topScore = Number(localStorage.getItem('record') || 0);
        document.querySelector('canvas').addEventListener('click', () => { document.body.dataset.clicked='yes' });
        addEventListener('keydown',event=>{
          if(event.code==='Space'){paused=!paused;document.body.dataset.paused=String(paused);return}
          const step={ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[event.key];
          if(!step || paused)return;
          event.preventDefault();
          snake.unshift([snake[0][0]+step[0],snake[0][1]+step[1]]);
          snake.pop();
          localStorage.setItem('record',String(topScore+1));
          requestAnimationFrame(draw);
        });
        draw();
        </script>`;
      const displayDocument = (html) => owner('window.displayDocument(' + JSON.stringify(html) + ')');
      await until(() => owner('typeof window.displayDocument==="function"'));
      await displayDocument(game);
      await until(() => contents()?.getTitle() === '蛇形棋盘' && !contents().isLoading());
      const player = contents();
      report.keyboardFocused = await player.executeJavaScript('document.hasFocus()');
      report.storage = await player.executeJavaScript(
        'try {localStorage.getItem("record") ?? "empty"}catch(e){e.name}',
      );
      assert.equal(report.storage, 'empty');
      assert.equal(report.keyboardFocused, true);
      const pixel = (x, y) =>
        player.executeJavaScript(
          'document.querySelector("canvas").getContext("2d").getImageData(' + x + ',' + y + ',1,1).data[3]',
        );
      assert.equal(await pixel(31, 31), 255);
      report.step = 'find';
      keys('key', 'ctrl+f');
      await until(() => owner('document.activeElement.matches("[role=search] input")'));
      report.step = 'find-results';
      keys('type', '--delay', '40', 'word');
      const match = () => owner('document.querySelector("[role=search] [role=status]")?.textContent');
      await until(async () => (await match()) === '1/2');
      report.step = 'next-match';
      keys('key', 'Return');
      await until(async () => (await match()) === '2/2');
      keys('key', 'shift+Return');
      await until(async () => (await match()) === '1/2');
      keys('key', 'Escape');
      await until(() => player.executeJavaScript('document.hasFocus()'));
      await until(() => owner('!document.querySelector("[role=search]")'));
      const { x: left, y: top } = window.getContentBounds();
      const surface = window.contentView.children[0].getBounds();
      report.step = 'mouse';
      keys('mousemove', String(left + surface.x + 31), String(top + surface.y + 31), 'click', '1');
      await until(() => player.executeJavaScript('document.body.dataset.clicked==="yes"'));
      report.step = 'turn';
      keys('key', 'Up');
      await until(async () => (await pixel(31, 21)) === 255);
      keys('key', 'Right');
      await until(async () => (await pixel(41, 21)) === 255);
      report.step = 'pause';
      keys('key', 'space');
      await until(() => player.executeJavaScript('document.body.dataset.paused==="true"'));
      keys('key', 'Down');
      keys('key', 'space');
      await until(() => player.executeJavaScript('document.body.dataset.paused==="false"'));
      assert.equal(await pixel(41, 31), 0);
      keys('key', 'Down');
      await until(async () => (await pixel(41, 31)) === 255);
      assert.equal(await player.executeJavaScript('localStorage.record'), '1');
      assert.equal(await owner('localStorage.getItem("record")'), null);
      await displayDocument(game);
      await delay(100);
      assert.equal(contents(), player);
      report.step = 'session-isolation';
      await displayDocument(null);
      await until(() => player.isDestroyed());
      await displayDocument(game);
      await until(() => contents()?.getTitle() === '蛇形棋盘' && !contents().isLoading());
      assert.equal(await contents().executeJavaScript('localStorage.getItem("record")'), null);
      await displayDocument(null);
      await until(() => !contents());
      report.step = 'workspace-sibling-files';
      const html = '<title>Owned resources</title><link rel="stylesheet" href="./ui.css">' +
        '<script defer src="on%20click.js"></script><script src="../outside.js"></script>' +
        '<button id="run">Run</button>';
      const files = {
        '/project/ui.css': 'button{color:rgb(17, 61, 109)}',
        '/project/on click.js': 'document.querySelector("button").onclick = () => { document.title = "已完成</script>" }',
      };
      await owner('window.displayDocument(' + JSON.stringify(html) + ',' + JSON.stringify(files) + ')');
      await until(() => contents()?.getTitle() === 'Owned resources' && !contents().isLoading());
      report.workspaceReads = await owner('window.documentReads');
      assert.deepEqual(report.workspaceReads, Object.keys(files));
      const interactive = contents();
      assert.equal(await interactive.executeJavaScript('getComputedStyle(document.querySelector("button")).color'),
        'rgb(17, 61, 109)');
      const button = await interactive.executeJavaScript('document.querySelector("button").getBoundingClientRect().toJSON()');
      const view = window.contentView.children[0].getBounds();
      keys('mousemove', String(left + view.x + Math.round(button.x) + 6),
        String(top + view.y + Math.round(button.y) + 6), 'click', '1');
      await until(() => interactive.getTitle() === '已完成</script>');
      assert.equal(await interactive.executeJavaScript('typeof window.kcoderDesktopHost'), 'undefined');
      await displayDocument(null);
      await until(() => interactive.isDestroyed());
      report.passed = true;
    } catch (error) {
      report.failure = String(error).slice(0, 300);
    } finally {
      stop();
      await writeFile(result, JSON.stringify(report));
      app.exit(report.passed ? 0 : 1);
    }
  })
  .catch(async (error) => {
    await writeFile(result, JSON.stringify({ failure: String(error) }));
    app.exit(1);
  });
