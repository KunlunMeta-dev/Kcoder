import { useTranslation } from '@/hooks/useTranslation'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import type { StudioWorkMode } from '../../../../shared/generated/contracts'

export function GroupMemberModeSelect({
  value,
  officeAvailable,
  onChange,
}: {
  value: StudioWorkMode
  officeAvailable: boolean
  onChange: (mode: StudioWorkMode) => void
}) {
  const { t } = useTranslation('groupChat')
  if (!officeAvailable && value !== 'kworker') return null
  return (
    <label className="block space-y-1">
      <span>{t('memberWorkMode')}</span>
      <SettingsSelect
        aria-label={t('memberWorkMode')}
        value={value}
        onChange={event => onChange(event.target.value === 'kworker' ? 'kworker' : 'kcoder')}
        className="w-full max-md:min-h-11"
      >
        <option value="kcoder">{t('memberModeKcoder')}</option>
        <option value="kworker" disabled={!officeAvailable}>
          {t('memberModeKworker')}
        </option>
      </SettingsSelect>
    </label>
  )
}
