import { useLayoutEffect, useRef } from 'react'
import type { QuickPhrase } from '@/host/appPreferences'
import { resolveStoredWorkspacePaths } from '@/lib/workspace-path-transfer'
import type { RuntimeGoal } from '@/types/api'
import type { WorkspaceTarget } from '@/types/workspace-files'
import type { ComposerEditorHandle, ComposerEditorRef } from './ComposerProseMirrorEditor'
import type { ComposerExecutionMode } from './composerExecutionModes'
import { appendWorkspacePathReferences } from './composerPathTransfer'

type OtherDraftMode =
  | { kind: 'workflow'; definitionId?: string }
  | { kind: 'execution'; mode: ComposerExecutionMode; info?: string }

export interface QuickPhraseContext {
  scope: string
  isCurrent: () => boolean
  revision: () => number
  otherMode?: OtherDraftMode
  restore: (mode: OtherDraftMode) => void
}

type DraftMode = 'normal' | 'plan' | RuntimeGoal['mode'] | OtherDraftMode
type ModeChange = { before: DraftMode; after: DraftMode; revision?: number }

interface Options {
  composerEditorRef?: ComposerEditorRef
  quickPhraseContext?: QuickPhraseContext
  workspaceTarget?: WorkspaceTarget | null
  onFileSelect?: (files: File[]) => void
  planModeActive: boolean
  goalDraftActive: boolean
  goalDraftMode: RuntimeGoal['mode']
  onSetGoal?: (mode?: RuntimeGoal['mode']) => void
  onCancelGoalDraft?: () => void
  onSetPlanMode?: () => void
  onClearPlanMode?: () => void
}

function modeKey(mode: DraftMode) {
  if (typeof mode === 'string') return mode
  return mode.kind === 'workflow' ? 'workflow:' + (mode.definitionId ?? '') : mode.mode
}

export function useComposerQuickPhrases({
  composerEditorRef,
  quickPhraseContext: context,
  workspaceTarget,
  onFileSelect,
  planModeActive,
  goalDraftActive,
  goalDraftMode,
  onSetGoal,
  onCancelGoalDraft,
  onSetPlanMode,
  onClearPlanMode,
}: Options) {
  const localEditorRef = useRef<ComposerEditorHandle | null>(null)
  const editorRef = composerEditorRef ?? localEditorRef
  const activeMode = goalDraftActive
    ? goalDraftMode
    : planModeActive
      ? 'plan'
      : (context?.otherMode ?? 'normal')
  const currentMode = useRef<DraftMode>(activeMode)
  // ProseMirror owns the marker lifetime, including redo branches and history truncation.
  const changes = useRef(new WeakMap<object, ModeChange>())
  useLayoutEffect(() => {
    changes.current = new WeakMap()
  }, [context?.scope])
  useLayoutEffect(() => {
    // A manual change outside the editor takes precedence over earlier phrase modes.
    if (modeKey(activeMode) !== modeKey(currentMode.current)) changes.current = new WeakMap()
    currentMode.current = activeMode
  }, [activeMode])

  function onQuickPhraseChange(marker: object, undo: boolean) {
    const change = changes.current.get(marker)
    if (!change || change.revision !== context?.revision() || (context && !context.isCurrent()))
      return
    const next = undo ? change.before : change.after
    const previous = currentMode.current
    if (modeKey(previous) === modeKey(next)) return
    currentMode.current = next
    if (previous === 'plan') onClearPlanMode?.()
    if (goalDraftActive) onCancelGoalDraft?.()
    if (typeof next === 'object') context?.restore(next)
    else if (next === 'plan') onSetPlanMode?.()
    else if (next !== 'normal') onSetGoal?.(next)
  }

  async function select(phrase: QuickPhrase) {
    const editor = editorRef.current
    if (!editor) return
    const owner = changes.current
    const revision = context?.revision()
    const editorRevision = editor.revision
    const transfer =
      phrase.attachmentPaths?.length && onFileSelect
        ? await resolveStoredWorkspacePaths(
            phrase.attachmentPaths,
            workspaceTarget?.workspaceSource === 'remote'
          )
        : null
    if (
      editor !== editorRef.current ||
      changes.current !== owner ||
      (context && !context.isCurrent()) ||
      editor.revision !== editorRevision ||
      context?.revision() !== revision
    )
      return
    const before = currentMode.current
    // A plain phrase clears plan and goal drafts but leaves other draft controls alone.
    let after: DraftMode = typeof before === 'object' ? before : 'normal'
    if (phrase.mode === 'goal') after = onSetGoal ? 'standard' : before
    if (phrase.mode === 'plan') after = onSetPlanMode ? 'plan' : before
    const marker = {}
    owner.set(marker, { before, after, revision })
    const content = appendWorkspacePathReferences(phrase.content, transfer?.referenceEntries ?? [])
    if (!editor.appendQuickPhrase(content, marker)) return
    if (transfer?.attachmentFiles.length) onFileSelect?.(transfer.attachmentFiles)
    editor.focus()
  }
  return { select, focusEditor: () => editorRef.current?.focus(), editorHistory: { editorRef, onQuickPhraseChange, scope: context?.scope } }
}
