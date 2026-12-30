import { useTranslation } from '@/hooks/useTranslation'
import { conversationExcerpt, type ExcerptMessage } from './conversationExcerpt'
import { requestGroupChatReview, useGroupChatReviewAvailable } from './groupChatReview'

/**
 * Entry for "review this conversation": shown only when the target negotiated
 * group chat and the conversation has a loaded user message. The room background
 * is a raw excerpt of the transcript, never a model-written summary.
 */
export function useGroupChatReviewEntry(
  messages: readonly ExcerptMessage[] | undefined,
  hasMoreBefore = false
) {
  const { t } = useTranslation('groupChat')
  const available = useGroupChatReviewAvailable()
  if (!available || !messages?.some(message => message.role === 'user' && message.content.trim()))
    return null
  return {
    label: t('review.action'),
    open() {
      const background = conversationExcerpt(
        messages,
        {
          user: t('review.user'),
          assistant: t('review.assistant'),
          omitted: count => t('review.omitted', { count }),
          truncated: t('review.truncated'),
          earlierNotLoaded: t('review.earlierNotLoaded'),
        },
        { hasMoreBefore }
      )
      requestGroupChatReview({
        topic: t('review.topic'),
        goal: t('review.goal'),
        background,
      })
    },
  }
}
