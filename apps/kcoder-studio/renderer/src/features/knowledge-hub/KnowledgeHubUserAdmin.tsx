import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Button, ButtonPendingContent } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/modal-dialog'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useRetainedPageActive } from '@/components/layout/retainedPageState'
import { useTranslation } from '@/hooks/useTranslation'
import type { KnowledgeConsoleApi } from '@/kcoder/knowledgeHubConsole'
import { FIELD_CLASS } from './KnowledgeHubKbSettingsFields'

type UserRole = 'user' | 'admin'
type MemberRole = 'viewer' | 'editor' | 'owner'

type User = {
  id: string
  username: string
  displayName?: string | null
  email?: string | null
  role: UserRole
  clearance: number
  disabled?: boolean
  lockedUntil?: string | null
  mustChangePassword?: boolean
  workspaces?: { id: string; role: MemberRole }[]
}

type Member = { userId: string; username: string; displayName?: string | null; role: MemberRole; clearance: number }
type Page<T> = { items: T[]; nextCursor?: string | null }
type ListMode = 'users' | 'workspaceMembers'
type Editor =
  | { kind: 'create' }
  | { kind: 'edit' | 'reset'; user: User }
  | { kind: 'member'; member: Pick<Member, 'userId' | 'username' | 'displayName'>; role: MemberRole }
  | { kind: 'confirm'; label: string; target: string; action: string; params: Record<string, unknown> }

const PAGE_SIZE = 50
const PASSWORD_MIN = 10
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/
const USER_ROLES: UserRole[] = ['user', 'admin']
const MEMBER_ROLES: MemberRole[] = ['viewer', 'editor', 'owner']
const CLEARANCES = [0, 1, 2, 3]
const nameOf = (entry: { displayName?: string | null; username: string }) => entry.displayName || entry.username

export function KnowledgeHubUserAdmin({ api }: { api: KnowledgeConsoleApi }) {
  const active = useRetainedPageActive()
  const { connectionId, revision, activeWorkspaceId, principal } = api.connection
  return active ? <UserAdminView key={JSON.stringify([connectionId, revision, activeWorkspaceId, principal.userId])} api={api} /> : null
}

