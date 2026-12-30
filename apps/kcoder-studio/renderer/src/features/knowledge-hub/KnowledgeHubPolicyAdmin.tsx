import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Switch } from '@/components/ui/switch'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import type { KnowledgeHubKnowledgeBase } from '../../../../shared/generated/contracts'
import { FIELD_CLASS } from './KnowledgeHubKbSettingsFields'

type RefreshableApi = KnowledgeConsoleApi & { refresh?: () => void | Promise<void> }
type Workspace = { id: string; name: string; description?: string | null }
type Department = { id: string; name: string; depth?: number }
type Model = { id: string; name: string; type: 'embedding' | 'chat' | 'rerank' | 'vlm' }
type DepartmentRole = 'none' | 'viewer' | 'editor'
type Policy = {
  departmentId: string | null
  memberAccess: DepartmentRole
  headAccess: DepartmentRole
  embeddingModelId: string | null
  chatModelId: string | null
  rerankModelId: string | null
}
type PolicyDetails = Policy & { embeddingLocked: boolean; vlm?: { enabled: boolean; modelId: string | null } }
type PolicyData = { details: PolicyDetails; models: Model[]; departments: Department[] }

const DEPARTMENT_ROLES: DepartmentRole[] = ['none', 'viewer', 'editor']

export function KnowledgeHubPolicyAdmin({ api, section, kb }: {
  api: KnowledgeConsoleApi; section: 'workspace' | 'policy'; kb?: KnowledgeHubKnowledgeBase;
}) {
  const active = useRetainedPageActive()
  if (!active || api.connection.state !== 'active') return null
  const { connectionId, revision, activeWorkspaceId, principal, workspaces } = api.connection
  const key = JSON.stringify([connectionId, revision, activeWorkspaceId, principal.userId, kb?.id])
  if (section === 'policy') return kb?.access.canManage ? <KbPolicyPanel key={key} api={api} kbId={kb.id} /> : null
  const admin = principal.role === 'admin'
  const ownsWorkspace = workspaces.some(workspace => workspace.id === activeWorkspaceId && workspace.role === 'owner')
  return admin || ownsWorkspace ? <WorkspacePanel key={key} api={api} admin={admin} /> : null
}

function usePolicyAction(api: RefreshableApi) {
  const alive = useRef(false)
  const inFlight = useRef(false)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const run = async (name: string, params: Record<string, unknown>, onSaved: () => void) => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setFailed(false)
    try {
      await api.write(name, params)
      if (alive.current) {
        onSaved()
        // Refreshing the projection is separate from the acknowledged write.
        void Promise.resolve().then(() => api.refresh?.()).catch(() => {})
      }
    } catch {
      if (alive.current) setFailed(true)
    } finally {
      inFlight.current = false
      if (alive.current) setPending(false)
    }
  }
  return { run, pending, failed }
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block min-w-0 space-y-1 text-sm text-text-secondary"><span>{label}</span>{children}</label>
}

