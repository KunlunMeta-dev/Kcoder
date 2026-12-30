import assert from 'node:assert/strict';
import { waitFor } from '../harness/run-context.mjs';

// These assertions cover installed UI/protocol/lifecycle behavior, not model judgment.
export async function runExtendedInstalledFlows({ context, page, fixture, record, ps, root, taskName, connectInstalled }) {
  const input = () => page.getByTestId('chat-message-input');
  const transcript = () => page.getByTestId('desktop-chat-scroll-content');
  const send = async text => {
    await input().click(); await page.keyboard.insertText(text);
    await page.getByTestId('send-message-button').click();
  };
  const done = number => transcript().getByText('QA_EXTENDED_DONE_' + number, { exact: true });
  const image = { name: 'qa-owned-image.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') };
  const uploadInput = () => page.getByTestId('attachment-file-input');
  await uploadInput().setInputFiles(image);
  const preview = page.getByTestId('attachment-image-preview');
  await preview.waitFor({ timeout: 30000 });
  assert.ok(await preview.evaluate(img => img.complete && img.naturalWidth > 0));
  await page.getByTestId('attachment-image-preview-button').click();
  await page.getByTestId('attachment-image-lightbox-image').waitFor();
  await page.getByTestId('attachment-image-zoom-in').click();
  await page.getByTestId('attachment-image-lightbox-close').click();
  await send('QA_IMAGE_SEND'); await done(1).waitFor({ timeout: 60000 });
  const messageImage = () => transcript().getByTestId('message-image-preview');
  await messageImage().waitFor({ timeout: 30000 });
  assert.ok(fixture.requests[0].messages.some(m => JSON.stringify(m.content).includes('image_url')));
  await page.reload(); await done(1).waitFor({ timeout: 30000 });
  await messageImage().waitFor({ timeout: 30000 });
  await transcript().getByTestId('message-image-preview-button').click();
  assert.ok(await page.getByTestId('attachment-image-lightbox-image').evaluate(img => img.complete && img.naturalWidth > 0));
  await page.getByTestId('attachment-image-lightbox-close').click();
  await record('image-composer-preview-lightbox-send-and-history');

  const file = { name: 'qa-upload-retry.txt', mimeType: 'text/plain', buffer: Buffer.from('QA_RETRY_OWNED_CONTENT') };
  // This package uploads through WS, not the legacy HTTP upload endpoint.
  // Deny new files/directories only in this run's private TEMP, then restore its exact ACL.
  await ps(`$p='${root}\\tmp';$acl=Get-Acl -LiteralPath $p;[IO.File]::WriteAllText('${root}\\tmp-acl-before.txt',$acl.Sddl);$u=[Security.Principal.WindowsIdentity]::GetCurrent().User;$rule=[Security.AccessControl.FileSystemAccessRule]::new($u,[Security.AccessControl.FileSystemRights]'CreateFiles,CreateDirectories',[Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit',[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Deny);$acl.AddAccessRule($rule);Set-Acl -LiteralPath $p -AclObject $acl`);
  let restoredAcl = false;
  const restoreAcl = async () => {
    if (restoredAcl) return;
    await ps(`$acl=Get-Acl -LiteralPath '${root}\\tmp';$acl.SetSecurityDescriptorSddlForm([IO.File]::ReadAllText('${root}\\tmp-acl-before.txt'));Set-Acl -LiteralPath '${root}\\tmp' -AclObject $acl`);
    restoredAcl = true;
  };
  context.addCleanup('restore exact owned TEMP ACL', restoreAcl);
  try {
    await uploadInput().setInputFiles(file);
    await page.getByTestId('attachment-error-badge').waitFor({ timeout: 30000 });
    await input().click(); await page.keyboard.insertText('QA_UPLOAD_RETRY');
    assert.equal(await page.getByTestId('send-message-button').isDisabled(), true);
    await context.writeArtifactJson('upload-permission-error.json', { text: await page.getByTestId('attachment-error-badge').innerText() });
  } finally { await restoreAcl(); }
  await uploadInput().setInputFiles(file);
  await page.getByTestId('attachment-badge').waitFor({ timeout: 30000 });
  await page.getByTestId('attachment-error-badge').waitFor({ state: 'detached' });
  await page.getByTestId('send-message-button').click(); await done(2).waitFor({ timeout: 60000 });
  await record('failed-upload-blocks-send-and-explicit-reselection-recovers', { actualOwnedWindowsTempWriteDenial: true, originalAclRestored: restoredAcl });

  const cdp = await page.context().newCDPSession(page);
  context.addCleanup('detach fork protocol observer', () => cdp.detach().catch(() => {}));
  await cdp.send('Network.enable');
  const receipts = [], receiptReads = [];
  if (process.env.KCODER_E2E_WINDOWS_LOST_FORK_RECEIPT === '1') {
    await page.addInitScript(() => {
      const Original = window.WebSocket;
      window.__qaDroppedForkReceipts = [];
      window.WebSocket = class extends Original {
        constructor(...args) {
          super(...args);
          this.qaForkIds = new Map();
          this.addEventListener('message', event => {
            let body;
            try { body = JSON.parse(event.data); } catch { return; }
            const clientRequestId = this.qaForkIds.get(body.id);
            if (!clientRequestId || !body.result?.thread?.id || window.__qaDroppedForkReceipts.length) return;
            window.__qaDroppedForkReceipts.push({ clientRequestId, threadId: body.result.thread.id });
            event.stopImmediatePropagation();
            this.close(4000, 'QA lost acknowledged fork receipt');
          });
        }
        send(data) {
          try {
            const body = JSON.parse(data);
            if (body.method === 'thread/fork') this.qaForkIds.set(body.id, body.params.clientRequestId);
          } catch { /* The fixture only observes the fork mutation. */ }
          return super.send(data);
        }
      };
    });
    await page.reload(); await done(2).waitFor({ timeout: 30000 });
  }
  cdp.on('Network.webSocketFrameSent', event => {
    try {
      const body = JSON.parse(event.response.payloadData);
      const receipt = { socket: event.requestId, wireId: body.id, clientRequestId: body.params?.clientRequestId };
      if (body.method === 'thread/fork') receipts.push(receipt);
      if (body.method === 'thread/creation/read') receiptReads.push(receipt);
    } catch { /* Ignore frames outside JSON-RPC. */ }
  });
  cdp.on('Network.webSocketFrameReceived', event => {
    try {
      const body = JSON.parse(event.response.payloadData);
      const receipt = receipts.find(entry => entry.wireId === body.id && entry.socket === event.requestId);
      if (receipt) receipt.threadId = body.result?.thread?.id;
      const read = receiptReads.find(entry => entry.wireId === body.id && entry.socket === event.requestId);
      if (read) read.threadId = body.result?.receipt?.threadId;
    } catch { /* Ignore frames outside JSON-RPC. */ }
  });
  const sourceUrl = page.url();
  await transcript().getByTestId('message-assistant').last().hover();
  await page.getByTestId('fork-message-button').last().click();
  await waitFor(() => page.url() !== sourceUrl, 150000, 'installed fork navigation');
  await done(2).waitFor({ timeout: 30000 });
  assert.equal(fixture.requests.length, 2, 'Forking must not execute another model turn');
  assert.equal(receipts.length, 1); assert.ok(receipts[0].threadId);
  assert.ok(receipts[0].clientRequestId);
  if (process.env.KCODER_E2E_WINDOWS_LOST_FORK_RECEIPT === '1') {
    const dropped = await page.evaluate(() => window.__qaDroppedForkReceipts);
    assert.equal(dropped.length, 1);
    assert.ok(receiptReads.some(read => read.clientRequestId === receipts[0].clientRequestId && read.threadId === dropped[0].threadId));
    await record('lost-fork-receipt-reconciled-with-original-client-request-id', { dropped, receiptReads, forkMutationCount: receipts.length });
  }
  await send('QA_FORK_FOLLOWUP'); await done(3).waitFor({ timeout: 60000 });
  await record('fork-receipt-distinct-task-and-followup', { receipts });

  const oldUrl = new URL(page.url());
  const oldPid = Number(await ps(`[IO.File]::ReadAllText('${root}\\host.pid')`));
  const ownedProcesses = JSON.parse(await ps(`$rows=@(Get-CimInstance Win32_Process);$ids=[Collections.Generic.HashSet[int]]::new();[void]$ids.Add(${oldPid});do{$before=$ids.Count;foreach($r in $rows){if($ids.Contains([int]$r.ParentProcessId)){[void]$ids.Add([int]$r.ProcessId)}}}while($before -ne $ids.Count);ConvertTo-Json -InputObject @($rows|Where-Object {$ids.Contains([int]$_.ProcessId)}|ForEach-Object {@{id=$_.ProcessId;created=[string]$_.CreationDate.ToUniversalTime().Ticks}}) -Compress`));
  await page.evaluate(() => window.kcoderDesktopHost.windowAction('quit')).catch(error => {
    if (!/closed|destroyed|disconnect/i.test(error.message)) throw error;
  });
  await waitFor(async () => await ps(`$p=Get-Process -Id ${oldPid} -ErrorAction SilentlyContinue;$task=Get-ScheduledTask -TaskName '${taskName}';if(!$p -and $task.State -ne 'Running'){'stopped'}`) === 'stopped', 45000, 'owned installed application exits gracefully');
  const ownership = JSON.stringify(ownedProcesses).replaceAll("'", "''");
  await waitFor(async () => await ps(`$owned='${ownership}'|ConvertFrom-Json;$rows=@(Get-CimInstance Win32_Process);$alive=@($owned|Where-Object {$id=$_.id;$created=$_.created;$rows|Where-Object {$_.ProcessId -eq $id -and [string]$_.CreationDate.ToUniversalTime().Ticks -eq $created}});if(!$alive.Count){'stopped'}`) === 'stopped', 30000, 'owned Gateway and backend descendants exit');
  await record('graceful-full-process-exit', { oldPid, ownedDescendantsStopped: ownedProcesses.length });
  await ps(`$workspace='${root}\\workspace\\cli-open';New-Item -ItemType Directory -Path $workspace|Out-Null;$config=Get-Content -Raw '${root}\\launch.json'|ConvertFrom-Json;$config|Add-Member -NotePropertyName openWorkspace -NotePropertyValue $workspace;[IO.File]::WriteAllText('${root}\\launch.json',($config|ConvertTo-Json),[Text.UTF8Encoding]::new($false));foreach($leaf in @('stdout.log','stderr.log')){$p=Join-Path '${root}' $leaf;if(Test-Path $p){Move-Item -LiteralPath $p -Destination ($p+'.before-restart')}};Start-ScheduledTask -TaskName '${taskName}'`);
  page = await connectInstalled('restarted');
  await page.getByTestId('chat-message-input').waitFor({ timeout: 90000 });
  await page.getByText('QA-CLI-open', { exact: true }).first().waitFor({ timeout: 30000 });
  const workspaceSelected = await page.getByTestId('project-work-button').filter({ hasText: 'QA-CLI-open' }).isVisible();
  await page.screenshot({ path: context.pathInArtifacts('cold-cli-workspace-selection.png') });
  assert.equal((await page.evaluate(() => window.kcoderDesktopHost.takeWorkspaceOpenRequests())).length, 0);
  await record('installed-cold-cli-workspace-open-observation', { indexRegistered: true, intentConsumed: true, composerSelected: workspaceSelected });
  const newOrigin = new URL(page.url()).origin;
  await page.goto(newOrigin + oldUrl.pathname + oldUrl.search);
  await done(3).waitFor({ timeout: 60000 });
  await done(1).waitFor({ timeout: 30000 });
  const imageRestored = await messageImage().waitFor({ timeout: 10000 }).then(() => true, () => false);
  if (imageRestored) assert.ok(await messageImage().evaluate(img => img.complete && img.naturalWidth > 0));
  assert.notEqual(Number(await ps(`[IO.File]::ReadAllText('${root}\\host.pid')`)), oldPid);
  assert.equal(fixture.requests.length, 3, 'Process restart must not replay acknowledged turns');
  await send('QA_POST_RESTART'); await done(4).waitFor({ timeout: 60000 });
  await record('full-process-restart-history-and-next-turn', { originalRequestsNotReplayed: true, forkImageRestored: imageRestored });
  await page.screenshot({ path: context.pathInArtifacts('extended-installed.png') });
  const parent = new URL(sourceUrl);
  await page.goto(newOrigin + parent.pathname + parent.search);
  await done(2).waitFor({ timeout: 30000 });
  const parentImageRestored = await messageImage().waitFor({ timeout: 10000 }).then(() => true, () => false);
  if (parentImageRestored) assert.ok(await messageImage().evaluate(img => img.complete && img.naturalWidth > 0));
  await record('original-parent-history-after-full-restart-observation', { parentImageRestored });
  assert.deepEqual({ workspaceSelected, imageRestored, parentImageRestored }, { workspaceSelected: true, imageRestored: true, parentImageRestored: true }, 'P2: cold workspace selection or persisted image projection was lost');
}