function UserAdminView({ api }: { api: KnowledgeConsoleApi }) {
  const { t } = useTranslation('knowledgeHub')
  const { principal, activeWorkspaceId, workspaces } = api.connection
  const workspace = workspaces.find(item => item.id === activeWorkspaceId)
  const canManageUsers = principal.role === 'admin'
  const canManageMembers = Boolean(activeWorkspaceId && (canManageUsers || workspace?.role === 'owner'))
  const [mode, setMode] = useState<ListMode>(canManageUsers ? 'users' : 'workspaceMembers')
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [revision, setRevision] = useState(0)
  const [loaded, setLoaded] = useState<{ key: string; page?: Page<User | Member>; failed?: boolean }>({ key: '' })
  const listKey = JSON.stringify([mode, query, revision])
  const page = loaded.key === listKey ? loaded.page : undefined
  const listFailed = loaded.key === listKey && Boolean(loaded.failed)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [loadingUser, setLoadingUser] = useState(false)
  const inspecting = useRef(false)
  const [userFailed, setUserFailed] = useState(false)
  const morePending = useRef(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const listTicket = useRef(0)
  const owner = useRef(false)
  useEffect(() => {
    owner.current = true
    return () => { owner.current = false }
  }, [])
  const enabled = mode === 'users' ? canManageUsers : canManageMembers
  useEffect(() => {
    if (!enabled) return
    const ticket = ++listTicket.current
    let active = true
    void api.read<Page<User | Member>>(mode, { limit: PAGE_SIZE, ...(query ? { q: query } : {}) }).then(result => {
      if (active && listTicket.current === ticket) setLoaded({ key: listKey, page: result })
    }, () => {
      if (active && listTicket.current === ticket) setLoaded({ key: listKey, failed: true })
    })
    return () => { active = false }
  }, [api, enabled, listKey, mode, query])
  const reload = () => setRevision(value => value + 1)
  const more = async () => {
    if (!page?.nextCursor || morePending.current) return
    const ticket = listTicket.current
    morePending.current = true
    setLoadingMore(true)
    setLoaded({ key: listKey, page })
    try {
      const result = await api.read<Page<User | Member>>(mode, { limit: PAGE_SIZE, cursor: page.nextCursor, ...(query ? { q: query } : {}) })
      if (owner.current && listTicket.current === ticket) {
        const combined = new Map([...page.items, ...result.items].map(item => ['userId' in item ? item.userId : item.id, item]))
        setLoaded({ key: listKey, page: { ...result, items: [...combined.values()] } })
      }
    } catch {
      if (owner.current && listTicket.current === ticket) setLoaded({ key: listKey, page, failed: true })
    } finally {
      morePending.current = false
      if (owner.current) setLoadingMore(false)
    }
  }
  const selectMode = (next: ListMode) => {
    if (next === mode) return
    ++listTicket.current
    setUserFailed(false)
    setMode(next)
    setDraft('')
    setQuery('')
  }
  const inspect = async (user: User, action: 'edit' | 'member') => {
    if (inspecting.current) return
    inspecting.current = true
    setLoadingUser(true)
    setUserFailed(false)
    try {
      const profile = await api.read<User>('user', { userId: user.id })
      if (!owner.current) return
      if (action === 'edit') setEditor({ kind: 'edit', user: profile })
      else setEditor({ kind: 'member', member: { ...profile, userId: profile.id },
        role: profile.workspaces?.find(item => item.id === activeWorkspaceId)?.role ?? 'viewer' })
    } catch {
      if (owner.current) setUserFailed(true)
    } finally {
      inspecting.current = false
      if (owner.current) setLoadingUser(false)
    }
  }
  if (!canManageUsers && !canManageMembers) return null
  const locked = loadingUser || editor !== null
  return (
    <section aria-label={t('userAdmin.title')} className="min-w-0 space-y-3" data-testid="knowledge-hub-user-admin">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('userAdmin.title')}>
          {canManageUsers && <Button type="button" size="sm" variant={mode === 'users' ? 'secondary' : 'ghost'} aria-pressed={mode === 'users'}
            disabled={locked} onClick={() => selectMode('users')}>{t('userAdmin.users')}</Button>}
          {canManageMembers && <Button type="button" size="sm" variant={mode === 'workspaceMembers' ? 'secondary' : 'ghost'} aria-pressed={mode === 'workspaceMembers'}
            disabled={locked} onClick={() => selectMode('workspaceMembers')}>{t('userAdmin.members')}</Button>}
        </div>
        {mode === 'users' && <Button type="button" size="sm" disabled={locked} onClick={() => setEditor({ kind: 'create' })}>
          {t('userAdmin.create')}
        </Button>}
      </div>
      <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); setQuery(draft.trim()) }}>
        <label className="min-w-32 flex-1 text-sm text-text-secondary">
          {t('userAdmin.searchLabel')}
          <input className={FIELD_CLASS} type="search" value={draft} onChange={event => setDraft(event.target.value)} />
        </label>
        <Button size="sm" type="submit" variant="outline">{t('userAdmin.search')}</Button>
      </form>
      {listFailed ? <div className="flex flex-wrap items-center gap-2 text-sm" role="alert">
        <span>{t('userAdmin.readFailed')}</span>
        <Button type="button" size="sm" variant="ghost" onClick={reload}>{t('actions.retry')}</Button>
      </div> : !page && <p className="text-sm text-text-secondary" role="status">{t('userAdmin.loading')}</p>}
      {userFailed && <p className="text-sm text-destructive" role="alert">{t('userAdmin.readFailed')}</p>}
      {page?.items.length === 0 && <p className="text-sm text-text-secondary">{t('userAdmin.empty')}</p>}
      {page?.items.length ? <ul className="divide-y divide-border rounded-lg border border-border">
        {page.items.map(item => 'userId' in item ? (
          <li key={item.userId} className="flex flex-wrap items-center justify-between gap-2 p-3">
            <div className="min-w-0">
              <p className="break-words text-sm font-medium">{nameOf(item)}</p>
              <p className="text-xs text-text-muted">{t(`userAdmin.roles.${item.role}`)}</p>
            </div>
            <div className="flex flex-wrap gap-1">
              <Button type="button" size="sm" variant="ghost" disabled={locked}
                onClick={() => setEditor({ kind: 'member', member: item, role: item.role })}>{t('userAdmin.memberRole')}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => setEditor({
                kind: 'confirm', label: 'removeMember', target: nameOf(item), action: 'removeWorkspaceMember', params: { userId: item.userId },
              })}>{t('userAdmin.removeMember')}</Button>
            </div>
          </li>
        ) : <UserRow key={item.id} user={item} self={principal.userId === item.id} disabled={locked}
          onEdit={() => void inspect(item, 'edit')} onReset={() => setEditor({ kind: 'reset', user: item })}
          onMembership={canManageMembers ? () => void inspect(item, 'member') : undefined} onConfirm={setEditor} />)}
      </ul> : null}
      {page?.nextCursor && <Button type="button" size="sm" variant="outline" disabled={loadingMore} onClick={() => void more()}>{t('actions.loadMore')}</Button>}
      {editor && <UserAdminDialog api={api} editor={editor} onClose={() => setEditor(null)} onSaved={reload} />}
    </section>
  )
}