function ReadFailure({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation('knowledgeHub')
  return <div className="flex flex-wrap items-center gap-2 text-sm" role="alert">
    <span>{t('policyAdmin.readFailed')}</span>
    <Button type="button" size="sm" variant="ghost" onClick={onRetry}>{t('actions.retry')}</Button>
  </div>
}

function WorkspacePanel({ api, admin }: { api: KnowledgeConsoleApi; admin: boolean }) {
  const { t } = useTranslation('knowledgeHub')
  const [revision, increment] = useState(0)
  const [loaded, setLoaded] = useState<{ revision: number; items?: Workspace[]; failed?: true }>()
  const [editor, setEditor] = useState<'create' | 'delete' | null>(null)
  const update = usePolicyAction(api)
  const { activeWorkspaceId } = api.connection
  const reload = () => increment(value => value + 1)
  useEffect(() => {
    let active = true
    void api.read<{ items: Workspace[] }>('workspaces').then(result => {
      if (active) setLoaded({ revision, items: result.items })
    }, () => {
      if (active) setLoaded({ revision, failed: true })
    })
    return () => { active = false }
  }, [api, revision])
  const data = loaded?.revision === revision ? loaded : undefined
  const workspace = data?.items?.find(item => item.id === activeWorkspaceId)
  const finish = () => { setEditor(null); reload() }
  return (
    <section aria-label={t('policyAdmin.workspaceTitle')} className="space-y-3" data-testid="knowledge-hub-workspace-policy">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t('policyAdmin.workspaceTitle')}</h3>
        {admin && <Button type="button" size="sm" disabled={update.pending} onClick={() => setEditor('create')}>{t('policyAdmin.createWorkspace')}</Button>}
      </div>
      {data?.failed ? <ReadFailure onRetry={reload} /> : !data ? <p className="text-sm text-text-muted" role="status">{t('policyAdmin.loading')}</p>
        : workspace ? <WorkspaceForm key={revision} actions={update} workspace={workspace} onSaved={reload}
          onDelete={admin ? () => setEditor('delete') : undefined} />
          : <p className="text-sm text-text-muted">{t('policyAdmin.noWorkspace')}</p>}
      {editor === 'create' && <CreateWorkspaceDialog api={api} onSaved={finish} onClose={() => setEditor(null)} />}
      {editor === 'delete' && workspace && <DeleteWorkspaceDialog api={api} workspace={workspace} onClose={() => setEditor(null)} onDeleted={finish} />}
    </section>
  )
}

function WorkspaceForm({ actions, workspace, onSaved, onDelete, onCancel }: {
  actions: ReturnType<typeof usePolicyAction>; workspace?: Workspace;
  onSaved: () => void; onDelete?: () => void; onCancel?: () => void;
}) {
  const { t } = useTranslation('knowledgeHub')
  const [name, setName] = useState(workspace?.name ?? '')
  const [description, setDescription] = useState(workspace?.description ?? '')
  const { run, pending, failed } = actions
  const body = {
    ...(!workspace || workspace.name.trim() !== name.trim() ? { name: name.trim() } : {}),
    ...((workspace?.description ?? '').trim() !== description.trim() ? { description: description.trim() } : {}),
  }
  const canSave = name.trim().length > 0 && Object.keys(body).length > 0 && !pending
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (canSave) void run(workspace ? 'updateWorkspace' : 'createWorkspace', { body }, onSaved)
  }
  return (
    <form className="space-y-3" onSubmit={submit}>
      <Field label={t('policyAdmin.workspaceName')}>
        <input className={FIELD_CLASS} value={name} required disabled={pending} onChange={event => setName(event.target.value)} />
      </Field>
      <Field label={t('policyAdmin.description')}>
        <textarea className={FIELD_CLASS} value={description} rows={3} disabled={pending} onChange={event => setDescription(event.target.value)} />
      </Field>
      {failed && <p className="text-sm text-destructive" role="alert">{t('policyAdmin.writeFailed')}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {onDelete && <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onDelete}>{t('policyAdmin.deleteWorkspace')}</Button>}
        {onCancel && <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onCancel}>{t('actions.cancel')}</Button>}
        <Button type="submit" size="sm" className="relative" disabled={!canSave}>
          <ButtonPendingContent pending={pending}>{t(workspace ? 'policyAdmin.save' : 'policyAdmin.createWorkspace')}</ButtonPendingContent>
        </Button>
      </div>
    </form>
  )
}

function CreateWorkspaceDialog({ api, onSaved, onClose }: { api: KnowledgeConsoleApi; onSaved: () => void; onClose: () => void }) {
  const { t } = useTranslation('knowledgeHub')
  const actions = usePolicyAction(api)
  return <ModalDialog title={t('policyAdmin.createWorkspace')} testId="knowledge-hub-workspace-create"
    closeLabel={t('actions.close')} pending={actions.pending} onClose={onClose}>
    <WorkspaceForm actions={actions} onSaved={onSaved} onCancel={onClose} />
  </ModalDialog>
}

