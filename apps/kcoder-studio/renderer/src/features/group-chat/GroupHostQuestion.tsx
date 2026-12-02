import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { useTranslation } from '@/hooks/useTranslation'

/** Old rooms sometimes marked an entire report as a question. Keep its source accessible. */
export function GroupHostQuestion({ text, decision }: { text: string; decision: boolean }) {
  const { t } = useTranslation('groupChat')
  const lines = text.trim().split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  const selected: string[] = []
  let followingQuestion = false
  for (const line of lines) {
    const plain = line.replace(/^(?:>\s*)+/u, '').replaceAll('**', '').trim()
    const labelledQuestion = /^(?:需要你(?:决定|选择|确认)的(?:具体)?(?:问题|事项)|(?:请你|待你)(?:选择|确认|决定|裁定))(?:[（(][^）)]{1,30}[）)])?\s*[：:]\s*\S/u.test(plain)
    const isQuestion = (labelledQuestion && plain.length <= 600) || plain.length <= 250 && (
      /[？?](?:$|\s*(?:选项\s*)?[A-H1-9][.、：:）)．])/iu.test(plain) || /^(?:请(?:选择|确认|提供)|which\b|please (?:choose|confirm|provide)\b)/iu.test(plain)
    )
    const isOption: boolean = followingQuestion && plain.length <= 250 &&
      /^(?:[-*]\s+|(?:选项\s*)?[A-H1-9][.、：:）)．]\s*)/iu.test(plain)
    if (isQuestion || isOption) selected.push(line)
    followingQuestion = isQuestion || isOption
  }
  const question = selected.join('\n')
  const highlighted = question || (decision ? text : '')
  return <>
    {highlighted ? <AssistantMarkdown content={highlighted} /> : <p>{t('work.missingQuestion')}</p>}
    {highlighted.trim() !== text.trim() && <details className="mt-2 text-sm">
      <summary className="cursor-pointer text-text-secondary">{t('work.originalQuestion')}</summary>
      <div className="mt-2 max-h-64 overflow-y-auto"><AssistantMarkdown content={text} /></div>
    </details>}
  </>
}
