import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import type { GatewayClient } from '@/kcoder/gatewayRuntimeTypes'
import fixtures from '../../../../shared/generated/examples.group-chat.json'
import type { GroupChatDraft } from '../../../../shared/generated/contracts'
import { GroupChatCreateDialog, type GroupCreateAttempt } from './GroupChatCreateDialog'
import { MAX_DELIBERATING_MEMBERS, memberDisplayNames } from './groupChatDraft'

const models = [
  { provider: 'first', model: 'shared', label: 'First / Shared' },
  { provider: 'second', model: 'shared', label: 'Second / Shared' },
]
const created = fixtures.GroupChatCreateResult[0].value

function gateway(request: ReturnType<typeof vi.fn>, webAvailable = false): GatewayClient {
  return {
    connect: vi.fn(async () => undefined),
    supportsExperimental: (name: string) =>
      name === 'groupChatSetupV1' || (webAvailable && name === 'groupChatWebV1'),
    request,
  } as unknown as GatewayClient
}

function accepting() {
  return vi.fn(async (method: string) => {
    expect(method).toBe('group/create')
    return created
  })
}

function sent(request: ReturnType<typeof vi.fn>, method: string) {
  return (request.mock.calls as unknown as [string, unknown][])
    .filter(([name]) => name === method)
    .map(([, params]) => params)
}

function submittedDraft(request: ReturnType<typeof vi.fn>) {
  return (sent(request, 'group/create')[0] as { draft: GroupChatDraft }).draft
}

function renderDialog(
  request: ReturnType<typeof vi.fn>,
  overrides: Partial<Parameters<typeof GroupChatCreateDialog>[0]> = {}
) {
  const onCreated = vi.fn()
  const view = render(
    <GroupChatCreateDialog
      scopeKey="workspace"
      models={models}
      client={gateway(request)}
      attempt={null}
      onAttemptChange={vi.fn()}
      onCreated={onCreated}
      onClose={vi.fn()}
      {...overrides}
    />
  )
  return { ...view, onCreated }
}

const host = () => within(screen.getByTestId('group-chat-create-arbiter'))

