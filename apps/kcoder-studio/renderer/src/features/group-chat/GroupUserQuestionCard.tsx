import { RequestUserInputCard } from '@/components/chat/RequestUserInputCard'
import { useTranslation } from '@/hooks/useTranslation'
import { readUserQuestion } from './groupUserQuestion'

export function GroupUserQuestionCard({id, text, disabled, onReply, onSkip}: {
  id: string; text: string; disabled: boolean
  onReply: (content:string) => Promise<boolean> | boolean; onSkip: () => void
}) {
  const {t} = useTranslation('groupChat')
  const item = readUserQuestion(text)
  return <RequestUserInputCard embedded focusOnMount={false} requireAnswer preselectFirstOption={false}
    autoSubmitOnOptionSelect={false} allowImplementationPlanShortcut={false} disabled={disabled}
    payload={{itemId:id, questions:[{id:'answer', question:item?.question ?? text, options:item?.options ?? [], isOther:true}]}}
    submitLabel={t('casual.send')} ignoreLabel={t('skipQuestion')}
    onIgnore={onSkip} onSubmit={response => onReply(response.answers.answer?.answers[0] ?? '')} />
}
