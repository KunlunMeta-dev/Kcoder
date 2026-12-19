import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { classifyKnowledgeHubFailure, type KnowledgeHubFailure } from './knowledgeHubErrors'
import { KnowledgeHubFailureLine } from './KnowledgeHubNotices'
import { LoadingLine } from './KnowledgeHubParts'
import { FIELD_CLASS } from './KnowledgeHubKbSettingsFields'

type Position = 'member' | 'head' | 'deputy'
type GrantRole = 'viewer' | 'editor' | 'manager'
type SubjectType = 'user' | 'department'
type SelectChoice = { id: string; name: string; depth?: number }
type Page<T> = { items: T[]; nextCursor?: string | null }
type Person = { userId: string; username?: string; displayName?: string }
type Department = SelectChoice & { parentId?: string | null; path?: string[]; memberCount?: number }
type DepartmentMember = Person & { position: Position; primary: boolean }
type Grant = { id: string; subjectType: SubjectType; subjectId: string; subjectName?: string; role: GrantRole; includeSubtree: boolean }
type EffectiveAccess = { userId: string; role: string; canRead: boolean; canUpload: boolean; canEdit: boolean; canManage: boolean; clearanceOk: boolean; via: string[] }
type Confirm = { title: string; description: string; write: () => Promise<unknown>; onSuccess?: () => void }

const POSITIONS: Position[] = ['member', 'head', 'deputy']
const GRANT_ROLES: GrantRole[] = ['viewer', 'editor', 'manager']
const NO_PARAMS = {}
const personName = ({ userId, displayName, username }: Person) => displayName || username || userId
const personChoice = (user: Person): SelectChoice => ({ id: user.userId, name: personName(user) })

function useAdminList<T>(api: KnowledgeConsoleApi, method: string, params: Record<string, unknown>, revision: number, enabled = true) {
  const key = JSON.stringify([method, params, revision])
  const [loaded, setLoaded] = useState<{ key: string; page?: Page<T>; failure?: KnowledgeHubFailure }>({ key: '' })
  const [nextPending, setNextPending] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    request.current = controller
    void api.read<Page<T>>(method, params).then(page => {
      if (!controller.signal.aborted) {
        setLoaded({ key, page })
        setNextPending(false)
      }
    }).catch(cause => {
      if (!controller.signal.aborted) {
        setLoaded({ key, failure: classifyKnowledgeHubFailure(cause) })
        setNextPending(false)
      }
    })
    return () => controller.abort()
  }, [api, enabled, key, method, params])
  const page = enabled && loaded.key === key ? loaded.page : undefined
  const failure = enabled && loaded.key === key ? loaded.failure : undefined
  const more = async () => {
    const controller = request.current
    if (!page?.nextCursor || nextPending || !controller || controller.signal.aborted) return
    setNextPending(true)
    try {
      const next = await api.read<Page<T>>(method, { ...params, cursor: page.nextCursor })
      if (!controller.signal.aborted) setLoaded({ key, page: { ...next, items: [...page.items, ...next.items] } })
    } catch (cause) {
      if (!controller.signal.aborted) setLoaded({ key, page, failure: classifyKnowledgeHubFailure(cause) })
    } finally {
      if (!controller.signal.aborted) setNextPending(false)
    }
  }
  return { items: page?.items ?? [], pending: enabled && !page && !failure, failure, more: page?.nextCursor ? more : undefined, nextPending }
}

function useAdminActions() {
  const alive = useRef(false)
  const inFlight = useRef(false)
  const [revision, refresh] = useState(0)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<KnowledgeHubFailure | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const run = async <T,>(action: () => Promise<T>, onSuccess?: (value: T) => void, reload = true) => {
    if (!alive.current || inFlight.current) return
    inFlight.current = true
    setPending(true)
    setFailure(null)
    try {
      const result = await action()
      if (alive.current) {
        onSuccess?.(result)
        if (reload) refresh(value => value + 1)
      }
    } catch (cause) {
      if (alive.current) setFailure(classifyKnowledgeHubFailure(cause))
    } finally {
      inFlight.current = false
      if (alive.current) setPending(false)
    }
  }
  return { revision, reload: () => refresh(value => value + 1), pending, failure, confirm, setConfirm, run }
}

