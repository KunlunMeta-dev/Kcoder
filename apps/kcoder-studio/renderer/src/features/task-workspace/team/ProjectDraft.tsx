import { NodePolicy } from './NodePolicy'
import { DraftChanges } from './DraftChanges'
import { DraftMergePreview } from './DraftMergePreview'
import type { PausedEdit } from './draftEdit'
import { DraftCoordination } from './ProjectCoordination'
import { mergeSuggestion, proposalKey, type Proposal } from './coordination'
import { useCoordination } from './useCoordination'
import { isAgentTaskBinding } from '../../../../../shared/generated/contractGuards.mjs'
import { References } from './ProjectProgress'
import { createRandomUuid } from '@/lib/random-id'
import { useRef, useState } from 'react'
import { Check, CircleCheck, Plus, Save, Undo2 } from 'lucide-react'
import { ModelSuggestionIcon, PlanDependencyIcon, PlanTasksIcon } from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { TeamGraph, TeamNode } from '@/kcoder/gateway/runtime/teamWork'
import { reserveMember, reservedMember } from '@/kcoder/gateway/runtime/teamWorkspaceMembers'
import type { TaskWorkspaceThreadChoice } from '../NativeTaskWorkspace'

import { actionClass, fieldClass, Decision, TeamSelect } from './TeamUi'
import { TaskDependencyGraph } from './TaskDependencyGraph'
import { dependencyStages, draftStages, serializeIndependentTasks } from './dependencyStages'
import styles from './TeamWorkbench.module.css'
interface Props {
  graph?: Pick<TeamGraph, 'title' | 'nodes'>
  paused?: PausedEdit
  merge?: { paused?: PausedEdit; adopt: () => boolean }
  merged?: boolean
  conflict?: true | TeamGraph
  compare?: () => void
  copyChanges?: (nodes: TeamNode[], title: string) => void
  choices: TaskWorkspaceThreadChoice[]
  emptyChoices?: TaskWorkspaceThreadChoice[]
  busy: boolean
  policy?: boolean
  native?: boolean
  deferred?: boolean
  suggest?: (
    nodes: TeamNode[],
    title: string
  ) => Promise<
    { nodes: TeamNode[]; order: string[] } | { planningRefusal: 'duplicate' | 'limit' } | undefined
  >
  submit: (nodes: TeamNode[], title: string, save: boolean) => Promise<string[] | undefined>
  close: () => void
}

