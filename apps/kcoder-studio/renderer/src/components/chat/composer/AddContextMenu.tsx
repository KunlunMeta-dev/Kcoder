import { ClipboardList, Paperclip, Plus, Target } from 'lucide-react'
import type { ChangeEvent } from 'react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { useComposerMenuEscape } from './useComposerMenuEscape'
import { useOutsideClick } from '@/hooks/useOutsideClick'
import {
  calculateFloatingMenuHorizontalLayout,
  getFloatingMenuVisibleBounds,
  observeFloatingMenuLayout,
} from '@/lib/floating-menu'
import type { RuntimeGoal } from '@/types/api'
import {
  KnowledgeServerMenuEntry,
  KnowledgeServerSelectorDialog,
} from '@/features/knowledge-hub/KnowledgeServerSelector'
import {
  knowledgeServerComposerTargetKey,
  useKnowledgeServerAvailability,
  type KnowledgeServerComposerTarget,
} from '@/features/knowledge-hub/knowledgeServerSession'

const ADD_CONTEXT_MENU_WIDTH = 352

interface AddContextMenuProps {
  disabled: boolean
  onFileSelect: (files: File | File[]) => void
  onSetPlanMode?: () => void
  onSetGoal?: (mode?: RuntimeGoal['mode']) => void
  /** Session whose server knowledge base selection this menu may edit. */
  knowledgeServerTarget?: KnowledgeServerComposerTarget
}