type AccessActions = ReturnType<typeof useAdminActions>

function ActionStatus({ actions }: { actions: AccessActions }) {
  const { t } = useTranslation('knowledgeHub')
  const { confirm, failure, pending, run, setConfirm } = actions
  return (
    <>
      {failure && !confirm && <KnowledgeHubFailureLine failure={failure} />}
      {confirm && (
        <ModalDialog title={confirm.title} onClose={() => { if (!pending) setConfirm(null) }}
          closeLabel={t('actions.close')} pending={pending} testId="knowledge-hub-access-confirm">
          <p className="mt-3 text-sm text-text-secondary">{confirm.description}</p>
          {failure && <KnowledgeHubFailureLine failure={failure} />}
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setConfirm(null)}>{t('actions.cancel')}</Button>
            <Button type="button" size="sm" variant="destructive" disabled={pending} className="relative"
              onClick={() => void run(confirm.write, () => { confirm.onSuccess?.(); setConfirm(null) })}>
              <ButtonPendingContent pending={pending}>{t('accessAdmin.remove')}</ButtonPendingContent>
            </Button>
          </div>
        </ModalDialog>
      )}
    </>
  )
}

function Choice({ label, value, choices, empty, onChange, disabled }: {
  label: string
  value: string
  choices: SelectChoice[]
  empty?: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const id = useId()
  return (
    <div className="min-w-0 space-y-1">
      <label className="block text-sm text-text-secondary" htmlFor={id}>{label}</label>
      <SettingsSelect id={id} value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
        {empty !== undefined && <option value="">{empty}</option>}
        {choices.map(item => <option key={item.id} value={item.id}>{'\u00a0\u00a0'.repeat(Math.max(0, Math.min(item.depth ?? 0, 12)))}{item.name}</option>)}
      </SettingsSelect>
    </div>
  )
}

function Pager({ action, pending }: { action?: () => Promise<void>; pending: boolean }) {
  const { t } = useTranslation('knowledgeHub')
  return action ? <Button size="sm" variant="outline" disabled={pending} onClick={() => void action()}>{t('actions.loadMore')}</Button> : null
}

function WorkspacePeople({ label, value, onChange, people, disabled }: {
  label: string; value: string; onChange: (value: string) => void;
  people: ReturnType<typeof usePeople>; disabled: boolean;
}) {
  const { t } = useTranslation('knowledgeHub')
  return (
    <div className="space-y-2">
      <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); people.search() }}>
        <label className="min-w-32 flex-1 text-sm text-text-secondary">
          {t('accessAdmin.findMember')}
          <input className={FIELD_CLASS} value={people.draft} onChange={event => people.setDraft(event.target.value)} disabled={disabled} />
        </label>
        <Button type="submit" size="sm" variant="outline" disabled={disabled}>{t('accessAdmin.search')}</Button>
      </form>
      {people.list.failure && <KnowledgeHubFailureLine failure={people.list.failure} />}
      <Choice label={label} value={value} choices={people.list.items.map(personChoice)} empty={t('accessAdmin.chooseMember')}
        onChange={onChange} disabled={disabled || people.list.pending} />
      <Pager action={people.list.more} pending={people.list.nextPending} />
    </div>
  )
}

function usePeople(api: KnowledgeConsoleApi, revision: number, enabled = true) {
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const params = useMemo(() => ({ limit: 50, ...(query ? { q: query } : {}) }), [query])
  const list = useAdminList<Person>(api, 'workspaceMembers', params, revision, enabled)
  return { draft, setDraft, search: () => setQuery(draft.trim()), list }
}

