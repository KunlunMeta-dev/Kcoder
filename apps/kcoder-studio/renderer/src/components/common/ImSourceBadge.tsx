import feishu from '@/assets/channel-icons/feishu.svg'
import github from '@/assets/channel-icons/github.svg'
import qq from '@/assets/channel-icons/qq.svg'
import wecom from '@/assets/channel-icons/wecom.svg'
import weixin from '@/assets/channel-icons/weixin.svg'
import dingtalk from '@/features/octop/assets/dingtalk.svg'
import discord from '@/features/octop/assets/discord.svg'
import telegram from '@/features/octop/assets/telegram.svg'
import { useTranslation } from '@/hooks/useTranslation'
import { getTrimmedString, isIMSource, isRecord, type ImSourceLike } from '@/lib/im-source'
import { cn } from '@/lib/utils'

interface ImSourceBadgeProps {
  source: ImSourceLike
  variant?: 'compact' | 'message'
  className?: string
  testId?: string
}

const CHANNEL_PRESENTATION = new Map([
  ['feishu', { labelKey: 'workbench.im_channel_feishu', icon: feishu }],
  ['weixin', { labelKey: 'workbench.im_channel_weixin', icon: weixin }],
  ['qq', { labelKey: 'workbench.im_channel_qq', icon: qq }],
  ['wecom', { labelKey: 'workbench.im_channel_wecom', icon: wecom }],
  ['github', { labelKey: 'workbench.im_channel_github', icon: github }],
  ['dingtalk', { labelKey: 'workbench.im_channel_dingtalk', icon: dingtalk }],
  ['telegram', { labelKey: 'workbench.im_channel_telegram', icon: telegram }],
  ['discord', { labelKey: 'workbench.im_channel_discord', icon: discord }],
])

export function ImSourceBadge({ source, variant = 'compact', className, testId }: ImSourceBadgeProps) {
  const { t } = useTranslation('common')

  if (!isIMSource(source)) return null

  const channelLabel = isRecord(source) ? getTrimmedString(source.channel_label) : undefined
  const channelType = isRecord(source)
    ? getTrimmedString(source.channel_type)?.toLowerCase()
    : undefined
  const platform = channelType ? CHANNEL_PRESENTATION.get(channelType) : undefined
  const label = channelLabel ?? (platform ? t(platform.labelKey) : t('workbench.im_source_label'))

  if (variant === 'message') {
    const text = t('workbench.im_source_from', { name: label })
    return (
      <span
        data-testid={testId}
        className={cn(
          'inline-flex max-w-full items-center gap-1 text-xs leading-4 text-text-secondary',
          className
        )}
        title={text}
      >
        {platform ? (
          <>
            <span>{t('workbench.im_source_prefix')}</span>
            <img src={platform.icon} alt={label} className="size-4 shrink-0 object-contain" />
          </>
        ) : (
          <span className="min-w-0 truncate">{text}</span>
        )}
      </span>
    )
  }

  return (
    <span
      data-testid={testId}
      className={cn(
        'inline-flex h-5 max-w-[72px] shrink-0 items-center rounded border border-border/70 bg-surface px-1.5 text-xs font-medium leading-none text-text-muted',
        className
      )}
      title={label}
    >
      <span className="truncate">{label}</span>
    </span>
  )
}
