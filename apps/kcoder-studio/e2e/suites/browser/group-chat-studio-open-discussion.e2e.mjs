import assert from 'node:assert/strict'
import { expect } from '../../../renderer/node_modules/@playwright/test/index.mjs'
import { startApprovalModelFixture } from '../../harness/approval-model.mjs'
import { runE2E, waitFor } from '../../harness/run-context.mjs'
import { createStudioGroup, expandConversationActivity, startConfiguredMeeting } from './group-chat-studio-fixture.mjs'

const quick = 'What is two plus two?'
const invite = 'I would like independent perspectives on the recovery trade-offs.'
const reviewer = 'The checkpoint makes the recovery time predictable.'
const tester = 'The journal preserves more of the latest work.'
const observer = 'Please test the old restore direction.'
const correction = 'Correction: consider read-only recovery.'
const newAnswer = 'Only inspect the recovery journal.'
const summary = 'Both preserve recovery. They differ on the amount of recent work retained.'

function input(body) {
  return (body.messages ?? []).flatMap(message =>
    Array.isArray(message.content) ? message.content.map(block => block.text) : [message.content]
  ).flatMap(text => {
    if (typeof text !== 'string') return []
    try { return [JSON.parse(text)] } catch { return [] }
  })
}

const textReply = content => [{ delta: { role: 'assistant', content } }, { finishReason: 'stop' }]

