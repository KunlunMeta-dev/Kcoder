import { useRef, useState, type ReactNode } from 'react'
import { ChevronDown, FileUp, Plus, RefreshCw, Search, Settings2, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { TeamNotebookChange, TeamNote, TeamNoteKind } from '@/kcoder/gateway/runtime/teamWork'
import { actionClass, fieldClass, Notice, TeamSelect, Decision } from './TeamUi'
import { ProjectNotebookSources } from './ProjectNotebookSources'
import { useProjectNotebook, type NotebookProps } from './useProjectNotebook'

const kinds: TeamNoteKind[] = ['material', 'decision', 'interface', 'progress', 'risk']
const size = (text: string) => new TextEncoder().encode(text).length

export function ProjectNotebook({
  enabled,
  children,
  ...props
}: NotebookProps & { enabled?: boolean; children: ReactNode }) {
  const { t } = useTranslation('taskWorkspace')
  const [reports, setReports] = useState(false)
  if (!enabled) return children
  return (
    <section className="min-w-0 space-y-4" data-testid="team-knowledge">
      <div className="flex flex-wrap gap-1 border-b border-text-primary/10 pb-2">
        {(['shared', 'reports'] as const).map((key, index) => (
          <Button
            key={key}
            size="sm"
            className={actionClass}
            variant={reports === !!index ? 'secondary' : 'ghost'}
            aria-pressed={reports === !!index}
            onClick={() => setReports(!!index)}
          >
            {t('team.notes.' + key)}
          </Button>
        ))}
      </div>
      {reports ? (
        children
      ) : (
        <NotebookView
          key={JSON.stringify([
            props.root.deviceId,
            props.root.workspacePath,
            props.root.workId,
            props.graph.graphId,
          ])}
          {...props}
        />
      )}
    </section>
  )
}

function NotebookView(props: NotebookProps) {
  const { t } = useTranslation('taskWorkspace')
  const { page, issue, writing, pending, current, save, reconcile, refresh } =
    useProjectNotebook(props)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [editing, setEditing] = useState<'add' | 'sources'>()
  const [remove, setRemove] = useState<TeamNote>()
  const disabled = !props.active || writing || !!pending
  const finish = () => {
    setEditing(undefined)
    setRemove(undefined)
  }
  const submit = async (change: TeamNotebookChange) => {
    if (await save(change)) finish()
  }
  const author = (note: TeamNote) =>
    note.authorNodeId
      ? props.labels?.get(note.authorNodeId) || note.authorNodeId
      : t('team.notes.user')
  const notes =
    page?.notes
      .slice()
      .reverse()
      .filter(
        n =>
          (!filter || n.kind === filter) &&
          [n.title, n.body, author(n)].some(s =>
            s.toLowerCase().includes(query.trim().toLowerCase())
          )
      ) ?? []
  if (!current()) return null
  return (
    <div className="min-w-0 space-y-4" data-testid="project-notebook">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-56">
          <h3 className="text-base font-medium">
            {t('team.notes.heading', { count: page?.notes.length ?? 0 })}
          </h3>
          <p className="mt-1 text-sm text-text-secondary">
            {t(page?.sources.memberRead === false ? 'team.notes.private' : 'team.notes.hint')}
          </p>
        </div>
        <Button
          size="icon"
          variant="ghost"
          aria-label={t('team.notes.refresh')}
          disabled={disabled}
          onClick={() => void refresh()}
        >
          <RefreshCw />
        </Button>
        <Button
          size="sm"
          variant="outline"
          className={actionClass}
          disabled={disabled || !page || !!editing}
          onClick={() => setEditing('sources')}
        >
          <Settings2 />
          {t('team.notes.permissions')}
        </Button>
        <Button
          size="sm"
          className={actionClass}
          disabled={disabled || !page || !!editing}
          data-testid="team-note-add"
          onClick={() => setEditing('add')}
        >
          <Plus />
          {t('team.notes.add')}
        </Button>
      </div>
      {issue && (
        <Notice alert>
          {t('team.notes.' + issue)}
          {pending ? (
            <Button
              size="sm"
              disabled={writing || !props.active}
              variant="ghost"
              onClick={async () => {
                if (await reconcile()) finish()
              }}
            >
              {t('team.notes.confirm')}
            </Button>
          ) : (
            <Button size="sm" disabled={disabled} variant="ghost" onClick={() => void refresh()}>
              {t('team.notes.refresh')}
            </Button>
          )}
        </Notice>
      )}
      {page && (
        <>
          {editing === 'add' && <AddNote disabled={disabled} onClose={finish} onSubmit={submit} />}
          {editing === 'sources' && (
            <ProjectNotebookSources
              initial={page.sources}
              deviceId={props.root.deviceId}
              graphId={props.graph.graphId}
              current={current}
              disabled={disabled}
              onClose={finish}
              onSave={sources => void submit({ action: 'configure', sources })}
            />
          )}
          {page.notes.length > 0 ? (
            <div className="grid min-w-0 grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_11rem]">
              <label className="relative min-w-0 flex-1 basis-52">
                <Search
                  className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-muted"
                  aria-hidden
                />
                <input
                  className={fieldClass + ' pl-9'}
                  type="search"
                  value={query}
                  aria-label={t('team.notes.search')}
                  placeholder={t('team.notes.search')}
                  onChange={e => setQuery(e.target.value)}
                />
              </label>
              <TeamSelect
                aria-label={t('team.notes.filter')}
                value={filter}
                onChange={e => setFilter(e.target.value)}
              >
                <option value="">{t('team.notes.all')}</option>
                {kinds.map(k => (
                  <option key={k} value={k}>
                    {t('team.notes.' + k)}
                  </option>
                ))}
              </TeamSelect>
            </div>
          ) : (
            !editing && <Notice>{t('team.notes.empty')}</Notice>
          )}
          {page.notes.length > 0 && notes.length === 0 && <Notice>{t('team.notes.none')}</Notice>}
          <ul className="divide-y divide-text-primary/10">
            {notes.map(note => (
              <li
                className="flex min-w-0 items-start gap-2 py-3"
                key={note.id}
                data-testid="team-note"
              >
                <details className="group min-w-0 flex-1">
                  <summary className="flex cursor-pointer list-none items-center gap-3">
                    <ChevronDown
                      aria-hidden
                      className="size-4 shrink-0 -rotate-90 text-text-secondary group-open:rotate-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words text-base font-medium [overflow-wrap:anywhere]">
                        {note.title}
                      </span>
                      <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
                        <span>{t('team.notes.' + note.kind)}</span>
                        <span className="min-w-0 max-w-full truncate">{author(note)}</span>
                        <time className="ml-auto tabular-nums">
                          {new Date(note.createdAtMs).toLocaleString()}
                        </time>
                      </span>
                    </span>
                  </summary>
                  <p className="mt-3 whitespace-pre-wrap pl-7 text-sm leading-relaxed [overflow-wrap:anywhere]">
                    {note.body}
                  </p>
                </details>
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={disabled || !!editing}
                  aria-label={t('team.notes.delete', { title: note.title })}
                  onClick={() => setRemove(note)}
                >
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
          {remove && (
            <Decision
              icon={Trash2}
              danger
              disabled={disabled}
              label={t('team.notes.remove')}
              heading={t('team.notes.delete', { title: remove.title })}
              description={t('team.notes.revokeHint')}
              confirmLabel={t('team.notes.remove')}
              onCancel={() => setRemove(undefined)}
              onConfirm={() => {
                setRemove(undefined)
                void submit({ action: 'remove', id: remove.id })
              }}
            />
          )}
        </>
      )}
    </div>
  )
}

function AddNote({
  disabled,
  onClose,
  onSubmit,
}: {
  disabled: boolean
  onClose: () => void
  onSubmit: (change: TeamNotebookChange) => Promise<void>
}) {
  const { t } = useTranslation('taskWorkspace')
  const input = useRef<HTMLInputElement>(null)
  const [kind, setKind] = useState<TeamNoteKind>('material')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [reading, setReading] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const bytes = size(body.trim())
  const allowed =
    !!title.trim() &&
    size(title.trim()) <= 256 &&
    !/[\p{Cc}]/u.test(title.trim()) &&
    bytes > 0 &&
    bytes <= 32768 &&
    !body.includes('\0')
  const pick = async (file: File | undefined) => {
    if (!file) return
    setReading(true)
    try {
      if (!/\.(txt|md|markdown|csv|json)$/i.test(file.name) || file.size > 32768)
        throw Error('invalid')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      if (text.includes('\0') || !text.trim()) throw Error('invalid')
      setTitle(old => old || file.name)
      setBody(text)
      setInvalid(false)
    } catch {
      setInvalid(true)
    } finally {
      setReading(false)
    }
  }
  return (
    <fieldset
      disabled={disabled || reading}
      className="space-y-3 rounded-xl border border-text-primary/10 p-4"
    >
      <div className="grid min-w-0 grid-cols-1 items-center gap-2 sm:grid-cols-[11rem_minmax(0,1fr)]">
        <TeamSelect
          aria-label={t('team.notes.filter')}
          value={kind}
          disabled={disabled || reading}
          onChange={e => setKind(e.target.value as TeamNoteKind)}
        >
          {kinds.map(k => (
            <option key={k} value={k}>
              {t('team.notes.' + k)}
            </option>
          ))}
        </TeamSelect>
        <input
          className={fieldClass + ' flex-1 basis-44'}
          placeholder={t('team.notes.title')}
          aria-label={t('team.notes.title')}
          data-testid="team-note-title"
          value={title}
          onChange={e => setTitle(e.target.value)}
        />
      </div>
      <textarea
        className={fieldClass + ' resize-y'}
        rows={6}
        value={body}
        onChange={e => {
          setInvalid(false)
          setBody(e.target.value)
        }}
        placeholder={t('team.notes.placeholder')}
        aria-label={t('team.notes.body')}
        data-testid="team-note-body"
      />
      <input
        ref={input}
        type="file"
        hidden
        accept=".md,.markdown,.csv,.txt,.json"
        onChange={e => {
          void pick(e.target.files?.[0])
          e.target.value = ''
        }}
      />
      <p className="text-sm text-text-secondary">{t('team.notes.format')}</p>
      {(invalid || bytes > 32768 || size(title.trim()) > 256 || body.includes('\0')) && (
        <Notice alert>{t('team.notes.invalid')}</Notice>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          className={actionClass + ' mr-auto'}
          disabled={!!body}
          onClick={() => input.current?.click()}
        >
          <FileUp />
          {t('team.notes.import')}
        </Button>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t('team.notes.cancel')}
        </Button>
        <Button
          size="sm"
          data-testid="team-note-save"
          disabled={!allowed || disabled || reading}
          onClick={() =>
            void onSubmit({ action: 'add', title: title.trim(), body: body.trim(), kind })
          }
        >
          {t('team.notes.save')}
        </Button>
      </div>
    </fieldset>
  )
}
