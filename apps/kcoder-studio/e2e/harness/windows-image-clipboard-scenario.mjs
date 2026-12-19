// Synthetic image acceptance on an ordinary Windows QA desktop.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const imagePrompt = 'OWNED_WINDOWS_CLIPBOARD_IMAGES';
const imageReply = 'OWNED_WINDOWS_CLIPBOARD_IMAGE_REPLY';
const warmPrompt = 'OWNED_WINDOWS_CLIPBOARD_CONFIRM_WORKSPACE';
const warmReply = 'OWNED_WINDOWS_CLIPBOARD_WORKSPACE_READY';
const otherPrompt = 'OWNED_WINDOWS_CLIPBOARD_OTHER_SESSION';
const otherReply = 'OWNED_WINDOWS_CLIPBOARD_OTHER_REPLY';

async function ordinaryFile(path, max) {
  const info = await lstat(path);
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size > 0 && info.size <= max);
  return readFile(path);
}

export async function createWindowsImageClipboardScenario(root, manifest, report) {
  assert.equal(process.platform, 'win32');
  assert.equal(process.env.KCODER_E2E_ORDINARY_ROOT, root);
  assert.equal(await realpath(root), root);
  const owner = /^D:\\kcoder-installer-([0-9a-f-]{36})\\fixture$/i.exec(root)?.[1];
  assert.ok(owner);
  const authority = JSON.parse(await ordinaryFile(join(dirname(root), 'authority', 'actor.json'), 4096));
  assert.equal(authority.root.toLowerCase(), dirname(root).toLowerCase());
  assert.equal(authority.username, 'kc_e2e_' + owner.slice(0, 8));
  assert.match(authority.sid, /^S-1-5-21-(?:[0-9]+-){3}[0-9]+$/);
  const station = 'KCoderE2E_' + owner.replaceAll('-', '');
  const helper = join(root, 'windows-owned-image-clipboard.exe');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha(await ordinaryFile(helper, 2 * 1024 * 1024)), manifest.clipboard);
  const assets = JSON.parse(await ordinaryFile(join(root, 'image-fixtures.json'), 4096));
  assert.equal(assets.length, 3);
  for (const [index, asset] of assets.entries()) {
    assert.equal(asset.name, `owned-${index + 1}.png`);
    const png = await ordinaryFile(join(root, asset.name), 10 * 1024 * 1024);
    assert.equal(sha(png), asset.sha256);
    assert.equal(png.length, asset.bytes);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], asset.dimensions);
  }
  const nativeFormat = manifest.clipboardMode ?? 'dib';
  assert.ok(['dib', 'png'].includes(nativeFormat));
  const warm = manifest.clipboardVariant === 'known-thread';
  const planned = [...(warm ? [{ prompt: warmPrompt, reply: warmReply }] : []),
    { prompt: imagePrompt, reply: imageReply, images: true },
    { prompt: otherPrompt, reply: otherReply }];
  const clipboard = leaf => JSON.parse(execFileSync(helper, [
    station, authority.sid, ...(leaf ? [leaf, ...(nativeFormat === 'dib' ? ['dib'] : [])] : []),
  ],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 8000 }));
  report.phase = 'verify-private-native-clipboard';
  const scope = clipboard();
  assert.deepEqual(scope, { ownedStation: true, stationVisible: false, session: 0, inJob: true, ordinarySid: true });
  report.checks.privateClipboard = true;
  report.samples = { assets, pastes: [], sends: [], reopened: [], cold: [], warm };
  let row;
  const provider = createServer(async (request, response) => {
    response.on('error', () => response.destroy());
    if (request.method !== 'POST') return response.writeHead(request.method === 'HEAD' ? 204 : 404).end();
    report.posts++;
    try {
      assert.equal(request.url, '/v1/chat/completions');
      const plan = planned[report.posts - 1];
      assert.ok(plan);
      let size = 0;
      const chunks = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) throw new Error('Owned model data exceeded the cap');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(body.model, 'owned');
      const user = body.messages.findLast(message => message.role === 'user');
      const blocks = Array.isArray(user?.content) ? user.content : [{ type: 'text', text: user?.content }];
      assert.ok(blocks.some(block => block.type === 'text' && block.text.includes(plan.prompt)));
      const images = blocks.filter(block => block.type === 'image_url').map(block => {
        const value = block.image_url.url;
        assert.match(value, /^data:image\/png;base64,/);
        const png = Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
        return { dimensions: [png.readUInt32BE(16), png.readUInt32BE(20)], bytes: png.length, sha256: sha(png) };
      });
      assert.deepEqual(images.map(image => image.dimensions), plan.images ? assets.map(asset => asset.dimensions) : []);
      if (nativeFormat === 'png' && plan.images) {
        assert.deepEqual(images.map(image => image.sha256), assets.map(asset => asset.sha256));
      }
      report.samples.sends.push({ size, images });
      const payload = (delta, finish_reason) => JSON.stringify({
        id: 'owned-image-' + report.posts, object: 'chat.completion.chunk', created: 1,
        model: 'owned', choices: [{ index: 0, delta, finish_reason }],
      });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      response.write('data: ' + payload({ role: 'assistant', content: plan.reply }, null) + '\n\n');
      response.end('data: ' + payload({}, 'stop') + '\n\ndata: [DONE]\n\n');
    } catch {
      report.unexpectedRequests++;
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });

  async function readImages(page, testId, after, last = 20000) {
    const images = await until(() => page.evaluate((id, time, sizes) => {
      const events = window.ownedImageObservation.events;
      const matches = sizes.map(size => events.find(item =>
        item.id === id && item.at >= time && item.dimensions?.join() === size.join()));
      return matches.every(Boolean) ? matches : null;
    }, testId, after, assets.map(asset => asset.dimensions)), last, testId);
    for (const [index, image] of images.entries()) {
      assert.deepEqual(image.pixel, assets[index].pixel);
      assert.equal(image.visible, true);
    }
    return images.map(image => elapsed(image.at - after));
  }

  return {
    provider,
    async launch(page, attempt) {
      await page.evaluate(installObservation);
      const since = () => page.evaluate(() => performance.now());
      if (attempt === 1) {
        let warmedTask;
        if (warm) {
          report.phase = 'confirm-model-and-active-workspace';
          await page.fill(warmPrompt);
          await page.click('send-message-button');
          await page.wait('message-assistant', warmReply);
          assert.equal(report.posts, 1);
          warmedTask = await page.taskId();
          assert.match(warmedTask, /^kcoder:local:[A-Za-z0-9_-]+$/);
          await page.wait('runtime-local-task-row-' + warmedTask);
          await page.fill(imagePrompt);
        }
        let sequence;
        for (const [index, asset] of assets.entries()) {
          report.phase = 'native-clipboard-paste-' + index;
          const writeStarted = performance.now();
          const written = clipboard(asset.name);
          assert.equal(written.bytes, asset.bytes);
          assert.equal(written.dibBytes, nativeFormat === 'dib' ? 40 + asset.dimensions[0] * asset.dimensions[1] * 4 : 0);
          assert.ok(Number.isSafeInteger(written.sequence) && written.sequence > 0 && written.sequence !== sequence);
          sequence = written.sequence;
          report.samples.pastes.push({ dimensions: asset.dimensions, nativeWriteMs: elapsed(performance.now() - writeStarted),
            clipboardBytes: written.bytes, dibBytes: written.dibBytes });
          await page.click('chat-message-input');
          report.samples.pastes[index].before = await page.evaluate(async () => {
            const observer = window.ownedImageObservation;
            observer.openingComposer = document.querySelector('[data-testid="chat-message-input"]');
            observer.uploadsBeforePaste = observer.uploads;
            const menu = window.kcoderDesktopMenu;
            const edit = (await menu.list()).find(entry => entry.id === 'edit');
            const paste = edit?.entries.find(entry => entry.id === 'paste' && entry.enabled && entry.visible);
            if (!paste) throw new Error('Owned native paste menu is unavailable');
            const state = { active: navigator.userActivation.isActive, focused: document.hasFocus(),
              capability: Boolean(window.kcoderDesktopHost.capabilities?.windowsImagePaste),
              owned: Boolean(observer.openingComposer?.dataset.kcoderImagePaste),
              enabled: observer.openingComposer?.getAttribute('aria-disabled') === 'false', editIndex: edit.index };
            return state;
          });
          if (manifest.clipboardShortcut === true) {
            report.samples.pastes[index].via = 'renderer-paste-command';
            await page.pasteShortcut();
          } else {
            report.samples.pastes[index].via = 'edit-menu';
            await page.click('desktop-menu-' + report.samples.pastes[index].before.editIndex);
            await page.click('desktop-command-paste');
          }
          const event = await until(() => page.evaluate(i => {
            const event = window.ownedImageObservation.pastes[i];
            return event?.finished ? event : null;
          }, index),
            7000, 'trusted Windows paste event');
          Object.assign(report.samples.pastes[index], { event });
          assert.equal(event.trusted, true);
          assert.equal(event.files.length, nativeFormat === 'png' ? 0 : 1);
          if (nativeFormat === 'dib') assert.equal(event.files[0].type, 'image/png');
          Object.assign(report.samples.pastes[index], { at: event.at, receivedBytes: event.files[0]?.size ?? 0 });
          if (nativeFormat === 'png') {
            const delivered = await until(() => page.evaluate(i => window.ownedImageObservation.delivered[i], index),
              5000, 'registered PNG delivered to active editor');
            assert.deepEqual(delivered, { size: asset.bytes, type: 'image/png', file: true });
            report.samples.pastes[index].receivedBytes = delivered.size;
          }
        }
        report.phase = 'composer-image-decoding';
        await readImages(page, 'attachment-image-preview', 0, 30000);
        const history = await page.evaluate(() => window.ownedImageObservation.events);
        for (const [index, asset] of assets.entries()) {
          const sample = report.samples.pastes[index];
          const related = history.filter(item => item.at >= sample.at && item.dimensions?.join() === asset.dimensions.join());
          const stable = related.find(item => item.id === 'attachment-image-preview');
          const first = related.find(item => item.id === 'uploading-attachment-image-preview') ?? stable;
          assert.ok(first && stable);
          assert.equal(first.visible, true);
          assert.deepEqual(first.pixel, asset.pixel);
          sample.pasteToPixelsMs = elapsed(first.at - sample.at);
          sample.pasteToStableMs = elapsed(stable.at - sample.at);
        }
        assert.equal(report.posts, warm ? 1 : 0);
        report.phase = 'send-and-preview';
        if (!warm) await page.fill(imagePrompt);
        const sendAt = await since();
        await page.click('send-message-button');
        report.samples.sendToImagesMs = await readImages(page, 'message-image-preview', sendAt, 30000);
        await page.wait('message-assistant', imageReply);
        report.samples.sendToReplyMs = elapsed(await since() - sendAt);
        row = 'runtime-local-task-row-' + await page.taskId();
        assert.match(row, /^runtime-local-task-row-kcoder:local:[A-Za-z0-9_-]+$/);
        if (warm) assert.equal(row, 'runtime-local-task-row-' + warmedTask);
        await page.wait(row);
        report.phase = 'switch-session';
        await page.click('new-chat-button');
        await page.fill(otherPrompt);
        await page.click('send-message-button');
        await page.wait('message-assistant', otherReply);
        assert.equal(await page.visibleCount('message-image-preview'), 0);
        const backAt = await since();
        await page.click(row);
        report.samples.reopened = await readImages(page, 'message-image-preview', backAt, 30000);
        await page.wait('message-assistant', imageReply);
        assert.equal('runtime-local-task-row-' + await page.taskId(), row);
        report.checks.noImagesInOtherSession = true;
        assert.equal(await page.evaluate(() => window.ownedImageObservation.delivered.length),
          nativeFormat === 'png' ? assets.length : 0);
        report.samples.wire = page.attachmentWire?.() ?? [];
      } else {
        report.phase = 'cold-reopen-images';
        await page.wait(row);
        const coldAt = await since();
        await page.click(row);
        report.samples.cold = await readImages(page, 'message-image-preview', coldAt, 30000);
        await page.wait('message-assistant', imageReply);
        assert.equal('runtime-local-task-row-' + await page.taskId(), row);
        report.checks.noResends = report.posts === planned.length && report.unexpectedRequests === 0;
        assert.equal(report.checks.noResends, true);
        report.checks.allImagesDecoded = true;
      }
    },
    async inspectFailure(page) {
      report.samples.wire = page.attachmentWire?.() ?? [];
      report.samples.failureProbe = await page.evaluate(() => ({
        visibility: document.visibilityState,
        viewport: [innerWidth, innerHeight],
        focusChanges: window.ownedImageObservation?.focusChanges?.slice(-12) ?? [],
        ownerChanges: window.ownedImageObservation?.ownerChanges?.slice(-12) ?? [],
        delivered: window.ownedImageObservation?.delivered ?? [],
        events: window.ownedImageObservation?.events?.slice(-30) ?? [],
        decodeFailures: window.ownedImageObservation?.decodeFailures?.slice(-30) ?? [],
        badges: [...document.querySelectorAll('[data-testid*="attachment"]')]
          .slice(0, 30).map(node => ({
            testId: node.dataset.testid,
            hasBox: node.getClientRects().length > 0,
            ...((node instanceof HTMLImageElement) ? {
              complete: node.complete, dimensions: [node.naturalWidth, node.naturalHeight],
              blob: node.src.startsWith('blob:'),
            } : {}),
            ...(/error/.test(node.dataset.testid) ? { text: node.innerText?.slice(0, 120) } : {}),
          })),
      })).catch(() => null);
    },
  };
}