function DepartmentEditor({ api, item, departments, actions, onClose, onSaved }: {
  api: KnowledgeConsoleApi; item: Department | null; departments: Department[]; actions: AccessActions;
  onClose: () => void; onSaved: (id: string) => void;
}) {
  const { t } = useTranslation('knowledgeHub')
  const [name, setName] = useState(item?.name ?? '')
  const [parentId, setParentId] = useState(item?.parentId ?? '')
  const allowedParents = departments.filter(department => !item || (department.id !== item.id && !department.path?.includes(item.id)))
  return (
    <ModalDialog title={t(item ? 'accessAdmin.editDepartment' : 'accessAdmin.createDepartment')}
      onClose={onClose} closeLabel={t('actions.close')} pending={actions.pending} testId="knowledge-hub-department-edit">
      <form className="mt-3 space-y-3" onSubmit={event => {
        event.preventDefault()
        if (!name.trim()) return
        const body = { name: name.trim(), parentId: parentId || null }
        void actions.run(() => item
          ? api.write<Department>('updateDepartment', { departmentId: item.id, body })
          : api.write<Department>('createDepartment', { body }), updated => onSaved(updated.id))
      }}>
        <label className="block text-sm text-text-secondary">
          {t('accessAdmin.departmentName')}
          <input className={FIELD_CLASS} value={name} onChange={event => setName(event.target.value)} required disabled={actions.pending} />
        </label>
        <Choice label={t('accessAdmin.parentDepartment')} value={parentId} choices={allowedParents} empty={t('accessAdmin.rootDepartment')}
          onChange={setParentId} disabled={actions.pending} />
        {actions.failure && <KnowledgeHubFailureLine failure={actions.failure} />}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={actions.pending}>{t('actions.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!name.trim() || actions.pending}>{t('accessAdmin.save')}</Button>
        </div>
      </form>
    </ModalDialog>
  )
}

function DepartmentMembers({ api, departmentId, owner, actions }: {
  api: KnowledgeConsoleApi; departmentId: string; owner: boolean; actions: AccessActions;
}) {
  const { t } = useTranslation('knowledgeHub')
  const params = useMemo(() => ({ departmentId, limit: 50 }), [departmentId])
  const members = useAdminList<DepartmentMember>(api, 'departmentMembers', params, actions.revision)
  const people = usePeople(api, actions.revision, owner)
  const [userId, setUserId] = useState('')
  const [position, setPosition] = useState<Position>('member')
  const [primary, setPrimary] = useState(false)
  const select = (id: string) => {
    const existing = members.items.find(item => item.userId === id)
    setUserId(id)
    setPosition(existing?.position ?? 'member')
    setPrimary(existing?.primary ?? false)
  }
  return (
    <section className="space-y-3 border-t border-border/60 pt-4">
      <h3 className="text-sm font-medium">{t('accessAdmin.departmentMembers')}</h3>
      {members.pending && <LoadingLine label={t('accessAdmin.loading')} />}
      {members.failure && <KnowledgeHubFailureLine failure={members.failure} onRetry={actions.reload} />}
      {!members.pending && !members.failure && !members.items.length && <p className="text-sm text-text-secondary">{t('accessAdmin.noMembers')}</p>}
      <ul className="space-y-2">
        {members.items.map(member => (
          <li key={member.userId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="min-w-0 break-words">{personName(member)} · {t(`accessAdmin.positions.${member.position}`)}
              {member.primary && ` · ${t('accessAdmin.primaryDepartment')}`}</span>
            {owner && (
              <span className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={() => select(member.userId)} disabled={actions.pending}>{t('accessAdmin.edit')}</Button>
                <Button size="sm" variant="ghost" disabled={actions.pending} onClick={() => actions.setConfirm({
                  title: t('accessAdmin.removeMember'), description: t('accessAdmin.confirmRemoveMember', { name: personName(member) }),
                  write: () => api.write('removeDepartmentMember', { departmentId, userId: member.userId }),
                })}>{t('accessAdmin.remove')}</Button>
              </span>
            )}
          </li>
        ))}
      </ul>
      <Pager action={members.more} pending={members.nextPending} />
      {owner && (
        <div className="space-y-3 rounded-lg border border-border/60 p-3">
          <WorkspacePeople label={t('accessAdmin.member')} value={userId} onChange={select} people={people} disabled={actions.pending} />
          <Choice label={t('accessAdmin.position')} value={position} onChange={value => setPosition(value as Position)}
            choices={POSITIONS.map(id => ({ id, name: t(`accessAdmin.positions.${id}`) }))} disabled={actions.pending} />
          <label className="flex items-center gap-2 text-sm text-text-secondary">
            <input type="checkbox" checked={primary} onChange={event => setPrimary(event.target.checked)} disabled={actions.pending} />
            {t('accessAdmin.primaryDepartment')}
          </label>
          <Button type="button" size="sm" variant="primary" disabled={!userId || actions.pending} onClick={() => void actions.run(
            () => api.write('setDepartmentMember', { departmentId, userId, body: { position, primary } }),
            () => select('')
          )}>{t('accessAdmin.saveMember')}</Button>
        </div>
      )}
    </section>
  )
}

function Departments({ api }: { api: KnowledgeConsoleApi }) {
  const { t } = useTranslation('knowledgeHub')
  const actions = useAdminActions()
  const departments = useAdminList<Department>(api, 'departments', NO_PARAMS, actions.revision)
  const [departmentId, setDepartmentId] = useState('')
  const [editor, setEditor] = useState<{ item: Department | null } | null>(null)
  const current = departments.items.find(department => department.id === departmentId) ?? departments.items[0]
  const connection = api.connection
  const owner = connection.principal?.role === 'admin' || connection.workspaces.some(workspace =>
    workspace.id === connection.activeWorkspaceId && workspace.role === 'owner'
  )
  return (
    <div className="space-y-4" data-testid="knowledge-hub-departments">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-32 flex-1">
          <Choice label={t('accessAdmin.departments')} value={current?.id ?? ''} choices={departments.items}
            empty={departments.items.length ? undefined : t('accessAdmin.noDepartments')} onChange={setDepartmentId} />
        </div>
        {owner && <Button size="sm" variant="primary" onClick={() => setEditor({ item: null })} disabled={actions.pending}>
          {t('accessAdmin.createDepartment')}
        </Button>}
      </div>
      {departments.pending && <LoadingLine label={t('accessAdmin.loading')} />}
      {departments.failure && <KnowledgeHubFailureLine failure={departments.failure} onRetry={actions.reload} />}
      <Pager action={departments.more} pending={departments.nextPending} />
      {current && (
        <>
          {owner && (
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => setEditor({ item: current })} disabled={actions.pending}>
                {t('accessAdmin.editDepartment')}
              </Button>
              <Button size="sm" variant="ghost" disabled={actions.pending} onClick={() => actions.setConfirm({
                title: t('accessAdmin.removeDepartment'), description: t('accessAdmin.confirmRemoveDepartment', { name: current.name }),
                write: () => api.write('deleteDepartment', { departmentId: current.id }),
              })}>{t('accessAdmin.removeDepartment')}</Button>
            </div>
          )}
          <DepartmentMembers key={current.id} api={api} departmentId={current.id} owner={owner} actions={actions} />
        </>
      )}
      {editor && <DepartmentEditor key={editor.item?.id ?? 'new'} api={api} item={editor.item} departments={departments.items}
        actions={actions} onClose={() => setEditor(null)} onSaved={id => { setDepartmentId(id); setEditor(null) }} />}
      {!editor && <ActionStatus actions={actions} />}
    </div>
  )
}

function Grants({ api, kbId }: { api: KnowledgeConsoleApi; kbId: string }) {
  const { t } = useTranslation('knowledgeHub')
  const actions = useAdminActions()
  const params = useMemo(() => ({ kbId }), [kbId])
  const grants = useAdminList<Grant>(api, 'grants', params, actions.revision)
  const authorized = !grants.pending && !grants.failure
  const people = usePeople(api, actions.revision, authorized)
  const departments = useAdminList<Department>(api, 'departments', NO_PARAMS, actions.revision, authorized)
  const [subjectType, setSubjectType] = useState<SubjectType>('user')
  const [subjectId, setSubjectId] = useState('')
  const [role, setRole] = useState<GrantRole>('viewer')
  const [includeSubtree, setIncludeSubtree] = useState(true)
  const [queryUserId, setQueryUserId] = useState('')
  const [effective, setEffective] = useState<EffectiveAccess | null>(null)
  const changeSubject = (type: SubjectType, id: string) => {
    const existing = grants.items.find(item => item.subjectType === type && item.subjectId === id)
    setSubjectType(type)
    setSubjectId(id)
    setRole(existing?.role ?? 'viewer')
    setIncludeSubtree(existing?.includeSubtree ?? true)
  }
  if (grants.pending) return <LoadingLine label={t('accessAdmin.loading')} />
  if (grants.failure) return <KnowledgeHubFailureLine failure={grants.failure} onRetry={actions.reload} />
  return (
    <div className="space-y-4" data-testid="knowledge-hub-grants">
      <h3 className="text-sm font-medium">{t('accessAdmin.grants')}</h3>
      {!grants.items.length && <p className="text-sm text-text-secondary">{t('accessAdmin.noGrants')}</p>}
      <ul className="space-y-2">
        {grants.items.map(grant => (
          <li key={grant.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="min-w-0 break-words">{grant.subjectName || grant.subjectId} · {t(`accessAdmin.roles.${grant.role}`)}
              {grant.includeSubtree && ` · ${t('accessAdmin.includeSubtree')}`}</span>
            <span className="flex gap-2">
              <Button size="sm" variant="ghost" disabled={actions.pending} onClick={() => changeSubject(grant.subjectType, grant.subjectId)}>
                {t('accessAdmin.edit')}
              </Button>
              <Button size="sm" variant="ghost" disabled={actions.pending} onClick={() => actions.setConfirm({
                title: t('accessAdmin.removeGrant'), description: t('accessAdmin.confirmRemoveGrant', { name: grant.subjectName || grant.subjectId }),
                write: () => api.write('removeGrant', { kbId, grantId: grant.id }),
                onSuccess: () => setEffective(null),
              })}>{t('accessAdmin.remove')}</Button>
            </span>
          </li>
        ))}
      </ul>
      <Pager action={grants.more} pending={grants.nextPending} />
      <section className="space-y-3 rounded-lg border border-border/60 p-3">
        <Choice label={t('accessAdmin.subjectType')} value={subjectType} choices={[
          { id: 'user', name: t('accessAdmin.member') }, { id: 'department', name: t('accessAdmin.department') },
        ]} onChange={value => changeSubject(value as SubjectType, '')} disabled={actions.pending} />
        {subjectType === 'user' ? (
          <WorkspacePeople label={t('accessAdmin.grantMember')} value={subjectId} people={people}
            onChange={id => changeSubject('user', id)} disabled={actions.pending} />
        ) : (
          <>
            {departments.failure && <KnowledgeHubFailureLine failure={departments.failure} />}
            <Choice label={t('accessAdmin.grantDepartment')} value={subjectId} choices={departments.items} empty={t('accessAdmin.chooseDepartment')}
              onChange={id => changeSubject('department', id)} disabled={actions.pending || departments.pending} />
            <label className="flex items-center gap-2 text-sm text-text-secondary">
              <input type="checkbox" checked={includeSubtree} onChange={event => setIncludeSubtree(event.target.checked)} disabled={actions.pending} />
              {t('accessAdmin.includeSubtree')}
            </label>
          </>
        )}
        <Choice label={t('accessAdmin.grantRole')} value={role} choices={GRANT_ROLES.map(id => ({ id, name: t(`accessAdmin.roles.${id}`) }))}
          onChange={value => setRole(value as GrantRole)} disabled={actions.pending} />
        <Button type="button" size="sm" variant="primary" disabled={!subjectId || actions.pending} onClick={() => void actions.run(
          () => api.write('setGrant', { kbId, body: { subjectType, subjectId, role, includeSubtree: subjectType === 'department' && includeSubtree } }),
          () => { changeSubject(subjectType, ''); setEffective(null) }
        )}>{t('accessAdmin.saveGrant')}</Button>
      </section>
      <section className="space-y-3 border-t border-border/60 pt-4">
        <h3 className="text-sm font-medium">{t('accessAdmin.effectiveAccess')}</h3>
        {subjectType === 'department' ? (
          <WorkspacePeople label={t('accessAdmin.accessMember')} value={queryUserId} people={people}
            disabled={actions.pending} onChange={value => { setQueryUserId(value); setEffective(null) }} />
        ) : (
          <Choice label={t('accessAdmin.accessMember')} value={queryUserId} choices={people.list.items.map(personChoice)}
            empty={t('accessAdmin.chooseMember')} disabled={actions.pending} onChange={value => { setQueryUserId(value); setEffective(null) }} />
        )}
        <Button type="button" size="sm" variant="outline" disabled={!queryUserId || actions.pending} onClick={() => {
          setEffective(null)
          void actions.run(() => api.read<EffectiveAccess>('effectiveAccess', { kbId, userId: queryUserId }), setEffective, false)
        }}>{t('accessAdmin.checkAccess')}</Button>
        {effective?.userId === queryUserId && (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 break-words text-sm" data-testid="knowledge-hub-effective-access">
            <dt className="text-text-secondary">{t('details.role')}</dt><dd>{t(`accessAdmin.roles.${effective.role}`, { defaultValue: effective.role })}</dd>
            {(['canRead', 'canUpload', 'canEdit', 'canManage', 'clearanceOk'] as const).map(field => (
              <div key={field} className="contents">
                <dt className="text-text-secondary">{field === 'clearanceOk' ? t('accessAdmin.clearanceOk') : t(`details.${field}`)}</dt>
                <dd>{t(effective[field] ? 'details.allowed' : 'details.notAllowed')}</dd>
              </div>
            ))}
            {effective.via?.length > 0 && <>
              <dt className="text-text-secondary">{t('accessAdmin.accessVia')}</dt>
              <dd>{effective.via.map(via => t(`accessAdmin.via.${via}`, { defaultValue: t('accessAdmin.unknownAccessSource') })).join(' · ')}</dd>
            </>}
          </dl>
        )}
      </section>
      <ActionStatus actions={actions} />
    </div>
  )
}

export function KnowledgeHubAccessAdmin({ api, section, kbId }: {
  api: KnowledgeConsoleApi; section: 'departments' | 'grants'; kbId?: string;
}) {
  const { t } = useTranslation('knowledgeHub')
  const { connectionId, revision, activeWorkspaceId } = api.connection
  const scope = JSON.stringify([connectionId, revision, activeWorkspaceId, section, kbId])
  if (!activeWorkspaceId) return <p className="text-sm text-text-secondary">{t('accessAdmin.chooseWorkspace')}</p>
  if (section === 'departments') return <Departments key={scope} api={api} />
  return kbId ? <Grants key={scope} api={api} kbId={kbId} /> : <p className="text-sm text-text-secondary">{t('accessAdmin.chooseKb')}</p>
}
