import {
  ArrowUp,
  Camera,
  ChevronDown,
  ClipboardList,
  Clock3,
  CornerDownRight,
  Image,
  Maximize2,
  Minimize2,
  Plus,
  Square,
  Target,
  Zap,
} from 'lucide-react'
import { ActionMenu } from '@/components/common/ActionMenu'
import type { ChangeEvent, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { GatewayPermissionSelector, type GatewayPermissionTarget } from './GatewayPermissionSelector'
import type {
  Attachment,
  AttachmentUploadError,
  AttachmentUploadProgress,
  InstalledPlugin,
  LocalDeviceApp,
  LocalDeviceSkill,
  ModelOptions,
  RuntimeGoal,
  RuntimeContextUsage,
  UnifiedModel,
} from '@/types/api'
import type { CodeCommentContext, WorkspaceFileApi, WorkspaceTarget } from '@/types/workspace-files'
import { AttachmentBadges } from './AttachmentBadges'
import { ComposerTextarea, type ComposerSubmitOptions } from './ComposerTextarea'
import type { SlashCommand } from './composerAutocomplete'
import { useComposerSubmit } from './useComposerSubmit'
import { ComposerModePill, GoalDraftPill } from './GoalDraftPill'
import { useAutoResizeTextarea } from './useAutoResizeTextarea'
import { debugComposerEvent, textMetrics } from './composerDebug'
import { useComposerMenuEscape } from './useComposerMenuEscape'
import { QuickPhraseMenu } from './QuickPhraseMenu'
import { useComposerQuickPhrases, type QuickPhraseContext } from './useComposerQuickPhrases'
import type { ComposerEditorRef } from './ComposerProseMirrorEditor'
import type { CloudProject } from '@/api/deliveries'
import type {
  ComposerCloudMentionCandidate,
  ComposerConversationMentionCandidate,
} from './composerMentionCandidates'

interface CompactChatComposerProps {
  slashActions?: readonly SlashCommand[]
  contextUsage?: RuntimeContextUsage
  modeStatus?: ReactNode
  voiceInput?: ReactNode
  value: string
  inputHistory?: readonly string[]
  inputHistoryScope?: string
  composerEditorRef?: ComposerEditorRef
  quickPhraseContext?: QuickPhraseContext
  onChange: (value: string) => void
  onSubmit: (submittedValue?: string, options?: ComposerSubmitOptions) => void
  disabled: boolean
  submitDisabled?: boolean
  disabledReason?: string
  placeholder: string
  attachments?: Attachment[]
  codeComments?: CodeCommentContext[]
  uploadingFiles?: Map<string, AttachmentUploadProgress>
  attachmentErrors?: Map<string, AttachmentUploadError>
  onFileSelect?: (files: File | File[]) => void
  onCancelUpload?: (fileId: string) => void
  onOpenSkillFile?: (path: string) => void
  workspaceTarget?: WorkspaceTarget | null
  workspaceFileApi?: WorkspaceFileApi
  cloudMentionCandidates?: ComposerCloudMentionCandidate[]
  conversationMentionCandidates?: ComposerConversationMentionCandidate[]
  cloudProjectCandidates?: ComposerCloudMentionCandidate[]
  cloudSpaceEnabled?: boolean
  onSelectCloudProject?: (project: CloudProject) => void
  planModeActive?: boolean
  onSetPlanMode?: () => void
  onClearPlanMode?: () => void
  onSetGoal?: (mode?: RuntimeGoal['mode']) => void
  executionModes?: import('./composerExecutionModes').ComposerExecutionModeControls
  onCompactContext?: () => void
  goalDraftActive?: boolean
  goalDraftMode?: RuntimeGoal['mode']
  onCancelGoalDraft?: () => void
  onRemoveAttachment?: (attachmentId: number) => void
  onClearCodeComments?: () => void
  onListLocalSkills?: () => Promise<LocalDeviceSkill[]>
  onListLocalApps?: () => Promise<LocalDeviceApp[]>
  onListLocalPlugins?: () => Promise<InstalledPlugin[]>
  models?: UnifiedModel[]
  selectedModel?: UnifiedModel | null
  activeModel?: UnifiedModel | null
  selectedModelOptions?: ModelOptions
  freshConversation?: boolean
  permissionTarget?: GatewayPermissionTarget
  onSelectModel?: (model: UnifiedModel | null) => void
  onSelectModelOption?: (key: string, value: string) => void
  onBlockedModelSelect?: (model: UnifiedModel, message?: string) => void
  isModelSelectionReady?: boolean
  isStreaming?: boolean
  queueOnlyWhileStreaming?: boolean
  onPause?: () => void
  stopping?: boolean
}

export function CompactChatComposer({
  modeStatus,
  voiceInput,
  value,
  inputHistory,
  inputHistoryScope,
  composerEditorRef,
  quickPhraseContext,
  onChange,
  onSubmit: submitMessage,
  slashActions,
  contextUsage,
  disabled,
  submitDisabled = false,
  disabledReason,
  placeholder,
  attachments = [],
  codeComments = [],
  uploadingFiles = new Map(),
  attachmentErrors = new Map(),
  onFileSelect,
  onCancelUpload,
  onOpenSkillFile,
  workspaceTarget,
  workspaceFileApi,
  cloudMentionCandidates,
  conversationMentionCandidates,
  cloudProjectCandidates,
  cloudSpaceEnabled,
  onSelectCloudProject,
  planModeActive = false,
  onSetPlanMode,
  onClearPlanMode,
  onSetGoal,
  executionModes,
  onCompactContext,
  goalDraftActive = false,
  goalDraftMode = 'standard',
  onCancelGoalDraft,
  onRemoveAttachment = () => {},
  onClearCodeComments,
  onListLocalSkills,
  onListLocalApps,
  onListLocalPlugins,
  models = [],
  selectedModel,
  activeModel,
  selectedModelOptions = {},
  freshConversation,
  permissionTarget,
  onSelectModel,
  onSelectModelOption,
  onBlockedModelSelect,
  isModelSelectionReady = true,
  isStreaming = false,
  queueOnlyWhileStreaming = false,
  onPause,
  stopping = false,
}: CompactChatComposerProps) {
  const { t } = useTranslation('common')
  const { slashSubmitRef, submit: onSubmit } = useComposerSubmit(value, submitMessage)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useAutoResizeTextarea(value, 128)
  const fullscreenInputRef = useRef<HTMLElement>(null)
  const [contextSheetOpen, setContextSheetOpen] = useState(false)
  const contextTrigger = useRef<HTMLButtonElement>(null)
  useComposerMenuEscape(contextSheetOpen, () => setContextSheetOpen(false), contextTrigger)
  const [fullscreenInputOpen, setFullscreenInputOpen] = useState(false)
  const [canExpandInput, setCanExpandInput] = useState(false)
  const modelChangePending = Boolean(
    activeModel &&
    (!selectedModel ||
      activeModel.name !== selectedModel.name ||
      activeModel.type !== selectedModel.type)
  )
  const activeModelLabel = activeModel?.displayName || activeModel?.name
  const selectedModelLabel =
    selectedModel?.displayName || selectedModel?.name || t('workbench.default_model', 'Default')
  const attachmentSubmissionBlocked = uploadingFiles.size > 0 || attachmentErrors.size > 0
  const canSend =
    (value.trim().length > 0 || attachments.length > 0 || codeComments.length > 0) &&
    !disabled &&
    !submitDisabled &&
    isModelSelectionReady &&
    !attachmentSubmissionBlocked
  const explicitLineCount = value.split('\n').length
  const handleShowTextAttachment = (attachment: Attachment) => {
    const text = attachment.text_content
    if (!text) return

    onChange(value ? `${value}\n${text}` : text)
    onRemoveAttachment(attachment.id)
    window.requestAnimationFrame(() => textareaRef.current?.focus())
  }
  const quickPhrases = useComposerQuickPhrases({
    composerEditorRef,
    quickPhraseContext, workspaceTarget, onFileSelect, planModeActive, goalDraftActive,
    goalDraftMode, onClearPlanMode, onSetPlanMode, onSetGoal, onCancelGoalDraft,
  })

  const handleImageChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    if (files && files.length > 0) {
      onFileSelect?.(Array.from(files))
    }
    event.target.value = ''
    setContextSheetOpen(false)
  }

  const handleSetGoal = () => {
    setContextSheetOpen(false)
    onSetGoal?.('standard')
  }

  const handleSetPlanMode = () => {
    setContextSheetOpen(false)
    onSetPlanMode?.()
  }

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) {
      setCanExpandInput(explicitLineCount > 4)
      return
    }

    setCanExpandInput(explicitLineCount > 4 || textarea.scrollHeight > 124)
  }, [explicitLineCount, textareaRef, value])

  return (
    <div className="w-full min-w-0">
      <AttachmentBadges
        attachments={attachments}
        uploadingFiles={uploadingFiles}
        onCancelUpload={onCancelUpload}
        errors={attachmentErrors}
        codeComments={codeComments}
        onRemoveAttachment={onRemoveAttachment}
        onShowTextAttachment={handleShowTextAttachment}
        onClearCodeComments={onClearCodeComments}
      />
      <input
        ref={imageInputRef}
        type="file"
        multiple
        className="hidden"
        data-testid="mobile-image-file-input"
        onChange={handleImageChange}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        data-testid="mobile-camera-file-input"
        onChange={handleImageChange}
      />
      {disabledReason && (
        <div
          data-testid="composer-disabled-reason"
          className="mb-2 rounded-xl bg-muted px-3 py-2 text-xs text-text-secondary"
        >
          {disabledReason}
        </div>
      )}
      <form
        className="flex w-full min-w-0 items-end gap-2"
        onSubmit={event => {
          event.preventDefault()
          debugComposerEvent('compact-form-submit', {
            canSend,
            propValue: textMetrics(value),
            submittedValue: textMetrics(value),
            attachmentsCount: attachments.length,
            codeCommentsCount: codeComments.length,
            disabled,
          })
          if (canSend) onSubmit(value)
        }}
      >
        <div
          data-testid="compact-input-pill"
          data-floating-menu-boundary="true"
          className={[
            'relative flex min-h-[52px] min-w-0 flex-1 flex-col rounded-[26px] border border-border bg-background pl-4 shadow-[0_12px_40px_rgba(0,0,0,0.08)]',
            'z-chrome',
            isStreaming && canSend && !queueOnlyWhileStreaming ? 'pr-[92px]' : 'pr-14',
          ].join(' ')}
        >
          <ComposerTextarea
            slashSubmitRef={fullscreenInputOpen ? undefined : slashSubmitRef}
            slashActions={slashActions}
            contextUsage={contextUsage}
            inputHistory={inputHistory}
            inputHistoryScope={inputHistoryScope}
            editorHistory={quickPhrases.editorHistory}
            textareaRef={textareaRef}
            value={value}
            onChange={onChange}
            onSubmit={onSubmit}
            canSend={canSend}
            disabled={disabled}
            placeholder={placeholder}
            rows={1}
            onPasteFiles={files => onFileSelect?.(files)}
            onOpenSkillFile={onOpenSkillFile}
            workspaceTarget={workspaceTarget}
            workspaceFileApi={workspaceFileApi}
            cloudMentionCandidates={cloudMentionCandidates}
            conversationMentionCandidates={conversationMentionCandidates}
            cloudProjectCandidates={cloudProjectCandidates}
            cloudSpaceEnabled={cloudSpaceEnabled}
            onSelectCloudProject={onSelectCloudProject}
            className="scrollbar-none max-h-32 min-h-6 w-full min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-[14px] text-chat leading-5 text-text-primary outline-none placeholder:text-text-muted"
            skillMenuClassName={[
              'left-[-1rem]',
              isStreaming && canSend && !queueOnlyWhileStreaming ? 'right-[-5.75rem]' : 'right-[-3.5rem]',
            ].join(' ')}
            onListLocalSkills={onListLocalSkills}
            onListLocalApps={onListLocalApps}
            onListLocalPlugins={onListLocalPlugins}
            models={models}
            selectedModel={selectedModel}
            selectedModelOptions={selectedModelOptions}
            planModeActive={planModeActive}
            onSetPlanMode={onSetPlanMode}
            onClearPlanMode={onClearPlanMode}
            onSetGoal={onSetGoal}
            executionModes={executionModes}
            onCompactContext={onCompactContext}
            onSelectModel={onSelectModel}
            onBlockedModelSelect={onBlockedModelSelect}
            isModelSelectionReady={isModelSelectionReady}
          />
          <div
            data-testid="compact-composer-toolbar"
            className="flex min-h-11 min-w-0 flex-wrap items-center gap-1 pb-1 [&>*]:max-w-full"
          >
            <button
              type="button"
              data-testid="add-context-button"
              ref={contextTrigger}
              onClick={() => !disabled && setContextSheetOpen(true)}
              disabled={disabled}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-text-secondary hover:bg-muted disabled:opacity-50"
              aria-expanded={contextSheetOpen}
              aria-label={t('workbench.add_context', '添加上下文')}
            >
              <Plus className="h-5 w-5" />
            </button>
            <QuickPhraseMenu
              compact
              disabled={disabled}
              onSelect={quickPhrases.select}
              onDismiss={quickPhrases.focusEditor}
              canUseGoal={Boolean(onSetGoal)}
              canUsePlan={Boolean(onSetPlanMode)}
            />
            {voiceInput}
            {modeStatus}
            {goalDraftActive ? (
              <GoalDraftPill
                onCancel={onCancelGoalDraft}
                mode={goalDraftMode}
                className="min-w-0 shrink [&>span]:truncate"
              />
            ) : planModeActive ? (
              <ComposerModePill
                label={t('workbench.plan_mode', '计划模式')}
                icon={ClipboardList}
                testId="plan-mode-pill"
                cancelTestId="cancel-plan-mode-button"
                cancelLabel={t('workbench.disable_plan_mode', '关闭计划模式')}
                onCancel={onClearPlanMode}
                title={t('workbench.plan_mode_description', '从下一回合起先调查并制定方案。工具审批按所选权限模式处理。')}
                className="min-w-0 shrink [&>span]:truncate"
              />
            ) : null}
          </div>
          {canExpandInput && (
            <button
              type="button"
              data-testid="expand-input-button"
              onClick={() => setFullscreenInputOpen(true)}
              className="absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-full text-text-secondary hover:bg-muted"
              aria-label={t('workbench.expand_input', '展开输入框')}
            >
              <Maximize2 className="h-4 w-4" />
            </button>
          )}
          {isStreaming && !canSend && !queueOnlyWhileStreaming ? (
            <button
              type="button"
              data-testid="pause-response-button"
              onClick={onPause}
              disabled={stopping}
              aria-busy={stopping}
              className="absolute bottom-1 right-1 flex h-11 w-11 items-center justify-center rounded-[22px] bg-[#242424] p-0 text-white hover:bg-[#333]"
              aria-label={stopping ? t('workbench.stopping_response') : t('workbench.pause_response')}
              >
              <Square className="h-4 w-4 fill-current" />
            </button>
          ) : isStreaming && canSend && !queueOnlyWhileStreaming ? (
            <div className="absolute bottom-1 right-1 flex items-center rounded-[22px] bg-[#242424] text-white">
              <button
                type="submit"
                data-testid="send-message-button"
                className="flex h-11 w-11 items-center justify-center rounded-l-[22px] hover:bg-[#333]"
                aria-label={t('workbench.send_after_turn', '当前回复结束后发送')}
              >
                <ArrowUp className="h-5 w-5" />
              </button>
              <ActionMenu
                ariaLabel={t('workbench.choose_send_mode', '选择发送方式')}
                testId="send-mode-menu-button"
                icon={ChevronDown}
                triggerClassName="flex h-11 w-11 items-center justify-center rounded-r-[22px] border-l border-white/20 hover:bg-[#333]"
                items={[
                  ...(onPause ? [{
                    label: t(stopping ? 'workbench.stopping_response' : 'workbench.pause_response'),
                    icon: Square,
                    testId: 'stop-response-option',
                    disabled: stopping,
                    onSelect: onPause,
                  }] : []),
                  {
                    label: t('workbench.send_after_turn', '当前回复结束后发送'),
                    icon: Clock3,
                    testId: 'send-after-turn-option',
                    onSelect: () => onSubmit(value),
                  },
                  {
                    label:
                      modelChangePending && activeModelLabel
                        ? t(
                            'workbench.guide_current_turn_with_model',
                            'Guide current response · {{model}}',
                            { model: activeModelLabel }
                          )
                        : t('workbench.guide_current_turn', '引导当前回复'),
                    icon: CornerDownRight,
                    testId: 'guide-current-turn-option',
                    onSelect: () => onSubmit(value, { guideWhenBusy: true }),
                  },
                  {
                    label:
                      modelChangePending && selectedModelLabel
                        ? t(
                            'workbench.interrupt_and_send_with_model',
                            'Interrupt and use {{model}}',
                            { model: selectedModelLabel }
                          )
                        : t('workbench.interrupt_and_send', '打断并立即发送'),
                    icon: Zap,
                    testId: 'interrupt-and-send-option',
                    onSelect: () => onSubmit(value, { interruptWhenBusy: true }),
                  },
                ]}
              />
            </div>
          ) : (
            <button
              type="submit"
              data-testid="send-message-button"
              disabled={!canSend}
              className="absolute bottom-1 right-1 flex h-11 w-11 items-center justify-center rounded-[22px] bg-[#242424] p-0 text-white disabled:bg-[#9a9a9a]"
              aria-label={isStreaming && queueOnlyWhileStreaming
                ? t('workbench.send_after_turn', '当前回复结束后发送')
                : t('workbench.send_message', '发送消息')}
            >
              <ArrowUp className="h-5 w-5" />
            </button>
          )}
        </div>
      </form>
      <GatewayPermissionSelector
        value={selectedModelOptions.kcoderPermissionMode}
        freshConversation={freshConversation}
        permissionTarget={permissionTarget}
        disabled={disabled || isStreaming}
        onChange={
          onSelectModelOption
            ? value => onSelectModelOption('kcoderPermissionMode', value)
            : undefined
        }
      />
      {contextSheetOpen && (
        <div
          data-testid="mobile-context-sheet-backdrop"
          className="fixed inset-0 z-modal bg-black/20"
          onClick={() => setContextSheetOpen(false)}
        >
          <div
            data-testid="mobile-context-sheet"
            data-overlay-motion="drawer"
            className="absolute bottom-0 left-0 right-0 rounded-t-[28px] border border-white/10 bg-background px-5 pb-[max(20px,env(safe-area-inset-bottom))] pt-3 shadow-[0_-20px_60px_rgba(0,0,0,0.18)]"
            onClick={event => event.stopPropagation()}
          >
            <div className="mx-auto mb-4 h-1 w-12 rounded-full bg-border" />
            <button
              type="button"
              data-testid="mobile-take-photo-button"
              onClick={() => cameraInputRef.current?.click()}
              className="flex h-14 w-full items-center gap-4 rounded-2xl px-4 text-left text-base font-semibold text-text-primary hover:bg-muted"
            >
              <Camera className="h-6 w-6 shrink-0 text-text-secondary" />
              <span>{t('workbench.take_photo', '拍照')}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-upload-image-button"
              onClick={() => imageInputRef.current?.click()}
              className="flex h-14 w-full items-center gap-4 rounded-2xl px-4 text-left text-base font-semibold text-text-primary hover:bg-muted"
            >
              <Image className="h-6 w-6 shrink-0 text-text-secondary" />
              <span>{t('workbench.upload_image', '上传文件')}</span>
            </button>
            {onSetPlanMode && !planModeActive && (
              <button
                type="button"
                data-testid="mobile-set-plan-mode-button"
                onClick={handleSetPlanMode}
                className="flex h-14 w-full items-center gap-4 rounded-2xl px-4 text-left text-base font-semibold text-text-primary hover:bg-muted"
              >
                <ClipboardList className="h-6 w-6 shrink-0 text-text-secondary" />
                <span>{t('workbench.plan_mode', '计划模式')}</span>
              </button>
            )}
            {onSetGoal && (
              <>
                <button
                  type="button"
                  data-testid="mobile-set-goal-button"
                  onClick={handleSetGoal}
                  className="flex h-14 w-full items-center gap-4 rounded-2xl px-4 text-left text-base font-semibold text-text-primary hover:bg-muted"
                >
                  <Target className="h-6 w-6 shrink-0 text-primary" />
                  <span>{t('workbench.goal_standard_label')}</span>
                </button>
                <button
                  type="button"
                  data-testid="mobile-set-goal-pro-button"
                  onClick={() => {
                    setContextSheetOpen(false)
                    onSetGoal('strict')
                  }}
                  className="flex h-14 w-full items-center gap-4 rounded-2xl px-4 text-left text-base text-text-primary hover:bg-muted"
                >
                  <Target className="h-6 w-6 text-text-secondary" />
                  {t('workbench.goal_pro_label')}
                </button>
              </>
            )}
          </div>
        </div>
      )}
      {fullscreenInputOpen && (
        <div
          data-testid="fullscreen-input-sheet"
          data-floating-menu-boundary="true"
          data-overlay-motion="dialog"
          className="fixed inset-0 z-modal flex h-dvh flex-col bg-background px-5 pb-[max(18px,env(safe-area-inset-bottom))] pt-[max(18px,env(safe-area-inset-top))] text-text-primary"
        >
          <div className="relative min-h-0 flex-1">
            <button
              type="button"
              data-testid="collapse-input-button"
              onClick={() => setFullscreenInputOpen(false)}
              className="absolute right-3 top-3 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-background/90 text-text-secondary shadow-sm hover:bg-muted"
              aria-label={t('workbench.collapse_input', '折叠输入框')}
            >
              <Minimize2 className="h-5 w-5" />
            </button>
            <ComposerTextarea
              slashSubmitRef={slashSubmitRef}
              slashActions={slashActions}
              contextUsage={contextUsage}
              inputHistoryScope={inputHistoryScope}
              editorHistory={{ scope: quickPhraseContext?.scope }}
              testId="fullscreen-message-input"
              textareaRef={fullscreenInputRef}
              value={value}
              onChange={onChange}
              onSubmit={onSubmit}
              canSend={canSend}
              disabled={disabled}
              placeholder={placeholder}
              rows={8}
              onPasteFiles={files => onFileSelect?.(files)}
              onOpenSkillFile={onOpenSkillFile}
              workspaceTarget={workspaceTarget}
              workspaceFileApi={workspaceFileApi}
              cloudMentionCandidates={cloudMentionCandidates}
              conversationMentionCandidates={conversationMentionCandidates}
              cloudProjectCandidates={cloudProjectCandidates}
              cloudSpaceEnabled={cloudSpaceEnabled}
              onSelectCloudProject={onSelectCloudProject}
              className="h-full w-full overflow-y-auto rounded-2xl border border-border bg-background px-4 pb-4 pt-14 text-chat text-text-primary outline-none"
              skillMenuClassName="left-4 right-4 bottom-[calc(100%+0.5rem)]"
              onListLocalSkills={onListLocalSkills}
              onListLocalApps={onListLocalApps}
            onListLocalPlugins={onListLocalPlugins}
              models={models}
              selectedModel={selectedModel}
              selectedModelOptions={selectedModelOptions}
              planModeActive={planModeActive}
              onSetPlanMode={onSetPlanMode}
              onClearPlanMode={onClearPlanMode}
              onSetGoal={onSetGoal}
              executionModes={executionModes}
              onCompactContext={onCompactContext}
              onSelectModel={onSelectModel}
              onBlockedModelSelect={onBlockedModelSelect}
              isModelSelectionReady={isModelSelectionReady}
            />
          </div>
        </div>
      )}
    </div>
  )
}
