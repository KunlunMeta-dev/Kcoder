import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { X } from 'lucide-react'
import { workflowRouteLabels } from './workflowApi'
import { WorkflowNodeConfigFields } from './WorkflowNodeConfigFields'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkflowDefinition, WorkflowNode, WorkflowNodeKind } from './workflowApi'
const inputClass =
  'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-focus/30'
const textFields = (node: WorkflowNode) => ({
  allowedWritePaths: node.allowedWritePaths.join('\n'),
  acceptanceCriteria: node.acceptanceCriteria.join('\n'),
  expectedArtifacts: node.expectedArtifacts.join('\n'),
  config: JSON.stringify(node.config ?? {}, null, 2),
})
const lines = (value: string) =>
  value
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
export function WorkflowNodeEditor({
  definition,
  serverId,
  node,
  busy,
  onSave,
  onDelete,
  onDirty,
  onClose,
}: {
  definition: WorkflowDefinition
  onClose?: () => void
  serverId?: string
  node: WorkflowNode
  busy: boolean
  onDirty: (dirty: boolean) => void
  onSave: (node: WorkflowNode, revision: number) => Promise<boolean>
  onDelete: (id: string, revision: number) => Promise<boolean>
}) {
  const { t } = useTranslation('common')
  const [draft, setDraft] = useState(node)
  const [advanced, setAdvanced] = useState(() => textFields(node))
  const [baseRevision, setBaseRevision] = useState(definition.revision)
  const [dirty, setDirty] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [saving, setSaving] = useState(false)
  const update = (patch: Partial<WorkflowNode>) => {
    setDraft(current => ({ ...current, ...patch }))
    setDirty(true)
    onDirty(true)
  }
  if (!dirty && baseRevision !== definition.revision) {
    setDraft(node)
    setAdvanced(textFields(node))
    setBaseRevision(definition.revision)
  }
  const kind = draft.kind ?? 'agent'
  let parsedConfig: Record<string, unknown> = {}
  let configError = false
  try {
    const parsed: unknown = JSON.parse(advanced.config)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('object required')
    parsedConfig = parsed as Record<string, unknown>
  } catch {
    configError = true
  }
  const stale = baseRevision !== definition.revision
  const agentNode = kind === 'agent' ||
    (kind === 'loop' && !(parsedConfig.loop as { body?: unknown } | undefined)?.body)
  const compiledRole = node.config?.collaborationRole != null
  const turnsInvalid =
    agentNode && (!Number.isInteger(draft.maxTurns) || draft.maxTurns < 1 || draft.maxTurns > 100)
  const legacyRole = agentNode && !compiledRole && draft.agentType !== 'general'
  return (
    <fieldset
      data-testid="workflow-node-editor"
      disabled={busy || saving}
      aria-busy={busy || saving}
      aria-labelledby="workflow-node-editor-title"
      className="studio-card-spacing min-w-0 w-full shrink-0 space-y-4 overflow-y-auto rounded-xl border border-border/60 bg-background [scrollbar-gutter:stable] lg:w-80"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id="workflow-node-editor-title" className="text-base font-medium">
          {t('workflowCanvas.nodeDetails')}
        </h2>
        {onClose && (
          <Button
            size="sm"
            variant="ghost"
            data-testid="workflow-node-close"
            aria-label={t('workflowCanvas.closeNode')}
            disabled={dirty || busy}
            onClick={onClose}
          >
            <X />
          </Button>
        )}
      </div>
      <p className="break-all text-xs text-text-muted">{node.id}</p>
      {stale && (
        <div role="status" className="space-y-2 text-xs text-text-secondary">
          <p>{t('workflowCanvas.editorStale')}</p>
          <Button
            variant="secondary"
            size="sm"
            data-testid="workflow-node-reload"
            onClick={() => {
              setDraft(node)
              setAdvanced(textFields(node))
              setBaseRevision(definition.revision)
              setDirty(false)
              onDirty(false)
            }}
          >
            {t('workflowCanvas.reloadNode')}
          </Button>
        </div>
      )}
      <label className="block space-y-1 text-sm">
        {t('workflowCanvas.title')}
        <input
          data-testid="workflow-node-title"
          className={inputClass}
          value={draft.title}
          onChange={event => update({ title: event.target.value })}
          maxLength={512}
        />
      </label>
      <label className="block space-y-1 text-sm">
        {t('workflowCanvas.nodeType')}
        <SettingsSelect
          data-testid="workflow-node-kind"
          className={inputClass}
          value={kind}
          onChange={event => {
            const next = event.target.value as WorkflowNodeKind
            const defaults: Record<WorkflowNodeKind, Record<string, unknown>> = {
              agent: {},
              transform: { transform: { sourcePointer: '/input', steps: [] } },
              wait: { wait: { delayMs: 1000 } },
              human: {
                human: {
                  prompt: t('workflowCanvas.defaultHumanPrompt'),
                  responseSchema: {
                    type: 'object',
                    required: ['approved'],
                    properties: {
                      approved: {
                        type: 'boolean',
                        default: false,
                        title: t('workflowCanvas.approve'),
                      },
                    },
                    additionalProperties: false,
                  },
                  timeoutMs: 1800000,
                },
              },
              event: {
                event: {
                  name: 'task_complete',
                  payloadSchema: { type: 'object' },
                  timeoutMs: 1800000,
                },
              },
              subworkflow: {
                subworkflow: { definitionId: '', version: 1, arguments: {}, bindings: {} },
              },
              tool: { tool: { name: '', arguments: {}, bindings: {} } },
              code: { code: { source: 'return input;', timeoutMs: 1000 } },
              input: { pointer: '/input' },
              output: { pointer: '/input' },
              template: { template: '{{/input}}' },
              condition: { condition: { op: 'exists', pointer: '/input' } },
              switch: {
                switch: {
                  cases: [{ label: 'route_1', condition: { op: 'exists', pointer: '/input' } }],
                  default: 'default',
                },
              },
              merge: { mergePolicy: 'all' },
              loop: { loop: { mode: 'repeat', maxIterations: 3 } },
            }
            update({ kind: next, config: defaults[next] })
            setAdvanced(current => ({
              ...current,
              config: JSON.stringify(defaults[next], null, 2),
            }))
          }}
        >
          {(
            [
              'agent',
              'transform',
              'wait',
              'human',
              'event',
              'subworkflow',
              'tool',
              'code',
              'input',
              'template',
              'condition',
              'switch',
              'merge',
              'loop',
              'output',
            ] as const
          ).map(value => (
            <option key={value} value={value}>
              {t(`workflowCanvas.kind_${value}`)}
            </option>
          ))}
        </SettingsSelect>
      </label>
      {agentNode && (
        <>
          <label className="block space-y-1 text-sm">
            {t('workflowCanvas.prompt')}
            <textarea
              data-testid="workflow-node-prompt"
              className={inputClass}
              rows={5}
              value={draft.prompt}
              onChange={event => update({ prompt: event.target.value })}
              maxLength={16384}
            />
          </label>
          <div className="space-y-1 text-sm">
            <p>{t('workflowCanvas.role')}</p>
            <p data-testid="workflow-node-role" className="text-text-secondary">
              {compiledRole ? draft.agentType : t(legacyRole ? 'workflowCanvas.legacyAgentRole' : 'workflowCanvas.generalAgentRole')}
            </p>
            {legacyRole && (
              <>
                <p role="status" className="text-xs text-text-secondary">{t('workflowCanvas.generalAgentRoleRequired')}</p>
                <Button size="sm" variant="outline" data-testid="workflow-node-use-general"
                  onClick={() => update({ agentType: 'general' })}>
                  {t('workflowCanvas.useGeneralAgentRole')}
                </Button>
              </>
            )}
          </div>
          <label className="block space-y-1 text-sm">
            {t('workflowCanvas.maxTurns')}
            <input
              className={inputClass}
              type="number"
              min={1}
              max={100}
              aria-invalid={turnsInvalid}
              value={draft.maxTurns || ''}
              onChange={event => update({ maxTurns: Number(event.target.value) })}
            />
            {turnsInvalid && (
              <span role="alert" className="text-xs text-destructive">
                {t('workbench.maxTurnsRange')}
              </span>
            )}
          </label>
        </>
      )}
      {!configError && (
        <WorkflowNodeConfigFields
          serverId={serverId}
          kind={kind}
          config={parsedConfig}
          node={draft}
          definition={definition}
          onChange={config => {
            update({ config })
            setAdvanced(current => ({ ...current, config: JSON.stringify(config, null, 2) }))
          }}
        />
      )}
      <details>
        <summary className="cursor-pointer text-sm">{t('workflowCanvas.nodeConfig')}</summary>
        <p className="my-2 text-xs text-text-muted">{t('workflowCanvas.nodeConfigHint')}</p>
        <textarea
          data-testid="workflow-node-config"
          aria-label={t('workflowCanvas.nodeConfig')}
          className={`${inputClass} font-mono`}
          rows={7}
          value={advanced.config}
          onChange={event => {
            setAdvanced(current => ({ ...current, config: event.target.value }))
            setDirty(true)
            onDirty(true)
          }}
        />
        {configError && (
          <p role="alert" className="text-xs text-destructive">
            {t('workflowCanvas.invalidJsonObject')}
          </p>
        )}
      </details>
      <label className="block space-y-1 text-sm">
        {t('workflowCanvas.runIf')}
        <SettingsSelect
          className={inputClass}
          data-testid="workflow-run-if-source"
          value={draft.runIf?.nodeId ?? ''}
          onChange={event => {
            const nodeId = event.target.value
            update({
              runIf: nodeId
                ? {
                    nodeId,
                    equals:
                      definition.nodes.find(n => n.id === nodeId)?.kind === 'switch'
                        ? (workflowRouteLabels(definition.nodes.find(n => n.id === nodeId))[0] ??
                          '')
                        : true,
                  }
                : undefined,
              dependsOn:
                nodeId && !draft.dependsOn.includes(nodeId)
                  ? [...draft.dependsOn, nodeId]
                  : draft.dependsOn,
            })
          }}
        >
          <option value="">{t('workflowCanvas.always')}</option>
          {definition.nodes
            .filter(
              candidate =>
                candidate.id !== node.id &&
                (candidate.kind === 'condition' || candidate.kind === 'switch')
            )
            .map(candidate => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.title || candidate.id}
              </option>
            ))}
        </SettingsSelect>
      </label>
      {draft.runIf && (
        <SettingsSelect
          aria-label={t('workflowCanvas.branchValue')}
          className={inputClass}
          data-testid="workflow-run-if-value"
          value={String(draft.runIf.equals)}
          onChange={event =>
            update({
              runIf: {
                ...draft.runIf!,
                equals:
                  definition.nodes.find(n => n.id === draft.runIf?.nodeId)?.kind === 'switch'
                    ? event.target.value
                    : event.target.value === 'true',
              },
            })
          }
        >
          {definition.nodes.find(n => n.id === draft.runIf?.nodeId)?.kind === 'switch' ? (
            workflowRouteLabels(definition.nodes.find(n => n.id === draft.runIf?.nodeId)).map(
              label => (
                <option key={label} value={label}>
                  {label}
                </option>
              )
            )
          ) : (
            <>
              <option value="true">{t('workflowCanvas.trueBranch')}</option>
              <option value="false">{t('workflowCanvas.falseBranch')}</option>
            </>
          )}
        </SettingsSelect>
      )}
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm">{t('workflowCanvas.dependencies')}</legend>
        {definition.nodes
          .filter(candidate => candidate.id !== node.id)
          .map(candidate => (
            <label className="flex items-center gap-2 text-sm" key={candidate.id}>
              <Checkbox
                checked={draft.dependsOn.includes(candidate.id)}
                onChange={event =>
                  update({
                    dependsOn: event.target.checked
                      ? [...draft.dependsOn, candidate.id]
                      : draft.dependsOn.filter(id => id !== candidate.id),
                  })
                }
              />
              <span className="truncate">{candidate.title || candidate.id}</span>
            </label>
          ))}
        {draft.dependsOn
          .filter(id => !definition.nodes.some(candidate => candidate.id === id))
          .map(id => (
            <label key={id} className="flex items-center gap-2 text-sm text-destructive">
              <Checkbox
                checked
                onChange={() =>
                  update({ dependsOn: draft.dependsOn.filter(value => value !== id) })
                }
              />
              {id} ({t('workflowCanvas.missingNode')})
            </label>
          ))}
      </fieldset>
      <details>
        <summary className="cursor-pointer text-sm">{t('workflowCanvas.advanced')}</summary>
        <div className="mt-3 space-y-3">
          {(['allowedWritePaths', 'acceptanceCriteria', 'expectedArtifacts'] as const).map(
            field => (
              <label className="block space-y-1 text-sm" key={field}>
                {t(`workflowCanvas.${field}`)}
                <textarea
                  className={inputClass}
                  rows={3}
                  value={advanced[field]}
                  onChange={event => {
                    setAdvanced(current => ({ ...current, [field]: event.target.value }))
                    setDirty(true)
                    onDirty(true)
                  }}
                />
              </label>
            )
          )}
        </div>
      </details>
      {dirty && (
        <Button
          className="w-full"
          variant="secondary"
          data-testid="workflow-node-discard"
          onClick={() => {
            setDraft(node)
            setAdvanced(textFields(node))
            setBaseRevision(definition.revision)
            setDirty(false)
            onDirty(false)
          }}
        >
          {t('workflowCanvas.discardEdits')}
        </Button>
      )}
      <Button
        className="w-full"
        data-testid="workflow-node-save"
        disabled={busy || !dirty || stale || configError || legacyRole || turnsInvalid}
        onClick={() => {
          if (turnsInvalid) return
          setSaving(true)
          void onSave(
            {
              ...draft,
              config: parsedConfig,
              allowedWritePaths: lines(advanced.allowedWritePaths),
              acceptanceCriteria: lines(advanced.acceptanceCriteria),
              expectedArtifacts: lines(advanced.expectedArtifacts),
            },
            baseRevision
          )
            .then(ok => {
              if (ok) {
                setDirty(false)
                onDirty(false)
              }
            })
            .finally(() => setSaving(false))
        }}
      >
        {t('workflowCanvas.applyNode')}
      </Button>
      <Button
        className="w-full"
        variant="ghost"
        data-testid="workflow-node-delete"
        disabled={busy || stale}
        onClick={() => setConfirmDelete(true)}
      >
        {t('workflowCanvas.deleteNode')}
      </Button>
      {confirmDelete && (
        <div role="alert" className="space-y-2 text-sm">
          <p>{t('workflowCanvas.deleteConfirm')}</p>
          <Button
            variant="destructive"
            data-testid="workflow-node-delete-confirm"
            disabled={busy || stale}
            onClick={() => void onDelete(node.id, baseRevision)}
          >
            {t('workflowCanvas.deleteNode')}
          </Button>
          <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
            {t('workflowCanvas.cancel')}
          </Button>
        </div>
      )}
    </fieldset>
  )
}
