import { ModalDialog } from '@/components/ui/modal-dialog'
import type { getBackendFacts } from './localModelsBackendDetection'
import type { LocalModelsText } from './localModelsFormat'

type BackendFactsView = NonNullable<ReturnType<typeof getBackendFacts>>

export function BackendFacts({ facts: { cuda, rocm, vulkan } }: { facts: BackendFactsView }) {
  return (
    <div className="space-y-2 break-words text-sm text-text-secondary" data-testid="local-models-backend-facts">
      {cuda ? <p data-testid="local-models-backend-cuda">{cuda}</p> : null}
      {rocm ? <p data-testid="local-models-backend-rocm">{rocm}</p> : null}
      {vulkan ? <p data-testid="local-models-backend-vulkan">{vulkan}</p> : null}
    </div>
  )
}

export function BackendDetailsDialog({ details, text, onClose }: {
  details: BackendFactsView['details']
  text: LocalModelsText
  onClose: () => void
}) {
  return (
    <ModalDialog
      title={text.l('backend.details')}
      testId="local-models-backend-details"
      closeLabel={text.l('action.close')}
      onClose={onClose}
    >
      <ul className="mt-3 space-y-2 break-words border-t border-border/60 pt-3 text-sm text-text-primary">
        {details.map(line => (
          <li key={line.key} data-testid={`local-models-backend-detail-${line.key}`}>
            {line.value}
          </li>
        ))}
      </ul>
      <p className="mt-4 break-words text-sm text-text-secondary">{text.l('backend.detail.hintOnly')}</p>
    </ModalDialog>
  )
}
