import { useId, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkflowDefinition } from './workflowApi'

export interface InputSchemaDraft {
  revision: number
  text: string
  error?: string
}

export function WorkflowInputSchemaEditor({
  definition,
  draft,
  readOnly,
  disabled,
  onChange,
  onSave,
}: {
  definition: WorkflowDefinition
  draft?: InputSchemaDraft
  readOnly: boolean
  disabled: boolean
  onChange: (draft?: InputSchemaDraft) => void
  onSave: (draft: InputSchemaDraft, schema: unknown) => void
}) {
  const { t } = useTranslation('common')
  const input = useRef<HTMLTextAreaElement>(null)
  const errorId = useId()
  const stale = draft && draft.revision !== definition.revision
  const error = stale ? t('workflowCanvas.inputSchemaStale') : draft?.error
  const save = () => {
    if (!draft || stale || disabled || readOnly) return
    let schema: unknown
    try {
      schema = JSON.parse(draft.text)
    } catch {
      onChange({ ...draft, error: t('workflowCanvas.invalidInputSchemaJson') })
      input.current?.focus()
      return
    }
    // The update RPC uses null to clear the schema. Top-level false rejects all inputs.
    if (
      schema !== null &&
      schema !== true &&
      (typeof schema !== 'object' || Array.isArray(schema))
    ) {
      onChange({ ...draft, error: t('workflowCanvas.invalidInputSchemaType') })
      input.current?.focus()
      return
    }
    onSave(draft, schema)
  }
  return (
    <details className="studio-card-spacing rounded-xl border border-border">
      <summary className="cursor-pointer text-sm">{t('workflowCanvas.inputSchema')}</summary>
      <textarea
        ref={input}
        aria-label={t('workflowCanvas.inputSchema')}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        className="mt-2 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-focus/30"
        rows={6}
        readOnly={readOnly || stale}
        value={draft?.text ?? JSON.stringify(definition.inputSchema ?? {}, null, 2)}
        onChange={event =>
          onChange({
            revision: draft?.revision ?? definition.revision,
            text: event.target.value,
          })
        }
      />
      {error && (
        <p
          id={errorId}
          role="alert"
          className="my-2 whitespace-pre-wrap break-words text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {draft && (
        <Button size="sm" variant="ghost" onClick={() => onChange()}>
          {t('workflowCanvas.discardInputSchema')}
        </Button>
      )}
      <Button
        size="sm"
        variant="secondary"
        disabled={disabled || readOnly || !draft || stale}
        onClick={save}
      >
        {t('workflowCanvas.saveInputSchema')}
      </Button>
    </details>
  )
}