function UserRow({ user, self, disabled, onEdit, onReset, onMembership, onConfirm }: {
  user: User; self: boolean; disabled: boolean; onEdit: () => void; onReset: () => void;
  onMembership?: () => void; onConfirm: (editor: Editor) => void;
}) {
  const { t } = useTranslation('knowledgeHub')
  const locked = !user.disabled && Boolean(user.lockedUntil)
  const status = user.disabled ? 'disabled' : locked ? 'locked' : 'active'
  const selected = (label: string, action: string, params: Record<string, unknown> = { userId: user.id }) =>
    onConfirm({ kind: 'confirm', label, target: nameOf(user), action, params })
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 p-3">
      <div className="min-w-0">
        <p className="break-words text-sm font-medium">{nameOf(user)}</p>
        <p className="text-xs text-text-muted">@{user.username} · {t(`userAdmin.roles.${user.role}`)} · {t(`userAdmin.clearances.${user.clearance}`)} · {t(`userAdmin.statuses.${status}`)}</p>
        {user.mustChangePassword && <p className="text-xs text-text-muted">{t('userAdmin.mustChange')}</p>}
      </div>
      <div className="flex flex-wrap gap-1">
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={onEdit}>{t('userAdmin.edit')}</Button>
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={onReset}>{t('userAdmin.reset')}</Button>
        {onMembership && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={onMembership}>{t('userAdmin.membership')}</Button>}
        {locked && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => selected('unlock', 'unlockUser')}>{t('userAdmin.unlock')}</Button>}
        <Button type="button" size="sm" variant="ghost" disabled={disabled || (self && !user.disabled)}
          onClick={() => selected(user.disabled ? 'enable' : 'disable', 'updateUser', { userId: user.id, body: { disabled: !user.disabled } })}>
          {t(user.disabled ? 'userAdmin.enable' : 'userAdmin.disable')}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={disabled || self} onClick={() => selected('delete', 'deleteUser')}>{t('userAdmin.delete')}</Button>
      </div>
    </li>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block min-w-0 space-y-1 text-sm text-text-secondary"><span>{label}</span>{children}</label>
}

