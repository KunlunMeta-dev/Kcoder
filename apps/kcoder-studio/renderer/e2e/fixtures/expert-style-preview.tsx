import { useLayoutEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import i18n from '../../src/i18n'
import '../../src/styles/globals.css'
import { WorkspacePageHeader } from '../../src/components/layout/WorkspacePageHeader'
import { SettingsSelect } from '../../src/components/settings/SettingsSelect'
import { Button } from '../../src/components/ui/button'
import { applyAppearance } from '../../src/features/appearance/applyAppearance'
import { defaultAppearance } from '../../src/features/appearance/presets'
import { ExpertClient, newExpert } from '../../src/features/experts/client'
import { ExpertWorkspace } from '../../src/features/experts/ExpertWorkspace'
import { OfficeController, type OfficeAssistantItem } from '../../src/features/office-integration/controller'
import { OctopSurface } from '../../src/features/octop/OctopSurface'
import type { OfficeAssistantDefinition, OfficeAssistantDraft, OfficeAssistantVersion } from '../../../shared/generated/contracts'

// Deterministic presentation fixture. It has no Native target, model or platform connection.
await i18n.changeLanguage('zh-CN')
const scope = {
  accountId: 'visual-fixture',
  targetId: 'local',
  workspaceId: '/visual-fixture',
  identityGeneration: 'fixture',
  targetRevision: 'fixture',
}
const missingReceipt = new URLSearchParams(location.search).has('missingReceipt')
const marketExpert = new URLSearchParams(location.search).has('marketExpert')
const createVersion = new URLSearchParams(location.search).has('createVersion')
const loseDraftReceipt = new URLSearchParams(location.search).has('loseDraftReceipt')
const loseVersionReceipt = new URLSearchParams(location.search).has('loseVersionReceipt')
const versionOwner = { accountId: scope.accountId, targetId: scope.targetId, workspaceId: scope.workspaceId }
let createdDraft: OfficeAssistantDraft | undefined
let createdVersion: OfficeAssistantVersion | undefined
let savedVersionOperation: string | undefined
let lostDraft: { operationId: string; draft: OfficeAssistantDraft } | undefined
const writes: Array<{ method: string; id: string; version?: string; revision?: string }> = []
const operationReads: string[] = []
const fileEntry = (path: string) => ({ path, bytes: 1, sha256: 'a'.repeat(64) })
// A saved expert whose package carries skills, and a market expert that carries none.
const skilledPackage = {
  source: 'octop',
  slug: 'review',
  packageSha256: 'b'.repeat(64),
  skillSlugs: ['lint', 'tests'],
  files: ['SOUL.md', 'skills/lint/SKILL.md', 'skills/tests/SKILL.md'].map(fileEntry),
}
const marketItems = [
  {
    slug: 'lobehub-api-docs-writer',
    title: '接口文档专家',
    description: '整理接口说明与示例。',
    scene: 'tech',
    skillSlugs: [],
  },
]
const marketScenes = [
  'academic', 'content-creation', 'design', 'ecommerce', 'education', 'finance',
  'healthcare', 'hr', 'legal', 'lifestyle', 'marketing', 'media', 'mysticism',
  'office', 'tech', 'translation',
]
const experts = [
  ['contract', '合同起草专家', '审查合同条款，整理风险与修改建议，协助起草清晰、完整的合同文本。'],
  ['review', '代码审查专家', '检查代码质量、边界条件和可维护性，并给出具体的修改建议。'],
].map(([id, title, description]) => ({
  definition: {
    ...newExpert('zh-CN'),
    id: 'personal.' + id,
    title,
    description,
    instructions: '先阅读用户提供的材料。',
    inputSchema: { type: 'object', 'x-kcoder-expert': { avatarPreset: 'generic', enabled: true } },
  },
  builtin: false,
  draftRevision: 1,
}))
const library = {
  ...experts[0],
  builtin: true,
  definition: {
    ...experts[0].definition,
    id: 'builtin.octop.contract',
    title: '合同专家模板',
  },
}
type CatalogResource = 'personal' | 'library' | 'market'
const heldResources = new Set(
  new URLSearchParams(location.search).get('holdCatalogs')?.split(',') ?? []
)
const emptyResources = new Set(
  new URLSearchParams(location.search).get('emptyCatalogs')?.split(',') ?? []
)
const uninitialized = new URLSearchParams(location.search).has('uninitialized')
const catalogCalls: Array<{ resource: CatalogResource; query: string; scene: string }> = []
const heldReads = new Map<
  CatalogResource,
  { resolve: () => void; reject: (error: Error) => void }
>()
declare global {
  interface Window {
    __expertCatalogFixture: {
      calls: () => typeof catalogCalls
      writes: () => typeof writes
      operationReads: () => typeof operationReads
      lostDraftOperation: () => string | undefined
      draftText: () => { description: string; instructions: string } | undefined
      holdNext: (resource: CatalogResource) => void
      release: (resource: CatalogResource) => void
      fail: (resource: CatalogResource) => void
      empty: (resource: CatalogResource) => void
      populate: (resource: CatalogResource) => void
    }
  }
}
window.__expertCatalogFixture = {
  calls: () => [...catalogCalls],
  writes: () => [...writes],
  operationReads: () => [...operationReads],
  lostDraftOperation: () => lostDraft?.operationId,
  draftText: () => createdDraft && {
    description: createdDraft.definition.description, instructions: createdDraft.definition.instructions,
  },
  populate: resource => { emptyResources.delete(resource) },
  holdNext: resource => {
    heldResources.add(resource)
  },
  release: resource => {
    const read = heldReads.get(resource)
    if (!read) throw new Error('No held catalog read: ' + resource)
    heldReads.delete(resource)
    read.resolve()
  },
  fail: resource => {
    const read = heldReads.get(resource)
    if (!read) throw new Error('No held catalog read: ' + resource)
    heldReads.delete(resource)
    read.reject(new Error('Fixture catalog read failed'))
  },
  empty: resource => {
    emptyResources.add(resource)
  },
}
const client = new ExpertClient(
  new OfficeController(
    {
      async call(method, request) {
        if (method === 'agentDefinitions/operation/read')
          operationReads.push(String(request.payload.operationId))
        if (missingReceipt && method === 'agentDefinitions/operation/read') {
          return {
            contractVersion: 'parallel-v1', requestId: request.requestId, operationId: null,
            entityRevision: null, observedAt: new Date().toISOString(), status: 'rejected', result: null,
            error: { code: 'OFFICE_ACTION_NOT_FOUND', recovery: 'retry_read', messageKey: 'office.operationFailed' },
          }
        }
        let result: unknown
        const resource =
          method === 'integrations/assistant/list'
            ? request.payload.personalOnly === false
              ? 'library'
              : 'personal'
            : method === 'integrations/assistant/market/list'
              ? 'market'
              : null
        if (resource) {
          catalogCalls.push({
            resource,
            query: String(request.payload.query ?? ''),
            scene: String(request.payload.scene ?? ''),
          })
          if (heldResources.delete(resource))
            await new Promise<void>((resolve, reject) => {
              heldReads.set(resource, { resolve, reject })
            })
        }
        if (createVersion && method === 'integrations/assistant/saveDraft') {
          const definition = request.payload.definition as OfficeAssistantDefinition
          const current = createdDraft?.definition.id === definition.id ? createdDraft : undefined
          const revision = current?.revision ?? experts.find(item => item.definition.id === definition.id)?.draftRevision ?? 0
          writes.push({ method, id: definition.id,
            ...(request.expectedRevision ? { revision: request.expectedRevision } : {}),
          })
          if (revision > 0 && request.expectedRevision !== String(revision))
            throw new Error('The fixture expected the committed draft revision')
          createdDraft = { definition, owner: versionOwner, revision: revision + 1, updatedAtMs: revision + 1 }
          if (loseDraftReceipt && !lostDraft && request.operationId) {
            lostDraft = { operationId: request.operationId, draft: createdDraft }
            throw new Error('The saved draft response was lost')
          }
          result = { draft: createdDraft }
        } else if (createVersion && method === 'integrations/assistant/saveVersion' && createdDraft) {
          writes.push({
            method, id: String(request.payload.id), version: String(request.payload.version),
            revision: request.expectedRevision ?? undefined,
          })
          if (request.expectedRevision !== String(createdDraft.revision) || request.payload.id !== createdDraft.definition.id)
            throw new Error('The fixture expected the committed draft revision')
          createdVersion = { definition: createdDraft.definition, owner: versionOwner,
            definitionSha256: 'c'.repeat(64), version: String(request.payload.version),
            createdAtMs: 2, archived: false }
          savedVersionOperation = request.operationId ?? undefined
          if (loseVersionReceipt) throw new Error('The saved version response was lost')
          result = { saved: createdVersion }
        } else if (method === 'agentDefinitions/operation/read' &&
          lostDraft && request.payload.operationId === lostDraft.operationId) {
          result = { operationId: lostDraft.operationId, method: 'state.transaction',
            phase: 'completed', result: lostDraft.draft, recovery: 'none',
          }
        } else if (createVersion && method === 'agentDefinitions/operation/read' &&
          savedVersionOperation && request.payload.operationId === savedVersionOperation) {
          result = { operationId: savedVersionOperation, phase: 'completed' }
        } else if (createVersion && method === 'integrations/assistant/read' && createdDraft?.definition.id === request.payload.id) {
          result = { draft: createdDraft }
        } else if (method === 'integrations/assistant/list') {
          const personal: OfficeAssistantItem[] = [...experts]
          if (createdDraft) {
            const saved = { definition: createdDraft.definition, builtin: false,
              draftRevision: createdDraft.revision, version: createdVersion?.version }
            const original = personal.findIndex(item => item.definition.id === saved.definition.id)
            if (original === -1) personal.push(saved)
            else personal[original] = saved
          }
          result = {
            items:
              resource && emptyResources.has(resource)
                ? []
                : request.payload.personalOnly === false
                  ? [library]
                  : personal,
            nextCursor: null,
            total: request.payload.personalOnly === false ? 1 : personal.length,
            ...(uninitialized ? { storageState: 'not_initialized' } : {}),
          }
        } else if (method === 'integrations/assistant/versions')
          result = { items: createdVersion?.definition.id === request.payload.id ? [createdVersion] : [], nextCursor: null }
        else if (method === 'integrations/assistant/package/read')
          result = {
            package:
              marketExpert && request.payload.id === 'personal.review' ? skilledPackage : null,
          }
        else if (method === 'integrations/assistant/market/list') {
          const scene = request.payload.scene
          const items = marketExpert ? marketItems.filter(item => !scene || item.scene === scene) : []
          result = { items, scenes: marketExpert ? marketScenes : [], nextCursor: null, total: items.length }
        } else
          throw new Error('The visual fixture does not perform writes or external calls: ' + method)
        return {
          contractVersion: 'parallel-v1',
          requestId: request.requestId,
          operationId: request.operationId ?? null,
          entityRevision: null,
          observedAt: new Date().toISOString(),
          status: 'completed',
          result,
          error: null,
        }
      },
    },
    () => scope
  )
)
if (missingReceipt) sessionStorage.setItem(client.pendingKey, 'visual-original-operation')

export function ExpertStylePreview() {
  const [mode, setMode] = useState<'light' | 'dark'>('light')
  const [fontSize, setFontSize] = useState(14)
  useLayoutEffect(() => {
    applyAppearance({ ...defaultAppearance, mode, uiFontSize: fontSize }, mode)
  }, [mode, fontSize])
  return (
    <main className="min-h-screen bg-background text-text-primary">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-2">
        <Button
          size="sm"
          variant="outline"
          data-testid="expert-preview-theme"
          onClick={() => setMode(mode === 'light' ? 'dark' : 'light')}
        >
          切换主题
        </Button>
        <Button
          size="sm"
          variant="outline"
          data-testid="expert-preview-font"
          onClick={() => setFontSize(fontSize === 14 ? 16 : 14)}
        >
          切换字号
        </Button>
        <span className="text-sm text-text-secondary">示例数据 · 仅验证界面</span>
      </div>
      <div className="h-[760px] min-w-0" data-testid="expert-style-preview">
        <OctopSurface variant="workbench">
          <WorkspacePageHeader
            title="专家"
            onBack={() => {}}
            actions={
              <SettingsSelect
                density="compact"
                aria-label="运行目标"
                value="local"
                onChange={() => {}}
              >
                <option value="local">当前计算机</option>
              </SettingsSelect>
            }
          />
          <div className="expert-page-content">
            <p className="mb-4 text-sm text-text-secondary">
              创建与管理你的 AI 专家，也可从模板一键新建
            </p>
            <ExpertWorkspace client={client} />
          </div>
        </OctopSurface>
      </div>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<ExpertStylePreview />)
