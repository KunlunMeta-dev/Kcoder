import assert from 'node:assert/strict';

const screens = [
  ['experts-button', 'experts-page'],
  ['channels-button', 'channels-page'],
  ['task-workspace-button', 'team-projects-tab'],
  ['automations-button', 'scheduled-tasks-panel'],
  ['workflows-button', 'workflow-workspace'],
  ['group-chat-button', 'group-chat-workspace'],
  ['knowledge-button', 'knowledge-workspace'],
  ['knowledge-hub-button', 'knowledge-hub-workspace'],
  ['plugins-button', 'plugins-page'],
  ['task-workspace-button', 'team-projects-tab'],
];

// Record real frame positions while each route is loading. The page body can
// change, but the chosen navigation control must remain under the pointer.
async function watch(page, id) {
  await page.evaluate(id => {
    const frames = [];
    const sample = () => {
      const el = [...document.querySelectorAll('[data-testid="' + id + '"]')]
        .find(node => node.getClientRects().length);
      const box = el?.getBoundingClientRect();
      const row = box ? [box.x, box.y, box.width, box.height] : null;
      if (JSON.stringify(row) !== JSON.stringify(frames.at(-1))) frames.push(row);
    };
    let frame;
    const observe = () => { sample(); frame = requestAnimationFrame(observe); };
    observe();
    window.endNavigationSample = () => { cancelAnimationFrame(frame); sample(); return frames; };
  }, id);
}

async function finish(page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    for (let i = 0; i < 5; i++) await new Promise(resolve => requestAnimationFrame(resolve));
    return window.endNavigationSample();
  });
}

export async function checkWorkbenchNavigation(page, context, proxy) {
  const samples = [];
  const unavailable = [];
  const links = [];
  const visible = id => page.locator('[data-testid="' + id + '"]:visible').first();
  const visit = async (id, ready) => {
    const button = visible(id);
    await button.hover({ timeout: 10000 });
    await watch(page, id);
    await button.click({ timeout: 10000 });
    await ready();
    samples.push({ id, frames: await finish(page) });
  };
  try {
    for (const [id, target] of screens) {
      if (!(await visible(id).count())) {
        unavailable.push(id);
        continue;
      }
      await visit(id, () => visible(target).waitFor({ timeout: 20000 }));
    }
    await visible('settings-button').click();
    await visible('settings-menu-button').click();
    const directory = visible('settings-sidebar-nav');
    await directory.waitFor({ timeout: 20000 });
    const sections = await directory.locator('[data-testid^="settings-nav-"]').evaluateAll(nodes =>
      nodes.map(node => node.dataset.testid));
    for (const id of sections) {
      await visit(id, () => page.locator('[data-testid="' + id + '"][aria-current="page"]:visible')
        .first().waitFor({ timeout: 12000 }));
    }
    assert.ok(samples.length >= 6 && sections.length >= 5, 'desktop and settings navigation available');
    for (const [path, id] of [
      ['/personalization', 'personalization-page'],
      ['/expert-conversations', 'expert-conversations'],
      ['/plugins/manage', 'plugin-management-page'],
      ['/plugins/create', 'plugin-create-page'],
      ['/memory', 'knowledge-workspace'],
      ['/context', 'knowledge-workspace'],
      ['/todo', 'cloud-todo-workspace'],
      ['/apps', 'apps-page'],
      ['/sites', 'sites-workspace'],
    ]) {
      await page.goto(proxy.baseUrl(path), { waitUntil: 'domcontentloaded' });
      await visible(id).waitFor({ timeout: 15000 });
      const initial = await visible(id).boundingBox();
      await watch(page, id);
      const frames = await finish(page);
      links.push({ path, frames, initial });
      assert.ok(initial && initial.width > 0 && initial.width <= page.viewportSize().width + 1, path);
      assert.equal(frames.length, 1, path + ' moved after mount');
    }
  } finally {
    await context.writeArtifactJson('desktop-navigation-positions.json', { samples, unavailable, links });
  }
  assert.deepEqual(samples.filter(row => row.frames.length !== 1 || !row.frames[0]), []);
}