async function until(read, ms, phase) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await delay(75);
  }
  throw new Error(phase + ' timed out');
}

function elapsed(value) { return Math.round(value * 10) / 10; }

function installObservation() {
  const seen = new WeakMap();
  const events = [];
  const pastes = [];
  const decodeFailures = [];
  const observation = { events, pastes, decodeFailures, uploads: 0, delivered: [], focusChanges: [], ownerChanges: [] };
  window.ownedImageObservation = observation;
  document.addEventListener('focusout', event => {
    if (event.target !== observation.openingComposer) return;
    observation.focusChanges.push({ at: performance.now(), target: event.relatedTarget?.tagName,
      editable: Boolean(event.relatedTarget?.isContentEditable) });
  });
  new MutationObserver(records => {
    if (records.some(change => change.target === observation.openingComposer)) {
      observation.ownerChanges.push(performance.now());
    }
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-kcoder-image-paste'] });
  window.addEventListener('kcoder:paste-image', event => {
    observation.delivered.push({ size: event.detail?.size, type: event.detail?.type, file: event.detail instanceof File });
  }, { capture: true });
  const uploadBadges = new WeakSet();
  const ids = new Set(['attachment-image-preview', 'uploading-attachment-image-preview', 'message-image-preview']);
  window.addEventListener('paste', event => {
    const editor = document.querySelector('[data-testid="chat-message-input"]');
    const record = {
      at: performance.now(), trusted: event.isTrusted,
      activated: navigator.userActivation.isActive, focused: document.hasFocus(),
      owned: Boolean(editor?.dataset.kcoderImagePaste), activeEditor: editor === document.activeElement,
      types: Array.from(event.clipboardData.types),
      items: Array.from(event.clipboardData.items, item => ({ kind: item.kind, type: item.type })),
      files: Array.from(event.clipboardData.files, file => ({ size: file.size, type: file.type })),
      insideComposer: Boolean(editor?.contains(event.target)), targetedComposer: event.target === editor,
      composerReplacedBeforeEvent: observation.openingComposer !== editor,
    };
    pastes.push(record);
    setTimeout(() => Object.assign(record, { defaultPrevented: event.defaultPrevented,
      composerReplacedAfterEvent: document.querySelector('[data-testid="chat-message-input"]') !== editor,
      uploadBadgesSinceClick: observation.uploads - observation.uploadsBeforePaste, finished: true }), 0);
  }, { capture: true });
  const observe = () => {
    for (const badge of document.querySelectorAll('[data-testid="uploading-attachment-badge"]')) {
      if (!uploadBadges.has(badge)) {
        uploadBadges.add(badge);
        observation.uploads++;
      }
    }
    for (const element of document.querySelectorAll('img[data-testid]')) {
      const id = element.dataset.testid;
      const src = element.getAttribute('src');
      if (!ids.has(id) || !src || seen.get(element) === src) continue;
      seen.set(element, src);
      void element.decode().then(() => {
        if (!element.isConnected || element.getAttribute('src') !== src) return;
        const rect = element.getBoundingClientRect();
        const sample = document.createElement('canvas');
        sample.width = sample.height = 1;
        const context = sample.getContext('2d', { willReadFrequently: true });
        context.drawImage(element, 3, 3, 1, 1, 0, 0, 1, 1);
        events.push({ id, at: performance.now(), dimensions: [element.naturalWidth, element.naturalHeight],
          visible: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
            rect.top < innerHeight && rect.left < innerWidth,
          pixel: [...context.getImageData(0, 0, 1, 1).data] });
      }).catch(error => {
        decodeFailures.push({ id, error: error?.name, connected: element.isConnected,
          dimensions: [element.naturalWidth, element.naturalHeight] });
      });
    }
  };
  new MutationObserver(observe).observe(document, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['src', 'data-testid'] });
  observe();
}
