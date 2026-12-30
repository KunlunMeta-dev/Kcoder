import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Copy } from 'lucide-react'
import { DailyBriefIcon } from './TeamIcons'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { actionClass, fieldClass } from './TeamUi'
import styles from './TeamWorkbench.module.css'

export function DailyReport({ text }: { text: string }) {
  const { t } = useTranslation('taskWorkspace')
  const [status, setStatus] = useState<'idle' | 'copied' | 'manual'>('idle')
  const preview = useRef<HTMLDetailsElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (status !== 'copied') return
    const timeout = setTimeout(() => setStatus('idle'), 2000)
    return () => clearTimeout(timeout)
  }, [status])
  const copy = async () => {
    try {
      await copyTextToClipboard(text)
      setStatus('copied')
    } catch {
      if (!preview.current) return
      preview.current.open = true
      setStatus('manual')
      field.current?.focus()
      field.current?.select()
    }
  }
  return (
    <div className={styles.report}>
      <details ref={preview} className="group/report min-w-0">
        <summary className="inline-flex min-h-9 cursor-pointer list-none items-center gap-2 text-sm font-medium">
          <DailyBriefIcon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
          {t('feedback.daily')}
          <ChevronDown
            aria-hidden="true"
            className="size-4 shrink-0 text-text-secondary group-open/report:rotate-180"
          />
        </summary>
        {status === 'manual' && (
          <p role="alert" className="my-2 text-sm">
            {t('feedback.manualCopy')}
          </p>
        )}
        <textarea
          ref={field}
          aria-label={t('feedback.daily')}
          className={fieldClass + ' mt-2 block resize-y leading-relaxed'}
          rows={Math.min(12, text.split('\n').length + 1)}
          value={text}
          readOnly
        />
      </details>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={actionClass}
        onClick={() => void copy()}
      >
        {status === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        <span aria-live="polite">
          {t(status === 'copied' ? 'feedback.copied' : 'feedback.copy')}
        </span>
      </Button>
      <p className="text-xs text-text-secondary">{t('feedback.noSend')}</p>
    </div>
  )
}