export function AddContextMenu({
  disabled,
  onFileSelect,
  onSetPlanMode,
  onSetGoal,
  knowledgeServerTarget,
}: AddContextMenuProps) {
  const { t } = useTranslation('common')
  const containerRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [menuLayout, setMenuLayout] = useState({ left: 0, width: ADD_CONTEXT_MENU_WIDTH })
  const closeMenu = useCallback(() => setOpen(false), [])
  const [knowledgePickerOwner, setKnowledgePickerOwner] = useState<string | null>(null)
  const knowledgeOwner = knowledgeServerTarget
    ? knowledgeServerComposerTargetKey(knowledgeServerTarget)
    : null
  const knowledgePickerOpen = knowledgeOwner !== null && knowledgePickerOwner === knowledgeOwner
  const knowledgeDraft = knowledgeServerTarget?.taskId === null
  const draftSelection = knowledgeDraft ? (knowledgeServerTarget?.draftSelection ?? []) : undefined
  const onDraftSelectionChange = knowledgeServerTarget?.onDraftSelectionChange
  const canSelectKnowledge = Boolean(knowledgeServerTarget && (!knowledgeDraft || onDraftSelectionChange))
  const knowledge = useKnowledgeServerAvailability(
    knowledgeServerTarget,
    canSelectKnowledge && (open || knowledgePickerOpen)
  )

  if (knowledgePickerOwner !== null && knowledgePickerOwner !== knowledgeOwner) {
    setKnowledgePickerOwner(null)
  }

  const addButton = useRef<HTMLButtonElement>(null)
  useComposerMenuEscape(open, closeMenu, addButton)
  useOutsideClick(containerRef, open, closeMenu)

  useLayoutEffect(() => {
    if (!open) return

    const updateLayout = () => {
      const container = containerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      const visibleBounds = getFloatingMenuVisibleBounds(container, 8)
      setMenuLayout(
        calculateFloatingMenuHorizontalLayout({
          anchorRect: rect,
          containerLeft: rect.left,
          visibleBounds,
          preferredWidth: ADD_CONTEXT_MENU_WIDTH,
        })
      )
    }

    updateLayout()
    return observeFloatingMenuLayout(containerRef.current, updateLayout)
  }, [open])

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files
      if (files && files.length > 0) {
        onFileSelect(Array.from(files))
      }
      event.target.value = ''
      setOpen(false)
    },
    [onFileSelect]
  )

  const handleAttachFiles = useCallback(() => {
    // Close the menu before opening the system file picker so a slow Windows picker cannot leave the menu covering attachments.
    setOpen(false)
    fileInputRef.current?.click()
  }, [])

  const handleSetGoal = useCallback(() => {
    setOpen(false)
    onSetGoal?.('standard')
  }, [onSetGoal])

  const handleSetPlanMode = useCallback(() => {
    setOpen(false)
    onSetPlanMode?.()
  }, [onSetPlanMode])

  return (
    <div ref={containerRef} className="relative">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        data-testid="attachment-file-input"
        onChange={handleFileChange}
      />
      {open && (
        <div
          data-testid="add-context-menu"
          data-overlay-motion="popover"
          style={{ bottom: 44, left: menuLayout.left, width: menuLayout.width }}
          className="absolute z-40 overflow-hidden rounded-xl border border-border bg-background p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.12)]"
        >
          <button
            type="button"
            data-testid="attach-files-button"
            onClick={handleAttachFiles}
            className="flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-base font-normal leading-[18px] text-text-primary hover:bg-muted"
          >
            <Paperclip className="h-[18px] w-[18px] shrink-0 text-text-secondary" />
            <span className="min-w-0 truncate">
              {t('workbench.add_photos_files', '添加照片和文件')}
            </span>
          </button>
          {onSetPlanMode && (
            <button
              type="button"
              data-testid="set-plan-mode-button"
              onClick={handleSetPlanMode}
              className="flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-base font-normal leading-[18px] text-text-primary hover:bg-muted"
            >
              <ClipboardList className="h-[18px] w-[18px] shrink-0 text-text-secondary" />
              <span className="min-w-0 truncate">
                <span>{t('workbench.plan_mode', '计划模式')}</span>
                <span className="ml-2 text-text-muted">
                  {t('workbench.enable_plan_mode', '开启计划模式')}
                </span>
              </span>
            </button>
          )}
          {onSetGoal && (
            <button
              type="button"
              data-testid="set-goal-button"
              onClick={handleSetGoal}
              className="flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-base font-normal leading-[18px] text-text-primary hover:bg-muted"
            >
              <Target className="h-[18px] w-[18px] shrink-0 text-text-secondary" />
              <span className="min-w-0 truncate">
                <span>{t('workbench.goal_standard_label')}</span>
                <span className="ml-2 text-text-muted">
                  {t(
                    'workbench.pursue_goal_description',
                    '设置 KCoder Studio 将持续努力实现的目标'
                  )}
                </span>
              </span>
            </button>
          )}
          <KnowledgeServerMenuEntry
            availability={canSelectKnowledge ? knowledge.availability : null}
            draftSelection={draftSelection}
            onOpen={() => {
              setOpen(false)
              setKnowledgePickerOwner(knowledgeOwner)
            }}
          />
          {onSetGoal && (
            <button
              type="button"
              data-testid="set-goal-pro-button"
              onClick={() => {
                setOpen(false)
                onSetGoal('strict')
              }}
              className="flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-base text-text-primary hover:bg-muted"
            >
              <Target className="h-4 w-4 shrink-0 text-text-secondary" />
              <span className="min-w-0 truncate">
                {t('workbench.goal_pro_label')}
                <span className="ml-2 text-text-muted">{t('workbench.goal_pro_description')}</span>
              </span>
            </button>
          )}
        </div>
      )}
      <button
        type="button"
        data-testid="add-context-button"
        ref={addButton}
        onClick={() => !disabled && setOpen(current => !current)}
        disabled={disabled}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full p-0 text-text-secondary/85 hover:bg-background/70 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
        aria-expanded={open}
        aria-label={t('workbench.add_context', '添加上下文')}
      >
        <Plus className="h-5 w-5" />
      </button>
      {knowledgePickerOpen &&
        knowledgeServerTarget &&
        canSelectKnowledge &&
        knowledge.availability?.supported &&
        knowledge.availability.connections.length > 0 && (
          <KnowledgeServerSelectorDialog
            target={knowledgeServerTarget}
            connections={knowledge.availability.connections}
            initial={draftSelection ?? knowledge.availability.selection}
            onClose={() => setKnowledgePickerOwner(null)}
            onSaved={knowledgeDraft && onDraftSelectionChange ? onDraftSelectionChange : knowledge.applySelection}
          />
        )}
    </div>
  )
}