describe('group creation dialog', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })
  afterEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it('creates a blank room from the default template with one click', async () => {
    const request = accepting()
    const { onCreated } = renderDialog(request)
    expect(screen.queryByLabelText('Topic')).toBeNull()
    expect(screen.getAllByRole('group', { name: /^Member \d+$/ })).toHaveLength(3)
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('workspace', created.room))
    const validated = submittedDraft(request)
    expect(request.mock.calls.map(([method]) => method)).toEqual(['group/create'])
    expect(validated.charter).toEqual({ topic: '', goal: '' })
    expect(validated.budget).toEqual({})
    expect(validated.author).toBe(0)
    expect(validated.members.map(member => member.displayName)).toEqual([
      'Member 1',
      'Member 2',
      'Member 3',
      'Recorder',
    ])
    // The recorder follows the host's model unless another one is chosen.
    expect(validated.members[3]).toEqual({
      displayName: 'Recorder',
      workMode: 'kcoder',
      provider: 'first',
      model: 'shared',
      role: 'recorder',
    })
  })

  it('shows member identity immediately and keeps the optional alias out of the shared request', async () => {
    const request = accepting()
    const { onCreated } = renderDialog(request, { allowLocalAlias: true })
    const row = within(screen.getByRole('group', { name: 'Member 2' }))
    expect(row.getByText('Member 2')).toBeVisible()
    fireEvent.change(row.getByLabelText('Display name'), { target: { value: 'Riley' } })
    fireEvent.click(row.getByRole('radio', { name: 'Make Riley the host' }))
    fireEvent.change(screen.getByLabelText('Local group chat name (optional)'), { target: { value: 'Private alias' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('workspace', created.room, 'Private alias'))
    expect(JSON.stringify(sent(request, 'group/create'))).not.toContain('Private alias')
    expect(submittedDraft(request).author).toBe(1)
  })

  it('stores custom instructions and a nickname on the selected member only', async () => {
    const request = accepting()
    renderDialog(request)
    const row = within(screen.getByRole('group', { name: 'Member 2' }))
    fireEvent.click(row.getByRole('button', {name: 'Advanced options'}))
    fireEvent.change(row.getByLabelText('Display name'), {target: {value: 'Riley'}})
    fireEvent.change(row.getByLabelText('System prompt'), {target: {value: 'Always check units.'}})
    fireEvent.click(screen.getByRole('button', {name: 'Create group'}))
    await waitFor(()=>expect(sent(request, 'group/create')).toHaveLength(1))
    expect(submittedDraft(request).members[1]).toMatchObject({displayName: 'Riley', systemPrompt: 'Always check units.'})
    expect(submittedDraft(request).members[0]).not.toHaveProperty('systemPrompt')
  })

  it('makes the chosen member the host and never offers the recorder', async () => {
    const request = accepting()
    renderDialog(request)
    expect(host().getAllByRole('radio')).toHaveLength(3)
    expect(host().getByRole('radio', { name: 'Make Member 1 the host' })).toBeChecked()
    const third = within(screen.getByRole('group', { name: 'Member 3' }))
    fireEvent.change(third.getByLabelText('Model'), {
      target: { value: JSON.stringify([models[1].provider, models[1].model]) },
    })
    fireEvent.click(host().getByRole('radio', { name: 'Make Member 3 the host' }))
    expect(screen.getByRole('checkbox', { name: 'Allow this group to use multiple providers' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    const draft = submittedDraft(request)
    expect(draft.author).toBe(2)
    expect(draft.allowMultipleProviders).toBe(true)
    expect(draft.members[3]).toMatchObject({ role: 'recorder', provider: 'second' })
    // Removing an earlier member keeps the same host at its new index.
    fireEvent.click(screen.getByRole('button', { name: 'Remove member 1' }))
    expect(host().getByRole('radio', { name: 'Make Member 2 the host' })).toBeChecked()
  })

  it('lets the user turn off multiple providers and still create a single-provider group', async () => {
    const request = accepting()
    renderDialog(request)
    const model = within(screen.getByRole('group', { name: 'Member 2' })).getByLabelText('Model')
    fireEvent.change(model, { target: { value: JSON.stringify([models[1].provider, models[1].model]) } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow this group to use multiple providers' }))
    const create = screen.getByRole('button', { name: 'Create group' })
    expect(create).toBeDisabled()
    fireEvent.change(model, { target: { value: JSON.stringify([models[0].provider, models[0].model]) } })
    fireEvent.click(create)
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    expect(submittedDraft(request)).not.toHaveProperty('allowMultipleProviders')
  })

  it('applies templates for member count, roles and the recorder', async () => {
    const request = accepting()
    renderDialog(request)
    expect(screen.getByTestId('group-chat-create-template').querySelectorAll('input')).toHaveLength(2)
    fireEvent.click(screen.getByRole('radio', { name: 'With a devil’s advocate' }))
    expect(screen.getAllByRole('group', { name: /^Member \d+$/ })).toHaveLength(3)
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    const draft = submittedDraft(request)
    expect(draft.members.map(member => member.role)).toEqual([
      undefined,
      undefined,
      'devils_advocate',
      'recorder',
    ])
  })

  it('shows Native validation errors without accepting a room or retaining its attempt', async () => {
    const request = vi.fn(async () => {
      throw new GatewayRpcError('GROUP_CHAT_INVALID_DRAFT', -32602, {
        errors: [{ code: 'GROUP_CHAT_MODEL_UNAVAILABLE', memberIndex: 1 }], warnings: [],
      })
    })
    const onAttemptChange = vi.fn()
    const { onCreated } = renderDialog(request, { onAttemptChange })
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    expect(await screen.findByText('Resolve the validation issues below.')).toBeVisible()
    expect(screen.getByText(/Member 2/, { selector: 'p > span' })).toBeVisible()
    expect(sent(request, 'group/create')).toHaveLength(1)
    expect(sent(request, 'group/validate')).toHaveLength(0)
    expect(onCreated).not.toHaveBeenCalled()
    expect(onAttemptChange).toHaveBeenLastCalledWith('workspace', null, expect.any(String))
  })

  it('releases a first request rejected by a target with group creation disabled', async () => {
    const request = vi.fn(async () => {
      throw new GatewayRpcError('GROUP_CHAT_DISABLED', -32000)
    })
    const onAttemptChange = vi.fn()
    renderDialog(request, { onAttemptChange })
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    expect(await screen.findByText(/current runtime target does not support/)).toBeVisible()
    const original = onAttemptChange.mock.calls[0][1] as GroupCreateAttempt
    expect(onAttemptChange).toHaveBeenLastCalledWith('workspace', null, original.clientRequestId)
  })

  it.each([false, true])('resolves a missing Git rejection for a creation attempt (restored: %s)', async restored => {
    const request = vi.fn().mockRejectedValueOnce(new GatewayRpcError('GROUP_CHAT_GIT_UNAVAILABLE', -32000))
      .mockResolvedValue(created)
    const client = gateway(request)
    const onAttemptChange = vi.fn()
    const onCreated = vi.fn()
    const restoredDraft = fixtures.GroupChatCreateParams[0].value.draft as GroupChatDraft
    function Harness() {
      const [attempt, setAttempt] = useState<GroupCreateAttempt | null>(restored ? {
        scopeKey: 'workspace',
        clientRequestId: 'original-attempt',
        draft: restoredDraft,
      } : null)
      return <GroupChatCreateDialog
        scopeKey="workspace"
        models={models}
        client={client}
        attempt={attempt}
        onAttemptChange={(scope, next, resolvedId) => {
          onAttemptChange(scope, next, resolvedId)
          setAttempt(next)
        }}
        onCreated={onCreated}
        onClose={vi.fn()}
      />
    }
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: restored ? 'Check creation' : 'Create group' }))
    expect(await screen.findByText(/Install Git and add it to PATH on that target/)).toBeVisible()
    const requestId = restored ? 'original-attempt' : expect.any(String)
    expect(sent(request, 'group/create')).toEqual([expect.objectContaining({ clientRequestId: requestId })])
    expect(onAttemptChange).toHaveBeenLastCalledWith('workspace', null, requestId)
    expect(onCreated).not.toHaveBeenCalled()
    const create = screen.getByRole('button', { name: 'Create group' })
    expect(create).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Check creation' })).not.toBeInTheDocument()

    fireEvent.click(create)
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('workspace', created.room))
    const [first, retry] = sent(request, 'group/create') as { clientRequestId: string; draft: GroupChatDraft }[]
    expect(retry.clientRequestId).not.toBe(first.clientRequestId)
    expect(retry.draft.charter).toEqual(first.draft.charter)
  })

  it('reconciles a lost creation with its original ID after reopening', async () => {
    const request = vi.fn(async () => {
      throw new GatewayRpcError('GROUP_CHAT_CREATION_UNCONFIRMED', -32000)
    })
    const client = gateway(request)
    function Harness() {
      const [attempt, setAttempt] = useState<GroupCreateAttempt | null>(null)
      const [open, setOpen] = useState(true)
      return <>
        <button onClick={() => setOpen(true)}>Reopen owned draft</button>
        {open && <GroupChatCreateDialog
          scopeKey="workspace"
          models={models}
          client={client}
          attempt={attempt}
          onAttemptChange={(_, next) => setAttempt(next)}
          onCreated={vi.fn()}
          onClose={() => setOpen(false)}
        />}
      </>
    }
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await screen.findByRole('button', { name: 'Check creation' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Close', exact: true }).at(-1)!)
    expect(screen.queryByTestId('group-chat-create')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reopen owned draft' }))
    const check = await screen.findByRole('button', { name: 'Check creation' })
    fireEvent.click(check)
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(2))
    const [first, second] = sent(request, 'group/create')
    expect(second).toEqual(first)
    expect(sent(request, 'group/validate')).toHaveLength(0)
  })

  it('defaults to room-wide web access on a supporting target', async () => {
    const request = accepting()
    const props = {
      models,
      attempt: null,
      onAttemptChange: vi.fn(),
      onCreated: vi.fn(),
      onClose: vi.fn(),
    }
    const { rerender } = render(
      <GroupChatCreateDialog {...props} scopeKey="supported" client={gateway(request, true)} />
    )
    const label = 'Allow public web access for this group'
    const web = screen.getByRole('checkbox', { name: label })
    expect(web).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    expect(submittedDraft(request)).toMatchObject({ webEnabled: true })
    rerender(<GroupChatCreateDialog {...props} scopeKey="unsupported" client={gateway(request)} />)
    expect(screen.queryByRole('checkbox', { name: label })).toBeNull()
  })

  it('honours turning off web access for the whole room', async () => {
    const request = accepting()
    render(<GroupChatCreateDialog scopeKey="opt-out" client={gateway(request, true)} models={models}
      attempt={null} onAttemptChange={vi.fn()} onCreated={vi.fn()} onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow public web access for this group' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    expect(submittedDraft(request)).not.toHaveProperty('webEnabled', true)
  })

  it('retains the original creation identity but ignores its reply after the workspace scope is replaced', async () => {
    let settle!: (value: unknown) => void
    const old = gateway(
      vi.fn(
        () =>
          new Promise(resolve => {
            settle = resolve
          })
      )
    )
    const current = gateway(vi.fn())
    const onAttemptChange = vi.fn()
    const onCreated = vi.fn()
    const props = { models, attempt: null, onAttemptChange, onCreated, onClose: vi.fn() }
    const { rerender } = render(<GroupChatCreateDialog {...props} scopeKey="old" client={old} />)
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    expect(await screen.findByRole('button', { name: 'Creating…' })).toBeDisabled()
    await waitFor(() => expect(settle).toBeTypeOf('function'))
    rerender(<GroupChatCreateDialog {...props} scopeKey="current" client={current} />)
    expect(onAttemptChange).toHaveBeenCalledTimes(1)
    expect(onAttemptChange).toHaveBeenCalledWith('old', expect.objectContaining({ clientRequestId: expect.any(String) }))
    await act(async () => settle(created))
    expect(onAttemptChange).toHaveBeenCalledTimes(1)
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('restores the host and recorder of an unconfirmed creation attempt', () => {
    const draft: GroupChatDraft = {
      charter: { topic: '', goal: '' },
      members: [
        { displayName: 'Ada', provider: 'first', model: 'shared', workMode: 'kcoder' },
        { displayName: 'Lin', provider: 'first', model: 'shared', workMode: 'kcoder' },
        {
          displayName: 'Recorder',
          provider: 'first',
          model: 'shared',
          workMode: 'kcoder',
          role: 'recorder',
        },
      ],
      author: 1,
      budget: { totalTokens: 1000 },
      language: 'en',
    }
    renderDialog(vi.fn(), {
      attempt: { scopeKey: 'workspace', clientRequestId: 'original', draft },
    })
    expect(host().getByRole('radio', { name: 'Make Lin the host' })).toBeChecked()
    expect(host().getAllByRole('radio')).toHaveLength(2)
    expect(screen.getByRole('checkbox', { name: /Recorder summarizes/ })).toBeChecked()
    expect(screen.getByRole('button', { name: 'Check creation' })).toBeEnabled()
  })

  it('captures the decision policy with the original creation identity', async () => {
    const request = accepting()
    const client = gateway(request)
    client.supportsExperimental = name => ['groupChatSetupV1', 'groupChatDecisionPolicyV2'].includes(name)
    const changed = vi.fn()
    renderDialog(request, { client, onAttemptChange: changed })
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    const original = changed.mock.calls[0][1] as GroupCreateAttempt
    expect(original.decisionPolicyV2).toBe(true)
    expect(sent(request, 'group/create')[0]).toMatchObject({
      clientRequestId: original.clientRequestId, decisionPolicyV2: true,
    })
  })

  it('does not upgrade an old unknown attempt when the target gains the new capability', async () => {
    const request = accepting()
    const client = gateway(request)
    client.supportsExperimental = name => ['groupChatSetupV1', 'groupChatDecisionPolicyV2'].includes(name)
    renderDialog(request, { client, attempt: { scopeKey: 'workspace', clientRequestId: 'old-original',
      draft: { charter: { topic: '', goal: '' }, members: models.map((model, index) => ({
        displayName: `Member ${index}`, provider: model.provider, model: model.model, workMode: 'kcoder',
      })), author: 0, budget: {}, language: 'en' } } })
    fireEvent.click(screen.getByRole('button', { name: 'Check creation' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    expect(sent(request, 'group/create')[0]).toMatchObject({ clientRequestId: 'old-original' })
    expect(sent(request, 'group/create')[0]).not.toHaveProperty('decisionPolicyV2')
  })

  it('keeps an unknown versioned attempt instead of downgrading it after capability loss', async () => {
    const request = accepting()
    const changed = vi.fn()
    const attempt: GroupCreateAttempt = { scopeKey: 'workspace', clientRequestId: 'original-versioned',
      decisionPolicyV2: true, draft: { charter: { topic: '', goal: '' },
        members: models.map((model, index) => ({ displayName: `Member ${index}`, provider: model.provider,
          model: model.model, workMode: 'kcoder' })), author: 0, budget: {}, language: 'en' } }
    renderDialog(request, { attempt, onAttemptChange: changed })
    fireEvent.click(screen.getByRole('button', { name: 'Check creation' }))
    await waitFor(() => expect(changed).toHaveBeenCalledWith('workspace', attempt))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check creation' })).toBeEnabled())
    expect(request).not.toHaveBeenCalled()
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('counts only deliberating members toward the member limit', () => {
    renderDialog(vi.fn())
    const add = screen.getByRole('button', { name: 'Add member' })
    for (let count = 3; count < MAX_DELIBERATING_MEMBERS; count++) fireEvent.click(add)
    expect(screen.getAllByRole('group', { name: /^Member \d+$/ })).toHaveLength(
      MAX_DELIBERATING_MEMBERS
    )
    expect(add).toBeDisabled()
  })

  it('carries a caller-supplied charter into the draft', async () => {
    const request = accepting()
    renderDialog(request, {
      prefill: { topic: 'Drift check', goal: 'Judge the work', background: 'User:\nraw' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    expect(submittedDraft(request).charter).toEqual({
      topic: 'Drift check',
      goal: 'Judge the work',
      background: 'User:\nraw',
    })
  })

  it('keeps review inputs and actions in one form, including while the creation is pending', async () => {
    let finish!: () => void
    const request = vi.fn(() => new Promise<typeof created>(resolve => { finish = () => resolve(created) }))
    const onClose = vi.fn()
    const onCreated = vi.fn()
    const prefill = { topic: 'Drift check', goal: 'Judge the work', background: 'Private excerpt' }
    function Review() {
      const [attempt, save] = useState<GroupCreateAttempt | null>(null)
      const [client] = useState(() => gateway(request))
      return (
        <GroupChatCreateDialog
          scopeKey="workspace" models={models} client={client} attempt={attempt}
          prefill={prefill} allowLocalAlias onAttemptChange={(_, next) => save(next)}
          onCreated={onCreated} onClose={onClose}
        />
      )
    }
    render(<Review />)
    const dialog = screen.getByRole('dialog', { name: i18n.t('groupChat:review.action') })
    expect(dialog).toHaveTextContent(prefill.goal)
    expect(dialog).not.toHaveTextContent(prefill.background)
    const close = within(dialog).getByTestId('group-chat-create-close')
    expect(close).toHaveFocus()
    const submit = within(dialog).getByRole('button', { name: 'Create group' })
    const form = submit.closest('form')!
    expect(form).toBeInstanceOf(HTMLFormElement)
    expect(dialog.querySelectorAll('form')).toHaveLength(1)
    for (const input of dialog.querySelectorAll('input,select,textarea')) expect(form).toContainElement(input)
    fireEvent.click(submit)
    expect(close).toBeDisabled()
    expect(submit).toBeDisabled()
    fireEvent.submit(form)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(request).toHaveBeenCalledOnce())
    expect(submittedDraft(request).charter).toEqual(prefill)
    await act(async () => finish())
    expect(onCreated).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledOnce()
  })

  it('preserves the original wizard for ordinary creation and closing a review sends nothing', () => {
    const request = vi.fn()
    const ordinary = renderDialog(request)
    expect(screen.queryByTestId('group-chat-create-close')).not.toBeInTheDocument()
    ordinary.unmount()
    const onClose = vi.fn()
    renderDialog(request, { prefill: { topic: 'Review', goal: 'Judge this' }, onClose })
    fireEvent.click(screen.getByTestId('group-chat-create-close'))
    expect(onClose).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
  })

  it('sends optional limits only when they are filled', async () => {
    const request = accepting()
    renderDialog(request)
    expect(screen.getByLabelText('Total tokens (optional)')).toHaveAttribute(
      'placeholder',
      'No limit'
    )
    fireEvent.change(screen.getByLabelText('Discussion messages (optional)'), {
      target: { value: '12' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    expect(submittedDraft(request).budget).toEqual({
      discussionMessages: 12,
    })
  })
})

describe('member display names', () => {
  it('follows model labels and numbers repeated names', () => {
    expect(
      memberDisplayNames([
        { named: false, displayName: '', fallback: 'Qwen' },
        { named: false, displayName: '', fallback: 'Qwen' },
        { named: true, displayName: 'Ada', fallback: 'Qwen' },
        { named: false, displayName: '', fallback: 'Qwen' },
      ])
    ).toEqual(['Qwen', 'Qwen 2', 'Ada', 'Qwen 3'])
  })
})

describe('group creation from a conversation', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })
  afterEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })
  const source = { deviceId: 'local', threadId: 'thread-42', title: 'Storage chat' }
  const sourceClient = (request: ReturnType<typeof vi.fn>) =>
    ({
      connect: vi.fn(async () => undefined),
      supportsExperimental: (name: string) =>
        name === 'groupChatSetupV1' || name === 'groupChatSourceConversationV1',
      request,
    }) as unknown as GatewayClient

  it('names the conversation and sends its thread with the creation, kept by the attempt', async () => {
    const request = accepting()
    const onAttemptChange = vi.fn()
    renderDialog(request, { client: sourceClient(request), source, onAttemptChange })
    expect(screen.getByTestId('group-chat-create-source')).toHaveTextContent(
      'From conversation: Storage chat'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    expect(sent(request, 'group/create')[0]).toMatchObject({ sourceThreadId: 'thread-42' })
    expect(onAttemptChange.mock.calls[0][1]).toMatchObject({ source })
  })

  it('leaves the conversation out when the user removes it', async () => {
    const request = accepting()
    renderDialog(request, { client: sourceClient(request), source })
    fireEvent.click(screen.getByRole('button', { name: 'Leave it out' }))
    expect(screen.queryByTestId('group-chat-create-source')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    await waitFor(() => expect(sent(request, 'group/create')).toHaveLength(1))
    expect(sent(request, 'group/create')[0]).not.toHaveProperty('sourceThreadId')
  })
})