export function ProjectDraft({
  graph,
  paused,
  merge,
  merged,
  conflict,
  compare,
  copyChanges,
  choices,
  emptyChoices,
  busy,
  policy,
  native,
  deferred,
  suggest,
  submit,
  close,
}: Props) {
  const { t } = useTranslation('taskWorkspace')
  const locked = paused?.locked
  const fixed = paused?.fixedMembers && !paused.canReviseLayout
  const session = useCoordination()
  const [title, setTitle] = useState(graph?.title ?? '')
  const [nodes, setNodes] = useState<TeamNode[]>(graph?.nodes ?? [])
  const [prepare, setPrepare] = useState(false)
  const [instruction, setInstruction] = useState('')
  const [picked, setPicked] = useState('')
  const suggestButton = useRef<HTMLButtonElement>(null)
  const [confirmCost, setConfirmCost] = useState(false)
  const [confirmEdit, setConfirmEdit] = useState(false)
  const [previewMerge, setPreviewMerge] = useState(false)
  const [blocked, setBlocked] = useState('')
  const lastPinned = nodes.findLastIndex(node => locked?.includes(node.nodeId))
  const saveButton = useRef<HTMLButtonElement>(null)
  const [serial, setSerial] = useState(false)
  const [proposals, setProposals] = useState<string[][]>([])
  const [refusal, setRefusal] = useState<{ reason: 'duplicate' | 'limit'; facts: string }>()
  const [modelProposal, setModelProposal] = useState<Proposal>()
  const version = useRef(0)
  const proposing = useRef(false)
  const [previous, setPrevious] = useState<TeamNode[]>()
  const [order, setOrder] = useState<string[]>()
  const key = (threadId: string, workId?: string) => JSON.stringify([threadId, workId])
  const available = (prepare ? (emptyChoices ?? []) : choices).filter(
    c => !nodes.some(n => n.sourceThreadId === c.threadId)
  )
  const optionId = (c: TaskWorkspaceThreadChoice) =>
    prepare ? c.threadId : key(c.threadId, c.workId)
  const selected = available.find(c => optionId(c) === picked)
  const displayName = (n: TeamNode) =>
    n.title ||
    choices.find(c => c.threadId === n.sourceThreadId && c.workId === n.workId)?.title ||
    n.workId
  const update = (next: TeamNode[]) => {
    version.current++
    setPreviewMerge(false)
    setModelProposal(undefined)
    setConfirmCost(false)
    setConfirmEdit(false)
    setSerial(false)
    setBlocked('')
    setPrevious(undefined)
    setNodes(next)
    setOrder(undefined)
  }
  const validTitle = (s: string) => !!s.trim() && new TextEncoder().encode(s).length <= 512
  const validDraft =
    validTitle(title) &&
    nodes.length > 0 &&
    nodes.every(n => !reservedMember(n) || validTitle(n.title ?? ''))
  const remove = (node: TeamNode) => {
    if (fixed) return
    const dependents = nodes.filter(row => row.dependsOn.includes(node.nodeId))
    if (dependents.length) {
      setBlocked(
        t('team.changes.rewire', {
          name: displayName(node),
          names: dependents.map(displayName).join(', '),
        })
      )
      return
    }
    update(nodes.filter(row => row !== node))
  }
  const add = () => {
    if (fixed) return
    if (deferred) {
      if (validTitle(instruction) && nodes.length < 32) {
        update([...nodes, reserveMember(createRandomUuid(), instruction.trim())])
        setInstruction('')
      }
      return
    }
    if (!selected || (prepare ? !instruction.trim() : !selected.workId)) return
    let index = nodes.length + 1
    while (
      nodes.some(n => n.nodeId === 'step-' + index) ||
      graph?.nodes.some(n => n.nodeId === 'step-' + index)
    )
      index++
    update([
      ...nodes,
      {
        nodeId: 'step-' + index,
        sourceThreadId: selected.threadId,
        workId: prepare ? createRandomUuid() : selected.workId!,
        ...(prepare ? { scopeRef: 'prepare', title: instruction.trim() } : {}),
        dependsOn: [],
      },
    ])
    setPicked('')
    setInstruction('')
  }
  const stages = order ? dependencyStages(nodes, order) : draftStages(nodes)
  const tooManyEdges = nodes.reduce((count, node) => count + node.dependsOn.length, 0) > 128
  const canSave = validDraft && !!stages && !tooManyEdges && !confirmCost && !conflict
  const sequence = !locked && validDraft ? serializeIndependentTasks(nodes) : undefined
  const facts = proposalKey(title, nodes, displayName)
  const priorRefusal =
    refusal?.reason === 'limit' || refusal?.facts === facts ? refusal?.reason : undefined
  const suggestedAlready = !!priorRefusal || proposals.some(keys => keys.includes(facts))
  const proposalLimit = proposals.length >= 3
  const staleExpert = nodes.some(node => {
    if (!node.expert) return false
    const binding = choices.find(
      c => c.threadId === node.sourceThreadId && c.workId === node.workId
    )?.board?.task.runtimeHandle?.agentDefinition
    return (
      !isAgentTaskBinding(binding) ||
      binding.source !== 'expert' ||
      binding.definition.id !== node.expert.id ||
      binding.definition.version !== node.expert.version ||
      binding.definition.definitionSha256 !== node.expert.definitionSha256
    )
  })
  const canSuggest = suggest && !locked && session.mode !== 'off'
  const propose = async () => {
    if (
      !canSuggest ||
      !confirmCost ||
      busy ||
      proposing.current ||
      suggestedAlready ||
      proposalLimit ||
      staleExpert ||
      conflict ||
      !validDraft ||
      !stages ||
      tooManyEdges
    )
      return
    const request = version.current
    const original: Proposal = {
      source: 'model',
      objective: title.trim(),
      changes: [],
      choice: 'unknown',
    }
    proposing.current = true
    setProposals(current => [...current, [facts]])
    setConfirmCost(false)
    setPrevious(undefined)
    setModelProposal(undefined)
    const result = await suggest(nodes, title.trim())
      .catch(() => undefined)
      .finally(() => {
        proposing.current = false
      })
    if (request !== version.current) return
    if (!result) {
      session.record(original)
      setModelProposal(original)
      return
    }
    if ('planningRefusal' in result) {
      // This host rejected the request before a model call. Do not count it
      // as an issued request or erase an earlier proposal from the history.
      setProposals(current => current.filter(keys => keys[0] !== facts))
      setRefusal({ reason: result.planningRefusal, facts })
      return
    }
    const merged = mergeSuggestion(nodes, result)
    if (!merged) {
      session.record({ ...original, choice: 'invalid' })
      setBlocked(t('team.planner.conflict'))
      return
    }
    const names = new Map(nodes.map(n => [n.nodeId, displayName(n)]))
    const proposal: Proposal = {
      ...original,
      choice: merged.changes.length ? 'draft' : 'unchanged',
      changes: merged.changes.map(([from, to]) => names.get(from) + ' → ' + names.get(to)),
      expected: merged.changes.map(([from, to]) => ({ nodeId: to, dependsOn: [from] })),
    }
    session.record(proposal)
    if (merged.changes.length) update(merged.nodes)
    setModelProposal(proposal)
    if (!merged.changes.length) return
    const output = proposalKey(title, merged.nodes, displayName)
    setProposals(current => current.map(keys => (keys[0] === facts ? [facts, output] : keys)))
    if (dependencyStages(merged.nodes, result.order)) setOrder(result.order)
    setPrevious(nodes)
  }
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      {locked && (
        <p role="status" className="text-sm text-text-secondary">
          {t('team.changes.paused')}
        </p>
      )}
      {paused?.fixedMembers && (
        <p role="status" className="text-sm text-text-secondary">
          {t(fixed ? 'team.draftMerge.fixed' : 'team.draftMerge.readOnly')}
        </p>
      )}
      <label className="block space-y-1.5">
        <span className="text-sm font-medium">{t('team.project')}</span>
        <input
          className={fieldClass}
          value={title}
          maxLength={512}
          disabled={!!locked}
          placeholder={t('team.example')}
          onChange={event => {
            version.current++
            setModelProposal(undefined)
            setTitle(event.target.value)
            setPreviewMerge(false)
            setConfirmEdit(false)
            setConfirmCost(false)
            setPrevious(undefined)
            setOrder(undefined)
          }}
        />
      </label>
      <DraftCoordination
        session={session}
        title={title}
        nodes={nodes}
        label={displayName}
        change={update}
        allowPriority={!!policy && !!deferred && !locked}
        valid={validDraft && !!stages && !tooManyEdges}
        disabled={busy || !!conflict || confirmCost || confirmEdit}
        onModeChange={() => {
          version.current++
          setConfirmCost(false)
          setConfirmEdit(false)
        }}
      />
      <div className="min-w-0 space-y-2.5">
        <div className={styles.toolbar}>
          <h3 className="flex items-center gap-2 text-base font-semibold">
            <PlanTasksIcon className="size-4 text-text-secondary" aria-hidden="true" />
            {t('team.nodes')}
            <span className="text-xs font-normal tabular-nums text-text-secondary">
              {nodes.length} / 32
            </span>
          </h3>
          {!deferred && emptyChoices && (
            <label className="flex min-h-8 cursor-pointer items-center gap-2 text-sm text-text-secondary">
              <input
                type="checkbox"
                checked={prepare}
                onChange={e => {
                  setPrepare(e.target.checked)
                  setPicked('')
                }}
              />
              {t('team.prepare')}
            </label>
          )}
        </div>
        {prepare && available.length > 0 && nodes.length < 32 && (
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">{t('team.instruction')}</span>
            <input
              className={fieldClass}
              value={instruction}
              maxLength={512}
              onChange={e => setInstruction(e.target.value)}
            />
          </label>
        )}
        {deferred ? (
          !fixed &&
          nodes.length < 32 && (
            <div className={styles.sourceRow}>
              <input
                className={fieldClass}
                aria-label={t('team.instruction')}
                maxLength={512}
                placeholder={t('team.requirementPlaceholder')}
                value={instruction}
                onChange={e => setInstruction(e.target.value)}
              />
              <Button
                className={actionClass}
                size="sm"
                variant="outline"
                disabled={!validTitle(instruction)}
                onClick={add}
              >
                <Plus aria-hidden="true" />
                {t('team.add')}
              </Button>
            </div>
          )
        ) : available.length > 0 && nodes.length < 32 ? (
          <div className={styles.sourceRow}>
            <TeamSelect
              aria-label={t(prepare ? 'team.chooseEmpty' : 'team.choose')}
              value={picked}
              disabled={busy}
              onChange={e => setPicked(e.target.value)}
            >
              <option value="">{t(prepare ? 'team.chooseEmpty' : 'team.choose')}</option>
              {available.map(c => (
                <option key={optionId(c)} value={optionId(c)}>
                  {c.title}
                </option>
              ))}
            </TeamSelect>
            <Button
              className={actionClass + ' md:min-h-9'}
              variant="outline"
              size="sm"
              disabled={!selected || nodes.length >= 32 || (prepare && !instruction.trim())}
              onClick={add}
            >
              <Plus aria-hidden="true" />
              {t('team.add')}
            </Button>
          </div>
        ) : !nodes.length || prepare ? (
          <p className="text-sm text-text-secondary">{t('team.noChoices')}</p>
        ) : null}
        {!deferred && !nodes.length && available.length > 0 && (
          <p className="rounded-xl bg-surface p-5 text-center text-sm text-text-secondary">
            {t('team.addHint')}
          </p>
        )}
      </div>
      {nodes.length > 0 && (
        <div className="min-w-0 space-y-3 border-t border-text-primary/10 pt-4">
          {nodes.length > 1 && (
            <div className={styles.toolbar}>
              <div className="min-w-0">
                <h3 className="flex items-center gap-2 text-base font-medium">
                  <PlanDependencyIcon className="size-4" aria-hidden="true" />
                  {t('team.depends')}
                </h3>
                <p className="mt-1 text-xs text-text-secondary">{t('team.precedes')}</p>
              </div>
              {sequence && !confirmCost && (
                <Button
                  type="button"
                  className={actionClass}
                  variant="outline"
                  size="sm"
                  title={t('team.planner.serialHint')}
                  onClick={() => {
                    update(sequence)
                    setSerial(true)
                    setPrevious(nodes)
                  }}
                >
                  {t('team.planner.serial')}
                </Button>
              )}
              {canSuggest && !confirmCost && (
                <Button
                  ref={suggestButton}
                  className={actionClass}
                  variant="outline"
                  size="sm"
                  disabled={!canSave || staleExpert || proposalLimit || suggestedAlready}
                  onClick={() => setConfirmCost(true)}
                >
                  <ModelSuggestionIcon aria-hidden="true" />
                  {t('team.suggest')}
                </Button>
              )}
            </div>
          )}
          {canSuggest && priorRefusal && (
            <p
              role="status"
              className="text-xs text-text-secondary"
              data-testid="team-planning-refusal"
            >
              {t('team.coordination.refusal.' + priorRefusal)}
            </p>
          )}
          {canSuggest && !priorRefusal && (proposalLimit || suggestedAlready) && (
            <p className="text-xs text-text-secondary">
              {t(proposalLimit ? 'team.planner.limit' : 'team.planner.unchanged')}
            </p>
          )}
          {canSuggest && confirmCost && (
            <Decision
              label={t('team.suggest')}
              icon={ModelSuggestionIcon}
              heading={
                <>
                  {t('team.costHeading')} · {title.trim()}
                </>
              }
              description={t('team.cost', { count: nodes.length })}
              confirmLabel={t('team.authorize')}
              disabled={staleExpert || !!conflict}
              cancelLabel={t('team.declineCost')}
              onConfirm={() => void propose()}
              onCancel={() => {
                setConfirmCost(false)
                requestAnimationFrame(() => suggestButton.current?.focus())
              }}
            />
          )}
          <div className="grid min-w-0 gap-4">
            {blocked && (
              <p role="alert" className="text-sm text-destructive">
                {blocked}
              </p>
            )}
            <ol className={styles.steps}>
              {nodes.map((node, i) => (
                <li key={node.nodeId} className={styles.step}>
                  <span aria-hidden="true" className={styles.number + ' mt-0.5 text-xs'}>
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  <fieldset className="min-w-0 space-y-2" disabled={locked?.includes(node.nodeId)}>
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <div className={styles.identifiers + ' flex-1'}>
                        {deferred && reservedMember(node) ? (
                          <input
                            className={fieldClass}
                            maxLength={512}
                            aria-label={t('team.nodeNumber', { index: i + 1 })}
                            value={node.title ?? ''}
                            onChange={e =>
                              update(
                                nodes.map(n => (n === node ? { ...n, title: e.target.value } : n))
                              )
                            }
                          />
                        ) : (
                          <h4 className="flex min-h-8 min-w-0 items-center text-base font-medium">
                            {displayName(node)}
                          </h4>
                        )}
                        <References
                          items={{
                            node: node.nodeId,
                            work: reservedMember(node) ? undefined : node.workId,
                            thread: reservedMember(node) ? undefined : node.sourceThreadId,
                          }}
                        />
                      </div>
                      <Button
                        className={actionClass + ' shrink-0 px-2 hover:text-destructive'}
                        variant="ghost"
                        size="sm"
                        title={t('team.remove', { name: displayName(node) })}
                        aria-label={t('team.remove', { name: displayName(node) })}
                        disabled={fixed || i <= lastPinned}
                        onClick={() => remove(node)}
                      >
                        {t('team.removeLabel')}
                      </Button>
                    </div>
                    {policy && (
                      <NodePolicy
                        node={node}
                        title={displayName(node)}
                        native={!!native}
                        source={choices.find(
                          choice =>
                            choice.threadId === node.sourceThreadId && choice.workId === node.workId
                        )}
                        change={next => update(nodes.map(item => (item === node ? next : item)))}
                      />
                    )}
                    {nodes.length > 1 && (
                      <fieldset className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-text-secondary">
                        <legend className="sr-only">
                          {displayName(node)} · {t('team.depends')}
                        </legend>
                        <span className="text-xs" aria-hidden="true">
                          {t('team.depends')}
                        </span>
                        {nodes
                          .filter(n => n !== node)
                          .map(n => (
                            <label key={n.nodeId} className={styles.checkbox}>
                              <input
                                type="checkbox"
                                checked={node.dependsOn.includes(n.nodeId)}
                                onChange={e =>
                                  update(
                                    nodes.map(item =>
                                      item !== node
                                        ? item
                                        : {
                                            ...item,
                                            dependsOn: e.target.checked
                                              ? [...node.dependsOn, n.nodeId]
                                              : node.dependsOn.filter(id => id !== n.nodeId),
                                          }
                                    )
                                  )
                                }
                              />
                              <span className="min-w-0">{displayName(n)}</span>
                            </label>
                          ))}
                      </fieldset>
                    )}
                  </fieldset>
                </li>
              ))}
            </ol>
            <aside className="min-w-0 space-y-3" aria-live="polite">
              {modelProposal && (
                <div className="space-y-1 text-sm text-text-secondary [overflow-wrap:anywhere]">
                  <p>
                    {t(
                      modelProposal.choice === 'draft'
                        ? 'team.coordination.edges'
                        : 'team.coordination.choice.' + modelProposal.choice
                    )}
                  </p>
                  {modelProposal.changes.map((line, i) => (
                    <p key={i}>{line}</p>
                  ))}
                </div>
              )}
              {stages ? (
                <TaskDependencyGraph
                  nodes={nodes.map(n => ({
                    nodeId: n.nodeId,
                    title: displayName(n),
                    dependsOn: n.dependsOn,
                  }))}
                  order={order}
                  onChange={(id, parents) =>
                    locked?.includes(id)
                      ? setBlocked(t('team.changes.locked'))
                      : update(
                          nodes.map(node =>
                            node.nodeId === id ? { ...node, dependsOn: parents } : node
                          )
                        )
                  }
                />
              ) : (
                <p className="text-sm text-destructive">{t('team.cycle')}</p>
              )}
              {previous ? (
                <>
                  <p className="flex items-start gap-2 text-sm text-text-secondary">
                    <CircleCheck
                      className="mt-0.5 size-4 shrink-0 text-success"
                      aria-hidden="true"
                    />
                    {t(serial ? 'team.planner.serialHint' : 'team.suggested')}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={actionClass}
                    onClick={() => {
                      if (modelProposal) session.undo(modelProposal)
                      update(previous)
                    }}
                  >
                    <Undo2 aria-hidden="true" />
                    {t(serial ? 'team.planner.undo' : 'team.undo')}
                  </Button>
                </>
              ) : (
                !order &&
                stages && (
                  <p className="text-xs leading-relaxed text-text-secondary">
                    {t('team.validateHint')}
                  </p>
                )
              )}
            </aside>
          </div>
        </div>
      )}
      {tooManyEdges && (
        <p role="alert" className="text-sm text-destructive">
          {t('team.checkFields')}
        </p>
      )}
      {conflict && (
        <div className="min-w-0 space-y-2">
          <p role="status" className="text-sm text-text-secondary">
            {conflict === true
              ? t('team.changes.stale')
              : t('team.changes.compareVersion', { revision: conflict.graphRevision })}
          </p>
          <div className={styles.inline}>
            <Button
              data-testid="team-compare-draft"
              className={actionClass}
              variant="outline"
              size="sm"
              onClick={() => {
                setPreviewMerge(false)
                compare?.()
              }}
            >
              {t('team.changes.compare')}
            </Button>
            {merge && conflict !== true && (
              <Button
                data-testid="team-preview-draft-merge"
                className={actionClass}
                variant="outline"
                size="sm"
                aria-expanded={previewMerge}
                disabled={!validDraft || !stages || tooManyEdges}
                onClick={() => setPreviewMerge(value => !value)}
              >
                {t(previewMerge ? 'team.draftMerge.back' : 'team.draftMerge.preview')}
              </Button>
            )}
            {copyChanges && (
              <Button
                data-testid="team-keep-draft-copy"
                className={actionClass}
                variant="outline"
                size="sm"
                disabled={!validDraft || !stages || tooManyEdges}
                onClick={() => copyChanges(nodes, title)}
              >
                {t('team.duplicate')}
              </Button>
            )}
          </div>
          {conflict !== true && !merge && (
            <p className="text-sm text-text-secondary">{t('team.draftMerge.unavailable')}</p>
          )}
        </div>
      )}
      {graph && conflict && conflict !== true && previewMerge && merge ? (
        <DraftMergePreview
          key={conflict.graphRevision}
          base={graph}
          mine={{ title: title.trim(), nodes }}
          latest={conflict}
          paused={merge.paused}
          label={displayName}
          onApply={draft => {
            if (!merge.adopt()) return
            update(draft.nodes)
            setTitle(draft.title)
            requestAnimationFrame(() => saveButton.current?.focus())
          }}
        />
      ) : (
        graph && (
          <DraftChanges
            before={conflict && conflict !== true ? conflict : graph}
            title={title.trim()}
            nodes={nodes}
            label={displayName}
          />
        )
      )}
      {merged && !conflict && (
        <p role="status" className="text-sm text-text-secondary">
          {t('team.draftMerge.unsaved')}
        </p>
      )}
      {confirmEdit ? (
        <Decision
          label={t('team.changes.apply')}
          icon={Save}
          heading={title}
          description={t(locked ? 'team.changes.confirm' : 'team.draftMerge.confirm')}
          confirmLabel={t('team.changes.apply')}
          disabled={!canSave}
          onConfirm={() => {
            setConfirmEdit(false)
            void submit(nodes, title.trim(), true)
          }}
          onCancel={() => {
            setConfirmEdit(false)
            requestAnimationFrame(() => saveButton.current?.focus())
          }}
        />
      ) : (
        <div className={styles.toolbar + ' border-t border-text-primary/10 pt-4'}>
          <Button size="sm" variant="ghost" className={actionClass} onClick={close}>
            {t('team.cancel')}
          </Button>
          <div className={styles.actions}>
            <Button
              size="sm"
              variant="outline"
              className={actionClass}
              disabled={!nodes.length || confirmCost || (deferred && !validDraft)}
              onClick={async () => setOrder(await submit(nodes, title.trim(), false))}
            >
              <Check aria-hidden="true" />
              {t('team.validate')}
            </Button>
            <Button
              ref={saveButton}
              size="sm"
              className={actionClass}
              disabled={!canSave}
              onClick={() =>
                locked || merged ? setConfirmEdit(true) : void submit(nodes, title.trim(), true)
              }
            >
              <Save aria-hidden="true" />
              {t('team.save')}
            </Button>
          </div>
        </div>
      )}
    </fieldset>
  )
}