function DeleteWorkspaceDialog({ api, workspace, onClose, onDeleted }: {
  api: KnowledgeConsoleApi; workspace: Workspace; onClose: () => void; onDeleted: () => void;
}) {
  const { t } = useTranslation('knowledgeHub')
  const { run, pending, failed } = usePolicyAction(api)
  return (
    <ModalDialog testId="knowledge-hub-workspace-delete" title={t('policyAdmin.deleteWorkspace')} closeLabel={t('actions.close')} pending={pending} onClose={onClose}>
      <p className="mt-3 text-sm text-text-secondary">{t('policyAdmin.confirmDelete', { name: workspace.name })}</p>
      {failed && <p className="mt-2 text-sm text-destructive" role="alert">{t('policyAdmin.writeFailed')}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>{t('actions.cancel')}</Button>
        <Button type="button" size="sm" variant="destructive" className="relative" disabled={pending}
          onClick={() => void run('deleteWorkspace', {}, onDeleted)}>
          <ButtonPendingContent pending={pending}>{t('policyAdmin.deleteWorkspace')}</ButtonPendingContent>
        </Button>
      </div>
    </ModalDialog>
  )
}

function KbPolicyPanel({ api, kbId }: { api: KnowledgeConsoleApi; kbId: string }) {
  const { t } = useTranslation('knowledgeHub')
  const [revision, increment] = useState(0)
  const [loaded, setLoaded] = useState<{ revision: number; data?: PolicyData; failed?: true }>()
  const reload = () => increment(value => value + 1)
  useEffect(() => {
    let active = true
    void Promise.all([
      api.read<PolicyDetails>('kbPolicy', { kbId }),
      api.read<{ items: Model[] }>('models'),
      api.read<{ items: Department[] }>('departments'),
    ]).then(([details, models, departments]) => {
      if (active) setLoaded({ revision, data: { details, models: models.items, departments: departments.items } })
    }, () => {
      if (active) setLoaded({ revision, failed: true })
    })
    return () => { active = false }
  }, [api, kbId, revision])
  const snapshot = loaded?.revision === revision ? loaded : undefined
  return (
    <section aria-label={t('policyAdmin.policyTitle')} className="space-y-3" data-testid="knowledge-hub-kb-policy">
      <h3 className="text-sm font-medium">{t('policyAdmin.policyTitle')}</h3>
      {snapshot?.failed ? <ReadFailure onRetry={reload} /> : snapshot?.data
        ? <KbPolicyForm key={revision} api={api} kbId={kbId} data={snapshot.data} onSaved={reload} />
        : <p className="text-sm text-text-muted" role="status">{t('policyAdmin.loading')}</p>}
    </section>
  )
}

function KbPolicyForm({ api, kbId, data, onSaved }: {
  api: KnowledgeConsoleApi; kbId: string; data: PolicyData; onSaved: () => void;
}) {
  const { t } = useTranslation('knowledgeHub')
  const { details, models, departments } = data
  const [draft, setDraft] = useState<Policy>({
    departmentId: details.departmentId ?? null,
    memberAccess: details.memberAccess,
    headAccess: details.headAccess,
    embeddingModelId: details.embeddingModelId ?? null,
    chatModelId: details.chatModelId ?? null,
    rerankModelId: details.rerankModelId ?? null,
  })
  const { run, pending, failed } = usePolicyAction(api)
  const [vision, setVision] = useState(details.vlm)
  const visionModels = models.filter(model => model.type === 'vlm')
  const needsVisionModel = vision?.enabled === true && !vision.modelId
  const body: Record<string, unknown> = Object.fromEntries(Object.entries(draft).filter(([field, value]) =>
    (field !== 'embeddingModelId' || !details.embeddingLocked) && value !== (details[field as keyof Policy] ?? null)))
  if (vision && (vision.enabled !== details.vlm?.enabled || vision.modelId !== details.vlm?.modelId)) body.vlm = vision
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (Object.keys(body).length && !pending && !needsVisionModel) void run('updateKbPolicy', { kbId, body }, onSaved)
  }
  const update = <K extends keyof Policy,>(key: K, value: Policy[K]) => setDraft(current => ({ ...current, [key]: value }))
  const access = (key: 'memberAccess' | 'headAccess') => (
    <Field label={t(`policyAdmin.${key}`)}>
      <SettingsSelect aria-label={t(`policyAdmin.${key}`)} value={draft[key]} disabled={pending}
        onChange={event => update(key, event.target.value as DepartmentRole)}>
        {DEPARTMENT_ROLES.map(value => <option key={value} value={value}>{t(`policyAdmin.access.${value}`)}</option>)}
      </SettingsSelect>
    </Field>
  )
  const model = (type: 'embedding' | 'chat' | 'rerank', key: 'embeddingModelId' | 'chatModelId' | 'rerankModelId') => {
    const locked = type === 'embedding' && details.embeddingLocked
    const available = models.filter(item => item.type === type)
    const value = draft[key] ?? ''
    const empty = type === 'embedding' ? 'chooseEmbedding' : type === 'chat' ? 'modelDefault' : 'noRerank'
    return (
      <Field label={t(`policyAdmin.${type}`)}>
        <SettingsSelect aria-label={t(`policyAdmin.${type}`)} value={value} disabled={pending || locked}
          onChange={event => { if (!locked) update(key, event.target.value || null) }}>
          <option value="" disabled={type === 'embedding'}>{t(`policyAdmin.${empty}`)}</option>
          {value && !available.some(item => item.id === value) && <option value={value}>{t('policyAdmin.currentUnavailable')}</option>}
          {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </SettingsSelect>
        {locked && <span className="block text-xs text-text-muted">{t('policyAdmin.embeddingLocked')}</span>}
      </Field>
    )
  }
  return (
    <form className="space-y-3" onSubmit={submit}>
      <Field label={t('policyAdmin.department')}>
        <SettingsSelect aria-label={t('policyAdmin.department')} value={draft.departmentId ?? ''} disabled={pending}
          onChange={event => update('departmentId', event.target.value || null)}>
          <option value="">{t('policyAdmin.noDepartment')}</option>
          {draft.departmentId && !departments.some(item => item.id === draft.departmentId) &&
            <option value={draft.departmentId}>{t('policyAdmin.currentUnavailable')}</option>}
          {departments.map(item => <option key={item.id} value={item.id}>
            {'\u00a0\u00a0'.repeat(Math.max(0, Math.min(item.depth ?? 0, 12)))}{item.name}
          </option>)}
        </SettingsSelect>
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        {access('memberAccess')}
        {access('headAccess')}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {model('embedding', 'embeddingModelId')}
        {model('chat', 'chatModelId')}
        {model('rerank', 'rerankModelId')}
      </div>
      {vision && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm">{t('policyAdmin.vision')}</span>
            <Switch checked={vision.enabled} aria-label={t('policyAdmin.vision')} disabled={pending}
              onCheckedChange={enabled => setVision({ ...vision, enabled })} />
          </div>
          {vision.enabled && (
            <Field label={t('policyAdmin.visionModel')}>
              <SettingsSelect aria-label={t('policyAdmin.visionModel')} value={vision.modelId ?? ''} disabled={pending}
                onChange={event => setVision({ ...vision, modelId: event.target.value || null })}>
                <option value="" disabled>{t('policyAdmin.chooseVision')}</option>
                {vision.modelId && !visionModels.some(model => model.id === vision.modelId) &&
                  <option value={vision.modelId}>{t('policyAdmin.currentUnavailable')}</option>}
                {visionModels.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
              </SettingsSelect>
              {!visionModels.length && <span className="text-xs text-text-muted">{t('policyAdmin.noVision')}</span>}
            </Field>
          )}
        </div>
      )}
      {failed && <p className="text-sm text-destructive" role="alert">{t('policyAdmin.writeFailed')}</p>}
      <div className="flex justify-end">
        <Button type="submit" size="sm" className="relative" disabled={!Object.keys(body).length || pending || needsVisionModel}>
          <ButtonPendingContent pending={pending}>{t('policyAdmin.save')}</ButtonPendingContent>
        </Button>
      </div>
    </form>
  )
}
