import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ExpertTarget } from '@/features/experts/ExpertTarget'
import { ExpertVersionPicker } from '@/features/experts/ExpertTaskDialog'
import { useTranslation } from '@/hooks/useTranslation'
import type { OfficeAssistantVersion } from '../../../../shared/generated/contracts'
import type { GroupChatModelChoice } from './GroupChatCreateDialog'

export interface GroupExpertTarget {
  serverId: string
  workspacePath?: string
  isCurrent: () => boolean
}

export function GroupMemberExpertPicker({
  target,
  models,
  expanded,
  onExpandedChange,
  onSelect,
}: {
  target: GroupExpertTarget
  models: readonly GroupChatModelChoice[]
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  onSelect: (saved: OfficeAssistantVersion) => void
}) {
  const { t } = useTranslation('groupChat')
  const button = useRef<HTMLButtonElement>(null)
  const [attempt, setAttempt] = useState(0)
  const retry = () => setAttempt(value => value + 1)

  return (
    <div className="space-y-2">
      <Button
        ref={button}
        type="button"
        variant="secondary"
        size="sm"
        className="max-md:min-h-11"
        aria-expanded={expanded}
        onClick={() => onExpandedChange(!expanded)}
      >
        {t(expanded ? 'closeExpertPicker' : 'chooseExpert')}
      </Button>
      {expanded && (
        <ExpertTarget
          key={attempt}
          {...target}
          onReconnect={retry}
          loadingFallback={<p role="status">{t('loadingExperts')}</p>}
          renderFallback={() => (
            <div className="space-y-2">
              <p role="alert">{t('expertPickerUnavailable')}</p>
              <Button type="button" variant="ghost" size="sm" onClick={retry}>
                {t('retry')}
              </Button>
            </div>
          )}
        >
          {client => (
            <ExpertVersionPicker
              client={client}
              actionLabel={t('useExpert')}
              emptyVersionsMessage={t('noEligibleExpertVersions')}
              eligible={({ definition, owner }) => {
                const model = definition.modelSelection
                return (
                  definition.scope === 'personal' &&
                  owner.organizationId == null &&
                  !definition.resources?.length &&
                  !definition.capabilities?.length &&
                  !definition.workflowRef &&
                  model.kind === 'explicit' &&
                  models.some(
                    item => item.provider === model.provider && item.model === model.model
                  )
                )
              }}
              onClose={() => {
                onExpandedChange(false)
                button.current?.focus()
              }}
              onSelect={saved => {
                if (!target.isCurrent()) throw new Error('GROUP_CHAT_SCOPE_CHANGED')
                onSelect(saved)
              }}
            />
          )}
        </ExpertTarget>
      )}
    </div>
  )
}
