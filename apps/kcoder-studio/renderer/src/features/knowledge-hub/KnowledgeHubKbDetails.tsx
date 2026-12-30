import { useTranslation } from '@/hooks/useTranslation'
import type {
  KnowledgeHubCapabilities,
  KnowledgeHubKbAccess,
  KnowledgeHubKnowledgeBase,
} from '@/kcoder/knowledgeHubApi'
import { classificationLabel, formatBytes, formatDate } from './knowledgeHubFormat'
import styles from './KnowledgeHubKbDetails.module.css'

function Rows({ rows, testId }: { rows: Array<[string, string]>; testId?: string }) {
  return (
    <dl className="grid grid-cols-[9rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm max-md:grid-cols-[7rem_minmax(0,1fr)]" data-testid={testId}>
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-text-secondary">{label}</dt>
          <dd className="min-w-0 break-words text-text-primary">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Read-only knowledge base facts and the signed-in account's access. */
export function KnowledgeHubKbDetails({
  kb,
  capabilities,
}: {
  kb: KnowledgeHubKnowledgeBase
  capabilities: KnowledgeHubCapabilities | null
}) {
  const { t, i18n } = useTranslation('knowledgeHub')
  const number = new Intl.NumberFormat(i18n.language)
  const access: KnowledgeHubKbAccess = capabilities?.kbAccess ?? kb.access
  const yes = (value: boolean) => (value ? t('details.allowed') : t('details.notAllowed'))
  const info: Array<[string, string]> = [
    [t('details.name'), kb.name],
    [t('details.description'), kb.description?.trim() || t('details.none')],
    [t('details.status'), kb.status],
    [t('details.classification'), classificationLabel(capabilities?.classificationLevels, kb.classification)],
    [t('details.created'), formatDate(kb.createdAt, i18n.language)],
    [t('details.updated'), formatDate(kb.updatedAt, i18n.language)],
  ]
  const stats: Array<[string, string]> = [
    [t('details.documents'), number.format(kb.stats.documentCount)],
    [t('details.chunks'), number.format(kb.stats.chunkCount)],
    [t('details.processing'), number.format(kb.stats.processingCount)],
    [t('details.failed'), number.format(kb.stats.failedCount)],
    [t('details.storage'), formatBytes(kb.stats.storageBytes, i18n.language)],
  ]
  const settings: Array<[string, string]> = []
  if (kb.chunking)
    settings.push(
      [t('details.chunkStrategy'), kb.chunking.strategy],
      [t('details.chunkSize'), t('details.chunkSizeValue', { size: kb.chunking.chunkSize, overlap: kb.chunking.chunkOverlap })]
    )
  if (kb.retrieval)
    settings.push(
      [t('details.retrievalMode'), t(`search.modes.${kb.retrieval.mode}`, { defaultValue: kb.retrieval.mode })],
      [t('details.retrievalTopK'), String(kb.retrieval.topK)],
      [t('details.rerank'), kb.retrieval.rerankEnabled ? t('details.on') : t('details.off')]
    )
  if (typeof kb.retrieval?.queryRewrite === 'boolean') {
    settings.push([t('details.queryRewrite'), t(kb.retrieval.queryRewrite ? 'details.on' : 'details.off')])
  }
  const accessRows: Array<[string, string]> = [
    [t('details.role'), access.role],
    [t('details.canRead'), yes(access.canRead)],
    [t('details.canUpload'), yes(access.canUpload)],
    [t('details.canEdit'), yes(access.canEdit)],
    [t('details.canManage'), yes(access.canManage)],
  ]
  if (typeof kb.workspaceReadable === 'boolean')
    accessRows.push([t('write.kb.workspaceReadable'), t(kb.workspaceReadable ? 'details.on' : 'details.off')])
  return (
    <div className={`${styles.details} min-h-0 flex-1 overflow-y-auto pb-6`} data-testid="knowledge-hub-kb-details">
      <div className={styles.sections}>
        <section className="space-y-3">
          <h3 className="text-base font-medium">{t('details.info')}</h3>
          <Rows rows={info} />
        </section>
        <section className="space-y-3">
          <h3 className="text-base font-medium">{t('details.statistics')}</h3>
          <Rows rows={stats} />
        </section>
        {settings.length > 0 && (
          <section className="space-y-3">
            <h3 className="text-base font-medium">{t('details.settings')}</h3>
            <Rows rows={settings} />
          </section>
        )}
        <section className="space-y-3">
          <h3 className="text-base font-medium">{t('details.access')}</h3>
          <Rows rows={accessRows} testId="knowledge-hub-kb-access" />
        </section>
      </div>
    </div>
  )
}
