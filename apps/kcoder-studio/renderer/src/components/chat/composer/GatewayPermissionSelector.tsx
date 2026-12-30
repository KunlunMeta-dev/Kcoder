import { useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { runtimeNameForCurrentHost } from '@/kcoder/legacyRuntimeAbi'
import { DEFAULT_STUDIO_PERMISSION_MODE, STUDIO_PERMISSION_MODES } from '@/kcoder/gatewayTurnPermissions'
import { readExecutionDefaults } from '@/features/execution-settings/executionSettingsApi'
import { Bot, Flame, ShieldQuestion, SlidersHorizontal } from 'lucide-react'
import { ActionMenu } from '@/components/common/ActionMenu'

const modeIcons = { ask: ShieldQuestion, yolo: Flame, auto: Bot }

export interface GatewayPermissionTarget {
  serverId: string
  ownerKey: string
  isCurrent: () => boolean
}

export function GatewayPermissionSelector({
  value,
  freshConversation = false,
  permissionTarget,
  disabled,
  onChange,
}: {
  value?: string
  freshConversation?: boolean
  permissionTarget?: GatewayPermissionTarget
  disabled?: boolean
  onChange?: (value: string) => void
}) {
  const { t } = useTranslation('common')
  const requestGeneration = useRef(0)
  const [observedDefault, setObservedDefault] = useState<{ ownerKey: string; mode: string }>()
  if (runtimeNameForCurrentHost() !== 'kcoder' || !onChange) return null
  const currentTargetMode = freshConversation && permissionTarget && observedDefault?.ownerKey === permissionTarget.ownerKey
    ? observedDefault.mode
    : undefined
  const inheritedMode = freshConversation && !permissionTarget ? DEFAULT_STUDIO_PERMISSION_MODE : 'default'
  const current = value ?? currentTargetMode ?? inheritedMode
  const readInheritedMode = () => {
    if (value || !freshConversation || !permissionTarget?.isCurrent()) return
    const { serverId, ownerKey, isCurrent } = permissionTarget
    const generation = ++requestGeneration.current
    setObservedDefault(undefined)
    void readExecutionDefaults(serverId).then(defaults => {
      if (generation === requestGeneration.current && isCurrent()) {
        setObservedDefault({ ownerKey, mode: defaults.effectivePermissionMode })
      }
    }).catch(() => undefined)
  }
  return (
    <ActionMenu
      testId="composer-permission-selector"
      icon={SlidersHorizontal}
      placement="top-start"
      disabled={disabled}
      onOpen={readInheritedMode}
      ariaLabel={`${t('workbench.permission_mode')}：${t(`workbench.permission_mode_${current}`)}`}
      triggerClassName="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-40"
      items={STUDIO_PERMISSION_MODES.map(mode => ({
        label: t(`workbench.permission_mode_${mode}`),
        icon: modeIcons[mode],
        testId: `permission-mode-${mode}`,
        checked: current === mode,
        onSelect: () => onChange(mode),
      }))}
    />
  )
}