await runE2E(import.meta.url, {
  testId: 'group-chat-studio-open-discussion',
  tier: 'full-integration',
  modelPolicy: 'Model-independent Studio discussion scheduling and rendering with controlled Provider SSE',
}, async context => {
  const releasedReplies = new Set()
  let obsoleteRequest
  const peers = new Set()
  const unexpected = []
  const model = await startApprovalModelFixture(context, {
    usage: { prompt_tokens: 182, completion_tokens: 50, total_tokens: 232 },
    responseSteps: ({ requestNumber, body }) => {
      const data = input(body)
      const question = data.find(block => block.kind === 'user_question')?.question ?? ''
      const who = data.find(block => block.kind === 'current_chat_identity')?.yourDisplayName
      if (!who) return [{ ready: () => false }]
      if (question === quick && who === 'Architect') return textReply('Four.')
      if (question === invite && who === 'Architect') return textReply([
        '@Reviewer Inspect the checkpoint trade-off.',
        '@Reviewer Repeat the checkpoint task.',
        '@Tester Inspect the journal trade-off.',
        '@Observer This third unrequested assignment must never run.',
      ].join('\n'))
      if (question === 'Inspect the checkpoint trade-off.' && who === 'Reviewer') {
        peers.add(who)
        return [{ delta: { role: 'assistant', reasoning_content: 'Comparing time and loss.\n' } },
          { ready: () => releasedReplies.has(who), delta: { content: reviewer } }, { finishReason: 'stop' }]
      }
      if (question === 'Inspect the journal trade-off.' && who === 'Tester') {
        peers.add(who)
        return [{ ready: () => releasedReplies.has(who), delta: { role: 'assistant', content: tester } }, { finishReason: 'stop' }]
      }
      if (/^Summarize the points|^请汇总这轮/u.test(question) && who === 'Architect') {
        const history = JSON.stringify(data.findLast(block => block.kind === 'earlier_question'))
        if (!history.includes(reviewer) || !history.includes(tester)) unexpected.push('Summary omitted peer replies')
        return textReply(summary)
      }
      if (question.includes(observer) && who === 'Observer') {
        obsoleteRequest = requestNumber
        return [{ delta: { role: 'assistant', content: 'Uncommitted restore text' } }, { ready: () => false }]
      }
      if (question === correction && who === 'Architect') return textReply(newAnswer)
      unexpected.push(`${who}: ${question}`)
      return textReply('Unexpected fixture request.')
    },
  })
  const { binarySha256, page, workbench, topic } = await createStudioGroup(context, model, {
    topic: 'Recovery alternatives', members: ['Architect', 'Reviewer', 'Tester', 'Observer'],
    groupSettings: { max_members: 5, max_workers_per_provider: 4 },
  })
  const room = workbench.getByTestId('group-chat-room')
  const feed = room.getByRole('log')
  const compose = room.getByTestId('group-chat-topic-composer')
  const textbox = compose.getByRole('textbox')
  const send = async message => {
    if (message) await textbox.fill(message)
    await textbox.press('Enter')
    await expect(textbox).toHaveValue('')
  }
  await expect(room.getByTestId('group-open-discussion-mode')).toHaveText(/^(Open discussion|开放讨论)$/)
  await page.setViewportSize({ width: 1920, height: 1000 })
  const dimensions = () => textbox.evaluate(textarea => {
    const composer = textarea.closest('.group-chat-composer')
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    return { width: composer.getBoundingClientRect().width, height: textarea.getBoundingClientRect().height,
      expectedWidth: Math.min(69 * rem, composer.parentElement.clientWidth - 2 * rem) }
  })
  await expect.poll(async () => {
    const value = await dimensions()
    return Math.abs(value.width - value.expectedWidth)
  }).toBeLessThan(1)
  assert.equal((await dimensions()).height, 58)
  await context.writeArtifactJson('desktop-composer.json', await dimensions())
  await textbox.fill('Line of the current draft\n'.repeat(20))
  await expect.poll(async () => (await dimensions()).height).toBe(134)
  await textbox.fill('')

  await send(quick)
  await expect(feed.getByText('Four.', { exact: true })).toBeVisible()
  assert.equal(model.requests.length, 1)
  await send(invite)
  await waitFor(() => peers.size === 2, 15000, 'both invited members start before either answer is released')
  await expect(feed.getByTestId('group-chat-thinking')).toHaveCount(2)
  const handoff = await feed.evaluateHandle((element, names) => {
    const rows = name => Array.from(element.querySelectorAll('.group-chat-member-name'))
      .filter(label => label.textContent.trim() === name)
      .map(label => label.closest('article'))
      .filter(row => row?.getClientRects().length)
    const initial = names.map(name => rows(name)[0])
    let observations = 0
    const interruptions = []
    const sample = () => {
      observations++
      for (const name of names) {
        const count = rows(name).length
        if (count !== 1 && interruptions.length < 32) interruptions.push({ name, count })
      }
    }
    const observer = new MutationObserver(sample)
    observer.observe(element, { childList: true, subtree: true, attributes: true, characterData: true })
    return {
      stop() {
        observer.disconnect()
        sample()
        return {
          observations,
          interruptions,
          preservedNodes: Object.fromEntries(names.map((name, index) => [name,
            !!initial[index] && rows(name)[0] === initial[index]])),
        }
      },
    }
  }, ['Reviewer', 'Tester'])
  let handoffEvidence
  try {
    releasedReplies.add('Reviewer')
    await expect(feed.getByText(reviewer, { exact: true })).toBeVisible()
    await expect(feed.getByTestId('group-chat-thinking').getByText('Tester', { exact: true })).toBeVisible()
    releasedReplies.add('Tester')
    await expect(feed.getByText(tester, { exact: true })).toBeVisible()
    await expect(feed.getByText(reviewer, { exact: true })).toHaveCount(1)
    await expect(feed.getByText(tester, { exact: true })).toHaveCount(1)
  } finally {
    handoffEvidence = await handoff.evaluate(observer => observer.stop())
    await handoff.dispose()
    await context.writeArtifactJson('member-bubble-handoff.json', handoffEvidence)
  }
  assert.deepEqual(handoffEvidence.interruptions, [], 'A member bubble must not disappear or be duplicated while replies finish')
  assert.deepEqual(handoffEvidence.preservedNodes, { Reviewer: true, Tester: true },
    'Submitting a reply must update the same visible member bubble')
  const reply = feed.locator('article').filter({ hasText: reviewer })
  assert.equal(await reply.evaluate(row =>
    getComputedStyle(row.querySelector('.group-chat-member-name')).color === getComputedStyle(row.querySelector('.group-chat-bubble')).borderInlineStartColor), true)
  await page.screenshot({ path: context.pathInArtifacts('open-discussion-desktop.png') })
  await textbox.fill('Keep this draft while reading the member conversation.')
  await reply.getByRole('button', { name: /^(View process|查看过程)$/ }).click()
  const detail = room.getByTestId('group-member-conversation')
  await expect(detail).toBeVisible()
  assert.ok(await detail.getByTestId('group-member-conversation-scroll').evaluate(element =>
    Number.parseFloat(getComputedStyle(element).paddingBottom) >= 48), 'The read-only member transcript leaves space below the last message')
  await expect(detail.getByTestId('message-user').getByText(invite, { exact: true })).toBeVisible()
  const answer = detail.getByTestId('message-assistant').filter({ hasText: reviewer })
  await expect(answer.getByTestId('assistant-message-content').getByText(reviewer, { exact: true })).toBeVisible()
  await expandConversationActivity(answer)
  const thinking = answer.getByTestId('assistant-thinking-toggle')
  await expect(thinking).toBeVisible()
  if (await thinking.getAttribute('aria-expanded') === 'false') await thinking.click()
  await expect(answer.getByTestId('assistant-thinking-content')).toContainText('Comparing time and loss.')
  await page.screenshot({ path: context.pathInArtifacts('member-process.png') })
  await detail.getByTestId('group-member-conversation-back').click()
  await expect(reply.getByRole('button', { name: /^(View process|查看过程)$/ })).toBeFocused()
  await expect(textbox).toHaveValue('Keep this draft while reading the member conversation.')
  await textbox.fill('')

  await compose.getByRole('button', { name: /^(Summarize perspectives|汇总各方观点)$/ }).click()
  await send()
  await expect(feed.getByText(summary, { exact: true })).toBeVisible()
  await send(`@Observer ${observer}`)
  await waitFor(() => obsoleteRequest, 15000, 'the explicitly addressed member receives its own request')
  await send(correction)
  await expect(feed.getByText(newAnswer, { exact: true })).toBeVisible()
  await waitFor(() => model.requestOutcomes.find(item => item.requestNumber === obsoleteRequest)?.aborted,
    10000, 'the old request is cancelled after a confirmed correction')
  await expect(feed.getByText(/Reply cancelled|本次回答已取消/)).toBeVisible()
  await expect(feed.getByText('Uncommitted restore text', { exact: true })).toHaveCount(0)
  await expect(room).toHaveAttribute('data-phase', 'configuring')
  assert.deepEqual(unexpected, [])

  await page.setViewportSize({ width: 430, height: 840 })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await workbench.getByRole('button', { name: topic, exact: true }).click({ timeout: 30000 })
  await expect(feed.getByText(newAnswer, { exact: true })).toBeVisible()
  try {
    await expect(compose).toBeVisible({ timeout: 5000 })
    await expect.poll(async () => {
      const value = await dimensions()
      return Math.abs(value.width - value.expectedWidth)
    }).toBeLessThan(1)
    assert.equal(await workbench.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true)
    await expect.poll(() => feed.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(48)
    await feed.evaluate(element => { element.scrollTop = 0 })
    const latest = room.getByTestId('scroll-to-bottom-button')
    await expect(latest).toBeVisible()
    await expect(latest).toHaveAccessibleName(/^(Scroll to bottom|下拉到底)$/)
    await expect(latest.locator('svg')).toBeVisible()
    await page.screenshot({ path: context.pathInArtifacts('group-scroll-to-bottom.png') })
    await latest.click()
    await expect.poll(() => feed.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(48)
    await expect(latest).toBeHidden()
  } finally {
    const geometry = await page.evaluate(() => {
      const composer = document.querySelector('.group-chat-composer')
      return { viewport: innerWidth, width: composer?.getBoundingClientRect().width,
        parent: composer?.parentElement?.clientWidth, roomVisible: !!document.querySelector('[data-testid="group-chat-room"]') }
    })
    await context.writeArtifactJson('narrow-composer.json', geometry)
    await page.screenshot({ path: context.pathInArtifacts('open-discussion.png') })
  }
  await startConfiguredMeeting(room, { manual: true })
  await expect(room).toHaveAttribute('data-phase', 'proposing')
  return { binarySha256, actualElectron: true, singleQuickReply: true, parallelNamedPeers: [...peers],
    correctionCancelled: true, afterReload: true, deliberateMeetingStart: true, groupComposerGeometry: true, sameMemberAccent: true,
    sharedConversationRendering: true, sharedScrollToBottomButton: true, uninterruptedMemberBubbles: true }
})
