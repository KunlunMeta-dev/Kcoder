import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { waitFor } from './run-context.mjs';

// Changing the window layout must not discard the project draft or land on
// the ordinary task list. An independent session is not started by resizing.
export async function checkProjectResize(page, form, titles) {
  const viewport = page.viewportSize();
  const project = form.getByRole('textbox').first();
  for (const width of [760, viewport.width]) {
    await page.setViewportSize({ ...viewport, width });
    await page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    assert.equal(await form.isVisible(), true, 'keep the team project form across breakpoints');
    assert.equal(await project.inputValue(), titles[0]);
    assert.equal(await form.getByRole('textbox').last().inputValue(), titles.at(-1));
  }
}

// Keep the first four model requests open, then let just one member finish.
// The fifth must see the other three peers, never the member that finished.
export function fourMemberCheck(context, workspace, language = 'zh-CN') {
  const titles = Array.from({ length: 5 }, (_, index) => '写入独立文件 ' + (index + 1));
  const entered = new Map();
  const released = new Set();
  const brief = 'QA-Project-Notebook-Version-7';
  const contract = 'QA-verified-contract-123';
  const received = new Set();
  return {
    titles,
    async configure(page, origin) {
      if (language !== 'en') return;
      await page.addInitScript(({ origin, language }) => {
        if (location.origin !== origin) return;
        const key = 'kcoder-studio:app-preferences';
        const current = JSON.parse(localStorage.getItem(key) ?? '{}');
        localStorage.setItem(key, JSON.stringify({ ...current, language }));
      }, { origin, language });
    },
    async verifyPreview(preview) {
      const heading = language === 'en' ? 'Next eligible tasks' : '下一批可执行任务';
      await preview.getByText(heading, { exact: true }).waitFor({ timeout: 5000 });
      assert.deepEqual(await preview.getByRole('listitem').allTextContents(), titles.slice(0, 4));
    },
    async prepare(board) {
      await board.getByRole('tab', { name: /^知识库$|^Knowledge library$/ }).click({timeout:10000});
      const notebook = board.getByTestId('project-notebook');
      await notebook.getByTestId('team-note-add').click({timeout:10000});
      await notebook.getByTestId('team-note-title').fill('版本说明');
      await notebook.getByTestId('team-note-body').fill(brief);
      await notebook.getByTestId('team-note-save').click();
      await notebook.getByText('版本说明',{exact:true}).waitFor({timeout:10000});
      await board.page().screenshot({path:context.pathInArtifacts('project-notebook.png')});
    },
    respond(assigned, own, results, tool, text, body) {
      const index = titles.findIndex(assigned);
      assert.ok(index >= 0 && own);
      const name = 'member-' + index;
      const tools=body.tools.map(t=>t.function?.name);
      assert.ok(tools.includes('TeamKnowledgeSearch') && tools.includes('TeamKnowledgeAdd'), 'missing project tools');
      const snapshot=JSON.stringify(body.messages.filter(row=>row.role==='user'));
      assert.ok(snapshot.includes(brief),'current user brief reaches each member');
      assert.ok(!JSON.stringify(body.messages.filter(row=>row.role==='system')).includes(brief));
      if (results.some(row => row.tool_call_id === name)) {
        if (index===1 && !results.some(row=>row.tool_call_id==='decision'))
          return tool('decision','TeamKnowledgeAdd',{kind:'interface',title:'接口已核对',body:contract});
        if (index===1) assert.match(JSON.stringify(results.find(row=>row.tool_call_id==='decision').content),/saved/);
        if (index!==1) {
          assert.ok(snapshot.includes(contract),'a running peer sees the shared contract at the next boundary');
          if (!results.some(row=>row.tool_call_id==='lookup'))
            return tool('lookup','TeamKnowledgeSearch',{kind:'interface',query:contract});
          assert.ok(JSON.stringify(results.find(row=>row.tool_call_id==='lookup').content).includes(contract));
          received.add(index);
        }
        return text('已写入 ' + name);
      }
      if(index===4) assert.ok(snapshot.includes(contract),'new member receives the handoff');
      assert.ok(!entered.has(index), 'one initial request per member');
      entered.set(index, own);
      const steps = tool(name, 'write', { file_path: name + '.txt', content: name });
      steps[0].ready = () => released.has(index);
      return steps;
    },
    async verify({ page, execution, counts, createdMembers, observedRun, plan, memberBriefs, errors }) {
      const running = execution.locator('[data-member-state="running"]');
      await waitFor(() => entered.size >= 4, 35000, 'four running members', 100, context.abortSignal);
      await running.nth(3).waitFor({ timeout: 12000 });
      assert.deepEqual([...entered.keys()].sort(), [0, 1, 2, 3]);
      observedRun.assertStarted(counts, 4);
      const first = new Set(entered.values());
      for (const id of first) {
        const other = new Set(first);
        other.delete(id);
        assert.deepEqual(new Set(memberBriefs.get(id).peers), other);
      }
      await page.screenshot({ path: context.pathInArtifacts('four-running.png') });
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 720 });
      const anchor = execution.locator('[data-member-state="running"]').nth(2).getByRole('button');
      await running.nth(1).getByRole('button').focus();
      await page.keyboard.press('Tab');
      const owner = await anchor.evaluateHandle(async button => {
        const samples = [];
        const capture = (phase, pane) => {
          const describe = node => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return {
              tag: node.tagName, testId: node.getAttribute('data-testid'),
              box: { x, y, width, height }, scrollTop: node.scrollTop,
              scrollHeight: node.scrollHeight, clientHeight: node.clientHeight,
              text: node.textContent.replace(/\s+/g, ' ').trim().slice(0, 96),
            };
          };
          const preceding = [];
          for (let child = button; child && child !== pane; child = child.parentElement) {
            for (let above = child.previousElementSibling; above; above = above.previousElementSibling)
              preceding.push(describe(above));
          }
          samples.push({
            phase, time: performance.now(), fontStatus: document.fonts.status,
            loadingFonts: [...document.fonts].filter(font => font.status === 'loading').map(font => font.family),
            pane: describe(pane), button: describe(button), preceding,
          });
        };
        const ancestors = [];
        for (let node = button.parentElement; node; node = node.parentElement) ancestors.push(node);
        const pane = ancestors.find(node => node.scrollHeight > node.clientHeight &&
          /auto|scroll/.test(getComputedStyle(node).overflowY));
        if (pane) capture('focused-after-resize', pane);
        await document.fonts.ready;
        button.scrollIntoView({ block: 'center', behavior: 'instant' });
        for (let element = button.parentElement; element; element = element.parentElement) {
          if (element.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(element).overflowY)) {
            capture('centered', element);
            return { element, button, capture, samples };
          }
        }
        throw Error('The focused member must be inside a scrolled pane');
      });
      const sample = phase => owner.evaluate(async ({ element, button, capture }, phase) => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        capture(phase, element);
        const box = button.getBoundingClientRect();
        return {
          focused: button.isConnected && button === document.activeElement && button.matches(':focus-visible'),
          visible: box.top >= element.getBoundingClientRect().top && box.bottom <= window.innerHeight,
          scrollTop: element.scrollTop, top: box.top, width: window.innerWidth,
          overflow: element.scrollWidth - element.clientWidth,
        };
      }, phase);
      // The coordinator and execution header reflow at different moments
      // after resize. Keep every member blocked until the pane settles.
      await sample('after-resize');
      await owner.evaluate(async ({ element, button, capture }) => {
        let previous, stable = 0;
        const deadline = performance.now() + 5000;
        while (stable < 4) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          const geometry = [element.clientWidth, element.scrollHeight, element.scrollTop,
            button.getBoundingClientRect().top].join('/');
          stable = geometry === previous && document.fonts.status === 'loaded' ? stable + 1 : 0;
          previous = geometry;
          if (performance.now() >= deadline) throw Error('Narrow member pane did not settle after resize');
        }
        capture('settled', element);
      });
      await page.screenshot({ path: context.pathInArtifacts('member-anchor-before.png') });
      const before = await sample('before-release');
      released.add(1);
      await waitFor(() => entered.has(4), 35000, 'refill after a single completion', 100, context.abortSignal);
      await execution.locator('[data-member-state="completed"]').first().waitFor({ timeout: 12000 });
      await running.nth(3).waitFor({ timeout: 12000 });
      const after = await sample('after');
      await context.writeArtifactJson('member-layout.json', {
        language, samples: await owner.evaluate(({ samples }) => samples),
      });
      await owner.dispose();
      await page.screenshot({ path: context.pathInArtifacts('member-anchor-after.png') });
      await context.writeArtifactJson('member-anchor.json', { language, before, after });
      for (const view of [before, after]) {
        assert.equal(view.width, 390);
        assert.ok(view.focused && view.visible && view.scrollTop > 0 && view.overflow <= 1);
      }
      assert.ok(Math.abs(after.top - before.top) <= 1, 'the focused member remains anchored during refill');
      assert.ok(Math.abs(after.scrollTop - before.scrollTop) <= 1, 'the pane preserves its scroll offset');
      await page.setViewportSize(viewport);
      first.delete(entered.get(1));
      assert.deepEqual(new Set(memberBriefs.get(entered.get(4)).peers), first);
      await page.screenshot({ path: context.pathInArtifacts('one-refilled.png') });
      for (const index of entered.keys()) released.add(index);
      await execution.getByText(/所有成员的本轮执行已结束|All member turns ended/).waitFor({ timeout: 60000 });
      assert.equal(counts['turn/start'] ?? 0, observedRun.hosted ? 0 : 5);
      observedRun.assertCompleted(counts, plan);
      assert.equal(new Set(createdMembers).size, 5);
      for (const index of entered.keys()) {
        const name = 'member-' + index;
        assert.equal(await readFile(resolve(workspace, name + '.txt'), 'utf8'), name);
      }
      assert.deepEqual([...received].sort(),[0,2,3,4]);
      const notes=page.getByTestId('project-notebook');
      await notes.getByRole('button',{name:/刷新资料|Refresh notes/}).click({timeout:10000});
      await notes.getByText('接口已核对',{exact:true}).waitFor({timeout:10000});
      assert.equal(await notes.getByTestId('team-note').count(),2);
      await page.screenshot({path:context.pathInArtifacts('project-knowledge-handoff.png')});
      assert.deepEqual(errors, []);
      await context.writeArtifactJson('four-members.json', {
        platform: process.platform, synthetic: true, browserTurnStarts: counts['turn/start'] ?? 0, run: observedRun.evidence(), files: entered.size,
        firstBatch: 4, remainingPeers: first.size, refilled: 1, errors,
      });
    },
  };
}