function UserAdminDialog({ api, editor, onClose, onSaved }: {
  api: KnowledgeConsoleApi; editor: Editor; onClose: () => void; onSaved: () => void;
}) {
  const { t } = useTranslation('knowledgeHub')
  const edited = editor.kind === 'edit' ? editor.user : null
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState(edited?.displayName ?? '')
  const [email, setEmail] = useState(edited?.email ?? '')
  const [role, setRole] = useState<UserRole>(edited?.role ?? 'user')
  const [clearance, setClearance] = useState(edited?.clearance ?? 0)
  const [memberRole, setMemberRole] = useState<MemberRole>(editor.kind === 'member' ? editor.role : 'viewer')
  const [password, setPassword] = useState('')
  const [resetMode, setResetMode] = useState<'generate' | 'manual'>('generate')
  const [temporary, setTemporary] = useState(true)
  const [generated, setGenerated] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const name = editor.kind === 'confirm' ? editor.target : editor.kind === 'member' ? nameOf(editor.member) :
    editor.kind === 'create' ? '' : nameOf(editor.user)
  const title = t(`userAdmin.${editor.kind === 'confirm' ? editor.label : editor.kind === 'member' ? 'membership' : editor.kind}`)
  const profile = { displayName: displayName.trim(), email: email.trim(), role, clearance }
  const requiresPassword = editor.kind === 'create' || editor.kind === 'reset' && resetMode === 'manual'
  const valid = (!requiresPassword || password.length >= PASSWORD_MIN) &&
    (editor.kind !== 'create' || USERNAME.test(username.trim()))
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!valid || inFlight.current || generated) return
    inFlight.current = true
    setPending(true)
    setFailed(false)
    try {
      if (editor.kind === 'create') {
        await api.write('createUser', { body: { ...profile, username: username.trim(), password,
          ...(api.connection.activeWorkspaceId ? { workspaces: [{ workspaceId: api.connection.activeWorkspaceId, role: memberRole }] } : {}) } })
      } else if (editor.kind === 'edit') {
        await api.write('updateUser', { userId: editor.user.id, body: profile })
      } else if (editor.kind === 'member') {
        await api.write('setWorkspaceMember', { userId: editor.member.userId, body: { role: memberRole } })
      } else if (editor.kind === 'confirm') {
        await api.write(editor.action, editor.params)
      } else if (resetMode === 'generate') {
        const result = await api.write<{ temporaryPassword?: string }>('resetPassword', { userId: editor.user.id, body: { generate: true } })
        if (!result.temporaryPassword) throw Error('Missing temporary password')
        if (alive.current) { setGenerated(result.temporaryPassword); onSaved() }
        return
      } else {
        await api.write('resetPassword', { userId: editor.user.id, body: { newPassword: password, temporary } })
      }
      if (alive.current) { onSaved(); onClose() }
    } catch {
      if (alive.current) setFailed(true)
    } finally {
      inFlight.current = false
      if (alive.current) {
        setPassword('')
        setPending(false)
      }
    }
  }
  const memberSelect = (
    <Field label={t('userAdmin.memberRole')}>
      <SettingsSelect aria-label={t('userAdmin.memberRole')} value={memberRole}
        onChange={event => setMemberRole(event.target.value as MemberRole)} disabled={pending}>
        {MEMBER_ROLES.map(value => <option key={value} value={value}>{t(`userAdmin.roles.${value}`)}</option>)}
      </SettingsSelect>
    </Field>
  )
  return (
    <ModalDialog title={title} testId="knowledge-hub-user-admin-dialog" closeLabel={t('actions.close')} pending={pending} onClose={onClose}>
      {name && <p className="mt-2 break-words text-sm text-text-secondary">{name}</p>}
      {generated ? (
        <div className="mt-3 space-y-2">
          <p className="text-sm text-text-secondary">{t('userAdmin.generatedOnce')}</p>
          <output className="block select-all break-all rounded-lg bg-surface p-3 font-mono text-sm" aria-label={t('userAdmin.generatedPassword')}>{generated}</output>
          <Button type="button" size="sm" onClick={onClose}>{t('actions.close')}</Button>
        </div>
      ) : <form className="mt-3 space-y-3" onSubmit={event => void submit(event)}>
        {(editor.kind === 'create' || editor.kind === 'edit') && <>
          {editor.kind === 'create' && <Field label={t('userAdmin.username')}>
            <input className={FIELD_CLASS} value={username} onChange={event => setUsername(event.target.value)} autoComplete="off" disabled={pending} maxLength={64} required />
          </Field>}
          <Field label={t('userAdmin.displayName')}>
            <input className={FIELD_CLASS} value={displayName} onChange={event => setDisplayName(event.target.value)} maxLength={64} disabled={pending} />
          </Field>
          <Field label={t('userAdmin.email')}>
            <input className={FIELD_CLASS} type="email" value={email} onChange={event => setEmail(event.target.value)} disabled={pending} />
          </Field>
          <Field label={t('userAdmin.role')}>
            <SettingsSelect aria-label={t('userAdmin.role')} value={role} onChange={event => setRole(event.target.value as UserRole)}
              disabled={pending || edited?.id === api.connection.principal.userId}>
              {USER_ROLES.map(value => <option key={value} value={value}>{t(`userAdmin.roles.${value}`)}</option>)}
            </SettingsSelect>
          </Field>
          <Field label={t('userAdmin.clearance')}>
            <SettingsSelect aria-label={t('userAdmin.clearance')} value={clearance}
              onChange={event => setClearance(Number(event.target.value))} disabled={pending}>
              {CLEARANCES.map(value => <option key={value} value={value}>{t(`userAdmin.clearances.${value}`)}</option>)}
            </SettingsSelect>
          </Field>
        </>}
        {(editor.kind === 'member' || editor.kind === 'create' && api.connection.activeWorkspaceId) && memberSelect}
        {editor.kind === 'reset' && <Field label={t('userAdmin.resetMode')}>
          <SettingsSelect aria-label={t('userAdmin.resetMode')} value={resetMode} disabled={pending} onChange={event => {
            setResetMode(event.target.value as 'generate' | 'manual')
            setPassword('')
          }}>
            <option value="generate">{t('userAdmin.generate')}</option>
            <option value="manual">{t('userAdmin.enterPassword')}</option>
          </SettingsSelect>
        </Field>}
        {requiresPassword && <>
          <Field label={t('userAdmin.password')}>
            <input className={FIELD_CLASS} type="password" autoComplete="new-password" value={password}
              minLength={PASSWORD_MIN} required disabled={pending} onChange={event => setPassword(event.target.value)} />
          </Field>
          <p className="text-xs text-text-muted">{t('userAdmin.passwordHint', { count: PASSWORD_MIN })}</p>
        </>}
        {editor.kind === 'reset' && resetMode === 'manual' && <label className="flex items-center gap-2 text-sm text-text-secondary">
          <input type="checkbox" checked={temporary} disabled={pending} onChange={event => setTemporary(event.target.checked)} />
          {t('userAdmin.temporary')}
        </label>}
        {editor.kind === 'confirm' && <p className="text-sm text-text-secondary">{t(`userAdmin.confirm.${editor.label}`, { name })}</p>}
        {failed && <p className="text-sm text-destructive" role="alert">{t('userAdmin.saveFailed')}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>{t('actions.cancel')}</Button>
          <Button type="submit" size="sm" className="relative" disabled={pending || !valid}
            variant={editor.kind === 'confirm' && ['delete', 'removeMember'].includes(editor.label) ? 'destructive' : 'primary'}>
            <ButtonPendingContent pending={pending}>{editor.kind === 'reset' && resetMode === 'generate'
              ? t('userAdmin.generate') : editor.kind === 'confirm' ? t(`userAdmin.${editor.label}`) : t('userAdmin.save')}</ButtonPendingContent>
          </Button>
        </div>
      </form>}
    </ModalDialog>
  )
}
